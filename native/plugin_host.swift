// 多格式插件宿主公共层 —— 图内第三方 DSP 节点与具体格式（CLAP/AU/LV2）之间的桥。
//   · GraphPluginInstance 协议：统一「交错缓冲进出 + 后增益」的处理签名与端口/延迟/参数
//     元数据；各格式宿主（clap_host/au_host/lv2_host）的实例类型遵从，MixNode 只见协议。
//   · PluginInstanceCache 按「节点键 + 格式身份」采纳复用：mix.set 重编译时同键同插件
//     采纳旧实例（参数 diff 生效，不打断混响尾），弃用实例延迟 1s 拆除（音频线程宽限）。
//   · 扫描聚合 runPluginScan：CLAP/LV2 目录文件探测 + AU 系统组件枚举，全部经
//     plugin-probe 子进程隔离（第三方插件崩溃只损失该条扫描结果）。

import AudioToolbox
import Foundation


/// 图内插件实例的统一接口（MixNode.pluginInst 的类型；见各格式宿主实现）。
protocol GraphPluginInstance: AnyObject {
    /// 格式身份（跨 mix.set 采纳复用时比对）：clap|path#id / au|t:s:m / lv2|path#uri。
    var identity: String { get }
    var pluginName: String { get }
    var inChannels: Int { get }
    var outChannels: Int { get }
    var latency: Int { get }
    /// 控制线程：参数变更（格式各自决定投递方式 —— CLAP 事件队列 / AU SetParameter / LV2 控制端口）。
    func queueParams(_ values: [UInt32: Double])
    /// 当前参数值（诊断/持久化回读）。
    func paramValue(_ id: UInt32) -> Double?
    /// 音频线程：交错缓冲 → 插件 → 交错（含后增益）。失败时实现内部直通并记错。
    func processBlock(inBuf: UnsafePointer<Float32>?, inCh: Int, outBuf: UnsafeMutablePointer<Float32>, outCh: Int, frames: Int, gain: Float32)
}

/// 节点 JSON 里 plugin 字典 → 格式身份字符串（parseGraph 调用）。
/// format 缺省 = "clap"（v11 存量图与旧扫描负载兼容）。
func pluginIdentity(format: String, path: String, pluginID: String) -> String {
    "\(format)|\(path)#\(pluginID)"
}


// MARK: - 实例缓存（控制线程；mix.set 重编译时按节点键采纳/退役）

final class PluginInstanceCache {
    static let shared = PluginInstanceCache()
    private let lock = NSLock()
    private var byNode: [String: GraphPluginInstance] = [:]
    private var retired: [(inst: GraphPluginInstance, at: Date)] = []
    private var logSink: ((String) -> Void)?
    private var createdCount = 0 // 累计实例化次数（复用回归测试：跨 mix.set 不应增长）

    var created: Int {
        lock.lock(); defer { lock.unlock() }
        return createdCount
    }

    func setLogSink(_ sink: @escaping (String) -> Void) {
        lock.lock(); logSink = sink; lock.unlock()
    }

    /// parseGraph 调用（控制线程）：同键同格式身份 → 采纳复用并 diff 参数；否则按格式新建。
    /// 返回实例或 nil（失败——调用方降级直通）。
    func acquire(nodeKey: String, format: String, path: String, pluginID: String, params: [UInt32: Double]) -> GraphPluginInstance? {
        let wanted = pluginIdentity(format: format, path: path, pluginID: pluginID)
        lock.lock()
        if let old = byNode[nodeKey], old.identity == wanted {
            old.queueParams(params)
            lock.unlock()
            return old
        }
        if let old = byNode.removeValue(forKey: nodeKey) { retired.append((old, Date())) }
        lock.unlock()

        guard let inst = makeInstance(format: format, path: path, pluginID: pluginID, log: { [weak self] msg in self?.log(msg) }) else { return nil }
        inst.queueParams(params)
        lock.lock(); byNode[nodeKey] = inst; createdCount += 1; lock.unlock()
        return inst
    }

