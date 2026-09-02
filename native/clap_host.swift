// CLAP 插件宿主 —— sonicanvas 图内第三方 DSP 节点的运行时。
// 设计要点（详见 architecture.md §插件系统）：
//   · 纯 C ABI：dlopen(.clap) → clap_entry → plugin-factory → create/init/activate/process。
//   · 图执行线程（IOProc/兜底线程）持锁串行调用 process()；实例创建在控制线程
//     （stdin handle 线程 = CLAP 语义 main thread，thread-check 据此实现）。
//   · 参数写入走 CLAP 事件（clap_event_param_value 经 process() in_events 递送）——
//     clap_plugin_params 没有 set_value；控制线程入 pending 队列，音频线程每拍排空。
//   · 实例生命周期由 PluginInstanceCache 管理：mix.set 重编译时按节点键采纳复用
//     （参数 diff 入队，不打断音频），弃用实例延迟 1s 拆除（音频线程宽限）。
//   · 扫描/探测在独立子进程（sc-audio plugin-probe/plugin-scan）执行 —— 第三方插件
//     崩溃只损失扫描结果，不影响常驻核。
// 许可：CLAP 头文件 MIT（Alexandre BIQUE 等），vendor 于 native/clap/。

import AppKit
import CLAP
import Foundation


/// C 固定 char 数组（Swift 导入为 tuple）→ String（0 截断）。
private func fixedCStr<T>(_ tuple: T) -> String {
    withUnsafeBytes(of: tuple) { buf in
        guard let base = buf.baseAddress else { return "" }
        let ptr = base.assumingMemoryBound(to: CChar.self)
        return String(cString: ptr)
    }
}

// MARK: - 稳定 C 字符串（host 结构的 name/vendor 等字段指向进程生命周期内存）

private func stableCStr(_ s: String) -> UnsafeMutablePointer<CChar> {
    guard let p = strdup(s) else { fatalError("strdup") }
    return p
}

private let kHostName = stableCStr("sonicanvas")
private let kHostVendor = stableCStr("sonicanvas")
private let kHostURL = stableCStr("https://github.com/sonicanvas")
private let kHostVersion = stableCStr("1.0")

// MARK: - host 回调与宿主扩展（@convention(c) 闭包不能捕获上下文 → 经 host_data 取回）

/// host_data 指向的宿主侧上下文（Unmanaged 持引用）。
final class ClapHostCtx {
    weak var instance: ClapInstance?
    var mainThread: pthread_t? // 创建实例的线程（stdin handle 线程）= CLAP main thread
    var logs: ((String) -> Void)?
}

private func ctxFromHost(_ host: UnsafePointer<clap_host>?) -> ClapHostCtx? {
    guard let host, let raw = host.pointee.host_data else { return nil }
    return Unmanaged<ClapHostCtx>.fromOpaque(raw).takeUnretainedValue()
}

// 宿主扩展单例（get_extension 返回的指针必须稳定）
private func makeExt<T>(_ value: T) -> UnsafeMutablePointer<T> {
    let p = UnsafeMutablePointer<T>.allocate(capacity: 1)
    p.initialize(to: value)
    return p
}

private let extLog: UnsafeMutablePointer<clap_host_log> = makeExt({
    var e = clap_host_log()
    e.log = { host, severity, msg in
        let text = msg.map { String(cString: $0) } ?? "?"
        let tags = ["debug", "info", "warn", "error", "fatal", "host-misbehaving", "plugin-misbehaving"]
        let tag = tags[max(0, min(Int(severity), tags.count - 1))]
        ctxFromHost(host)?.logs?("[clap:\(tag)] \(text)")
    }
    return e
}())

private let extState: UnsafeMutablePointer<clap_host_state> = makeExt({
    var e = clap_host_state()
    e.mark_dirty = { _ in } // 状态不落盘（v1）
    return e
}())

private let extParams: UnsafeMutablePointer<clap_host_params> = makeExt({
    var e = clap_host_params()
    e.rescan = { _, _ in } // 参数集静态（不支持重扫）
    e.clear = { _, _, _ in }
    e.request_flush = { _ in }
    return e
}())

private let extThreadCheck: UnsafeMutablePointer<clap_host_thread_check> = makeExt({
    var e = clap_host_thread_check()
    e.is_main_thread = { host in
        // 双主线程语义：实例化/参数走 stdin 控制线程（创建线程），原生编辑器走 AppKit
        // 主线程（NSWindow 只能在这）。两者都按 CLAP main-thread 对待 —— 控制面单线程
        // 且编辑器操作经主队列串行，插件侧可见的并发与单主线程宿主一致。
        if Thread.isMainThread { return true }
        guard let ctx = ctxFromHost(host), let mt = ctx.mainThread else { return false }
        return pthread_equal(mt, pthread_self()) != 0
    }
    e.is_audio_thread = { host in
        // 图执行由 driveLock 串行；drivingNow 标志由 ClapInstance.processBlock 维护
        guard let ctx = ctxFromHost(host), let inst = ctx.instance else { return false }
        return inst.drivingNow
    }
    return e
}())

