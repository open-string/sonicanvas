// sonicanvas-app — Sonicanvas.app 壳（AppKit + WKWebView）
//
// 职责（全部实时音频仍在 sc-audio 核内，本壳零音频代码）：
//   1. 拉起原生控制面 daemon（MacOS/sonicanvasd serve，stdout 重定向 daemon.log）
//   2. 轮询 /api/health 就绪后加载 Web GUI
//   3. 退出时 SIGTERM 守护进程（其内部再停音频核），超时 SIGKILL
//
// 本地开发（不经 .app 打包）：./SonicanvasApp --daemon <repo>/bin/sonicanvasd [--port N]
//   打包布局：daemon / 音频核 / GUI 全在 bundle 内（MacOS/sonicanvasd + MacOS/sc-audio + Resources/web）。

import AppKit
import WebKit
import CoreAudio
import AudioToolbox

// ---------------- 启动参数 ----------------

struct Launch {
    var daemonBin: String   // 原生控制面 daemon（sonicanvasd）可执行文件
    var port: UInt16 = 17788 // 默认口：CLI（sonicanvas 命令）可用同一 daemon
    var reuseExisting = true
}

func parseLaunch() -> Launch {
    var args = Array(CommandLine.arguments.dropFirst())
    func take(_ flag: String) -> String? {
        guard let i = args.firstIndex(of: flag) else { return nil }
        let v = i + 1 < args.count ? args[i + 1] : nil
        if i + 1 < args.count { args.removeSubrange(i...i + 1) } else { args.remove(at: i) }
        return v
    }
    let bundleBin = Bundle.main.bundleURL.appendingPathComponent("Contents/MacOS/sonicanvasd").path
    var l = Launch(daemonBin: take("--daemon") ?? (FileManager.default.fileExists(atPath: bundleBin) ? bundleBin : ""))
    if let p = take("--port").flatMap({ UInt16($0) }) { l.port = p }
    return l
}

// ---------------- 工具 ----------------

/** 绑 127.0.0.1:0 拿一个空闲端口（随即关闭；存在极小竞争窗口，daemon 起不来会走崩溃提示）。 */
func findFreePort() -> UInt16? {
    let fd = socket(AF_INET, SOCK_STREAM, 0)
    guard fd >= 0 else { return nil }
    defer { close(fd) }
    var one: Int32 = 1
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, socklen_t(MemoryLayout<Int32>.size))
    var addr = sockaddr_in()
    addr.sin_family = sa_family_t(AF_INET)
    addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    addr.sin_port = 0
    addr.sin_addr.s_addr = inet_addr("127.0.0.1")
    let bindOK = withUnsafePointer(to: &addr) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) == 0 }
    }
    guard bindOK else { return nil }
    var got = sockaddr_in(); var len = socklen_t(MemoryLayout<sockaddr_in>.size)
    let nameOK = withUnsafeMutablePointer(to: &got) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(fd, $0, &len) == 0 }
    }
    guard nameOK else { return nil }
    return UInt16(bigEndian: got.sin_port)
}

/** 该端口是否已有 sonicanvas daemon（/api/health 信封 {ok:true}）。 */
func daemonIsSonicanvas(_ port: UInt16) -> Bool {
    guard port != 0, let url = URL(string: "http://127.0.0.1:\(port)/api/health") else { return false }
    let sem = DispatchSemaphore(value: 0)
    var ok = false
    var req = URLRequest(url: url)
    req.timeoutInterval = 1.5
    URLSession.shared.dataTask(with: req) { data, resp, _ in
        if let http = resp as? HTTPURLResponse, http.statusCode == 200,
           let body = data.flatMap({ String(data: $0, encoding: .utf8) }),
           body.contains("\"ok\":true") { ok = true }
        sem.signal()
    }.resume()
    _ = sem.wait(timeout: .now() + 2)
    return ok
}

/** 127.0.0.1:port 是否可绑定（空闲）。SO_REUSEADDR：TIME_WAIT 的旧连接不算占用。 */
func portIsFree(_ port: UInt16) -> Bool {
    guard port != 0 else { return false }
    let fd = socket(AF_INET, SOCK_STREAM, 0)
    guard fd >= 0 else { return false }
    defer { close(fd) }
    var one: Int32 = 1
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, socklen_t(MemoryLayout<Int32>.size))
    var addr = sockaddr_in()
    addr.sin_family = sa_family_t(AF_INET)
    addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    addr.sin_port = port.bigEndian
    addr.sin_addr.s_addr = inet_addr("127.0.0.1")
    return withUnsafePointer(to: &addr) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) == 0 }
    }
}

// ---------------- TCC System Audio Recording（必须由 .app 本体进程请求）----------------
// kTCCServiceAudioCapture 的弹窗策略：请求进程需有效签名身份 —— 裸二进制 helper（InvalidCode）
// 的请求被 tccd 拒绝弹窗（"Platform binary prompting is Deny"），静默失败；麦克风无此门槛。
// 故 GUI 的授权按钮经 WKWebView 消息桥发到壳进程，由壳（com.sonicanvas.app）代为请求。

