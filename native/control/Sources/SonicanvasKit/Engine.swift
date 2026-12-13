import Foundation

/// 不改图拓扑、不需端点启停缓冲的「实时参数」——updateNode 的 patch 只含这些键时
/// 标记 fastSync(audiocore 缩短同步去抖,滑杆拖动可听地跟手)。
let FAST_SYNC_PARAMS: Set<String> = ["volume", "muted", "freq", "amp", "filterType", "inputGain", "pluginParams", "mono",
    "steps", "step", "bpm", "division", "gate", "playing"]

public struct ChangeMeta { public var fastSync: Bool; public init(fastSync: Bool) { self.fastSync = fastSync } }

public enum EngineEvent {
    case profiles(JSONValue, ChangeMeta?)   // 快照 + 变更标记
    case levels(JSONValue)
    case preferences(JSONValue)
    case apps(JSONValue)                    // appList 数组
    case ambient(JSONValue)
    case sourceError(JSONValue)
    case pluginStatus(JSONValue)
    case perms(JSONValue)
}

struct UndoEntry {
    var profileId: String
    var snap: Profile
    var at: Int64
    var redoBackup: [UndoEntry]
}

/**
 * 路由引擎 v4 —— 纯控制面(自 engine.js 逐语义移植)。
 * 图(profile 节点+声道级连线)的事实源、校验、持久化与事件广播;
 * 全部 DSP 在 Swift 常驻核内执行。线程安全:NSRecursiveLock 串行化
 * (Node 单线程事件循环语义的等价物;递归锁容忍监听器回调再入)。
 */
public final class RoutingEngine {
    public let home: String?
    public private(set) var profileArray: [Profile] = []
    public private(set) var blockList: [BlockDef] = []   // Block 库,随 config 持久化(保持插入序)
    public var meta: [String: JSONValue] = [:]
    /// 分离器节点的默认档位(spec 没指定时)。音频核上报本机默认档后由 AudioCore 改写:Intel Mac 上只有
    /// eco 跟得上实时。存量节点记的档位不迁移,下发给核时再按可用档位回退(AudioCore.resolvedSepPreset)。
    public var separatorDefaultPreset = "balanced"
    public var levels: JSONValue = .object([:])          // profileId -> {nodes:{nodeId:{in,out}}}(核回填)
    public let store: Store?
    var userHidden: [String: Int64] = [:]
    var undoStack: [UndoEntry] = []
    var redoStack: [UndoEntry] = []
    /// 快照修订号(arch-unify C6):每次图/偏好变更(Mutation)单调递增,随 snapshot() 下发。
    /// 进程内计数、不持久化(重启归零)——与 Rust routing.revision 同语义;SSE 侧用于去重。
    public private(set) var revision: Int64 = 0
    private var listeners: [(id: Int, fn: (EngineEvent) -> Void)] = []
    private var listenerSeq = 0
    /// 控制面全局锁:Engine 与 AudioCore 共用(Node 单线程事件循环的等价物 —— 任何
    /// 「持 A 锁取 B 锁」的组合都不可能出现,锁序反转类死锁从结构上排除)。
    let lock: NSRecursiveLock = SonicanvasControlLock.shared
    private var saveWork: DispatchWorkItem?

    public static let PREFERENCE_KEYS = ["flowAnim", "meters", "selfNode", "autoOnboard", "goalGuide", "quickTourSeen", "allowDeleteActive",
        "pluginClap", "pluginAu", "pluginLv2", "pluginVst3"]
    public static let PREFERENCE_DEFAULTS: [String: Bool] = ["flowAnim": true, "meters": true, "selfNode": false,
        "autoOnboard": true, "goalGuide": true, "quickTourSeen": false, "allowDeleteActive": false,
        "pluginClap": true, "pluginAu": true, "pluginLv2": true, "pluginVst3": true]
    public static let UNDO_LIMIT = 50
    public static let META_KEYS = [
        "activeProfileId", "preferences", "systemAudioActive", "systemAudioPrev",
        "systemAudioLoopVol", "systemAudioPrevProfileId", "systemAudioProfileId", "inputFeedPrev",
    ]

    public init(home: String? = nil) throws {
        self.home = home
        self.store = home != nil ? Store(home!) : nil
        if let store {
            // v4:只加载当前版本 —— 旧版本直接报错,不做兼容变换;
            // 损坏文件的响亮报错同样向上传播(绝不静默按空配置运行)
            let state = try store.load()
            if let state {
                if let v = state["version"]?.intValue, v != CONFIG_VERSION {
                    throw ModelError("配置文件版本不兼容（v\(state["version"]?.coercedString ?? "?")，需要 v\(CONFIG_VERSION)）：\(store.file) —— 请删除该文件重新配置，或先用旧版本经 Profile 导出/导入迁移")
                }
                if let arr = state["profiles"]?.arrayValue {
                    for p in arr {
                        if let data = p.encodedData(), let profile = try? JSONDecoder().decode(Profile.self, from: data),
                           !profile.id.isEmpty {
                            profileArray.append(profile)
                        }
                    }
                }
                // 存量图迁移：分离器输出 8（立体声 stem）→ 4（单声道 stem，L/R 下混）。
                // 挂在已不存在端口（ch≥4）上的旧连线一并剪除。
                for pi in profileArray.indices {
                    for ni in profileArray[pi].nodes.indices where profileArray[pi].nodes[ni].kind == "separator" {
                        profileArray[pi].nodes[ni].channels = 4
                        profileArray[pi].nodes[ni].inChannels = 2
                    }
                    let sepIds = Set(profileArray[pi].nodes.filter { $0.kind == "separator" }.map { $0.id })
                    profileArray[pi].edges.removeAll { sepIds.contains($0.from.node) && $0.from.ch >= 4 }
                }
                if let m = state["meta"]?.objectValue { meta = m }
                if let blocks = state["blocks"]?.arrayValue {
                    for b in blocks {
                        if let data = b.encodedData(), let def = try? JSONDecoder().decode(BlockDef.self, from: data),
                           let id = def.id, let name = def.name, !id.isEmpty, !name.isEmpty {
                            blockList.append(def)
                        }
                    }
                }
            }
        }
    }

    // ---------------- 事件 ----------------

