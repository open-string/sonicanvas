import Foundation

// REST 路由层(server.js ROUTES 全量移植)。统一 {ok,data} / {ok:false,error} 信封,
// 错误消息原文保留(GUI toast 直接显示中文文案)。

public struct RouteCtx {
    public var engine: RoutingEngine
    public var hardware: AudioCore?
    public var homeDir: String
    public var perms: Perms?
    public var plugins: PluginCatalog
    public var helper: [String]?
    public var query: [String: String]
    public var params: [String] = []
    public var body: JSONValue? = nil
    public var broadcast: (String, JSONValue) -> Void = { _, _ in }
    public var pushEvent: (String) -> Void = { _ in }
    public var recentEvents: () -> [JSONValue] = { [] }
    /// 实例身份(arch-unify C4):health.instanceId 上报用。
    public var instanceId: String = ""
    /// 桌面壳监听地址(arch-unify C3):非空 = 壳在场。
    public var shellURL: String? = nil
}

func ok(_ data: JSONValue, _ status: Int = 200) -> HttpResponse {
    HttpResponse.json(status, JSONValue.object(["ok": true, "data": data]).encoded())
}

func fail(_ err: Error) -> HttpResponse {
    let message = "\(err)"
    let status = message.contains("not found") ? 404 : 400
    return HttpResponse.json(status, JSONValue.object(["ok": false, "error": .string(message)]).encoded())
}

func failMessage(_ message: String, _ status: Int? = nil) -> HttpResponse {
    HttpResponse.json(status ?? (message.contains("not found") ? 404 : 400),
                      JSONValue.object(["ok": false, "error": .string(message)]).encoded())
}

/// 用户图变更统一包裹:变更前捕获撤销快照,抛错回退栈(失败操作不消耗历史/不清 redo)。
func withUndo(_ c: RouteCtx, _ fn: () throws -> JSONValue) throws -> HttpResponse {
    let depth = c.engine.undoDepth()
    _ = try c.engine.captureUndo(c.params[0])
    do {
        return ok(try fn(), 201)
    } catch {
        c.engine.discardUndoAbove(depth)
        throw error
    }
}

extension Array where Element == String {
    /** 模板匹配:"api/profiles/:id/nodes" vs 实际段;返回参数(nil = 不匹配)。 */
    func match(_ template: String) -> [String]? {
        let t = template.split(separator: "/").map(String.init)
        guard count == t.count else { return nil }
        var out: [String] = []
        for (a, b) in zip(self, t) {
            if b.hasPrefix(":") {
                guard let dec = a.removingPercentEncoding else { return nil }
                out.append(dec)
            } else if a != b { return nil }
        }
        return out
    }
}

let MIME: [String: String] = [
    "html": "text/html; charset=utf-8", "js": "text/javascript; charset=utf-8",
    "css": "text/css; charset=utf-8", "svg": "image/svg+xml", "png": "image/png",
    "ico": "image/x-icon", "json": "application/json", "wav": "audio/wav",
]

/// 静态 GUI(no-cache:始终回源校验)。
func serveStatic(_ webRoot: String, _ path: String) -> HttpResponse {
    var rel = path == "/" ? "index.html" : String(path.dropFirst(path.hasPrefix("/") ? 1 : 0))
    rel = rel.replacingOccurrences(of: "../", with: "")
    let file = webRoot + "/" + rel
    guard file.hasPrefix(webRoot), let data = readFileData(file) else {
        return HttpResponse(status: 404, headers: ["Content-Type": "text/plain"], body: Data("not found".utf8))
    }
    let ext = (file as NSString).pathExtension.lowercased()
    let mime = MIME[ext] ?? "application/octet-stream"
    return HttpResponse(status: 200, headers: ["Content-Type": mime, "Cache-Control": "no-cache"], body: data)
}

// ---------------- 系统音频路由(sysroute) ----------------

/// sysroute 环回决策:① 已有 sonicanvas 虚拟声卡优先;② 自研驱动在场 → 现场建
/// 「Sonicanvas System Audio」2ch 卡;③ 回退传统环回;仍无 → nil。
public func ensureSysLoopback(_ hardware: AudioCore) -> JSONValue? {
    if let existing = hardware.findLoopbackDevice() { return existing }
    if let card = try? hardware.vaCreate(name: "Sonicanvas System Audio", channels: 2) {
        let byUid = hardware.devices.first { $0["uid"]?.stringValue == card["uid"]?.stringValue }
        let ch = card["channels"]?.intValue ?? card["inputs"]?.intValue ?? 2
        if let byUid { return byUid }
        var c: [String: JSONValue] = ["id": card["id"] ?? .null, "name": .string(card["name"]?.stringValue ?? "Sonicanvas System Audio"),
                                      "inputs": .int(Int64(ch)), "outputs": .int(Int64(ch)), "virtual": true, "uid": card["uid"] ?? .null]
        _ = c
        return .object(c)
    }
    return hardware.findLoopbackDevice()
}

/// 物理输出兜底:非环回形态的首个有输出通道的设备。
public func physicalOutputFallback(_ hardware: AudioCore) -> JSONValue? {
    hardware.devices.first { d in
        (d["outputs"]?.intValue ?? 0) > 0
            && (d["name"]?.stringValue ?? "").lowercased().range(of: "blackhole|loopback|sonicanvas|weave|aggregate|virtual", options: .regularExpression) == nil
    }
}

