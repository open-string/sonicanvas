import Foundation
import CryptoKit

// ---------------- id / clamp / slug(与 Node util.js 同语义) ----------------

public func makeId(_ prefix: String) -> String {
    var bytes = [UInt8](repeating: 0, count: 5)
    let st = bytes.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, 5, $0.baseAddress!) }
    if st != errSecSuccess {
        for i in 0..<5 { bytes[i] = UInt8.random(in: 0...255) }
    }
    return prefix + "_" + bytes.map { String(format: "%02x", $0) }.joined()
}

public func clamp(_ v: Double, _ lo: Double, _ hi: Double) -> Double {
    if v.isNaN { return lo }
    return min(hi, max(lo, v))
}

/// 设备名 → hw slug(保留 Unicode 字母/数字;与 Node/GUI 同一变换)。
public func slugName(_ name: String) -> String {
    var out = ""
    var lastUnderscore = false
    for scalar in name.lowercased().unicodeScalars {
        if CharacterSet.alphanumerics.contains(scalar) {
            out.unicodeScalars.append(scalar)
            lastUnderscore = false
        } else if !lastUnderscore {
            out.append("_")
            lastUnderscore = true
        }
    }
    while out.hasPrefix("_") { out.removeFirst() }
    while out.hasSuffix("_") { out.removeLast() }
    return "hw_" + out
}

public func nowMs() -> Int64 { Int64(Date().timeIntervalSince1970 * 1000) }

/// 控制面全局锁(RoutingEngine / AudioCore 共用;单锁 = 无锁序)。
public enum SonicanvasControlLock {
    public static let shared = NSRecursiveLock()
}

public func dbStr(_ linear: Double) -> String {
    if linear <= 0 { return "-∞ dB" }
    let db = 20 * log10(linear)
    return String(format: "%@%.1f dB", db >= 0 ? "+" : "", db)
}

public func sha256Hex(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}

// ---------------- 进程执行助手(替代 node child_process) ----------------

public struct RunResult {
    public let code: Int32
    public let stdout: String
    public let stderr: String
}

/// 同步执行外部命令(带超时;超时 SIGKILL,语义同 Node helper 的 killTimer)。
public func runCommand(_ cmd: String, _ args: [String], timeout: TimeInterval = 10,
                       env: [String: String]? = nil, stdin: Data? = nil) -> RunResult {
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: cmd)
    proc.arguments = args
    if let env {
        var e = ProcessInfo.processInfo.environment
        for (k, v) in env { e[k] = v }
        proc.environment = e
    }
    let outPipe = Pipe()
    let errPipe = Pipe()
    proc.standardOutput = outPipe
    proc.standardError = errPipe
    if let stdin {
        let inPipe = Pipe()
        proc.standardInput = inPipe
        do { try proc.run() } catch { return RunResult(code: 127, stdout: "", stderr: "\(error)") }
        inPipe.fileHandleForWriting.write(stdin)
        try? inPipe.fileHandleForWriting.close()
    } else {
        proc.standardInput = FileHandle.nullDevice
        do { try proc.run() } catch { return RunResult(code: 127, stdout: "", stderr: "\(error)") }
    }
    // 超时守护:到点强杀(read 会随之返回)
    var killed = false
    let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global())
    timer.schedule(deadline: .now() + timeout)
    timer.setEventHandler {
        killed = true
        kill(proc.processIdentifier, SIGKILL)
    }
    timer.resume()
    let outData = outPipe.fileHandleForReading.readDataToEndOfFile()
    let errData = errPipe.fileHandleForReading.readDataToEndOfFile()
    proc.waitUntilExit()
    timer.cancel()
    if killed { return RunResult(code: -1, stdout: "", stderr: "helper timeout") }
    return RunResult(
        code: proc.terminationReason == .uncaughtSignal ? -1 : proc.terminationStatus,
        stdout: String(data: outData, encoding: .utf8) ?? "",
        stderr: String(data: errData, encoding: .utf8) ?? ""
    )
}

/// 后台异步执行(单飞/看门狗场景用);回调统一切回调用方指定队列。
public func runCommandAsync(_ cmd: String, _ args: [String], timeout: TimeInterval,
                            env: [String: String]? = nil, queue: DispatchQueue = .global(),
                            completion: @escaping (RunResult) -> Void) {
    DispatchQueue.global().async {
        let r = runCommand(cmd, args, timeout: timeout, env: env)
        queue.async { completion(r) }
    }
}

// ---------------- 文件助手 ----------------

public func fileExists(_ path: String) -> Bool { FileManager.default.fileExists(atPath: path) }

public func readFileData(_ path: String) -> Data? {
    let fd = open(path, O_RDONLY)
    guard fd >= 0 else { return nil }
    defer { close(fd) }
    var data = Data()
    var buf = [UInt8](repeating: 0, count: 65536)
    while true {
        let n = read(fd, &buf, buf.count)
        if n <= 0 { break }
        data.append(buf, count: n)
    }
    return data
}

public func readFileText(_ path: String) -> String? {
    readFileData(path).flatMap { String(data: $0, encoding: .utf8) }
}

public extension Dictionary where Key == String {
    /// 遍历插入序不稳定 —— 排序后写 JSON,保证 config.json 稳定可比对
    var sortedKeys: [String] { keys.sorted() }
}
