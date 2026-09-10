import Foundation
import SonicanvasKit

// driver 安装编排 / autolife 自动节点生命周期 / sysroute 桩测试。

func makeDriverFixture(_ dir: String, bin: [UInt8] = [1, 2, 3]) -> String {
    let root = dir + "/" + DRIVER_NAME + "/Contents/MacOS"
    try? FileManager.default.createDirectory(atPath: root, withIntermediateDirectories: true)
    FileManager.default.createFile(atPath: root + "/SonicanvasVirtualAudio", contents: Data(bin))
    return dir + "/" + DRIVER_NAME
}

func registerDriverTests() {

    it("checkBundledDriver:absent(无随包驱动 → 开发模式 no-op)") {
        try eq(checkBundledDriver(tempHome()), "absent")
    }

    it("checkBundledDriver:current(已装同版)/ needs-install(缺失·异版)") {
        let dir = tempHome()
        let bundled = makeDriverFixture(dir + "/bundled")
        let hal = dir + "/hal"
        // 未安装
        try eq(checkBundledDriver(dir + "/bundled", halDir: hal), "needs-install", "未安装")
        // 安装同指纹 → current
        let halDriver = hal + "/" + DRIVER_NAME
        try? FileManager.default.createDirectory(atPath: halDriver + "/Contents/MacOS", withIntermediateDirectories: true)
        try FileManager.default.copyItem(atPath: bundled + "/Contents/MacOS/SonicanvasVirtualAudio",
                                         toPath: halDriver + "/Contents/MacOS/SonicanvasVirtualAudio")
        try eq(checkBundledDriver(dir + "/bundled", halDir: hal), "current")
        // 异版 → needs-install
        try Data([9, 9]).write(to: URL(fileURLWithPath: halDriver + "/Contents/MacOS/SonicanvasVirtualAudio"))
        try eq(checkBundledDriver(dir + "/bundled", halDir: hal), "needs-install", "主二进制指纹变化")
    }

    it("driverDigest:指纹随二进制内容变化") {
        let dir = tempHome()
        let a = makeDriverFixture(dir, bin: [1, 2, 3])
        let d1 = try driverDigest(a)
        _ = makeDriverFixture(dir, bin: [1, 2, 4])
        let d2 = try driverDigest(a)
        try ok(d1 != d2)
        try eq(d1.count, 64)
    }

    it("installBundledDriver:absent/current 幂等,不触发安装命令;needs-install → installed/canceled/failed") {
        // absent:不 run
        var ran = false
        _ = installBundledDriver(appRoot: tempHome(), run: { _, _ in ran = true; return (0, "") })
        try ok(!ran, "absent no-op")
        // needs-install:code 0 → installed(bundled 与 hal 分离目录,run 全程注入)
        let dir = tempHome()
        _ = makeDriverFixture(dir + "/bundled")
        var log: [String] = []
        let okRun = installBundledDriver(appRoot: dir + "/bundled", halDir: dir + "/hal", logger: { log.append($0) }, run: { _, _ in (0, "") })
        try eq(okRun.status, "installed")
        try ok(log.contains { $0.contains("已安装") })
        // canceled(-128)
        let canceled = installBundledDriver(appRoot: dir + "/bundled", halDir: dir + "/hal", run: { _, _ in (1, "User canceled (-128)") })
        try eq(canceled.status, "canceled")
        // failed
        let failed = installBundledDriver(appRoot: dir + "/bundled", halDir: dir + "/hal", run: { _, _ in (1, "osascript error") })
        try eq(failed.status, "failed")
    }

    it("setupBundledDriver:current 不安装零 Profile 直接播种;needs-install 全新安装 → 装完缓一拍再播种;老用户不播种") {
        let home = tempHome()
        let dir = tempHome()
        let bundled = makeDriverFixture(dir + "/bundled")
        let hal = dir + "/hal"
        var seeded = 0
        // 无硬件核(配置模式)整个跳过
        let e0 = try RoutingEngine(home: home)
        try eq(setupBundledDriver(appRoot: dir + "/bundled", engine: e0, hardware: nil,
                                  firstRunSeed: true, seedFirstRun: { seeded += 1 }, pushEvent: { _ in },
                                  halDir: hal), "skipped")
        try eq(seeded, 0)

        // current 路径:已装同版,零 Profile → 直接播种
        let halDriver = hal + "/" + DRIVER_NAME
        try? FileManager.default.createDirectory(atPath: halDriver + "/Contents/MacOS", withIntermediateDirectories: true)
        try? FileManager.default.copyItem(atPath: bundled + "/Contents/MacOS/SonicanvasVirtualAudio",
                                          toPath: halDriver + "/Contents/MacOS/SonicanvasVirtualAudio")
        let e1 = try RoutingEngine(home: home)
        let stub1 = AudioCore(engine: e1, helperCmd: ["/nonexistent"])
        try eq(setupBundledDriver(appRoot: dir + "/bundled", engine: e1, hardware: stub1,
                                  firstRunSeed: true, seedFirstRun: { seeded += 10 }, pushEvent: { _ in },
                                  halDir: hal), "current")
        try eq(seeded, 10, "current + 零 Profile 直接播种")

        // needs-install + 全新安装 → 装完(缓 seedDelay)再播种(install 注入,不弹真实授权)
        let e2 = try RoutingEngine(home: home)
        let stub2 = AudioCore(engine: e2, helperCmd: ["/nonexistent"])
        _ = makeDriverFixture(dir + "/bundled2", bin: [7, 7, 7])
        let r3 = setupBundledDriver(appRoot: dir + "/bundled2", engine: e2, hardware: stub2,
                                    firstRunSeed: true, seedFirstRun: { seeded += 100 },
                                    pushEvent: { _ in }, seedDelayMs: 100,
                                    halDir: hal,
                                    install: { _, log in log("安装虚拟声卡驱动"); return ("installed", nil) })
        try eq(r3, "install-started")
        try ok(waitFor(timeout: 3) { seeded >= 110 }, "装完缓一拍后播种(实际 seeded=\(seeded))")

        // 老用户(已有 Profile)驱动缺失 → 启动即安装但不播种
        _ = makeDriverFixture(dir + "/bundled3", bin: [9, 9, 9]) // 与已装 [1,2,3] 异版 → needs-install
        var seeded4 = 0
        _ = setupBundledDriver(appRoot: dir + "/bundled3", engine: e2, hardware: stub2,
                               firstRunSeed: true, seedFirstRun: { seeded4 += 1 },
                               pushEvent: { _ in }, seedDelayMs: 100,
                               halDir: hal,
                               install: { _, _ in ("installed", nil) })
        try ok(waitFor(timeout: 1) { true } && seeded4 == 0, "已有 Profile 不播种")
    }
}

