import Foundation

/**
 * AutoLife —— 自动节点生命周期(服务端裁决,GUI 只渲染;autolife.js 全量移植)。
 *
 * 依据音频核的系统状态(应用播放/录音、录音来源声卡、播放去向设备、默认输出),
 * 在「生效中的 Profile」上自动增删节点:
 *   - 正在发声/录音的应用 → application 节点(origin=auto)
 *   - 录音应用正在使用的声卡 → input/soundcard 节点
 *   - 播放应用的全部播放去向设备 → device 节点
 *   - 有应用发声时的系统默认输出 → device 节点
 * 回收:未 pin 且无连线的设备/应用节点,活动停止立即移除;pinned/有连线永不自动移除;
 * 用户手动删除的 ref 60s 内不自动重建。
 */
let RECONCILE_MS = 5.0
let SELF_APP_NAMES: Set<String> = ["sonicanvas", "sc-audio", "node"]

public struct DesiredSpec {
    public var spec: [String: JSONValue]
    public var lane: Double
}

public final class AutoLife {
    let engine: RoutingEngine
    let core: AudioCore?
    let log: (String) -> Void
    var timer: DispatchSourceTimer?
    var pending = false
    var running = false
    let lock = NSLock()
    let queue = DispatchQueue(label: "sc.autolife")
    /// 测试钩子:注入设备/应用/默认表(绕过真实核)
    public var overrideDevices: [JSONValue]?
    public var overrideApps: [JSONValue]?
    public var overrideDefaults: JSONValue?
    public var overrideCoreSources: [String: JSONValue]?

    public init(engine: RoutingEngine, core: AudioCore?, logger: @escaping (String) -> Void = { _ in }) {
        self.engine = engine
        self.core = core
        self.log = logger
    }

    var devices: [JSONValue] { overrideDevices ?? core?.devices ?? [] }
    var apps: [JSONValue] { overrideApps ?? core?.appList ?? [] }
    var defaults: JSONValue? { overrideDefaults ?? core?.defaults }
    var coreSources: [String: JSONValue] { overrideCoreSources ?? core?.coreSources ?? [:] }
    var coreReady: Bool { overrideDevices != nil || (core?.ready ?? false) }

    public func start() {
        guard core != nil, timer == nil else { return }
        engine.addListener { [weak self] ev in
            switch ev {
            case .apps, .ambient: self?.schedule()
            default: break
            }
        }
        let t = DispatchSource.makeTimerSource(queue: queue)
        t.schedule(deadline: .now() + RECONCILE_MS, repeating: RECONCILE_MS)
        t.setEventHandler { [weak self] in self?.schedule() }
        t.resume()
        timer = t
    }

    public func stop() {
        timer?.cancel()
        timer = nil
    }

    /// 合并短时间内的多次触发(音量拖动等连发事件不逐个跑全量裁决)。
    public func schedule() {
        guard coreReady else { return }
        lock.lock()
        if pending { lock.unlock(); return }
        pending = true
        lock.unlock()
        queue.asyncAfter(deadline: .now() + 0.4) { [weak self] in
            guard let self else { return }
            self.lock.lock(); self.pending = false; self.lock.unlock()
            self.reconcile()
        }
    }

    func inputEntry(_ hwId: Int) -> [String: JSONValue]? {
        guard let d = devices.first(where: { $0["id"]?.intValue == hwId }), (d["inputs"]?.intValue ?? 0) > 0 else { return nil }
        let name = d["name"]?.stringValue ?? ""
        let virtual = name.lowercased().range(of: "blackhole|loopback|sonicanvas|weave|aggregate", options: .regularExpression) != nil
            || d["virtual"]?.boolValue == true
        return ["id": .string(slugName(name) + "_in"), "hwId": d["id"] ?? .null,
                "name": .string("\(name) (Input)"), "channels": .int(Int64(d["inputs"]?.intValue ?? 2)),
                "virtual": .bool(virtual)]
    }

    func cardEntry(_ hwId: Int) -> [String: JSONValue]? {
        guard let d = devices.first(where: { $0["id"]?.intValue == hwId }), d["virtual"]?.boolValue == true,
              (d["inputs"]?.intValue ?? 0) > 0, (d["outputs"]?.intValue ?? 0) > 0 else { return nil }
        let name = d["name"]?.stringValue ?? ""
        return ["id": .string(slugName(name)), "hwId": d["id"] ?? .null, "uid": d["uid"] ?? .null,
                "name": .string(name), "channels": .int(Int64(d["inputs"]?.intValue ?? 2))]
    }