private let extLatency: UnsafeMutablePointer<clap_host_latency> = makeExt({
    var e = clap_host_latency()
    e.changed = { _ in }
    return e
}())

private let extHostGui: UnsafeMutablePointer<clap_host_gui> = makeExt({
    var e = clap_host_gui()
    e.resize_hints_changed = { _ in }
    e.request_resize = { host, w, h in
        // 插件请求改编辑器尺寸（JUCE 打开时常按真实内容尺寸来一发）：主线程改窗口
        guard let inst = ctxFromHost(host)?.instance else { return false }
        DispatchQueue.main.async { PluginGuiManager.shared.requestResize(instance: inst, width: Int(w), height: Int(h)) }
        return true
    }
    e.request_show = { _ in false } // 显隐由 sonicanvas 卡片按钮驱动，不受插件驱动
    e.request_hide = { _ in false }
    e.closed = { _, _ in } // 浮动窗模式未启用（恒嵌入）
    return e
}())

// MARK: - 参数事件列表（in_events 的实体：宿主→插件的参数变更）

/// 固定容量事件存储（64B 通用槽：param_value 40B / note 32B 都装得下，槽首恒为
/// clap_event_header —— get 回调按 header 返回，插件按 type 消费）。
/// 音频线程每拍排空 pending 队列写入，process() 消费后清零。
final class ParamEventList {
    static let slotSize = 64
    let storage: UnsafeMutableRawPointer
    let capacity: Int
    var count = 0
    private var boxOpaque: UnsafeRawPointer?

    init(capacity: Int) {
        self.capacity = capacity
        storage = UnsafeMutableRawPointer.allocate(byteCount: capacity * Self.slotSize, alignment: 8)
        memset(storage, 0, capacity * Self.slotSize)
    }

    func slot(_ i: Int) -> UnsafeMutableRawPointer { storage + i * Self.slotSize }

    /// 音频线程：追加一条事件（塞不下丢弃 —— 容量按拍清空，正常永远不满）。
    func push<T>(_ event: T) {
        guard count < capacity, MemoryLayout<T>.size <= Self.slotSize else { return }
        withUnsafeBytes(of: event) { raw in
            slot(count).copyMemory(from: raw.baseAddress!, byteCount: raw.count)
        }
        count += 1
    }

    /// 供 clap_input_events.ctx 使用（首次取用时创建 box；weak 回指避免环）。
    var ctxPointer: UnsafeMutableRawPointer {
        if boxOpaque == nil {
            boxOpaque = UnsafeRawPointer(Unmanaged.passRetained(ParamEventListBox(list: self)).toOpaque())
        }
        return UnsafeMutableRawPointer(mutating: boxOpaque!)
    }

    deinit {
        storage.deallocate()
        if let op = boxOpaque {
            Unmanaged<ParamEventListBox>.fromOpaque(op).release()
        }
    }
}

private final class ParamEventListBox {
    weak var list: ParamEventList?
    init(list: ParamEventList) { self.list = list }
}

private func paramListFromCtx(_ ctx: UnsafeMutableRawPointer?) -> ParamEventList? {
    guard let ctx else { return nil }
    return Unmanaged<ParamEventListBox>.fromOpaque(ctx).takeUnretainedValue().list
}

// MARK: - 库句柄（dlopen 缓存；进程生命周期不 dlclose —— 与多数 DAW 一致，规避拆库竞态）

final class ClapLibrary {
    static let lock = NSLock()
    static var cache: [String: ClapLibrary] = [:]

    let path: String
    private let handle: UnsafeMutableRawPointer
    let pluginEntry: UnsafeMutablePointer<clap_plugin_entry>
    var initialized = false // entry.init 已调用（懒：首个实例创建时）

    static func open(path: String) throws -> ClapLibrary {
        let real = (try? FileManager.default.destinationOfSymbolicLink(atPath: path)) ?? path
        let key = URL(fileURLWithPath: real).resolvingSymlinksInPath().path
        lock.lock()
        if let lib = cache[key] { lock.unlock(); return lib }
        lock.unlock()
        // macOS .clap bundle：优先内层二进制（Contents/MacOS/*；DPF 系 bundle 无 Info.plist）
        var h: UnsafeMutableRawPointer? = nil
        if let bin = bundleBinary(path: path) { h = dlopen(bin, RTLD_NOW | RTLD_LOCAL) }
        if h == nil { h = dlopen(path, RTLD_NOW | RTLD_LOCAL) }
        guard let handle = h else {
            throw CoreError.plugin("dlopen 失败: \(String(cString: dlerror()))")
        }
        guard let sym = dlsym(handle, "clap_entry") else {
            dlclose(handle)
            throw CoreError.plugin("缺少 clap_entry 符号（不是 CLAP 插件）")
        }
        let entryPtr = sym.assumingMemoryBound(to: clap_plugin_entry.self)
        let v = entryPtr.pointee.clap_version
        guard v.major == 1 else { // 1.x ABI 稳定；0.x 开发期不兼容
            throw CoreError.plugin("CLAP ABI 主版本 \(v.major) 不受支持（宿主为 1.x）")
        }
        let lib = ClapLibrary(path: key, handle: handle, pluginEntry: entryPtr)
        lock.lock(); cache[key] = lib; lock.unlock()
        return lib
    }

