import Foundation
import SonicanvasKit

// hardware:经 node 假音频核(fake-audio-helper.mjs,协议与真核一致)的端到端。
// 假核设备表:50 Fake Mic / 51 Fake Speakers / 52 BlackHole Fake / 53 SonicanvasVA 卡 / 54 Loopback
// 进程表:FakeMusic(播放,→51)/ FakeCall(录音,←50)/ sc-audio(自身,过滤)。

func withFakeCore(autolife: Bool = false, home: String? = nil,
                  _ body: (RoutingEngine, AudioCore) throws -> Void) throws {
    guard let helper = fakeHelperCmd() else {
        throw TestFailure(message: "node 或 fake-audio-helper.mjs 不可用(dev 工具链)")
    }
    let engine = try RoutingEngine(home: home ?? tempHome("sc-hw-"))
    let core = AudioCore(engine: engine, helperCmd: helper)
    try core.start()
    defer { core.stop() }
    try body(engine, core)
}

func registerHardwareTests() {

    it("hardware: 核握手(hello 设备表/默认设备)与物理表映射(hwId + cards)") {
        try withFakeCore { engine, core in
            try ok(core.ready)
            try eq(core.devices.count, 5)
            let phys = listPhysical(refresh: true, hardware: core, helper: core.helperCmd)
            try eq(phys["inputs"]?.arrayValue?.count, 2, "两个输入设备(Mac + BlackHole)")
            try eq(phys["outputs"]?.arrayValue?.count, 2)
            let cards = phys["cards"]?.arrayValue ?? []
            try eq(cards.count, 2, "双向设备归一为声卡行(SonicanvasVA + Loopback)")
            try ok(cards.contains { $0["managed"]?.boolValue == true }, "SonicanvasVA uid 前缀 = managed")
            let mic = phys["inputs"]?.arrayValue?.first { ($0["name"]?.stringValue ?? "").contains("Mic") }
            try eq(mic?["hwId"]?.intValue, 50)
            try eq(mic?["default"]?.boolValue, true)
        }
    }

    it("hardware: 应用源按应用名解析 PID 并启动 tap;captures 拆分 pid/hwId 字段") {
        try withFakeCore { engine, core in
            let p = try engine.addProfile(["name": "Tap", "active": true])
            let app = try engine.addNode(p.id, ["kind": "application", "app": "FakeMusic"])
            _ = try engine.addNode(p.id, ["kind": "recorder", "inChannels": 2])
            core.syncGraphNow()
            try ok(waitFor { core.coreSources[app.id] != nil }, "tap.start 端点启动")
            let status = core.status()
            let cap = (status["captures"]?.arrayValue ?? []).first { $0["key"]?.stringValue == app.id }
            try eq(cap?["pid"]?.intValue, 4242, "pid 字段")
            try eq(cap?["mode"]?.stringValue, "tap")
        }
    }

    it("hardware: 未生效的 Profile 不编译(单一生效约束)") {
        try withFakeCore { engine, core in
            let p = try engine.addProfile(["name": "Idle"])
            let src = try engine.addNode(p.id, ["kind": "tone", "on": true])
            _ = try engine.addNode(p.id, ["kind": "recorder", "inChannels": 2])
            core.syncGraphNow()
            try ok(core.coreSources.isEmpty, "未生效图不建任何端点")
        }
    }

    it("hardware: 输入源 capture + 图编译 mix.set(节点/连线直达 core)") {
        try withFakeCore { engine, core in
            let p = try engine.addProfile(["name": "Cap", "active": true])
            let mic = try engine.addNode(p.id, ["kind": "input", "device": ["id": "hw_fake_mic_in", "name": "Fake Mic (Input)"]])
            let rec = try engine.addNode(p.id, ["kind": "recorder", "inChannels": 2])
            _ = try engine.addEdge(p.id, ["from": ["node": .string(mic.id), "ch": 0], "to": ["node": .string(rec.id), "ch": 0]])
            let compiled = try core.compileGraph()
            let capSpec = compiled.needSources[mic.id]
            try eq(capSpec?["method"]?.stringValue, "capture.start")
            try eq(capSpec?["params"]?["hwId"]?.intValue, 50)
            try eq(compiled.graph["edges"]?.arrayValue?.count, 1)
            core.syncGraphNow()
            try ok(waitFor { core.coreSources[mic.id] != nil })
        }
    }

    it("hardware: 连线静音(muted edge)编译期跳过,恢复后重新发声") {
        try withFakeCore { engine, core in
            let p = try engine.addProfile(["name": "Mute", "active": true])
            let tone = try eNode(engine, p.id, "tone")
            let rec = try engine.addNode(p.id, ["kind": "recorder", "inChannels": 2])
            let edge = try engine.addEdge(p.id, ["from": ["node": .string(tone.id), "ch": 0], "to": ["node": .string(rec.id), "ch": 0]])
            var compiled = try core.compileGraph()
            try eq(compiled.graph["edges"]?.arrayValue?.count, 1)
            _ = try engine.updateEdge(p.id, edge.id, ["muted": true])
            compiled = try core.compileGraph()
            try eq(compiled.graph["edges"]?.arrayValue?.count, 0, "muted 边编译期跳过")
            _ = try engine.updateEdge(p.id, edge.id, ["muted": false])
            compiled = try core.compileGraph()
            try eq(compiled.graph["edges"]?.arrayValue?.count, 1)
        }
    }

    it("hardware: tone 信号发生器节点端到端(端点启停与电平跟随)") {
        try withFakeCore { engine, core in
            let box = EventBox(engine)
            let p = try engine.addProfile(["name": "T", "active": true])
            let tone = try engine.addNode(p.id, ["kind": "tone"])
            let rec = try engine.addNode(p.id, ["kind": "recorder", "inChannels": 2])
            _ = try engine.addEdge(p.id, ["from": ["node": .string(tone.id), "ch": 0], "to": ["node": .string(rec.id), "ch": 0]])
            core.syncGraphNow()
            try ok(core.coreSources[tone.id] == nil, "off = 端点不启动")
            _ = try engine.updateNode(p.id, tone.id, ["on": true])
            try ok(waitFor { core.coreSources[tone.id] != nil }, "on=true → tone.start")
            try ok(waitFor { box.levels().contains { lv in
                (lv[p.id]?["nodes"]?[tone.id]?["out"]?.doubleValue ?? 0) > 0.1
            } }, "源电平上报(假核 0.35 rms)")
            _ = try engine.updateNode(p.id, tone.id, ["on": false])
            try ok(waitFor { core.coreSources[tone.id] == nil }, "off → source.stop")
        }
    }

    it("hardware: recorder 节点录制输入总线为 WAV(仅生效 Profile)") {
        try withFakeCore { engine, core in
            let p = try engine.addProfile(["name": "Rec", "active": true])
            let tone = try engine.addNode(p.id, ["kind": "tone", "on": true])
            let rec = try engine.addNode(p.id, ["kind": "recorder", "inChannels": 2])
            _ = try engine.addEdge(p.id, ["from": ["node": .string(tone.id), "ch": 0], "to": ["node": .string(rec.id), "ch": 0]])
            let started = try core.recordStart(rec.id)
            try eq(started["channels"]?.intValue, 2)
            waitMs(300)
            let stopped = try core.recordStop(rec.id)
            let file = stopped["wav"]?["file"]?.stringValue ?? ""
            try ok(fileExists(file), "WAV 已写出")
            let frames = stopped["wav"]?["frames"]?.intValue ?? 0
            try ok(frames >= 4800, "帧数下限(假核至少 100ms)")
            // 非录音机节点拒绝
            try throwsMatch("录音机") { _ = try core.recordStart(tone.id) }
        }
    }

    it("hardware: vdevices CRUD(va.create/update/remove)+ 节点同步上画布") {
        try withFakeCore { engine, core in
            let created = try core.vaCreate(name: "TestCard", channels: 4)
            let uid = created["uid"]?.stringValue ?? ""
            try ok(uid.hasPrefix("SonicanvasVA_"), "驱动 uid 前缀")
            try ok(waitFor { core.devices.contains { $0["uid"]?.stringValue == uid } }, "devices.changed → 设备表更新")
            // 节点上画布(REST vdevices 路由同款逻辑),随后归一化同步 uid/通道
            let p = try engine.addProfile(["name": "V", "active": true])
            _ = try engine.addNode(p.id, ["kind": "soundcard",
                "device": .obj([("id", .string(slugName(created["name"]?.stringValue ?? "TestCard"))), ("name", created["name"] ?? .null), ("uid", created["uid"] ?? .null)]),
                "channels": 4])
            _ = normalizeSoundcards(engine, core.devices)
            try ok(engine.getProfile(p.id)?.nodes.contains { $0.kind == "soundcard" } == true, "soundcard 节点在画布")
            // 通道数更新(无连线时)
            _ = try core.vaUpdate(uid, channels: 8, name: nil)
            try ok(waitFor { core.devices.first { $0["uid"]?.stringValue == uid }?["inputs"]?.intValue == 8 })
            _ = normalizeSoundcards(engine, core.devices)
            try ok(engine.getProfile(p.id)!.nodes.contains { $0.kind == "soundcard" && $0.channels == 8 }, "通道数跟随设备")
            // 删除 → 节点按 uid 清除
            _ = try core.vaRemove(uid)
            _ = removeSoundcardNodesByUid(engine, uid)
            try ok(!engine.getProfile(p.id)!.nodes.contains { $0.kind == "soundcard" }, "删卡连带移除节点")
        }
    }

    it("hardware: 系统设备控制(音量/静音)+ 声卡输入静音全链路") {
        try withFakeCore { engine, core in
            let res = try core.setDeviceControl(51, "output", volume: 0.4)
            try eq(res["volume"]?.doubleValue ?? 0, 0.4, tolerance: 0.001)
            // 不支持的音量(Fake Mic inVolume=null)报错
            try throwsMatch("volume") { _ = try core.setDeviceControl(50, "input", volume: 0.5) }
            // 输入静音
            _ = try core.setDeviceControl(50, "input", mute: true)
            let devs = core.devicesList() ?? []
            try eq(devs.first { $0["id"]?.intValue == 50 }?["inputMuted"]?.boolValue, true, "inputMuted 全链路可见")
        }
    }

    it("hardware: 默认设备切换(POST system.setDefault 语义)与 defaults.changed") {
        try withFakeCore { engine, core in
            _ = try core.setDefaultDevice(52, "output")
            try eq(core.defaults?["output"]?.intValue, 52)
            try ok(core.devices.first { $0["id"]?.intValue == 52 }?["defaultOutput"]?.boolValue == true, "徽标全链路移动")
        }
    }

    it("hardware: MIDI 列表/键盘注入(graph.midi 路由命中才送达)") {
        try withFakeCore { engine, core in
            let midi = core.midiList()
            try ok((midi["devices"]?.arrayValue ?? []).contains { $0["name"]?.stringValue == "Fake MIDI Keys" })
            let p = try engine.addProfile(["name": "MIDI", "active": true])
            let keys = try engine.addNode(p.id, ["kind": "midi", "device": .obj([("id", .string("keyboard")), ("virtual", true)])])
            let synth = try engine.addNode(p.id, ["kind": "plugin", "inChannels": 0,
                "plugin": ["format": "clap", "id": "synth", "path": "/fake/Synth.clap", "notes": true]])
            // midi → 乐器插件连线
            _ = try engine.addEdge(p.id, ["from": ["node": .string(keys.id), "ch": 0], "to": ["node": .string(synth.id), "ch": 0], "midi": true])
            let compiled = try core.compileGraph()
            let routes = compiled.graph["midi"]?.arrayValue ?? []
            try eq(routes.count, 1)
            try eq(routes[0]["targets"]?.arrayValue?.count, 1, "seq/midi 路由目标 = 乐器节点")
            core.syncGraphNow()
            // 键盘注入送达(假核按 graph.midi 路由判定 delivered)
            let res = try core.midiNote(keys.id, on: true, note: 60)
            try ok(res["delivered"]?.boolValue == true, "路由命中送达")
        }
    }

    it("hardware: tone 注入的图节点带 source 键(核内 driveMix 靠它找源)") {
        try withFakeCore { engine, core in
            let p = try engine.addProfile(["name": "Inj", "active": true])
            let rec = try engine.addNode(p.id, ["kind": "recorder", "inChannels": 2])
            let tone = try eNode(engine, p.id, "tone")
            _ = try engine.addEdge(p.id, ["from": ["node": .string(tone.id), "ch": 0], "to": ["node": .string(rec.id), "ch": 0]])
            core.syncGraphNow()
            let capture = CaptureMixCore(engine: engine, helperCmd: core.helperCmd)
            _ = try capture.tone(p.id, freq: 440, ms: 100, amp: 0.5)
            let injNode = (capture.lastGraph["nodes"]?.arrayValue ?? []).first { ($0["key"]?.stringValue ?? "").hasPrefix("tone:") }
            try ok(injNode?["source"]?.stringValue?.hasPrefix("tone:") == true, "注入节点带 source 键")
            try ok(injNode?["kind"]?.stringValue == "source")
        }
    }

    it("hardware: 双向设备拆分语义 —— soundcard 节点双端点(采集 + 播放)") {
        try withFakeCore { engine, core in
            let p = try engine.addProfile(["name": "SC", "active": true])
            let card = try engine.addNode(p.id, ["kind": "soundcard", "device": ["id": "hw_sonicanvasva_fake_card", "name": "SonicanvasVA Fake Card", "uid": "SonicanvasVA_FAKEUID0001_UID"], "channels": 2])
            let compiled = try core.compileGraph()
            try ok(compiled.needSources[card.id]?["method"]?.stringValue == "capture.start", "采集端点")
            try ok(compiled.needOutputs["hw:53"] != nil, "播放端点 hw:<id>")
            let node = (compiled.graph["nodes"]?.arrayValue ?? []).first { $0["key"]?.stringValue == card.id }
            try eq(node?["kind"]?.stringValue, "soundcard")
            try eq(node?["target"]?.stringValue, "hw:53")
            try eq(node?["source"]?.stringValue, card.id)
        }
    }

    it("hardware: 输出设备节点作为转发目标 → 环回输出端点启动") {
        try withFakeCore { engine, core in
            let p = try engine.addProfile(["name": "Out", "active": true])
            let tone = try eNode(engine, p.id, "tone")
            let out = try engine.addNode(p.id, ["kind": "device", "device": ["id": "hw_blackhole_fake_out", "name": "BlackHole Fake (Output)"]])
            _ = try engine.addEdge(p.id, ["from": ["node": .string(tone.id), "ch": 0], "to": ["node": .string(out.id), "ch": 0]])
            core.syncGraphNow()
            try ok(waitFor { core.coreOutputs["hw:52"] != nil }, "输出端点 hw:52 启动")
            // 移除源节点停止 capture 端点(tone 端点随图移除)
            _ = try engine.removeNode(p.id, tone.id)
            core.syncGraphNow()
            try ok(waitFor { core.coreSources[tone.id] == nil }, "源端点停止")
        }
    }

    it("hardware: 移除节点停止全部相关端点") {
        try withFakeCore { engine, core in
            let p = try engine.addProfile(["name": "Rm", "active": true])
            let mic = try engine.addNode(p.id, ["kind": "input", "device": ["id": "hw_fake_mic_in", "name": "Fake Mic (Input)"]])
            let rec = try engine.addNode(p.id, ["kind": "recorder", "inChannels": 2])
            _ = try engine.addEdge(p.id, ["from": ["node": .string(mic.id), "ch": 0], "to": ["node": .string(rec.id), "ch": 0]])
            core.syncGraphNow()
            try ok(waitFor { core.coreSources[mic.id] != nil })
            _ = try engine.removeNode(p.id, mic.id)
            core.syncGraphNow()
            try ok(waitFor { core.coreSources[mic.id] == nil }, "capture 停止")
        }
    }

    it("hardware: SEQ 音序器节点(参数编译负载 + MIDI 线路由)") {
        try withFakeCore { engine, core in
            let p = try engine.addProfile(["name": "SEQ", "active": true])
            let seq = try engine.addNode(p.id, ["kind": "seq", "bpm": 140, "division": 2, "gate": 0.5, "playing": true])
            let synth = try engine.addNode(p.id, ["kind": "plugin", "inChannels": 0,
                "plugin": ["format": "clap", "id": "synth", "path": "/fake/Synth.clap", "notes": true]])
            _ = try engine.addEdge(p.id, ["from": ["node": .string(seq.id), "ch": 0], "to": ["node": .string(synth.id), "ch": 0], "midi": true])
            let compiled = try core.compileGraph()
            let node = (compiled.graph["nodes"]?.arrayValue ?? []).first { $0["key"]?.stringValue == seq.id }
            try eq(node?["kind"]?.stringValue, "seq")
            try eq(node?["seq"]?["bpm"]?.intValue, 140)
            try eq(node?["seq"]?["division"]?.intValue, 2)
            try ok(node?["seq"]?["playing"]?.boolValue == true)
            try eq((node?["seq"]?["steps"]?.arrayValue ?? []).count, 16)
            try eq(node?["seqTargets"]?.arrayValue?.count, 1, "MIDI 路由目标")
            // 单步 PATCH
            _ = try engine.updateNode(p.id, seq.id, ["step": ["i": 3, "on": true, "note": 64]])
            let compiled2 = try core.compileGraph()
            let node2 = (compiled2.graph["nodes"]?.arrayValue ?? []).first { $0["key"]?.stringValue == seq.id }
            let steps = node2?["seq"]?["steps"]?.arrayValue ?? []
            try eq(steps[3][0]?.intValue, 1, "step 3 on")
            try eq(steps[3][1]?.intValue, 64)
        }
    }

    it("hardware: 环回设备解析优先级(SonicanvasVA uid > BlackHole > 名字含 loopback/sonicanvas > virtual)") {
        try withFakeCore { engine, core in
            let loop = core.findLoopbackDevice()
            try eq(loop?["id"]?.intValue, 53, "SonicanvasVA 卡最优先")
        }
    }
}

/// 便捷:建节点。
func eNode(_ engine: RoutingEngine, _ pid: String, _ kind: String) throws -> Node {
    try engine.addNode(pid, ["kind": .string(kind)])
}

/// 捕获 mix.set 图的桩核(不 spawn 进程;call 全部本地应答)。
class CaptureMixCore: AudioCore {
    var lastGraph: JSONValue = .object([:])
    override func call(_ method: String, _ params: [String: JSONValue], _ timeoutMs: Int = 8000) throws -> JSONValue {
        if method == "mix.set" { lastGraph = .object(params) }
        if method == "core.hello" { return .object(["devices": .array([])]) }
        return .object([:])
    }
}

extension Double {
    var intValue: Int? {
        if self == rounded() { return Int(self) }
        return nil
    }
}

/// eq 的容差版本
func eq(_ a: Double, _ b: Double, tolerance: Double, _ note: String = "") throws {
    if abs(a - b) > tolerance { throw TestFailure(message: "\(note) — expect \(b)±\(tolerance), got \(a)") }
}