typealias TCCPreflightFunc = @convention(c) (CFString, CFDictionary?) -> Int
typealias TCCRequestFunc = @convention(c) (CFString, CFDictionary?, @escaping (Bool) -> Void) -> Void

private let tccHandle: UnsafeMutableRawPointer? = {
    dlopen("/System/Library/PrivateFrameworks/TCC.framework/Versions/A/TCC", RTLD_NOW)
}()

func tccPreflightAudioCapture() -> Int {
    guard let handle = tccHandle, let sym = dlsym(handle, "TCCAccessPreflight") else { return -1 }
    return unsafeBitCast(sym, to: TCCPreflightFunc.self)("kTCCServiceAudioCapture" as CFString, nil)
}

/** 由壳进程发起 TCC 请求（阻塞至用户应答）；失败时用「tap + 聚合激活 + IO 读取」兜底触发。 */
func shellRequestTapPermission() -> Bool {
    guard #available(macOS 14.2, *) else { return false }
    let pre = tccPreflightAudioCapture()
    if pre == 0 { return true }
    if pre == 1 { return false }
    // 1) 直接请求（Permissions.framework 同款；壳有 bundle 身份，允许弹窗）
    if let sym = tccHandle.flatMap({ dlsym($0, "TCCAccessRequest") }) {
        let fn = unsafeBitCast(sym, to: TCCRequestFunc.self)
        let sem = DispatchSemaphore(value: 0)
        var granted = false
        fn("kTCCServiceAudioCapture" as CFString, nil) { ok in
            granted = ok
            sem.signal()
        }
        _ = sem.wait(timeout: .now() + 620)
        if granted || tccPreflightAudioCapture() != pre { return tccPreflightAudioCapture() == 0 }
    }
    // 2) 兜底：实际创建并激活一个 tap（有消费者的聚合 + IO），轮询 preflight
    return shellTriggerTapFallback()
}

func tapPropAddr(_ sel: AudioObjectPropertySelector) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress(mSelector: sel, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
}

func tapSetCFArrayProperty(_ id: AudioObjectID, _ sel: AudioObjectPropertySelector, _ arr: [String]) -> OSStatus {
    let cf = arr.map { $0 as CFString } as CFArray
    var addr = tapPropAddr(sel)
    var sz = UInt32(MemoryLayout<CFArray>.size)
    return withUnsafePointer(to: cf) { AudioObjectSetPropertyData(id, &addr, 0, nil, sz, $0) }
}

@available(macOS 14.2, *)
func shellTriggerTapFallback() -> Bool {
    // 进程表任取一个 HAL 进程建 tap
    var listAddr = tapPropAddr(AudioObjectPropertySelector(kAudioHardwarePropertyProcessObjectList))
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &listAddr, 0, nil, &size) == noErr, size > 0 else {
        return false
    }
    let count = Int(size) / MemoryLayout<AudioObjectID>.size
    var ids = [AudioObjectID](repeating: 0, count: count)
    guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &listAddr, 0, nil, &size, &ids) == noErr, count > 0 else {
        return false
    }
    let td = CATapDescription(stereoMixdownOfProcesses: [ids[0]])
    td.uuid = UUID()
    td.muteBehavior = .unmuted
    var tap = AudioObjectID(kAudioObjectUnknown)
    guard AudioHardwareCreateProcessTap(td, &tap) == noErr, tap != kAudioObjectUnknown else { return false }
    defer { AudioHardwareDestroyProcessTap(tap) }

    // auto-start 聚合激活 + IO 读取（无消费者的 tap 会被回收，弹窗数秒消失）
    var dAddr = tapPropAddr(kAudioHardwarePropertyDefaultOutputDevice)
    var devID: AudioObjectID = kAudioObjectUnknown
    var dsz = UInt32(MemoryLayout<AudioObjectID>.size)
    guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &dAddr, 0, nil, &dsz, &devID) == noErr, devID != kAudioObjectUnknown else { return false }
    var masterUID = ""
    var nameAddr = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyDeviceUID, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var nameCF: CFString = "" as CFString
    var nsz = UInt32(MemoryLayout<CFString>.size)
    if withUnsafeMutablePointer(to: &nameCF, { AudioObjectGetPropertyData(devID, &nameAddr, 0, nil, &nsz, $0) }) == noErr {
        masterUID = nameCF as String
    }
    guard !masterUID.isEmpty else { return false }

    let aggDesc: [String: Any] = [
        kAudioAggregateDeviceNameKey: "sonicanvas perm probe",
        kAudioAggregateDeviceUIDKey: "sonicanvas.shellperm." + UUID().uuidString,
        kAudioAggregateDeviceIsPrivateKey: true,
        kAudioAggregateDeviceIsStackedKey: false,
        kAudioAggregateDeviceTapAutoStartKey: true,
    ]
    var agg = AudioObjectID(kAudioObjectUnknown)
    guard AudioHardwareCreateAggregateDevice(aggDesc as CFDictionary, &agg) == noErr else { return false }
    defer { AudioHardwareDestroyAggregateDevice(agg) }
    _ = tapSetCFArrayProperty(agg, kAudioAggregateDevicePropertyFullSubDeviceList, [masterUID])
    var tapUIDCF: CFString = "" as CFString
    var tsz = UInt32(MemoryLayout<CFString>.size)
    var tAddr = tapPropAddr(kAudioTapPropertyUID)
    var tapUID = ""
    if withUnsafeMutablePointer(to: &tapUIDCF, { AudioObjectGetPropertyData(tap, &tAddr, 0, nil, &tsz, $0) }) == noErr {
        tapUID = tapUIDCF as String
    }
    if !tapUID.isEmpty { _ = tapSetCFArrayProperty(agg, kAudioAggregateDevicePropertyTapList, [tapUID]) }

    var ioProc: AudioDeviceIOProcID?
    let io: AudioDeviceIOProc = { _, _, _, _, _, _, _ in noErr }
    if AudioDeviceCreateIOProcID(agg, io, nil, &ioProc) == noErr, let p = ioProc {
        AudioDeviceStart(agg, p)
        defer { AudioDeviceStop(agg, p); AudioDeviceDestroyIOProcID(agg, p) }
        let deadline = Date().addingTimeInterval(600)
        while Date() < deadline {
            Thread.sleep(forTimeInterval: 0.3)
            let s = tccPreflightAudioCapture()
            if s == 0 { return true }
            if s == 1 { return false }
        }
    }
    return tccPreflightAudioCapture() == 0
}