    func outputEntry(_ hwId: Int) -> [String: JSONValue]? {
        guard let d = devices.first(where: { $0["id"]?.intValue == hwId }), (d["outputs"]?.intValue ?? 0) > 0 else { return nil }
        let name = d["name"]?.stringValue ?? ""
        return ["id": .string(slugName(name) + "_out"), "hwId": d["id"] ?? .null,
                "name": .string("\(name) (Output)"), "channels": .int(Int64(d["outputs"]?.intValue ?? 2))]
    }

    /// 正在被外部进程使用的物理输入设备(running 且非本核采集、非环回/双向)。
    func runningInputs() -> [[String: JSONValue]] {
        var autoInputIds = Set<String>()
        for profile in engine.allProfiles {
            for n in profile.nodes where n.kind == "input" && n.params.pinned != true { autoInputIds.insert(n.id) }
        }
        var captured = Set<Int>()
        for (_, s) in coreSources where s["method"]?.stringValue == "capture.start" {
            let key = s["params"]?["key"]?.stringValue ?? ""
            if !autoInputIds.contains(key), let hw = s["params"]?["hwId"]?.intValue { captured.insert(hw) }
        }
        var out: [[String: JSONValue]] = []
        for d in devices {
            guard (d["inputs"]?.intValue ?? 0) > 0, d["runningInput"]?.boolValue == true else { continue }
            guard let id = d["id"]?.intValue, !captured.contains(id) else { continue }
            if (d["outputs"]?.intValue ?? 0) > 0 { continue } // 双向设备 = 虚拟驱动形态
            if let entry = inputEntry(id), entry["virtual"]?.boolValue != true { out.append(entry) }
        }
        return out
    }

    func cardSpec(_ card: [String: JSONValue]) -> DesiredSpec {
        var dev: [String: JSONValue] = ["id": card["id"] ?? .null, "name": card["name"] ?? .null]
        if let uid = card["uid"], !uid.isNull { dev["uid"] = uid }
        return DesiredSpec(spec: ["kind": "soundcard", "device": .object(dev), "channels": card["channels"] ?? .int(2), "x": .int(780)], lane: 780)
    }

    /// 计算当前应存在的自动节点集合:key → 添加 spec(有音频流的节点都要上画布)。
    public func desired() -> [String: DesiredSpec] {
        var desired: [String: DesiredSpec] = [:]
        var order: [String] = []
        func set(_ key: String, _ v: DesiredSpec) {
            if desired[key] == nil { order.append(key) }
            desired[key] = v
        }
        let showSelf = engine.getPreferences()["selfNode"]?.boolValue == true
        let apps = self.apps.filter { a in
            showSelf || !SELF_APP_NAMES.contains((a["name"]?.stringValue ?? "").trimmingCharacters(in: .whitespaces).lowercased())
        }
        let anyPlaying = apps.contains { $0["playing"]?.boolValue == true }
        for a in apps {
            guard a["audioActive"]?.boolValue == true || a["recording"]?.boolValue == true else { continue }
            let name = a["name"]?.stringValue ?? ""
            let recording = a["recording"]?.boolValue == true
            let srcInfo = recording ? a["inputDeviceInfo"]?.arrayValue?.first : nil
            let lane: Double = recording ? 390 : 36
            set("application|\(name)", DesiredSpec(spec: [
                "kind": "application", "app": .string(name),
                "inChannels": .int(Int64(srcInfo?["channels"]?.intValue ?? 2)), "x": .int(Int64(lane)),
            ], lane: lane))
            if recording {
                let realHw = Set((a["inputDevices"]?.arrayValue ?? []).compactMap { $0.intValue })
                for info in (a["inputDeviceInfo"]?.arrayValue ?? []).prefix(4) {
                    guard let id = info["id"]?.intValue, realHw.contains(id) else { continue }
                    if let card = cardEntry(id) {
                        set("soundcard|\(card["id"]!.stringValue!)", cardSpec(card))
                        continue
                    }
                    guard let entry = inputEntry(id) else { continue }
                    set("input|\(entry["id"]!.stringValue!)", DesiredSpec(spec: [
                        "kind": "input", "device": .object(["id": entry["id"]!, "name": entry["name"]!]),
                        "channels": entry["channels"]!, "x": .int(36),
                    ], lane: 36))
                }
            }
            if a["playing"]?.boolValue == true {
                for info in (a["outputDeviceInfo"]?.arrayValue ?? []).prefix(4) {
                    guard let id = info["id"]?.intValue else { continue }
                    if let card = cardEntry(id) {
                        set("soundcard|\(card["id"]!.stringValue!)", cardSpec(card))
                        continue
                    }
                    guard let entry = outputEntry(id) else { continue }
                    set("device|\(entry["id"]!.stringValue!)", DesiredSpec(spec: [
                        "kind": "device", "device": .object(["id": entry["id"]!, "name": entry["name"]!]),
                        "channels": entry["channels"]!, "x": .int(780),
                    ], lane: 780))
                }
            }
        }
        if anyPlaying, let out = defaults?["output"]?.intValue {
            if let card = cardEntry(out) {
                set("soundcard|\(card["id"]!.stringValue!)", cardSpec(card))
            } else if let entry = outputEntry(out) {
                set("device|\(entry["id"]!.stringValue!)", DesiredSpec(spec: [
                    "kind": "device", "device": .object(["id": entry["id"]!, "name": entry["name"]!]),
                    "channels": entry["channels"]!, "x": .int(780),
                ], lane: 780))
            }
        }
        for entry in runningInputs() {
            let key = "input|\(entry["id"]!.stringValue!)"
            if desired[key] == nil {
                set(key, DesiredSpec(spec: [
                    "kind": "input", "device": .object(["id": entry["id"]!, "name": entry["name"]!]),
                    "channels": entry["channels"]!, "x": .int(36),
                ], lane: 36))
            }
        }
        orderedKeys = order
        return desired
    }
    var orderedKeys: [String] = []

