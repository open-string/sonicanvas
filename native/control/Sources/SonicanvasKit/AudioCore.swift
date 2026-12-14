import Foundation

/// 定位 Swift 助手二进制(env 覆盖 → 仓库 bin/sc-audio)。返回 [exe, 预置参数...]。
public func defaultHelperCmd(root: String) -> [String]? {
    if let env = ProcessInfo.processInfo.environment["SONICANVAS_AUDIO_HELPER"] {
        let parts = env.split(separator: " ").map(String.init).filter { !$0.isEmpty }
        if !parts.isEmpty { return parts }
    }
    let path = root + "/bin/sc-audio"
    return fileExists(path) ? [path] : nil
}

/// WebKit GPU 音频代理进程名(Safari 的音频在每窗口 GPU 进程里)。
let WEBKIT_GPU = "com.apple.WebKit.GPU"
func isWebkitGpu(_ a: JSONValue) -> Bool {
    a["name"]?.stringValue == WEBKIT_GPU || a["bundleId"]?.stringValue == WEBKIT_GPU
}

/// 把 WebKit GPU 进程的音频活动并入其宿主应用行(audiocore.js mergeWebkitProxyApps)。
public func mergeWebkitProxyApps(_ rawApps: [JSONValue]) -> [JSONValue] {
    let gpus = rawApps.filter(isWebkitGpu)
    if gpus.isEmpty { return rawApps }
    guard let host = rawApps.first(where: {
        !isWebkitGpu($0) && ($0["bundleId"]?.stringValue == "com.apple.Safari" || $0["name"]?.stringValue == "Safari")
    }) else { return rawApps }
    func dedupeById(_ rows: [JSONValue]) -> [JSONValue] {
        var seen = Set<JSONValue>()
        var out: [JSONValue] = []
        for d in rows {
            if seen.insert(d["id"] ?? .null).inserted { out.append(d) }
        }
        return out
    }
    let activeGpu = gpus.first { $0["playing"]?.boolValue == true || $0["recording"]?.boolValue == true } ?? gpus[0]
    var hostActive = host["playing"]?.boolValue == true || host["recording"]?.boolValue == true
    var merged = host.objectValue ?? [:]
    merged["pid"] = hostActive ? host["pid"] : activeGpu["pid"]
    for flag in ["playing", "recording", "audioActive"] {
        merged[flag] = .bool(host[flag]?.boolValue == true || gpus.contains { $0[flag]?.boolValue == true })
    }
    hostActive = host["playing"]?.boolValue == true || host["recording"]?.boolValue == true
    var inDev = Set<String>()
    for src in [host] + gpus {
        for d in src["inputDevices"]?.arrayValue ?? [] {
            if let id = d.coercedString { inDev.insert(id) }
        }
    }
    merged["inputDevices"] = .array(inDev.sorted().map { .string($0) })
    merged["outputDeviceInfo"] = .array(dedupeById((host["outputDeviceInfo"]?.arrayValue ?? []) + gpus.flatMap { $0["outputDeviceInfo"]?.arrayValue ?? [] }))
    merged["inputDeviceInfo"] = .array(dedupeById((host["inputDeviceInfo"]?.arrayValue ?? []) + gpus.flatMap { $0["inputDeviceInfo"]?.arrayValue ?? [] }))
    merged["proxied"] = true
    return (rawApps.filter { $0 != host && !isWebkitGpu($0) }) + [.object(merged)]
}

/// 把 helper 音频进程并入其归责宿主应用行(Chrome/Electron 多进程;audiocore.js mergeHelperApps)。
public func mergeHelperApps(_ rawApps: [JSONValue]) -> [JSONValue] {
    var byHost: [Int64: [JSONValue]] = [:]
    for a in rawApps {
        if let hp = a["hostPid"]?.doubleValue, hp > 0, let hn = a["hostName"]?.stringValue, !hn.isEmpty {
            byHost[Int64(hp), default: []].append(a)
        }
    }
    if byHost.isEmpty { return rawApps }
    func dedupeById(_ rows: [JSONValue]) -> [JSONValue] {
        var seen = Set<JSONValue>()
        var out: [JSONValue] = []
        for d in rows {
            if seen.insert(d["id"] ?? .null).inserted { out.append(d) }
        }
        return out
    }
    var out = rawApps.filter { !(($0["hostPid"]?.doubleValue ?? 0) > 0 && $0["hostName"]?.stringValue != nil) }
    for (hostPid, group) in byHost.sorted(by: { $0.key < $1.key }) {
        var host: JSONValue? = nil
        if let hostIdx = out.firstIndex(where: { $0["pid"]?.intValue == Int(hostPid) }) {
            host = out.remove(at: hostIdx)
        }
        var rows: [JSONValue] = group
        if let host { rows = [host] + group }
        let active: JSONValue = rows.first { $0["playing"]?.boolValue == true }
            ?? rows.first { $0["recording"]?.boolValue == true }
            ?? rows[0]
        let hostName = group[0]["hostName"]?.stringValue ?? ""
        var merged: [String: JSONValue] = (host ?? active).objectValue ?? [:]
        merged["name"] = .string(hostName)
        merged["pid"] = active["pid"] ?? .null
        merged["bundleId"] = host?["bundleId"] ?? group[0]["bundleId"] ?? .null
        merged["bundle"] = group[0]["hostBundle"] ?? host?["bundle"] ?? .string("")
        merged["isApp"] = true
        for flag in ["playing", "recording", "audioActive"] {
            merged[flag] = .bool(rows.contains { $0[flag]?.boolValue == true })
        }
        var inDev = Set<String>(), outDev = Set<String>()
        for r in rows {
            for d in r["inputDevices"]?.arrayValue ?? [] { if let s = d.coercedString { inDev.insert(s) } }
            for d in r["outputDevices"]?.arrayValue ?? [] { if let s = d.coercedString { outDev.insert(s) } }
        }
        merged["inputDevices"] = .array(inDev.sorted().map { .string($0) })
        merged["outputDevices"] = .array(outDev.sorted().map { .string($0) })
        merged["inputDeviceInfo"] = .array(dedupeById(rows.flatMap { $0["inputDeviceInfo"]?.arrayValue ?? [] }))
        merged["outputDeviceInfo"] = .array(dedupeById(rows.flatMap { $0["outputDeviceInfo"]?.arrayValue ?? [] }))
        merged["proxied"] = true
        var aliases = Set<String>()
        for r in rows {
            if let n = r["name"]?.stringValue, n != hostName { aliases.insert(n) }
        }
        merged["aliases"] = .array(aliases.sorted().map { .string($0) })
        out.append(.object(merged))
    }
    return out
}

/// Block 编译期展开(compileGraph 前置的纯数据变换):block 节点替换为
/// `blockId/internalId` 命名空间化的内部节点 + 内部线,外部线按端口映射改接;
/// MIDI 入线扇出到全部内部 MIDI 入口;静音的 Block 不展开。
/// aliases 回填 内部节点id -> {block, in?, out?}(Block 卡电平 = 出入口节点电平)。
public struct BlockAlias { public var block: String; public var isIn = false; public var isOut = false }
public typealias BlockAliases = [String: BlockAlias]

public func expandBlocks(_ profile: Profile, _ aliases: inout BlockAliases) -> (nodes: [Node], edges: [Edge]) {
    guard profile.nodes.contains(where: { $0.kind == "block" }) else { return (profile.nodes, profile.edges) }
    var nodes: [Node] = []
    var edges: [Edge] = []
    var inMap: [String: EdgeEndpoint] = [:]
    var outMap: [String: EdgeEndpoint] = [:]
    var midiInMap: [String: [String]] = [:]
    var blockIds = Set<String>()
    for n in profile.nodes {
        if n.kind != "block" { nodes.append(n); continue }
        blockIds.insert(n.id)
        if n.params.muted { continue }
        let def = n.block
        func ns(_ id: String) -> String { "\(n.id)/\(id)" }
        for inner in def?.nodes ?? [] {
            var clone = inner
            clone.id = ns(inner.id)
            nodes.append(clone)
        }
        for e in def?.edges ?? [] {
            var clone = e
            clone.from.node = ns(e.from.node)
            clone.to.node = ns(e.to.node)
            edges.append(clone)
        }
        for (i, p) in (def?.inputs ?? []).enumerated() {
            inMap["\(n.id):\(i)"] = EdgeEndpoint(node: ns(p.node), ch: p.ch ?? 0)
        }
        for (i, p) in (def?.outputs ?? []).enumerated() {
            outMap["\(n.id):\(i)"] = EdgeEndpoint(node: ns(p.node), ch: p.ch ?? 0)
        }
        midiInMap[n.id] = (def?.midiIns ?? []).map { ns($0.node) }
        for p in def?.outputs ?? [] {
            var a = aliases[ns(p.node)] ?? BlockAlias(block: n.id)
            a.isOut = true
            aliases[ns(p.node)] = a
        }
        for p in def?.inputs ?? [] {
            var a = aliases[ns(p.node)] ?? BlockAlias(block: n.id)
            a.isIn = true
            aliases[ns(p.node)] = a
        }
    }
    for e in profile.edges {
        var from = e.from
        var to = e.to
        if blockIds.contains(e.from.node) {
            if e.midi == true { continue } // Block 无 MIDI 出口
            guard let m = outMap["\(e.from.node):\(e.from.ch)"] else { continue }
            from = m
        }
        if blockIds.contains(e.to.node) {
            if e.midi == true {
                for tgt in midiInMap[e.to.node] ?? [] {
                    edges.append(Edge(id: e.id, from: from, to: EdgeEndpoint(node: tgt, ch: 0), muted: e.muted, midi: true))
                }
                continue
            }
            guard let m = inMap["\(e.to.node):\(e.to.ch)"] else { continue }
            to = m
        }
        edges.append(Edge(id: e.id, from: from, to: to, muted: e.muted, midi: e.midi))
    }
    return (nodes, edges)
}