/// sysroute on:切默认输出到环回 + (可选 profileId)自动接线并激活该 Profile。
public func systemAudioOn(_ engine: RoutingEngine, _ hardware: AudioCore, _ body: JSONValue, pushEvent: (String) -> Void) throws -> JSONValue {
    guard let loopback = ensureSysLoopback(hardware) else {
        throw ModelError("未找到虚拟环回设备:可安装 sonicanvas 自研虚拟声卡驱动(SonicanvasVirtualAudio),或 BlackHole(brew install blackhole-2ch)")
    }
    let prev = hardware.getSystemDefaultOutput()
    let loopId = loopback["id"]?.intValue
    if engine.metaValue("systemAudioPrev") == nil, let prev, prev["id"]?.intValue != loopId {
        engine.setMeta("systemAudioPrev", prev)
    } else if engine.metaValue("systemAudioPrev") == nil, prev == nil || prev?["id"]?.intValue == loopId {
        // 默认输出已在环回上(上个会话残留)→ 记物理兜底,off 时有得恢复
        if let fb = physicalOutputFallback(hardware) {
            engine.setMeta("systemAudioPrev", .obj([("id", fb["id"] ?? .null), ("name", fb["name"] ?? .null)]))
        }
    }
    let okSet = hardware.setSystemDefaultOutput(loopId ?? 0)
    engine.setMeta("systemAudioActive", true)
    engine.emitChanged()
    // 环回设备音量归一(实测 0.62 时整环衰减 ~24x;sysroute 期间强制 1.0,best-effort)
    var loopbackVolumeNormalized = false
    if let dev = hardware.devices.first(where: { $0["id"]?.intValue == loopId }),
       engine.metaValue("systemAudioLoopVol") == nil, let v = dev["outVolume"]?.doubleValue {
        engine.setMeta("systemAudioLoopVol", .double(v))
    }
    if (try? hardware.setDeviceControl(loopId ?? 0, "output", volume: 1)) != nil,
       (try? hardware.setDeviceControl(loopId ?? 0, "input", volume: 1)) != nil {
        loopbackVolumeNormalized = true
    }
    var wired: JSONValue? = nil
    if let profileId = body["profileId"]?.stringValue {
        guard let profile = engine.resolveProfile(profileId) else { throw ModelError("profile not found: \(profileId)") }
        if engine.activeProfileId != profile.id {
            engine.setMeta("systemAudioPrevProfileId", engine.activeProfileId.map { .string($0) } ?? .null)
            _ = try engine.activate(profile.id)
            engine.setMeta("systemAudioProfileId", .string(profile.id))
        }
        // system 源节点 + 原输出设备节点 + 直连声道连线
        let lbName = loopback["name"]?.stringValue ?? ""
        let sysRefId = slugName(lbName) + "_in"
        var sysNode = profile.nodes.first { $0.kind == "system" && $0.ref?.id == sysRefId }
        if sysNode == nil {
            sysNode = try engine.addNode(profile.id, ["kind": "system", "ref": .obj([("id", .string(sysRefId)), ("name", .string("\(lbName) (Input)"))]), "channels": 2])
        }
        var outNodeId: String? = nil
        if let prevOut = engine.metaValue("systemAudioPrev") {
            let outName = prevOut["name"]?.stringValue ?? ""
            let outRefId = slugName(outName) + "_out"
            var outNode = profile.nodes.first { $0.kind == "device" && $0.ref?.id == outRefId }
            if outNode == nil {
                outNode = try engine.addNode(profile.id, ["kind": "device", "device": .object(["id": .string(outRefId), "name": .string("\(outName) (Output)")]), "channels": 2])
            }
            outNodeId = outNode?.id
            if let sn = sysNode?.id, let on = outNode?.id {
                for ch in 0..<2 {
                    _ = try? engine.addEdge(profile.id, ["from": .obj([("node", .string(sn)), ("ch", .int(Int64(ch)))]),
                                                            "to": .obj([("node", .string(on)), ("ch", .int(Int64(ch)))])])
                }
            }
        }
        wired = .obj([("profileId", .string(profile.id)), ("source", .string(sysNode?.id ?? "")), ("output", outNodeId.map { .string($0) } ?? .null)])
    }
    if okSet { pushEvent("系统声音采集已开启") }
    return .obj([
        ("active", .bool(okSet)),
        ("loopback", .obj([("id", loopback["id"] ?? .null), ("name", loopback["name"] ?? .null)])),
        ("previousOutput", engine.metaValue("systemAudioPrev") ?? .null),
        ("wired", wired ?? .null),
        ("loopbackVolumeNormalized", .bool(loopbackVolumeNormalized)),
    ])
}

/// sysroute off:默认输出还原 + Profile 生效还原 + 环回音量还原。
public func systemAudioOff(_ engine: RoutingEngine, _ hardware: AudioCore, pushEvent: (String) -> Void) throws -> JSONValue {
    let prev = engine.metaValue("systemAudioPrev")
    var restored = false
    var restoredTo: JSONValue? = nil
    if let prev {
        restored = hardware.setSystemDefaultOutput(prev["id"]?.intValue ?? 0)
        restoredTo = restored ? prev : nil
    }
    // 兜底:previous 缺失/恢复失败且当前默认仍指向环回卡 → 恢复物理输出
    let loop = hardware.findLoopbackDevice()
    if !restored, let loop {
        if let current = hardware.getSystemDefaultOutput(), current["id"]?.intValue == loop["id"]?.intValue {
            if let fb = physicalOutputFallback(hardware), fb["id"]?.intValue != loop["id"]?.intValue {
                restored = hardware.setSystemDefaultOutput(fb["id"]?.intValue ?? 0)
                restoredTo = fb
                pushEvent("默认输出滞留环回卡,已恢复到 \(fb["name"]?.stringValue ?? "")")
            }
        }
    }
    engine.setMeta("systemAudioActive", false)
    let prevProfileId = engine.metaValue("systemAudioPrevProfileId")?.stringValue
    let sysProfileId = engine.metaValue("systemAudioProfileId")?.stringValue
    if let prevProfileId, let sysProfileId, engine.activeProfileId == sysProfileId,
       engine.getProfile(prevProfileId) != nil {
        _ = try? engine.activate(prevProfileId)
    }
    engine.deleteMeta("systemAudioPrevProfileId")
    engine.deleteMeta("systemAudioProfileId")
    if let loopVol = engine.metaValue("systemAudioLoopVol")?.doubleValue {
        if let loop = hardware.findLoopbackDevice(), let id = loop["id"]?.intValue {
            _ = try? hardware.setDeviceControl(id, "output", volume: loopVol)
            _ = try? hardware.setDeviceControl(id, "input", volume: loopVol)
        }
        engine.deleteMeta("systemAudioLoopVol")
    }
    engine.emitChanged()
    pushEvent("系统声音采集已关闭")
    return .obj([("active", false), ("restoredTo", restoredTo ?? .null)])
}

