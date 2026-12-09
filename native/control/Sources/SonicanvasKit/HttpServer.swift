import Foundation

/// 极简 HTTP/1.1 服务器(POSIX socket,每连接一线程):
/// REST JSON + 静态文件 + SSE 长连接。控制面本地回环专用(127.0.0.1),不追求通用性。
public struct HttpRequest {
    public var method: String
    public var path: String                 // 已解码的 pathname
    public var query: [String: String]
    public var headers: [String: String]    // 键小写
    public var body: Data
    public func header(_ name: String) -> String? { headers[name.lowercased()] }
}

public struct HttpResponse {
    public var status: Int
    public var headers: [String: String]
    public var body: Data
    public init(status: Int, headers: [String: String] = [:], body: Data = Data()) {
        self.status = status; self.headers = headers; self.body = body
    }
    public static func json(_ status: Int, _ text: String, extra: [String: String] = [:]) -> HttpResponse {
        var h = ["Content-Type": "application/json"]
        for (k, v) in extra { h[k] = v }
        return HttpResponse(status: status, headers: h, body: Data(text.utf8))
    }
}

/// 契约 §0 Host 校验:Host 头的主机部分须为 127.0.0.1 / localhost(或 serve --host 显式指定的
/// 具体地址),端口须等于实际监听端口。缺 Host、缺端口一律拒绝。
/// 挡 DNS rebinding:网页把自己的域名重新解析到 127.0.0.1 后,请求虽打到本机,Host 仍是该域名。
public func isAllowedHost(_ header: String?, port: UInt16, bindHost: String) -> Bool {
    guard let value = header?.lowercased(), let colon = value.lastIndex(of: ":") else { return false }
    let name = String(value[..<colon])
    guard String(value[value.index(after: colon)...]) == String(port) else { return false }
    if name == "127.0.0.1" || name == "localhost" { return true }
    let bound = bindHost.lowercased()
    return name == bound && bound != "0.0.0.0" && bound != "::"
}

/// 契约 §0:所有响应(含 SSE)都带的安全头。X-Frame-Options 防止恶意页面用 iframe 嵌入 GUI 诱导点击。
let securityHeaders = [
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
    "X-Frame-Options": "DENY",
]

public enum RouteResult {
    case response(HttpResponse)
    case sse   // 交由服务器接管为事件流
}

/// 单个 SSE 长连接(onSSEOpen 钩子向 Daemon 暴露 write 能力,故公开;构造仅限内部)。
public final class SSEClient {
    let fd: Int32
    let lock = NSLock()
    var closed = false
    init(fd: Int32) { self.fd = fd }
    public func write(_ text: String) {
        lock.lock(); defer { lock.unlock() }
        if closed { return }
        if !writeAll(fd, Data(text.utf8)) { closed = true }
    }
    public func close() {
        lock.lock(); defer { lock.unlock() }
        if !closed { closed = true }
        Darwin.close(fd)
    }
    /// 单帧便捷写(契约 §4 帧格式)。
    public func send(_ event: String, _ data: String) { write("event: \(event)\ndata: \(data)\n\n") }
}

@discardableResult
func writeAll(_ fd: Int32, _ data: Data) -> Bool {
    var offset = 0
    let total = data.count
    return data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) -> Bool in
        guard let base = raw.baseAddress else { return true }
        while offset < total {
            let n = Darwin.write(fd, base + offset, total - offset)
            if n <= 0 {
                if n < 0 && errno == EINTR { continue }
                return false
            }
            offset += n
        }
        return true
    }
}

public final class HttpServer {
    public let host: String
    public private(set) var port: UInt16
    public var handler: ((HttpRequest) -> RouteResult)?
    var listenFd: Int32 = -1
    var acceptThread: Thread?
    var clients: [ObjectIdentifier: SSEClient] = [:]
    let clientsLock = NSLock()
    var pingTimer: DispatchSourceTimer?
    var stopping = false
    /// SSE 连接建立回调(arch-unify C6):由 Daemon 注入 hello 帧(带 platform)与初始
    /// profiles 帧(契约 §4「连接建立即发 hello,随后 profiles」)。nil 时退化为只发
    /// 旧版 hello {"ok":true}(测试桩/独立使用)。
    public var onSSEOpen: ((SSEClient) -> Void)?