    /// 图重编译后：未在图中出现的节点键退役；过期实例拆除（音频线程宽限 1s）。
    func reconcile(activeKeys: Set<String>) {
        lock.lock()
        for (k, inst) in byNode where !activeKeys.contains(k) {
            retired.append((inst, Date()))
            byNode.removeValue(forKey: k)
        }
        let now = Date()
        retired.removeAll { entry in
            now.timeIntervalSince(entry.at) > 1.0 // ARC：driveMix 不再持有时释放 → deinit 拆除
        }
        lock.unlock()
    }

    /// 供诊断：当前活跃实例摘要。
    func snapshot() -> [[String: Any]] {
        lock.lock(); defer { lock.unlock() }
        return byNode.map { (k, v) in ["node": k, "identity": v.identity, "name": v.pluginName, "latency": v.latency] }
    }

    private func log(_ msg: String) {
        lock.lock(); let sink = logSink; lock.unlock()
        sink?(msg)
    }

    /// 按格式构造实例（各格式宿主各自的构造路径；失败返回 nil）。
    private func makeInstance(format: String, path: String, pluginID: String, log: @escaping (String) -> Void) -> GraphPluginInstance? {
        switch format {
        case "au":
            return try? AuInstance(auID: pluginID, log: log)
        case "lv2":
            return try? Lv2Instance(bundlePath: path, uri: pluginID, log: log)
        case "vst3":
            return try? Vst3Instance(bundlePath: path, cidHexString: pluginID, log: log)
        default: // clap（含缺省）
            guard let lib = try? ClapLibrary.open(path: path),
                  let descs = try? lib.descriptors(),
                  let desc = descs.first(where: { $0.pointee.id.map { String(cString: $0) } == pluginID }) else { return nil }
            return try? ClapInstance(lib: lib, descriptor: desc, log: log)
        }
    }
}


// MARK: - 扫描 / 探测（子进程执行；三格式聚合）

/// 默认扫描目录（标准 CLAP/LV2 安装位 + wavway 用户位；WAVWAY_PLUGIN_DIRS 可覆盖，冒号分隔）。
/// AU 无目录概念（系统组件管理器枚举），不在此列。
func defaultPluginDirs() -> [String] {
    if let env = ProcessInfo.processInfo.environment["WAVWAY_PLUGIN_DIRS"], !env.isEmpty {
        return env.split(separator: ":").map(String.init).filter { !$0.isEmpty }
    }
    let home = FileManager.default.homeDirectoryForCurrentUser.path
    return [
        "\(home)/Library/Audio/Plug-Ins/CLAP",
        "/Library/Audio/Plug-Ins/CLAP",
        "\(home)/Library/Audio/Plug-Ins/LV2",
        "/Library/Audio/Plug-Ins/LV2",
        "\(home)/Library/Audio/Plug-Ins/VST3",
        "/Library/Audio/Plug-Ins/VST3",
        "\(home)/.wavway/plugins",
    ]
}

/// plugin-scan：目录文件（CLAP/LV2）探测 + AU 组件枚举，逐条子进程隔离，聚合 JSON 到 stdout。
func runPluginScan(dirs: [String]?) -> Never {
    let scanDirs = (dirs?.isEmpty == false ? dirs! : defaultPluginDirs())
    var out: [[String: Any]] = []
    var seen = Set<String>()
    for dir in scanDirs {
        guard let items = try? FileManager.default.contentsOfDirectory(atPath: dir) else { continue }
        for item in items.sorted() {
            let full = URL(fileURLWithPath: dir).appendingPathComponent(item).path
            let isClap = item.hasSuffix(".clap") || item.hasSuffix(".dylib")
            let isLv2 = item.hasSuffix(".lv2")
            let isVst3 = item.hasSuffix(".vst3")
            guard isClap || isLv2 || isVst3 else { continue }
            let key = URL(fileURLWithPath: full).resolvingSymlinksInPath().path
            guard !seen.contains(key) else { continue }
            seen.insert(key)
            if isClap {
                out.append(contentsOf: probeInSubprocess(args: [full, "--params"]))
            } else if isLv2 {
                // LV2：manifest 在本进程解析（纯文本）；逐插件子进程实例化验证
                // （一个崩溃只损失该插件条目，不连坐同 bundle 其他插件）
                for meta in parseLv2Bundle(path: full) {
                    out.append(contentsOf: probeInSubprocess(args: ["--lv2", full, meta.uri, "--params"]))
                }
            } else {
                // VST3：工厂类枚举也在子进程 —— Vst3Library.open 会 dlopen 并调
                // bundleEntry()（插件初始化代码，DPF 在这里建描述符），初始化即崩的
                // VST3 在扫描进程里会带崩全部格式的扫描结果。枚举拿到类 ID 后
                // 再逐类子进程实例化探测（不连坐）。
                let enumResult = runProbeProcess(args: ["--vst3-enum", full])
                guard let obj = enumResult.obj, let classes = obj["classes"] as? [String] else {
                    out.append(["format": "vst3", "path": full,
                                "error": enumResult.timedOut ? "枚举超时（20s）" : "打开失败（非 VST3、损坏或初始化即崩）"])
                    continue
                }
                for hex in classes {
                    out.append(contentsOf: probeInSubprocess(args: ["--vst3", full, hex, "--params"]))
                }
            }
        }
    }
    out.append(contentsOf: scanAudioUnits())
    if let data = try? JSONSerialization.data(withJSONObject: ["plugins": out]) {
        FileHandle.standardOutput.write(data)
    }
    FileHandle.standardOutput.write("\n".data(using: .utf8)!)
    exit(0)
}