    private init(path: String, handle: UnsafeMutableRawPointer, pluginEntry: UnsafeMutablePointer<clap_plugin_entry>) {
        self.path = path
        self.handle = handle
        self.pluginEntry = pluginEntry
    }

    /// entry.init（懒执行一次）。true = 可创建实例。
    func ensureInit() throws {
        guard !initialized else { return }
        guard pluginEntry.pointee.`init`(path) else {
            throw CoreError.plugin("clap_entry.init() 失败")
        }
        initialized = true
    }

    func deinitEntry() {
        guard initialized else { return }
        initialized = false
        pluginEntry.pointee.`deinit`()
    }

    /// 工厂内全部插件描述符。
    func descriptors() throws -> [UnsafePointer<clap_plugin_descriptor>] {
        try ensureInit()
        guard let facRaw = pluginEntry.pointee.get_factory("clap.plugin-factory") else {
            throw CoreError.plugin("缺少 clap.plugin-factory")
        }
        let fac = facRaw.assumingMemoryBound(to: clap_plugin_factory.self)
        let n = fac.pointee.get_plugin_count(fac)
        var out: [UnsafePointer<clap_plugin_descriptor>] = []
        for i in 0..<n {
            guard let d = fac.pointee.get_plugin_descriptor(fac, i) else { continue }
            out.append(d)
        }
        return out
    }
}

/// macOS CLAP bundle 内的二进制路径（Contents/MacOS/*）；非 bundle 返回 nil。
func bundleBinary(path: String) -> String? {
    var isDir: ObjCBool = false
    guard FileManager.default.fileExists(atPath: path, isDirectory: &isDir), isDir.boolValue else { return nil }
    let macosDir = URL(fileURLWithPath: path).appendingPathComponent("Contents/MacOS")
    guard let items = try? FileManager.default.contentsOfDirectory(atPath: macosDir.path), let first = items.first else { return nil }
    return macosDir.appendingPathComponent(first).path
}

// MARK: - 插件实例

let kClapMaxFrames = 8192 // activate 上限；driveMix 单次帧数超过时分块
private let kParamEventCap = 256

final class ClapInstance: @unchecked Sendable {
    let lib: ClapLibrary
    let pluginID: String
    let pluginName: String
    let identity: String // "clap|<path>#<id>"（跨 mix.set 采纳复用时比对）
    private var plugin: UnsafePointer<clap_plugin>?
    private let hostStorage: UnsafeMutablePointer<clap_host>

    // 端口（主输入/输出端口声道数；实例以插件自报为准）
    let inChannels: Int
    let outChannels: Int
    /** 每个音频端口的声道数（index 0 = 主端口，承载图音频；其余端口补静音）。 */
    let inPortChannels: [Int]
    let outPortChannels: [Int]
    let latency: Int

    // 参数影子（当前值；采纳复用时 diff）+ 待递送事件（控制线程写，音频线程排空）
    private var paramValues: [UInt32: Double] = [:]
    private var paramMeta: [UInt32: (min: Double, max: Double)] = [:]
    private var pendingParams: [(id: UInt32, value: Double)] = []
    private let paramLock = NSLock()
    // 待递送音符（MIDI/键盘线程写，音频线程 swap 排空 —— 零稳态分配）
    private var pendingNotes: [(status: UInt8, data1: UInt8, data2: UInt8)] = []
    private var noteScratch: [(status: UInt8, data1: UInt8, data2: UInt8)] = []
    let acceptsNotesFlag: Bool // clap.note-ports 有输入端口（合成器/采样器）

    // 音频线程 scratch（手工分配：每端口每声道平面缓冲 + 按端口的 clap_audio_buffer 数组）
    private let scratchIn: UnsafeMutablePointer<Float32>
    private let scratchOut: UnsafeMutablePointer<Float32>
    private let abInArr: UnsafeMutablePointer<clap_audio_buffer>
    private let abOutArr: UnsafeMutablePointer<clap_audio_buffer>
    private let paramEvents: ParamEventList
    private let inEvents: UnsafeMutablePointer<clap_input_events>
    private let outEvents: UnsafeMutablePointer<clap_output_events>
    private var steadyTime: Int64 = 0
    var drivingNow = false // thread-check: is_audio_thread
    private var processingStarted = false
    private var guiActive = false // 原生编辑器已 create（主线程读写）
    var lastError: String?

