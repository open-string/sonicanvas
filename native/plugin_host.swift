// 多格式插件宿主公共层 —— 图内第三方 DSP 节点与具体格式（CLAP/AU/LV2）之间的桥。
//   · GraphPluginInstance 协议：统一「交错缓冲进出 + 后增益」的处理签名与端口/延迟/参数
//     元数据；各格式宿主（clap_host/au_host/lv2_host）的实例类型遵从，MixNode 只见协议。
//   · PluginInstanceCache 按「节点键 + 格式身份」采纳复用：mix.set 重编译时同键同插件
//     采纳旧实例（参数 diff 生效，不打断混响尾），弃用实例延迟 1s 拆除（音频线程宽限）。
//   · 扫描聚合 runPluginScan：CLAP/LV2 目录文件探测 + AU 系统组件枚举，全部经
//     plugin-probe 子进程隔离（第三方插件崩溃只损失该条扫描结果）。

import AppKit
import AudioToolbox
import CoreMIDI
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
    /// 主线程：创建插件原生编辑器视图（nil = 该插件/格式无原生界面，GUI 只用简易卡片）。
    func createEditorView() -> NSView?
    /// 主线程：编辑器窗口已关（视图已摘出层级）—— 按格式拆 gui 资源。
    func destroyEditorView()
    /// 原生界面里的参数编辑回流（id, plain 值）：控制面据此持久化到节点 pluginParams，
    /// 简易卡片滑杆随之同步。目前 VST3 经 IComponentHandler 支持；CLAP/AU 的 GUI 编辑
    /// 直接作用于实例内部（可听），暂不回流。
    func setNativeParamEditSink(_ sink: ((UInt32, Double) -> Void)?)
    /// 乐器能力：实例可接收音符（CLAP note-ports 有输入端口 / AU aumu·aumf）。
    var acceptsNotes: Bool { get }
    /// 任意线程（CoreMIDI 接收线程 / 控制线程）：原始 MIDI 三字节事件入队，
    /// 音频线程随下一块递送（CLAP 事件 / AU MusicDeviceMIDIEvent）。
    func queueNotes(_ events: [(status: UInt8, data1: UInt8, data2: UInt8)])
}

extension GraphPluginInstance {
    func createEditorView() -> NSView? { nil }
    func destroyEditorView() {}
    func setNativeParamEditSink(_ sink: ((UInt32, Double) -> Void)?) {}
    var acceptsNotes: Bool { false }
    func queueNotes(_ events: [(status: UInt8, data1: UInt8, data2: UInt8)]) {}
}

/// 是否有图形会话（Aqua/WindowServer）：runCore 启动时探测。false = SSH/无头环境，
/// plugin.gui.open 直接报错、reconcile 不往主队列投递（主线程未跑 NSApp，投了也不排空）。
var pluginGuiAvailable = false

// MARK: - 原生编辑器窗口管理（全部主线程；nodeKey → 独立 NSWindow）

final class PluginGuiManager: NSObject, NSWindowDelegate {
    static let shared = PluginGuiManager()
    private var windows: [String: NSWindow] = [:]
    private var instances: [String: GraphPluginInstance] = [:]
    /// 窗口被用户/宿主关闭后回调（nodeKey）——CoreSession 据此发事件，GUI 按钮状态复位。
    var onClosed: ((String) -> Void)?

    /// 打开（已开则前置）。返回 false = 插件无原生界面。
    func open(nodeKey: String, instance: GraphPluginInstance, paramSink: ((UInt32, Double) -> Void)?) -> Bool {
        if let w = windows[nodeKey], instances[nodeKey] === instance {
            w.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            return true
        }
        close(nodeKey: nodeKey) // 同键旧窗（实例已换代）先拆
        guard let view = instance.createEditorView() else { return false }
        let size = NSSize(width: max(280, view.frame.width), height: max(120, view.frame.height))
        let win = NSWindow(contentRect: NSRect(origin: .zero, size: size),
                           styleMask: [.titled, .closable, .miniaturizable],
                           backing: .buffered, defer: false)
        win.title = instance.pluginName
        win.isReleasedWhenClosed = false // delegate 里手工拆（close() 后还要摘 contentView）
        win.contentView = view
        win.delegate = self
        win.center()
        windows[nodeKey] = win
        instances[nodeKey] = instance
        instance.setNativeParamEditSink(paramSink)
        win.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        return true
    }

    func close(nodeKey: String) {
        windows[nodeKey]?.close() // → windowWillClose 统一拆
    }

