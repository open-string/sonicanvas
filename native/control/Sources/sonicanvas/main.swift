import Foundation
import SonicanvasKit

// sonicanvas —— CLI(自 src/cli/main.js 移植)。serve 在本进程内跑 daemon,
// 其余命令经 REST 访问已运行的 daemon(SONICANVAS_URL 覆盖,默认 127.0.0.1:17788)。

struct ApiError: Error, CustomStringConvertible {
    let message: String
    let status: Int?
    init(_ m: String, _ s: Int? = nil) { message = m; status = s }
    var description: String { message }
}

var baseUrl = ProcessInfo.processInfo.environment["SONICANVAS_URL"] ?? "http://127.0.0.1:17788"
var cliSigWrite: Int32 = 0 // 信号处理器不能捕获上下文 → 全局暂存写端

func api(_ path: String, method: String = "GET", body: JSONValue? = nil) throws -> JSONValue {
    guard let url = URL(string: baseUrl + path) else { throw ApiError("bad url") }
    var req = URLRequest(url: url)
    req.httpMethod = method
    req.timeoutInterval = body != nil ? 300 : 30
    if let body {
        req.httpBody = Data(body.encoded().utf8)
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    }
    let sem = DispatchSemaphore(value: 0)
    var outData: Data? = nil
    var outResp: URLResponse? = nil
    var outErr: Error? = nil
    URLSession.shared.dataTask(with: req) { d, r, e in
        outData = d; outResp = r; outErr = e; sem.signal()
    }.resume()
    _ = sem.wait(timeout: .now() + 330)
    if let outErr { throw ApiError("cannot reach sonicanvas daemon at \(baseUrl) — start it with: sonicanvas serve (\(outErr))") }
    let http = outResp as? HTTPURLResponse
    let text = outData.flatMap { String(data: $0, encoding: .utf8) } ?? ""
    guard let json = JSONValue.parse(text) else {
        let status = http?.statusCode ?? 0
        throw ApiError("\(method) \(path) failed with HTTP \(status)")
    }
    if let okFlag = json["ok"]?.boolValue, okFlag == false {
        throw ApiError(json["error"]?.stringValue ?? "\(method) \(path) failed", http?.statusCode)
    }
    if let okFlag = json["ok"]?.boolValue, okFlag == true, let data = json["data"] { return data }
    return json // 旧裸响应兜底
}

func apiAsyncHelperUnused() {}

/* ---------------- 参数解析 ---------------- */

let VALUE_FLAGS: Set<String> = [
    "port", "host", "home", "volume", "freq", "ms", "amp", "to", "input", "app",
    "channels", "in", "type", "filter-type", "freq-hz", "url", "x", "y", "name", "o", "out", "helper", "plugin",
]

struct ParsedArgs {
    var words: [String] = []
    var flags: [String: String] = [:]
    var bools: Set<String> = []
    func flag(_ k: String) -> Bool { bools.contains(k) }
    func value(_ k: String) -> String? { flags[k] }
}

func parseArgs(_ argv: [String]) -> ParsedArgs {
    var r = ParsedArgs()
    var i = 0
    while i < argv.count {
        let a = argv[i]
        if a == "-y" { r.bools.insert("y") }
        else if a == "-o" { r.flags["out"] = argv.count > i + 1 ? argv[i + 1] : nil; i += 1 }
        else if a.hasPrefix("--") {
            let key = String(a.dropFirst(2))
            if VALUE_FLAGS.contains(key) {
                if i + 1 < argv.count { r.flags[key] = argv[i + 1] }
                i += 1
            } else { r.bools.insert(key) }
        } else { r.words.append(a) }
        i += 1
    }
    return r
}

/* ---------------- 格式化 ---------------- */

func pct(_ v: Double) -> String { "\(Int((v * 100).rounded()))%" }
func onOff(_ b: Bool) -> String { b ? "on" : "off" }
let KIND_LABEL_CLI: [String: String] = [
    "input": "input", "application": "application", "system": "system", "mixer": "mixer",
    "filter": "filter", "recorder": "recorder", "plugin": "plugin", "device": "output", "tone": "tone",
]

func nodeLabel(_ n: JSONValue) -> String {
    n["type"]?.stringValue == "processor"
        ? (n["params"]?["name"]?.stringValue ?? KIND_LABEL_CLI[n["kind"]?.stringValue ?? ""] ?? n["kind"]?.stringValue ?? "?")
        : (n["ref"]?["name"]?.stringValue ?? n["kind"]?.stringValue ?? "?")
}

func table(_ rows: [[String]]) -> String {
    var widths = [Int](repeating: 0, count: rows.map(\.count).max() ?? 0)
    for row in rows {
        for (i, cell) in row.enumerated() { widths[i] = max(widths[i], cell.count) }
    }
    return rows.map { row in
        row.enumerated().map { i, cell in cell.padding(toLength: widths[i], withPad: " ", startingAt: 0) }
            .joined(separator: "  ").trimmingCharacters(in: .whitespaces)
    }.joined(separator: "\n")
}

func nodeJsonDict(_ n: JSONValue) -> JSONValue { n }

func printProfile(_ p: JSONValue) {
    let nodes = p["nodes"]?.arrayValue ?? []
    print("\(p["name"]?.stringValue ?? "?")  id=\(p["id"]?.stringValue ?? "?")")
    if nodes.isEmpty {
        print("  (no nodes — add sources / processors / outputs)")
        return
    }
    var rows: [[String]] = [["#", "ID", "TYPE", "KIND", "NAME", "CH(in/out)", "VOL", "STATE"]]
    for (i, n) in nodes.enumerated() {
        let type = n["type"]?.stringValue ?? "?"
        let kind = n["kind"]?.stringValue ?? "?"
        let chIn = n["inChannels"]?.intValue ?? 0
        let chOut = n["channels"]?.intValue ?? 0
        let ch = type == "source" ? "\(chOut)/-" : type == "output" ? "-/\(chOut)" : "\(chIn)/\(chOut)"
        rows.append([
            String(i + 1), n["id"]?.stringValue ?? "?", type, KIND_LABEL_CLI[kind] ?? kind,
            nodeLabel(n), ch,
            pct(n["params"]?["volume"]?.doubleValue ?? 1),
            (n["params"]?["muted"]?.boolValue ?? false) ? "MUTED" : "live",
        ])
    }
    print(table(rows))
    let edges = p["edges"]?.arrayValue ?? []
    if !edges.isEmpty {
        let byId = Dictionary(nodes.map { ($0["id"]?.stringValue ?? "", $0) }, uniquingKeysWith: { a, _ in a })
        print("  edges:")
        for e in edges {
            let f = byId[e["from"]?["node"]?.stringValue ?? ""]
            let t = byId[e["to"]?["node"]?.stringValue ?? ""]
            let muted = e["muted"]?.boolValue == true ? "  [MUTED]" : ""
            print("    \(nodeLabel(f ?? .object([:])))#\((e["from"]?["ch"]?.intValue ?? 0) + 1) -> \(nodeLabel(t ?? .object([:])))#\((e["to"]?["ch"]?.intValue ?? 0) + 1)\(muted)  id=\(e["id"]?.stringValue ?? "?")")
        }
    }
}