    /// 泳道下一个可用 y:水平带内有节点的都算同泳道,向下堆叠。
    func laneY(_ profile: Profile, _ laneX: Double) -> Double {
        let ys = profile.nodes.filter { n in
            let x = Double(n.x ?? -1)
            return x >= laneX && x < laneX + 240
        }.map { Double($0.y ?? 0) }
        return ys.isEmpty ? 36 : (ys.max()! + 172)
    }

    public func reconcile() {
        lock.lock()
        if running || !coreReady { lock.unlock(); return }
        running = true
        lock.unlock()
        defer { lock.lock(); running = false; lock.unlock() }

        let activeId = engine.activeProfileId
        // Profile 被删光但仍有音频活动 → 自动补建一个 Profile 承载动态节点(不激活)
        if engine.profileCount == 0 && !desired().isEmpty {
            if let created = try? engine.addProfile(["name": "Profile 1", "autolife": true]) {
                log("autolife: + profile \(created.name)(无 Profile 时承载动态节点,未激活)")
            }
        }
        for profile in engine.allProfiles {
            let isActive = profile.id == activeId
            let canAdd = isActive
                || (activeId == nil && engine.profileCount == 1 && (profile.autolife == true || !profile.nodes.isEmpty))
            let desired = self.desired()
            let keys = orderedKeys
            var existing: [String: Node] = [:]
            for n in profile.nodes { existing[nodeKey(n)] = n }

            // 1) 添加缺失的自动节点
            if canAdd {
                for key in keys {
                    guard let d = desired[key] else { continue }
                    let kind = d.spec["kind"]?.stringValue ?? ""
                    if let node = existing[key] {
                        // 录音来源/声卡通道数变化 → 同步端口数(无连线时安全)
                        if (kind == "input" || kind == "soundcard"), let ch = d.spec["channels"]?.intValue, node.channels != ch,
                           !profile.edges.contains(where: { $0.from.node == node.id || $0.to.node == node.id }) {
                            _ = try? engine.updateNode(profile.id, node.id, ["channels": .int(Int64(ch))])
                        }
                        continue
                    }
                    if engine.isUserHidden(profile.id, key) { continue }
                    do {
                        var body = d.spec
                        let current = engine.getProfile(profile.id) ?? profile
                        let x = body["x"]?.doubleValue ?? d.lane
                        let spot = freeSpot(current.nodes, x, laneY(current, d.lane))
                        body["x"] = .int(Int64(spot.x))
                        body["y"] = .int(Int64(spot.y))
                        body["origin"] = "auto"
                        _ = try engine.addNode(profile.id, .object(body))
                        log("autolife: + \(key)")
                    } catch {
                        if !"\(error)".contains("已存在") { log("autolife add \(key): \(error)") }
                    }
                }
            }

            // 2) 回收:未 pin 且无连线的设备/应用节点 —— 活动停止立即移除
            let snapshot = engine.getProfile(profile.id) ?? profile
            for node in snapshot.nodes {
                if node.type == "processor" || node.kind == "tone" || node.kind == "system" { continue }
                if node.params.pinned == true { continue }
                if snapshot.edges.contains(where: { $0.from.node == node.id || $0.to.node == node.id }) { continue }
                let key = nodeKey(node)
                if desired[key] != nil { continue }
                if engine.isUserHidden(profile.id, key) { continue }
                do {
                    _ = try engine.removeNode(profile.id, node.id, source: "auto")
                    log("autolife: - \(key)(未固定无连线,活动不在)")
                } catch { log("autolife remove \(key): \(error)") }
            }
        }
    }
}