    /// 图调和后同步：节点已删/实例已换代（换插件）的窗口关掉。
    func sync(active: [String: GraphPluginInstance]) {
        for key in Array(windows.keys) where active[key] !== instances[key] {
            close(nodeKey: key)
        }
    }

    /// 插件请求的窗口尺寸变更（CLAP request_resize 等）：按实例定位窗口。
    func requestResize(instance: AnyObject, width: Int, height: Int) {
        guard let key = instances.first(where: { $0.value === instance })?.key,
              let win = windows[key], width > 0, height > 0 else { return }
        win.setContentSize(NSSize(width: width, height: height))
    }

    func windowWillClose(_ notification: Notification) {
        guard let win = notification.object as? NSWindow,
              let key = windows.first(where: { $0.value === win })?.key else { return }
        windows.removeValue(forKey: key)
        let inst = instances.removeValue(forKey: key)
        win.contentView = nil // 先摘视图再 destroy —— 插件拆自己的视图时不撞窗口层级
        inst?.setNativeParamEditSink(nil)
        inst?.destroyEditorView()
        onClosed?(key)
    }
}

/// 退役实例的所有权转移盒（reconcile → 主线程最终释放）。
final class RetiredBox {
    var items: [GraphPluginInstance]
    init(_ items: [GraphPluginInstance]) { self.items = items }
}

// MARK: - MIDI 输入（CoreMIDI 硬件源 + 键盘虚拟源 → 乐器插件实例路由）

/// mix.set 附带的 midi 路由表驱动：硬件源按 uniqueID 连 CoreMIDI 输入口，
/// 事件在 CoreMIDI 接收线程解析（UMP MIDI-1.0）后按源分发到乐器实例的音符队列；
/// 键盘虚拟源没有 CoreMIDI 端点 —— GUI 的按键经 RPC midi.note 走同一张路由表。
/// MIDI 路由目的地：乐器实例之外，还可以是 sonicanvas 虚拟 MIDI 源（其他 App 可见）
/// 或硬件 MIDI 输出端口（外接合成器等）。
enum MidiOutTarget {
    case virtualSource // sonicanvas 对外发布的虚拟 MIDI 源（DAW 在输入列表里看到「sonicanvas」）
    case destination(MIDIEndpointRef) // CoreMIDI destination（硬件/其他 App 的虚拟入口）
}

struct MidiRoute {
    var instruments: [GraphPluginInstance] = []
    var outs: [MidiOutTarget] = []
    var isEmpty: Bool { instruments.isEmpty && outs.isEmpty }
}

final class MidiManager {
    static let shared = MidiManager()
    private let lock = NSLock() // 路由表：控制线程写（mix.set），CoreMIDI 接收线程读
    private var client = MIDIClientRef()
    private var inPort = MIDIPortRef()
    private var outPort = MIDIPortRef() // 硬件 destination 发送口
    private var virtualSrc = MIDIEndpointRef() // 懒创建（首个 virtual midiout 出现时）
    private var virtualUID: Int32 = 0 // 自己的虚拟源 —— 输入设备列表里滤掉（防自环）
    private var started = false
    private var connected: Set<MIDIEndpointRef> = []
    private var routesByUnique: [Int32: MidiRoute] = [:] // 硬件源 uniqueID → 路由
    private var routesByNode: [String: MidiRoute] = [:] // midi 节点键 → 路由（键盘注入用）
    var onDevicesChanged: (() -> Void)? // 热插拔 → 控制面 emit midi.devices

    /// 控制线程；幂等。首次用到 MIDI（列设备/图里出现 midi 节点）才建 client。
    func startIfNeeded() {
        lock.lock(); defer { lock.unlock() }
        guard !started else { return }
        started = true
        MIDIClientCreateWithBlock("sonicanvas" as CFString, &client) { [weak self] notify in
            switch notify.pointee.messageID {
            case .msgObjectAdded, .msgObjectRemoved, .msgSetupChanged: self?.onDevicesChanged?()
            default: break
            }
        }
        MIDIInputPortCreateWithProtocol(client, "sonicanvas-in" as CFString, ._1_0, &inPort) { [weak self] evtList, refCon in
            self?.receive(evtList, refCon: refCon)
        }
        MIDIOutputPortCreate(client, "sonicanvas-out" as CFString, &outPort)
    }

