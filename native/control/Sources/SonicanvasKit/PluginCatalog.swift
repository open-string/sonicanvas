import Foundation

/// 默认扫描目录(与核内 defaultPluginDirs 一致;SONICANVAS_PLUGIN_DIRS 冒号分隔可覆盖)。
public func defaultPluginDirs() -> [String] {
    if let env = ProcessInfo.processInfo.environment["SONICANVAS_PLUGIN_DIRS"] {
        return env.split(separator: ":").map(String.init).filter { !$0.isEmpty }
    }
    let home = NSHomeDirectory()
    return [
        home + "/Library/Audio/Plug-Ins/CLAP", "/Library/Audio/Plug-Ins/CLAP",
        home + "/Library/Audio/Plug-Ins/LV2", "/Library/Audio/Plug-Ins/LV2",
        home + "/Library/Audio/Plug-Ins/VST3", "/Library/Audio/Plug-Ins/VST3",
        home + "/.sonicanvas/plugins",
    ]
}

public struct PluginScanResult {
    public init(plugins: [JSONValue], scannedAt: Int64, error: String?) {
        self.plugins = plugins; self.scannedAt = scannedAt; self.error = error
    }
    public var plugins: [JSONValue]
    public var scannedAt: Int64
    public var error: String?
    public var json: JSONValue {
        .object(["plugins": .array(plugins), "scannedAt": .int(scannedAt), "error": error.map { .string($0) } ?? .null])
    }
}

/**
 * PluginCatalog —— 多格式插件目录服务(plugins.js 移植)。
 * 经 sc-audio plugin-scan 子进程扫描(第三方插件崩溃只影响探测子进程);
 * TTL 缓存 + 并发去重 + 90s 看门狗;stale-while-revalidate。
 * 测试/密闭环境:scanOverride 注入,或 SONICANVAS_PLUGIN_SCAN_JSON 指向假扫描结果文件。
 */
public final class PluginCatalog {
    public let helper: [String]
    public let dirs: [String]?
    public let ttlMs: Int64
    var cache: PluginScanResult?
    var pendingSem: DispatchSemaphore?
    let lock = NSLock()
    public var scanOverride: (() -> PluginScanResult)?

    public init(helper: [String], dirs: [String]? = nil, ttlMs: Int64 = 120_000) {
        self.helper = helper
        self.dirs = dirs
        self.ttlMs = ttlMs
    }

    /// 列出插件。有缓存即先返回(过期在后台重扫);无缓存或 refresh 阻塞等待扫描。
    public func list(refresh: Bool = false) -> PluginScanResult {
        lock.lock()
        if !refresh, let c = cache {
            let stale = nowMs() - c.scannedAt >= ttlMs
            lock.unlock()
            if stale { rescanBackground() }
            return c
        }
        if let sem = pendingSem {
            lock.unlock()
            sem.wait(); sem.signal() // 等在途扫描结束后读缓存
            lock.lock(); let c = cache; lock.unlock()
            return c ?? PluginScanResult(plugins: [], scannedAt: nowMs(), error: "scan failed")
        }
        let sem = DispatchSemaphore(value: 0)
        pendingSem = sem
        lock.unlock()
        let result = scan()
        lock.lock()
        if result.error == nil { cache = result }
        pendingSem = nil
        lock.unlock()
        sem.signal()
        return result
    }

    func rescanBackground() {
        lock.lock()
        if pendingSem != nil { lock.unlock(); return }
        let sem = DispatchSemaphore(value: 0)
        pendingSem = sem
        lock.unlock()
        DispatchQueue.global().async { [weak self] in
            guard let self else { return }
            let result = self.scan()
            self.lock.lock()
            if result.error == nil { self.cache = result }
            self.pendingSem = nil
            self.lock.unlock()
            sem.signal()
        }
    }

    /// 按 path + pluginId 查找(建节点时回填元数据)。
    public func find(_ path: String, _ id: String) -> JSONValue? {
        list().plugins.first { $0["path"]?.stringValue == path && $0["id"]?.stringValue == id }
    }

    func scan() -> PluginScanResult {
        if let ov = scanOverride { return ov() }
        if let file = ProcessInfo.processInfo.environment["SONICANVAS_PLUGIN_SCAN_JSON"],
           let text = readFileText(file), let parsed = JSONValue.parse(text) {
            // 密闭 GUI 回归注入的假目录(不 spawn 真实扫描)
            return PluginScanResult(plugins: parsed["plugins"]?.arrayValue ?? parsed.arrayValue ?? [], scannedAt: nowMs(), error: nil)
        }
        let dirs = self.dirs ?? defaultPluginDirs()
        guard fileExists(helper[0]) else {
            return PluginScanResult(plugins: [], scannedAt: nowMs(), error: "无法启动 sc-audio plugin-scan: \(helper[0]) 不存在")
        }
        let r = runCommand(helper[0], Array(helper.dropFirst()) + ["plugin-scan"] + dirs, timeout: 90,
                           env: ["SONICANVAS_PLUGIN_DIRS": dirs.joined(separator: ":")])
        if r.code == -1 && r.stderr == "helper timeout" {
            lock.lock(); let prev = cache?.plugins ?? []; lock.unlock()
            return PluginScanResult(plugins: prev, scannedAt: nowMs(), error: "plugin-scan 超时(90s)")
        }
        if r.code != 0 {
            return PluginScanResult(plugins: [], scannedAt: nowMs(), error: r.code == 127 ? "无法启动 sc-audio plugin-scan: \(r.stderr)" : "plugin-scan 退出码 \(r.code)")
        }
        guard let parsed = JSONValue.parse(r.stdout), let plugins = parsed["plugins"]?.arrayValue else {
            return PluginScanResult(plugins: [], scannedAt: nowMs(), error: "plugin-scan 输出无法解析")
        }
        return PluginScanResult(plugins: plugins, scannedAt: nowMs(), error: nil)
    }
}