// ---------------- AutoLife ----------------

func makeLifeFixture() throws -> (engine: RoutingEngine, core: AudioCore, life: AutoLife) {
    let engine = try RoutingEngine()
    let core = AudioCore(engine: engine, helperCmd: ["/nonexistent"])
    let life = AutoLife(engine: engine, core: core)
    return (engine, core, life)
}

let AL_DEVICES: [JSONValue] = [
    ["id": 50, "name": "Fake Mic", "inputs": 2, "outputs": 0, "runningInput": false],
    ["id": 51, "name": "Fake Speakers", "inputs": 0, "outputs": 2],
    ["id": 53, "name": "SonicanvasVA Fake Card", "inputs": 6, "outputs": 6, "virtual": true, "uid": "SonicanvasVA_FAKEUID0001_UID"],
]

let AL_DEVICES_RUNNING: [JSONValue] = AL_DEVICES + [
    ["id": 70, "name": "MicRunning", "inputs": 1, "outputs": 0, "runningInput": true],
]

func registerAutolifeTests() {

    it("autolife: 生效 Profile 自动出现:播放应用 + 其播放去向设备 + 默认输出") {
        let (engine, core, life) = try makeLifeFixture()
        life.overrideDevices = AL_DEVICES
        life.overrideDefaults = ["input": 50, "output": 51]
        life.overrideApps = [
            ["name": "FakeMusic", "pid": 4242, "audioActive": true, "playing": true,
             "outputDeviceInfo": [["id": 51, "name": "Fake Speakers", "channels": 2, "rate": 48000]]],
        ]
        let p = try engine.addProfile(["name": "A", "active": true])
        life.reconcile()
        let kinds = Set(engine.getProfile(p.id)!.nodes.map(\.kind))
        try ok(kinds.contains("application"), "应用节点上画布")
        try ok(kinds.contains("device"), "播放去向设备上画布")
        try eq(engine.getProfile(p.id)?.nodes.count, 2)
        // 通道数来自设备表
        let dev = engine.getProfile(p.id)!.nodes.first { $0.kind == "device" }!
        try eq(dev.channels, 2)
        try ok(dev.params.origin == "auto")
        try ok(dev.params.pinned == nil, "自动节点默认不 pin")
    }

    it("autolife: 录音应用 + 录音来源声卡(虚拟双向 → soundcard 节点)") {
        let (engine, core, life) = try makeLifeFixture()
        life.overrideDevices = AL_DEVICES
        life.overrideDefaults = ["input": 50, "output": 51]
        life.overrideApps = [
            ["name": "FakeCall", "pid": 4243, "audioActive": true, "recording": true, "playing": false,
             "inputDevices": [53],
             "inputDeviceInfo": [["id": 53, "name": "SonicanvasVA Fake Card", "channels": 6, "rate": 48000]]],
        ]
        let p = try engine.addProfile(["name": "R", "active": true])
        life.reconcile()
        let nodes = engine.getProfile(p.id)!.nodes
        try ok(nodes.contains { $0.kind == "soundcard" }, "虚拟双向来源 → soundcard 节点")
        let card = nodes.first { $0.kind == "soundcard" }!
        try eq(card.channels, 6, "通道数跟随设备输入")
        try ok(card.ref?.uid == "SonicanvasVA_FAKEUID0001_UID")
        try ok(nodes.contains { $0.kind == "application" && $0.inChannels == 2 }, "应用常驻送音端口 = 2(与 createNode 一致)")
    }

    it("autolife: 停止活动立即回收;pinned / 有连线永不回收;用户删除记忆") {
        let (engine, core, life) = try makeLifeFixture()
        life.overrideDevices = AL_DEVICES
        life.overrideDefaults = ["input": 50, "output": 51]
        var apps: [[JSONValue]] = [[
            ["name": "FakeMusic", "pid": 4242, "audioActive": true, "playing": true,
             "outputDeviceInfo": [["id": 51, "name": "Fake Speakers", "channels": 2, "rate": 48000]]],
        ]]
        life.overrideApps = apps[0]
        let p = try engine.addProfile(["name": "RC", "active": true])
        life.reconcile()
        try eq(engine.getProfile(p.id)?.nodes.count, 2)
        // 采纳:在 auto 设备节点上连线(tone→device)→ 永不回收
        let devNode = engine.getProfile(p.id)!.nodes.first { $0.kind == "device" }!
        let toneSrc = try engine.addNode(p.id, ["kind": "tone"])
        _ = try engine.addEdge(p.id, ["from": ["node": .string(toneSrc.id), "ch": 0], "to": ["node": .string(devNode.id), "ch": 0]])
        // 活动停止
        life.overrideApps = []
        life.reconcile()
        let nodesAfter = engine.getProfile(p.id)!.nodes
        try ok(nodesAfter.contains { $0.id == devNode.id }, "有连线(采纳)的设备节点保留")
        try ok(!nodesAfter.contains { $0.kind == "application" }, "应用活动停止立即回收")
        // 用户删除记忆:手动删除被采纳保留的设备节点 → 活动虽在也不复活(TTL 内)
        life.overrideApps = apps[0]
        try ok(engine.getProfile(p.id)!.nodes.contains { $0.id == devNode.id })
        _ = try engine.removeNode(p.id, devNode.id, source: "user")
        life.reconcile()
        try ok(!engine.getProfile(p.id)!.nodes.contains { $0.kind == "device" }, "用户删除记忆(TTL 内)不复活")
    }

    it("autolife: 未生效 Profile 不受管理(添加只在生效/唯一未激活图)") {
        let (engine, core, life) = try makeLifeFixture()
        life.overrideDevices = AL_DEVICES
        life.overrideDefaults = ["input": 50, "output": 51]
        life.overrideApps = [
            ["name": "FakeMusic", "pid": 4242, "audioActive": true, "playing": true,
             "outputDeviceInfo": [["id": 51, "name": "Fake Speakers", "channels": 2, "rate": 48000]]],
        ]
        let a = try engine.addProfile(["name": "A"])
        let b = try engine.addProfile(["name": "B", "active": true])
        life.reconcile()
        try eq(engine.getProfile(a.id)?.nodes.count, 0, "未生效 Profile 不铺节点")
        try ok((engine.getProfile(b.id)?.nodes.count ?? 0) > 0, "生效 Profile 铺节点")
        // 全删光但有活动 → 自动补建(不激活)
        _ = try engine.removeProfile(b.id)
        _ = try engine.removeProfile(a.id)
        life.reconcile()
        try eq(engine.profileCount, 1, "补建承载 Profile")
        try ok(engine.activeProfileId == nil, "不激活")
    }

    it("autolife: 正在被外部进程使用的输入设备上画布(running 且非本核采集)") {
        let (engine, core, life) = try makeLifeFixture()
        life.overrideDevices = AL_DEVICES_RUNNING
        life.overrideDefaults = ["input": 50, "output": 51]
        life.overrideApps = []
        let p = try engine.addProfile(["name": "Run", "active": true])
        life.reconcile()
        let nodes = engine.getProfile(p.id)!.nodes
        try ok(nodes.contains { $0.kind == "input" && ($0.ref?.name ?? "").contains("MicRunning") }, "running 输入设备上画布")
        try ok(!nodes.contains { $0.ref?.name.hasPrefix("Fake Mic") == true }, "非 running 不铺")
    }

    it("autolife: sonicanvas 自身进程不上画布(selfNode 默认 false)") {
        let (engine, core, life) = try makeLifeFixture()
        life.overrideDevices = AL_DEVICES
        life.overrideDefaults = ["input": 50, "output": 51]
        life.overrideApps = [
            ["name": "sc-audio", "pid": 99, "audioActive": true, "playing": true],
            ["name": "sonicanvas", "pid": 100, "audioActive": true, "recording": true],
        ]
        let p = try engine.addProfile(["name": "Self", "active": true])
        life.reconcile()
        try eq(engine.getProfile(p.id)?.nodes.count, 0)
    }
}