    init(lib: ClapLibrary, descriptor: UnsafePointer<clap_plugin_descriptor>, log: ((String) -> Void)? = nil) throws {
        self.lib = lib
        self.pluginID = descriptor.pointee.id.map { String(cString: $0) } ?? "?"
        self.pluginName = descriptor.pointee.name.map { String(cString: $0) } ?? pluginID
        self.identity = pluginIdentity(format: "clap", path: lib.path, pluginID: self.pluginID)
        try lib.ensureInit()

        let ctx = ClapHostCtx()
        ctx.mainThread = pthread_self()
        ctx.logs = log ?? { FileHandle.standardError.write(($0 + "\n").data(using: .utf8)!) }
        let ctxOpaque = Unmanaged.passRetained(ctx).toOpaque()

        // host 结构（实例持有；host_data = ctx）
        let hp = UnsafeMutablePointer<clap_host>.allocate(capacity: 1)
        var host = clap_host()
        host.clap_version = clap_version_t(major: 1, minor: 2, revision: 0)
        host.host_data = ctxOpaque
        host.name = UnsafePointer(kHostName)
        host.vendor = UnsafePointer(kHostVendor)
        host.url = UnsafePointer(kHostURL)
        host.version = UnsafePointer(kHostVersion)
        host.request_restart = { _ in }
        host.request_process = { _ in }
        host.request_callback = { _ in }
        host.get_extension = { host, name in
            guard let name else { return nil }
            switch String(cString: name) {
            case "clap.log": return UnsafeRawPointer(extLog)
            case "clap.state": return UnsafeRawPointer(extState)
            case "clap.params": return UnsafeRawPointer(extParams)
            case "clap.thread-check": return UnsafeRawPointer(extThreadCheck)
            case "clap.latency": return UnsafeRawPointer(extLatency)
            case "clap.gui": return UnsafeRawPointer(extHostGui)
            default: return nil // timer/posix-fd/thread-pool 等可选扩展：宿主不提供
            }
        }
        hp.initialize(to: host)
        self.hostStorage = hp

        // 创建 + init
        guard let facRaw = lib.pluginEntry.pointee.get_factory("clap.plugin-factory") else {
            throw CoreError.plugin("缺少 plugin-factory")
        }
        let fac = facRaw.assumingMemoryBound(to: clap_plugin_factory.self)
        guard let p = fac.pointee.create_plugin(fac, UnsafePointer(hp), descriptor.pointee.id) else {
            throw CoreError.plugin("create_plugin 失败")
        }
        self.plugin = p
        guard p.pointee.`init`(p) else {
            p.pointee.destroy(p)
            self.plugin = nil
            throw CoreError.plugin("plugin.init() 失败")
        }

        // 端口：主输入/输出端口声道数 + 端口数（process 的 audio_inputs_count 是
        // **端口数**而非声道数 —— DPF 等框架按端口数索引 buffer 数组，多报会越界读栈）
        var inCh = 2, outCh = 2
        var nInPorts = 1, nOutPorts = 1
        var inPortChans = [2], outPortChans = [2]
        if let apRaw = p.pointee.get_extension(p, "clap.audio-ports") {
            let ap = apRaw.assumingMemoryBound(to: clap_plugin_audio_ports.self)
            var info = clap_audio_port_info_t()
            let nIn = ap.pointee.count(p, true)
            inCh = 0
            inPortChans = []
            for i in 0..<nIn where ap.pointee.get(p, i, true, &info) {
                inPortChans.append(Int(info.channel_count))
                if inCh == 0 && info.flags & UInt32(CLAP_AUDIO_PORT_IS_MAIN) != 0 { inCh = Int(info.channel_count) }
            }
            if nIn > 0, inCh == 0 { inCh = inPortChans.first ?? 2 }
            if nIn == 0 { inCh = 0; inPortChans = [] }
            nInPorts = max(1, inPortChans.count)

            let nOut = ap.pointee.count(p, false)
            var foundOut = false
            outPortChans = []
            for i in 0..<nOut where ap.pointee.get(p, i, false, &info) {
                outPortChans.append(Int(info.channel_count))
                if !foundOut && info.flags & UInt32(CLAP_AUDIO_PORT_IS_MAIN) != 0 { outCh = Int(info.channel_count); foundOut = true }
            }
            if nOut > 0, !foundOut { outCh = outPortChans.first ?? 2 }
            if nOut == 0 { outCh = 0; outPortChans = [] }
            nOutPorts = max(1, outPortChans.count)
        }
        guard inPortChans.reduce(0, +) <= 64, outPortChans.reduce(0, +) <= 64,
              inPortChans.count <= 8, outPortChans.count <= 8 else {
            p.pointee.destroy(p)
            self.plugin = nil
            throw CoreError.plugin("音频端口数/声道数超限（>8 端口或 >64 声道）")
        }
        self.inChannels = inCh
        self.outChannels = outCh
        self.inPortChannels = inPortChans.isEmpty ? [2] : inPortChans
        self.outPortChannels = outPortChans.isEmpty ? [2] : outPortChans

        // 乐器能力：note-ports 有输入端口（合成器/采样器 —— MIDI 连线可接入）
        var notesIn = false
        if let npRaw = p.pointee.get_extension(p, "clap.note-ports") {
            let np = npRaw.assumingMemoryBound(to: clap_plugin_note_ports.self)
            notesIn = np.pointee.count(p, true) > 0
        }
        self.acceptsNotesFlag = notesIn

        // 激活（48k 图采样率；[1, 8192] 帧区间覆盖 IOProc 与兜底线程）
        guard p.pointee.activate(p, 48000, 64, UInt32(kClapMaxFrames)) else {
            throw CoreError.plugin("activate(48000) 失败")
        }

        // 参数元数据 + 影子初值
        if let prRaw = p.pointee.get_extension(p, "clap.params") {
            let pr = prRaw.assumingMemoryBound(to: clap_plugin_params.self)
            let n = pr.pointee.count(p)
            for i in 0..<n {
                var info = clap_param_info_t()
                guard pr.pointee.get_info(p, i, &info) else { continue }
                var v = info.default_value
                _ = pr.pointee.get_value(p, info.id, &v)
                paramValues[info.id] = v
                paramMeta[info.id] = (info.min_value, info.max_value)
            }
        }

        // 延迟报告（activate 后有效）
        var lat = 0
        if let laRaw = p.pointee.get_extension(p, "clap.latency") {
            let la = laRaw.assumingMemoryBound(to: clap_plugin_latency.self)
            lat = Int(la.pointee.get(p))
        }
        self.latency = lat

        // scratch：每端口每声道 maxFrames 平面存储 + 按端口的 buffer 描述数组
        let totalIn = max(1, inPortChannels.reduce(0, +))
        let totalOut = max(1, outPortChannels.reduce(0, +))
        scratchIn = UnsafeMutablePointer<Float32>.allocate(capacity: totalIn * kClapMaxFrames)
        scratchOut = UnsafeMutablePointer<Float32>.allocate(capacity: totalOut * kClapMaxFrames)
        scratchIn.initialize(repeating: 0, count: totalIn * kClapMaxFrames)
        scratchOut.initialize(repeating: 0, count: totalOut * kClapMaxFrames)
        abInArr = UnsafeMutablePointer<clap_audio_buffer>.allocate(capacity: inPortChannels.count)
        abOutArr = UnsafeMutablePointer<clap_audio_buffer>.allocate(capacity: outPortChannels.count)
        var off = 0
        for (pi, nch) in inPortChannels.enumerated() {
            var ab = clap_audio_buffer()
            ab.data32 = UnsafeMutablePointer<UnsafeMutablePointer<Float32>?>.allocate(capacity: max(1, nch))
            for c in 0..<max(1, nch) { ab.data32![c] = scratchIn + (off + c) * kClapMaxFrames }
            ab.channel_count = UInt32(nch)
            ab.constant_mask = 0
            abInArr[pi] = ab
            off += nch
        }
        off = 0
        for (pi, nch) in outPortChannels.enumerated() {
            var ab = clap_audio_buffer()
            ab.data32 = UnsafeMutablePointer<UnsafeMutablePointer<Float32>?>.allocate(capacity: max(1, nch))
            for c in 0..<max(1, nch) { ab.data32![c] = scratchOut + (off + c) * kClapMaxFrames }
            ab.channel_count = UInt32(nch)
            ab.constant_mask = 0
            abOutArr[pi] = ab
            off += nch
        }

        // 参数事件列表（in_events 实体）+ 输出事件黑洞
        paramEvents = ParamEventList(capacity: kParamEventCap)
        let ie = UnsafeMutablePointer<clap_input_events>.allocate(capacity: 1)
        var iev = clap_input_events()
        iev.ctx = paramEvents.ctxPointer
        iev.size = { list in
            guard let list, let pl = paramListFromCtx(list.pointee.ctx) else { return 0 }
            return UInt32(pl.count)
        }
        iev.get = { list, index in
            guard let list, let pl = paramListFromCtx(list.pointee.ctx), Int(index) < pl.count else { return nil }
            return UnsafeRawPointer(pl.slot(Int(index))).assumingMemoryBound(to: clap_event_header.self)
        }
        ie.initialize(to: iev)
        inEvents = ie
        let oe = UnsafeMutablePointer<clap_output_events>.allocate(capacity: 1)
        var oev = clap_output_events()
        oev.ctx = nil
        oev.try_push = { _, _ in true } // 接受并丢弃（宿主不消费输出事件）
        oe.initialize(to: oev)
        outEvents = oe

        // 注：不调 reset()（[audio-thread] 语义，控制线程调用违反线程契约 —— 参照宿主实测不需要）。
        // start_processing 同为 [audio-thread] —— 延迟到首次 processBlock（音频线程）懒调用，
        // 否则 JUCE 系插件 thread-check 告警 host-misbehaving（实测 Airwindows Consolidated）。
        ctx.instance = self // thread-check 回指（stored props 就绪后）
    }