public struct CoreGraph {
    public var profile: Profile?
    public var needSources: [String: JSONValue] = [:]   // nodeId -> {method, params}
    public var needOutputs: [String: JSONValue] = [:]   // hw:<id> -> {hwId, channels}
    public var graph: JSONValue = .obj([("nodes", .array([])), ("edges", .array([])), ("midi", .array([]))])
}

/// AudioCore —— 常驻 Swift 音频核(sc-audio core)的客户端(audiocore.js 全量移植):
/// compileGraph 单一编译器、端点并发同步、meters 回填、断路器、sysroute 助手。
/// open + 关键方法 open:sysroute 密闭测试注入桩子类。
open class AudioCore {
    public let engine: RoutingEngine
    public let helperCmd: [String]
    let logger: (String) -> Void
    let lock: NSRecursiveLock = SonicanvasControlLock.shared // 与 RoutingEngine 共用
    let eventQueue = DispatchQueue(label: "sc.core.events")     // 核事件串行处理(不占 reader 线程)
    let syncQueue = DispatchQueue(label: "sc.core.sync")        // 全量图同步互斥

    var proc: Process?
    var stdinFH: FileHandle?
    var seq: Int64 = 0
    var pending: [Int64: PendingCall] = [:]
    // pending 表专用锁:应答路径绝不等类锁(reader 线程 ↔ 等待中的调用方互不阻塞)
    let pendingLock = NSLock()
    final class PendingCall {
        let sem = DispatchSemaphore(value: 0)
        var result: JSONValue?
        var error: String?
    }

    public var devices: [JSONValue] = []
    public internal(set) var coreSources: [String: JSONValue] = [:]
    public internal(set) var coreOutputs: [String: JSONValue] = [:]
    public internal(set) var ready = false
    public internal(set) var started = false
    var stopped = false
    var wired = false
    var syncFails = 0
    var syncing = false
    var syncQueued = false
    var syncWork: DispatchWorkItem?
    var syncDue: Date?
    var reconcileTimer: DispatchSourceTimer?
    var meters: JSONValue = .object([:])
    var nodeProfiles: [String: String] = [:]
    var blockAliases: BlockAliases = [:]
    public internal(set) var appPids: [String: Int] = [:]
    var appInfo: [String: (pid: Int, playing: Bool, recording: Bool)] = [:]
    public internal(set) var appList: [JSONValue] = []
    var resolvedPids: [String: Int?] = [:]
    var activeRecs: [String: (key: String, startedAt: Int64)] = [:]
    public internal(set) var defaults: JSONValue?
    public internal(set) var coreVersion: JSONValue?
    public var corePid: Int?
    /// 核上报的分离器档位能力（core.hello 的 separator）：presets = 本机实时可用的档位，default = 默认档。
    /// 旧核 / Windows 核 / 测试桩不上报，此时为空 = 不限制。
    public internal(set) var separatorPresets: [String] = []
    public internal(set) var separatorDefault: String?
    var appListAt: Int64 = 0
    var coreStartAt: Int64 = 0
    var rapidCrashes = 0
    public internal(set) var pluginQuarantine = false
    var quarantineSig = ""
    var pluginWarned = Set<String>()
    var pluginEditBuf: [String: (params: [String: Double], work: DispatchWorkItem?)] = [:]
    var defInputOn = false
    var defInputPrev: JSONValue?
    var pendingRestart: DispatchWorkItem?

    public init(engine: RoutingEngine, helperCmd: [String], logger: @escaping (String) -> Void = { _ in }) {
        self.engine = engine
        self.helperCmd = helperCmd
        self.logger = logger
    }

    public var available: Bool { fileExists(helperCmd[0]) }

    // ---------------- 生命周期 ----------------