    /// 对外虚拟 MIDI 源（其他 App 的输入列表里出现「sonicanvas」）。懒创建，进程生命周期存续。
    private func ensureVirtualSource() {
        guard virtualSrc == 0 else { return }
        startIfNeeded()
        if MIDISourceCreateWithProtocol(client, "sonicanvas" as CFString, ._1_0, &virtualSrc) == noErr {
            MIDIObjectGetIntegerProperty(virtualSrc, kMIDIPropertyUniqueID, &virtualUID)
        }
    }

    /// 输入源枚举（uniqueID + 显示名）。滤掉自己的虚拟源 —— 接进来再发出去就是自环。
    func devices() -> [[String: Any]] {
        var out: [[String: Any]] = []
        for i in 0..<MIDIGetNumberOfSources() {
            let ep = MIDIGetSource(i)
            var uid: Int32 = 0
            MIDIObjectGetIntegerProperty(ep, kMIDIPropertyUniqueID, &uid)
            if virtualUID != 0 && uid == virtualUID { continue }
            var nameRef: Unmanaged<CFString>?
            _ = MIDIObjectGetStringProperty(ep, kMIDIPropertyDisplayName, &nameRef)
            let name = (nameRef?.takeRetainedValue() as String?) ?? "MIDI \(i + 1)"
            out.append(["id": Int(uid), "name": name])
        }
        return out
    }

    /// 输出目的地枚举（外接合成器/其他 App 的虚拟入口）。
    func destinations() -> [[String: Any]] {
        var out: [[String: Any]] = []
        for i in 0..<MIDIGetNumberOfDestinations() {
            let ep = MIDIGetDestination(i)
            var uid: Int32 = 0
            MIDIObjectGetIntegerProperty(ep, kMIDIPropertyUniqueID, &uid)
            var nameRef: Unmanaged<CFString>?
            _ = MIDIObjectGetStringProperty(ep, kMIDIPropertyDisplayName, &nameRef)
            let name = (nameRef?.takeRetainedValue() as String?) ?? "MIDI Out \(i + 1)"
            out.append(["id": Int(uid), "name": name])
        }
        return out
    }

    /// mix.set 后整表替换 + 硬件源连接收敛（uniqueID → endpoint）。控制线程。
    /// outs：目的地描述（"virtual" = sonicanvas 虚拟源 / 数字串 = destination uniqueID）。
    func sync(entries: [(nodeKey: String, midiId: String, targets: [GraphPluginInstance], outs: [String])]) {
        if !entries.isEmpty { startIfNeeded() }
        var byUnique: [Int32: MidiRoute] = [:]
        var byNode: [String: MidiRoute] = [:]
        var want: Set<MIDIEndpointRef> = []
        for e in entries {
            var route = MidiRoute(instruments: e.targets)
            for o in e.outs {
                if o == "virtual" {
                    ensureVirtualSource()
                    if virtualSrc != 0 { route.outs.append(.virtualSource) }
                } else if let uid = Int32(o) {
                    var obj = MIDIObjectRef()
                    var type = MIDIObjectType.other
                    if MIDIObjectFindByUniqueID(uid, &obj, &type) == noErr, type == .destination {
                        route.outs.append(.destination(MIDIEndpointRef(obj)))
                    } // 不在线：热插拔重同步后接通
                }
            }
            byNode[e.nodeKey] = route
            guard e.midiId != "keyboard", let uid = Int32(e.midiId) else { continue }
            if var existing = byUnique[uid] {
                existing.instruments.append(contentsOf: route.instruments)
                existing.outs.append(contentsOf: route.outs)
                byUnique[uid] = existing
            } else {
                byUnique[uid] = route
            }
            var obj = MIDIObjectRef()
            var type = MIDIObjectType.other
            if MIDIObjectFindByUniqueID(uid, &obj, &type) == noErr, type == .source {
                want.insert(MIDIEndpointRef(obj))
            } // 设备不在线：路由表保留，热插拔通知触发重同步后接通
        }
        lock.lock()
        routesByUnique = byUnique
        routesByNode = byNode
        let toConnect = want.subtracting(connected)
        let toDisconnect = connected.subtracting(want)
        connected = want
        let port = inPort
        lock.unlock()
        for ep in toDisconnect { MIDIPortDisconnectSource(port, ep) }
        for ep in toConnect {
            var uid: Int32 = 0
            MIDIObjectGetIntegerProperty(ep, kMIDIPropertyUniqueID, &uid)
            // refCon 打包 uniqueID（接收回调按它查路由；uniqueID 恒非 0）
            MIDIPortConnectSource(port, ep, UnsafeMutableRawPointer(bitPattern: UInt(bitPattern: Int(uid))))
        }
    }