    deinit {
        if let p = plugin {
            p.pointee.stop_processing(p)
            p.pointee.deactivate(p)
            p.pointee.destroy(p)
        }
        scratchIn.deallocate()
        scratchOut.deallocate()
        for pi in 0..<inPortChannels.count { abInArr[pi].data32?.deallocate() }
        for pi in 0..<outPortChannels.count { abOutArr[pi].data32?.deallocate() }
        abInArr.deallocate()
        abOutArr.deallocate()
        inEvents.deinitialize(count: 1)
        inEvents.deallocate()
        outEvents.deinitialize(count: 1)
        outEvents.deallocate()
        if let raw = hostStorage.pointee.host_data {
            hostStorage.deinitialize(count: 1)
            hostStorage.deallocate()
            Unmanaged<ClapHostCtx>.fromOpaque(raw).release()
        }
    }

    /// 控制线程：参数变更入队（音频线程 process() 事件递送；CLAP 无 set_value）。
    func queueParams(_ values: [UInt32: Double]) {
        paramLock.lock()
        for (id, v) in values.sorted(by: { $0.key < $1.key }) {
            let clamped: Double
            if let m = paramMeta[id] { clamped = min(max(v, m.min), m.max) } else { clamped = v }
            if paramValues[id] == clamped { continue }
            paramValues[id] = clamped
            pendingParams.append((id, clamped))
        }
        paramLock.unlock()
    }