// ---------------- ShellWebView ----------------

/// 统一标题栏：窗口 fullSizeContentView + 透明标题栏后，网页 topbar 即工具栏。
/// 空白处拖动移窗需要原生 NSEvent 调 performDrag —— 暂存最近一次 mouseDown，
/// 等窗口控制通道(POST /api/shell/window → 壳桥)的 drag 动作到达时取用(按钮仍按住的瞬间)。
final class ShellWebView: WKWebView {
    var lastMouseDown: NSEvent?
    override func mouseDown(with event: NSEvent) {
        lastMouseDown = event
        super.mouseDown(with: event)
    }
}

// ---------------- 壳窗口控制桥(arch-unify C3,契约 §6.1) ----------------

/// 极简本地 HTTP 监听(POSIX socket,单线程 accept-parse-respond):
/// daemon 把 POST /api/shell/window 的 {action} 转发到这里,壳执行原生窗口操作。
/// 双平台窗口控制统一走 daemon 同源 HTTP,取代原 webkit 桥的 windowDrag/windowZoom。
final class ShellBridge {
    private weak var delegate: AppDelegate?
    private var listenFd: Int32 = -1
    private(set) var port: UInt16 = 0

    /** 绑 127.0.0.1:0(自由端口)并开始监听;失败返回 nil(壳退化为无窗口控制通道)。 */
    @discardableResult
    func start(delegate: AppDelegate) -> UInt16? {
        self.delegate = delegate
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return nil }
        var one: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, socklen_t(MemoryLayout<Int32>.size))
        var addr = sockaddr_in()
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_port = 0
        addr.sin_addr.s_addr = inet_addr("127.0.0.1")
        let bound = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) == 0 }
        }
        guard bound, listen(fd, 8) == 0 else { Darwin.close(fd); return nil }
        var got = sockaddr_in(); var len = socklen_t(MemoryLayout<sockaddr_in>.size)
        _ = withUnsafeMutablePointer(to: &got) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(fd, $0, &len) }
        }
        port = UInt16(bigEndian: got.sin_port)
        listenFd = fd
        let t = Thread { [weak self] in self?.acceptLoop() }
        t.name = "shell-bridge"
        t.start()
        return port
    }

    func stop() {
        guard listenFd >= 0 else { return }
        let fd = listenFd
        listenFd = -1
        shutdown(fd, SHUT_RDWR)
        close(fd)
    }

    private func acceptLoop() {
        while listenFd >= 0 {
            var addr = sockaddr_in()
            var len = socklen_t(MemoryLayout<sockaddr_in>.size)
            let cfd = withUnsafeMutablePointer(to: &addr) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { accept(listenFd, $0, &len) }
            }
            if cfd < 0 {
                if errno == EINTR { continue }
                break
            }
            handle(cfd)
        }
    }

    /// 单连接:读头+体 → 解析 {"action"} → 主线程派发 → 回 envelope JSON。
    private func handle(_ fd: Int32) {
        defer { close(fd) }
        var buf = Data()
        var chunk = [UInt8](repeating: 0, count: 16384)
        var headerEnd: Int? = nil
        while headerEnd == nil {
            let n = read(fd, &chunk, chunk.count)
            if n <= 0 { return }
            buf.append(chunk, count: n)
            if let r = buf.range(of: Data("\r\n\r\n".utf8)) { headerEnd = r.upperBound }
            if buf.count > 1 << 20 { return }
        }
        let head = String(data: buf.subdata(in: 0..<headerEnd!), encoding: .utf8) ?? ""
        let contentLength = Int(head.components(separatedBy: "\r\n")
            .first { $0.lowercased().hasPrefix("content-length:") }?
            .split(separator: ":", maxSplits: 1).last?
            .trimmingCharacters(in: .whitespaces) ?? "0") ?? 0
        var body = buf.subdata(in: headerEnd!..<buf.count)
        while body.count < contentLength {
            let n = read(fd, &chunk, min(chunk.count, contentLength - body.count))
            if n <= 0 { return }
            body.append(chunk, count: n)
        }
        let action: String?
        if let text = String(data: body, encoding: .utf8),
           let obj = (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any] {
            action = obj["action"] as? String
        } else { action = nil }
        guard let action, !action.isEmpty else {
            respond(fd, 400, "{\"ok\":false,\"error\":\"action is required\"}")
            return
        }
        guard ["minimize", "maximize", "restore", "maximize-toggle", "close", "drag"].contains(action) else {
            respond(fd, 400, "{\"ok\":false,\"error\":\"action must be minimize, maximize, restore, maximize-toggle, close or drag\"}")
            return
        }
        // 窗口操作全部派发到主线程;桥线程串行 accept,同步等结果(本地回环,毫秒级)
        var handled = false
        if let delegate = delegate {
            DispatchQueue.main.sync { handled = delegate.performWindowAction(action) }
        }
        if handled {
            respond(fd, 200, "{\"ok\":true,\"data\":{\"handled\":true,\"action\":\"\(action)\"}}")
        } else {
            respond(fd, 500, "{\"ok\":false,\"error\":\"window unavailable\"}")
        }
    }

    private func respond(_ fd: Int32, _ status: Int, _ json: String) {
        let reason = status == 200 ? "OK" : (status == 500 ? "Internal Server Error" : "Bad Request")
        let head = "HTTP/1.1 \(status) \(reason)\r\nContent-Type: application/json\r\nContent-Length: \(json.utf8.count)\r\nConnection: close\r\n\r\n"
        var data = Data(head.utf8)
        data.append(Data(json.utf8))
        var offset = 0
        _ = data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) -> Bool in
            guard let base = raw.baseAddress else { return true }
            while offset < data.count {
                let n = write(fd, base + offset, data.count - offset)
                if n <= 0 { if n < 0 && errno == EINTR { continue }; return false }
                offset += n
            }
            return true
        }
    }
}

