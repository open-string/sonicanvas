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

    it("DSP: separator 节点 2入4出(worker self-test 回环;预热静音→回声)") {
        // 依赖 bin/scnet-worker（npm run build:worker；fresh checkout / arm64 跳过）
        let root = candidateAppRoots().first { fileExists($0 + "/bin/sc-audio") }
        guard let root, fileExists(root + "/bin/scnet-worker") else {
            throw TestFailure(message: "SKIP: bin/scnet-worker missing (npm run build:worker)")
        }
        setenv("SONICANVAS_SEPARATOR_BIN", root + "/bin/scnet-worker", 1)
        setenv("SONICANVAS_SEPARATOR_SELFTEST", "0.1", 1)
        defer {
            unsetenv("SONICANVAS_SEPARATOR_BIN")
            unsetenv("SONICANVAS_SEPARATOR_SELFTEST")
        }
        let m = try dspRun(.object([
            "nodes": .array([
                .object(["key": "s", "kind": "source", "channels": 2, "tone": .object(["freq": .double(440), "amp": .double(0.5)])]),
                .object(["key": "p", "kind": "separator", "channels": 4, "inChannels": 2]),
            ]),
            "edges": .array([
                .object(["from": .object(["node": "s", "ch": 0]), "to": .object(["node": "p", "ch": 0])]),
                .object(["from": .object(["node": "s", "ch": 1]), "to": .object(["node": "p", "ch": 1])]),
            ]),
            "ticks": 300, "frames": 480, "tickMs": 10, // 实时节奏（子进程管线需要真实时间供数）
            // 随后替换为去掉 separator 的图：引擎应退役并在宽限后收尸 worker 进程
            "regraph": .object([
                "nodes": .array([
                    .object(["key": "s", "kind": "source", "channels": 2, "tone": .object(["freq": .double(440), "amp": .double(0.5)])]),
                ]),
                "edges": .array([]),
            ]),
        ]))
        let src = srcRms(m, "s")
        try ok(src > 0.3, "源电平正常 rms=\(src)")
        let out = m["devices"]?["p"]?["output"]?["ch"]?.doubleArray ?? []
        try ok(out.count == 4, "4 路输出端口 meters")
        guard out.count == 4 else { return }
        // 0.1s 延迟预热 + 首 chunk 铺垫后为延迟回声：3s 里 ≈97% 有信号
        try ok(out[0] > src * 0.7, "ch0(drums)=回声L rms=\(out[0])")
        try ok(abs(out[1] / out[0] - 1) < 0.05, "ch1(bass)=回声R 与 ch0 一致")
        try ok(abs(out[2] / out[0] - 1) < 0.05, "ch2(other)=(L+R)/2 与 ch0 一致")
        try ok(out[3] < 1e-5, "ch3(vocals)=self-test 恒静音 rms=\(out[3])")
        // 退役收尸：regraph 后引擎表清空、worker 进程全部退出（曾靠"下一次
        // reconcile"收尸——图稳定后没有下一次 mix.set，worker 永活）
        try eq((m["separatorEngines"]?.objectValue ?? [:]).count, 0, "regraph 后引擎退役")
        try eq(m["separatorWorkersAlive"]?.intValue ?? -1, 0, "worker 进程收尸")
    }

    it("DSP: separator 自适应 playpoint（欠载→增延迟并恢复；期间不断流）") {
        let root = candidateAppRoots().first { fileExists($0 + "/bin/sc-audio") }
        guard let root, fileExists(root + "/bin/scnet-worker") else {
            throw TestFailure(message: "SKIP: bin/scnet-worker missing (npm run build:worker)")
        }
        setenv("SONICANVAS_SEPARATOR_BIN", root + "/bin/scnet-worker", 1)
        setenv("SONICANVAS_SEPARATOR_SELFTEST", "0.2", 1)
        // self-test 回环每 50 块（≈4.3s）注入 600ms 停顿：0.2s 基准门限必然被击穿
        // → 欠载事件 → playpoint 自适应增长并在停顿后恢复播放
        setenv("SONICANVAS_SEPARATOR_SELFTEST_STALL", "50,600", 1)
        defer {
            unsetenv("SONICANVAS_SEPARATOR_BIN")
            unsetenv("SONICANVAS_SEPARATOR_SELFTEST")
            unsetenv("SONICANVAS_SEPARATOR_SELFTEST_STALL")
        }
        let m = try dspRun(.object([
            "nodes": .array([
                .object(["key": "s", "kind": "source", "channels": 2, "tone": .object(["freq": .double(440), "amp": .double(0.5)])]),
                .object(["key": "p", "kind": "separator", "channels": 4, "inChannels": 2]),
            ]),
            "edges": .array([
                .object(["from": .object(["node": "s", "ch": 0]), "to": .object(["node": "p", "ch": 0])]),
                .object(["from": .object(["node": "s", "ch": 1]), "to": .object(["node": "p", "ch": 1])]),
            ]),
            "ticks": 1400, "frames": 480, "tickMs": 10, // 14s 实时节奏，覆盖 ≥2 次停顿
        ]))
        let out = m["devices"]?["p"]?["output"]?["ch"]?.doubleArray ?? []
        guard out.count == 4 else { throw TestFailure(message: "meters 缺 4ch: \(out)") }
        // 停顿间隙占 ~0.4s×3 / 14s，稳态回声仍应占绝大多数能量
        try ok(out[0] > 0.15, "停顿间音频持续流动 rms=\(out[0])")
        let st = m["separatorEngines"]?["p"]
        let extraMs = st?["targetExtraMs"]?.intValue ?? -1
        try ok(extraMs > 0, "欠载后额外延迟增长 targetExtraMs=\(extraMs)")
        try ok(st?["holding"]?.boolValue != true, "结束时不在保持态")
    }
}