    /// 当前参数值（诊断/持久化回读）。
    func paramValue(_ id: UInt32) -> Double? {
        paramLock.lock(); defer { paramLock.unlock() }
        return paramValues[id]
    }

    /// 音频线程：排空 pending 参数为事件（每拍调用，process 前）。
    private func drainParams() {
        paramLock.lock()
        guard !pendingParams.isEmpty else { paramLock.unlock(); return }
        let batch = pendingParams
        pendingParams.removeAll(keepingCapacity: true)
        paramLock.unlock()
        for ev in batch {
            var e = clap_event_param_value()
            e.header.size = UInt32(MemoryLayout<clap_event_param_value>.size)
            e.header.time = 0
            e.header.space_id = UInt16(CLAP_CORE_EVENT_SPACE_ID)
            e.header.type = UInt16(CLAP_EVENT_PARAM_VALUE)
            e.header.flags = UInt32(CLAP_EVENT_IS_LIVE.rawValue)
            e.param_id = ev.id
            e.cookie = nil
            e.note_id = -1
            e.port_index = -1
            e.channel = -1
            e.key = -1
            e.value = ev.value
            paramEvents.push(e)
        }
    }

    /// 音频线程：排空 pending 音符（键盘/硬件 MIDI）为 CLAP note 事件。双缓冲 swap ——
    /// 弹奏是热路径，锁内取走再清空的 CoW 会让音频线程每拍 malloc。
    private func drainNotes() {
        paramLock.lock()
        guard !pendingNotes.isEmpty else { paramLock.unlock(); return }
        swap(&pendingNotes, &noteScratch)
        paramLock.unlock()
        for ev in noteScratch {
            let kind = ev.status & 0xF0
            if kind == 0x90 || kind == 0x80 {
                // 音符开/关：CLAP note 事件（voice 语义比 raw MIDI 更好）
                var e = clap_event_note()
                e.header.size = UInt32(MemoryLayout<clap_event_note>.size)
                e.header.time = 0
                e.header.space_id = UInt16(CLAP_CORE_EVENT_SPACE_ID)
                e.header.type = UInt16((kind == 0x90 && ev.data2 > 0) ? CLAP_EVENT_NOTE_ON : CLAP_EVENT_NOTE_OFF)
                e.header.flags = UInt32(CLAP_EVENT_IS_LIVE.rawValue)
                e.note_id = -1
                e.port_index = 0 // 主音符端口（-1 通配符部分插件不认）
                e.channel = Int16(ev.status & 0x0F)
                e.key = Int16(ev.data1)
                e.velocity = Double(ev.data2) / 127.0
                paramEvents.push(e)
            } else {
                // CC / 弯音 / 触后 / program change：raw MIDI 事件（Surge/Vital 等在
                // note 端口收 CLAP_EVENT_MIDI —— 延音踏板、mod wheel、弯音全走这里）
                var e = clap_event_midi()
                e.header.size = UInt32(MemoryLayout<clap_event_midi>.size)
                e.header.time = 0
                e.header.space_id = UInt16(CLAP_CORE_EVENT_SPACE_ID)
                e.header.type = UInt16(CLAP_EVENT_MIDI)
                e.header.flags = UInt32(CLAP_EVENT_IS_LIVE.rawValue)
                e.port_index = 0
                e.data = (ev.status, ev.data1, ev.data2)
                paramEvents.push(e)
            }
        }
        noteScratch.removeAll(keepingCapacity: true)
    }