    @discardableResult
    public func addListener(_ fn: @escaping (EngineEvent) -> Void) -> Int {
        lock.lock(); defer { lock.unlock() }
        listenerSeq += 1
        listeners.append((listenerSeq, fn))
        return listenerSeq
    }
    public func removeListener(_ id: Int) {
        lock.lock(); defer { lock.unlock() }
        listeners.removeAll { $0.id == id }
    }
    /// 监听器在锁外调用:监听器(AudioCore/AutoLife/SSE)可能回调引擎方法,
    /// 持锁回调会与其他「持 AudioCore 锁调引擎」的路径形成 ABBA 死锁(Node 单线程无此问题)。
    func emit(_ event: EngineEvent) {
        lock.lock()
        let fns = listeners.map { $0.fn }
        lock.unlock()
        for fn in fns { fn(event) }
    }

    /// 供 Soundcards 等外部模块在同一把锁下改全部 Profile(改完自行 emitChanged)。
    public func updateProfiles(_ mutate: (inout [Profile]) -> Void) {
        lock.lock(); defer { lock.unlock() }
        var arr = profileArray
        mutate(&arr)
        profileArray = arr
    }

    // ---------------- 生效 Profile(全局唯一) ----------------

    public var activeProfileId: String? {
        lock.lock(); defer { lock.unlock() }
        if let id = meta["activeProfileId"]?.stringValue, profileArray.contains(where: { $0.id == id }) { return id }
        return nil
    }

    public func activeProfile() -> Profile? {
        activeProfileId.flatMap { id in profileArray.first { $0.id == id } }
    }

    @discardableResult
    public func activate(_ profileKey: String) throws -> Profile {
        lock.lock(); defer { lock.unlock() }
        let profile = try profileOrThrow(profileKey)
        if meta["activeProfileId"]?.stringValue == profile.id { return profile }
        setMeta("activeProfileId", .string(profile.id))
        emitChanged()
        return profile
    }

    public func deactivate() {
        lock.lock(); defer { lock.unlock() }
        if meta["activeProfileId"] == nil { return }
        setMeta("activeProfileId", .null)
        emitChanged()
    }

    // ---------------- meta / 偏好 ----------------

    public func setMeta(_ key: String, _ value: JSONValue) {
        lock.lock(); defer { lock.unlock() }
        guard RoutingEngine.META_KEYS.contains(key) else {
            fatalError("unknown meta key \"\(key)\"(白名单见 RoutingEngine.META_KEYS)")
        }
        meta[key] = value.isNilLike ? .null : value
    }

    public func deleteMeta(_ key: String) {
        lock.lock(); defer { lock.unlock() }
        guard RoutingEngine.META_KEYS.contains(key) else {
            fatalError("unknown meta key \"\(key)\"(白名单见 RoutingEngine.META_KEYS)")
        }
        meta.removeValue(forKey: key)
    }

    /// JS `engine.meta?.x` 语义:nil / null / 缺失统一不可见。
    public func metaValue(_ key: String) -> JSONValue? {
        guard let v = meta[key], v.isNull == false else { return nil }
        return v
    }

    public func getPreferences() -> JSONValue {
        lock.lock(); defer { lock.unlock() }
        let stored = meta["preferences"]?.objectValue ?? [:]
        var out: [String: JSONValue] = [:]
        for k in RoutingEngine.PREFERENCE_KEYS {
            if let b = stored[k]?.boolValue { out[k] = .bool(b) }
            else { out[k] = .bool(RoutingEngine.PREFERENCE_DEFAULTS[k] ?? false) }
        }
        return .object(out)
    }

    // ---------------- profiles ----------------

    @discardableResult
    public func addProfile(_ spec: JSONValue) throws -> Profile {
        lock.lock(); defer { lock.unlock() }
        var profile = try createProfile(name: spec["name"]?.stringValue, autolife: spec["autolife"]?.boolValue == true)
        if spec["active"]?.boolValue == true { meta["activeProfileId"] = .string(profile.id) }
        profileArray.append(profile)
        emitChanged()
        return profile
    }

    @discardableResult
    public func updateProfile(_ profileKey: String, _ patch: JSONValue) throws -> Profile {
        lock.lock(); defer { lock.unlock() }
        let idx = try profileIndexOrThrow(profileKey)
        if let n = patch["name"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) {
            if n.isEmpty { throw ModelError("profile name cannot be empty") }
            profileArray[idx].name = n
        }
        profileArray[idx].updatedAt = nowMs()
        if let active = patch["active"]?.boolValue {
            if active { meta["activeProfileId"] = .string(profileArray[idx].id) }
            else if meta["activeProfileId"]?.stringValue == profileArray[idx].id { meta["activeProfileId"] = .null }
        }
        emitChanged()
        return profileArray[idx]
    }

    @discardableResult
    public func removeProfile(_ profileKey: String) throws -> JSONValue {
        lock.lock(); defer { lock.unlock() }
        let idx = try profileIndexOrThrow(profileKey)
        let id = profileArray[idx].id
        profileArray.remove(at: idx)
        if case .object(var lv) = levels { lv.removeValue(forKey: id); levels = .object(lv) }
        if meta["activeProfileId"]?.stringValue == id { meta["activeProfileId"] = .null }
        emitChanged()
        return ["removed": .string(id)]
    }

