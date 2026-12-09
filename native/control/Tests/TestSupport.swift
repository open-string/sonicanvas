import Foundation
import SonicanvasKit

// 自研轻量断言运行器(CLT 无 XCTest/Swift Testing)。

var allTests: [(String, () throws -> Void)] = []
var failures = 0
var currentTest = ""

func it(_ name: String, _ fn: @escaping () throws -> Void) {
    allTests.append((name, fn))
}

struct TestFailure: Error { let message: String }

func eq<T: Equatable>(_ a: T, _ b: T, _ note: String = "", file: StaticString = #fileID, line: UInt = #line) throws {
    if a != b { throw TestFailure(message: "\(note) — expect \(b), got \(a) [\(file):\(line)]") }
}

func ok(_ cond: Bool, _ note: String = "", file: StaticString = #fileID, line: UInt = #line) throws {
    if !cond { throw TestFailure(message: "\(note) [\(file):\(line)]") }
}

func throwsMatch(_ pattern: String, _ fn: () throws -> Void, file: StaticString = #fileID, line: UInt = #line) throws {
    do { try fn() } catch {
        let msg = "\(error)"
        if msg.range(of: pattern, options: .regularExpression) == nil {
            throw TestFailure(message: "error 「\(msg)」 not match /\(pattern)/ [\(file):\(line)]")
        }
        return
    }
    throw TestFailure(message: "expect error /\(pattern)/, but no error [\(file):\(line)]")
}

func tempHome(_ prefix: String = "sonicanvas-test-") -> String {
    let dir = NSTemporaryDirectory() + prefix + UUID().uuidString
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    return dir
}

func waitMs(_ ms: Double) { Thread.sleep(forTimeInterval: ms / 1000) }

/// 轮询等待条件成立(默认 6s 上限)。
func waitFor(timeout: Double = 6, interval: Double = 0.05, _ cond: () -> Bool) -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
        if cond() { return true }
        Thread.sleep(forTimeInterval: interval)
    }
    return cond()
}

/// 仓库根(tests 可执行文件位于 native/control/.build/{debug,release}/)。
func repoRoot() -> String {
    for root in candidateAppRoots() where fileExists(root + "/web/index.html") { return root }
    return "."
}

var cachedNodePath: String?
/// node 可执行文件(dev/test 工具链;运行时零依赖)。
func nodePath() -> String? {
    if let cachedNodePath { return cachedNodePath }
    let r = runCommand("/usr/bin/env", ["which", "node"], timeout: 5)
    let p = r.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
    if r.code == 0, !p.isEmpty, fileExists(p) {
        cachedNodePath = p
        return p
    }
    return nil
}

/// 假音频核(node fake-audio-helper.mjs,协议与真核一致 —— 密闭测试桩)。
func fakeHelperCmd() -> [String]? {
    guard let node = nodePath() else { return nil }
    let helper = repoRoot() + "/test/fixtures/fake-audio-helper.mjs"
    guard fileExists(helper) else { return nil }
    return [node, helper]
}

let FAKE_DEFAULT_OUTPUT_FILE = NSTemporaryDirectory() + "sc-fake-default-output"
let FAKE_DEFAULT_INPUT_FILE = NSTemporaryDirectory() + "sc-fake-default-input"

func resetFakeDefaults() {
    try? "51".write(toFile: FAKE_DEFAULT_OUTPUT_FILE, atomically: true, encoding: .utf8)
    try? "50".write(toFile: FAKE_DEFAULT_INPUT_FILE, atomically: true, encoding: .utf8)
}

// ---------------- HTTP 测试客户端 ----------------

struct TestHttp {
    let base: String
    func request(_ method: String, _ path: String, body: JSONValue? = nil, origin: String? = nil) -> (status: Int, json: JSONValue?, text: String) {
        var req = URLRequest(url: URL(string: base + path)!)
        req.httpMethod = method
        req.timeoutInterval = 60
        if let body {
            req.httpBody = Data(body.encoded().utf8)
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        if let origin { req.setValue(origin, forHTTPHeaderField: "Origin") }
        let sem = DispatchSemaphore(value: 0)
        var outData: Data? = nil, outResp: URLResponse? = nil
        URLSession.shared.dataTask(with: req) { d, r, _ in outData = d; outResp = r; sem.signal() }.resume()
        _ = sem.wait(timeout: .now() + 65)
        let status = (outResp as? HTTPURLResponse)?.statusCode ?? 0
        let text = outData.flatMap { String(data: $0, encoding: .utf8) } ?? ""
        return (status, JSONValue.parse(text), text)
    }
    /// 信封解包版({ok,data} → data;失败抛错)
    func api(_ method: String, _ path: String, body: JSONValue? = nil) throws -> JSONValue {
        let (status, json, text) = request(method, path, body: body)
        if let j = json, j["ok"]?.boolValue == true, let data = j["data"] { return data }
        if let j = json, j["ok"]?.boolValue == false {
            throw TestFailure(message: "HTTP \(status) \(method) \(path): \(j["error"]?.stringValue ?? text)")
        }
        if status >= 400 { throw TestFailure(message: "HTTP \(status) \(method) \(path): \(text.prefix(200))") }
        return json ?? .null
    }
}

// ---------------- 事件收集盒 ----------------

final class EventBox {
    private let lock = NSLock()
    private var items: [EngineEvent] = []
    var token: Int? = nil
    init(_ engine: RoutingEngine) {
        token = engine.addListener { [weak self] ev in
            guard let self else { return }
            self.lock.lock(); self.items.append(ev); self.lock.unlock()
        }
    }
    func all() -> [EngineEvent] {
        lock.lock(); defer { lock.unlock() }
        return items
    }
    func levels() -> [JSONValue] { all().compactMap { if case .levels(let l) = $0 { return l } else { return nil } } }
    func appsEvents() -> [JSONValue] { all().compactMap { if case .apps(let a) = $0 { return a } else { return nil } } }
    func ambient() -> [JSONValue] { all().compactMap { if case .ambient(let a) = $0 { return a } else { return nil } } }
    func pluginStatus() -> [JSONValue] { all().compactMap { if case .pluginStatus(let a) = $0 { return a } else { return nil } } }
    func clear() { lock.lock(); items.removeAll(); lock.unlock() }
}

/// 原始 HTTP 请求(手写请求行与头,URLSession 不允许改 Host):返回响应头 + 正文文本。
/// 服务器每请求 Connection: close,读到 EOF 即止。
func rawHttp(port: UInt16, _ request: String, timeout: TimeInterval = 5) -> String {
    let fd = socket(AF_INET, SOCK_STREAM, 0)
    guard fd >= 0 else { return "" }
    defer { Darwin.close(fd) }
    var tv = timeval(tv_sec: Int(timeout), tv_usec: 0)
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
    var addr = sockaddr_in()
    addr.sin_family = sa_family_t(AF_INET)
    addr.sin_port = port.bigEndian
    addr.sin_addr.s_addr = inet_addr("127.0.0.1")
    let connected = withUnsafePointer(to: &addr) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) == 0 }
    }
    guard connected else { return "" }
    _ = request.data(using: .utf8)!.withUnsafeBytes { Darwin.write(fd, $0.baseAddress!, $0.count) }
    var out = Data()
    var chunk = [UInt8](repeating: 0, count: 8192)
    while true {
        let n = read(fd, &chunk, chunk.count)
        if n <= 0 { break }
        out.append(chunk, count: n)
    }
    return String(data: out, encoding: .utf8) ?? ""
}