/// spawn 自身 `plugin-probe <args>` 并取回 JSON。stdout 由后台线程边读边收 ——
/// 先等退出再 readDataToEndOfFile 会与写满管道缓冲（macOS 16–64KB）的子进程互等：
/// 参数多的插件（CLAP 上限 1024 条）JSON 轻松超过缓冲，被误报成「探测超时」。
private func runProbeProcess(args: [String]) -> (obj: [String: Any]?, status: Int32, timedOut: Bool) {
    let exe = CommandLine.arguments[0]
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: exe)
    proc.arguments = ["plugin-probe"] + args
    let pipe = Pipe()
    proc.standardOutput = pipe
    proc.standardError = Pipe()
    do {
        try proc.run()
    } catch {
        return (nil, -1, false)
    }
    let sem = DispatchSemaphore(value: 0)
    let box = NSMutableData()
    DispatchQueue.global().async {
        box.append(pipe.fileHandleForReading.readDataToEndOfFile()) // 到 EOF（子进程退出/关管道）
        sem.signal()
    }
    let deadline = Date().addingTimeInterval(20) // 个别插件实例化极慢
    while proc.isRunning && Date() < deadline { Thread.sleep(forTimeInterval: 0.05) }
    var timedOut = false
    if proc.isRunning {
        timedOut = true
        proc.terminate() // SIGTERM；挂死的插件可能不理会
        let killAt = Date().addingTimeInterval(2)
        while proc.isRunning && Date() < killAt { Thread.sleep(forTimeInterval: 0.05) }
        if proc.isRunning { kill(proc.processIdentifier, SIGKILL) }
        proc.waitUntilExit() // 收尸，不留僵尸
    }
    _ = sem.wait(timeout: .now() + 2) // 读线程随 EOF 收尾
    let obj = (try? JSONSerialization.jsonObject(with: box as Data)) as? [String: Any]
    return (obj, proc.isRunning ? -1 : proc.terminationStatus, timedOut)
}

/// 子进程探测：崩溃/超时按错误记录。
private func probeInSubprocess(args: [String]) -> [[String: Any]] {
    let desc = args.joined(separator: " ")
    let r = runProbeProcess(args: args)
    if r.timedOut { return [["error": "探测超时（20s）: \(desc)"]] }
    guard let obj = r.obj, let plugins = obj["plugins"] as? [[String: Any]] else {
        return [["error": "探测进程退出 code=\(r.status)（崩溃或不兼容）: \(desc)"]]
    }
    return plugins
}