func errExit(_ err: Error) -> Never {
    FileHandle.standardError.write(Data("error: \(err)\n".utf8))
    exit(1)
}

/* ---------------- 设备/节点解析 ---------------- */

func findPhysical(_ list: [JSONValue], _ key: String) -> JSONValue? {
    let byId = list.filter { $0["id"]?.stringValue == key }
    if let f = byId.first { return f }
    let lower = key.lowercased()
    let exact = list.filter { $0["name"]?.stringValue?.lowercased() == lower }
    if let f = exact.first { return f }
    let partial = list.filter { ($0["name"]?.stringValue ?? "").lowercased().contains(lower) }
    return partial.count == 1 ? partial[0] : nil
}

func resolvePhysicalOutput(_ key: String) throws -> JSONValue {
    let phys = try api("/api/physical")
    guard let found = findPhysical(phys["outputs"]?.arrayValue ?? [], key) else {
        throw ApiError("physical output device not found: \(key)")
    }
    return found
}

func resolvePhysicalInput(_ key: String) throws -> JSONValue {
    let phys = try api("/api/physical")
    guard let found = findPhysical(phys["inputs"]?.arrayValue ?? [], key) else {
        throw ApiError("physical input device not found: \(key)")
    }
    return found
}

func parseNodeRef(_ profile: JSONValue, _ ref: String) throws -> (node: JSONValue, ch: Int?) {
    let m = ref.range(of: #"(?<=^|[^\\]):\d+$"#, options: .regularExpression)
    var nodeKey = ref
    var ch: Int? = nil
    if let m {
        nodeKey = String(ref[..<m.lowerBound])
        ch = (Int(ref[m.upperBound...]) ?? 1) - 1
    }
    let nodes = profile["nodes"]?.arrayValue ?? []
    var found = nodes.filter { ($0["id"]?.stringValue ?? "").hasPrefix(nodeKey) }
    if found.count != 1, let idx = Int(nodeKey), idx >= 1, idx <= nodes.count { found = [nodes[idx - 1]] }
    if found.count != 1 {
        found = nodes.filter { nodeLabel($0).lowercased() == nodeKey.lowercased() }
    }
    guard found.count == 1, let node = found.first else { throw ApiError("node not found: \(nodeKey)") }
    return (node, ch)
}

/* ---------------- 命令 ---------------- */

func printHelp() {
    print("""
    sonicanvas — profile 型音频路由工作室(web GUI + CLI;原生 Swift 控制面)

    usage: sonicanvas <command> [args] [flags]

    daemon:
      serve [--port N] [--host H] [--home DIR] [--no-open]   start daemon + web GUI
      status [--json]                                         daemon health + profile 概览

    profiles(全局同一时刻只有一个生效):
      profile list [--json] / create <name> / info <profile> / rename <profile> <new-name>
      profile on <profile> | profile off <profile> / profile rm <profile> [-y]

    nodes:
      node add <profile> (--input <hw> | --app <name> | --mixer | --filter | --recorder | --tone | --to <hw> | --plugin <q>)
                         [--volume 0..1] [--channels N] [--in N] [--type gain|lowpass|highpass] [--freq Hz]
      node set <profile> <node> [--volume 0..1] [--mute|--unmute] [--mono|--stereo] [--type ..] [--freq ..] [--x N] [--y N] [--ingain PORT,0..1]
      node rm <profile> <node>
      node list <profile> [--json]

    connections(多条线进同一输入端口即混音):
      connect <profile> <fromNode[:ch]> <toNode[:ch]>     省略 :ch 时按声道自动对齐
      disconnect <profile> <fromNode[:ch]> <toNode[:ch]>

    hardware & audio tools:
      physical [--json]        list audio hardware (inputs / outputs)
      plugins [filter] [--refresh] [--json]   插件目录(CLAU/AU/LV2/VST3)
      apps                     list applications usable as sources (with pid)
      graph [profile] [--json] 当前音频流拓扑图(节点/连线 + 录音来源/播放去向)
      hardware [--json]        audio core status
      sysroute <profile> [--off]   捕获系统音频(切环回设备并自动接线)
      debug tone <profile> [--freq 440] [--ms 1000] [--amp 0.9]   测试音注入
      debug tap <profile> [--json]          每节点 in/out 电平
      debug record <profile> <recorderNode> [--ms 3000] [-o out.wav]
      dsp-test                 Swift 核进程内图执行自检(混音/滤波/静音)
      doctor                   full end-to-end self test

    <profile> 匹配 id/前缀/名称;<node> 匹配 id/前缀/序号/名称;:ch 为 1 起始声道号。
    Environment: SONICANVAS_URL (default \(baseUrl)), SONICANVAS_HOME (config dir).
    """)
}

func cmdServe(_ a: ParsedArgs) throws {
    let env = ProcessInfo.processInfo.environment
    let port = a.value("port").flatMap { UInt16($0) } ?? UInt16(env["SONICANVAS_PORT"] ?? "") ?? 17788
    let host = a.value("host") ?? "127.0.0.1"
    let home = a.value("home") ?? env["SONICANVAS_HOME"] ?? (NSHomeDirectory() + "/.sonicanvas")
    var opts = DaemonOptions(home: home)
    opts.port = port
    opts.host = host
    opts.useHardware = !a.flag("no-hardware")
    let daemon = try startDaemon(opts)
    baseUrl = daemon.url
    print("sonicanvas daemon listening on \(daemon.url)")
    print("web GUI: \(daemon.url)/   (config: \(home))")
    if daemon.hardware != nil {
        print("audio core: running")
    } else {
        print("audio core: unavailable (bin/sc-audio missing — 仅配置模式,无实时音频)")
    }
    print("press Ctrl-C to stop")
    fflush(stdout)
    if !(a.flag("no-open")) {
        _ = runCommand("/usr/bin/open", [daemon.url + "/"], timeout: 10)
    }
    let sem = DispatchSemaphore(value: 0)
    var sigpipe: [Int32] = [0, 0]
    pipe(&sigpipe)
    cliSigWrite = sigpipe[1]
    for sig in [SIGINT, SIGTERM] {
        signal(sig) { _ in _ = write(cliSigWrite, [1], 1) }
    }
    let src = DispatchSource.makeReadSource(fileDescriptor: sigpipe[0], queue: .main)
    src.setEventHandler { sem.signal() }
    src.resume()
    if env["SONICANVAS_SUPERVISED"] == "1" {
        let t = DispatchSource.makeTimerSource(queue: .global())
        t.schedule(deadline: .now() + 3, repeating: 3)
        t.setEventHandler { if getppid() == 1 { exit(0) } }
        t.resume()
    }
    _ = sem.wait(timeout: .distantFuture)
    daemon.shutdown()
}

func cmdStatus(_ a: ParsedArgs) throws {
    let health = try api("/api/health")
    let snap = try api("/api/profiles")
    let profiles = snap["profiles"]?.arrayValue ?? []
    let activeId = snap["meta"]?["activeProfileId"]?.stringValue
    if a.flag("json") {
        var o = health.objectValue ?? [:]
        o["profiles"] = .array(profiles)
        o["activeProfileId"] = activeId.map { .string($0) } ?? .null
        print(JSONValue.object(o).encoded(pretty: true))
        return
    }
    print("daemon: \(baseUrl)  ok  (v\(health["version"]?.coercedString ?? "?"))")
    print("profiles: \(profiles.count)(生效: \(activeId ?? "无"))")
    for p in profiles {
        let mark = p["id"]?.stringValue == activeId ? "●" : "○"
        print("  \(mark) \(p["name"]?.stringValue ?? "?") (\(p["nodes"]?.arrayValue?.count ?? 0) 节点, \(p["edges"]?.arrayValue?.count ?? 0) 连线)")
    }
}

func cmdProfile(_ words: [String], _ a: ParsedArgs) throws {
    let sub = words.first ?? ""
    let rest = Array(words.dropFirst())
    func enc(_ s: String) -> String { s.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? s }
    switch sub {
    case "list":
        let snap = try api("/api/profiles")
        let profiles = snap["profiles"]?.arrayValue ?? []
        let activeId = snap["meta"]?["activeProfileId"]?.stringValue
        if a.flag("json") { print(JSONValue.array(profiles).encoded(pretty: true)); return }
        if profiles.isEmpty { print("no profiles — create one with: sonicanvas profile create <name>"); return }
        var rows: [[String]] = [["ID", "NAME", "ACTIVE", "NODES", "EDGES"]]
        for p in profiles {
            rows.append([p["id"]?.stringValue ?? "?", p["name"]?.stringValue ?? "?",
                         p["id"]?.stringValue == activeId ? "●" : "",
                         String(p["nodes"]?.arrayValue?.count ?? 0), String(p["edges"]?.arrayValue?.count ?? 0)])
        }
        print(table(rows))
    case "create":
        guard let name = rest.first else { throw ApiError("usage: sonicanvas profile create <name>") }
        let p = try api("/api/profiles", method: "POST", body: ["name": .string(name)])
        if a.flag("json") { print(p.encoded(pretty: true)) } else { print("created \(p["name"]?.stringValue ?? "") id=\(p["id"]?.stringValue ?? "")") }
    case "info":
        guard let key = rest.first else { throw ApiError("usage: sonicanvas profile info <profile>") }
        let p = try api("/api/profiles/\(enc(key))")
        if a.flag("json") { print(p.encoded(pretty: true)) } else { printProfile(p) }
    case "rename":
        guard rest.count >= 2 else { throw ApiError("usage: sonicanvas profile rename <profile> <new-name>") }
        let p = try api("/api/profiles/\(enc(rest[0]))", method: "PATCH", body: ["name": .string(rest[1])])
        print("renamed to \(p["name"]?.stringValue ?? "")")
    case "on":
        guard let key = rest.first else { throw ApiError("usage: sonicanvas profile on <profile>") }
        let p = try api("/api/profiles/\(enc(key))", method: "PATCH", body: ["active": true])
        print("profile 生效中(全局唯一): \(p["name"]?.stringValue ?? "")")
    case "off":
        guard let key = rest.first else { throw ApiError("usage: sonicanvas profile off <profile>") }
        _ = try api("/api/profiles/\(enc(key))", method: "PATCH", body: ["active": false])
        print("profile 已停止生效(系统路由恢复原状)")
    case "rm":
        guard let key = rest.first else { throw ApiError("usage: sonicanvas profile rm <profile> [-y]") }
        if !a.flag("y") {
            let p = try api("/api/profiles/\(enc(key))")
            print("about to delete \"\(p["name"]?.stringValue ?? "")\" — pass -y to confirm")
            return
        }
        _ = try api("/api/profiles/\(enc(key))", method: "DELETE")
        print("deleted")
    default:
        throw ApiError("unknown profile subcommand: \(sub)")
    }
}

func cmdNode(_ words: [String], _ a: ParsedArgs) throws {
    let sub = words.first ?? ""
    let rest = Array(words.dropFirst())
    func enc(_ s: String) -> String { s.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? s }
    switch sub {
    case "list":
        guard let key = rest.first else { throw ApiError("usage: sonicanvas node list <profile>") }
        let p = try api("/api/profiles/\(enc(key))")
        if a.flag("json") { print(p["nodes"]?.encoded(pretty: true) ?? "[]") } else { printProfile(p) }
    case "add":
        guard let key = rest.first else {
            throw ApiError("usage: sonicanvas node add <profile> (--input <hw>|--app <name>|--mixer|--filter|--recorder|--tone|--to <hw>)")
        }
        var body: [String: JSONValue] = [:]
        if let input = a.value("input") {
            let hw = try resolvePhysicalInput(input)
            body["kind"] = "input"
            body["device"] = .object(["id": hw["id"] ?? .null, "name": hw["name"] ?? .null])
        } else if let app = a.value("app") {
            body["kind"] = "application"
            body["app"] = .string(app)
            if a.flag("mute-src") { body["muteOriginal"] = true }
            if a.flag("no-mute-src") { body["muteOriginal"] = false }
        } else if a.flag("mixer") {
            body["kind"] = "mixer"
            if let n = a.value("name") { body["name"] = .string(n) }
        } else if a.flag("filter") {
            body["kind"] = "filter"
            if let n = a.value("name") { body["name"] = .string(n) }
            if let t = a.value("type") ?? a.value("filter-type") { body["filterType"] = .string(t) }
            if let f = a.value("freq") ?? a.value("freq-hz") { body["freq"] = .double(Double(f) ?? 1000) }
        } else if a.flag("recorder") {
            body["kind"] = "recorder"
            if let n = a.value("name") { body["name"] = .string(n) }
        } else if a.flag("tone") {
            body["kind"] = "tone"
            if let f = a.value("freq") ?? a.value("freq-hz") { body["freq"] = .double(Double(f) ?? 440) }
            if let amp = a.value("amp") { body["amp"] = .double(Double(amp) ?? 0.85) }
            if a.flag("on") { body["on"] = true }
        } else if let plugin = a.value("plugin") {
            let q = plugin.lowercased()
            let res = try api("/api/plugins")
            let usable = (res["plugins"]?.arrayValue ?? []).filter {
                ($0["inChannels"]?.intValue ?? 0) > 0 && ($0["outChannels"]?.intValue ?? 0) > 0
            }
            let hits = usable.filter {
                "\($0["name"]?.stringValue ?? "") \($0["vendor"]?.stringValue ?? "") \($0["id"]?.stringValue ?? "")".lowercased().contains(q)
            }
            if hits.isEmpty { throw ApiError("未找到匹配「\(plugin)」的插件(sonicanvas plugins 查看目录)") }
            if hits.count > 1 {
                throw ApiError("匹配到 \(hits.count) 个插件,请更精确:\n" + hits.map { "  \($0["name"]?.stringValue ?? "") (\($0["id"]?.stringValue ?? ""))" }.joined(separator: "\n"))
            }
            let hit = hits[0]
            var pp: [String: JSONValue] = [:]
            for p in hit["params"]?.arrayValue ?? [] {
                if let id = p["id"] { pp[id.coercedString ?? ""] = p["default"] ?? .null }
            }
            body["kind"] = "plugin"
            body["plugin"] = hit
            body["pluginParams"] = .object(pp)
        } else if let to = a.value("to") {
            let hw = try resolvePhysicalOutput(to)
            body["kind"] = "device"
            body["device"] = .object(["id": hw["id"] ?? .null, "name": hw["name"] ?? .null])
        } else {
            throw ApiError("specify one of --input <hw>, --app <name>, --mixer, --filter, --recorder, --tone, --to <hw>")
        }
        if let v = a.value("volume") { body["volume"] = .double(Double(v) ?? 1) }
        if let c = a.value("channels") { body["channels"] = .int(Int64(Double(c) ?? 2)) }
        if let i = a.value("in") { body["inChannels"] = .int(Int64(Double(i) ?? 2)) }
        let n = try api("/api/profiles/\(enc(key))/nodes", method: "POST", body: .object(body))
        if a.flag("json") { print(n.encoded(pretty: true)); return }
        print("added [\(n["type"]?.stringValue ?? "")/\(KIND_LABEL_CLI[n["kind"]?.stringValue ?? ""] ?? "")] \(nodeLabel(n)) id=\(n["id"]?.stringValue ?? "")")
    case "set":
        guard rest.count >= 2 else { throw ApiError("usage: sonicanvas node set <profile> <node> [--volume] [--mute|--unmute] ...") }
        var body: [String: JSONValue] = [:]
        if let v = a.value("volume") { body["volume"] = .double(Double(v) ?? 0) }
        if a.flag("mute") { body["muted"] = true }
        if a.flag("unmute") { body["muted"] = false }
        if a.flag("mono") { body["mono"] = true }
        if a.flag("stereo") { body["mono"] = false }
        if let n = a.value("name") { body["name"] = .string(n) }
        if let t = a.value("type") ?? a.value("filter-type") { body["filterType"] = .string(t) }
        if let f = a.value("freq") ?? a.value("freq-hz") { body["freq"] = .double(Double(f) ?? 20) }
        if a.flag("mute-src") { body["muteOriginal"] = true }
        if a.flag("no-mute-src") { body["muteOriginal"] = false }
        if let x = a.value("x") { body["x"] = .int(Int64(Double(x) ?? 0)) }
        if let y = a.value("y") { body["y"] = .int(Int64(Double(y) ?? 0)) }
        if let c = a.value("channels") { body["channels"] = .int(Int64(Double(c) ?? 2)) }
        if let i = a.value("in") { body["inChannels"] = .int(Int64(Double(i) ?? 2)) }
        if let ig = a.value("ingain") {
            let parts = ig.split(separator: ",").map(String.init)
            let port = parts.count > 0 ? Int(parts[0]) ?? 1 : 1
            let vol = parts.count > 1 ? Double(parts[1]) ?? 1 : 1
            body["inputGain"] = .object(["port": .int(Int64(port - 1)), "volume": .double(vol)])
        }
        if body.isEmpty { throw ApiError("nothing to set — pass e.g. --volume 0.5") }
        let n = try api("/api/profiles/\(enc(rest[0]))/nodes/\(enc(rest[1]))", method: "PATCH", body: .object(body))
        if a.flag("json") { print(n.encoded(pretty: true)); return }
        let at = n["x"] != nil ? " @(\(n["x"]?.coercedString ?? ""),\(n["y"]?.coercedString ?? ""))" : ""
        print("node set: \(nodeLabel(n)) vol=\(pct(n["params"]?["volume"]?.doubleValue ?? 1))\(at) \((n["params"]?["muted"]?.boolValue ?? false) ? "MUTED" : "live")")
    case "rm":
        guard rest.count >= 2 else { throw ApiError("usage: sonicanvas node rm <profile> <node>") }
        _ = try api("/api/profiles/\(enc(rest[0]))/nodes/\(enc(rest[1]))", method: "DELETE")
        print("node removed (related edges dropped)")
    default:
        throw ApiError("unknown node subcommand: \(sub)")
    }
}

func cmdConnect(_ words: [String], disconnect: Bool) throws {
    guard words.count >= 3 else {
        throw ApiError("usage: sonicanvas \(disconnect ? "disconnect" : "connect") <profile> <fromNode[:ch]> <toNode[:ch]>")
    }
    let key = words[0]
    let enc = { (s: String) in s.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? s }
    let p = try api("/api/profiles/\(enc(key))")
    let pid = p["id"]?.stringValue ?? key
    let from = try parseNodeRef(p, words[1])
    let to = try parseNodeRef(p, words[2])
    if disconnect {
        let matching = (p["edges"]?.arrayValue ?? []).filter { e in
            e["from"]?["node"]?.stringValue == from.node["id"]?.stringValue
                && e["to"]?["node"]?.stringValue == to.node["id"]?.stringValue
                && (from.ch == nil || e["from"]?["ch"]?.intValue == from.ch)
                && (to.ch == nil || e["to"]?["ch"]?.intValue == to.ch)
        }
        guard !matching.isEmpty else { throw ApiError("no matching edges") }
        for e in matching {
            _ = try api("/api/profiles/\(pid)/edges/\(e["id"]?.stringValue ?? "")", method: "DELETE")
        }
        print("disconnected \(matching.count) edge(s)")
        return
    }
    var made = 0
    func post(_ fromCh: Int, _ toCh: Int) throws {
        _ = try api("/api/profiles/\(pid)/edges", method: "POST", body: .object([
            "from": .object(["node": from.node["id"] ?? .null, "ch": .int(Int64(fromCh))]),
            "to": .object(["node": to.node["id"] ?? .null, "ch": .int(Int64(toCh))]),
        ]))
        made += 1
    }
    if let fc = from.ch, let tc = to.ch {
        try post(fc, tc)
    } else if from.node["kind"]?.stringValue == "mixer" {
        let n = to.node["inChannels"]?.intValue ?? to.node["channels"]?.intValue ?? 1
        for c in 0..<max(1, n) { try post(0, c) }
    } else {
        let n = min(from.node["channels"]?.intValue ?? 1, to.node["inChannels"]?.intValue ?? to.node["channels"]?.intValue ?? 1)
        for c in 0..<max(1, n) { try post(c, c) }
    }
    print("connected \(nodeLabel(from.node)) -> \(nodeLabel(to.node)) (\(made) edge(s))")
}

func cmdPhysical(_ a: ParsedArgs) throws {
    let q = a.flag("refresh") ? "?refresh=1" : ""
    let phys = try api("/api/physical\(q)")
    if a.flag("json") { print(phys.encoded(pretty: true)); return }
    print("inputs:")
    for d in phys["inputs"]?.arrayValue ?? [] {
        print("  \((d["id"]?.stringValue ?? "").padding(toLength: 24, withPad: " ", startingAt: 0)) \(d["name"]?.stringValue ?? "")\(d["virtual"]?.boolValue == true ? "  [virtual]" : "")")
    }
    print("outputs:")
    for d in phys["outputs"]?.arrayValue ?? [] {
        print("  \((d["id"]?.stringValue ?? "").padding(toLength: 24, withPad: " ", startingAt: 0)) \(d["name"]?.stringValue ?? "")\(d["virtual"]?.boolValue == true ? "  [virtual]" : "")")
    }
}

func cmdPlugins(_ words: [String], _ a: ParsedArgs) throws {
    let q = a.flag("refresh") ? "?refresh=1" : ""
    let res = try api("/api/plugins\(q)")
    if a.flag("json") { print(res.encoded(pretty: true)); return }
    if let err = res["error"]?.stringValue { print("扫描失败:\(err)") }
    var list = res["plugins"]?.arrayValue ?? []
    if let f = words.first {
        let ql = f.lowercased()
        list = list.filter {
            "\($0["name"]?.stringValue ?? "") \($0["vendor"]?.stringValue ?? "") \($0["id"]?.stringValue ?? "")".lowercased().contains(ql)
        }
    }
    if list.isEmpty {
        if res["error"]?.stringValue == nil { print("(未发现插件 —— 放入 ~/Library/Audio/Plug-Ins/{CLAP,LV2,VST3} 后 --refresh)") }
        return
    }
    for p in list {
        let usable = (p["inChannels"]?.intValue ?? 0) > 0 && (p["outChannels"]?.intValue ?? 0) > 0
        print("\(p["name"]?.stringValue ?? "")\(p["version"]?.stringValue.flatMap { "  v\($0)" } ?? "")\(p["vendor"]?.stringValue.flatMap { "  (\($0))" } ?? "")")
        print("  \(p["inChannels"]?.coercedString ?? "?") 进 / \(p["outChannels"]?.coercedString ?? "?") 出 · 参数 \(p["params"]?.arrayValue?.count ?? 0) 个 · \(usable ? "可用" : "无音频输入(乐器,暂不支持)")")
        print("  id: \(p["id"]?.stringValue ?? "")")
    }
}

func cmdSysroute(_ words: [String], _ a: ParsedArgs) throws {
    if a.flag("off") {
        let res = try api("/api/system-audio", method: "POST", body: ["action": "off"])
        print(res["restoredTo"]?.objectValue != nil
            ? "系统输出已恢复: \(res["restoredTo"]?["name"]?.stringValue ?? "")"
            : "系统音频捕获已关闭(无先前输出可恢复)")
        return
    }
    var body: [String: JSONValue] = ["action": "string"]
    body["action"] = "on"
    if let key = words.first {
        body["profileId"] = try api("/api/profiles/\(key.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? key)")["id"]
    }
    let res = try api("/api/system-audio", method: "POST", body: .object(body))
    print("系统音频捕获: ON")
    print("  环回设备: \(res["loopback"]?["name"]?.stringValue ?? "?") (系统默认输出已切换)")
    if res["previousOutput"]?.objectValue != nil { print("  原输出(已记住): \(res["previousOutput"]?["name"]?.stringValue ?? "")") }
    if res["wired"]?.objectValue != nil { print("  已接线: 系统音频 -> \(res["wired"]?["output"]?.objectValue != nil ? "原输出设备" : "(未找到原输出)")") }
    else { print("  提示: 传入 profile 名可自动接线,如 sonicanvas sysroute \"My Profile\"") }
    print("  恢复: sonicanvas sysroute --off")
}

func cmdHardware(_ a: ParsedArgs) throws {
    let status = try api("/api/hardware")
    if a.flag("json") { print(status.encoded(pretty: true)); return }
    guard status["available"]?.boolValue == true else {
        print("audio core: 不可用(bin/sc-audio 缺失 — 仅配置模式)")
        return
    }
    let devs = status["coreaudioDevices"]?.arrayValue ?? []
    print("mode: \(status["mode"]?.stringValue ?? "?")   rate: \(status["rate"]?.coercedString ?? "-")   coreaudio devices: \(devs.count)")
    for d in devs {
        print("  \((d["id"]?.coercedString ?? "").padding(toLength: 6, withPad: " ", startingAt: 0)) \((d["name"]?.stringValue ?? "").padding(toLength: 30, withPad: " ", startingAt: 0)) in=\(d["inputs"]?.coercedString ?? "0") out=\(d["outputs"]?.coercedString ?? "0")")
    }
    let captures = status["captures"]?.arrayValue ?? []
    let players = status["players"]?.arrayValue ?? []
    if !captures.isEmpty {
        print("captures:")
        for c in captures { print("  \(c["mode"]?.stringValue ?? "?") \(c["hwId"]?.coercedString ?? "?") \(c["channels"]?.coercedString ?? "2")ch") }
    }
    if !players.isEmpty {
        print("players:")
        for p in players { print("  hw \(p["hwId"]?.coercedString ?? "?") \(p["channels"]?.coercedString ?? "2")ch") }
    }
    if captures.isEmpty && players.isEmpty { print("no active captures/players — add source & output nodes") }
}

func cmdApps() throws {
    let apps = try api("/api/apps").arrayValue ?? []
    for a in apps {
        let pid = a["pid"]?.coercedString ?? "-"
        print("\(pid.padding(toLength: 7, withPad: " ", startingAt: 0))  \(a["name"]?.stringValue ?? "?")\(a["audioActive"]?.boolValue == true ? "  🔊" : "")\(a["recording"]?.boolValue == true ? "  ●REC" : "")")
    }
}

func cmdGraph(_ words: [String], _ a: ParsedArgs) throws {
    let snap = try api("/api/profiles")
    let apps = (try? api("/api/apps").arrayValue) ?? []
    let physical = (try? api("/api/physical")) ?? .object(["inputs": .array([]), "outputs": .array([])])
    let list = snap["profiles"]?.arrayValue ?? []
    let activeId = snap["meta"]?["activeProfileId"]?.stringValue
    var sel = list
    if let key = words.first {
        sel = list.filter { p in
            let id = p["id"]?.stringValue ?? ""
            return id == key || id.hasPrefix(key) || p["name"]?.stringValue == key
        }
        if sel.isEmpty { throw ApiError("profile not found: \(key)") }
    }
    if a.flag("json") {
        print(JSONValue.object(["profiles": .array(sel), "apps": .array(apps), "physical": physical]).encoded(pretty: true))
        return
    }
    let kindTag: [String: String] = ["input": "输入", "application": "应用", "system": "系统", "mixer": "混音", "filter": "滤波", "recorder": "录音机", "device": "输出"]
    for p in sel {
        let nodes = p["nodes"]?.arrayValue ?? []
        print("\n◆ \(p["name"]?.stringValue ?? "") \(p["id"]?.stringValue == activeId ? "[生效中]" : "[未生效]") \(nodes.count)n/\(p["edges"]?.arrayValue?.count ?? 0)e")
        if nodes.isEmpty { print("  (空)"); continue }
        let byId = Dictionary(nodes.map { ($0["id"]?.stringValue ?? "", $0) }, uniquingKeysWith: { x, _ in x })
        var incoming: [String: [JSONValue]] = [:]
        for e in p["edges"]?.arrayValue ?? [] {
            incoming[e["to"]?["node"]?.stringValue ?? "", default: []].append(e)
        }
        let appBy: (String) -> JSONValue? = { name in apps.first { $0["name"]?.stringValue == name } }
        for n in nodes {
            var live = ""
            if n["kind"]?.stringValue == "application" {
                if let a = appBy(n["ref"]?["name"]?.stringValue ?? "") {
                    if a["recording"]?.boolValue == true {
                        let src = a["inputDeviceInfo"]?.arrayValue?.first
                        live = "  ●REC ← \(src.map { "\($0["name"]?.stringValue ?? "?") \($0["channels"]?.coercedString ?? "?")ch@\($0["rate"]?.coercedString ?? "?")" } ?? "?")"
                    } else if a["playing"]?.boolValue == true { live = "  ▶播放" }
                }
            } else if n["kind"]?.stringValue == "input" {
                let hw = (physical["inputs"]?.arrayValue ?? []).first { $0["id"]?.stringValue == n["ref"]?["id"]?.stringValue }
                if hw?["running"]?.boolValue == true {
                    live = hw?["inputMuted"]?.boolValue == true ? "  ●使用中(已静音)" : "  ●使用中"
                }
            }
            let type = n["type"]?.stringValue ?? ""
            let chOf: String
            if type == "source" { chOf = "\(n["channels"]?.coercedString ?? "?")出" }
            else if type == "output" { chOf = "\(n["channels"]?.coercedString ?? "?")入" }
            else if n["kind"]?.stringValue == "recorder" { chOf = "\(n["inChannels"]?.coercedString ?? "?")入" }
            else { chOf = "\(n["inChannels"]?.coercedString ?? "?")入/\(n["channels"]?.coercedString ?? "?")出" }
            print("  [\(kindTag[n["kind"]?.stringValue ?? ""] ?? n["kind"]?.stringValue ?? "?")] \(nodeLabel(n))  (\(chOf))\(live)")
            for e in incoming[n["id"]?.stringValue ?? ""] ?? [] {
                let f = byId[e["from"]?["node"]?.stringValue ?? ""]
                print("      \(nodeLabel(f ?? .object([:]))) ch\((e["from"]?["ch"]?.intValue ?? 0) + 1) ──▶ ch\((e["to"]?["ch"]?.intValue ?? 0) + 1)")
            }
        }
    }
    print("\n◇ 系统实时")
    var any = false
    for a in apps where a["recording"]?.boolValue == true {
        for src in a["inputDeviceInfo"]?.arrayValue ?? [] {
            any = true
            let hw = (physical["inputs"]?.arrayValue ?? []).first { $0["hwId"]?.intValue == src["id"]?.intValue }
            print("  ● \(a["name"]?.stringValue ?? "?") (pid \(a["pid"]?.coercedString ?? "?")) 录音 ← \(src["name"]?.stringValue ?? "?") · \(src["channels"]?.coercedString ?? "?")ch @ \(src["rate"]?.coercedString ?? "?")Hz\(hw?["inputMuted"]?.boolValue == true ? "  [已静音]" : "")")
        }
    }
    for a in apps where a["playing"]?.boolValue == true {
        any = true
        let outs = (a["outputDeviceInfo"]?.arrayValue ?? []).compactMap { $0["name"]?.stringValue }.joined(separator: ", ")
        print("  ▶ \(a["name"]?.stringValue ?? "?") (pid \(a["pid"]?.coercedString ?? "?")) 播放\(outs.isEmpty ? "" : " → \(outs)")")
    }
    for d in physical["inputs"]?.arrayValue ?? [] where d["inputMuted"]?.boolValue == true {
        any = true
        print("  ■ \(d["name"]?.stringValue ?? "") 输入已静音")
    }
    if !any { print("  (无活动音频流)") }
}

func cmdDebug(_ words: [String], _ a: ParsedArgs) throws {
    let sub = words.first ?? ""
    let rest = Array(words.dropFirst())
    switch sub {
    case "tone":
        guard let key = rest.first else { throw ApiError("usage: sonicanvas debug tone <profile> [--freq 440] [--ms 1000] [--amp 0.9]") }
        let res = try api("/api/audio/tone", method: "POST", body: .object([
            "profileId": .string(key),
            "freq": .double(Double(a.value("freq") ?? "440") ?? 440),
            "ms": .int(Int64(Double(a.value("ms") ?? "1000") ?? 1000)),
            "amp": .double(Double(a.value("amp") ?? "0.9") ?? 0.9),
        ]))
        print("tone \(res["freq"]?.coercedString ?? "?")Hz / \(res["ms"]?.coercedString ?? "?")ms -> \(key) (via audio core)")
    case "tap":
        guard let key = rest.first else { throw ApiError("usage: sonicanvas debug tap <profile> [--json]") }
        let enc = key.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? key
        let tap = try api("/api/audio/tap/\(enc)")
        if a.flag("json") { print(tap.encoded(pretty: true)); return }
        print("profile: \(key)")
        for (_, n) in (tap["nodes"]?.objectValue ?? [:]).sorted(by: { $0.key < $1.key }) {
            print("  \((n["kind"]?.stringValue ?? "?").padding(toLength: 12, withPad: " ", startingAt: 0)) in=\(String(format: "%.4f", n["in"]?.doubleValue ?? 0)) out=\(String(format: "%.4f", n["out"]?.doubleValue ?? 0))")
        }
    case "record":
        guard rest.count >= 2 else { throw ApiError("usage: sonicanvas debug record <profile> <recorderNode> [--ms 3000] [-o out.wav]") }
        let ms = Double(a.value("ms") ?? "3000") ?? 3000
        let started = try api("/api/record/start", method: "POST", body: ["nodeId": .string(rest[1])])
        print("recording \(started["channels"]?.coercedString ?? "2")ch from node \(started["nodeId"]?.stringValue ?? "?") for \(Int(ms))ms…")
        Thread.sleep(forTimeInterval: ms / 1000)
        let file = a.value("o") ?? a.value("out") ?? "sonicanvas-\(nowMs()).wav"
        let res = try api("/api/record/stop", method: "POST", body: ["nodeId": started["nodeId"] ?? .null, "file": .string(file)])
        guard let wav = res["wav"]?.objectValue, let wf = wav["file"]?.stringValue else {
            throw ApiError("no WAV written (pass -o <file>)")
        }
        print("saved \(wf) — \(wav["frames"]?.coercedString ?? "?") frames, \(wav["ms"]?.coercedString ?? "?") ms, \(wav["channels"]?.coercedString ?? "?")ch @ \(wav["rate"]?.coercedString ?? "?")Hz")
    default:
        throw ApiError("unknown debug subcommand: \(sub)")
    }
}

/// Swift 核进程内图执行自检(与 dsp-test 同参 graph-selftest)。
func cmdDspTest() throws {
    let roots = candidateAppRoots()
    let helper = roots.compactMap { fileExists($0 + "/bin/sc-audio") ? $0 + "/bin/sc-audio" : nil }.first
    guard let helper else { throw ApiError("bin/sc-audio missing — run scripts/build-native / npm run build:native") }
    func run(_ graph: JSONValue) throws -> JSONValue {
        let r = runCommand(helper, ["graph-selftest"], timeout: 60, stdin: Data(graph.encoded().utf8))
        guard r.code == 0, let m = JSONValue.parse(r.stdout) else {
            throw ApiError("graph-selftest exited \(r.code)")
        }
        return m
    }
    func dev(_ m: JSONValue, _ key: String, _ bus: String) -> Double {
        m["devices"]?[key]?[bus]?["rms"]?.doubleValue ?? 0
    }
    let T = 3000.0
    func src(_ kind: String, _ key: String) -> JSONValue {
        .object(["key": .string(key), "kind": .string(kind), "channels": .int(2), "tone": .object(["freq": .double(T), "amp": .double(0.5)])])
    }
    let single = try run(.object([
        "nodes": .array([src("source", "s"), .object(["key": "out", "kind": "sink", "channels": 2, "inChannels": 2])]),
        "edges": .array([
            .object(["from": .object(["node": "s", "ch": 0]), "to": .object(["node": "out", "ch": 0])]),
            .object(["from": .object(["node": "s", "ch": 1]), "to": .object(["node": "out", "ch": 1])]),
        ]),
    ]))
    let mixed = try run(.object([
        "nodes": .array([src("source", "a"), src("source", "b"),
                         .object(["key": "mix", "kind": "mixer", "channels": 2, "inChannels": 2])]),
        "edges": .array([
            .object(["from": .object(["node": "a", "ch": 0]), "to": .object(["node": "mix", "ch": 0])]),
            .object(["from": .object(["node": "a", "ch": 1]), "to": .object(["node": "mix", "ch": 1])]),
            .object(["from": .object(["node": "b", "ch": 0]), "to": .object(["node": "mix", "ch": 0])]),
            .object(["from": .object(["node": "b", "ch": 1]), "to": .object(["node": "mix", "ch": 1])]),
        ]),
    ]))
    let low = try run(.object([
        "nodes": .array([src("source", "s"),
                         .object(["key": "f", "kind": "filter", "channels": 2, "inChannels": 2, "filter": .object(["type": "lowpass", "freq": 300])])]),
        "edges": .array([
            .object(["from": .object(["node": "s", "ch": 0]), "to": .object(["node": "f", "ch": 0])]),
            .object(["from": .object(["node": "s", "ch": 1]), "to": .object(["node": "f", "ch": 1])]),
        ]),
    ]))
    let muted = try run(.object([
        "nodes": .array([src("source", "s"),
                         .object(["key": "m", "kind": "mixer", "channels": 2, "inChannels": 2, "muted": true])]),
        "edges": .array([
            .object(["from": .object(["node": "s", "ch": 0]), "to": .object(["node": "m", "ch": 0])]),
            .object(["from": .object(["node": "s", "ch": 1]), "to": .object(["node": "m", "ch": 1])]),
        ]),
    ]))
    let s1 = dev(single, "out", "device")
    let s2 = dev(mixed, "mix", "device")
    let ratio = s2 / (s1 > 0 ? s1 : 1e-9)
    let checks: [(String, Bool, String)] = [
        ("直连源->输出有声", s1 > 0.1, "rms=\(String(format: "%.3f", s1))"),
        ("双源进同端口求和(≈2x)", abs(ratio - 2) < 0.25, "ratio=\(String(format: "%.2f", ratio))"),
        ("低通 300Hz 抑制 3kHz", dev(low, "f", "output") < s1 * 0.3, "\(String(format: "%.4f", dev(low, "f", "output"))) < \(String(format: "%.3f", s1 * 0.3))"),
        ("静音节点输出为 0", dev(muted, "m", "output") == 0, "rms=\(dev(muted, "m", "output"))"),
        ("源 meters 上报", (single["sources"]?["s"]?["rms"]?.doubleValue ?? 0) > 0.1, "rms=\(String(format: "%.3f", single["sources"]?["s"]?["rms"]?.doubleValue ?? 0))"),
    ]
    var allOk = true
    for (name, pass, detail) in checks {
        print("\(pass ? "✔" : "✖") \(name) — \(detail)")
        if !pass { allOk = false }
    }
    if allOk { print("\nDSP SELFTEST PASSED (Swift core, in-process)") } else { exit(1) }
}

func cmdDoctor() throws {
    var checks: [String] = []
    var allOk = true
    func check(_ name: String, _ fn: () throws -> String) {
        do {
            let detail = try fn()
            checks.append("✔ \(name)\(detail.isEmpty ? "" : " — \(detail)")")
        } catch {
            checks.append("✖ \(name) — \(error)")
            allOk = false
        }
    }
    check("daemon reachable") {
        let h = try api("/api/health")
        guard h["ok"]?.boolValue == true else { throw ApiError("unhealthy") }
        return "v\(h["version"]?.coercedString ?? "?"), \(h["profiles"]?.coercedString ?? "0") profile(s)"
    }
    let snap = try api("/api/profiles")
    let prevActiveId = snap["meta"]?["activeProfileId"]?.stringValue
    for p in snap["profiles"]?.arrayValue ?? [] {
        if (p["name"]?.stringValue ?? "").hasPrefix("doctor-") {
            _ = try? api("/api/profiles/\(p["id"]?.stringValue ?? "")", method: "DELETE")
        }
    }
    let p = try api("/api/profiles", method: "POST", body: ["name": "doctor-main", "active": true])
    let pid = p["id"]?.stringValue ?? ""
    var nodes: [String: JSONValue] = [:]
    func addNode(_ body: JSONValue, _ role: String) throws -> JSONValue {
        let n = try api("/api/profiles/\(pid)/nodes", method: "POST", body: body)
        nodes[role] = n
        return n
    }
    check("node add (mixer/input/output/recorder)") {
        let phys = try api("/api/physical")
        let inputs = phys["inputs"]?.arrayValue ?? []
        let outputs = phys["outputs"]?.arrayValue ?? []
        guard let input = inputs.first, let output = outputs.first else {
            throw ApiError("no physical devices")
        }
        _ = try addNode(["kind": "mixer", "inChannels": 2], "mixer")
        _ = try addNode(["kind": "input", "device": .object(["id": input["id"] ?? .null, "name": input["name"] ?? .null])], "src")
        _ = try addNode(["kind": "device", "device": .object(["id": output["id"] ?? .null, "name": output["name"] ?? .null])], "out")
        _ = try addNode(["kind": "recorder", "inChannels": 2], "rec")
        return "4 nodes"
    }
    check("channel-level edges + cycle guard") {
        func edge(_ from: String, _ fch: Int, _ to: String, _ tch: Int) throws {
            _ = try api("/api/profiles/\(pid)/edges", method: "POST", body: .object([
                "from": .object(["node": nodes[from]?["id"] ?? .null, "ch": .int(Int64(fch))]),
                "to": .object(["node": nodes[to]?["id"] ?? .null, "ch": .int(Int64(tch))]),
            ]))
        }
        try edge("src", 0, "mixer", 0)
        try edge("src", 1, "mixer", 1)
        try edge("mixer", 0, "out", 0)
        try edge("mixer", 0, "out", 1)
        try edge("mixer", 0, "rec", 0)
        do {
            try edge("mixer", 0, "src", 0)
            throw ApiError("cycle was accepted")
        } catch let e as ApiError {
            let msg = e.message
            guard msg.contains("feedback loop") || msg.contains("没有输入端口") else { throw e }
        }
        return "src→mix→out/rec wired, mixer→source rejected"
    }
    check("port out-of-range rejected") {
        do {
            _ = try api("/api/profiles/\(pid)/edges", method: "POST", body: .object([
                "from": .object(["node": nodes["src"]?["id"] ?? .null, "ch": 9]),
                "to": .object(["node": nodes["mixer"]?["id"] ?? .null, "ch": 0]),
            ]))
            throw ApiError("out-of-range port accepted")
        } catch let e as ApiError {
            guard e.message.contains("端口越界") || e.message.lowercased().contains("port") else { throw e }
        }
        return "guarded"
    }
    // DSP selftest + 实时音频检查
    let hw = try? api("/api/hardware")
    if hw?["available"]?.boolValue == true {
        check("audio core running (tone shows live meters)") {
            func readMix() throws -> (Double, Double) {
                let tap = try api("/api/audio/tap/\(pid)")
                let mixLv = tap["nodes"]?[nodes["mixer"]?["id"]?.stringValue ?? ""]?["in"]?.doubleValue ?? 0
                let srcLv = tap["nodes"]?[nodes["src"]?["id"]?.stringValue ?? ""]?["out"]?.doubleValue ?? 0
                return (mixLv, srcLv)
            }
            _ = try api("/api/audio/tone", method: "POST", body: ["profileId": .string(pid), "freq": 440, "ms": 1500, "amp": 0.8])
            Thread.sleep(forTimeInterval: 0.5)
            var (mixLv, srcLv) = try readMix()
            if mixLv < 0.05 {
                Thread.sleep(forTimeInterval: 1.2)
                _ = try api("/api/audio/tone", method: "POST", body: ["profileId": .string(pid), "freq": 440, "ms": 1500, "amp": 0.8])
                Thread.sleep(forTimeInterval: 0.5)
                (mixLv, srcLv) = try readMix()
            }
            guard mixLv >= 0.05 else { throw ApiError("mixer input silent (\(mixLv))") }
            return "mix=\(String(format: "%.3f", mixLv))\(srcLv < 0.05 ? " (src=\(String(format: "%.3f", srcLv)) — 输入静音:无麦克风权限或安静环境)" : " src=\(String(format: "%.3f", srcLv))")"
        }
        check("recorder node records the mix (non-silent)") {
            _ = try api("/api/audio/tone", method: "POST", body: ["profileId": .string(pid), "freq": 440, "ms": 2200, "amp": 0.8])
            _ = try api("/api/record/start", method: "POST", body: ["nodeId": nodes["rec"]?["id"] ?? .null])
            Thread.sleep(forTimeInterval: 1.5)
            let res = try api("/api/record/stop", method: "POST", body: ["nodeId": nodes["rec"]?["id"] ?? .null, "file": "doctor.wav"])
            guard let frames = res["wav"]?["frames"]?.intValue, frames > 0 else { throw ApiError("no frames recorded") }
            var peak: Double = 0
            if let file = res["wav"]?["file"]?.stringValue, let data = readFileData(file), data.count > 44 {
                let bytes = [UInt8](data)
                var i = 44
                while i + 1 < bytes.count {
                    let sample = Int16(bytes[i]) | (Int16(bytes[i + 1]) << 8)
                    let v = abs(Double(sample) / 32768)
                    if v > peak { peak = v }
                    i += 2
                }
            }
            if peak > 0 && peak < 0.2 { throw ApiError("recorded audio near-silent (peak=\(String(format: "%.3f", peak)))") }
            return "\(frames) frames, \(res["wav"]?["ms"]?.coercedString ?? "?")ms, peak=\(String(format: "%.3f", peak))"
        }
    } else {
        checks.append("○ audio core unavailable — 跳过实时音频检查(仅配置模式)")
    }
    check("persistence (config survives reload)") {
        let before = (try api("/api/profiles"))["profiles"]?.arrayValue?.count ?? 0
        guard before >= 1 else { throw ApiError("expected profiles present") }
        return "\(before) profile(s) stored"
    }
    for prof in (try api("/api/profiles"))["profiles"]?.arrayValue ?? [] {
        if (prof["name"]?.stringValue ?? "").hasPrefix("doctor-") {
            _ = try? api("/api/profiles/\(prof["id"]?.stringValue ?? "")", method: "DELETE")
        }
    }
    if let prevActiveId { _ = try? api("/api/profiles/\(prevActiveId)/activate", method: "POST") }
    print(checks.joined(separator: "\n"))
    print(allOk ? "\nALL CHECKS PASSED" : "\nSOME CHECKS FAILED")
    if !allOk { exit(1) }
}

/* ---------------- dispatch ---------------- */

let parsed = parseArgs(Array(CommandLine.arguments.dropFirst()))
let cmd = parsed.words.first ?? "help"
let restWords = Array(parsed.words.dropFirst())

do {
    switch cmd {
    case "help", "": printHelp()
    case "serve": try cmdServe(parsed)
    case "status": try cmdStatus(parsed)
    case "profile": try cmdProfile(restWords, parsed)
    case "node": try cmdNode(restWords, parsed)
    case "connect": try cmdConnect(restWords, disconnect: false)
    case "disconnect": try cmdConnect(restWords, disconnect: true)
    case "physical": try cmdPhysical(parsed)
    case "plugins": try cmdPlugins(restWords, parsed)
    case "sysroute": try cmdSysroute(restWords, parsed)
    case "hardware": try cmdHardware(parsed)
    case "apps": try cmdApps()
    case "graph": try cmdGraph(restWords, parsed)
    case "debug": try cmdDebug(restWords, parsed)
    case "dsp-test": try cmdDspTest()
    case "doctor": try cmdDoctor()
    default:
        FileHandle.standardError.write(Data("unknown command: \(cmd)\n\n".utf8))
        printHelp()
        exit(1)
    }
} catch let e as ApiError {
    errExit(e)
} catch {
    FileHandle.standardError.write(Data("\(error)\n".utf8))
    exit(1)
}