    @discardableResult
    public func start() throws -> Bool {
        lock.lock(); defer { lock.unlock() }
        if started || !available { return available }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: helperCmd[0])
        p.arguments = Array(helperCmd.dropFirst()) + ["core"]
        let inPipe = Pipe()
        let outPipe = Pipe()
        let errPipe = Pipe()
        p.standardInput = inPipe
        p.standardOutput = outPipe
        p.standardError = errPipe
        do { try p.run() } catch { throw error }
        proc = p
        stdinFH = inPipe.fileHandleForWriting
        // reader 线程:POSIX read 逐行(StringDecoder 语义 —— 多字节 UTF-8 跨 chunk 安全)
        let fd = outPipe.fileHandleForReading.fileDescriptor
        let thread = Thread { [weak self] in
            var buf = [UInt8]()
            var chunk = [UInt8](repeating: 0, count: 65536)
            while true {
                let n = read(fd, &chunk, chunk.count)
                if n <= 0 { break }
                buf.append(contentsOf: chunk[0..<n])
                while let nl = buf.firstIndex(of: 0x0A) {
                    let line = String(bytes: buf[0..<nl], encoding: .utf8) ?? ""
                    buf.removeSubrange(0...nl)
                    if !line.isEmpty { self?.handleLine(line) }
                }
                if buf.count > 8 * 1024 * 1024 { buf.removeAll() } // 失控行防御
            }
            self?.eventQueue.async { self?.onCoreExit(-1, "stdout-eof") }
        }
        thread.name = "sc-core-reader"
        thread.start()
        // stderr → 日志(末行)
        errPipe.fileHandleForReading.readabilityHandler = { [weak self] fh in
            let data = fh.availableData
            if data.isEmpty { fh.readabilityHandler = nil; return }
            if let s = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
               let last = s.split(separator: "\n").last {
                self?.logger("core: \(last)")
            }
        }
        p.terminationHandler = { [weak self] proc in
            self?.eventQueue.async { self?.onCoreExit(Int64(proc.terminationStatus), proc.terminationReason == .uncaughtSignal ? "signal" : "exit") }
        }
        started = true
        coreStartAt = nowMs()
        let hello = try call("core.hello", [:], 10_000)
        devices = hello["devices"]?.arrayValue ?? []
        defaults = hello["defaults"]
        corePid = hello["pid"]?.intValue
        coreVersion = hello["version"]
        let separator = hello["separator"]
        separatorPresets = separator?["presets"]?.arrayValue?.compactMap { $0.stringValue } ?? []
        separatorDefault = separator?["default"]?.stringValue
        // 新加的分离器节点落在核报的默认档上（Intel Mac 只有 eco 跟得上实时）
        if let d = separatorDefault, SEPARATOR_PRESETS.contains(d) { engine.separatorDefaultPreset = d }
        ready = true
        if !wired {
            wired = true
            engine.addListener { [weak self] event in
                guard let self else { return }
                if case .profiles(_, let meta) = event {
                    self.scheduleSync(meta?.fastSync == true ? 30 : 150)
                }
            }
            let timer = DispatchSource.makeTimerSource(queue: eventQueue)
            timer.schedule(deadline: .now() + 15, repeating: 15)
            timer.setEventHandler { [weak self] in _ = try? self?.reconcileApps() }
            timer.resume()
            reconcileTimer = timer
        }
        _ = try? reconcileApps()
        scheduleSync()
        logger("audio core ready: \(devices.count) devices")
        return true
    }

    /// 生效图中插件节点的身份签名(断路器按它判断用户是否改动过插件集合)。
    func pluginSignature() -> String {
        guard let profile = engine.activeProfile() else { return "" }
        return profile.nodes.filter { $0.kind == "plugin" }
            .map { "\($0.ref?.format ?? "")|\($0.ref?.path ?? "")#\($0.ref?.pluginId ?? "")" }
            .sorted().joined(separator: ";")
    }

    func onCoreExit(_ code: Int64, _ signal: String) {
        eventQueue.async { [weak self] in
            guard let self else { return }
            self.lock.lock()
            self.ready = false
            self.started = false
            self.coreSources = [:]
            self.coreOutputs = [:]
            self.activeRecs = [:]
            self.pendingLock.lock()
            for (_, p) in self.pending { p.error = "core exited (\(code)/\(signal))"; p.sem.signal() }
            self.pending = [:]
            self.pendingLock.unlock()
            let uptime = self.coreStartAt > 0 ? nowMs() - self.coreStartAt : Int64.max
            if signal != "SIGKILL" && uptime < 30_000 {
                self.rapidCrashes += 1
                let sig = self.pluginSignature()
                if self.rapidCrashes >= 2 && !sig.isEmpty && !self.pluginQuarantine {
                    self.pluginQuarantine = true
                    self.quarantineSig = sig
                    self.logger("core crashed \(self.rapidCrashes)x rapidly with plugins in graph — bypassing plugins (edit the graph's plugins to retry)")
                    self.engine.emit(.ambient(.obj([("kind", .string("plugin-quarantine")), ("active", true)])))
                }
            } else if uptime >= 30_000 {
                self.rapidCrashes = 0
            }
            self.engine.levels = .object([:])
            self.engine.emit(.levels(.object([:])))
            self.logger("core exited (\(code)/\(signal)) — 1s 后自动重启")
            self.lock.unlock()
            self.restartWithBackoff(1000)
        }
    }

    func restartWithBackoff(_ delayMs: Double) {
        let work = DispatchWorkItem { [weak self] in
            guard let self, !self.stopped else { return }
            do {
                if try self.start() {
                    self.logger("audio core restarted")
                    return
                }
            } catch { /* 重启失败继续退避 */ }
            if !self.stopped { self.restartWithBackoff(min(delayMs * 2, 10000)) }
        }
        pendingRestart = work
        DispatchQueue.global().asyncAfter(deadline: .now() + delayMs / 1000, execute: work)
    }

    // ---------------- 协议层 ----------------

    func handleLine(_ line: String) {
        guard let msg = JSONValue.parse(line) else { return }
        if msg["id"] != nil && (msg["ok"] != nil || msg["error"] != nil) {
            pendingLock.lock()
            let id = msg["id"]!.intOrZero
            if let p = pending[Int64(id)] {
                pending.removeValue(forKey: Int64(id))
                if let err = msg["error"]?.stringValue { p.error = err }
                else { p.result = msg["result"] ?? .object([:]) }
                p.sem.signal()
            }
            pendingLock.unlock()
            return
        }
        eventQueue.async { [weak self] in self?.onEvent(msg) }
    }

    /// 核事件处理全程持共享锁:eventQueue 与 compileGraph/端点同步/REST 线程并发读写
    /// nodeProfiles / blockAliases / coreSources / devices / defaults / engine.levels,
    /// 无锁即数据竞争(实测 SIGSEGV @ pushLevels —— 字典缓冲被并发重建时读取)。
    func onEvent(_ msg: JSONValue) {
        lock.lock(); defer { lock.unlock() }
        let event = msg["event"]?.stringValue ?? ""
        let data = msg["data"] ?? .object([:])
        switch event {
        case "meters":
            meters = data
            pushLevels()
        case "devices.changed":
            devices = data["devices"]?.arrayValue ?? []
            engine.emit(.ambient(.obj([("kind", .string("devices"))])))
            scheduleSync()
        case "processes.changed":
            applyApps(data["processes"]?.arrayValue ?? [])
            engine.emit(.apps(.array(appList)))
            scheduleSync()
        case "defaults.changed":
            let prevOutput = defaults?["output"]
            defaults = .obj([("input", data["input"] ?? .null), ("output", data["output"] ?? .null)])
            engine.emit(.ambient(.obj([("kind", .string("defaults")), ("input", data["input"] ?? .null), ("output", data["output"] ?? .null)])))
            // 默认输出切换后旧聚合 master 可能失效 → 主动重建全部 tap(audit C8)
            if let prev = prevOutput, prev != data["output"] {
                restartTapSources("default-output-changed")
            }
        case "player.ended":
            let key = data["key"]?.stringValue
            if let key {
                coreSources.removeValue(forKey: key)
                if let profileId = nodeProfiles[key] {
                    try? engine.updateNode(profileId, key, .obj([("on", false)]))
                }
            }
        case "midi.devices":
            scheduleSync()
            engine.emit(.ambient(.obj([("kind", .string("midi-devices"))])))
        case "plugin.gui":
            engine.emit(.ambient(.obj([("kind", .string("plugin-gui")), ("key", data["key"] ?? .null), ("open", .bool(data["open"]?.boolValue == true))])))
        case "plugin.param":
            queuePluginParamPersist(data)
        case "source.ended":
            logger("core source ended: \(data["key"]?.stringValue ?? "?") (\(data["reason"]?.stringValue ?? "?"))")
            if let key = data["key"]?.stringValue { coreSources.removeValue(forKey: key) }
        case "source.stalled":
            logger("core source stalled: \(data["key"]?.stringValue ?? "?") (idle \(data["idleSec"]?.coercedString ?? "?")s) — rebuilding tap")
            if let key = data["key"]?.stringValue, coreSources[key] != nil {
                coreSources.removeValue(forKey: key)
                _ = try? call("source.stop", ["key": .string(key)])
                DispatchQueue.global().asyncAfter(deadline: .now() + 0.3) { [weak self] in self?.scheduleSync() }
            }
        case "log":
            logger("core: \(data["msg"]?.stringValue ?? "")")
        default:
            break
        }
    }

    /// core meters → engine.levels(节点电平/SEQ 位置/被动输入/Block 别名全量)。
    func pushLevels() {
        func busVal(_ b: JSONValue?) -> Double {
            guard let b else { return 0 }
            if b.objectValue != nil { return b["rms"]?.doubleValue ?? 0 }
            return b.doubleValue ?? 0
        }
        func busCh(_ b: JSONValue?) -> [Double] {
            guard let arr = b?["ch"]?.arrayValue else { return [] }
            return arr.map { $0.doubleValue ?? 0 }
        }
        var levels: [String: JSONValue] = [:]
        func setNode(_ profileId: String, _ nodeId: String, _ mutate: (inout [String: JSONValue]) -> Void) {
            var p = levels[profileId]?.objectValue ?? [:]
            var nodes = p["nodes"]?.objectValue ?? [:]
            var node = (nodes[nodeId]?.objectValue) ?? ["in": .double(0), "out": .double(0), "inCh": .array([]), "outCh": .array([])]
            mutate(&node)
            nodes[nodeId] = .object(node)
            p["nodes"] = .object(nodes)
            levels[profileId] = .object(p)
        }
        let devObj = meters["devices"]?.objectValue ?? [:]
        var appIns: [(String, JSONValue)] = []
        for (nodeId, buses) in devObj.sorted(by: { $0.key < $1.key }) {
            if nodeId.hasSuffix("/in") {
                appIns.append((nodeId, buses))
                continue
            }
            guard let profileId = nodeProfiles[nodeId] else { continue }
            setNode(profileId, nodeId) { n in
                n["in"] = .double(busVal(buses["device"]))
                n["out"] = .double(busVal(buses["output"]))
                n["inCh"] = .array(busCh(buses["device"]).map { .double($0) })
                n["outCh"] = .array(busCh(buses["output"]).map { .double($0) })
            }
        }
        for (nodeId, buses) in appIns {
            guard let profileId = nodeProfiles[nodeId] else { continue }
            let base = String(nodeId.dropLast(3))
            setNode(profileId, base) { n in
                n["in"] = .double(busVal(buses["device"]))
                n["inCh"] = .array(busCh(buses["device"]).map { .double($0) })
            }
        }
        for (nodeId, rms) in meters["sources"]?.objectValue ?? [:] {
            guard let profileId = nodeProfiles[nodeId] else { continue }
            setNode(profileId, nodeId) { n in
                n["out"] = .double(busVal(rms))
                n["outCh"] = .array(busCh(rms).map { .double($0) })
            }
        }
        // Block 卡电平 = 内部喂出口/入口节点的电平
        if !blockAliases.isEmpty {
            func chMax(_ dst: [Double], _ src: [Double]) -> [Double] {
                src.enumerated().map { i, v in max(v, i < dst.count ? dst[i] : 0) }
            }
            for (nsId, alias) in blockAliases {
                guard let profileId = nodeProfiles[nsId],
                      let src = levels[profileId]?["nodes"]?[nsId] else { continue }
                setNode(profileId, alias.block) { n in
                    if alias.isOut {
                        n["out"] = .double(max(n["out"]?.doubleValue ?? 0, src["out"]?.doubleValue ?? 0))
                        n["outCh"] = .array(chMax((n["outCh"]?.doubleArray ?? []), src["outCh"]?.doubleArray ?? []).map { .double($0) })
                    }
                    if alias.isIn {
                        n["in"] = .double(max(n["in"]?.doubleValue ?? 0, src["in"]?.doubleValue ?? 0))
                        n["inCh"] = .array(chMax((n["inCh"]?.doubleArray ?? []), src["inCh"]?.doubleArray ?? []).map { .double($0) })
                    }
                }
            }
        }
        if let ambient = meters["ambient"], ambient.objectValue != nil { levels["__ambient"] = ambient }
        if let seq = meters["seq"], seq.objectValue != nil { levels["__seq"] = seq }
        engine.levels = .object(levels)
        engine.emit(.levels(.object(levels)))
    }

    /// 请求-响应调用(阻塞至应答/超时)。等待期间不持类锁 —— 应答在 reader 线程
    /// 经 pendingLock 回填,类锁持有者(如 start 握手)不会与应答路径互等。
    @discardableResult
    open func call(_ method: String, _ params: [String: JSONValue], _ timeoutMs: Int = 8000) throws -> JSONValue {
        lock.lock()
        let dead = proc == nil || !(proc?.isRunning ?? false) || stdinFH == nil
        if dead || stopped {
            lock.unlock()
            throw ModelError("core not running")
        }
        seq += 1
        let id = seq
        let entry = PendingCall()
        pendingLock.lock()
        pending[id] = entry
        pendingLock.unlock()
        let line = JSONValue.obj([("id", .int(id)), ("method", .string(method)), ("params", .object(params))]).encoded() + "\n"
        guard let data = line.data(using: .utf8), let stdin = stdinFH else {
            pendingLock.lock(); pending.removeValue(forKey: id); pendingLock.unlock()
            lock.unlock()
            throw ModelError("core not running (encode)")
        }
        stdin.write(data)
        lock.unlock()
        _ = entry.sem.wait(timeout: .now() + Double(timeoutMs) / 1000)
        pendingLock.lock()
        let result = entry.result
        let error = entry.error
        if result == nil && error == nil { pending.removeValue(forKey: id) }
        pendingLock.unlock()
        if let error { throw ModelError("\(error)") }
        if let result { return result }
        throw ModelError("core call timeout: \(method)")
    }

    // ---------------- 应用 PID 调和 ----------------

    @discardableResult
    func reconcileApps() throws -> [JSONValue] {
        let res = try call("core.processes", [:], 10_000)
        applyApps(res["processes"]?.arrayValue ?? [])
        return appList
    }

    /// /api/apps 数据源:缓存新鲜直接用,否则核内查一次。
    public func processesList(maxAgeMs: Int64 = 3000) -> [JSONValue]? {
        lock.lock(); defer { lock.unlock() }
        if appListAt > 0 && nowMs() - appListAt < maxAgeMs { return appList }
        if !ready { return nil }
        _ = try? reconcileApps()
        return appList
    }

    /// /api/physical 刷新源:核内设备全量。
    public func devicesList() -> [JSONValue]? {
        lock.lock(); defer { lock.unlock() }
        if !ready { return nil }
        if let res = try? call("core.devices", [:], 8000), let list = res["devices"]?.arrayValue, !list.isEmpty {
            devices = list
        }
        return devices
    }

    open func setDeviceControl(_ hwId: Int, _ scope: String, volume: Double? = nil, mute: Bool? = nil) throws -> JSONValue {
        lock.lock(); defer { lock.unlock() }
        if !ready { throw ModelError("audio core not running") }
        var params: [String: JSONValue] = ["hwId": .int(Int64(hwId)), "scope": .string(scope)]
        if let v = volume { params["volume"] = .double(v) }
        if let m = mute { params["mute"] = .bool(m) }
        let res = try call("device.control", params, 5000)
        if let idx = devices.firstIndex(where: { $0["id"]?.intValue == hwId }) {
            var d = devices[idx].objectValue ?? [:]
            if volume != nil, let v = res["volume"]?.doubleValue {
                if scope == "input" { d["inVolume"] = .double(v) } else { d["outVolume"] = .double(v) }
            }
            if mute != nil, let m = res["mute"]?.boolValue {
                if scope == "input" { d["inputMuted"] = .bool(m) } else { d["outMuted"] = .bool(m) }
            }
            devices[idx] = .object(d)
        }
        engine.emit(.ambient(.obj([("kind", .string("deviceControl")), ("hwId", .int(Int64(hwId))), ("scope", .string(scope))])))
        return res
    }

    public func setDefaultDevice(_ hwId: Int, _ scope: String) throws -> JSONValue {
        lock.lock(); defer { lock.unlock() }
        if !ready { throw ModelError("audio core not running") }
        let res = try call("system.setDefault", ["hwId": .int(Int64(hwId)), "scope": .string(scope)], 5000)
        if defaults != nil {
            var d = defaults!.objectValue ?? [:]
            d[scope] = .int(Int64(hwId))
            defaults = .object(d)
        }
        for i in devices.indices {
            var d = devices[i].objectValue ?? [:]
            let flag = scope == "input" ? "defaultInput" : "defaultOutput"
            d[flag] = .bool(devices[i]["id"]?.intValue == hwId)
            devices[i] = .object(d)
        }
        engine.emit(.ambient(.obj([("kind", .string("defaults")), ("input", defaults?["input"] ?? .null), ("output", defaults?["output"] ?? .null)])))
        return res
    }

    /// 同名多进程行的 pid 选择:上次选中的行仍在出声 > 任一行出声 > 上次 pid 还活着 > 最小 pid。
    /// 中间不换 pid 是刻意的:静默 helper(如应用的常驻辅助进程)的行序在两次刷新间会漂移,
    /// 没有粘性 pid 就会每次刷新翻面,图同步跟着不停重建 tap,造成音频断续。
    public static func chooseAppPid(rows: [(pid: Int, playing: Bool, recording: Bool)], previous: Int?) -> Int {
        if let previous, let row = rows.first(where: { $0.pid == previous }), row.playing || row.recording {
            return previous
        }
        if let active = rows.first(where: { $0.playing || $0.recording }) {
            return active.pid
        }
        if let previous, rows.contains(where: { $0.pid == previous }) {
            return previous
        }
        return rows.map { $0.pid }.min() ?? 0
    }

    /// 应用表落地:pid/playing 映射 + 图中应用节点 pid 变化检测。
    public func applyApps(_ rawApps: [JSONValue]) {
        lock.lock(); defer { lock.unlock() }
        let rawFiltered = rawApps.filter { a in
            guard let pid = a["pid"]?.intValue, pid > 0 else { return false }
            return pid != corePid && a["name"]?.stringValue != "sc-audio"
        }
        let apps = mergeHelperApps(mergeWebkitProxyApps(rawFiltered)).filter { a in
            guard let name = a["name"]?.stringValue, !name.isEmpty else { return false }
            let lower = name.lowercased()
            if lower == "sonicanvas" || lower == "sc-audio" || lower == "node" { return false }
            if name.hasPrefix("com.apple.") { return false }
            return true
        }
        // 同名多行按名字分组选择;行序随刷新漂移不影响结果(见 chooseAppPid)。
        var grouped: [String: [(pid: Int, playing: Bool, recording: Bool)]] = [:]
        var order: [String] = []
        for a in apps {
            guard let name = a["name"]?.stringValue, let pid = a["pid"]?.intValue else { continue }
            if grouped[name] == nil { order.append(name); grouped[name] = [] }
            grouped[name]?.append((pid, a["playing"]?.boolValue == true, a["recording"]?.boolValue == true))
        }
        let previousPids = appPids
        var next: [String: Int] = [:]
        var info: [String: (Int, Bool, Bool)] = [:]
        for name in order {
            let rows = grouped[name] ?? []
            let chosen = AudioCore.chooseAppPid(rows: rows, previous: previousPids[name])
            let row = rows.first { $0.pid == chosen }
            next[name] = chosen
            info[name] = (chosen, row?.playing == true, row?.recording == true)
        }
        // 别名兜底:归并前的原始 helper 名也可解析到同一 pid(旧配置兼容)
        for a in apps {
            guard let pid = a["pid"]?.intValue else { continue }
            for alias in a["aliases"]?.stringArray ?? [] {
                guard next[alias] == nil else { continue }
                next[alias] = pid
                info[alias] = (pid, a["playing"]?.boolValue == true, a["recording"]?.boolValue == true)
            }
        }
        appPids = next
        appInfo = info
        appList = apps.map { a -> JSONValue in
            var o: [String: JSONValue] = [:]
            o["name"] = a["name"] ?? .null
            o["pid"] = a["pid"] ?? .null
            o["audioActive"] = .bool(a["audioActive"]?.boolValue == true)
            o["playing"] = .bool(a["playing"]?.boolValue == true)
            o["recording"] = .bool(a["recording"]?.boolValue == true)
            o["inputDevices"] = .array(a["inputDevices"]?.arrayValue ?? [])
            o["inputDeviceInfo"] = .array(a["inputDeviceInfo"]?.arrayValue ?? [])
            o["outputDeviceInfo"] = .array(a["outputDeviceInfo"]?.arrayValue ?? [])
            o["bundleId"] = a["bundleId"] ?? .null
            o["bundle"] = a["bundle"] ?? .null // .app 路径 —— /api/apps/icon 解析源
            o["isApp"] = .bool(a["isApp"]?.boolValue ?? true) // 缺失(旧核)按 true 透传
            return .object(o)
        }
        appListAt = nowMs()
        var changed = false
        for profile in engine.allProfiles {
            for node in profile.nodes where node.kind == "application" {
                guard let name = node.ref?.name else { continue }
                let pid: Int? = next[name]
                if pid != (resolvedPids[node.id] ?? nil) {
                    resolvedPids[node.id] = pid
                    changed = true
                }
            }
        }
        lock.unlock()
        // ref.pid 仅供显示:直接改引擎数据不触发事件(与 Node 实现一致 —— engine 不感知)。
        // 引擎交互一律在 core.lock 外:持 core.lock 取 engine.lock 会与
        // 「engine 事件 → AudioCore.scheduleSync 取 core.lock」形成 ABBA 死锁。
        engine.updateProfiles { profiles in
            for i in profiles.indices {
                for j in profiles[i].nodes.indices where profiles[i].nodes[j].kind == "application" {
                    if let name = profiles[i].nodes[j].ref?.name, let pid = next[name] {
                        profiles[i].nodes[j].ref?.pid = pid
                    }
                }
            }
        }
        if changed {
            logger("app pid map changed — resyncing graph")
            scheduleSync()
        }
        lock.lock()
    }

    // ---------------- graph sync ----------------

    func restartTapSources(_ reason: String) {
        var any = false
        for (key, spec) in coreSources where spec["method"]?.stringValue == "tap.start" {
            any = true
            coreSources.removeValue(forKey: key)
            _ = try? call("source.stop", ["key": .string(key)])
        }
        if any {
            logger("rebuilding tap sources (\(reason))")
            DispatchQueue.global().asyncAfter(deadline: .now() + 0.3) { [weak self] in self?.scheduleSync() }
        }
    }

    /// 去抖同步:默认 150ms 合并突发;fastSync(纯参数)30ms;更早的请求绝不被推迟。
    public func scheduleSync(_ delayMs: Int = 150) {
        lock.lock()
        let due = Date().addingTimeInterval(Double(delayMs) / 1000)
        if let work = syncWork {
            if let d = syncDue, due >= d {
                lock.unlock()
                return
            }
            work.cancel()
        }
        syncDue = due
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.lock.lock()
            self.syncWork = nil
            self.syncDue = nil
            self.lock.unlock()
            self.syncGraphNow()
        }
        syncWork = work
        lock.unlock()
        DispatchQueue.global().asyncAfter(deadline: .now() + max(0, due.timeIntervalSinceNow), execute: work)
    }

    /// 串行执行全量同步(并发触发排队);看门狗:连续 3 轮失败 → SIGKILL 核走退避重启。
    public func syncGraphNow() {
        syncQueue.sync {
            do {
                try syncGraphInner()
                lock.lock(); syncFails = 0; lock.unlock()
            } catch let err as DeterministicError {
                // 编译期确定性错误:杀核重启无济于事(重启后还是同一张图),只记日志
                logger("graph compile error (not counted for watchdog): \(err.message)")
            } catch {
                lock.lock()
                syncFails += 1
                let fails = syncFails
                let p = proc
                lock.unlock()
                logger("sync error (\(fails)): \(error)")
                if fails >= 3, let p, p.isRunning, !stopped {
                    logger("core unresponsive — killing for restart")
                    lock.lock(); syncFails = 0; lock.unlock()
                    kill(p.processIdentifier, SIGKILL)
                }
            }
        }
    }

    public static func slug(_ name: String) -> String { slugName(name) }

    open func findInput(_ refId: String?, _ refName: String?) -> JSONValue? {
        let s = AudioCore.slug(refName ?? "") + "_in"
        return devices.first { d in
            (d["inputs"]?.intValue ?? 0) > 0 && AudioCore.slug(d["name"]?.stringValue ?? "") + "_in" == (refId ?? "\u{1}")
        } ?? devices.first { d in
            (d["inputs"]?.intValue ?? 0) > 0
                && (AudioCore.slug(d["name"]?.stringValue ?? "") + "_in" == s || d["name"]?.stringValue == (refName ?? "\u{0}"))
        }
    }

    open func findOutput(_ refId: String?, _ refName: String?) -> JSONValue? {
        devices.first { d in
            (d["outputs"]?.intValue ?? 0) > 0 && AudioCore.slug(d["name"]?.stringValue ?? "") + "_out" == (refId ?? "\u{1}")
        } ?? devices.first { d in
            (d["outputs"]?.intValue ?? 0) > 0
                && (AudioCore.slug(d["name"]?.stringValue ?? "") + "_out" == AudioCore.slug(refName ?? "\u{1}") + "_out"
                    || d["name"]?.stringValue == (refName ?? "\u{0}"))
        }
    }

    open func findLoopbackDevice() -> JSONValue? {
        func has(_ d: JSONValue) -> Bool { (d["inputs"]?.intValue ?? 0) > 0 && (d["outputs"]?.intValue ?? 0) > 0 }
        if let d = devices.first(where: { has($0) && ($0["uid"]?.stringValue ?? "").hasPrefix("SonicanvasVA_") }) { return d }
        if let d = devices.first(where: { has($0) && ($0["name"]?.stringValue ?? "").lowercased().contains("blackhole") }) { return d }
        if let d = devices.first(where: { has($0) && ($0["name"]?.stringValue ?? "").lowercased().range(of: "loopback|sonicanvas", options: .regularExpression) != nil }) { return d }
        if let d = devices.first(where: { has($0) && ($0["name"]?.stringValue ?? "").lowercased().contains("virtual") }) { return d }
        return nil
    }

    /// 声卡节点 → 双向设备(uid 优先,其次名字 slug)。
    open func findCard(_ refId: String?, _ refName: String?, _ refUid: String?) -> JSONValue? {
        func has(_ d: JSONValue) -> Bool { (d["inputs"]?.intValue ?? 0) > 0 && (d["outputs"]?.intValue ?? 0) > 0 }
        if let refUid, let d = devices.first(where: { $0["uid"]?.stringValue == refUid && has($0) }) { return d }
        return devices.first { d in
            has(d) && AudioCore.slug(d["name"]?.stringValue ?? "") == (refId ?? "\u{1}")
        } ?? devices.first { d in
            has(d) && AudioCore.slug(d["name"]?.stringValue ?? "") == AudioCore.slug(refName ?? "\u{2}")
        }
    }

    // ---------------- 虚拟声卡驱动(va.*) ----------------

    public func vaAvailable() -> Bool {
        guard ready else { return false }
        return (try? call("va.list", [:], 5000)) != nil
    }

    open func vaList() throws -> [JSONValue] {
        lock.lock(); defer { lock.unlock() }
        if !ready { throw ModelError("audio core not running") }
        let res = try call("va.list", [:], 8000)
        return res["devices"]?.arrayValue ?? []
    }

    open func vaCreate(name: String, channels: Int) throws -> JSONValue {
        lock.lock(); defer { lock.unlock() }
        if !ready { throw ModelError("audio core not running") }
        return try call("va.create", ["name": .string(name), "channels": .int(Int64(channels))], 15_000)
    }

    public func vaUpdate(_ uid: String, channels: Int?, name: String?) throws -> JSONValue {
        lock.lock(); defer { lock.unlock() }
        if !ready { throw ModelError("audio core not running") }
        var params: [String: JSONValue] = ["uid": .string(uid)]
        if let c = channels { params["channels"] = .int(Int64(c)) }
        if let n = name { params["name"] = .string(n) }
        return try call("va.update", params, 15_000)
    }

    public func vaRemove(_ uid: String) throws -> JSONValue {
        lock.lock(); defer { lock.unlock() }
        if !ready { throw ModelError("audio core not running") }
        return try call("va.remove", ["uid": .string(uid)], 15_000)
    }

    /// 设备端点静默停止(重配置前必须 —— 活跃 IOProc 上重配会卡 HAL)。
    public func stopDeviceEndpoints(_ hwId: Int, resync: Bool = false) {
        for (key, spec) in coreSources where spec["params"]?["hwId"]?.intValue == hwId {
            coreSources.removeValue(forKey: key)
            _ = try? call("source.stop", ["key": .string(key)])
        }
        for (key, spec) in coreOutputs where spec["hwId"]?.intValue == hwId {
            coreOutputs.removeValue(forKey: key)
            _ = try? call("output.stop", ["key": .string(key)])
        }
        if resync { scheduleSync() }
    }

    public func restartDeviceEndpoints(_ hwId: Int) { stopDeviceEndpoints(hwId, resync: true) }

    /// 静默停端点并等待拆除完成(HAL 端点拆除异步 —— 立即重配仍可能竞态)。
    public func quiesceDevice(_ hwId: Int) {
        stopDeviceEndpoints(hwId)
        Thread.sleep(forTimeInterval: 0.35)
    }

    // ---------------- 单一图编译器 ----------------

    public func compileGraph() throws -> CoreGraph {
        lock.lock(); defer { lock.unlock() }
        var result = CoreGraph()
        nodeProfiles = [:]
        blockAliases = [:]
        guard let profile = engine.activeProfile() else {
            result.profile = nil
            return result
        }
        result.profile = profile
        var needSources: [String: JSONValue] = [:]
        var needOutputs: [String: JSONValue] = [:]
        var graphNodes: [JSONValue] = []
        var graphEdges: [JSONValue] = []
        var graphMidi: [JSONValue] = []

        let (allNodes, allEdges) = expandBlocks(profile, &blockAliases)
        let byId = Dictionary(allNodes.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        // MIDI 路由目标解析(midi 与 seq 共用)
        func midiRoutes(_ node: Node) -> (targets: [String], outs: [String]) {
            var targets: [String] = []
            var outs: [String] = []
            if node.params.muted != true {
                for e in allEdges where e.midi == true && e.muted != true && e.from.node == node.id {
                    guard let to = byId[e.to.node] else { continue }
                    if to.kind == "midiout" {
                        if to.params.muted != true { outs.append(to.ref?.id ?? "") }
                    } else {
                        targets.append(e.to.node)
                    }
                }
            }
            return (targets, outs)
        }

        for node in allNodes {
            nodeProfiles[node.id] = profile.id
            if node.kind == "midiout" { continue }
            if node.kind == "midi" {
                let routes = midiRoutes(node)
                graphMidi.append(.obj([("key", .string(node.id)), ("id", .string(node.ref?.id ?? "")),
                    ("targets", .array(routes.targets.map { .string($0) })), ("outs", .array(routes.outs.map { .string($0) }))]))
                continue
            }
            if node.kind == "seq" {
                let routes = midiRoutes(node)
                graphNodes.append(.obj([
                    ("key", .string(node.id)), ("kind", .string("seq")), ("channels", .int(1)), ("inChannels", .int(0)),
                    ("gain", .double(1)), ("muted", .bool(node.params.muted)),
                    ("seq", .obj([
                        ("bpm", .int(Int64(node.params.bpm ?? 120))),
                        ("division", .int(Int64(node.params.division ?? 4))),
                        ("gate", .double(node.params.gate ?? 0.6)),
                        ("playing", .bool((node.params.playing ?? false) && node.params.muted != true)),
                        ("steps", .array((node.params.steps ?? []).map { s in .array([.int(s.on ? 1 : 0), .int(Int64(s.note))]) })),
                    ])),
                    ("seqTargets", .array(routes.targets.map { .string($0) })),
                    ("seqOuts", .array(routes.outs.map { .string($0) })),
                ]))
                continue
            }
            var core: [String: JSONValue] = [
                "key": .string(node.id),
                "kind": .string("sink"),
                "channels": .int(Int64(outPortCount(node))),
                "inChannels": .int(Int64(inPortCount(node))),
                "gain": .double(node.params.volume),
                "muted": .bool(node.params.muted),
            ]
            if node.type == "source" {
                core["kind"] = .string("source")
                core["source"] = .string(node.id)
                core["mono"] = .bool(node.params.mono ?? false)
                switch node.kind {
                case "tone":
                    if node.params.on == true {
                        needSources[node.id] = .obj([("method", .string("tone.start")), ("params", .obj([
                            ("key", .string(node.id)),
                            ("freq", .double((node.params.freq ?? 440).rounded())),
                            ("amp", .double(node.params.amp ?? 0.85)),
                        ]))])
                    }
                case "player":
                    if node.params.on == true, let file = node.params.file {
                        needSources[node.id] = .obj([("method", .string("player.start")), ("params", .obj([
                            ("key", .string(node.id)), ("file", .string(file)), ("loop", .bool(node.params.loop ?? false)),
                        ]))])
                    }
                case "application":
                    let appName: String? = node.ref?.name
                    let pid: Int? = appName.flatMap { appPids[$0] }
                    let info = appName.flatMap { appInfo[$0] }
                    let tapEligible = info == nil || info!.playing || !info!.recording
                    if let pid, tapEligible {
                        needSources[node.id] = .obj([("method", .string("tap.start")), ("params", .obj([
                            ("key", .string(node.id)), ("pid", .int(Int64(pid))),
                            ("mute", .bool(node.ref?.muteOriginal == true)),
                        ]))])
                    }
                default:
                    // input / system(system 的 ref 指向环回输入设备)
                    let hw = findInput(node.ref?.id, node.ref?.name)
                    if let hw, let hwId = hw["id"]?.intValue {
                        needSources[node.id] = .obj([("method", .string("capture.start")), ("params", .obj([
                            ("key", .string(node.id)), ("hwId", .int(Int64(hwId))),
                            ("channels", .int(Int64(min(node.channels, hw["inputs"]?.intValue ?? node.channels)))),
                        ]))])
                    }
                }
            } else if node.kind == "mixer" {
                core["kind"] = .string("mixer")
                core["inputGains"] = .array((node.params.inputGains ?? []).map { .double($0) })
            } else if node.kind == "filter" {
                core["kind"] = .string("filter")
                core["filter"] = .obj([
                    ("type", .string(node.params.filterType ?? "gain")),
                    ("freq", .double((node.params.freq ?? 1000).rounded())),
                ])
            } else if node.kind == "plugin" {
                core["kind"] = .string("plugin")
                if !pluginQuarantine {
                    core["plugin"] = .obj([
                        ("format", .string(node.ref?.format ?? "")),
                        ("path", .string(node.ref?.path ?? "")),
                        ("id", .string(node.ref?.pluginId ?? "")),
                    ])
                    core["pluginParams"] = node.params.pluginParams.map { .object($0.mapValues { .double($0) }) } ?? .object([:])
                }
            } else if node.kind == "recorder" {
                core["kind"] = .string("recorder")
            } else if node.kind == "separator" {
                core["kind"] = .string("separator")
                core["sep"] = .obj([("preset", .string(resolvedSepPreset(node.params.sepPreset)))])
            } else if node.kind == "soundcard" {
                core["kind"] = .string("soundcard")
                core["source"] = .string(node.id)
                core["mono"] = false
                let hw = findCard(node.ref?.id, node.ref?.name, node.ref?.uid)
                if let hw, let hwId = hw["id"]?.intValue {
                    needSources[node.id] = .obj([("method", .string("capture.start")), ("params", .obj([
                        ("key", .string(node.id)), ("hwId", .int(Int64(hwId))),
                        ("channels", .int(Int64(min(node.channels, hw["inputs"]?.intValue ?? node.channels)))),
                    ]))])
                    let ok = "hw:\(hwId)"
                    if needOutputs[ok] == nil {
                        needOutputs[ok] = .obj([("hwId", .int(Int64(hwId))), ("channels", .int(Int64(node.channels)))])
                    }
                    core["target"] = .string(ok)
                }
            } else {
                core["kind"] = .string("sink")
                core["channels"] = .int(Int64(inPortCount(node))) // 透传总线 = 输入通道数(右声道恒静音 bug 修复)
                let hw = findOutput(node.ref?.id, node.ref?.name)
                if let hw, let hwId = hw["id"]?.intValue {
                    let ok = "hw:\(hwId)"
                    if needOutputs[ok] == nil {
                        needOutputs[ok] = .obj([("hwId", .int(Int64(hwId))), ("channels", .int(Int64(node.channels)))])
                    }
                    core["target"] = .string(ok)
                }
            }
            graphNodes.append(.object(core))
        }
        for e in allEdges {
            if e.muted == true || e.midi == true { continue } // midi 走 graph.midi 路由表
            graphEdges.append(.obj([
                ("from", .obj([("node", .string(e.from.node)), ("ch", .int(Int64(e.from.ch)))])),
                ("to", .obj([("node", .string(e.to.node)), ("ch", .int(Int64(e.to.ch)))])),
            ]))
        }
        result.needSources = needSources
        result.needOutputs = needOutputs
        // 分离器 lowlat 档 → 图级低延迟模式（音频核把源 ring 水位 100→50ms 并一次性排水）
        if allNodes.contains(where: { $0.kind == "separator" && resolvedSepPreset($0.params.sepPreset) == "lowlat" }) {
            result.graph = .obj([("nodes", .array(graphNodes)), ("edges", .array(graphEdges)), ("midi", .array(graphMidi)), ("lowLatency", .bool(true))])
        } else {
            result.graph = .obj([("nodes", .array(graphNodes)), ("edges", .array(graphEdges)), ("midi", .array(graphMidi))])
        }
        return result
    }

    func syncGraphInner() throws {
        lock.lock()
        if !ready { lock.unlock(); return }
        // 断路器解除:用户改动了图中的插件集合 → 按新集合正常重试
        if pluginQuarantine && pluginSignature() != quarantineSig {
            pluginQuarantine = false
            quarantineSig = ""
            rapidCrashes = 0
            logger("plugin set changed — quarantine lifted, retrying plugins")
            engine.emit(.ambient(.obj([("kind", .string("plugin-quarantine")), ("active", false)])))
        }
        let compiled: CoreGraph
        do {
            compiled = try compileGraph()
        } catch {
            lock.unlock()
            throw DeterministicError("\(error)") // 编译期确定性错误:不计入看门狗
        }
        lock.unlock()
        let needSources = compiled.needSources
        let needOutputs = compiled.needOutputs
        let graph = compiled.graph

        // 历史遗留默认输入恢复(送音已禁用;只负责恢复上次进程的默认输入占用)
        try? manageDefaultInputSync(false)

        lock.lock()
        // 停掉不再需要的源;参数变化需重启端点
        var restartTaps = Set<String>()
        for (key, have) in coreSources {
            if key.hasPrefix("tone:") { continue }
            let want = needSources[key]
            var stop = want == nil
            if let want, let haveParams = have["params"]?.objectValue, let wantParams = want["params"]?.objectValue {
                if wantParams["mute"] != nil && haveParams["mute"] != nil && wantParams["mute"] != haveParams["mute"] { stop = true }
                if wantParams["pid"] != nil && haveParams["pid"] != nil && wantParams["pid"] != haveParams["pid"] { stop = true }
                if wantParams["channels"] != nil && haveParams["channels"] != nil && wantParams["channels"] != haveParams["channels"] { stop = true }
                if haveParams["freq"] != nil && wantParams["freq"] != haveParams["freq"] { stop = true } // tone 固化参数
                if wantParams["file"] != haveParams["file"] || wantParams["loop"] != haveParams["loop"] { stop = true } // player 同理
            }
            if stop {
                coreSources.removeValue(forKey: key)
                _ = try? call("source.stop", ["key": .string(key)])
                if want?["method"]?.stringValue == "tap.start" { restartTaps.insert(key) }
            }
        }
        lock.unlock()
        // tap/capture 并发挂载(串行最坏 3s×N 太慢)
        let startGroup = DispatchGroup()
        for (key, spec) in needSources {
            lock.lock()
            let exists = coreSources[key] != nil
            lock.unlock()
            if exists { continue }
            if restartTaps.contains(key) { Thread.sleep(forTimeInterval: 0.25) } // 等旧 tap 拆除
            startGroup.enter()
            DispatchQueue.global().async { [weak self] in
                defer { startGroup.leave() }
                guard let self else { return }
                let method = spec["method"]?.stringValue ?? ""
                let params = spec["params"]?.objectValue ?? [:]
                do {
                    _ = try self.call(method, params, 3000)
                    self.lock.lock()
                    self.coreSources[key] = spec
                    self.lock.unlock()
                } catch {
                    self.logger("source \(key) failed: \(error)")
                    self.engine.emit(.sourceError(.obj([("nodeId", .string(key)), ("message", .string("\(error)"))])))
                }
            }
        }
        startGroup.wait()
        lock.lock()
        for (key, have) in coreOutputs {
            let want = needOutputs[key]
            let chChanged = want != nil && have["channels"] != nil && want!["channels"] != have["channels"]
            if want == nil || chChanged {
                coreOutputs.removeValue(forKey: key)
                _ = try? call("output.stop", ["key": .string(key)])
            }
        }
        lock.unlock()
        let outGroup = DispatchGroup()
        for (key, spec) in needOutputs {
            lock.lock()
            let exists = coreOutputs[key] != nil
            lock.unlock()
            if exists { continue }
            outGroup.enter()
            DispatchQueue.global().async { [weak self] in
                defer { outGroup.leave() }
                guard let self else { return }
                do {
                    var params: [String: JSONValue] = ["key": .string(key)]
                    if let hwId = spec["hwId"] { params["hwId"] = hwId }
                    if let ch = spec["channels"] { params["channels"] = ch }
                    _ = try self.call("output.start", params, 3000)
                    self.lock.lock()
                    var s = spec.objectValue ?? [:]
                    s["since"] = .int(nowMs())
                    self.coreOutputs[key] = .object(s)
                    self.lock.unlock()
                } catch {
                    self.logger("output \(key) failed: \(error)")
                    self.engine.emit(.sourceError(.obj([("nodeId", .string(key)), ("message", .string("\(error)")), ("output", true)])))
                }
            }
        }
        outGroup.wait()
        _ = try mixSetWithWarnings(graph)
    }

    /// mix.set + 插件加载失败警告 → 逐节点结构化事件(GUI toast + 节点徽标)。
    @discardableResult
    open func mixSetWithWarnings(_ graph: JSONValue) throws -> JSONValue {
        let res = try call("mix.set", graph.objectValue ?? [:], 8000)
        let warned = Set((res["warnings"]?.arrayValue ?? []).compactMap { $0.stringValue })
        let prev = pluginWarned
        for w in warned where !prev.contains(w) {
            let idx = w.range(of: ": ")
            let nodeId = idx != nil ? String(w[w.startIndex..<idx!.lowerBound]) : w
            let message = idx != nil ? String(w[idx!.upperBound...]) : w
            engine.emit(.pluginStatus(.obj([("nodeId", .string(nodeId)), ("ok", false), ("message", .string(message))])))
        }
        for w in prev where !warned.contains(w) {
            let idx = w.range(of: ": ")
            let nodeId = idx != nil ? String(w[w.startIndex..<idx!.lowerBound]) : w
            engine.emit(.pluginStatus(.obj([("nodeId", .string(nodeId)), ("ok", true)])))
        }
        pluginWarned = warned
        return res
    }

    // ---------------- MIDI / 插件 UI ----------------

    public func midiList() -> JSONValue {
        guard ready else { return .obj([("devices", .array([])), ("destinations", .array([]))]) }
        let res = (try? call("midi.list", [:], 5000)) ?? .object([:])
        return .obj([("devices", .array(res["devices"]?.arrayValue ?? [])), ("destinations", .array(res["destinations"]?.arrayValue ?? []))])
    }

    public func midiNote(_ nodeId: String, on: Bool = true, note: Int = 60, velocity: Int = 100, channel: Int = 0) throws -> JSONValue {
        lock.lock(); defer { lock.unlock() }
        if !ready { throw ModelError("audio core not running") }
        let status = ((on ? 0x90 : 0x80) | (channel & 0x0f))
        return try call("midi.note", [
            "key": .string(nodeId), "status": .int(Int64(status)),
            "data1": .int(Int64(max(0, min(127, note)))),
            "data2": .int(Int64(max(0, min(127, velocity)))),
        ], 5000)
    }

    public func pluginGui(_ nodeId: String, _ open: Bool) throws -> JSONValue {
        lock.lock(); defer { lock.unlock() }
        if !ready { throw ModelError("audio core not running") }
        return try call(open ? "plugin.gui.open" : "plugin.gui.close", ["key": .string(nodeId)], 10_000)
    }

    /// 原生编辑器参数回流(拖旋钮可达百赫兹):按节点合并 150ms 落一次 updateNode。
    func queuePluginParamPersist(_ data: JSONValue) {
        guard let key = data["key"]?.stringValue, let id = data["id"], let value = data["value"]?.doubleValue else { return }
        lock.lock(); defer { lock.unlock() }
        var entry = pluginEditBuf[key] ?? (params: [:], work: nil)
        entry.params[id.coercedString ?? ""] = value
        if entry.work != nil {
            pluginEditBuf[key] = entry
            return
        }
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.lock.lock()
            let buf = self.pluginEditBuf.removeValue(forKey: key)
            let profileId = self.nodeProfiles[key]
            self.lock.unlock()
            guard let buf, let profileId else { return } // 节点已不在生效图:丢弃
            do {
                _ = try self.engine.updateNode(profileId, key, .obj([("pluginParams", .object(buf.params.mapValues { .double($0) }))]))
            } catch {
                self.logger("plugin param persist failed (\(key)): \(error)")
            }
        }
        entry.work = work
        pluginEditBuf[key] = entry
        DispatchQueue.global().asyncAfter(deadline: .now() + 0.15, execute: work)
    }

    // ---------------- 一次性注入:tone / record ----------------

    public func tone(_ profileKey: String, freq: Double = 440, ms: Int = 1500, amp: Double = 0.85) throws -> JSONValue {
        guard let resolved = engine.resolveProfile(profileKey) else {
            throw ModelError("profile not found: \(profileKey)")
        }
        if resolved.id != engine.activeProfileId {
            throw ModelError("只有生效中的 Profile 能注入测试音（先 sonicanvas profile on）")
        }
        let compiled = try compileGraph()
        var graph = compiled.graph
        var consumers = Set<String>()
        for e in (graph["edges"]?.arrayValue ?? []) {
            if let to = e["to"]?["node"]?.stringValue { consumers.insert(to) }
        }
        let nodeKeys = Set((graph["nodes"]?.arrayValue ?? []).compactMap { $0["key"]?.stringValue })
        let candidates = consumers.filter { nodeKeys.contains($0) }
        if candidates.isEmpty { throw ModelError("profile has no wired inputs; connect a source first") }
        let key = "tone:\(nowMs())"
        var nodes = graph["nodes"]?.arrayValue ?? []
        nodes.append(.obj([("key", .string(key)), ("kind", .string("source")), ("source", .string(key)),
            ("channels", .int(2)), ("inChannels", .int(0)), ("gain", .double(amp)),
            ("muted", false), ("mono", false)]))
        var edges = graph["edges"]?.arrayValue ?? []
        for nodeId in candidates {
            let target = nodes.first { $0["key"]?.stringValue == nodeId }
            let inCh = target?["inChannels"]?.intValue ?? 2
            for c in 0..<min(2, inCh) {
                edges.append(.obj([
                    ("from", .obj([("node", .string(key)), ("ch", .int(Int64(c)))])),
                    ("to", .obj([("node", .string(nodeId)), ("ch", .int(Int64(c)))])),
                ]))
            }
        }
        graph["nodes"] = .array(nodes)
        graph["edges"] = .array(edges)
        _ = try call("tone.start", ["key": .string(key), "freq": .double(freq), "amp": .double(amp)])
        _ = try mixSetWithWarnings(graph)
        DispatchQueue.global().asyncAfter(deadline: .now() + Double(ms) / 1000) { [weak self] in
            _ = try? self?.call("source.stop", ["key": .string(key)])
            self?.scheduleSync() // 恢复规范图
        }
        return .obj([("injected", .string(key)), ("freq", .double(freq)), ("ms", .int(Int64(ms))), ("amp", .double(amp))])
    }

    public func recordStart(_ nodeKey: String) throws -> JSONValue {
        guard let found = engine.findNode(nodeKey) else { throw ModelError("node not found: \(nodeKey)") }
        if found.node.kind != "recorder" { throw ModelError("只有录音机节点可以录音") }
        if found.profile.id != engine.activeProfileId {
            throw ModelError("只有生效中的 Profile 能录音（先 sonicanvas profile on）")
        }
        if activeRecs[found.node.id] != nil { throw ModelError("recording already in progress for this node") }
        let key = "rec:\(found.node.id)"
        let file = "/tmp/sonicanvas-rec-\(nowMs()).wav"
        activeRecs[found.node.id] = (key, nowMs())
        _ = try call("record.start", ["key": .string(key), "device": .string(found.node.id), "bus": .string("device"),
            "file": .string(file), "channels": .int(Int64(found.node.inChannels))])
        return .obj([("id", .string(key)), ("nodeId", .string(found.node.id)), ("profileId", .string(found.profile.id)),
            ("channels", .int(Int64(found.node.inChannels))), ("file", .string(file))])
    }

    public func recordingStatus() -> JSONValue {
        lock.lock(); defer { lock.unlock() }
        var out: [JSONValue] = []
        for (nodeId, r) in activeRecs {
            var o: [String: JSONValue] = [:]
            o["id"] = .string(r.key)
            o["nodeId"] = .string(nodeId)
            o["channels"] = .int(Int64(engine.findNode(nodeId)?.node.inChannels ?? 2))
            let ms = nowMs() - r.startedAt
            o["frames"] = .int(Int64((Double(ms) / 1000 * 48000).rounded()))
            o["ms"] = .int(ms)
            out.append(.object(o))
        }
        return .array(out)
    }

    public func recordStop(_ nodeKey: String, file: String? = nil, homeDir: String? = nil) throws -> JSONValue {
        guard let found = engine.findNode(nodeKey) else { throw ModelError("node not found: \(nodeKey)") }
        guard let rec = activeRecs[found.node.id] else { throw ModelError("no recording in progress for this node") }
        activeRecs.removeValue(forKey: found.node.id)
        let res = try call("record.stop", ["key": .string(rec.key)])
        var wavFile = res["file"]?.stringValue
        // 命名落点:file(绝对路径或 recordings 相对名)
        if wavFile != nil, let named = file, !named.isEmpty {
            let dest = named.hasPrefix("/")
                ? named
                : (homeDir ?? "") + "/recordings/" + (named.hasSuffix(".wav") ? named : named + ".wav")
            if dest != wavFile {
                try? FileManager.default.createDirectory(atPath: (dest as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
                try? FileManager.default.copyItem(atPath: wavFile!, toPath: dest)
                wavFile = dest
            }
        }
        var wav: [String: JSONValue] = [:]
        wav["file"] = .string(wavFile ?? "")
        wav["frames"] = res["frames"] ?? .null
        wav["ms"] = res["ms"] ?? .null
        wav["channels"] = .int(Int64(found.node.inChannels))
        wav["rate"] = .int(48000)
        var o: [String: JSONValue] = [:]
        o["id"] = .string(rec.key)
        o["nodeId"] = .string(found.node.id)
        o["profileId"] = .string(found.profile.id)
        o["frames"] = res["frames"] ?? .null
        o["ms"] = res["ms"] ?? .null
        o["wav"] = .object(wav)
        return .object(o)
    }

    // ---------------- sysroute 助手(一次性子进程) ----------------

    func spawnGet(_ args: [String]) throws -> String {
        let r = runCommand(helperCmd[0], Array(helperCmd.dropFirst()) + args, timeout: 4)
        if r.code != 0 { throw ModelError(r.stderr.isEmpty ? "helper \(args.first ?? "") exited \(r.code)" : r.stderr) }
        return r.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    open func getSystemDefaultOutput() -> JSONValue? {
        lock.lock(); defer { lock.unlock() }
        if ready, let out = defaults?["output"]?.intValue {
            if let d = devices.first(where: { $0["id"]?.intValue == out }) {
                return .obj([("id", d["id"] ?? .null), ("name", d["name"] ?? .null)])
            }
            return nil
        }
        guard let out = try? spawnGet(["default"]),
              let m = out.range(of: "=\\s*(\\d+)", options: .regularExpression) else { return nil }
        let digits = out[m].filter { $0.isNumber }
        guard let id = Int(digits) else { return nil }
        guard let d = devices.first(where: { $0["id"]?.intValue == id }) else { return nil }
        return .obj([("id", d["id"] ?? .null), ("name", d["name"] ?? .null)])
    }

    open func setSystemDefaultOutput(_ hwId: Int) -> Bool {
        guard let out = try? spawnGet(["default", String(hwId)]) else { return false }
        let ok = out.contains("set to")
        lock.lock()
        if ok, defaults != nil {
            var d = defaults!.objectValue ?? [:]
            d["output"] = .int(Int64(hwId))
            defaults = .object(d)
        }
        lock.unlock()
        return ok
    }

    public func getSystemDefaultInput() -> JSONValue? {
        lock.lock(); defer { lock.unlock() }
        if ready, let inp = defaults?["input"]?.intValue {
            if let d = devices.first(where: { $0["id"]?.intValue == inp }) {
                return .obj([("id", d["id"] ?? .null), ("name", d["name"] ?? .null)])
            }
            return nil
        }
        guard let out = try? spawnGet(["default-input"]),
              let m = out.range(of: "=\\s*(\\d+)", options: .regularExpression) else { return nil }
        let digits = out[m].filter { $0.isNumber }
        guard let id = Int(digits) else { return nil }
        guard let d = devices.first(where: { $0["id"]?.intValue == id }) else { return nil }
        return .obj([("id", d["id"] ?? .null), ("name", d["name"] ?? .null)])
    }

    public func setSystemDefaultInput(_ hwId: Int) -> Bool {
        guard let out = try? spawnGet(["default-input", String(hwId)]) else { return false }
        let ok = out.contains("set to")
        lock.lock()
        if ok, defaults != nil {
            var d = defaults!.objectValue ?? [:]
            d["input"] = .int(Int64(hwId))
            defaults = .object(d)
        }
        lock.unlock()
        return ok
    }

    /// 应用送音模式遗留恢复/切换(audiocore._manageDefaultInput)。
    func manageDefaultInput(_ active: Bool) throws { try manageDefaultInputSync(active) }

    func manageDefaultInputSync(_ active: Bool) throws {
        lock.lock(); defer { lock.unlock() }
        let loop = findLoopbackDevice()
        if active && !defInputOn {
            guard let loop, let loopId = loop["id"]?.intValue else { return }
            let prev = getSystemDefaultInput()
            if let prev, prev["id"]?.intValue != loopId {
                defInputPrev = prev
            } else if defInputPrev == nil, let saved = engine.metaValue("inputFeedPrev") {
                if let dev = devices.first(where: { $0["id"]?.intValue == saved["id"]?.intValue }) {
                    defInputPrev = .obj([("id", dev["id"] ?? .null), ("name", dev["name"] ?? .null)])
                }
            }
            if let prev = defInputPrev, engine.metaValue("inputFeedPrev")?["id"]?.intValue != prev["id"]?.intValue {
                engine.setMeta("inputFeedPrev", prev)
                engine.emitChanged()
            }
            _ = setSystemDefaultInput(loopId)
            defInputOn = true
            logger("default input -> loopback \(loop["name"]?.stringValue ?? "")(送音给录音应用)prev=\(defInputPrev?["name"]?.stringValue ?? "无")")
        } else if !active && defInputOn {
            let prev = defInputPrev
            if let prev, let id = prev["id"]?.intValue { _ = setSystemDefaultInput(id) }
            defInputOn = false
            defInputPrev = nil
            if engine.metaValue("inputFeedPrev") != nil {
                engine.setMeta("inputFeedPrev", .null)
                engine.emitChanged()
            }
            logger(prev != nil ? "default input 恢复 -> \(prev!["name"]?.stringValue ?? "")" : "送音模式关闭")
        } else if !active && !defInputOn, let loop, let loopId = loop["id"]?.intValue {
            // 冷启动遗留:上次进程送音未正常关闭,从持久化恢复原设备
            if let saved = engine.metaValue("inputFeedPrev"), defaults?["input"]?.intValue == loopId,
               let dev = devices.first(where: { $0["id"]?.intValue == saved["id"]?.intValue }),
               let devId = dev["id"]?.intValue, devId != loopId {
                if setSystemDefaultInput(devId) {
                    engine.setMeta("inputFeedPrev", .null)
                    engine.emitChanged()
                    logger("default input 恢复 -> \(dev["name"]?.stringValue ?? "")(上次送音遗留)")
                }
            }
        }
    }

    public var inputFeedActive: Bool { defInputOn }
    public var inputFeedPrev: JSONValue? { defInputPrev }

    public func status() -> JSONValue {
        lock.lock(); defer { lock.unlock() }
        var pluginWarningMap: [String: JSONValue] = [:]
        for w in pluginWarned {
            if let r = w.range(of: ": ") {
                pluginWarningMap[String(w[w.startIndex..<r.lowerBound])] = .string(String(w[r.upperBound...]))
            } else {
                pluginWarningMap[w] = .string(w)
            }
        }
        var devs: [JSONValue] = []
        for d in devices {
            var o: [String: JSONValue] = [:]
            o["id"] = d["id"] ?? .null
            o["name"] = d["name"] ?? .null
            o["inputs"] = d["inputs"] ?? .null
            o["outputs"] = d["outputs"] ?? .null
            devs.append(.object(o))
        }
        var captures: [JSONValue] = []
        for (key, spec) in coreSources {
            let params = spec["params"]
            var o: [String: JSONValue] = [:]
            o["key"] = .string(key)
            o["mode"] = .string(spec["method"]?.stringValue == "tap.start" ? "tap" : "capture")
            o["pid"] = params?["pid"] ?? .null
            o["hwId"] = params?["hwId"] ?? .null
            o["channels"] = .int(Int64(params?["channels"]?.intValue ?? 2))
            o["mute"] = .bool(params?["mute"]?.boolValue == true)
            captures.append(.object(o))
        }
        var players: [JSONValue] = []
        let now = nowMs()
        for (key, spec) in coreOutputs {
            var o: [String: JSONValue] = [:]
            o["key"] = .string(key)
            o["hwId"] = spec["hwId"] ?? .null
            o["channels"] = spec["channels"] ?? .null
            let since = spec["since"]?.intValue ?? Int(now)
            o["samplesWritten"] = .int(Int64((Double(now - Int64(since)) / 1000 * 48000).rounded()) * 2)
            players.append(.object(o))
        }
        var st: [String: JSONValue] = [:]
        st["mode"] = .string("core")
        st["available"] = .bool(available)
        st["started"] = .bool(started)
        st["version"] = coreVersion ?? .null
        st["rate"] = .int(48000)
        st["pluginWarnings"] = .object(pluginWarningMap)
        st["coreaudioDevices"] = .array(devs)
        st["captures"] = .array(captures)
        st["players"] = .array(players)
        if !separatorPresets.isEmpty {
            st["separator"] = .object(["presets": .array(separatorPresets.map { .string($0) }),
                                       "default": separatorDefault.map { .string($0) } ?? .null])
        }
        return .object(st)
    }

    /// 分离器节点下发给核的档位。核只开放部分档位的机器（Intel Mac 仅 eco）上，其余档位回退到核的默认档：
    /// 节点自己记的档位不动，换台机器仍按原档位跑。
    public func resolvedSepPreset(_ preset: String?) -> String {
        let asked = preset ?? engine.separatorDefaultPreset
        return separatorPresets.isEmpty || separatorPresets.contains(asked) ? asked : (separatorDefault ?? asked)
    }

    public func stop() {
        lock.lock()
        stopped = true
        lock.unlock()
        reconcileTimer?.cancel()
        pendingRestart?.cancel()
        syncWork?.cancel()
        proc?.terminate()
        started = false
    }
}

/// 编译期确定性错误(不计入核无响应看门狗)。
struct DeterministicError: Error { let message: String; init(_ m: String) { message = m } }

extension JSONValue {
    /// 对象上设键(对象以外原样返回)。
    public func updating(_ key: String, _ value: JSONValue) -> JSONValue {
        var o = objectValue ?? [:]
        o[key] = value
        return .object(o)
    }
}
