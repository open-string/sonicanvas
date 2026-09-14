import Foundation

/// 可执行文件定位应用树(开发仓库 / .app bundle 两种布局)。
/// 返回仓库根或 Resources 根(含 web/、驱动 bundle、package.json)。
public func executablePath() -> String {
    Bundle.main.executablePath ?? CommandLine.arguments[0]
}

public func candidateAppRoots() -> [String] {
    var roots: [String] = []
    if let env = ProcessInfo.processInfo.environment["SONICANVAS_APP_ROOT"], !env.isEmpty { roots.append(env) }
    let exe = executablePath() as NSString
    let exeDir = exe.deletingLastPathComponent
    // .app bundle:Contents/MacOS/x → Contents/Resources
    let parent = (exeDir as NSString).deletingLastPathComponent // .../Contents
    if (exeDir as NSString).lastPathComponent == "MacOS", (parent as NSString).lastPathComponent == "Contents" {
        roots.append(parent + "/Resources")
    }
    // 开发态:SPM .build/{debug,release}/x → 仓库根(最多上行 6 层)
    var dir = exeDir
    for _ in 0..<6 {
        dir = (dir as NSString).deletingLastPathComponent
        if fileExists(dir + "/web/index.html") { roots.append(dir); break }
    }
    // 直接同目录(仓库根直接放二进制的调试形态)
    if fileExists(exeDir + "/web/index.html") { roots.append(exeDir) }
    return roots
}

public func findWebRoot() -> String? {
    for root in candidateAppRoots() where fileExists(root + "/web/index.html") { return root + "/web" }
    return nil
}

/// 定位 sc-audio 音频核二进制:env → 可执行文件同目录(.app 的 MacOS/)→ 仓库 bin/。
public func resolveHelperCmd() -> [String]? {
    if let cmd = defaultHelperCmd(root: candidateAppRoots().first ?? ".") { return cmd }
    let exeDir = (executablePath() as NSString).deletingLastPathComponent
    return fileExists(exeDir + "/sc-audio") ? [exeDir + "/sc-audio"] : nil
}

public func findDriverRoot() -> String {
    candidateAppRoots().first { fileExists($0 + "/" + DRIVER_NAME) } ?? candidateAppRoots().first ?? "."
}

public struct DaemonOptions {
    public var port: UInt16 = 17788
    public var host: String = "127.0.0.1"
    public var home: String
    public var webRoot: String?
    public var helperCmd: [String]?
    public var useHardware: Bool = true
    public var autolife: Bool = true
    public var plugins: PluginCatalog?
    public var firstRunSeed: Bool = true
    public init(home: String) { self.home = home }
}

public final class Daemon {
    public let engine: RoutingEngine
    public let hardware: AudioCore?
    public let server: HttpServer
    public let perms: Perms
    public let plugins: PluginCatalog
    public internal(set) var autolife: AutoLife? = nil
    public let webRoot: String
    let eventLogLock = NSLock()
    var eventLog: [JSONValue] = []

    init(engine: RoutingEngine, hardware: AudioCore?, server: HttpServer, perms: Perms,
         plugins: PluginCatalog, webRoot: String) {
        self.engine = engine
        self.hardware = hardware
        self.server = server
        self.perms = perms
        self.plugins = plugins
        self.webRoot = webRoot
    }

    public func pushEvent(_ msg: String) {
        let entry = JSONValue.obj([("at", .int(nowMs())), ("msg", .string(String(msg.prefix(300))))])
        eventLogLock.lock()
        eventLog.append(entry)
        if eventLog.count > 80 { eventLog.removeFirst() }
        eventLogLock.unlock()
        server.broadcast("event-log", entry)
    }

    public func recentEvents() -> [JSONValue] {
        eventLogLock.lock(); defer { eventLogLock.unlock() }
        return eventLog
    }

    public func shutdown() {
        server.stop()
        autolife?.stop()
        perms.stopWatch()
        hardware?.stop()
        engine.stop()
    }

    public var url: String { "http://\(server.host):\(server.port)" }
}

final class WeakCoreBox {
    weak var value: AudioCore?
    init(_ v: AudioCore?) { value = v }
}

/** 驱动安装 + 首启种子启动编排(每次启动比对随包驱动;全新安装等驱动落定后再播种)。 */
public func setupBundledDriver(appRoot: String, engine: RoutingEngine, hardware: AudioCore?,
                               firstRunSeed: Bool, seedFirstRun: @escaping () -> Void,
                               pushEvent: @escaping (String) -> Void,
                               seedDelayMs: Double = 2000,
                               halDir: String = HAL_DRIVER_DIR,
                               install: ((String, (String) -> Void) -> (status: String, error: String?))? = nil) -> String {
    let install = install ?? { root, log in installBundledDriver(appRoot: root, halDir: halDir, logger: log) }
    guard let hardware else { return "skipped" }
    let log: (String) -> Void = { m in
        print("[driver] \(m)")
        pushEvent(m)
    }
    let freshInstall = firstRunSeed && engine.profileCount == 0
    // halDir 须透传:落默认值会用真实系统 HAL 目录 —— 测试不密闭(宿主机驱动状态决定
    // 通过与否),失败路径还会从测试进程弹真实 osascript 管理员授权
    let driverCheck = checkBundledDriver(appRoot, halDir: halDir)
    if driverCheck != "needs-install" {
        if freshInstall { seedFirstRun() }
        return driverCheck
    }
    DispatchQueue.global().async {
        let r = install(appRoot, log)
        if let err = r.error {
            print("[driver] \(err)")
            pushEvent("驱动安装失败: \(err)")
        }
        if freshInstall {
            DispatchQueue.global().asyncAfter(deadline: .now() + seedDelayMs / 1000) {
                seedFirstRun()
            }
        }
    }
    return "install-started"
}