// ---------------- AppDelegate ----------------

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKScriptMessageHandler {
    let launch = parseLaunch()
    var window: NSWindow?
    var webView: WKWebView?
    var daemon: Process?
    var daemonPort: UInt16 = 0
    var daemonBaseURL: URL? { daemonPort == 0 ? nil : URL(string: "http://127.0.0.1:\(daemonPort)") }
    var terminating = false
    var booting = true // 首次加载完成前显示启动页
    var daemonRestarts = 0 // daemon 连续意外退出次数（成功就绪后清零）
    // 窗口控制桥(arch-unify C3):daemon POST /api/shell/window 转发到这里执行原生窗口操作
    let shellBridge = ShellBridge()
    // 菜单栏（Chrome 式 unified toolbar 配套）：网页推送 uiState（profiles/selected/prefs），
    // 原生命令经 window.__shellCommand 转发回网页执行 —— 数据单源在网页，壳只做呈现与入口
    var uiState: [String: Any]?
    var profileMenu: NSMenu?
    var prefMenuItems: [String: NSMenuItem] = [:]

    func applicationDidFinishLaunching(_ n: Notification) {
        makeMenu()
        makeWindow()
        _ = shellBridge.start(delegate: self) // 窗口控制桥先起,spawn daemon 时注入地址
        bootDaemon()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ s: NSApplication) -> Bool { false }

    @discardableResult
    func applicationShouldHandleReopen(_ s: NSApplication, hasVisibleWindows: Bool) -> Bool {
        // 退出流程中（stopDaemon 在主线程等音频核清理，最长数秒）进程「半死」——
        // 此时到达的 reopen（Dock 点击 / open -a）在 teardown 后分发会访问已释放的
        // window（SIGSEGV，崩溃报告实锤）。teardown 窗口期一律拒绝。
        guard !terminating else { return true }
        window?.centeredMakeKeyAndVisible()
        return true
    }

    func applicationShouldTerminate(_ s: NSApplication) -> NSApplication.TerminateReply {
        terminating = true
        shellBridge.stop()
        stopDaemon()
        return .terminateNow
    }

    // ----- 窗口控制通道(arch-unify C3,契约 §6.1;主线程执行) -----

    /** 壳侧窗口动作:macOS 语义映射 —— maximize/restore 用 zoom(标准窗口缩放),
     *  maximize-toggle 为 zoom 翻转;restore 同时解除最小化与缩放;drag 用
     *  ShellWebView 缓存的 mouseDown 发起系统窗口拖拽(要求调用瞬间鼠标键仍按下)。 */
    func performWindowAction(_ action: String) -> Bool {
        guard let win = window else { return false }
        switch action {
        case "minimize":
            win.miniaturize(nil)
        case "maximize":
            if !win.isZoomed { win.zoom(nil) }
        case "restore":
            if win.isMiniaturized { win.deminiaturize(nil) }
            if win.isZoomed { win.zoom(nil) }
        case "maximize-toggle":
            win.zoom(nil)
        case "close":
            win.close()
        case "drag":
            guard let ev = (webView as? ShellWebView)?.lastMouseDown else { return false }
            win.performDrag(with: ev)
        default:
            return false
        }
        return true
    }

    // ----- 菜单 -----

    func makeMenu() {
        let app = NSApplication.shared
        let main = NSMenu(title: "Main")

        let appMenu = NSMenu(title: "Sonicanvas")
        appMenu.addItem(withTitle: "关于 Sonicanvas", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "设置…", action: #selector(cmdSettings(_:)), keyEquivalent: ",")
        appMenu.addItem(withTitle: "权限引导…", action: #selector(cmdPerms(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "隐藏", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        let hideOthers = appMenu.addItem(withTitle: "隐藏其他", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "H")
        hideOthers.keyEquivalentModifierMask = [.command, .option]
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "退出 Sonicanvas", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let appItem = NSMenuItem(); appItem.submenu = appMenu; main.addItem(appItem)

        // 配置菜单：Profile 移入菜单栏（工具栏腾空）—— 静态命令 + 动态列表
        let pm = NSMenu(title: "配置")
        pm.delegate = self
        pm.addItem(withTitle: "新建 Profile…", action: #selector(cmdNewProfile(_:)), keyEquivalent: "n")
        let toggle = pm.addItem(withTitle: "启用/停用当前 Profile", action: #selector(cmdToggleActive(_:)), keyEquivalent: "a")
        toggle.keyEquivalentModifierMask = [.command, .shift]
        pm.addItem(.separator())
        pm.addItem(withTitle: "（等待连接…）", action: nil, keyEquivalent: "")
        let profileItem = NSMenuItem(); profileItem.submenu = pm; main.addItem(profileItem)
        profileMenu = pm

        // 编辑：标准剪贴板命令交给 responder chain（target=nil）—— 没有这组菜单项
        // WKWebView 里 ⌘C/⌘V/⌘X/⌘A 全部失效，重命名 Profile、给虚拟声卡起名都没法粘贴
        let editMenu = NSMenu(title: "编辑")
        editMenu.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        let editItem = NSMenuItem(); editItem.submenu = editMenu; main.addItem(editItem)

        // 显示：偏好开关（服务端同步）+ 缩放 + 重载
        // （selfNode 项已随 UI 简化移除：sonicanvas 自身节点恒不显示，GUI 启动时推 selfNode:false 对齐）
        let viewMenu = NSMenu(title: "显示")
        viewMenu.addItem(withTitle: "添加节点…", action: #selector(cmdAddNode(_:)), keyEquivalent: "N")
        viewMenu.addItem(.separator())
        for (key, title) in [("meters", "能量条"), ("flowAnim", "连线流动动画")] {
            let it = NSMenuItem(title: title, action: #selector(prefToggled(_:)), keyEquivalent: "")
            it.target = self
            it.representedObject = key
            viewMenu.addItem(it)
            prefMenuItems[key] = it
        }
        viewMenu.addItem(.separator())
        viewMenu.addItem(withTitle: "放大画布", action: #selector(cmdZoomIn(_:)), keyEquivalent: "+")
        viewMenu.addItem(withTitle: "缩小画布", action: #selector(cmdZoomOut(_:)), keyEquivalent: "-")
        viewMenu.addItem(withTitle: "重置缩放", action: #selector(cmdZoomReset(_:)), keyEquivalent: "0")
        viewMenu.addItem(.separator())
        viewMenu.addItem(withTitle: "重新载入", action: #selector(reload(_:)), keyEquivalent: "r")
        let viewItem = NSMenuItem(); viewItem.submenu = viewMenu; main.addItem(viewItem)

        let winMenu = NSMenu(title: "窗口")
        winMenu.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        winMenu.addItem(withTitle: "缩放", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        let winItem = NSMenuItem(); winItem.submenu = winMenu; main.addItem(winItem)

        app.mainMenu = main
    }

    // ----- 菜单栏命令转发（画布/弹层/REST 单源都在网页，壳只发命令字符串） -----

    /** 原生命令 → 网页入口 window.__shellCommand。启动页阶段网页未就绪，静默丢弃。 */
    func sendCommand(_ cmd: String) {
        guard !booting else { return }
        webView?.evaluateJavaScript("window.__shellCommand && window.__shellCommand('\(cmd)')", completionHandler: nil)
    }
    @objc func cmdSettings(_ s: Any?) { sendCommand("settings") }
    @objc func cmdPerms(_ s: Any?) { sendCommand("perms") }
    @objc func cmdNewProfile(_ s: Any?) { sendCommand("new-profile") }
    @objc func cmdToggleActive(_ s: Any?) { sendCommand("toggle-active") }
    @objc func cmdAddNode(_ s: Any?) { sendCommand("add-node") }
    @objc func cmdZoomIn(_ s: Any?) { sendCommand("zoom-in") }
    @objc func cmdZoomOut(_ s: Any?) { sendCommand("zoom-out") }
    @objc func cmdZoomReset(_ s: Any?) { sendCommand("zoom-reset") }
    @objc func prefToggled(_ sender: NSMenuItem) {
        if let key = sender.representedObject as? String { sendCommand("pref:\(key)") }
    }
    @objc func profilePicked(_ sender: NSMenuItem) {
        if let id = sender.representedObject as? String { sendCommand("activate:\(id)") }
    }

    /** 网页推送的 UI 状态落地：配置菜单标记 + 偏好开关打勾状态。 */
    func applyUiState(_ body: [String: Any]) {
        uiState = body
        let profiles = uiStateProfiles()
        let prefs = body["prefs"] as? [String: Bool] ?? [:]
        for (key, item) in prefMenuItems {
            item.state = (prefs[key] == true) ? .on : .off
        }
        // 启用/停用可用性跟随有无 Profile
        if let pm = profileMenu, pm.items.count > 1 {
            pm.items[1].isEnabled = !profiles.isEmpty
        }
    }
    func uiStateProfiles() -> [[String: Any]] { (uiState?["profiles"] as? [[String: Any]]) ?? [] }

    @objc func reload(_ s: Any?) { webView?.reload() }
    @objc func reloadIgnoringCache(_ s: Any?) {
        guard let url = daemonBaseURL else { return }
        let req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
        webView?.load(req)
    }

    // ----- 窗口 -----

    func makeWindow() {
        let config = WKWebViewConfiguration()
        config.userContentController.add(self, name: "sonicanvasShell") // GUI ↔ 壳消息桥（权限请求等）
        if ProcessInfo.processInfo.environment["SONICANVAS_DEV"] != nil {
            config.preferences.setValue(true, forKey: "developerExtrasEnabled")
        }
        let wv = ShellWebView(frame: .zero, configuration: config)
        wv.navigationDelegate = self
        let minSize = NSSize(width: 980, height: 620)
        let rect = NSRect(x: 0, y: 0, width: 1360, height: 860)
        let win = NSWindow(contentRect: rect, styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
        // 统一标题栏：原生标题栏隐去（标题/背景），网页 topbar 顶到窗口上沿充当工具栏，
        // 红绿灯浮在工具栏留白上；窗口标题仍保留（Mission Control 使用）
        win.title = "Sonicanvas"
        win.titlebarAppearsTransparent = true
        win.titleVisibility = .hidden
        // 代码创建的单例窗口：红灯关闭只是藏起（对象保留）。默认 releasedWhenClosed=true
        // 会在 close 时 release 窗口 → strong 引用变僵尸 → 再点 Dock（reopen）即崩
        //（Sonicanvas-*.ips 两起 SIGSEGV 栈：applicationShouldHandleReopen → objc_retain）。
        win.isReleasedWhenClosed = false
        win.minSize = minSize
        win.contentView = wv
        win.delegate = self
        win.setFrameAutosaveName("SonicanvasMainWindow")
        win.centeredMakeKeyAndVisible()
        window = win
        webView = wv
        wv.loadHTMLString(startupHTML, baseURL: nil)
        // 首次布局后系统才会摆红绿灯，async 等一拍再居中
        DispatchQueue.main.async { self.centerTrafficLights() }
    }

    /// 红绿灯垂直居中于网页工具栏 ——fullSizeContentView 下系统默认
    /// 只在标准 titlebar 高度（≈28pt）内居中，视觉偏上；手动移到工具栏中线。
    /// resize/进出全屏后系统会重排按钮，delegate 回调里重设。
    func centerTrafficLights() {
        guard let win = window else { return }
        let centerY: CGFloat = 22 // 网页 --topbar-h 44px 的一半（改工具栏高度须同步这里）
        for t: NSWindow.ButtonType in [.closeButton, .miniaturizeButton, .zoomButton] {
            guard let b = win.standardWindowButton(t), let sv = b.superview else { continue }
            var f = b.frame
            f.origin.y = sv.isFlipped ? centerY - f.height / 2 : sv.frame.height - centerY - f.height / 2
            if f != b.frame { b.frame = f }
        }
    }

    func windowDidResize(_ n: Notification) { centerTrafficLights() }
    func windowDidExitFullScreen(_ n: Notification) { // 注意大写 S：拼错则 delegate 永远不回调
        DispatchQueue.main.async { self.centerTrafficLights() } // 全屏动画后系统重排，再等一拍
    }

    // ----- daemon 生命周期 -----

    func bootDaemon() {
        // 默认口已有 sonicanvas daemon（如终端里 serve）→ 直接复用（权限归责该宿主）
        if launch.reuseExisting, launch.port != 0, daemonIsSonicanvas(launch.port) {
            daemonPort = launch.port
            logLine("attach to existing daemon on \(launch.port)")
            loadGUIWhenReady()
            return
        }
        let port = portIsFree(launch.port) ? launch.port : (findFreePort() ?? 17788)
        spawnDaemon(port: port)
    }

    func spawnDaemon(port: UInt16) {
        guard !launch.daemonBin.isEmpty, FileManager.default.fileExists(atPath: launch.daemonBin) else {
            failAlert("未找到应用资源", "缺少 sonicanvas daemon（--daemon 参数或 .app 资源不完整）")
            return
        }
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: launch.daemonBin)
        proc.arguments = ["serve", "--port", String(port)]
        var env = ProcessInfo.processInfo.environment
        // Match the daemon's explicit data-directory override (also used for isolated acceptance runs).
        let customHome = env["SONICANVAS_HOME"].flatMap { $0.isEmpty ? nil : $0 }
        let homeDir = customHome ?? (NSHomeDirectory() as NSString).appendingPathComponent("Library/Application Support/sonicanvas")
        try? FileManager.default.createDirectory(atPath: homeDir, withIntermediateDirectories: true)
        env["SONICANVAS_HOME"] = homeDir
        env["SONICANVAS_SUPERVISED"] = "1"
        // 窗口控制统一通道(arch-unify C3):把自己的桥地址注入 daemon,
        // daemon 据此上报 health.desktopShell=true 并转发 /api/shell/window
        if shellBridge.port != 0 {
            env["SONICANVAS_SHELL_URL"] = "http://127.0.0.1:\(shellBridge.port)"
        }
        // 安装版 bundle 内没有 package.json，daemon 的版本兜底读不到 —— 壳把打包时写入
        // Info.plist 的版本号传下去（裸二进制开发态无此键，仍走 package.json 兜底）
        if let ver = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String {
            env["SONICANVAS_APP_VERSION"] = ver
        }
        proc.environment = env
        // 守护进程日志 → Application Support/sonicanvas/daemon.log（排查问题用）
        let logPath = homeDir + "/daemon.log"
        FileManager.default.createFile(atPath: logPath, contents: nil, attributes: nil)
        if let fh = FileHandle(forWritingAtPath: logPath) {
            _ = try? fh.seekToEnd()
            logLine("---- launch \(Date()) ----", to: fh)
            proc.standardOutput = fh
            proc.standardError = fh
        }
        proc.terminationHandler = { [weak self] p in
            DispatchQueue.main.async { self?.daemonExited(p) }
        }
        do {
            try proc.run()
            daemon = proc
            daemonPort = port
            logLine("daemon pid \(proc.processIdentifier) on \(port)")
            loadGUIWhenReady()
        } catch {
            failAlert("无法启动后台服务", "\(launch.daemonBin): \(error.localizedDescription)")
        }
    }

    func stopDaemon() {
        guard let proc = daemon, proc.isRunning else { return }
        proc.terminationHandler = nil
        proc.interrupt() // SIGINT → serve 的 shutdown（停音频核并退出，等同终端 Ctrl-C）
        let sem = DispatchSemaphore(value: 0)
        DispatchQueue.global().async {
            proc.waitUntilExit()
            sem.signal()
        }
        _ = sem.wait(timeout: .now() + 4)
        if proc.isRunning { kill(proc.processIdentifier, SIGKILL) } // 真挂死强杀（terminate() 只是 SIGTERM）
        daemon = nil
    }

    /// daemon 非正常退出（用户未退出 app）：静默退避重启（1s..5s，共 5 次），
    /// GUI 经 SSE 自动重连恢复；连续 5 次仍失败才弹窗交给用户决定。
    func daemonExited(_ p: Process) {
        guard !terminating, daemon === p else { return }
        daemon = nil
        daemonRestarts += 1
        if daemonRestarts <= 5 {
            let delay = Double(daemonRestarts)
            logLine("daemon exited (status \(p.terminationStatus)) — auto restart #\(daemonRestarts) in \(Int(delay))s")
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                guard let self, !self.terminating, self.daemon == nil else { return }
                let port = portIsFree(self.launch.port) ? self.launch.port : (findFreePort() ?? 17788)
                self.spawnDaemon(port: port)
            }
        } else {
            failAlert("后台服务已退出", "sonicanvas daemon 已自动重启 \(daemonRestarts - 1) 次仍退出（状态码 \(p.terminationStatus)）。可选择再次重启；日志见 ~/Library/Application Support/sonicanvas/daemon.log", offerRestart: true)
        }
    }

    // ----- 就绪检测与加载 -----

    func loadGUIWhenReady() {
        guard let base = daemonBaseURL else { return }
        let port = UInt16(base.port ?? 0)
        DispatchQueue.global().async { [weak self] in
            let deadline = Date().addingTimeInterval(25)
            var healthOK = false
            while Date() < deadline {
                if daemonIsSonicanvas(port) { healthOK = true; break }
                Thread.sleep(forTimeInterval: 0.25)
            }
            DispatchQueue.main.async {
                guard let self, !self.terminating else { return }
                if healthOK { self.loadGUI() }
                else { self.failAlert("后台服务启动超时", "25 秒内未就绪。日志见 ~/Library/Application Support/sonicanvas/daemon.log", offerRestart: true) }
            }
        }
    }

    func loadGUI() {
        guard let base = daemonBaseURL, let wv = webView else { return }
        daemonRestarts = 0 // daemon 成功就绪：连续退出计数清零
        wv.load(URLRequest(url: base, cachePolicy: .reloadIgnoringLocalCacheData))
    }

    // ----- Web 导航守卫：只允许本机 daemon -----

    /** GUI 消息桥:{"cmd":"uiState"|"requestTapPermission"} —— 菜单数据源与 TCC 归责
     *  (契约 §6.2 mac 壳专属)。窗口控制(windowDrag/windowZoom)已由统一通道
     *  POST /api/shell/window(§6.1,经 ShellBridge)取代,本桥不再处理。 */
    func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any], let cmd = body["cmd"] as? String else { return }
        if cmd == "uiState" {
            // 菜单栏数据源：网页在每次 topbar 渲染后推送 profiles/selected/prefs
            DispatchQueue.main.async { [weak self] in self?.applyUiState(body) }
        }
        if cmd == "requestTapPermission" {
            DispatchQueue.global().async { [weak self] in
                let granted = shellRequestTapPermission()
                DispatchQueue.main.async {
                    self?.webView?.evaluateJavaScript("window.__shellPermResult && window.__shellPermResult(\(granted))", completionHandler: nil)
                }
            }
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if let url = navigationAction.request.url, url.scheme == "http", url.host == "127.0.0.1" {
            decisionHandler(.allow)
        } else {
            // 外链交给系统浏览器
            if let url = navigationAction.request.url, url.scheme?.hasPrefix("http") == true { NSWorkspace.shared.open(url) }
            decisionHandler(.cancel)
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        booting = false
    }

    // ----- 提示 -----

    func failAlert(_ title: String, _ text: String, offerRestart: Bool = false) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = text
        if offerRestart {
            alert.addButton(withTitle: "重新启动")
            alert.addButton(withTitle: "退出")
            if alert.runModal() == .alertFirstButtonReturn {
                daemonRestarts = 0 // 手动重启：重新开始退避周期
                let port = portIsFree(launch.port) ? launch.port : (findFreePort() ?? 17788)
                spawnDaemon(port: port)
                return
            }
            NSApplication.shared.terminate(nil)
        } else {
            alert.addButton(withTitle: "退出")
            alert.runModal()
            NSApplication.shared.terminate(nil)
        }
    }

    func logLine(_ msg: String, to fh: FileHandle? = nil) {
        NSLog("sonicanvas-app: %@", msg)
        if let fh { fh.write(Data((msg + "\n").utf8)) }
    }
}

extension AppDelegate: NSMenuDelegate {
    /** 配置菜单打开时重建 Profile 列表（前 3 项静态：新建/切换/分隔）。 */
    func menuNeedsUpdate(_ menu: NSMenu) {
        guard menu === profileMenu else { return }
        while menu.items.count > 3 { menu.removeItem(at: 3) }
        let profiles = uiStateProfiles()
        guard !profiles.isEmpty else {
            menu.addItem(withTitle: "（等待连接…）", action: nil, keyEquivalent: "")
            return
        }
        for p in profiles {
            let it = NSMenuItem(title: (p["name"] as? String) ?? "?", action: #selector(profilePicked(_:)), keyEquivalent: "")
            it.target = self
            it.representedObject = p["id"] as? String
            // ☑️ 跟随「当前显示的选中 Profile」（与主 UI/画布一致）：选中 ≠ 激活（新建/浏览
            // 不激活，生效项保持原配置声音），若标 active，主 UI 已切走、菜单勾还停在旧激活项
            if (p["id"] as? String) == (uiState?["selectedId"] as? String) { it.state = .on }
            menu.addItem(it)
        }
    }
}

extension NSWindow {
    func centeredMakeKeyAndVisible() {
        if !setFrameUsingName(frameAutosaveName) { center() }
        makeKeyAndOrderFront(nil)
    }
}

// 启动占位页（daemon 就绪前的窗口内容，样式贴近 GUI 主题）
let startupHTML = """
<!doctype html><html><head><meta charset="utf-8"><style>
html,body{height:100%;margin:0;display:flex;align-items:center;justify-content:center;background:#14181e;color:#8b95a3;
font:14px -apple-system,"PingFang SC",sans-serif}
.box{text-align:center}.mark{width:54px;height:54px;margin:0 auto 16px;border-radius:14px;background:#4C8DFF;
display:flex;align-items:center;justify-content:center;box-shadow:0 8px 30px rgba(76,141,255,.35)}
.spinner{width:26px;height:26px;border:3px solid rgba(255,255,255,.35);border-top-color:#fff;border-radius:50%;
animation:r .8s linear infinite}@keyframes r{to{transform:rotate(360deg)}}
p{margin:4px 0}.dim{font-size:12px;color:#5c6672}
</style></head><body><div class="box">
<div class="mark"><div class="spinner"></div></div>
<p>正在启动 sonicanvas 音频引擎…</p><p class="dim">首次启动需要加载设备与权限状态，稍候片刻</p>
</div></body></html>
"""

// ---------------- main ----------------

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
// SIGTERM/SIGHUP/SIGINT（kill、注销、关机）也走 AppKit 退出流程（applicationShouldTerminate 清理 daemon）。
// 自管道模式：C 处理器只 write（异步信号安全），主线程读端 DispatchSource 触发 terminate。
// （直接用 DispatchSource signal source 实测不触发，勿改回。）
var sigpipe: [Int32] = [0, 0]
pipe(&sigpipe)
let sigpipeWrite = sigpipe[1]
for sig in [SIGTERM, SIGHUP, SIGINT] {
    signal(sig) { _ in
        var b: UInt8 = 1
        _ = write(sigpipeWrite, &b, 1)
    }
}
let sigSrc = DispatchSource.makeReadSource(fileDescriptor: sigpipe[0], queue: .main)
sigSrc.setEventHandler {
    var b: UInt8 = 0
    _ = read(sigpipe[0], &b, 1)
    NSApplication.shared.terminate(nil)
}
sigSrc.resume()
app.activate(ignoringOtherApps: true)
app.run()