public func systemAudioStatus(_ engine: RoutingEngine, _ hardware: AudioCore?) -> JSONValue {
    guard let hardware else { return .object(["supported": false, "active": false]) }
    let loopback = hardware.findLoopbackDevice()
    // 无环回卡但自研驱动在场:va.list 能通 = on 时可现场建卡 → 也算支持
    var driverAvailable = false
    if loopback == nil {
        driverAvailable = ((try? hardware.vaList()) ?? nil) != nil
    }
    let current = hardware.getSystemDefaultOutput()
    let active = engine.metaValue("systemAudioActive")?.boolValue == true
        && current != nil && loopback != nil
        && current!["id"]?.intValue == loopback!["id"]?.intValue
    var o: [String: JSONValue] = [
        "supported": .bool(loopback != nil || driverAvailable),
        "active": .bool(active),
        "loopback": loopback.map { .object(["id": $0["id"] ?? .null, "name": $0["name"] ?? .null]) } ?? .null,
        "currentDefaultOutput": current ?? .null,
        "previousOutput": engine.metaValue("systemAudioPrev") ?? .null,
        "inputFeedActive": .bool(hardware.inputFeedActive),
        "previousInput": hardware.inputFeedActive ? (hardware.inputFeedPrev ?? .null) : .null,
    ]
    _ = o
    return .object(o)
}

// ---------------- 删除保护 ----------------

func assertNodeDeletable(_ c: RouteCtx) throws {
    if c.engine.getPreferences()["allowDeleteActive"]?.boolValue == true { return }
    guard let profile = c.engine.resolveProfile(c.params[0]),
          let node = c.engine.resolveNode(profile, c.params.count > 1 ? c.params[1] : nil) else { return }
    let hint = "可在设置中开启「允许删除使用中的节点」"
    if node.kind == "application", let hw = c.hardware {
        let apps = listApps(hw)
        if let info = apps.first(where: { $0["name"]?.stringValue == node.ref?.name }) {
            if info["recording"]?.boolValue == true {
                throw ModelError("「\(node.ref?.name ?? "")」正在录音，不能删除；\(hint)")
            }
            if info["playing"]?.boolValue == true {
                throw ModelError("「\(node.ref?.name ?? "")」正在播放，不能删除；\(hint)")
            }
        }
    }
    if ["input", "device", "soundcard"].contains(node.kind), let hw = c.hardware {
        let phys = listPhysical(hardware: hw, helper: c.helper)
        if node.kind == "soundcard" {
            let cards = phys["cards"]?.arrayValue ?? []
            let entry = cards.first { x in
                if let uid = x["uid"]?.stringValue, !uid.isEmpty { return uid == node.ref?.uid }
                return x["id"]?.stringValue == node.ref?.id
            }
            if let entry, let hwId = entry["hwId"]?.intValue,
               let dev = hw.devices.first(where: { $0["id"]?.intValue == hwId }),
               dev["runningInput"]?.boolValue == true || dev["runningOutput"]?.boolValue == true {
                throw ModelError("「\(node.ref?.name ?? "")」正在使用中（\(dev["runningInput"]?.boolValue == true ? "录音" : "播放")），不能删除；\(hint)")
            }
        } else {
            let list = node.kind == "input" ? (phys["inputs"]?.arrayValue ?? []) : (phys["outputs"]?.arrayValue ?? [])
            if let entry = list.first(where: { $0["id"]?.stringValue == node.ref?.id }),
               let hwId = entry["hwId"]?.intValue,
               let dev = hw.devices.first(where: { $0["id"]?.intValue == hwId }) {
                let inUse = node.kind == "input" ? dev["runningInput"]?.boolValue == true : dev["runningOutput"]?.boolValue == true
                if inUse {
                    throw ModelError("「\(node.ref?.name ?? "")」正在使用中（\(node.kind == "input" ? "录音" : "播放")），不能删除；\(hint)")
                }
            }
        }
    }
}

// ---------------- 种子画布 ----------------

/// 新建/首启 Profile 的默认画布:虚拟声卡 + 信号发生器 + 录音机,连线成演示回路。
public func seedProfileCanvas(engine: RoutingEngine, hardware: AudioCore?, profile: Profile) {
    let pid = profile.id
    let card = hardware.flatMap { try? $0.vaCreate(name: "Sonicanvas 虚拟声卡", channels: 2) }
    guard let tone = try? engine.addNode(pid, ["kind": "tone", "pinned": true, "x": .int(36), "y": .int(36)]) else { return }
    guard let rec = try? engine.addNode(pid, ["kind": "recorder", "pinned": true, "x": .int(390), "y": .int(36)]) else { return }
    if let card, let cardName = card["name"]?.stringValue {
        let spot = freeSpot(profile.nodes, 780, 36)
        if let sc = try? engine.addNode(pid, ["kind": "soundcard",
            "device": .object(["id": .string(slugName(cardName)), "name": .string(cardName), "uid": card["uid"] ?? .null]),
            "channels": card["channels"] ?? .int(2), "pinned": true,
            "x": .int(Int64(spot.x)), "y": .int(Int64(spot.y))]) {
            _ = try? engine.addEdge(pid, ["from": .obj([("node", .string(tone.id)), ("ch", .int(0))]), "to": .obj([("node", .string(sc.id)), ("ch", .int(0))])])
            _ = try? engine.addEdge(pid, ["from": .obj([("node", .string(sc.id)), ("ch", .int(0))]), "to": .obj([("node", .string(rec.id)), ("ch", .int(0))])])
        }
    }
}

// ---------------- 应用/文件选择对话框(osascript,单飞守卫) ----------------

let appPickLock = NSLock()
var appPickBusy = false

func pickDialog(_ script: String) throws -> String? {
    let r = runCommand("/usr/bin/osascript", ["-e", script], timeout: 300)
    if r.code != 0 {
        if r.stderr.range(of: "-128|cancel|取消", options: [.regularExpression, .caseInsensitive]) != nil { return nil }
        throw ModelError(r.stderr.isEmpty ? "osascript exited \(r.code)" : r.stderr)
    }
    let path = r.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
    return path.isEmpty ? nil : path
}

// ---------------- 路由分发 ----------------