/** 创建并绑定 daemon:引擎 + 音频核 + HTTP/SSE + 驱动安装 + 首启种子 + AutoLife。 */
public func startDaemon(_ opts: DaemonOptions) throws -> Daemon {
    let engine = try RoutingEngine(home: opts.home)
    let webRoot = opts.webRoot ?? findWebRoot() ?? "."
    let helperCmd = opts.helperCmd ?? resolveHelperCmd()
    let plugins = opts.plugins ?? PluginCatalog(helper: helperCmd ?? ["/nonexistent/sc-audio"])

    var hardware: AudioCore? = nil
    if opts.useHardware, let cmd = helperCmd {
        let core = AudioCore(engine: engine, helperCmd: cmd) { m in
            print("[audio-core] \(m)")
        }
        do {
            if try core.start() { hardware = core }
        } catch {
            core.stop()
        }
    }
    let coreBox = WeakCoreBox(hardware)
    let perms = Perms(helperCmd: helperCmd) { [weak coreBox] in coreBox?.value }
    let server = HttpServer(host: opts.host, port: opts.port)
    let daemon = Daemon(engine: engine, hardware: hardware, server: server, perms: perms,
                        plugins: plugins, webRoot: webRoot)

    // SSE 接线:引擎事件 → 广播
    _ = engine.addListener { event in
        switch event {
        case .profiles(let snap, _):
            var j = snap.objectValue ?? [:]
            j["undoDepth"] = .int(Int64(engine.undoDepth()))
            j["redoDepth"] = .int(Int64(engine.redoDepth()))
            server.broadcast("profiles", .object(j))
        case .levels(let lv): server.broadcast("levels", lv)
        case .preferences(let p): server.broadcast("preferences", p)
        case .apps(let a): server.broadcast("apps", a)
        case .ambient(let info): server.broadcast("ambient", info)
        case .sourceError(let info): server.broadcast("source-error", info)
        case .pluginStatus(let info): server.broadcast("plugin-status", info)
        case .perms(let pm): server.broadcast("perms", pm)
        }
    }
    // TCC 变更监视:mtime 变化 → 重查 → 广播(GUI 红点/chip 零轮询自愈)
    perms.watch { [weak daemon, weak perms] in
        guard let daemon, let perms else { return }
        let pm = perms.status()
        engine.emit(.perms(pm))
    }

    // HTTP handler:Origin 校验 + SSE + API + 静态
    let home = opts.home
    let helper = helperCmd
    server.handler = { req in
        // 防 Cross-Site 驱动:浏览器跨源请求必带 Origin 且 ≠ 本源 → 拒绝
        if let origin = req.header("origin") {
            let host = req.header("host") ?? ""
            if origin != "http://\(host)" && origin != "https://\(host)" {
                return .response(HttpResponse.json(403, JSONValue.object(["ok": false, "error": "cross-origin request rejected"]).encoded()))
            }
        }
        if req.method == "OPTIONS" {
            return .response(HttpResponse(status: 204))
        }
        if req.path == "/api/events" { return .sse }
        if req.path.hasPrefix("/api/") {
            var ctx = RouteCtx(engine: engine, hardware: hardware, homeDir: home, perms: perms,
                               plugins: plugins, helper: helper, query: req.query, body: nil)
            if req.method == "POST" || req.method == "PATCH" || req.method == "PUT" {
                let text = String(data: req.body, encoding: .utf8) ?? ""
                if !text.trimmingCharacters(in: .whitespaces).isEmpty {
                    guard let parsed = JSONValue.parse(text) else {
                        return .response(failMessage("invalid JSON body: parse error"))
                    }
                    ctx.body = parsed
                }
            }
            ctx.broadcast = { server.broadcast($0, $1) }
            ctx.pushEvent = { daemon.pushEvent($0) }
            ctx.recentEvents = { daemon.recentEvents() }
            return .response(routeRequest(&ctx, req))
        }
        return .response(serveStatic(webRoot, req.path))
    }

    // 驱动安装 + 首启种子
    let seedFirstRun = {
        guard engine.profileCount == 0 else { return } // 等待期间用户已自建 → 不打扰
        if let p = try? engine.addProfile(["name": "Profile 1"]) {
            seedProfileCanvas(engine: engine, hardware: hardware, profile: p)
            _ = try? engine.activate(p.id)
        }
    }
    _ = setupBundledDriver(appRoot: findDriverRoot(), engine: engine, hardware: hardware,
                           firstRunSeed: opts.firstRunSeed, seedFirstRun: seedFirstRun,
                           pushEvent: { daemon.pushEvent($0) })

    // 虚拟声卡归一化:设备表就绪/变化时刷新 soundcard 节点
    if let hardware {
        _ = engine.addListener { event in
            if case .ambient(let info) = event, info["kind"]?.stringValue == "devices" {
                _ = normalizeSoundcards(engine, hardware.devices)
            }
        }
        _ = normalizeSoundcards(engine, hardware.devices)
    }

    // 自动节点生命周期(需要音频核;测试可关闭)
    if let hardware, opts.autolife {
        let life = AutoLife(engine: engine, core: hardware) { m in
            print("[autolife] \(m)")
            daemon.pushEvent(m)
        }
        life.start()
        daemon.autolife = life
    }

    try server.start()
    return daemon
}
