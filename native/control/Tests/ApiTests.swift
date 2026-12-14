import Foundation
import SonicanvasKit

// api:REST 信封 / 静态文件 / SSE / 安全(Origin/路径穿越)/ 各路由(假核 e2e)。

func startTestDaemon(home: String, useHardware: Bool = true, firstRunSeed: Bool = false,
                     plugins: PluginCatalog? = nil) throws -> (daemon: Daemon, http: TestHttp) {
    var opts = DaemonOptions(home: home)
    opts.port = 0
    opts.useHardware = useHardware && fakeHelperCmd() != nil
    opts.autolife = false
    opts.firstRunSeed = firstRunSeed
    opts.helperCmd = fakeHelperCmd()
    if let plugins { opts.plugins = plugins }
    resetFakeDefaults()
    let daemon = try startDaemon(opts)
    return (daemon, TestHttp(base: daemon.url))
}

func registerApiTests() {

    it("api: health 信封 + 静态 GUI 伺服") {
        let home = tempHome("sc-api-")
        let (daemon, http) = try startTestDaemon(home: home)
        defer { daemon.shutdown() }
        let (status, json, _) = http.request("GET", "/api/health")
        try eq(status, 200)
        try eq(json?["ok"]?.boolValue, true)
        try eq(json?["data"]?["app"]?.stringValue, "sonicanvas")
        // 静态
        let (s2, _, body) = http.request("GET", "/")
        try eq(s2, 200)
        try ok(body.contains("<!doctype html>"))
        let (s3, _, _) = http.request("GET", "/app.js")
        try eq(s3, 200)
        let (s404, _, _) = http.request("GET", "/nope.js")
        try eq(s404, 404)
    }

    it("api: profile CRUD over HTTP + 生效(全局唯一)+ undo 深度") {
        let home = tempHome("sc-api-")
        let (daemon, http) = try startTestDaemon(home: home)
        defer { daemon.shutdown() }
        let p1 = try http.api("POST", "/api/profiles", body: ["name": "HTTP A"])
        let p2 = try http.api("POST", "/api/profiles", body: ["name": "HTTP B", "active": true])
        _ = try http.api("POST", "/api/profiles/\(p2["id"]!.stringValue!)/activate")
        let snap = try http.api("GET", "/api/profiles")
        try eq(snap["meta"]?["activeProfileId"]?.stringValue, p2["id"]?.stringValue)
        try ok(snap["undoDepth"] != nil, "快照附带 undo 深度")
        // PATCH 重命名
        _ = try http.api("PATCH", "/api/profiles/\(p1["id"]!.stringValue!)", body: ["name": "HTTP A2"])
        try eq(try http.api("GET", "/api/profiles/\(p1["id"]!.stringValue!)")["name"]?.stringValue, "HTTP A2")
        // DELETE
        _ = try http.api("DELETE", "/api/profiles/\(p1["id"]!.stringValue!)")
        try eq((try http.api("GET", "/api/profiles"))["profiles"]?.arrayValue?.count, 1)
    }

    it("api: node/edge CRUD + 校验错误信封(400)+ not found 404") {
        let home = tempHome("sc-api-")
        let (daemon, http) = try startTestDaemon(home: home)
        defer { daemon.shutdown() }
        let p = try http.api("POST", "/api/profiles", body: ["name": "N", "active": true])
        let pid = p["id"]!.stringValue!
        let node = try http.api("POST", "/api/profiles/\(pid)/nodes", body: ["kind": "mixer", "inChannels": 2])
        _ = try http.api("POST", "/api/profiles/\(pid)/nodes", body: ["kind": "tone"])
        let nid = node["id"]!.stringValue!
        _ = try http.api("PATCH", "/api/profiles/\(pid)/nodes/\(nid)", body: ["volume": 0.3])
        let (s1, j1, _) = http.request("POST", "/api/profiles/\(pid)/nodes", body: ["kind": "bogus"])
        try eq(s1, 400)
        try ok(j1?["ok"]?.boolValue == false)
        let (s2, j2, _) = http.request("GET", "/api/profiles/nope-id-xxx")
        try eq(s2, 404)
        try ok((j2?["error"]?.stringValue ?? "").contains("not found"))
        // edge + muted PATCH
        let nodes = try http.api("GET", "/api/profiles/\(pid)")
        let tone = (nodes["nodes"]?.arrayValue ?? []).first { $0["kind"]?.stringValue == "tone" }!
        let edge = try http.api("POST", "/api/profiles/\(pid)/edges", body: ["from": ["node": .string(tone["id"]!.stringValue!), "ch": 0], "to": ["node": .string(nid), "ch": 0]])
        _ = try http.api("PATCH", "/api/profiles/\(pid)/edges/\(edge["id"]!.stringValue!)", body: ["muted": true])
        let after = try http.api("GET", "/api/profiles/\(pid)")
        try ok((after["edges"]?.arrayValue ?? []).first { $0["id"]?.stringValue == edge["id"]?.stringValue }?["muted"]?.boolValue == true)
        // undo over HTTP
        let undo = try http.api("POST", "/api/undo")
        try ok(undo["undone"]?.boolValue == true)
        let redo = try http.api("POST", "/api/redo")
        try ok(redo["redone"]?.boolValue == true)
    }

    it("api: invalid JSON body 400;unknown route 404;OPTIONS 204") {
        let home = tempHome("sc-api-")
        let (daemon, http) = try startTestDaemon(home: home)
        defer { daemon.shutdown() }
        // 手发坏 JSON
        var req = URLRequest(url: URL(string: daemon.url + "/api/profiles")!)
        req.httpMethod = "POST"
        req.httpBody = Data("{bad json".utf8)
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let sem = DispatchSemaphore(value: 0)
        var gotStatus = 0
        URLSession.shared.dataTask(with: req) { _, r, _ in
            gotStatus = (r as? HTTPURLResponse)?.statusCode ?? 0
            sem.signal()
        }.resume()
        _ = sem.wait(timeout: .now() + 10)
        try eq(gotStatus, 400)
        let (s404, _, _) = http.request("GET", "/api/no-such-route")
        try eq(s404, 404)
        let (s204, _, _) = http.request("OPTIONS", "/api/health")
        try eq(s204, 204)
    }

    it("api: security — 跨源 Origin 403、同源放行;静态路径穿越防护") {
        let home = tempHome("sc-api-")
        let (daemon, http) = try startTestDaemon(home: home)
        defer { daemon.shutdown() }
        let (s1, _, _) = http.request("GET", "/api/health", origin: "http://evil.example")
        try eq(s1, 403)
        // 同源放行
        let port = daemon.server.port
        let (s2, _, _) = http.request("GET", "/api/health", origin: "http://127.0.0.1:\(port)")
        try eq(s2, 200)
        // 穿越防护
        let (s3, _, _) = http.request("GET", "/../../etc/passwd")
        try ok(s3 == 404, "归一后不出 webRoot(实际 \(s3))")
    }

    it("api: security — Host 校验挡 DNS rebinding;所有响应带契约安全头") {
        let home = tempHome("sc-api-")
        let (daemon, _) = try startTestDaemon(home: home)
        defer { daemon.shutdown() }
        let port = daemon.server.port
        // 合法:回环名 + 实际端口
        for host in ["127.0.0.1:\(port)", "localhost:\(port)", "LOCALHOST:\(port)"] {
            let r = rawHttp(port: port, "GET /api/health HTTP/1.1\r\nHost: \(host)\r\n\r\n")
            try ok(r.hasPrefix("HTTP/1.1 200"), "Host \(host) 应放行(实际 \(r.prefix(40)))")
        }
        // DNS rebinding:域名已解析到 127.0.0.1,但 Host 仍是攻击者域名 —— 即便 Origin 与之同源
        let rebinding = rawHttp(port: port, "POST /api/record/start HTTP/1.1\r\nHost: evil.example:\(port)\r\nOrigin: http://evil.example:\(port)\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}")
        try ok(rebinding.hasPrefix("HTTP/1.1 403") && rebinding.contains("invalid Host"), "rebinding 应 403 invalid Host(实际 \(rebinding.prefix(60)))")
        // 缺 Host / 缺端口 / 端口不符 / 静态页同样拦
        for req in ["GET /api/health HTTP/1.1\r\n\r\n",
                    "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
                    "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:\(port &+ 1)\r\n\r\n",
                    "GET / HTTP/1.1\r\nHost: evil.example:\(port)\r\n\r\n"] {
            let r = rawHttp(port: port, req)
            try ok(r.hasPrefix("HTTP/1.1 403"), "应 403:\(req.debugDescription)(实际 \(r.prefix(40)))")
        }
        // Origin 不同源 → invalid Origin(Host 合法时)
        let badOrigin = rawHttp(port: port, "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\nOrigin: http://evil.example\r\n\r\n")
        try ok(badOrigin.hasPrefix("HTTP/1.1 403") && badOrigin.contains("invalid Origin"), "跨源 Origin 应 403 invalid Origin")
        // 安全头:普通响应 + 403 响应
        for r in [rawHttp(port: port, "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\n\r\n"), rebinding] {
            let lower = r.lowercased()
            try ok(lower.contains("x-content-type-options: nosniff"), "nosniff")
            try ok(lower.contains("x-frame-options: deny"), "X-Frame-Options: DENY")
            try ok(lower.contains("cache-control: no-store"), "no-store")
        }
        // 纯函数边界
        try ok(!isAllowedHost(nil, port: port, bindHost: "127.0.0.1"), "缺 Host")
        try ok(!isAllowedHost("127.0.0.1.evil.example:\(port)", port: port, bindHost: "127.0.0.1"), "前缀伪装")
        try ok(isAllowedHost("192.168.1.5:\(port)", port: port, bindHost: "192.168.1.5"), "显式 --host 的地址放行")
        try ok(!isAllowedHost("192.168.1.5:\(port)", port: port, bindHost: "0.0.0.0"), "0.0.0.0 不代表任意 Host")
    }

    it("api: SSE 事件流(hello + profiles + levels)") {
        let home = tempHome("sc-api-")
        let (daemon, _) = try startTestDaemon(home: home)
        defer { daemon.shutdown() }
        // 手工 SSE 客户端(URLSession stream 行为不稳 → 直接 socket 读)
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        var addr = sockaddr_in()
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = daemon.server.port.bigEndian
        addr.sin_addr.s_addr = inet_addr("127.0.0.1")
        let connected = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) == 0 }
        }
        try ok(connected, "SSE socket 连接")
        let httpReq = "GET /api/events HTTP/1.1\r\nHost: 127.0.0.1:\(daemon.server.port)\r\nAccept: text/event-stream\r\n\r\n"
        _ = httpReq.data(using: .utf8)!.withUnsafeBytes { Darwin.write(fd, $0.baseAddress!, $0.count) }
        var buf = Data()
        var chunk = [UInt8](repeating: 0, count: 16384)
        let deadline = Date().addingTimeInterval(6)
        var text = ""
        while Date() < deadline {
            let n = read(fd, &chunk, chunk.count)
            if n <= 0 { break }
            buf.append(chunk, count: n)
            text = String(data: buf, encoding: .utf8) ?? text
            if text.contains("event: hello") && (text.contains("event: profiles") || text.contains("event: levels")) { break }
            // 触发一个 profiles 事件(建 profile)
            if !text.isEmpty && !didTouchProfile {
                didTouchProfile = true
                _ = try? daemon.engine.addProfile(["name": "SSE"])
            }
        }
        Darwin.close(fd)
        try ok(text.contains("event: hello"), "hello 事件")
        try ok(text.contains("event: profiles"), "profiles 事件(建 Profile 触发)")
        try ok(text.contains("\"undoDepth\""), "profiles 快照带 undo 深度")
    }

    it("api: 偏好 GET/PUT + apps 透传 isApp + permissions 假核态") {
        let home = tempHome("sc-api-")
        let (daemon, http) = try startTestDaemon(home: home)
        defer { daemon.shutdown() }
        let updated = try http.api("PUT", "/api/preferences", body: ["meters": false, "pluginLv2": false])
        try eq(updated["meters"]?.boolValue, false)
        try eq(updated["pluginLv2"]?.boolValue, false)
        try eq(try http.api("GET", "/api/preferences")["meters"]?.boolValue, false)
        let apps = try http.api("GET", "/api/apps").arrayValue ?? []
        let names = apps.map { $0["name"]?.stringValue ?? "" }
        try ok(names.contains("FakeMusic"), "应用表来自核")
        try ok(!names.contains("sc-audio"), "核自身过滤")
        try ok(apps.contains { $0["isApp"]?.boolValue == false }, "isApp 透传(FakeCall=false)")
        let perms = try http.api("GET", "/api/permissions")
        try eq(perms["available"]?.boolValue, true)
        try eq(perms["mic"]?.stringValue, "notDetermined", "假核权限态恒未决定")
    }

    it("api: vdevices CRUD over HTTP + 自动上画布 + PATCH 通道数同步节点") {
        let home = tempHome("sc-api-")
        let (daemon, http) = try startTestDaemon(home: home)
        defer { daemon.shutdown() }
        let created = try http.api("POST", "/api/vdevices", body: ["name": "HTTP Card", "channels": 2])
        try ok(created["uid"]?.stringValue?.hasPrefix("SonicanvasVA_") == true)
        try ok(created["profileId"]?.stringValue != nil, "自动上画布(建 Profile)")
        try ok(created["nodeId"]?.stringValue != nil, "soundcard 节点已建")
        let list = try http.api("GET", "/api/vdevices")
        try ok((list["devices"]?.arrayValue ?? []).contains { $0["uid"]?.stringValue == created["uid"]?.stringValue })
        let updated = try http.api("PATCH", "/api/vdevices/\(created["uid"]!.stringValue!)", body: ["channels": 6])
        try eq(updated["channels"]?.intValue, 6)
        // 节点通道同步
        let snap = try http.api("GET", "/api/profiles")
        let nodes = (snap["profiles"]?.arrayValue ?? []).flatMap { $0["nodes"]?.arrayValue ?? [] }
        try ok(nodes.contains { $0["kind"]?.stringValue == "soundcard" && $0["channels"]?.intValue == 6 }, "节点通道跟随")
        // 校验错误
        let (s400, _, _) = http.request("POST", "/api/vdevices", body: ["name": "", "channels": 2])
        try eq(s400, 400)
        let (s400b, _, _) = http.request("POST", "/api/vdevices", body: ["name": "X", "channels": 99])
        try eq(s400b, 400)
        // 删除
        _ = try http.api("DELETE", "/api/vdevices/\(created["uid"]!.stringValue!)")
        let list2 = try http.api("GET", "/api/vdevices")
        try ok(!(list2["devices"]?.arrayValue ?? []).contains { $0["uid"]?.stringValue == created["uid"]?.stringValue })
    }

    it("api: system-audio on/off 端到端(假核;默认输出文件切换+恢复)") {
        let home = tempHome("sc-api-")
        let (daemon, http) = try startTestDaemon(home: home)
        defer { daemon.shutdown() }
        let p = try http.api("POST", "/api/profiles", body: ["name": "Sys"])
        let pid = p["id"]!.stringValue!
        let res = try http.api("POST", "/api/system-audio", body: ["action": "on", "profileId": .string(pid)])
        try eq(res["loopback"]?["name"]?.stringValue, "SonicanvasVA Fake Card", "优先 sonicanvas 虚拟声卡")
        try eq(res["previousOutput"]?["name"]?.stringValue, "Fake Speakers")
        try eq(try readFileString(FAKE_DEFAULT_OUTPUT_FILE).trimmingCharacters(in: .whitespacesAndNewlines), "53", "默认输出已切到环回")
        // system 源节点 + 直连
        let after = try http.api("GET", "/api/profiles/\(pid)")
        let sys = (after["nodes"]?.arrayValue ?? []).first { $0["kind"]?.stringValue == "system" }
        try ok(sys != nil)
        try eq(sys?["ref"]?["id"]?.stringValue, "hw_sonicanvasva_fake_card_in")
        let dev = (after["nodes"]?.arrayValue ?? []).first { $0["kind"]?.stringValue == "device" }
        try eq(dev?["ref"]?["id"]?.stringValue, "hw_fake_speakers_out")
        // 状态 + 自动激活
        let status = try http.api("GET", "/api/system-audio")
        try eq(status["active"]?.boolValue, true)
        try eq((try http.api("GET", "/api/profiles"))["meta"]?["activeProfileId"]?.stringValue, pid, "sysroute 自动生效")
        // off 恢复
        let off = try http.api("POST", "/api/system-audio", body: ["action": "off"])
        try eq(off["restoredTo"]?["name"]?.stringValue, "Fake Speakers")
        try eq(try readFileString(FAKE_DEFAULT_OUTPUT_FILE).trimmingCharacters(in: .whitespacesAndNewlines), "51")
        try eq(try http.api("GET", "/api/system-audio")["active"]?.boolValue, false)
    }

    it("api: record start/stop over HTTP + 最近录音列表 + reveal 路径穿越拒绝") {
        let home = tempHome("sc-api-")
        let (daemon, http) = try startTestDaemon(home: home)
        defer { daemon.shutdown() }
        let p = try http.api("POST", "/api/profiles", body: ["name": "Rec", "active": true])
        let pid = p["id"]!.stringValue!
        let tone = try http.api("POST", "/api/profiles/\(pid)/nodes", body: ["kind": "tone", "on": true])
        let rec = try http.api("POST", "/api/profiles/\(pid)/nodes", body: ["kind": "recorder", "inChannels": 2])
        _ = try http.api("POST", "/api/profiles/\(pid)/edges", body: ["from": ["node": .string(tone["id"]!.stringValue!), "ch": 0], "to": ["node": .string(rec["id"]!.stringValue!), "ch": 0]])
        _ = try http.api("POST", "/api/record/start", body: ["nodeId": .string(rec["id"]!.stringValue!)])
        let status = try http.api("GET", "/api/record/status")
        try ok((status.arrayValue ?? []).count == 1, "录音中")
        waitMs(300)
        let stopped = try http.api("POST", "/api/record/stop", body: ["nodeId": .string(rec["id"]!.stringValue!), "file": "api-test.wav"])
        try ok(stopped["wav"]?["file"]?.stringValue?.contains("api-test.wav") == true, "命名落点")
        try ok(fileExists(stopped["wav"]?["file"]?.stringValue ?? "/none"))
        // files 列表
        let files = try http.api("GET", "/api/record/files")
        try ok((files.arrayValue ?? []).contains { $0["name"]?.stringValue == "api-test.wav" })
        // reveal 穿越拒绝
        let (s400, _, _) = http.request("POST", "/api/record/reveal", body: ["file": "/etc/hosts"])
        try eq(s400, 400)
    }

    it("api: plugins 端点(注入假扫描 + 偏好格式过滤)") {
        let home = tempHome("sc-api-")
        let fake = PluginCatalog(helper: ["/nonexistent"], ttlMs: 60_000)
        fake.scanOverride = {
            PluginScanResult(plugins: [
                ["format": "clap", "path": "/fake/Gain.clap", "id": "g1", "name": "Gain", "inChannels": 2, "outChannels": 2],
                ["format": "lv2", "path": "/fake/Rev.lv2", "id": "r1", "name": "Reverb", "inChannels": 2, "outChannels": 2],
            ], scannedAt: nowMs(), error: nil)
        }
        let (daemon, http) = try startTestDaemon(home: home, plugins: fake)
        defer { daemon.shutdown() }
        let r = try http.api("GET", "/api/plugins")
        try eq(r["plugins"]?.arrayValue?.count, 2)
        _ = try http.api("PUT", "/api/preferences", body: ["pluginLv2": false])
        let filtered = try http.api("GET", "/api/plugins")
        try eq(filtered["plugins"]?.arrayValue?.count, 1, "关闭格式整组过滤")
        try eq(filtered["plugins"]?.arrayValue?.first?["format"]?.stringValue, "clap")
    }

    it("api: 仅配置模式(无核)—— apps 空表、tone/record 明确报错、vdevices 空表") {
        let home = tempHome("sc-api-")
        let (daemon, http) = try startTestDaemon(home: home, useHardware: false)
        defer { daemon.shutdown() }
        try eq(try http.api("GET", "/api/apps").arrayValue?.count, 0)
        try eq(try http.api("GET", "/api/vdevices")["devices"]?.arrayValue?.count, 0)
        let (s1, j1, _) = http.request("POST", "/api/audio/tone", body: ["profileId": "x"])
        try eq(s1, 400)
        try ok((j1?["error"]?.stringValue ?? "").contains("音频核"))
        let hw = try http.api("GET", "/api/hardware")
        try eq(hw["available"]?.boolValue, false)
    }

    it("api: apps/pick {path}(CFBundleExecutable 解析 + 非 .app 拒绝)") {
        let home = tempHome("sc-api-")
        let (daemon, http) = try startTestDaemon(home: home, useHardware: false)
        defer { daemon.shutdown() }
        let res = try http.api("POST", "/api/apps/pick", body: ["path": "/System/Applications/Calculator.app"])
        try eq(res["name"]?.stringValue, "Calculator", "可执行名 = CoreAudio 进程表应用名")
        let (s400, _, _) = http.request("POST", "/api/apps/pick", body: ["path": "/Applications"])
        try eq(s400, 400)
        let (s404, _, _) = http.request("POST", "/api/apps/pick", body: ["path": "/Applications/NoSuch.app"])
        try eq(s404, 400)
    }

    it("api: events/log 环形缓冲 + /api/log fire-and-forget") {
        let home = tempHome("sc-api-")
        let (daemon, http) = try startTestDaemon(home: home, useHardware: false)
        defer { daemon.shutdown() }
        let logged = try http.api("POST", "/api/log", body: ["level": "error", "message": "gui test error"])
        try eq(logged["logged"]?.boolValue, true)
        daemon.pushEvent("测试事件")
        let events = try http.api("GET", "/api/events/log")
        try ok((events["events"]?.arrayValue ?? []).contains { $0["msg"]?.stringValue == "测试事件" })
    }

    it("api: hardware 状态端点(captures 拆分 pid/hwId;coreaudioDevices)") {
        let home = tempHome("sc-api-")
        let (daemon, http) = try startTestDaemon(home: home)
        defer { daemon.shutdown() }
        let hw = try http.api("GET", "/api/hardware")
        try eq(hw["mode"]?.stringValue, "core")
        try ok(hw["available"]?.boolValue == true)
        try eq(hw["coreaudioDevices"]?.arrayValue?.count, 5)
    }

    it("api: 分离器档位 — 核只开放部分档位(Intel Mac 仅 eco)：hardware 暴露、新节点默认、下发回退") {
        let home = tempHome("sc-api-")
        setenv("FAKE_SEPARATOR_PRESETS", "eco", 1)
        defer { unsetenv("FAKE_SEPARATOR_PRESETS") }
        let (daemon, http) = try startTestDaemon(home: home)
        defer { daemon.shutdown() }
        let hw = try http.api("GET", "/api/hardware")
        try eq(hw["separator"]?["presets"]?.arrayValue?.map { $0.stringValue ?? "" }, ["eco"])
        try eq(hw["separator"]?["default"]?.stringValue, "eco")
        let p = try http.api("POST", "/api/profiles", body: ["name": "SEP", "active": true])
        let pid = p["id"]!.stringValue!
        // 没指定档位 → 落核报的默认档
        let n1 = try http.api("POST", "/api/profiles/\(pid)/nodes", body: ["kind": "separator"])
        try eq(n1["params"]?["sepPreset"]?.stringValue, "eco")
        // 显式指定的档位原样保存(换台机器仍按原档位跑),只在下发给核时回退
        let n2 = try http.api("POST", "/api/profiles/\(pid)/nodes", body: ["kind": "separator", "sepPreset": "balanced"])
        try eq(n2["params"]?["sepPreset"]?.stringValue, "balanced")
        let core = daemon.hardware
        try eq(core?.resolvedSepPreset("balanced"), "eco")
        try eq(core?.resolvedSepPreset("lowlat"), "eco")
        try eq(core?.resolvedSepPreset("eco"), "eco")
        try eq(core?.resolvedSepPreset(nil), "eco")
    }

    it("api: 分离器档位 — 核不上报(旧核/Windows)时不限制,默认 balanced") {
        let home = tempHome("sc-api-")
        let (daemon, http) = try startTestDaemon(home: home)
        defer { daemon.shutdown() }
        let hw = try http.api("GET", "/api/hardware")
        try ok(hw["separator"] == nil, "不上报 separator")
        let p = try http.api("POST", "/api/profiles", body: ["name": "SEP", "active": true])
        let n = try http.api("POST", "/api/profiles/\(p["id"]!.stringValue!)/nodes", body: ["kind": "separator"])
        try eq(n["params"]?["sepPreset"]?.stringValue, "balanced")
        let core = daemon.hardware
        try eq(core?.resolvedSepPreset("lowlat"), "lowlat")
        try eq(core?.resolvedSepPreset(nil), "balanced")
    }
}

var didTouchProfile = false

func readFileString(_ path: String) throws -> String {
    guard let text = readFileText(path) else {
        throw NSError(domain: "test", code: 1)
    }
    return text
}