public func routeRequest(_ c: inout RouteCtx, _ req: HttpRequest) -> HttpResponse {
    let segs = req.path.split(separator: "/").map(String.init)
    let method = req.method
    let body = c.body

    func needBody() -> JSONValue { body ?? .object([:]) }

    // health / snapshot
    if method == "GET", req.path == "/api/health" {
        let h = c.hardware
        var o: [String: JSONValue] = [:]
        o["ok"] = true
        o["app"] = "sonicanvas"
        // 平台身份/实例信息(契约 §3.1,arch-unify C4):对齐 Windows 侧字段集
        o["platform"] = .string("macos")
        o["instanceId"] = .string(c.instanceId)
        o["processId"] = .int(Int64(ProcessInfo.processInfo.processIdentifier))
        o["dataDirectory"] = .string(c.homeDir)
        o["logDirectory"] = .string(c.homeDir + "/logs")
        o["version"] = .int(3)
        o["appVersion"] = appVersionJson()
        // 壳在场恒输出布尔(对齐 win;无壳 false)
        o["desktopShell"] = .bool(c.shellURL != nil)
        o["profiles"] = .int(Int64(c.engine.profileCount))
        o["activeProfileId"] = c.engine.activeProfileId.map { .string($0) } ?? .null
        o["hardware"] = .bool(h?.started ?? false)
        return ok(.object(o))
    }
    if method == "GET", req.path == "/api/capabilities" {
        // 平台能力上报(契约 §1 / arch-unify C4):形状对齐 Windows;mac 按真实能力取值
        // —— 第三方插件(clap/vst3/lv2/au)可用、自研 HAL 驱动可建虚拟声卡、CoreAudio
        // 原声接管(tap)与 CoreMIDI 虚拟端口可用;后两者为 mac 平台扩展键。
        return ok(.object([
            "platform": .string("macos"),
            "configVersion": .int(Int64(CONFIG_VERSION)),
            "graphEditing": .bool(true),
            "profileExchange": .bool(true),
            "blockExchange": .bool(true),
            "audioGraph": .bool(c.hardware?.ready ?? false),
            "virtualDeviceCreate": .bool(true),
            "pluginFormats": .array(["clap", "vst3", "lv2", "au"].map { .string($0) }),
            "systemAudio": .bool(true),
            "midiVirtual": .bool(true),
        ]))
    }
    if method == "POST", req.path == "/api/shell/window" {
        // 窗口控制统一通道(契约 §6.1,arch-unify C3):转发到壳的本地 HTTP 监听,
        // 透传壳的响应状态与 JSON;无壳 400、缺/非法 action 400(文案对齐契约)。
        guard let shellBase = c.shellURL else {
            return failMessage("no desktop shell window attached")
        }
        guard let action = body?["action"]?.stringValue, !action.isEmpty else {
            return failMessage("action is required")
        }
        guard ["minimize", "maximize", "restore", "maximize-toggle", "close", "drag"].contains(action) else {
            return failMessage("action must be minimize, maximize, restore, maximize-toggle, close or drag")
        }
        // 路由跑在每连接线程上,同步等待(~5s 上限)不阻塞其它连接
        var request = URLRequest(url: URL(string: shellBase) ?? URL(string: "http://127.0.0.1:1")!)
        request.httpMethod = "POST"
        request.timeoutInterval = 5
        request.httpBody = Data(JSONValue.object(["action": .string(action)]).encoded().utf8)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let sem = DispatchSemaphore(value: 0)
        var status = 502
        var payload = Data("{\"ok\":false,\"error\":\"shell bridge unreachable\"}".utf8)
        URLSession.shared.dataTask(with: request) { data, resp, _ in
            if let http = resp as? HTTPURLResponse { status = http.statusCode }
            if let data = data, !data.isEmpty { payload = data }
            sem.signal()
        }.resume()
        _ = sem.wait(timeout: .now() + 6)
        return HttpResponse.json(status, String(data: payload, encoding: .utf8) ?? "{}")
    }
    if method == "GET", req.path == "/api/profiles" {
        var snap = c.engine.snapshot().objectValue ?? [:]
        snap["undoDepth"] = .int(Int64(c.engine.undoDepth()))
        snap["redoDepth"] = .int(Int64(c.engine.redoDepth()))
        return ok(.object(snap))
    }
    if req.path == "/api/preferences" {
        if method == "GET" { return ok(c.engine.getPreferences()) }
        if method == "PUT" { return ok(c.engine.updatePreferences(needBody())) }
    }
    if method == "GET", req.path == "/api/events/log" {
        return ok(.object(["events": .array(c.recentEvents())]))
    }
    if method == "POST", req.path == "/api/log" {
        let level = body?["level"]?.stringValue ?? "error"
        let message = String((body?["message"]?.stringValue ?? "").prefix(500))
            .components(separatedBy: .whitespacesAndNewlines).joined(separator: " ")
        let stack = (body?["stack"]?.stringValue ?? "").split(separator: "\n").prefix(4).joined(separator: " | ")
        print("[gui \(level)] \(message)\(stack.isEmpty ? "" : "  " + stack)")
        return ok(.object(["logged": true]))
    }

    // profiles CRUD
    if method == "POST", req.path == "/api/profiles" {
        do {
            let p = try c.engine.addProfile(needBody())
            if body?["seed"]?.boolValue == true {
                seedProfileCanvas(engine: c.engine, hardware: c.hardware, profile: p)
            }
            return ok(p.json, 201)
        } catch { return fail(error) }
    }
    if let p = segs.match("api/profiles/:id") {
        c.params = p
        do {
            switch (method, req.path) {
            case ("GET", _):
                guard let prof = c.engine.resolveProfile(p[0]) else { throw ModelError("profile not found: \(p[0])") }
                return ok(prof.json)
            case ("PATCH", _):
                return ok(try c.engine.updateProfile(p[0], needBody()).json)
            case ("DELETE", _):
                return ok(try c.engine.removeProfile(p[0]))
            default: break
            }
        } catch { return fail(error) }
    }
    if method == "POST", let p = segs.match("api/profiles/:id/activate") {
        c.params = p
        do { return ok(try c.engine.activate(p[0]).json) } catch { return fail(error) }
    }
    if method == "GET", let p = segs.match("api/profiles/:id/export") {
        guard let prof = c.engine.resolveProfile(p[0]) else { return failMessage("profile not found: \(p[0])") }
        let payload = JSONValue.obj([
            ("app", "sonicanvas"),
            ("exportedAt", .string(ISO8601DateFormatter().string(from: Date()))),
            ("profile", .obj([("name", .string(prof.name)), ("nodes", .array(prof.nodes.map { $0.json })), ("edges", .array(prof.edges.map { $0.json }))])),
        ])
        let name = slugName(prof.name)
        return HttpResponse(status: 200,
                            headers: ["Content-Type": "application/json",
                                      "Content-Disposition": "attachment; filename=\"sonicanvas-\(name).json\""],
                            body: Data(payload.encoded(pretty: true).utf8))
    }
    if method == "POST", req.path == "/api/profiles/import" {
        let payload = body?["profile"] ?? body ?? .object([:])
        do { return ok(try c.engine.importProfile(payload).json, 201) } catch { return fail(error) }
    }
    if method == "POST", req.path == "/api/undo" {
        var r = c.engine.undo().objectValue ?? [:]
        r["undoDepth"] = .int(Int64(c.engine.undoDepth()))
        r["redoDepth"] = .int(Int64(c.engine.redoDepth()))
        return ok(.object(r))
    }
    if method == "POST", req.path == "/api/redo" {
        var r = c.engine.redo().objectValue ?? [:]
        r["undoDepth"] = .int(Int64(c.engine.undoDepth()))
        r["redoDepth"] = .int(Int64(c.engine.redoDepth()))
        return ok(.object(r))
    }

    // nodes / edges
    if method == "POST", let p = segs.match("api/profiles/:id/nodes") {
        c.params = p
        do {
            return try withUndo(c) {
                var spec = needBody()
                // kind=block + blockId:从 Block 库实例化(内嵌定义副本)
                if spec["kind"]?.stringValue == "block", let blockId = spec["blockId"]?.stringValue, spec["block"] == nil {
                    guard let def = c.engine.getBlockDef(blockId) else { throw ModelError("block not found: \(blockId)") }
                    var o = spec.objectValue ?? [:]
                    o["block"] = def.json
                    spec = .object(o)
                }
                return try c.engine.addNode(p[0], spec).json
            }
        } catch { return fail(error) }
    }
    if method == "PATCH", let p = segs.match("api/profiles/:id/nodes/:nid") {
        c.params = p
        do { return try withUndo(c) { try c.engine.updateNode(p[0], p[1], needBody()).json } }
        catch { return fail(error) }
    }
    if method == "DELETE", let p = segs.match("api/profiles/:id/nodes/:nid") {
        c.params = p
        do {
            try assertNodeDeletable(c)
            return try withUndo(c) { try c.engine.removeNode(p[0], p[1]) }
        } catch { return fail(error) }
    }
    if method == "POST", let p = segs.match("api/profiles/:id/nodes/:nid/dissolve") {
        c.params = p
        do { return try withUndo(c) { try c.engine.dissolveBlock(p[0], p[1]) } }
        catch { return fail(error) }
    }
    if method == "POST", let p = segs.match("api/profiles/:id/nodes/:nid/plugin-gui") {
        guard let profile = c.engine.resolveProfile(p[0]) else { return failMessage("profile not found: \(p[0])") }
        guard let node = profile.nodes.first(where: { $0.id == p[1] || $0.id.hasPrefix(p[1]) }) else {
            return failMessage("node not found: \(p[1])")
        }
        guard node.kind == "plugin" else { return failMessage("not a plugin node") }
        guard let hw = c.hardware else { return failMessage("audio core not available") }
        let open = !(body?["open"]?.boolValue == false)
        do { return ok(try hw.pluginGui(node.id, open)) } catch { return fail(error) }
    }
    if method == "POST", let p = segs.match("api/profiles/:id/edges") {
        c.params = p
        let spec = needBody()
        // 技术可行性校验:设备源/目标必须能解析到真实硬件(应用节点允许期望流)
        if let hw = c.hardware, hw.ready, let profile = c.engine.resolveProfile(p[0]) {
            func node(_ id: JSONValue?) -> Node? {
                guard let id = id?.stringValue else { return nil }
                return profile.nodes.first { $0.id == id }
            }
            let from = node(spec["from"]?["node"])
            let to = node(spec["to"]?["node"])
            if let from, from.kind == "input" || from.kind == "system",
               hw.findInput(from.ref?.id, from.ref?.name) == nil {
                return failMessage("无法建立音频流：输入设备「\(from.ref?.name ?? from.ref?.id ?? "")」不存在（可能已移除）")
            }
            if let from, from.kind == "soundcard", hw.findCard(from.ref?.id, from.ref?.name, from.ref?.uid) == nil {
                return failMessage("无法建立音频流：声卡「\(from.ref?.name ?? from.ref?.id ?? "")」不存在（可能已删除）")
            }
            if let to, to.kind == "device", hw.findOutput(to.ref?.id, to.ref?.name) == nil {
                return failMessage("无法建立音频流：输出设备「\(to.ref?.name ?? to.ref?.id ?? "")」不存在（可能已移除）")
            }
            if let to, to.kind == "soundcard", hw.findCard(to.ref?.id, to.ref?.name, to.ref?.uid) == nil {
                return failMessage("无法建立音频流：声卡「\(to.ref?.name ?? to.ref?.id ?? "")」不存在（可能已删除）")
            }
        }
        do { return try withUndo(c) { try c.engine.addEdge(p[0], spec).json } }
        catch { return fail(error) }
    }
    if method == "PATCH", let p = segs.match("api/profiles/:id/edges/:eid") {
        c.params = p
        do { return try withUndo(c) { try c.engine.updateEdge(p[0], p[1], needBody()).json } }
        catch { return fail(error) }
    }
    if method == "DELETE", let p = segs.match("api/profiles/:id/edges/:eid") {
        c.params = p
        do { return try withUndo(c) { try c.engine.removeEdge(p[0], p[1]) } }
        catch { return fail(error) }
    }

    // Block 库
    if method == "GET", req.path == "/api/blocks" { return ok(c.engine.listBlocks()) }
    if method == "POST", req.path == "/api/blocks" {
        guard let profileId = body?["profileId"]?.stringValue else { return failMessage("profileId is required") }
        let nodeIds = body?["nodeIds"]?.arrayValue?.compactMap { $0.stringValue } ?? []
        do { return ok(try c.engine.saveBlockFromSelection(profileId, nodeIds, body?["name"]?.stringValue).json, 201) }
        catch { return fail(error) }
    }
    if method == "DELETE", let p = segs.match("api/blocks/:id") {
        do { return ok(try c.engine.removeBlock(p[0])) } catch { return fail(error) }
    }
    if method == "GET", let p = segs.match("api/blocks/:id/export") {
        guard let def = c.engine.getBlockDef(p[0]) else { return failMessage("block not found: \(p[0])") }
        let payload = JSONValue.obj([
            ("app", "sonicanvas"), ("kind", .string("block")),
            ("exportedAt", .string(ISO8601DateFormatter().string(from: Date()))),
            ("block", .obj([("name", .string(def.name ?? "Block")),
                            ("nodes", .array(def.nodes.map { $0.json })),
                            ("edges", .array(def.edges.map { $0.json }))])),
        ])
        return HttpResponse(status: 200,
                            headers: ["Content-Type": "application/json",
                                      "Content-Disposition": "attachment; filename=\"sonicanvas-\(slugName(def.name ?? "block")).scblock\""],
                            body: Data(payload.encoded(pretty: true).utf8))
    }
    if method == "POST", req.path == "/api/blocks/import" {
        let payload = body?["block"] ?? body ?? .object([:])
        do { return ok(try c.engine.importBlockDef(payload).json, 201) } catch { return fail(error) }
    }

    // MIDI
    if method == "GET", req.path == "/api/midi" {
        return ok(c.hardware?.midiList() ?? .object(["devices": .array([]), "destinations": .array([])]))
    }
    if method == "POST", req.path == "/api/midi/keys" {
        guard let nodeId = body?["nodeId"]?.stringValue else { return failMessage("nodeId required") }
        guard let profile = c.engine.activeProfile(),
              let node = profile.nodes.first(where: { $0.id == nodeId }) else {
            return failMessage("midi node not found in active profile: \(nodeId)")
        }
        guard node.kind == "midi" else { return failMessage("midi node not found in active profile: \(nodeId)") }
        guard let hw = c.hardware else { return failMessage("audio core not available") }
        do {
            return ok(try hw.midiNote(nodeId,
                                      on: body?["on"]?.boolValue ?? true,
                                      note: body?["note"]?.intValue ?? 60,
                                      velocity: body?["velocity"]?.intValue ?? 100))
        } catch { return fail(error) }
    }

    // physical / vdevices / plugins / apps
    if method == "GET", req.path == "/api/physical" {
        return ok(listPhysical(refresh: req.query["refresh"] == "1", hardware: c.hardware, helper: c.helper))
    }
    if method == "GET", req.path == "/api/vdevices" {
        guard let hw = c.hardware, hw.ready else { return ok(.object(["driver": false, "devices": .array([])])) }
        if let list = try? hw.vaList() { return ok(.object(["driver": true, "devices": .array(list)])) }
        return ok(.object(["driver": false, "devices": .array([])]))
    }
    if method == "POST", req.path == "/api/vdevices" {
        guard let hw = c.hardware else { return failMessage("需要音频核(bin/sc-audio 缺失或未启动)") }
        let name = (body?["name"]?.stringValue ?? "").trimmingCharacters(in: .whitespaces)
        if name.isEmpty || name.count > 96 { return failMessage("name is required(1..96 字符)") }
        let ch = roundedInt(body?["channels"] ?? .int(2)) ?? 0
        guard ch >= 1, ch <= 64 else { return failMessage("channels must be an integer between 1 and 64") }
        do {
            let created = try hw.vaCreate(name: name, channels: ch)
            // 创建成功 → 默认上画布(生效 Profile 优先;唯一 Profile;全无 → 新建不激活)
            var profile = c.engine.activeProfile()
            if profile == nil && c.engine.profileCount == 1 { profile = c.engine.allProfiles.first }
            if profile == nil { profile = try c.engine.addProfile(["name": "Profile 1"]) }
            var nodeId: JSONValue = .null
            if let profile {
                let ys = profile.nodes.filter { Double($0.x ?? -1) >= 780 && Double($0.x ?? -1) < 1020 }.map { Double($0.y ?? 0) }
                let spot = freeSpot(profile.nodes, 780, ys.isEmpty ? 36 : ys.max()! + 172)
                var dev: [String: JSONValue] = ["id": .string(slugName(created["name"]?.stringValue ?? name)), "name": created["name"] ?? .string(name)]
                if let uid = created["uid"] { dev["uid"] = uid }
                if let node = try? c.engine.addNode(profile.id, ["kind": "soundcard", "device": .object(dev),
                    "channels": .int(Int64(ch)), "x": .int(Int64(spot.x)), "y": .int(Int64(spot.y))]) {
                    nodeId = .string(node.id)
                }
            }
            c.pushEvent("虚拟声卡已创建:\(created["name"]?.stringValue ?? name)(\(ch) 通道)")
            var o = created.objectValue ?? [:]
            o["profileId"] = profile.map { .string($0.id) } ?? .null
            o["nodeId"] = nodeId
            return ok(.object(o), 201)
        } catch { return fail(error) }
    }
    if method == "PATCH", let p = segs.match("api/vdevices/:uid") {
        guard let hw = c.hardware else { return failMessage("需要音频核(bin/sc-audio 缺失或未启动)") }
        let uid = p[0]
        let channels = body?["channels"] == nil ? nil : roundedInt(body?["channels"])
        let name = body?["name"]?.stringValue
        do {
            // 通道数变化 = 设备重配置:先静默停端点(带活跃 IOProc 重配会死锁 HAL)
            let before = (try? hw.vaList())?.first { $0["uid"]?.stringValue == uid }
            if channels != nil, let before, let id = before["id"]?.intValue { hw.quiesceDevice(id) }
            let updated = try hw.vaUpdate(uid, channels: channels, name: name)
            _ = hw.devicesList()
            c.engine.emit(.ambient(.object(["kind": .string("devices")])))
            if let channels, let id = updated["id"]?.intValue { hw.restartDeviceEndpoints(id) }
            // 同步画布上的声卡节点(所有 Profile 内同 uid)
            var patch: [String: JSONValue] = [:]
            if let channels { patch["channels"] = .int(Int64(channels)) }
            if let name { patch["name"] = .string(name) }
            if !patch.isEmpty {
                for profile in c.engine.allProfiles {
                    if let node = profile.nodes.first(where: { $0.kind == "soundcard" && $0.ref?.uid == uid }) {
                        _ = try? c.engine.updateNode(profile.id, node.id, .object(patch))
                    }
                }
            }
            c.pushEvent("虚拟声卡已更新:\(updated["name"]?.stringValue ?? uid)\(channels != nil ? "(\(channels!) 通道)" : "")")
            return ok(updated)
        } catch { return fail(error) }
    }
    if method == "DELETE", let p = segs.match("api/vdevices/:uid") {
        guard let hw = c.hardware else { return failMessage("需要音频核(bin/sc-audio 缺失或未启动)") }
        let uid = p[0]
        do {
            let before = (try? hw.vaList())?.first { $0["uid"]?.stringValue == uid }
            if let before, let id = before["id"]?.intValue { hw.quiesceDevice(id) }
            let removed = try hw.vaRemove(uid)
            if let name = before?["name"]?.stringValue { c.pushEvent("虚拟声卡已删除:\(name)") }
            _ = removeSoundcardNodesByUid(c.engine, uid)
            return ok(removed)
        } catch { return fail(error) }
    }
    if method == "GET", req.path == "/api/plugins" {
        let r = c.plugins.list(refresh: req.query["refresh"] == "1")
        if let err = r.error {
            let last = c.recentEvents().last?["msg"]?.stringValue
            if last != "插件扫描失败: \(err)" { c.pushEvent("插件扫描失败: \(err)") }
        }
        let prefs = c.engine.getPreferences()
        let fmtPref: [String: Bool] = [
            "clap": prefs["pluginClap"]?.boolValue ?? true,
            "au": prefs["pluginAu"]?.boolValue ?? true,
            "lv2": prefs["pluginLv2"]?.boolValue ?? true,
            "vst3": prefs["pluginVst3"]?.boolValue ?? true,
        ]
        let enabled = fmtPref.filter { $0.value }.keys
        if enabled.count == 4 { return ok(r.json) }
        let filtered = r.plugins.filter { enabled.contains($0["format"]?.stringValue ?? "clap") }
        var j = r.json.objectValue ?? [:]
        j["plugins"] = .array(filtered)
        return ok(.object(j))
    }
    if method == "GET", req.path == "/api/apps" {
        return ok(.array(listApps(c.hardware)))
    }
    if method == "GET", req.path == "/api/apps/icon" {
        let name = (req.query["name"] ?? "").trimmingCharacters(in: .whitespaces)
        guard !name.isEmpty else { return failMessage("name required") }
        let apps = listApps(c.hardware)
        guard let png = appIconPng(name: name, apps: apps, cacheDir: c.homeDir + "/icon-cache") else {
            return HttpResponse.json(404, JSONValue.object(["ok": false, "error": "icon not found"]).encoded(),
                                     extra: ["Cache-Control": "public, max-age=60"])
        }
        guard let data = readFileData(png) else { return failMessage("icon not found") }
        return HttpResponse(status: 200, headers: ["Content-Type": "image/png", "Cache-Control": "public, max-age=86400"], body: data)
    }
    if method == "POST", req.path == "/api/apps/pick" {
        if let path = body?["path"]?.stringValue {
            do { return ok(try resolveAppBundle(path)) } catch { return fail(error) }
        }
        appPickLock.lock()
        if appPickBusy {
            appPickLock.unlock()
            return failMessage("文件选择窗口已打开,请先完成或取消")
        }
        appPickBusy = true
        appPickLock.unlock()
        defer { appPickLock.lock(); appPickBusy = false; appPickLock.unlock() }
        do {
            let script = "POSIX path of (choose file of type {\"com.apple.application-bundle\"} with prompt \"选择要添加的应用\" default location (POSIX file \"/Applications\"))"
            guard let path = try pickDialog(script) else { return ok(.object(["canceled": true])) }
            return ok(try resolveAppBundle(path))
        } catch { return fail(error) }
    }
    if method == "POST", req.path == "/api/player/pick" {
        appPickLock.lock()
        if appPickBusy {
            appPickLock.unlock()
            return failMessage("文件选择窗口已打开,请先完成或取消")
        }
        appPickBusy = true
        appPickLock.unlock()
        defer { appPickLock.lock(); appPickBusy = false; appPickLock.unlock() }
        do {
            let script = "POSIX path of (choose file of type {\"public.audio\"} with prompt \"选择音频文件\")"
            guard let path = try pickDialog(script) else { return ok(.object(["canceled": true])) }
            return ok(.object(["path": .string(path), "name": .string((path as NSString).lastPathComponent)]))
        } catch { return fail(error) }
    }

    // 权限
    if method == "GET", req.path == "/api/permissions" {
        guard let perms = c.perms else { return failMessage("perms unavailable") }
        return ok(perms.status())
    }
    if method == "POST", req.path == "/api/permissions/request" {
        guard let perms = c.perms else { return failMessage("perms unavailable") }
        do { return ok(try perms.request(body?["kind"]?.stringValue)) } catch { return fail(error) }
    }
    if method == "POST", req.path == "/api/permissions/open-settings" {
        guard let perms = c.perms else { return failMessage("perms unavailable") }
        do { return ok(try perms.openSettings(body?["kind"]?.stringValue)) } catch { return fail(error) }
    }

    // 设备控制
    if method == "POST", req.path == "/api/devices/control" {
        guard let hw = c.hardware else { return failMessage("需要音频核(bin/sc-audio 缺失或未启动)") }
        guard let hwId = body?["hwId"]?.intValue else { return failMessage("hwId is required") }
        let volume = body?["volume"]?.doubleValue
        let mute = body?["mute"]?.boolValue
        if volume == nil && mute == nil { return failMessage("volume or mute is required") }
        let scope = body?["scope"]?.stringValue == "input" ? "input" : "output"
        do { return ok(try hw.setDeviceControl(hwId, scope, volume: volume, mute: mute)) }
        catch { return fail(error) }
    }
    if method == "POST", req.path == "/api/system/default" {
        guard let hw = c.hardware else { return failMessage("需要音频核(bin/sc-audio 缺失或未启动)") }
        guard let id = body?["hwId"]?.intValue else { return failMessage("hwId is required") }
        let scope = body?["scope"]?.stringValue
        guard scope == "input" || scope == "output" else { return failMessage("scope must be input or output") }
        guard let dev = hw.devices.first(where: { $0["id"]?.intValue == id }),
              (scope == "input" ? dev["inputs"] : dev["outputs"])?.intValue ?? 0 > 0 else {
            return failMessage("device not found: \(id)")
        }
        do { return ok(try hw.setDefaultDevice(id, scope!)) } catch { return fail(error) }
    }

    // tone / tap / hardware
    if method == "POST", req.path == "/api/audio/tone" {
        guard let profileId = body?["profileId"]?.stringValue else { return failMessage("profileId is required") }
        guard let hw = c.hardware else { return failMessage("tone 需要音频核(bin/sc-audio 缺失或未启动)") }
        do {
            return ok(try hw.tone(profileId,
                                  freq: body?["freq"]?.doubleValue ?? 440,
                                  ms: body?["ms"]?.intValue ?? 1500,
                                  amp: body?["amp"]?.doubleValue ?? 0.85))
        } catch { return fail(error) }
    }
    if method == "GET", let p = segs.match("api/audio/tap/:id") {
        do { return ok(try c.engine.tap(p[0])) } catch { return fail(error) }
    }
    if method == "GET", req.path == "/api/hardware" {
        return ok(c.hardware?.status() ?? .object(["available": false, "started": false]))
    }

    // system-audio(sysroute)
    if method == "GET", req.path == "/api/system-audio" {
        return ok(systemAudioStatus(c.engine, c.hardware))
    }
    if method == "POST", req.path == "/api/system-audio" {
        guard let hw = c.hardware, hw.available else { return failMessage("hardware helper unavailable") }
        let action = body?["action"]?.stringValue ?? "on"
        do {
            if action == "on" { return ok(try systemAudioOn(c.engine, hw, needBody(), pushEvent: c.pushEvent)) }
            if action == "off" { return ok(try systemAudioOff(c.engine, hw, pushEvent: c.pushEvent)) }
            return failMessage("action must be on or off")
        } catch { return fail(error) }
    }

    // 录音
    if method == "POST", req.path == "/api/record/start" {
        guard let nodeId = body?["nodeId"]?.stringValue else { return failMessage("nodeId is required(录音机节点)") }
        guard let hw = c.hardware else { return failMessage("录音需要音频核(bin/sc-audio 缺失或未启动)") }
        do {
            let r = try hw.recordStart(nodeId)
            if let found = c.engine.findNode(nodeId) {
                let label = found.node.params.name ?? found.node.ref?.name ?? "录音机"
                c.pushEvent("录音开始:\(label)")
            }
            c.broadcast("recordings", hw.recordingStatus())
            return ok(r, 201)
        } catch { return fail(error) }
    }
    if method == "GET", req.path == "/api/record/status" {
        return ok(c.hardware?.recordingStatus() ?? .array([]))
    }
    if method == "POST", req.path == "/api/record/stop" {
        guard let nodeId = body?["nodeId"]?.stringValue else { return failMessage("nodeId is required(录音机节点)") }
        guard let hw = c.hardware else { return failMessage("录音需要音频核(bin/sc-audio 缺失或未启动)") }
        do {
            let r = try hw.recordStop(nodeId, file: body?["file"]?.stringValue, homeDir: c.homeDir)
            if let file = r["wav"]?["file"]?.stringValue {
                let secs = max(1, Int((r["wav"]?["ms"]?.doubleValue ?? 0) / 1000))
                c.pushEvent("录音完成:\((file as NSString).lastPathComponent) · \(secs)s")
            }
            c.broadcast("recordings", hw.recordingStatus())
            return ok(r)
        } catch { return fail(error) }
    }
    if method == "GET", req.path == "/api/record/files" {
        let dir = c.homeDir + "/recordings"
        var out: [JSONValue] = []
        for name in (try? FileManager.default.contentsOfDirectory(atPath: dir)) ?? [] where name.hasSuffix(".wav") {
            let file = dir + "/" + name
            var st = stat()
            guard stat(file, &st) == 0 else { continue }
            let mtime = Double(st.st_mtimespec.tv_sec) + Double(st.st_mtimespec.tv_nsec) / 1e9
            out.append(.object(["file": .string(file), "name": .string(name),
                                "size": .int(Int64(st.st_size)), "mtime": .double(mtime * 1000)]))
        }
        out.sort { ($0["mtime"]?.doubleValue ?? 0) > ($1["mtime"]?.doubleValue ?? 0) }
        return ok(.array(Array(out.prefix(100)))) // 上限 100 与 Windows/契约 §1 对齐（arch-unify D2）
    }
    if method == "POST", req.path == "/api/record/reveal" {
        let file = body?["file"]?.stringValue ?? ""
        let dir = c.homeDir + "/recordings"
        let abs = (file as NSString).standardizingPath
        guard abs.hasPrefix(dir + "/"), abs.hasSuffix(".wav") else {
            return failMessage("仅支持定位录音目录内的 WAV 文件")
        }
        guard fileExists(abs) else { return failMessage("录音文件不存在") }
        _ = runCommand("/usr/bin/open", ["-R", abs], timeout: 10)
        return ok(.object(["revealed": .string(abs)]))
    }

    return failMessage("no route: \(method) \(req.path)", 404)
}

public func appVersionJson() -> JSONValue {
    // 版本号:打包时由 build 脚本写入 SONICANVAS_APP_VERSION;开发态读仓库 package.json
    if let v = ProcessInfo.processInfo.environment["SONICANVAS_APP_VERSION"] { return .string(v) }
    for root in candidateAppRoots() {
        if let text = readFileText(root + "/package.json"), let j = JSONValue.parse(text),
           let v = j["version"]?.stringValue { return .string(v) }
    }
    return .string("1.0.0")
}