    public init(host: String = "127.0.0.1", port: UInt16 = 0) {
        self.host = host
        self.port = port
    }

    public func start() throws {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { throw ModelError("socket failed: \(errno)") }
        var one: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, socklen_t(MemoryLayout<Int32>.size))
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
        var addr = sockaddr_in()
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_port = port.bigEndian
        addr.sin_addr.s_addr = inet_addr(host)
        let bound = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) == 0 }
        }
        guard bound else {
            let e = errno
            Darwin.close(fd)
            throw ModelError("listen EADDRINUSE \(host):\(port) (errno \(e))")
        }
        guard listen(fd, 64) == 0 else {
            Darwin.close(fd)
            throw ModelError("listen failed: \(errno)")
        }
        var got = sockaddr_in()
        var len = socklen_t(MemoryLayout<sockaddr_in>.size)
        _ = withUnsafeMutablePointer(to: &got) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(fd, $0, &len) }
        }
        port = UInt16(bigEndian: got.sin_port)
        listenFd = fd
        let t = Thread { [weak self] in self?.acceptLoop() }
        t.name = "http-accept"
        t.start()
        acceptThread = t
        let ping = DispatchSource.makeTimerSource(queue: DispatchQueue.global())
        ping.schedule(deadline: .now() + 15, repeating: 15)
        // 空闲注释帧(契约 §4:15s;文案对齐契约,客户端按 SSE 注释语义忽略)
        ping.setEventHandler { [weak self] in self?.forEachClient { $0.write(": keepalive\n\n") } }
        ping.resume()
        pingTimer = ping
    }

    func acceptLoop() {
        while !stopping {
            var addr = sockaddr_in()
            var len = socklen_t(MemoryLayout<sockaddr_in>.size)
            let cfd = withUnsafeMutablePointer(to: &addr) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { accept(listenFd, $0, &len) }
            }
            if cfd < 0 {
                if errno == EINTR { continue }
                if stopping { break }
                Thread.sleep(forTimeInterval: 0.01)
                continue
            }
            var one: Int32 = 1
            setsockopt(cfd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
            let t = Thread { [weak self] in self?.handleConnection(cfd) }
            t.name = "http-conn"
            t.start()
        }
    }

    func handleConnection(_ fd: Int32) {
        // 读请求头(至 \r\n\r\n),再按 Content-Length 读体
        var buf = Data()
        var chunk = [UInt8](repeating: 0, count: 65536)
        var headerEnd: Int? = nil
        while headerEnd == nil {
            let n = read(fd, &chunk, chunk.count)
            if n <= 0 { close(fd); return }
            buf.append(chunk, count: n)
            if let r = buf.range(of: Data("\r\n\r\n".utf8)) { headerEnd = r.upperBound }
            if buf.count > 1 << 20 { close(fd); return }
        }
        let headData = buf.subdata(in: 0..<headerEnd!)
        guard let headText = String(data: headData, encoding: .utf8) else { close(fd); return }
        var lines = headText.components(separatedBy: "\r\n")
        let requestLine = lines.removeFirst()
        let parts = requestLine.split(separator: " ", maxSplits: 2).map(String.init)
        guard parts.count >= 2 else { close(fd); return }
        let method = parts[0].uppercased()
        let target = parts[1]
        var headers: [String: String] = [:]
        for l in lines {
            guard let c = l.firstIndex(of: ":") else { continue }
            headers[String(l[..<c]).trimmingCharacters(in: .whitespaces).lowercased()] =
                String(l[l.index(after: c)...]).trimmingCharacters(in: .whitespaces)
        }
        let contentLength = Int(headers["content-length"] ?? "0") ?? 0
        var body = buf.subdata(in: headerEnd!..<buf.count)
        if contentLength > 10 * 1024 * 1024 {
            let r = HttpResponse.json(400, JSONValue.object(["ok": false, "error": "invalid JSON body: body too large"]).encoded())
            sendResponse(fd, r)
            close(fd)
            return
        }
        while body.count < contentLength {
            let n = read(fd, &chunk, min(chunk.count, contentLength - body.count))
            if n <= 0 { close(fd); return }
            body.append(chunk, count: n)
        }
        // 解析 path / query
        var pathPart = target
        var query: [String: String] = [:]
        if let q = target.firstIndex(of: "?") {
            pathPart = String(target[..<q])
            for kv in target[target.index(after: q)...].split(separator: "&") {
                let pair = kv.split(separator: "=", maxSplits: 1).map(String.init)
                let k = pair[0].removingPercentEncoding ?? pair[0]
                let v = pair.count > 1 ? (pair[1].replacingOccurrences(of: "+", with: " ").removingPercentEncoding ?? pair[1]) : ""
                query[k] = v
            }
        }
        let req = HttpRequest(method: method, path: pathPart, query: query, headers: headers, body: body)
        guard let handler else {
            sendResponse(fd, HttpResponse(status: 503, headers: ["Content-Type": "text/plain"], body: Data("no handler".utf8)))
            close(fd)
            return
        }
        switch handler(req) {
        case .response(let res):
            sendResponse(fd, res)
            close(fd)
        case .sse:
            // 头对齐契约 §0/§4。不发 Access-Control-Allow-Origin:事件流只给同源 GUI 读
            let extra = securityHeaders.sorted { $0.key < $1.key }.map { "\($0.key): \($0.value)\r\n" }.joined()
            let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: keep-alive\r\n\(extra)\r\n"
            guard writeAll(fd, Data(head.utf8)) else { close(fd); return }
            let client = SSEClient(fd: fd)
            if let onSSEOpen {
                onSSEOpen(client)
            } else {
                client.write("event: hello\ndata: {\"ok\":true}\n\n")
            }
            clientsLock.lock()
            clients[ObjectIdentifier(client)] = client
            clientsLock.unlock()
            // 阻塞读:对端关闭 → 清理
            var tmp = [UInt8](repeating: 0, count: 1024)
            while true {
                let n = read(fd, &tmp, tmp.count)
                if n <= 0 { break }
            }
            clientsLock.lock()
            clients.removeValue(forKey: ObjectIdentifier(client))
            clientsLock.unlock()
            client.close()
        }
    }

    func sendResponse(_ fd: Int32, _ res: HttpResponse) {
        var head = "HTTP/1.1 \(res.status) \(statusText(res.status))\r\n"
        var headers = res.headers
        for (k, v) in securityHeaders { headers[k] = v }
        headers["Content-Length"] = String(res.body.count)
        headers["Connection"] = "close"
        for (k, v) in headers { head += "\(k): \(v)\r\n" }
        head += "\r\n"
        var data = Data(head.utf8)
        data.append(res.body)
        writeAll(fd, data)
    }

    func statusText(_ s: Int) -> String {
        switch s {
        case 200: return "OK"
        case 201: return "Created"
        case 204: return "No Content"
        case 400: return "Bad Request"
        case 403: return "Forbidden"
        case 404: return "Not Found"
        case 413: return "Payload Too Large"
        case 500: return "Internal Server Error"
        case 503: return "Service Unavailable"
        default: return "OK"
        }
    }

    func forEachClient(_ fn: (SSEClient) -> Void) {
        clientsLock.lock()
        let list = Array(clients.values)
        clientsLock.unlock()
        for c in list { fn(c) }
    }

    /// SSE 广播(异步派发,慢客户端不阻塞控制面)。
    public func broadcast(_ event: String, _ data: JSONValue) {
        let payload = "event: \(event)\ndata: \(data.encoded())\n\n"
        DispatchQueue.global().async { [weak self] in
            self?.forEachClient { $0.write(payload) }
        }
    }

    public var sseClientCount: Int {
        clientsLock.lock(); defer { clientsLock.unlock() }
        return clients.count
    }

    public func stop() {
        stopping = true
        pingTimer?.cancel()
        forEachClient { $0.close() }
        clientsLock.lock(); clients.removeAll(); clientsLock.unlock()
        if listenFd >= 0 {
            shutdown(listenFd, SHUT_RDWR)
            Darwin.close(listenFd)
            listenFd = -1
        }
    }
}