    /// 导入 Profile(导出 JSON 重建为新 Profile):全部节点/连线逐个经 createNode /
    /// createEdge 重建(id 重新生成;重名加序号;非法项丢弃不整单拒绝)。
    @discardableResult
    public func importProfile(_ spec: JSONValue) throws -> Profile {
        lock.lock(); defer { lock.unlock() }
        guard let rawNodes = spec["nodes"]?.arrayValue, let rawEdges = spec["edges"]?.arrayValue else {
            throw ModelError("invalid profile payload: expect {name?, nodes[], edges[]}")
        }
        if rawNodes.count > 200 || rawEdges.count > 2000 {
            throw ModelError("profile too large: max 200 nodes / 2000 edges")
        }
        var idMap: [String: String] = [:]
        var nodes: [Node] = []
        for raw in rawNodes {
            guard let nid = raw["id"]?.stringValue, let kind = raw["kind"]?.stringValue, !nid.isEmpty, !kind.isEmpty else { continue }
            let isDevice = ["input", "device", "soundcard"].contains(kind)
            do {
                let nspec = raw
                let params = nspec["params"]
                let ref = nspec["ref"]
                var sp: [String: JSONValue] = ["kind": .string(kind)]
                func put(_ k: String, _ v: JSONValue?) { if let v { sp[k] = v } }
                put("channels", nspec["channels"])
                put("inChannels", nspec["inChannels"])
                put("name", params?["name"] ?? ref?["name"])
                put("volume", params?["volume"])
                put("muted", params?["muted"])
                put("origin", params?["origin"])
                put("pinned", params?["pinned"])
                put("filterType", params?["filterType"])
                put("sepPreset", params?["sepPreset"])
                put("freq", params?["freq"]) // filter 与 tone 共用字段名
                put("amp", params?["amp"])
                put("on", params?["on"])
                put("pluginParams", params?["pluginParams"])
                put("inputGains", params?["inputGains"])
                put("muteOriginal", ref?["muteOriginal"])
                put("steps", params?["steps"]) // seq
                put("bpm", params?["bpm"])
                put("division", params?["division"])
                put("gate", params?["gate"])
                put("playing", params?["playing"])
                if kind == "block" { put("block", nspec["block"]) }
                put("x", nspec["x"])
                put("y", nspec["y"])
                if isDevice || kind == "midi" {
                    var dev: [String: JSONValue] = [:]
                    if let v = ref?["id"] { dev["id"] = v }
                    if let v = ref?["name"] { dev["name"] = v }
                    if let v = ref?["uid"] { dev["uid"] = v }
                    sp["device"] = .object(dev)
                }
                if kind == "midi" {
                    sp["virtual"] = .bool(ref?["virtual"]?.boolValue == true || ref?["id"]?.stringValue == "keyboard")
                }
                if kind == "application" { put("app", ref?["name"]) }
                if kind == "system" { put("ref", ref) }
                if kind == "plugin" {
                    var pl: [String: JSONValue] = [:]
                    if let v = ref?["format"] { pl["format"] = v }
                    if let v = ref?["path"] { pl["path"] = v }
                    if let v = ref?["pluginId"] { pl["id"] = v }
                    if let v = ref?["name"] { pl["name"] = v }
                    if let v = ref?["vendor"] { pl["vendor"] = v }
                    if let v = ref?["version"] { pl["version"] = v }
                    if let v = nspec["inChannels"] { pl["inChannels"] = v }
                    if let v = nspec["channels"] { pl["outChannels"] = v }
                    if ref?["notes"]?.boolValue == true { pl["notes"] = true }
                    sp["plugin"] = .object(pl)
                }
                if isDevice, !(ref?["id"]?.truthy == true), !(ref?["name"]?.truthy == true) {
                    throw ModelError("device node without ref")
                }
                var built = try createNode(.object(sp))
                if let mono = nspec["params"]?["mono"], built.type == "source" { built.params.mono = mono.boolValue }
                idMap[nid] = built.id
                nodes.append(built)
            } catch {
                // 非法节点丢弃
            }
        }
        if rawNodes.count > 0 && nodes.isEmpty {
            throw ModelError("no valid nodes in profile payload")
        }
        let byId = Dictionary(nodes.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        var seenEdges = Set<String>()
        var draftEdges: [Edge] = []
        let draftNodes = nodes
        for raw in rawEdges {
            do {
                let edge = try createEdge(
                    from: .obj([("node", idMap[raw["from"]?["node"]?.stringValue ?? ""].map { .string($0) }), ("ch", raw["from"]?["ch"])]),
                    to: .obj([("node", idMap[raw["to"]?["node"]?.stringValue ?? ""].map { .string($0) }), ("ch", raw["to"]?["ch"])]),
                    muted: raw["muted"], midi: raw["midi"]?.boolValue == true)
                guard let from = byId[edge.from.node], let to = byId[edge.to.node] else { continue }
                if edge.midi == true {
                    if midiOutCount(from) == 0 || midiInCount(to) == 0 { continue }
                } else if edge.from.ch >= outPortCount(from) || edge.to.ch >= inPortCount(to) { continue }
                let key = SonicanvasKit.edgeKey(edge)
                if seenEdges.contains(key) { continue }
                // 环校验与 addEdge 同规则(静音边不参与)
                if edge.muted != true, reaches(draftNodes, draftEdges, edge.to.node, edge.from.node) { continue }
                seenEdges.insert(key)
                draftEdges.append(edge)
            } catch {
                // 非法连线丢弃
            }
        }
        var name = (spec["name"]?.stringValue ?? "Imported").trimmingCharacters(in: .whitespacesAndNewlines)
        if name.isEmpty { name = "Imported" }
        let names = Set(profileArray.map(\.name))
        if names.contains(name) {
            var i = 2
            while names.contains("\(name) \(i)") { i += 1 }
            name = "\(name) \(i)"
        }
        let profile = Profile(id: makeId("prf"), name: name, nodes: nodes, edges: draftEdges,
                              createdAt: nowMs(), updatedAt: nowMs(), autolife: nil)
        profileArray.append(profile)
        emitChanged()
        return profile
    }

    public func getProfile(_ key: String) -> Profile? {
        lock.lock(); defer { lock.unlock() }
        return profileArray.first { $0.id == key }
    }

    /// 按 id、id 前缀、名称(忽略大小写)或唯一部分名称解析。
    public func resolveProfile(_ key: String?) -> Profile? {
        lock.lock(); defer { lock.unlock() }
        guard let key, !key.isEmpty else { return nil }
        if let exact = profileArray.first(where: { $0.id == key }) { return exact }
        let byPrefix = profileArray.filter { $0.id.hasPrefix(key) }
        if byPrefix.count == 1 { return byPrefix[0] }
        let lower = key.lowercased()
        let byName = profileArray.filter { $0.name.lowercased() == lower }
        if byName.count == 1 { return byName[0] }
        let byPartial = profileArray.filter { $0.name.lowercased().contains(lower) }
        if byPartial.count == 1 { return byPartial[0] }
        return nil
    }

    public var profileCount: Int {
        lock.lock(); defer { lock.unlock() }
        return profileArray.count
    }
    public var allProfiles: [Profile] {
        lock.lock(); defer { lock.unlock() }
        return profileArray
    }

    // ---------------- nodes ----------------

    func assertNodeUnique(_ profile: inout Profile, _ node: Node) throws {
        guard ["input", "device", "application", "soundcard"].contains(node.kind) else { return }
        let key = SonicanvasKit.nodeKey(node)
        for other in profile.nodes where other.id != node.id && other.kind == node.kind && SonicanvasKit.nodeKey(other) == key {
            throw ModelError("节点已存在：\(node.ref?.name ?? node.kind)（同设备/应用的节点不能重复添加）")
        }
    }

    @discardableResult
    public func addNode(_ profileKey: String, _ spec: JSONValue) throws -> Node {
        lock.lock(); defer { lock.unlock() }
        let idx = try profileIndexOrThrow(profileKey)
        let node = try createNode(spec, separatorDefault: separatorDefaultPreset)
        try assertNodeUnique(&profileArray[idx], node)
        profileArray[idx].nodes.append(node)
        profileArray[idx].updatedAt = nowMs()
        emitChanged()
        return node
    }

    @discardableResult
    public func updateNode(_ profileKey: String, _ nodeKey: String, _ patch: JSONValue) throws -> Node {
        lock.lock(); defer { lock.unlock() }
        let (pIdx, nIdx) = try nodeIndexOrThrow(profileKey, nodeKey)
        let pid = profileArray[pIdx].id
        let nodeId = profileArray[pIdx].nodes[nIdx].id
        var node = profileArray[pIdx].nodes[nIdx]
        let kind = node.kind
        let type = node.type
        var p = node.params

        if let v = patch["volume"]?.asDoubleLoose { p.volume = min(1, max(0, v)) }
        if let v = patch["muted"] { p.muted = v.boolOrFalse }
        if let v = patch["pinned"] { p.pinned = v.boolValue }
        if let v = patch["mono"], type == "source" { p.mono = v.boolValue }
        if let v = patch["name"]?.stringValue {
            let n = v.trimmingCharacters(in: .whitespacesAndNewlines)
            if n.isEmpty { throw ModelError("node name cannot be empty") }
            if type == "processor" { p.name = n }
            else { node.ref?.name = n }
        }
        if let v = patch["muteOriginal"], kind == "application" { node.ref?.muteOriginal = v.boolValue }
        if let v = patch["filterType"]?.stringValue, kind == "filter" {
            guard FILTER_TYPES.contains(v) else {
                throw ModelError("filterType must be one of \(FILTER_TYPES.joined(separator: ", "))")
            }
            p.filterType = v
        }
        if let v = patch["sepPreset"]?.stringValue, kind == "separator" {
            guard SEPARATOR_PRESETS.contains(v) else {
                throw ModelError("sepPreset must be one of \(SEPARATOR_PRESETS.joined(separator: ", "))")
            }
            p.sepPreset = v
        }
        if let v = patch["freq"]?.asDoubleLoose {
            if kind == "filter" { p.freq = min(20000, max(20, v)) }
            if kind == "tone" { p.freq = min(20000, max(20, v)) }
        }
        if let v = patch["amp"]?.asDoubleLoose, kind == "tone" { p.amp = min(1, max(0, v)) }
        if kind == "seq" {
            if let step = patch["step"]?.objectValue {
                guard let i = roundedInt(step["i"]), i >= 0, i < SEQ_STEPS else {
                    throw ModelError("step.i out of range: \(step["i"]?.coercedString ?? "?")")
                }
                if let on = step["on"] { p.steps![i].on = on.boolOrFalse }
                if let note = step["note"]?.asDoubleLoose {
                    p.steps![i].note = Int(min(127, max(0, note.rounded())))
                }
            }
            if let steps = patch["steps"]?.arrayValue {
                var next: [SeqStep] = []
                for i in 0..<SEQ_STEPS {
                    let s = i < steps.count ? steps[i] : nil
                    let note = min(127, max(0, roundedInt(s?["note"] ?? .int(60)) ?? 0))
                    next.append(SeqStep(on: s?["on"]?.boolValue == true, note: Int(note)))
                }
                p.steps = next
            }
            if let v = patch["bpm"]?.asDoubleLoose { p.bpm = Int(min(300, max(30, v.rounded()))) }
            if let v = patch["division"], !v.isNull {
                guard let d = roundedInt(v), SEQ_DIVISIONS.contains(d) else {
                    throw ModelError("division must be one of \(SEQ_DIVISIONS.map(String.init).joined(separator: ", "))（每拍步数）")
                }
                p.division = d
            }
            if let v = patch["gate"]?.asDoubleLoose { p.gate = min(1, max(0.05, v)) }
            if let v = patch["playing"] { p.playing = v.boolValue }
        }
        if let v = patch["on"], kind == "tone" || kind == "player" {
            p.on = v.boolOrFalse && (kind != "player" || p.file != nil)
        }
        if let v = patch["file"], kind == "player" {
            p.file = v.isNull ? nil : v.stringValue
            if p.file == nil { p.on = false }
            else { node.ref?.name = (p.file! as NSString).lastPathComponent } // 卡片标题 = 文件名
        }
        if let v = patch["loop"], kind == "player" { p.loop = v.boolValue }
        if let entries = patch["pluginParams"], kind == "plugin" {
            guard let obj = entries.objectValue else {
                throw ModelError("pluginParams must be an object of {paramId: number}")
            }
            var next = p.pluginParams ?? [:]
            for (k, v) in obj {
                guard let n = v.asDoubleLoose, n.isFinite else {
                    throw ModelError("pluginParams[\(k)] must be a finite number")
                }
                next[k] = n
            }
            p.pluginParams = next
        }
        if let v = roundedInt(patch["x"]) { node.x = v }
        if let v = roundedInt(patch["y"]) { node.y = v }
        if let raw = patch["channels"], !raw.isNull, kind != "mixer", kind != "separator" {
            guard let ch = roundedInt(raw), ch >= 1, ch <= 64 else {
                throw ModelError("channels must be an integer between 1 and 64")
            }
            node.channels = ch
            if kind == "soundcard" { node.inChannels = ch } // 声卡两侧端口数恒一致
        }
        if let raw = patch["inChannels"], !raw.isNull, type == "processor", kind != "separator" {
            guard let ch = roundedInt(raw), ch >= 1, ch <= 64 else {
                throw ModelError("inChannels must be an integer between 1 and 64")
            }
            node.inChannels = ch
            if kind == "mixer" {
                let old = p.inputGains ?? []
                p.inputGains = defaultInputGains(ch).enumerated().map { i, _ in i < old.count ? old[i] : 1 }
            }
        }
        if let ig = patch["inputGain"]?.objectValue, kind == "mixer" {
            guard let port = roundedInt(ig["port"]), port >= 0, port < node.inChannels else {
                throw ModelError("inputGain.port out of range: \(ig["port"]?.coercedString ?? "?")")
            }
            let v = min(1, max(0, ig["volume"]?.asDoubleLoose ?? 0))
            if p.inputGains == nil { p.inputGains = defaultInputGains(node.inChannels) }
            p.inputGains![port] = v
        }
        node.params = p
        profileArray[pIdx].nodes[nIdx] = node
        if patch["channels"] != nil || patch["inChannels"] != nil {
            pruneEdges(&profileArray[pIdx])
        }
        profileArray[pIdx].updatedAt = nowMs()
        // 纯参数变更(滑杆拖动)不改图拓扑、不启停端点 —— 标记 fastSync 短去抖
        let keys = patch.objectValue?.keys.filter { !patch[$0]!.isNull || $0 != "file" } ?? []
        var fastSync = !keys.isEmpty
        for k in keys where !FAST_SYNC_PARAMS.contains(k) { fastSync = false }
        emitChanged(fastSync ? ChangeMeta(fastSync: true) : nil)
        _ = nodeId; _ = pid
        return profileArray[pIdx].nodes[nIdx]
    }

    /// 删除节点。source="user" 时登记 userHidden(TTL 内不自动复活);source="auto" 不登记。
    @discardableResult
    public func removeNode(_ profileKey: String, _ nodeKey: String, source: String = "user") throws -> JSONValue {
        lock.lock(); defer { lock.unlock() }
        let (pIdx, nIdx) = try nodeIndexOrThrow(profileKey, nodeKey)
        let pid = profileArray[pIdx].id
        let node = profileArray[pIdx].nodes[nIdx]
        profileArray[pIdx].nodes.remove(at: nIdx)
        profileArray[pIdx].edges.removeAll { $0.from.node == node.id || $0.to.node == node.id }
        if case .object(var lv) = levels {
            if var nodes = lv[pid]?.objectValue?["nodes"]?.objectValue {
                nodes.removeValue(forKey: node.id)
                lv[pid] = .object((lv[pid]?.objectValue ?? [:]).merging(["nodes": .object(nodes)]) { _, new in new })
            }
            levels = .object(lv)
        }
        if source == "user" { userHidden["\(pid)|\(SonicanvasKit.nodeKey(node))"] = nowMs() }
        profileArray[pIdx].updatedAt = nowMs()
        emitChanged()
        return ["removed": .string(node.id)]
    }

    /// 用户删除记忆是否仍在有效期(默认 60s)。
    public func isUserHidden(_ profileId: String, _ key: String, ttlMs: Int64 = 60_000) -> Bool {
        lock.lock(); defer { lock.unlock() }
        guard let ts = userHidden["\(profileId)|\(key)"] else { return false }
        if nowMs() - ts >= ttlMs {
            userHidden.removeValue(forKey: "\(profileId)|\(key)")
            return false
        }
        return true
    }

    func clearUserHidden(_ profileId: String, _ key: String) {
        lock.lock(); defer { lock.unlock() }
        userHidden.removeValue(forKey: "\(profileId)|\(key)")
    }

    public func resolveNode(_ profile: Profile, _ key: String?) -> Node? {
        guard let key, !key.isEmpty else { return nil }
        let byId = profile.nodes.filter { $0.id.hasPrefix(key) }
        if byId.count == 1 { return byId[0] }
        if let idx = Int(key), idx >= 1, idx <= profile.nodes.count { return profile.nodes[idx - 1] }
        let lower = key.lowercased()
        let byName = profile.nodes.filter { n in
            let label = n.type == "processor" ? n.params.name : n.ref?.name
            return label?.lowercased() == lower
        }
        if byName.count == 1 { return byName[0] }
        return nil
    }

    /// 全局查找节点(录音等跨 profile 操作用)。
    public func findNode(_ nodeId: String) -> (profile: Profile, node: Node)? {
        lock.lock(); defer { lock.unlock() }
        for profile in profileArray {
            if let node = profile.nodes.first(where: { $0.id == nodeId }) { return (profile, node) }
        }
        return nil
    }

    // ---------------- edges(声道级连线) ----------------

    @discardableResult
    public func addEdge(_ profileKey: String, _ spec: JSONValue) throws -> Edge {
        lock.lock(); defer { lock.unlock() }
        let pIdx = try profileIndexOrThrow(profileKey)
        var edge = try createEdge(from: spec["from"], to: spec["to"], muted: spec["muted"], midi: spec["midi"]?.boolValue)
        let profile = profileArray[pIdx]
        let byId = Dictionary(profile.nodes.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        guard let from = byId[edge.from.node] else { throw ModelError("node not found: \(edge.from.node)") }
        guard let to = byId[edge.to.node] else { throw ModelError("node not found: \(edge.to.node)") }
        if to.kind == "application" {
            throw ModelError("无法直接向应用「\(to.ref?.name ?? to.id)」的采集端送数据：系统不支持进程音频注入（经环回虚拟设备中转与直连语义不符）")
        }
        if edge.midi == true || midiOutCount(from) > 0 {
            // MIDI 连线:midi/seq 源 → 乐器插件/Block(各 1 个 MIDI 端口)
            if midiOutCount(from) == 0 { throw ModelError("MIDI 连线的源必须是 MIDI 设备或音序器节点") }
            if midiInCount(to) == 0 {
                throw ModelError("「\(to.params.name ?? to.ref?.name ?? to.kind)」不接收 MIDI(只有乐器插件有 MIDI 输入端口)")
            }
            edge.midi = true
            if profile.edges.contains(where: { $0.midi == true && $0.from.node == edge.from.node && $0.to.node == edge.to.node }) {
                throw ModelError("连线已存在")
            }
        } else {
            if outPortCount(from) == 0 { throw ModelError("\(from.kind) 节点没有输出端口") }
            if inPortCount(to) == 0 { throw ModelError("\(to.kind) 节点没有输入端口") }
            if edge.from.ch >= outPortCount(from) {
                throw ModelError("源端口越界：\(edge.from.ch)（共 \(outPortCount(from)) 个输出端口）")
            }
            if edge.to.ch >= inPortCount(to) {
                throw ModelError("目标端口越界：\(edge.to.ch)（共 \(inPortCount(to)) 个输入端口）")
            }
            if profile.edges.contains(where: { SonicanvasKit.edgeKey($0) == SonicanvasKit.edgeKey(edge) }) {
                throw ModelError("连线已存在")
            }
            if reaches(profile.nodes, profile.edges, edge.to.node, edge.from.node) {
                throw ModelError("adding this edge would create a feedback loop")
            }
        }
        profileArray[pIdx].edges.append(edge)
        // 用户在自动节点上连线 = 采纳:置 pinned,自动生命周期不再回收
        for n in [from.id, to.id] {
            if let idx = profileArray[pIdx].nodes.firstIndex(where: { $0.id == n }),
               profileArray[pIdx].nodes[idx].params.origin == "auto" {
                profileArray[pIdx].nodes[idx].params.pinned = true
                clearUserHidden(profileArray[pIdx].id, SonicanvasKit.nodeKey(profileArray[pIdx].nodes[idx]))
            }
        }
        profileArray[pIdx].updatedAt = nowMs()
        emitChanged()
        return edge
    }

    /// 连线属性更新:muted(点击连线 静音/恢复)。解除静音重跑可达性检测(防环)。
    @discardableResult
    public func updateEdge(_ profileKey: String, _ edgeKey: String, _ patch: JSONValue) throws -> Edge {
        lock.lock(); defer { lock.unlock() }
        let pIdx = try profileIndexOrThrow(profileKey)
        let profile = profileArray[pIdx]
        guard let eIdx = findEdgeIndex(profile, edgeKey) else {
            throw ModelError("edge not found: \(edgeKey)")
        }
        if let mutedPatch = patch["muted"] {
            let target = profile.edges[eIdx]
            let unmuting = target.muted == true && !(mutedPatch.boolValue ?? false)
            if unmuting {
                let others = profile.edges.filter { $0.id != target.id }
                if reaches(profile.nodes, others, target.to.node, target.from.node) {
                    throw ModelError("unmuting this edge would create a feedback loop")
                }
            }
            profileArray[pIdx].edges[eIdx].muted = mutedPatch.boolValue
        }
        profileArray[pIdx].updatedAt = nowMs()
        emitChanged()
        return profileArray[pIdx].edges[eIdx]
    }

    @discardableResult
    public func removeEdge(_ profileKey: String, _ edgeSpec: String) throws -> JSONValue {
        lock.lock(); defer { lock.unlock() }
        let pIdx = try profileIndexOrThrow(profileKey)
        let profile = profileArray[pIdx]
        guard let eIdx = findEdgeIndex(profile, edgeSpec) else {
            throw ModelError("edge not found: \(edgeSpec)")
        }
        let id = profile.edges[eIdx].id
        profileArray[pIdx].edges.remove(at: eIdx)
        profileArray[pIdx].updatedAt = nowMs()
        emitChanged()
        return ["removed": .string(id)]
    }

    func findEdgeIndex(_ profile: Profile, _ key: String) -> Int? {
        profile.edges.firstIndex { $0.id == key || $0.id.hasPrefix(key) }
    }

    // ---------------- undo / redo(快照式) ----------------

    @discardableResult
    public func captureUndo(_ profileKey: String) throws -> Int {
        lock.lock(); defer { lock.unlock() }
        let idx = try profileIndexOrThrow(profileKey)
        let pid = profileArray[idx].id
        if var top = undoStack.last, top.profileId == pid, nowMs() - top.at < 600 {
            top.at = nowMs() // 窗口顺延:批删期间的连续请求持续合并为一步
            undoStack[undoStack.count - 1] = top
            return undoStack.count
        }
        let redoBackup = redoStack
        redoStack = []
        undoStack.append(UndoEntry(profileId: pid, snap: profileArray[idx], at: nowMs(), redoBackup: redoBackup))
        if undoStack.count > RoutingEngine.UNDO_LIMIT { undoStack.removeFirst() }
        return undoStack.count
    }

    public func undoDepth() -> Int { lock.lock(); defer { lock.unlock() } ; return undoStack.count }
    public func redoDepth() -> Int { lock.lock(); defer { lock.unlock() } ; return redoStack.count }

    /// 变更抛错时回退栈(含恢复被清空的 redo)。
    public func discardUndoAbove(_ depth: Int) {
        lock.lock(); defer { lock.unlock() }
        while undoStack.count > depth {
            let entry = undoStack.removeLast()
            if !entry.redoBackup.isEmpty { redoStack = entry.redoBackup }
        }
    }

    @discardableResult
    public func undo() -> JSONValue {
        lock.lock(); defer { lock.unlock() }
        guard let entry = undoStack.popLast() else { return ["undone": false] }
        guard let idx = profileArray.firstIndex(where: { $0.id == entry.profileId }) else { return undo() }
        redoStack.append(UndoEntry(profileId: entry.profileId, snap: profileArray[idx], at: nowMs(), redoBackup: []))
        profileArray[idx] = entry.snap
        emitChanged()
        return ["undone": true, "profileId": .string(entry.profileId)]
    }

    @discardableResult
    public func redo() -> JSONValue {
        lock.lock(); defer { lock.unlock() }
        guard let entry = redoStack.popLast() else { return ["redone": false] }
        guard let idx = profileArray.firstIndex(where: { $0.id == entry.profileId }) else { return redo() }
        undoStack.append(UndoEntry(profileId: entry.profileId, snap: profileArray[idx], at: 0, redoBackup: []))
        profileArray[idx] = entry.snap
        emitChanged()
        return ["redone": true, "profileId": .string(entry.profileId)]
    }

    // ---------------- levels ----------------

    public func levelsSnapshot() -> JSONValue { levels }

    /// 供 GUI/调试:从 levels 派生每个节点的 in/out RMS。
    public func tap(_ profileKey: String) throws -> JSONValue {
        lock.lock(); defer { lock.unlock() }
        let idx = try profileIndexOrThrow(profileKey)
        let profile = profileArray[idx]
        let lv = levels[profile.id]?["nodes"]?.objectValue ?? [:]
        var nodes: [String: JSONValue] = [:]
        for node in profile.nodes {
            let e = lv[node.id]
            nodes[node.id] = .obj([
                ("id", .string(node.id)), ("kind", .string(node.kind)),
                ("in", .double(e?["in"]?.doubleValue ?? 0)), ("out", .double(e?["out"]?.doubleValue ?? 0)),
            ])
        }
        return .obj([("profileId", .string(profile.id)), ("nodes", .object(nodes))])
    }

    public func snapshot() -> JSONValue {
        lock.lock(); defer { lock.unlock() }
        return .obj([
            ("version", .int(Int64(CONFIG_VERSION))),
            ("revision", .int(revision)),
            ("profiles", .array(profileArray.map { $0.json })),
            ("meta", .object(meta)),
            ("blocks", .array(blockList.map { $0.json })),
        ])
    }

    // ---------------- Block 库(v14) ----------------

    public func listBlocks() -> JSONValue {
        lock.lock(); defer { lock.unlock() }
        return .array(blockList.map { b in .obj([
            ("id", b.id.map { .string($0) }),
            ("name", b.name.map { .string($0) }),
            ("nodes", .int(Int64(b.nodes.count))),
            ("inputs", .int(Int64(b.inputs.count))),
            ("outputs", .int(Int64(b.outputs.count))),
            ("midiIns", .int(Int64(b.midiIns?.count ?? 0))),
            ("createdAt", b.createdAt.map { .int($0) }),
        ]) })
    }

    public func getBlockDef(_ id: String) -> BlockDef? {
        lock.lock(); defer { lock.unlock() }
        return blockList.first { $0.id == id }
    }

    /// 画布多选 → 存为 Block:抽取所选节点与两端都在选择内的连线,坐标归一,端口自动推导。
    @discardableResult
    public func saveBlockFromSelection(_ profileKey: String, _ nodeIds: [String], _ name: String?) throws -> BlockDef {
        lock.lock(); defer { lock.unlock() }
        let idx = try profileIndexOrThrow(profileKey)
        let profile = profileArray[idx]
        let n = (name ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if n.isEmpty { throw ModelError("Block 名称不能为空") }
        let ids = Array(Set(nodeIds))
        if ids.isEmpty { throw ModelError("至少选择一个节点") }
        var nodes: [Node] = []
        for id in ids {
            guard let node = profile.nodes.first(where: { $0.id == id }) else {
                throw ModelError("node not found: \(id)")
            }
            if !BLOCK_INNER_KINDS.contains(node.kind) {
                throw ModelError("「\(node.params.name ?? node.ref?.name ?? node.kind)」不能进入 Block（仅 \(BLOCK_INNER_KINDS.joined(separator: "/"));设备/应用/MIDI 设备是全局资源，Block v1 不嵌套）")
            }
            nodes.append(node)
        }
        let idSet = Set(ids)
        var edges = profile.edges.filter { idSet.contains($0.from.node) && idSet.contains($0.to.node) }
        let minX = nodes.map { Double($0.x ?? 0) }.min() ?? 0
        let minY = nodes.map { Double($0.y ?? 0) }.min() ?? 0
        for i in nodes.indices {
            nodes[i].x = Int((Double(nodes[i].x ?? 0) - minX).rounded())
            nodes[i].y = Int((Double(nodes[i].y ?? 0) - minY).rounded())
            nodes[i].params.origin = nil // 库内定义与画布生命周期无关
            nodes[i].params.pinned = nil
        }
        for i in edges.indices { edges[i].muted = edges[i].muted ?? false }
        let ports = deriveBlockPorts(nodes, edges)
        let def = BlockDef(name: n, nodes: nodes, edges: edges, inputs: ports.inputs,
                           outputs: ports.outputs, midiIns: ports.midiIns,
                           id: makeId("blk"), createdAt: nowMs())
        blockList.append(def)
        emitChanged()
        return def
    }

    /// 导入 Block 定义(.scblock JSON):校验结构与 kinds,端口重推导,id 重生成、重名加序号。
    @discardableResult
    public func importBlockDef(_ spec: JSONValue) throws -> BlockDef {
        lock.lock(); defer { lock.unlock() }
        guard let rawNodes = spec["nodes"]?.arrayValue, let rawEdges = spec["edges"]?.arrayValue else {
            throw ModelError("invalid block payload: expect {name, nodes[], edges[]}")
        }
        if rawNodes.count > 50 || rawEdges.count > 500 {
            throw ModelError("block too large: max 50 nodes / 500 edges")
        }
        var nodes: [Node] = []
        for raw in rawNodes {
            guard let data = raw.encodedData(), let node = try? JSONDecoder().decode(Node.self, from: data),
                  let kind = raw["kind"]?.stringValue, BLOCK_INNER_KINDS.contains(kind) else {
                throw ModelError("Block 内不允许 \(raw["kind"]?.stringValue ?? "?") 节点")
            }
            nodes.append(node)
        }
        var edges: [Edge] = []
        let nodeIds = Set(nodes.map(\.id))
        for raw in rawEdges {
            guard let data = raw.encodedData(), let edge = try? JSONDecoder().decode(Edge.self, from: data),
                  let fn = edge.from.node.nilIfEmpty, let tn = edge.to.node.nilIfEmpty,
                  nodeIds.contains(fn), nodeIds.contains(tn) else { continue }
            edges.append(edge)
        }
        let ports = deriveBlockPorts(nodes, edges)
        var name = (spec["name"]?.stringValue ?? "Block").trimmingCharacters(in: .whitespacesAndNewlines)
        if name.isEmpty { name = "Block" }
        let names = Set(blockList.compactMap(\.name))
        if names.contains(name) {
            var i = 2
            while names.contains("\(name) \(i)") { i += 1 }
            name = "\(name) \(i)"
        }
        let def = BlockDef(name: name, nodes: nodes, edges: edges, inputs: ports.inputs,
                           outputs: ports.outputs, midiIns: ports.midiIns,
                           id: makeId("blk"), createdAt: nowMs())
        blockList.append(def)
        emitChanged()
        return def
    }

    @discardableResult
    public func removeBlock(_ id: String) throws -> JSONValue {
        lock.lock(); defer { lock.unlock() }
        guard blockList.contains(where: { $0.id == id }) else { throw ModelError("block not found: \(id)") }
        blockList.removeAll { $0.id == id }
        emitChanged()
        return ["removed": .string(id)]
    }

    /// 库 → 画布:实例节点内嵌定义副本(自包含)。
    @discardableResult
    public func placeBlock(_ profileKey: String, _ blockId: String, x: JSONValue? = nil, y: JSONValue? = nil) throws -> Node {
        lock.lock(); defer { lock.unlock() }
        guard let def = blockList.first(where: { $0.id == blockId }) else {
            throw ModelError("block not found: \(blockId)")
        }
        var spec: [String: JSONValue] = ["kind": .string("block"), "block": def.json]
        if let x { spec["x"] = x }
        if let y { spec["y"] = y }
        return try addNode(profileKey, .object(spec))
    }

    /// 解散 Block 回画布:内部节点以新 id 落回,内部线全数重建,外部线按端口映射改接。
    @discardableResult
    public func dissolveBlock(_ profileKey: String, _ nodeKey: String) throws -> JSONValue {
        lock.lock(); defer { lock.unlock() }
        let (pIdx, nIdx) = try nodeIndexOrThrow(profileKey, nodeKey)
        let blockNode = profileArray[pIdx].nodes[nIdx]
        guard blockNode.kind == "block" else { throw ModelError("只有 Block 节点可以解散") }
        let def = blockNode.block ?? BlockDef(name: "Block", nodes: [], edges: [], inputs: [], outputs: [], midiIns: [])
        var idMap: [String: String] = [:]
        var placed: [Node] = []
        for inner in def.nodes {
            var clone = inner
            clone.id = makeId("nd")
            clone.params.origin = "manual"
            clone.params.pinned = true
            clone.x = Int(Double(blockNode.x ?? 0) + Double(inner.x ?? 0).rounded())
            clone.y = Int(Double(blockNode.y ?? 0) + Double(inner.y ?? 0).rounded())
            idMap[inner.id] = clone.id
            placed.append(clone)
        }
        var newEdges: [Edge] = []
        for e in def.edges {
            var clone = e
            clone.id = makeId("ed")
            clone.from.node = idMap[e.from.node] ?? clone.from.node
            clone.to.node = idMap[e.to.node] ?? clone.to.node
            newEdges.append(clone)
        }
        // 外部线改接(与编译期展开同映射规则)
        func port(_ list: [BlockPortRef], _ i: Int) -> EdgeEndpoint? {
            guard i < list.count, let n = idMap[list[i].node] else { return nil }
            return EdgeEndpoint(node: n, ch: list[i].ch ?? 0)
        }
        for e in profileArray[pIdx].edges {
            guard e.from.node == blockNode.id || e.to.node == blockNode.id else { continue }
            var clone = e
            clone.id = makeId("ed")
            var drop = false
            if e.from.node == blockNode.id {
                if e.midi == true { drop = true } // Block 无 MIDI 出口
                else if let m = port(def.outputs, e.from.ch) { clone.from = m }
                else { drop = true }
            }
            if e.to.node == blockNode.id {
                if e.midi == true {
                    for mi in def.midiIns ?? [] {
                        var fan = clone
                        fan.id = makeId("ed")
                        fan.to = EdgeEndpoint(node: idMap[mi.node] ?? mi.node, ch: 0)
                        newEdges.append(fan)
                    }
                    drop = true
                } else if let m = port(def.inputs, e.to.ch) {
                    clone.to = EdgeEndpoint(node: m.node, ch: m.ch)
                } else { drop = true }
            }
            if !drop { newEdges.append(clone) }
        }
        profileArray[pIdx].nodes.removeAll { $0.id == blockNode.id }
        profileArray[pIdx].nodes.append(contentsOf: placed)
        profileArray[pIdx].edges.removeAll { $0.from.node == blockNode.id || $0.to.node == blockNode.id }
        profileArray[pIdx].edges.append(contentsOf: newEdges)
        profileArray[pIdx].updatedAt = nowMs()
        emitChanged()
        return ["removed": .string(blockNode.id), "nodes": .array(placed.map { .string($0.id) })]
    }

    // ---------------- internals ----------------

    /// True if `from` 经由现有连线可达 `to`(加边防环;静音边不参与)。
    func reaches(_ nodes: [Node], _ edges: [Edge], _ fromId: String, _ toId: String) -> Bool {
        var adj: [String: [String]] = [:]
        for e in edges {
            if e.muted == true { continue }
            adj[e.from.node, default: []].append(e.to.node)
        }
        var seen = Set<String>()
        var stack = [fromId]
        while let cur = stack.popLast() {
            if cur == toId { return true }
            if seen.contains(cur) { continue }
            seen.insert(cur)
            stack.append(contentsOf: adj[cur] ?? [])
        }
        return false
    }

    func profileOrThrow(_ key: String) throws -> Profile {
        guard let p = resolveProfile(key) else { throw ModelError("profile not found: \(key)") }
        return p
    }

    func profileIndexOrThrow(_ key: String) throws -> Int {
        guard let p = resolveProfile(key), let idx = profileArray.firstIndex(where: { $0.id == p.id }) else {
            throw ModelError("profile not found: \(key)")
        }
        return idx
    }

    func nodeIndexOrThrow(_ profileKey: String, _ nodeKey: String) throws -> (Int, Int) {
        let pIdx = try profileIndexOrThrow(profileKey)
        guard let node = resolveNode(profileArray[pIdx], nodeKey),
              let nIdx = profileArray[pIdx].nodes.firstIndex(where: { $0.id == node.id }) else {
            throw ModelError("node not found: \(nodeKey)")
        }
        return (pIdx, nIdx)
    }

    func emitChanged(_ meta: ChangeMeta? = nil) {
        lock.lock()
        revision += 1 // 契约 §3.2/§5:任何 Mutate → revision++(含 undo/redo/preferences)
        lock.unlock()
        emit(.profiles(snapshot(), meta))
        scheduleSave()
    }

    func scheduleSave() {
        guard store != nil else { return }
        saveWork?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self, let store = self.store else { return }
            self.lock.lock()
            let snap = self.snapshot()
            self.lock.unlock()
            store.save(snap)
        }
        saveWork = work
        DispatchQueue.global().asyncAfter(deadline: .now() + 0.12, execute: work)
    }

    public func flushSync() {
        saveWork?.cancel(); saveWork = nil
        if let store { store.save(snapshot()) }
    }

    public func stop() { flushSync() }
}

extension String {
    var nilIfEmpty: String? { isEmpty ? nil : self }
}

extension JSONValue {
    var isNilLike: Bool {
        if case .null = self { return true }
        return false
    }
}

func firstTruthy(_ vals: JSONValue?...) -> JSONValue? {
    for v in vals {
        if let v, v.truthy { return v }
    }
    return nil
}

extension RoutingEngine {
    /// updatePreferences(patch):合并白名单布尔键 → 持久化 + preferences 事件。
    @discardableResult
    public func updatePreferences(_ patch: JSONValue) -> JSONValue {
        lock.lock(); defer { lock.unlock() }
        var cur = meta["preferences"]?.objectValue ?? [:]
        for k in RoutingEngine.PREFERENCE_KEYS {
            if let v = patch[k] { cur[k] = .bool(v.boolValue ?? false) }
        }
        meta["preferences"] = .object(cur)
        emitChanged()
        let prefs = getPreferences()
        emit(.preferences(prefs))
        return prefs
    }
}
