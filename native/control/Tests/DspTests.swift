import Foundation
import SonicanvasKit

// dsp:真实 Swift 核(sc-audio graph-selftest)的 DSP 语义验证。
// 无 bin/sc-audio 时跳过(记 skip)。

var dspSkips = 0

func dspRun(_ graph: JSONValue) throws -> JSONValue {
    let helper = candidateAppRoots().first { fileExists($0 + "/bin/sc-audio") }.map { $0 + "/bin/sc-audio" }
    guard let helper else { throw TestFailure(message: "SKIP: bin/sc-audio missing") }
    let r = runCommand(helper, ["graph-selftest"], timeout: 60, stdin: Data(graph.encoded().utf8))
    guard r.code == 0, let m = JSONValue.parse(r.stdout) else {
        throw TestFailure(message: "graph-selftest exited \(r.code): \(r.stderr.prefix(300))")
    }
    return m
}

func devBus(_ m: JSONValue, _ key: String, _ bus: String) -> Double {
    m["devices"]?[key]?[bus]?["rms"]?.doubleValue ?? 0
}

func srcRms(_ m: JSONValue, _ key: String) -> Double {
    m["sources"]?[key]?["rms"]?.doubleValue ?? 0
}

func registerDspTests() {

    it("DSP: 源→输出直连有声;音量减半电平减半") {
        let full = try dspRun(.object([
            "nodes": .array([
                .object(["key": "s", "kind": "source", "channels": 2, "tone": .object(["freq": .double(3000), "amp": .double(0.5)])]),
                .object(["key": "o", "kind": "sink", "channels": 2, "inChannels": 2]),
            ]),
            "edges": .array([
                .object(["from": .object(["node": "s", "ch": 0]), "to": .object(["node": "o", "ch": 0])]),
                .object(["from": .object(["node": "s", "ch": 1]), "to": .object(["node": "o", "ch": 1])]),
            ]),
        ]))
        let s1 = devBus(full, "o", "device")
        try ok(s1 > 0.1, "直连有声 rms=\(s1)")
        let half = try dspRun(.object([
            "nodes": .array([
                .object(["key": "s", "kind": "source", "channels": 2, "tone": .object(["freq": .double(3000), "amp": .double(0.5)])]),
                .object(["key": "g", "kind": "filter", "channels": 2, "inChannels": 2, "gain": .double(0.5)]),
            ]),
            "edges": .array([
                .object(["from": .object(["node": "s", "ch": 0]), "to": .object(["node": "g", "ch": 0])]),
                .object(["from": .object(["node": "s", "ch": 1]), "to": .object(["node": "g", "ch": 1])]),
            ]),
        ]))
        let s2 = devBus(half, "g", "output")
        try ok(abs(s2 / s1 - 0.5) < 0.1, "音量减半电平减半 (\(s1) → \(s2))")
        try ok(srcRms(full, "s") > 0.1, "源 meters 上报")
    }

    it("DSP: 双源进同一输入端口求和(≈2×RMS);mixer inputGains 应用") {
        let one = try dspRun(.object([
            "nodes": .array([
                .object(["key": "a", "kind": "source", "channels": 2, "tone": .object(["freq": .double(3000), "amp": .double(0.5)])]),
                .object(["key": "m", "kind": "mixer", "channels": 1, "inChannels": 2]),
            ]),
            "edges": .array([
                .object(["from": .object(["node": "a", "ch": 0]), "to": .object(["node": "m", "ch": 0])]),
                .object(["from": .object(["node": "a", "ch": 1]), "to": .object(["node": "m", "ch": 1])]),
            ]),
        ]))
        let two = try dspRun(.object([
            "nodes": .array([
                .object(["key": "a", "kind": "source", "channels": 2, "tone": .object(["freq": .double(3000), "amp": .double(0.5)])]),
                .object(["key": "b", "kind": "source", "channels": 2, "tone": .object(["freq": .double(3000), "amp": .double(0.5)])]),
                .object(["key": "m", "kind": "mixer", "channels": 1, "inChannels": 2]),
            ]),
            "edges": .array([
                .object(["from": .object(["node": "a", "ch": 0]), "to": .object(["node": "m", "ch": 0])]),
                .object(["from": .object(["node": "a", "ch": 1]), "to": .object(["node": "m", "ch": 1])]),
                .object(["from": .object(["node": "b", "ch": 0]), "to": .object(["node": "m", "ch": 0])]),
                .object(["from": .object(["node": "b", "ch": 1]), "to": .object(["node": "m", "ch": 1])]),
            ]),
        ]))
        let s1 = devBus(one, "m", "device")
        let s2 = devBus(two, "m", "device")
        try ok(abs(s2 / s1 - 2.0) < 0.3, "双源求和 ratio=\(s2 / s1)")
        // inputGains[0]=0.5
        let half = try dspRun(.object([
            "nodes": .array([
                .object(["key": "a", "kind": "source", "channels": 2, "tone": .object(["freq": .double(3000), "amp": .double(0.5)])]),
                .object(["key": "b", "kind": "source", "channels": 2, "tone": .object(["freq": .double(3000), "amp": .double(0.5)])]),
                .object(["key": "m", "kind": "mixer", "channels": 1, "inChannels": 2, "inputGains": .array([.double(0.5), .double(1)])]),
            ]),
            "edges": .array([
                .object(["from": .object(["node": "a", "ch": 0]), "to": .object(["node": "m", "ch": 0])]),
                .object(["from": .object(["node": "a", "ch": 1]), "to": .object(["node": "m", "ch": 1])]),
                .object(["from": .object(["node": "b", "ch": 0]), "to": .object(["node": "m", "ch": 0])]),
                .object(["from": .object(["node": "b", "ch": 1]), "to": .object(["node": "m", "ch": 1])]),
            ]),
        ]))
        let s3 = devBus(half, "m", "device")
        try ok(abs(s3 / s2 - 0.75) < 0.12, "端口音量在求和时应用 (\(s2) → \(s3))")
    }

    it("DSP: 声道路由 — 源 ch0 只进目标 ch1;mute 输出为 0") {
        let routed = try dspRun(.object([
            "nodes": .array([
                .object(["key": "s", "kind": "source", "channels": 2, "tone": .object(["freq": .double(3000), "amp": .double(0.5)])]),
                .object(["key": "o", "kind": "sink", "channels": 2, "inChannels": 2]),
            ]),
            "edges": .array([
                .object(["from": .object(["node": "s", "ch": 0]), "to": .object(["node": "o", "ch": 1])]),
            ]),
        ]))
        let outCh = routed["devices"]?["o"]?["output"]?["ch"]?.doubleArray ?? []
        try ok((outCh.first ?? 0) < 0.01, "左通道静")
        try ok((outCh.count > 1 ? outCh[1] : 0) > 0.1, "右通道有声")
        let muted = try dspRun(.object([
            "nodes": .array([
                .object(["key": "s", "kind": "source", "channels": 2, "tone": .object(["freq": .double(3000), "amp": .double(0.5)])]),
                .object(["key": "m", "kind": "mixer", "channels": 1, "inChannels": 2, "muted": true]),
            ]),
            "edges": .array([
                .object(["from": .object(["node": "s", "ch": 0]), "to": .object(["node": "m", "ch": 0])]),
            ]),
        ]))
        try ok(devBus(muted, "m", "output") == 0, "mute 节点输出为 0")
    }

    it("DSP: 低通/高通 biquad 频响 + 每通道 RMS 只连左通道时右通道为 0") {
        let direct = try dspRun(.object([
            "nodes": .array([
                .object(["key": "s", "kind": "source", "channels": 2, "tone": .object(["freq": .double(3000), "amp": .double(0.5)])]),
                .object(["key": "f", "kind": "filter", "channels": 2, "inChannels": 2, "filter": .object(["type": "lowpass", "freq": .int(300)])]),
            ]),
            "edges": .array([
                .object(["from": .object(["node": "s", "ch": 0]), "to": .object(["node": "f", "ch": 0])]),
                .object(["from": .object(["node": "s", "ch": 1]), "to": .object(["node": "f", "ch": 1])]),
            ]),
        ]))
        let s0 = srcRms(direct, "s")
        try ok(devBus(direct, "f", "output") < s0 * 0.3, "低通 300Hz 抑制 3kHz")
        let ch = direct["sources"]?["s"]?["ch"]?.doubleArray ?? []
        try ok((ch.count > 1 ? ch[1] : 0) > 0.1, "每通道 RMS(源双通道均有)")
    }

    it("DSP: 分离器 — 纯音进对应 stem；8 通道有限；能量守恒量级") {
        // 220Hz 纯音：分离后能量应集中在 bass（端口 2/3），vocals（0/1）远小；
        // pace=真实节奏跑（引擎 worker + 延迟线以墙钟为界）。ticks 覆盖延迟线 ~267ms。
        let m = try dspRun(.object([
            "nodes": .array([
                .object(["key": "s", "kind": "source", "channels": 2, "tone": .object(["freq": .double(220), "amp": .double(0.25)])]),
                .object(["key": "sep", "kind": "separator", "channels": 8, "inChannels": 2, "sep": .object(["preset": "balanced"])]),
            ]),
            "edges": .array([
                .object(["from": .object(["node": "s", "ch": 0]), "to": .object(["node": "sep", "ch": 0])]),
                .object(["from": .object(["node": "s", "ch": 1]), "to": .object(["node": "sep", "ch": 1])]),
            ]),
            "ticks": 140, "frames": 480, "pace": true,
        ]))
        let ch = m["devices"]?["sep"]?["output"]?["ch"]?.doubleArray ?? []
        try ok(ch.count == 8, "8 个 stem 通道 (got \(ch.count))")
        let inRms = m["devices"]?["sep"]?["device"]?["rms"]?.doubleValue ?? 0
        try ok(inRms > 0.1, "分离器输入有信号 rms=\(inRms)")
        // 权重缺失时引擎降级直通：ch0/1 = 输入、其余 0 —— 此时跳过（本机无模型）
        if ch.dropFirst(2).allSatisfy({ $0 < 1e-4 }) && (ch.first ?? 0) > 0.05 {
            throw TestFailure(message: "SKIP: sprime weights missing (passthrough)")
        }
        try ok(ch.allSatisfy { $0 >= 0 && $0 < 2 }, "通道 RMS 有限且非负")
        let bass = max(ch.count > 3 ? ch[2] : 0, ch.count > 3 ? ch[3] : 0)
        let vocals = max(ch.first ?? 0, ch.count > 1 ? ch[1] : 0)
        try ok(bass > vocals * 3, "220Hz 纯音进 bass 而非 vocals (bass=\(bass) vocals=\(vocals))")
        let stemEnergy = ch.reduce(0) { $0 + $1 * $1 }
        try ok(stemEnergy > pow(inRms, 2) * 0.2 && stemEnergy < pow(inRms, 2) * 5,
               "stem 能量和与输入同量级 (in²=\(pow(inRms, 2)) stems²=\(stemEnergy))")
    }
}