    /// 音频线程：交错缓冲 → 主端口平面 → plugin.process → 交错（含后增益）。
    /// audio_inputs/outputs_count = 端口数（非声道数！）；主端口（index 0）承载图音频，
    /// 其余端口保持静音 scratch。失败时直通并记错。
    func processBlock(inBuf: UnsafePointer<Float32>?, inCh: Int, outBuf: UnsafeMutablePointer<Float32>, outCh: Int, frames: Int, gain: Float32) {
        guard let p = plugin else {
            bypassCopy(inBuf, inCh, outBuf, outCh, frames, gain)
            return
        }
        drivingNow = true
        defer { drivingNow = false }
        if !processingStarted, let p = plugin {
            processingStarted = p.pointee.start_processing(p) // [audio-thread]：首次进音频线程时调用
        }
        drainParams()
        drainNotes()
        if getenv("WW_CLAP_DEBUG") != nil {
            FileHandle.standardError.write("[clap] processBlock frames=\(frames) in=\(inCh) out=\(outCh)\n".data(using: .utf8)!)
        }

        var offset = 0
        while offset < frames {
            let n = min(frames - offset, kClapMaxFrames)
            let mainIn = inPortChannels[0]

            // 解交错进主端口平面 scratch（图声道 ↔ 主端口声道按序对齐，缺的补静音）
            for c in 0..<mainIn {
                let dst = scratchIn + c * kClapMaxFrames
                if let inBuf, c < inCh {
                    let src = inBuf + offset * inCh + c
                    for f in 0..<n { dst[f] = src[f * inCh] }
                } else {
                    for f in 0..<n { dst[f] = 0 }
                }
            }
            let totalOut = max(1, outPortChannels.reduce(0, +))
            memset(scratchOut, 0, MemoryLayout<Float32>.stride * totalOut * kClapMaxFrames)

            var proc = clap_process_t()
            proc.steady_time = steadyTime
            proc.frames_count = UInt32(n)
            proc.transport = nil
            proc.audio_inputs_count = UInt32(inPortChannels.count)
            proc.audio_outputs_count = UInt32(outPortChannels.count)
            proc.in_events = UnsafePointer(inEvents)
            proc.out_events = UnsafePointer(outEvents)
            proc.audio_inputs = UnsafePointer(abInArr)
            proc.audio_outputs = abOutArr

            let status = p.pointee.process(p, &proc)
            if getenv("WW_CLAP_DEBUG") != nil {
                FileHandle.standardError.write("[clap] process -> \(status)\n".data(using: .utf8)!)
            }
            if status == Int32(CLAP_PROCESS_ERROR) {
                lastError = "process() 返回错误"
            }
            steadyTime += Int64(n)
            paramEvents.count = 0 // 事件仅对本次 process 有效

            // 主端口平面 → 交错（后增益）
            let mainOut = outPortChannels[0]
            for c in 0..<mainOut where c < outCh {
                let src = scratchOut + c * kClapMaxFrames
                let dst = outBuf + offset * outCh + c
                for f in 0..<n { dst[f * outCh] = src[f] * gain }
            }
            if mainOut < outCh {
                for f in 0..<n { for c in mainOut..<outCh { (outBuf + (offset + f) * outCh + c).pointee = 0 } }
            }
            offset += n
        }
    }

    private func bypassCopy(_ inBuf: UnsafePointer<Float32>?, _ inCh: Int, _ outBuf: UnsafeMutablePointer<Float32>, _ outCh: Int, _ frames: Int, _ gain: Float32) {
        for f in 0..<frames {
            for c in 0..<outCh {
                let v: Float32 = (inBuf != nil && c < inCh) ? inBuf![f * inCh + c] * gain : 0
                outBuf[f * outCh + c] = v
            }
        }
    }
}

// MARK: - 实例缓存 / 扫描聚合：见 plugin_host.swift（多格式公共层）

extension ClapInstance: GraphPluginInstance {
    var acceptsNotes: Bool { acceptsNotesFlag }

    /// MIDI/键盘/控制线程：音符事件入队（音频线程 drainNotes 递送）。
    func queueNotes(_ events: [(status: UInt8, data1: UInt8, data2: UInt8)]) {
        guard acceptsNotesFlag else { return }
        paramLock.lock()
        pendingNotes.append(contentsOf: events)
        if pendingNotes.count > 512 { pendingNotes.removeFirst(pendingNotes.count - 512) } // 失控保护
        paramLock.unlock()
    }

    private static let kCocoaApi: UnsafePointer<CChar> = UnsafePointer(stableCStr("cocoa")) // CLAP_WINDOW_API_COCOA