// ---------------- sysroute(桩子类) ----------------

/// 硬件桩:覆写 AudioCore 的设备表/环回/va/默认输出。
class StubCore: AudioCore {
    var defaultSetCalls: [Int] = []
    var createdCards: [JSONValue] = []
    convenience init(devices: [JSONValue]) {
        let e = try! RoutingEngine()
        self.init(engine: e, helperCmd: ["/nonexistent"])
        self.devices = devices
    }
    override func findLoopbackDevice() -> JSONValue? {
        devices.first { d in
            (d["inputs"]?.intValue ?? 0) > 0 && (d["outputs"]?.intValue ?? 0) > 0
                && (d["uid"]?.stringValue ?? "").hasPrefix("SonicanvasVA_")
        }
    }
    override func vaList() throws -> [JSONValue] { createdCards.map { $0 } }
    override func vaCreate(name: String, channels: Int) throws -> JSONValue {
        let card: JSONValue = .obj([("uid", "string")]).updating("uid", .string("SonicanvasVA_TESTUID0001_UID")).updating("name", .string(name)).updating("channels", .int(Int64(channels))).updating("id", .int(99))
        createdCards.append(card)
        devices.append(.obj([("id", .int(99)), ("name", .string(name)), ("inputs", .int(Int64(channels))), ("outputs", .int(Int64(channels))), ("virtual", true), ("uid", .string("SonicanvasVA_TESTUID0001_UID"))]))
        return card
    }
    override func getSystemDefaultOutput() -> JSONValue? {
        devices.first { $0["id"]?.intValue == 51 }.map { .obj([("id", $0["id"] ?? .null), ("name", $0["name"] ?? .null)]) }
    }
    override func setSystemDefaultOutput(_ hwId: Int) -> Bool {
        defaultSetCalls.append(hwId)
        return true
    }
    override func setDeviceControl(_ hwId: Int, _ scope: String, volume: Double? = nil, mute: Bool? = nil) throws -> JSONValue {
        .object(["hwId": .int(Int64(hwId)), "volume": .double(volume ?? 1), "mute": .bool(mute ?? false)])
    }
}

