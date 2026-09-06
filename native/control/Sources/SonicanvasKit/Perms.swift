import Foundation

/**
 * 权限(TCC)查询与请求(perms.js 移植)—— 一次性 sc-audio 子进程,不依赖常驻核生命周期。
 *  mic          麦克风(AVFoundation 查询/请求)
 *  audioCapture 系统音频录制(Process Tap 所需;系统设置 → 屏幕与系统音频录制)
 */
let PERM_REQUEST_TIMEOUT: TimeInterval = 620 // 弹窗等用户点击(tap-permission 轮询 600s + 余量)

let SETTINGS_URLS: [String: String] = [
    "mic": "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_Microphone",
    "audioCapture": "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_ScreenCapture",
]

/// TCC 数据库路径(授权落库时 tccd 写);stat mtime 是唯一免费变更信号。
let TCC_DB_PATHS = [
    "/Library/Application Support/com.apple.TCC/TCC.db",
    NSHomeDirectory() + "/Library/Application Support/com.apple.TCC/TCC.db",
]

func tccDbMtimes() -> String {
    TCC_DB_PATHS.map { p -> String in
        var st = stat()
        if stat(p, &st) == 0 {
            let ms = Double(st.st_mtimespec.tv_sec) * 1000 + Double(st.st_mtimespec.tv_nsec) / 1e6
            return String(ms)
        }
        return "0"
    }.joined(separator: ",")
}

public final class Perms {
    public let helperCmd: [String]?
    public let available: Bool
    let getCore: () -> AudioCore?
    let lock = NSLock()
    var inflight: (kind: String, sem: DispatchSemaphore, result: JSONValue?)?
    var watchTimer: DispatchSourceTimer?
    var debounce: DispatchWorkItem?

    public init(helperCmd: [String]?, getCore: @escaping () -> AudioCore? = { nil }) {
        self.helperCmd = helperCmd
        self.available = helperCmd != nil && fileExists(helperCmd![0])
        self.getCore = getCore
    }

    func runHelper(_ args: [String], timeout: TimeInterval) throws -> String {
        guard let cmd = helperCmd else { throw ModelError("helper unavailable") }
        let r = runCommand(cmd[0], Array(cmd.dropFirst()) + args, timeout: timeout)
        if !r.stderr.isEmpty {
            FileHandle.standardError.write(Data("[perms] \(r.stderr)\n".utf8)) // helper 进度进 daemon.log
        }
        if r.code == 0 { return r.stdout.trimmingCharacters(in: .whitespacesAndNewlines) }
        let last = r.stderr.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: "\n").last.map(String.init) ?? ""
        throw ModelError(last.isEmpty ? "helper \(args.first ?? "") exited \(r.code)" : last)
    }

    /// 无弹窗状态查询:{available, mic, audioCapture} ∈ authorized|denied|restricted|notDetermined|unknown。
    public func status() -> JSONValue {
        if !available { return .object(["available": false, "mic": "unknown", "audioCapture": "unknown"]) }
        if let core = getCore(), core.ready, let s = try? core.call("core.perms", [:], 3000) {
            return .object(["available": true,
                            "mic": .string(s["mic"]?.stringValue ?? "unknown"),
                            "audioCapture": .string(s["audioCapture"]?.stringValue ?? "unknown")])
        }
        if let out = try? runHelper(["perm-status"], timeout: 4),
           let last = out.split(separator: "\n").last, let s = JSONValue.parse(String(last)) {
            return .object(["available": true,
                            "mic": .string(s["mic"]?.stringValue ?? "unknown"),
                            "audioCapture": .string(s["audioCapture"]?.stringValue ?? "unknown")])
        }
        return .object(["available": true, "mic": "unknown", "audioCapture": "unknown"])
    }

    /// TCC 库 mtime 监视(准事件):变更(防抖 1s)→ onChange。
    public func watch(_ onChange: @escaping () -> Void, intervalMs: Int = 2000) {
        var last = tccDbMtimes()
        let t = DispatchSource.makeTimerSource(queue: DispatchQueue.global())
        t.schedule(deadline: .now() + Double(intervalMs) / 1000, repeating: Double(intervalMs) / 1000)
        t.setEventHandler { [weak self] in
            let now = tccDbMtimes()
            if now != last {
                last = now
                self?.debounce?.cancel()
                let w = DispatchWorkItem { onChange() }
                self?.debounce = w
                DispatchQueue.global().asyncAfter(deadline: .now() + 1, execute: w)
            }
        }
        t.resume()
        watchTimer = t
    }

    public func stopWatch() { watchTimer?.cancel(); watchTimer = nil }

    /// 发起授权请求(触发 TCC 弹窗,阻塞至用户应答/超时):{granted, mic, audioCapture}。
    /// 同 kind 合并;不同 kind 串行(一次只出一张弹窗);mic 双通道(request-av → request-permission)。
    public func request(_ kind: String?) throws -> JSONValue {
        if !available { throw ModelError("需要音频核(bin/sc-audio 缺失或未启动)") }
        guard let kind, kind == "mic" || kind == "audioCapture" else {
            throw ModelError("kind must be mic or audioCapture")
        }
        while true {
            lock.lock()
            guard let cur = inflight else { break }
            lock.unlock()
            cur.sem.wait(); cur.sem.signal()
            if cur.kind == kind {
                lock.lock(); let r = inflight?.result; lock.unlock()
                if let r { return r }
                // 已落定:重查状态返回
                return status().updating("granted", false)
            }
        }
        let sem = DispatchSemaphore(value: 0)
        inflight = (kind, sem, nil)
        lock.unlock()
        defer {
            lock.lock()
            inflight = nil
            lock.unlock()
            sem.signal()
        }
        func tryHelper(_ args: [String], _ timeout: TimeInterval) -> Bool {
            guard let out = try? runHelper(args, timeout: timeout) else { return false }
            return out.contains("GRANTED") || out.contains("AUTHORIZED")
        }
        var granted = tryHelper(kind == "mic" ? ["request-av"] : ["tap-permission"], PERM_REQUEST_TIMEOUT)
        if kind == "mic" && !granted {
            let mid = status()["mic"]?.stringValue ?? "unknown"
            if mid != "denied" && mid != "restricted" && mid != "authorized" {
                granted = tryHelper(["request-permission"], 200)
            }
        }
        let st = status()
        var result = st.objectValue ?? [:]
        result["granted"] = .bool(granted)
        let out = JSONValue.object(result)
        lock.lock(); inflight?.result = out; lock.unlock()
        return out
    }

    /// 打开系统设置对应隐私面板(白名单)。
    public func openSettings(_ kind: String?) throws -> JSONValue {
        guard let kind, let url = SETTINGS_URLS[kind] else { throw ModelError("kind must be mic or audioCapture") }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        p.arguments = [url]
        p.standardOutput = FileHandle.nullDevice
        p.standardError = FileHandle.nullDevice
        try? p.run()
        return .object(["ok": true, "url": .string(url)])
    }
}