    /// 主线程：clap.gui 扩展 → 嵌入式 Cocoa 视图。GUI 编辑直接作用于插件内部（可听），
    /// 无需宿主转发；request_resize 经 extHostGui → PluginGuiManager 改窗口。
    func createEditorView() -> NSView? {
        guard let p = plugin, !guiActive,
              let raw = p.pointee.get_extension(p, "clap.gui") else { return nil }
        let gui = raw.assumingMemoryBound(to: clap_plugin_gui.self)
        guard gui.pointee.is_api_supported(p, Self.kCocoaApi, false),
              gui.pointee.create(p, Self.kCocoaApi, false) else { return nil }
        var w: UInt32 = 0, h: UInt32 = 0
        if !gui.pointee.get_size(p, &w, &h) || w == 0 || h == 0 { w = 480; h = 320 }
        let view = NSView(frame: NSRect(x: 0, y: 0, width: Int(w), height: Int(h)))
        // clap_window{ api; union{cocoa=NSView*} } —— 匿名 union 的 Swift 导入名不稳定，按布局手拼（16B）
        let winBuf = UnsafeMutableRawPointer.allocate(byteCount: 16, alignment: 8)
        defer { winBuf.deallocate() }
        winBuf.storeBytes(of: Self.kCocoaApi, as: UnsafePointer<CChar>.self)
        (winBuf + 8).storeBytes(of: UnsafeMutableRawPointer(Unmanaged.passUnretained(view).toOpaque()),
                                as: UnsafeMutableRawPointer?.self)
        guard gui.pointee.set_parent(p, winBuf.assumingMemoryBound(to: clap_window.self)) else {
            gui.pointee.destroy(p)
            return nil
        }
        _ = gui.pointee.show(p)
        guiActive = true
        return view
    }

    func destroyEditorView() {
        guard guiActive else { return }
        guiActive = false
        guard let p = plugin, let raw = p.pointee.get_extension(p, "clap.gui") else { return }
        let gui = raw.assumingMemoryBound(to: clap_plugin_gui.self)
        _ = gui.pointee.hide(p)
        gui.pointee.destroy(p)
    }
}

// MARK: - 扫描 / 探测（子进程执行）

enum ClapProbe {
    /// 单 bundle 探测（运行在 plugin-probe 子进程内）：描述符 + 端口 + 参数 + 延迟。
    static func probeBundle(path: String, withParams: Bool) -> [[String: Any]] {
        var results: [[String: Any]] = []
        do {
            let lib = try ClapLibrary.open(path: path)
            let descs = try lib.descriptors()
            for d in descs {
                let id = d.pointee.id.map { String(cString: $0) } ?? "?"
                var entry: [String: Any] = [
                    "format": "clap",
                    "path": lib.path,
                    "id": id,
                    "name": d.pointee.name.map { String(cString: $0) } ?? id,
                    "vendor": d.pointee.vendor.map { String(cString: $0) } ?? "",
                    "version": d.pointee.version.map { String(cString: $0) } ?? "",
                    "description": d.pointee.description.map { String(cString: $0) } ?? "",
                ]
                var features: [String] = []
                var f = d.pointee.features
                while let cur = f, let s = cur.pointee {
                    features.append(String(cString: s))
                    f = cur + 1
                }
                entry["features"] = features
                if let inst = try? ClapInstance(lib: lib, descriptor: d) {
                    entry["inChannels"] = inst.inChannels
                    entry["outChannels"] = inst.outChannels
                    entry["latency"] = inst.latency
                    entry["notes"] = inst.acceptsNotesFlag // 乐器（note-ports 输入）：可接 MIDI 连线
                    if withParams {
                        entry["params"] = inst.paramSummary() ?? []
                    }
                } else {
                    entry["error"] = "实例化失败"
                }
                results.append(entry)
            }
        } catch {
            results.append(["path": path, "error": error.localizedDescription])
        }
        return results
    }
}

extension ClapInstance {
    /// 参数摘要（探测用；HIDDEN 之外全部，上限 1024 条）。
    func paramSummary() -> [[String: Any]]? {
        guard let p = plugin, let prRaw = p.pointee.get_extension(p, "clap.params") else { return nil }
        let pr = prRaw.assumingMemoryBound(to: clap_plugin_params.self)
        let n = min(pr.pointee.count(p), 1024)
        var out: [[String: Any]] = []
        for i in 0..<n {
            var info = clap_param_info_t()
            guard pr.pointee.get_info(p, i, &info) else { continue }
            if info.flags & UInt32(CLAP_PARAM_IS_HIDDEN) != 0 { continue }
            out.append([
                "id": UInt64(info.id),
                "name": fixedCStr(info.name).trimmingCharacters(in: .whitespaces),
                "module": fixedCStr(info.module).trimmingCharacters(in: .whitespaces),
                "min": info.min_value,
                "max": info.max_value,
                "default": info.default_value,
                "flags": UInt64(info.flags),
            ])
        }
        return out
    }
}

// plugin-scan / plugin-probe / 实例缓存：见 plugin_host.swift（多格式公共层）。