/// AU 组件枚举（本进程即可 —— 组件管理器查询本身不执行插件代码）；
/// 实例化探测（参数表/端口）逐条经 plugin-probe 子进程隔离。
private func scanAudioUnits() -> [[String: Any]] {
    var out: [[String: Any]] = []
    for type in [kAudioUnitType_Effect, kAudioUnitType_MusicEffect] {
        var query = AudioComponentDescription(
            componentType: type, componentSubType: 0, componentManufacturer: 0,
            componentFlags: 0, componentFlagsMask: 0)
        var comp = AudioComponentFindNext(nil, &query)
        while let c = comp {
            var d = AudioComponentDescription()
            var nameCF: Unmanaged<CFString>?
            if AudioComponentGetDescription(c, &d) == noErr,
               AudioComponentCopyName(c, &nameCF) == noErr,
               let name = nameCF?.takeUnretainedValue() as String?,
               !name.contains("AUNetSend") { // 网络发送类无意义且易挂
                out.append(contentsOf: probeInSubprocess(args: [
                    "--au", fourCCString(d.componentType), fourCCString(d.componentSubType), fourCCString(d.componentManufacturer), "--params",
                ]))
            }
            comp = AudioComponentFindNext(c, &query)
        }
    }
    return out
}

/// plugin-probe：单插件原地探测（被 plugin-scan spawn；崩溃只影响本进程）。
/// 用法：plugin-probe <path.clap> [--params] | --au <type> <subtype> <manuf> |
///       --lv2 <bundle> [uri] | --vst3 <bundle> [cid] | --vst3-enum <bundle>
func runPluginProbe(args: [String]) -> Never {
    let flags = args.filter { $0.hasPrefix("--") }
    let positional = args.filter { !$0.hasPrefix("--") }
    let withParams = flags.contains("--params")
    if flags.contains("--vst3-enum"), positional.count >= 1 {
        // 只做工厂类枚举（dlopen + bundleEntry 在本子进程执行 —— 初始化即崩不连坐扫描）
        var classes: [String] = []
        if let lib = try? Vst3Library.open(bundlePath: positional[0]) {
            classes = vst3EnumerateClasses(factory: lib.factory).map { meta in
                meta.cid.map { String(format: "%02x", $0) }.joined()
            }
        }
        if let data = try? JSONSerialization.data(withJSONObject: ["classes": classes]) {
            FileHandle.standardOutput.write(data)
        }
        FileHandle.standardOutput.write("\n".data(using: .utf8)!)
        exit(0)
    }
    var plugins: [[String: Any]] = []
    if flags.contains("--au"), positional.count >= 3 {
        plugins = AuProbe.probeComponent(type: positional[0], subType: positional[1], manufacturer: positional[2], withParams: withParams)
    } else if flags.contains("--lv2"), positional.count >= 1 {
        plugins = Lv2Probe.probeBundle(path: positional[0], uri: positional.count > 1 ? positional[1] : nil, withParams: withParams)
    } else if flags.contains("--vst3"), positional.count >= 1 {
        plugins = Vst3Probe.probeBundle(path: positional[0], cidHex: positional.count > 1 ? positional[1] : nil, withParams: withParams)
    } else if positional.count >= 1 {
        plugins = ClapProbe.probeBundle(path: positional[0], withParams: withParams)
    }
    if let data = try? JSONSerialization.data(withJSONObject: ["plugins": plugins]) {
        FileHandle.standardOutput.write(data)
    }
    FileHandle.standardOutput.write("\n".data(using: .utf8)!)
    exit(0)
}

// MARK: - CoreError（与各宿主共用的轻量错误）

enum CoreError: Error, LocalizedError {
    case plugin(String)
    var errorDescription: String? {
        switch self {
        case .plugin(let msg): return msg
        }
    }
}

/// OSType → 显示用 4CC 字符串（'aufx' → "aufx"）。
func fourCCString(_ v: OSType) -> String {
    let bytes = [UInt8((v >> 24) & 0xff), UInt8((v >> 16) & 0xff), UInt8((v >> 8) & 0xff), UInt8(v & 0xff)]
    return String(bytes: bytes, encoding: .macOSRoman) ?? String(v)
}

/// 显示用 4CC 字符串 → OSType（"aufx" → 'aufx'）；非法长度返回 0。
func fourCCValue(_ s: String) -> OSType {
    let b = Array(s.utf8)
    guard b.count == 4 else { return 0 }
    return (OSType(b[0]) << 24) | (OSType(b[1]) << 16) | (OSType(b[2]) << 8) | OSType(b[3])
}