    /// 出口描述解析（"virtual" / destination uniqueID 字符串 → MidiOutTarget）。
    /// 控制线程（parseGraph 回填 SEQ 出口用）；设备不在线即丢弃（热插拔重同步后接通）。
    func resolveOuts(_ outs: [String]) -> [MidiOutTarget] {
        var resolved: [MidiOutTarget] = []
        for o in outs {
            if o == "virtual" {
                ensureVirtualSource()
                if virtualSrc != 0 { resolved.append(.virtualSource) }
            } else if let uid = Int32(o) {
                var obj = MIDIObjectRef()
                var type = MIDIObjectType.other
                if MIDIObjectFindByUniqueID(uid, &obj, &type) == noErr, type == .destination {
                    resolved.append(.destination(MIDIEndpointRef(obj)))
                }
            }
        }
        return resolved
    }

    /// 单事件直发（SEQ 音频时钟驱动路径）：栈上 MIDIEventList、不取路由锁 ——
    /// 音频线程可调（MIDISendEventList 为无等待投递）。
    func sendDirect(_ outs: [MidiOutTarget], status: UInt8, data1: UInt8, data2: UInt8) {
        guard !outs.isEmpty else { return }
        send(outs, [(status, data1, data2)])
    }

    /// 键盘虚拟 MIDI 注入（RPC midi.note，控制线程）。false = 该节点无路由。
    func note(nodeKey: String, status: UInt8, data1: UInt8, data2: UInt8) -> Bool {
        lock.lock(); let route = routesByNode[nodeKey]; lock.unlock()
        guard let route, !route.isEmpty else { return false }
        for t in route.instruments { t.queueNotes([(status, data1, data2)]) }
        send(route.outs, [(status, data1, data2)])
        return true
    }

    /// CoreMIDI 接收线程：UMP MIDI-1.0 词（消息类型 0x2 = channel voice）→ 按源路由。
    private func receive(_ evtList: UnsafePointer<MIDIEventList>, refCon: UnsafeMutableRawPointer?) {
        let uid = Int32(truncatingIfNeeded: Int(bitPattern: refCon))
        lock.lock(); let route = routesByUnique[uid]; lock.unlock()
        guard let route, !route.isEmpty else { return }
        var events: [(status: UInt8, data1: UInt8, data2: UInt8)] = []
        for pkt in evtList.unsafeSequence() {
            let wc = Int(pkt.pointee.wordCount)
            withUnsafeBytes(of: pkt.pointee.words) { raw in
                let words = raw.bindMemory(to: UInt32.self)
                for wi in 0..<min(wc, words.count) {
                    let w = words[wi]
                    guard (w >> 28) & 0xF == 0x2 else { continue } // 只认 MIDI 1.0 channel voice
                    let status = UInt8((w >> 16) & 0xFF)
                    guard status >= 0x80, status < 0xF0 else { continue }
                    events.append((status, UInt8((w >> 8) & 0x7F), UInt8(w & 0x7F)))
                }
            }
        }
        guard !events.isEmpty else { return }
        for t in route.instruments { t.queueNotes(events) }
        send(route.outs, events)
    }

    /// 向 MIDI 输出目的地转发（UMP MIDI-1.0 单词包）。接收线程/控制线程均可调。
    private func send(_ outs: [MidiOutTarget], _ events: [(status: UInt8, data1: UInt8, data2: UInt8)]) {
        guard !outs.isEmpty, !events.isEmpty else { return }
        for ev in events {
            var list = MIDIEventList()
            var packet = MIDIEventListInit(&list, ._1_0)
            let word: UInt32 = (0x2 << 28) | (UInt32(ev.status) << 16) | (UInt32(ev.data1) << 8) | UInt32(ev.data2)
            packet = withUnsafePointer(to: word) { wp in
                MIDIEventListAdd(&list, MemoryLayout<MIDIEventList>.size, packet, 0, 1, wp)
            }
            for o in outs {
                switch o {
                case .virtualSource:
                    if virtualSrc != 0 { MIDIReceivedEventList(virtualSrc, &list) }
                case .destination(let ep):
                    MIDISendEventList(outPort, ep, &list)
                }
            }
        }
    }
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