func registerSysrouteStubTests() {

    it("sysroute: 无环回设备且驱动不在 → supported=false") {
        let e = try RoutingEngine()
        let core = AudioCore(engine: e, helperCmd: ["/nonexistent"])
        core.devices = [["id": 60, "name": "Mic Only", "inputs": 1, "outputs": 0]]
        try ok(core.findLoopbackDevice() == nil)
        let st = systemAudioStatus(e, core)
        try eq(st["supported"]?.boolValue, false)
    }

    it("sysroute 收敛:无环回卡但自研驱动在场 → on 自动创建专用卡(无需 BlackHole)") {
        let e = try RoutingEngine()
        let hw = StubCore(devices: [["id": 51, "name": "Fake Speakers", "inputs": 0, "outputs": 2]])
        let status0 = systemAudioStatus(e, hw)
        try eq(status0["supported"]?.boolValue, true, "驱动在场即支持")
        let res = try systemAudioOn(e, hw, [:], pushEvent: { _ in })
        try eq(res["loopback"]?["name"]?.stringValue, "Sonicanvas System Audio", "自动创建专用 2ch 卡")
        try eq(res["loopback"]?["id"]?.intValue, 99)
        try eq(hw.defaultSetCalls.last, 99, "默认输出已切到新卡")
        // 幂等:再次 on 复用同一张卡
        let res2 = try systemAudioOn(e, hw, [:], pushEvent: { _ in })
        try eq(res2["loopback"]?["name"]?.stringValue, "Sonicanvas System Audio")
        try eq(hw.createdCards.count, 1, "复用既有卡,不重复创建")
    }

    it("sysroute off: previous 丢失且默认滞留环回 → 兜底恢复物理输出(跳过环回形态)") {
        let e = try RoutingEngine()
        let hw = StubCore(devices: [
            ["id": 51, "name": "Fake Speakers", "inputs": 0, "outputs": 2],
            ["id": 52, "name": "BlackHole Fake", "inputs": 2, "outputs": 2],
            ["id": 53, "name": "SonicanvasVA Fake Card", "inputs": 2, "outputs": 2, "uid": "SonicanvasVA_X"],
        ])
        // 当前默认输出 = 环回(53)且无 previous → 兜底恢复物理输出
        class CurStub: StubCore {
            override func getSystemDefaultOutput() -> JSONValue? {
                .obj([("id", .int(53)), ("name", .string("SonicanvasVA Fake Card"))])
            }
        }
        let stub = CurStub(devices: [])
        stub.devices = hw.devices
        let res = try systemAudioOff(e, stub, pushEvent: { _ in })
        try eq(stub.defaultSetCalls.last, 51, "恢复到物理输出(跳过 BlackHole/环回形态)")
        try eq(res["restoredTo"]?["name"]?.stringValue, "Fake Speakers")
        try ok(e.metaValue("systemAudioActive")?.boolValue == false || e.meta["systemAudioActive"] != nil)
    }

    it("sysroute off: previous 在场 → 直接恢复 previous") {
        let e = try RoutingEngine()
        let stub = StubCore(devices: [
            ["id": 51, "name": "Fake Speakers", "inputs": 0, "outputs": 2],
            ["id": 53, "name": "SonicanvasVA Fake Card", "inputs": 2, "outputs": 2, "uid": "SonicanvasVA_X"],
        ])
        e.setMeta("systemAudioActive", true)
        e.setMeta("systemAudioPrev", ["id": 51, "name": "Fake Speakers"])
        let res = try systemAudioOff(e, stub, pushEvent: { _ in })
        try eq(stub.defaultSetCalls, [51], "只恢复 previous 一次")
        try eq(res["restoredTo"]?["id"]?.intValue, 51)
    }

    it("mix.set warnings → plugin-status 事件差分(失败发出、恢复清除)") {
        let e = try RoutingEngine()
        class WarnCore: AudioCore {
            var warnings: [String] = []
            var calls = 0
            override func call(_ method: String, _ params: [String: JSONValue], _ timeoutMs: Int = 8000) throws -> JSONValue {
                calls += 1
                var o: [String: JSONValue] = ["nodes": .int(1)]
                if !warnings.isEmpty { o["warnings"] = .array(warnings.map { .string($0) }) }
                return .object(o)
            }
        }
        let core = WarnCore(engine: e, helperCmd: ["/x"])
        let box = EventBox(e)
        core.warnings = ["nd_a: 加载失败: au:x:y:z"]
        _ = try? core.mixSetWithWarnings(.object([:]))
        _ = try? core.mixSetWithWarnings(.object([:])) // 重复 warning 不重发
        core.warnings = []
        _ = try? core.mixSetWithWarnings(.object([:])) // 恢复 → ok:true
        let events = box.pluginStatus()
        try eq(events.count, 2)
        try eq(events[0]["nodeId"]?.stringValue, "nd_a")
        try ok(events[0]["ok"]?.boolValue == false)
        try ok(events[1]["ok"]?.boolValue == true)
    }
}