        guard let inst = makeInstanceRouted(format: format, path: path, pluginID: pluginID, log: { [weak self] msg in self?.log(msg) }) else { return nil }
        inst.queueParams(params)
        lock.lock(); byNode[nodeKey] = inst; createdCount += 1; lock.unlock()
        return inst
    }

    /// 实例创建的线程路由：有图形会话时挪到 AppKit 主线程。JUCE 系插件（CLAP/VST3 生态
    /// 的大头，Surge/Vital 等）在首次实例化的线程上锁定其「消息线程」，之后 guiCreate
    /// 必须从消息线程调用 —— 若实例建在控制线程、GUI 开在主线程，MessageManagerLock
    /// 会与控制线程的 main.sync 互等（实测 Surge XT 死锁）。实例活在主线程 = 与 DAW
    /// 宿主一致的架构。无图形会话（探测子进程/无头核）保持原地创建。
    private func makeInstanceRouted(format: String, path: String, pluginID: String, log: @escaping (String) -> Void) -> GraphPluginInstance? {
        if pluginGuiAvailable && !Thread.isMainThread {
            var out: GraphPluginInstance?
            DispatchQueue.main.sync { out = self.makeInstance(format: format, path: path, pluginID: pluginID, log: log) }
            return out
        }
        return makeInstance(format: format, path: path, pluginID: pluginID, log: log)
    }

    /// 图重编译后：未在图中出现的节点键退役；过期实例拆除（音频线程宽限 1s）。
    func reconcile(activeKeys: Set<String>) {
        lock.lock()
        for (k, inst) in byNode where !activeKeys.contains(k) {
            retired.append((inst, Date()))
            byNode.removeValue(forKey: k)
        }
        let now = Date()
        var released: [GraphPluginInstance] = []
        retired.removeAll { entry in
            let expire = now.timeIntervalSince(entry.at) > 1.0 // driveMix 不再持有后的宽限
            if expire { released.append(entry.inst) }
            return expire
        }
        let current = byNode // 值拷贝（快照给主线程；实例引用比较用）
        lock.unlock()
        if pluginGuiAvailable {
            // 原生编辑器窗口跟随图收敛：节点已删/换插件的窗口关掉。到期实例的最终释放
            // 也移交主线程 —— 实例建在主线程（见 makeInstanceRouted），JUCE 系 destroy
            // 也必须回消息线程。引用装盒转移（本地数组随即清空）：值捕获会留一份控制
            // 线程副本，主线程闭包先跑完时最后引用反而落回控制线程。
            let box = RetiredBox(released)
            released.removeAll()
            DispatchQueue.main.async {
                PluginGuiManager.shared.sync(active: current)
                box.items.removeAll() // 最后引用在主线程释放 → deinit/destroy 于消息线程执行
            }
        }
    }

    /// plugin.gui.open 查实例（控制线程）。
    func instanceFor(nodeKey: String) -> GraphPluginInstance? {
        lock.lock(); defer { lock.unlock() }
        return byNode[nodeKey]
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
        // 失败原因落日志（此前 try? 吞错 —— 「加载失败: <id>」无从诊断）
        let logged: (String) -> GraphPluginInstance? = { err in log(err); return nil }
        switch format {
        case "au":
            do { return try AuInstance(auID: pluginID, log: log) } catch { return logged("AU 实例化失败: \(error)") }
        case "lv2":
            do { return try Lv2Instance(bundlePath: path, uri: pluginID, log: log) } catch { return logged("LV2 实例化失败: \(error)") }
        case "vst3":
            do { return try Vst3Instance(bundlePath: path, cidHexString: pluginID, log: log) } catch { return logged("VST3 实例化失败: \(error)") }
        default: // clap（含缺省）
            guard let lib = try? ClapLibrary.open(path: path),
                  let descs = try? lib.descriptors(),
                  let desc = descs.first(where: { $0.pointee.id.map { String(cString: $0) } == pluginID }) else {
                return logged("CLAP 插件打开失败或无匹配描述符: \(path)/\(pluginID)")
            }
            do { return try ClapInstance(lib: lib, descriptor: desc, log: log) } catch { return logged("CLAP 实例化失败: \(error)") }
        }
    }
}


// MARK: - 扫描 / 探测（子进程执行；三格式聚合）

/// 默认扫描目录（标准 CLAP/LV2 安装位 + sonicanvas 用户位；SONICANVAS_PLUGIN_DIRS 可覆盖，冒号分隔）。
/// AU 无目录概念（系统组件管理器枚举），不在此列。
func defaultPluginDirs() -> [String] {
    if let env = ProcessInfo.processInfo.environment["SONICANVAS_PLUGIN_DIRS"], !env.isEmpty {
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
        "\(home)/.sonicanvas/plugins",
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
    for type in [kAudioUnitType_Effect, kAudioUnitType_MusicEffect, kAudioUnitType_MusicDevice] {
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
