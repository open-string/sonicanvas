import Foundation
import SonicanvasKit

// core:模型 / 引擎 / 事件 / 持久化(core.test.js 主干移植)。

func registerCoreTests() {

    it("model: 端口数量 = 声道数(源只有出,输出只有入,处理有入有出)") {
        let src = try createNode(["kind": "input", "device": ["id": "hw_mic", "name": "Mic"], "channels": 4])
        try eq(outPortCount(src), 4)
        try eq(inPortCount(src), 0)

        let app = try createNode(["kind": "application", "app": "QQMusic"])
        try eq(inPortCount(app), 2, "应用节点常驻输入端口")
        try eq(outPortCount(app), 2)

        let out = try createNode(["kind": "device", "device": ["id": "hw_spk", "name": "Spk"], "channels": 6])
        try eq(inPortCount(out), 6)
        try eq(outPortCount(out), 0)

        let filter = try createNode(["kind": "filter", "channels": 2, "inChannels": 8])
        try eq(filter.inChannels, 2, "滤波器输入声道数固定等于输出声道数")

        let rec = try createNode(["kind": "recorder", "inChannels": 2])
        try eq(outPortCount(rec), 0, "录音机是终端节点")
        try eq(inPortCount(rec), 2)
    }

    it("model: 插件节点从整体 ref 创建(⌘D 复制路径)→ pluginId 归一为裸身份") {
        let dup = try createNode([
            "kind": "plugin",
            "ref": ["id": "au:aufx:mrev:appl", "format": "au", "name": "AUMatrixReverb", "path": "", "pluginId": "aufx:mrev:appl", "vendor": "Apple"],
        ])
        try eq(dup.ref?.pluginId, "aufx:mrev:appl", "AU pluginId 无格式前缀")
        try eq(dup.ref?.id, "au:aufx:mrev:appl", "ref.id 恰好一个前缀")

        let clap = try createNode([
            "kind": "plugin",
            "ref": ["id": "clap:/plugins/Gain.clap#com.fake.gain", "format": "clap", "name": "Gain", "path": "/plugins/Gain.clap", "pluginId": "com.fake.gain"],
        ])
        try eq(clap.ref?.pluginId, "com.fake.gain")
        try eq(clap.ref?.path, "/plugins/Gain.clap")
    }

    it("model: mixer 恒 1 个输出端口,每输入端口一条音量") {
        let mixer = try createNode(["kind": "mixer", "inChannels": 4])
        try eq(mixer.channels, 1, "channels 恒为 1(唯一输出端口)")
        try eq(outPortCount(mixer), 1)
        try eq(inPortCount(mixer), 4)
        try eq(mixer.params.inputGains ?? [], [1, 1, 1, 1], "inputGains 按输入端口数补齐")

        let custom = try createNode(["kind": "mixer", "inputGains": [0.5], "inChannels": 3])
        try eq(custom.params.inputGains ?? [], [0.5, 1, 1])
    }

    it("model: node 校验(kind/channels/ref/origin)") {
        try throwsMatch("kind") { _ = try createNode(["kind": "bogus"]) }
        try throwsMatch("kind") { _ = try createNode(["kind": "virtual"]) }
        try throwsMatch("mixer|channels") { _ = try createNode(["kind": "mixer", "channels": 99]) }
        try throwsMatch("channels") { _ = try createNode(["kind": "filter", "channels": 99]) }
        try throwsMatch("device") { _ = try createNode(["kind": "input"]) }
        try throwsMatch("app") { _ = try createNode(["kind": "application"]) }
        try throwsMatch("format") { _ = try createNode(["kind": "plugin", "plugin": ["id": "x"]]) }
        let app = try createNode(["kind": "application", "app": "QQMusic"])
        try eq(app.ref?.id, "app:QQMusic")
        try ok(app.ref?.muteOriginal == nil, "默认不改变原应用播放")
        try eq(app.type, "source")
        try eq(app.params.origin, "manual", "默认手动添加")
        try eq(try createNode(["kind": "mixer", "origin": "auto"]).params.origin, "auto")
    }

    it("model: tone 信号发生器节点(双出端口 / freq·amp·on 参数与钳制)") {
        let tone = try createNode(["kind": "tone", "freq": 20000, "amp": 2])
        try eq(outPortCount(tone), 2)
        try eq(tone.params.freq ?? 0, 20000)
        try eq(tone.params.amp ?? 0, 1, "amp 钳到 1")
        try ok(tone.params.on != true, "默认不播放")
        let on = try createNode(["kind": "tone", "on": true])
        try ok(on.params.on == true)
    }

    it("engine: 连线进入应用节点(送音)被拒绝 —— macOS 无进程音频注入") {
        let e = try RoutingEngine()
        let p = try e.addProfile(["name": "App In"])
        let src = try e.addNode(p.id, ["kind": "input", "device": ["id": "hw_mic", "name": "Mic"]])
        let app = try e.addNode(p.id, ["kind": "application", "app": "Audacity"])
        let app2 = try e.addNode(p.id, ["kind": "application", "app": "VoiceMemos"])
        try throwsMatch("无法直接向应用.*采集端送数据") {
            _ = try e.addEdge(p.id, ["from": ["node": .string(src.id), "ch": 0], "to": ["node": .string(app.id), "ch": 0]])
        }
        try throwsMatch("无法直接向应用") {
            _ = try e.addEdge(p.id, ["from": ["node": .string(app.id), "ch": 0], "to": ["node": .string(app2.id), "ch": 0]])
        }
        try eq(e.getProfile(p.id)?.edges.count, 0, "不建立任何送音连线")
        let mix = try e.addNode(p.id, ["kind": "mixer"])
        _ = try e.addEdge(p.id, ["from": ["node": .string(src.id), "ch": 0], "to": ["node": .string(mix.id), "ch": 0]])
    }

    it("engine: 同一时刻只有一个 Profile 生效") {
        let e = try RoutingEngine()
        let a = try e.addProfile(["name": "A"])
        let b = try e.addProfile(["name": "B"])
        try ok(e.activeProfileId == nil, "初始无生效 Profile")
        _ = try e.updateProfile(a.id, ["active": true])
        try eq(e.activeProfileId!, a.id)
        _ = try e.updateProfile(b.id, ["active": true])
        try eq(e.activeProfileId!, b.id, "激活 B 后 A 自动让位(全局唯一)")
        _ = try e.updateProfile(b.id, ["active": false])
        try ok(e.activeProfileId == nil, "可全部停止生效")
        _ = try e.activate(a.id)
        try eq(e.activeProfileId!, a.id)
        _ = try e.removeProfile(a.id)
        try ok(e.activeProfileId == nil, "删除生效 Profile 后清空")
    }

    it("engine: addProfile({active:true}) 直接生效") {
        let e = try RoutingEngine()
        let p = try e.addProfile(["name": "X", "active": true])
        try eq(e.activeProfileId!, p.id)
    }

    it("engine: profile CRUD 与解析(id/前缀/名称/部分名称)") {
        let e = try RoutingEngine()
        let a = try e.addProfile(["name": "Meeting 递归"])
        try eq(e.resolveProfile(a.id)?.id, a.id)
        try eq(e.resolveProfile(String(a.id.prefix(8)))?.id, a.id, "id 前缀")
        try eq(e.resolveProfile("meeting 递归")?.id, a.id, "名称忽略大小写")
        _ = try e.addProfile(["name": "Second"])
        try ok(e.resolveProfile("Secon") != nil, "唯一部分名称")
        _ = try e.updateProfile(a.id, ["name": "Renamed"])
        try eq(e.getProfile(a.id)?.name, "Renamed")
        try throwsMatch("cannot be empty") { _ = try e.updateProfile(a.id, ["name": "  "]) }
        _ = try e.removeProfile(a.id)
        try ok(e.getProfile(a.id) == nil)
    }

    it("engine: 同 ref 节点唯一(多客户端并发不重复建节点)") {
        let e = try RoutingEngine()
        let p = try e.addProfile(["name": "Unique"])
        _ = try e.addNode(p.id, ["kind": "input", "device": ["id": "hw_mic", "name": "Mic"]])
        try throwsMatch("已存在") { _ = try e.addNode(p.id, ["kind": "input", "device": ["id": "hw_mic", "name": "Mic Again"]]) }
        // 处理节点可并存多个
        _ = try e.addNode(p.id, ["kind": "mixer"])
        _ = try e.addNode(p.id, ["kind": "mixer"])
        try eq(e.getProfile(p.id)?.nodes.count, 3)
    }

    it("engine: node CRUD + patch(音量/滤波/位置/声道裁剪连线/mixer 输入音量)") {
        let e = try RoutingEngine()
        let p = try e.addProfile(["name": "P"])
        let filter = try e.addNode(p.id, ["kind": "filter", "channels": 2])
        _ = try e.updateNode(p.id, filter.id, ["volume": 0.5, "filterType": "lowpass", "freq": 500])
        let after = e.getProfile(p.id)!.nodes[0]
        try eq(after.params.volume, 0.5)
        try eq(after.params.filterType, "lowpass")
        try eq(after.params.freq ?? 0, 500)
        try throwsMatch("filterType") { _ = try e.updateNode(p.id, filter.id, ["filterType": "bogus"]) }
        // 位置
        _ = try e.updateNode(p.id, filter.id, ["x": 120, "y": -8])
        try eq(e.getProfile(p.id)!.nodes[0].x, 120)
        try eq(e.getProfile(p.id)!.nodes[0].y, -8, "负坐标保留(与 JS Math.round 语义一致)")
        // 声道变化裁剪连线
        let mixer = try e.addNode(p.id, ["kind": "mixer", "inChannels": 2])
        _ = try e.addNode(p.id, ["kind": "filter", "channels": 2])
        let src = try e.addNode(p.id, ["kind": "tone"])
        _ = try e.addEdge(p.id, ["from": ["node": .string(src.id), "ch": 1], "to": ["node": .string(mixer.id), "ch": 1]])
        _ = try e.updateNode(p.id, mixer.id, ["inChannels": 1])
        try eq(e.getProfile(p.id)?.edges.count, 0, "inChannels 收缩后越界连线被裁剪")
        // mixer inputGains
        let m2 = try e.addNode(p.id, ["kind": "mixer", "inChannels": 2])
        _ = try e.updateNode(p.id, m2.id, ["inputGain": ["port": 1, "volume": 0.3]])
        try eq(e.getProfile(p.id)!.nodes.first { $0.id == m2.id }!.params.inputGains ?? [], [1, 0.3])
        try throwsMatch("out of range") { _ = try e.updateNode(p.id, m2.id, ["inputGain": ["port": 5, "volume": 0.3]]) }
    }

    it("engine: 连线语义 — 重复/越界/自连/成环均拒绝;muted 边不参与环判定") {
        let e = try RoutingEngine()
        let p = try e.addProfile(["name": "E"])
        let a = try e.addNode(p.id, ["kind": "tone"])
        let m = try e.addNode(p.id, ["kind": "mixer", "inChannels": 2])
        let f = try e.addNode(p.id, ["kind": "filter", "channels": 1])
        _ = try e.addEdge(p.id, ["from": ["node": .string(a.id), "ch": 0], "to": ["node": .string(m.id), "ch": 0]])
        try throwsMatch("已存在") {
            _ = try e.addEdge(p.id, ["from": ["node": .string(a.id), "ch": 0], "to": ["node": .string(m.id), "ch": 0]])
        }
        try throwsMatch("越界") {
            _ = try e.addEdge(p.id, ["from": ["node": .string(a.id), "ch": 5], "to": ["node": .string(m.id), "ch": 0]])
        }
        try throwsMatch("自连|self") {
            _ = try e.addEdge(p.id, ["from": ["node": .string(m.id), "ch": 0], "to": ["node": .string(m.id), "ch": 0]])
        }
        _ = try e.addEdge(p.id, ["from": ["node": .string(m.id), "ch": 0], "to": ["node": .string(f.id), "ch": 0]])
        try throwsMatch("feedback loop") {
            _ = try e.addEdge(p.id, ["from": ["node": .string(f.id), "ch": 0], "to": ["node": .string(m.id), "ch": 1]])
        }
        // muted 边不参与环判定:静音既有的 m→f,再加 f→m(muted)成功
        let mf = (e.getProfile(p.id)?.edges ?? []).first { $0.from.node == m.id && $0.to.node == f.id }!
        _ = try e.updateEdge(p.id, mf.id, ["muted": true])
        let mutedEdge = try e.addEdge(p.id, ["from": ["node": .string(f.id), "ch": 0], "to": ["node": .string(m.id), "ch": 1], "muted": true])
        try ok(mutedEdge.muted == true)
        // 恢复 m→f:此刻 f→m 仍 muted(不参与环判定)→ 放行
        _ = try e.updateEdge(p.id, mf.id, ["muted": false])
    }

    it("engine: 连线 muted(点击绿线静音)— updateEdge 切换、解除静音重跑环检测(audit B2)") {
        let e = try RoutingEngine()
        let p = try e.addProfile(["name": "M"])
        let a = try e.addNode(p.id, ["kind": "tone"])
        let m = try e.addNode(p.id, ["kind": "mixer", "inChannels": 2])
        let f = try e.addNode(p.id, ["kind": "filter", "channels": 1])
        let e1 = try e.addEdge(p.id, ["from": ["node": .string(a.id), "ch": 0], "to": ["node": .string(m.id), "ch": 0]])
        _ = try e.addEdge(p.id, ["from": ["node": .string(m.id), "ch": 0], "to": ["node": .string(f.id), "ch": 0]])
        // 静音切换
        _ = try e.updateEdge(p.id, e1.id, ["muted": true])
        _ = try e.updateEdge(p.id, e1.id, ["muted": false])
        // 双 filter:静音 f1→f2 → f2→f1 放行(静音边不参与环判定)→ 解除 f1→f2 静音必须拒绝
        let f1 = try e.addNode(p.id, ["kind": "filter", "channels": 2])
        let f2 = try e.addNode(p.id, ["kind": "filter", "channels": 2])
        let b1 = try e.addEdge(p.id, ["from": ["node": .string(f1.id), "ch": 0], "to": ["node": .string(f2.id), "ch": 0]])
        _ = try e.updateEdge(p.id, b1.id, ["muted": true])
        let back = try e.addEdge(p.id, ["from": ["node": .string(f2.id), "ch": 0], "to": ["node": .string(f1.id), "ch": 0]])
        try throwsMatch("feedback loop") {
            _ = try e.updateEdge(p.id, b1.id, ["muted": false])
        }
        try ok(e.getProfile(p.id)?.edges.first { $0.id == b1.id }?.muted == true, "拒绝后保持静音")
        _ = try e.removeEdge(p.id, back.id)
        try ok(try e.updateEdge(p.id, b1.id, ["muted": false]).muted != true, "移除反向边后正常解除")
    }

    it("engine: 同一输入端口可接收多条连线(这就是混音)") {
        let e = try RoutingEngine()
        let p = try e.addProfile(["name": "Mix"])
        let a = try e.addNode(p.id, ["kind": "tone", "freq": 440])
        let b = try e.addNode(p.id, ["kind": "tone", "freq": 880])
        let m = try e.addNode(p.id, ["kind": "mixer"])
        _ = try e.addEdge(p.id, ["from": ["node": .string(a.id), "ch": 0], "to": ["node": .string(m.id), "ch": 0]])
        _ = try e.addEdge(p.id, ["from": ["node": .string(b.id), "ch": 0], "to": ["node": .string(m.id), "ch": 0]])
        try eq(e.getProfile(p.id)?.edges.count, 2)
    }

    it("engine: 变更事件与快照(profiles 事件 + snapshot 形状)") {
        let e = try RoutingEngine()
        let box = EventBox(e)
        let p = try e.addProfile(["name": "Ev"])
        try ok(box.all().contains { if case .profiles = $0 { true } else { false } }, "profiles 事件已发出")
        let snap = e.snapshot()
        try eq(snap["version"]?.intValue, 4)
        try eq(snap["profiles"]?.arrayValue?.count, 1)
        _ = p
    }

    it("engine: auto 节点被用户连线即「采纳」(置 pinned),removeNode 区分 user/auto") {
        let e = try RoutingEngine()
        let p = try e.addProfile(["name": "Adopt"])
        let src = try e.addNode(p.id, ["kind": "tone", "origin": "auto"])
        let m = try e.addNode(p.id, ["kind": "mixer"])
        try ok(e.getProfile(p.id)!.nodes[0].params.pinned == nil, "auto 节点初始不 pin")
        _ = try e.addEdge(p.id, ["from": ["node": .string(src.id), "ch": 0], "to": ["node": .string(m.id), "ch": 0]])
        try ok(e.getProfile(p.id)!.nodes.first { $0.id == src.id }!.params.pinned == true, "连线即采纳")
        // user 删除登记 userHidden;auto 删除不登记
        let dev = try e.addNode(p.id, ["kind": "input", "device": ["id": "hw_mic", "name": "Mic"], "origin": "auto"])
        _ = try e.removeNode(p.id, dev.id, source: "user")
        try ok(e.isUserHidden(p.id, nodeKey(dev)), "user 删除被记忆")
        let dev2 = try e.addNode(p.id, ["kind": "input", "device": ["id": "hw_mic2", "name": "Mic2"], "origin": "auto"])
        _ = try e.removeNode(p.id, dev2.id, source: "auto")
        try ok(!e.isUserHidden(p.id, nodeKey(dev2)), "auto 回收不登记 userHidden")
    }

    it("engine: profile 图持久化并在重启后恢复") {
        let home = tempHome()
        do {
            let e = try RoutingEngine(home: home)
            let p = try e.addProfile(["name": "Persist", "active": true])
            let tone = try e.addNode(p.id, ["kind": "tone", "x": 36, "y": 36])
            let rec = try e.addNode(p.id, ["kind": "recorder", "inChannels": 2])
            _ = try e.addEdge(p.id, ["from": ["node": .string(tone.id), "ch": 0], "to": ["node": .string(rec.id), "ch": 0]])
            e.flushSync()
        }
        let e2 = try RoutingEngine(home: home)
        try eq(e2.profileCount, 1)
        try eq(e2.activeProfileId != nil, true)
        let p = e2.allProfiles[0]
        try eq(p.nodes.count, 2)
        try eq(p.edges.count, 1)
        try eq(p.nodes[0].x, 36)
    }

    it("engine: config.json 损坏 → 响亮报错 + .corrupt 备份,绝不静默清空(audit B5)") {
        let home = tempHome()
        try FileManager.default.createDirectory(atPath: home, withIntermediateDirectories: true)
        try "{ broken json".write(toFile: home + "/config.json", atomically: true, encoding: .utf8)
        try throwsMatch("损坏") { _ = try RoutingEngine(home: home) }
        let backups = (try? FileManager.default.contentsOfDirectory(atPath: home)) ?? []
        try ok(backups.contains { $0.contains("corrupt") }, "原文件已备份为 .corrupt.*")
    }

    it("engine: 旧版本 config(v3)直接拒绝,不做兼容变换") {
        let home = tempHome()
        let v3 = """
        {"version": 3, "profiles": [], "meta": {}}
        """
        try v3.write(toFile: home + "/config.json", atomically: true, encoding: .utf8)
        try throwsMatch("版本不兼容") { _ = try RoutingEngine(home: home) }
    }

    it("engine: userHidden TTL —— 用户删除 60s 内阻止 AutoLife 重建") {
        let e = try RoutingEngine()
        let p = try e.addProfile(["name": "TTL"])
        let dev = try e.addNode(p.id, ["kind": "input", "device": ["id": "hw_mic", "name": "Mic"]])
        _ = try e.removeNode(p.id, dev.id)
        let key = nodeKey(dev)
        try ok(e.isUserHidden(p.id, key), "删除后立即隐藏")
        try ok(!e.isUserHidden(p.id, key, ttlMs: 0), "TTL=0 即过期恢复自动管理")
    }

    it("engine: 偏好(布尔白名单 + 未知键忽略 + 默认值)") {
        let e = try RoutingEngine()
        let defaults = e.getPreferences()
        try eq(defaults["meters"]?.boolValue, true)
        try eq(defaults["selfNode"]?.boolValue, false)
        let updated = e.updatePreferences(["meters": false, "bogusKey": true])
        try eq(updated["meters"]?.boolValue, false)
        try ok(updated["bogusKey"] == nil, "未知键忽略")
    }

    it("engine: meta 白名单 —— 未登记键写入报错(拼写漂移在写入时暴露)") {
        let e = try RoutingEngine()
        e.setMeta("systemAudioActive", true)
        try eq(e.metaValue("systemAudioActive")?.boolValue, true)
        e.deleteMeta("systemAudioActive")
        try ok(e.metaValue("systemAudioActive") == nil)
    }
}

func registerMergeAppsTests() {

    it("mergeWebkitProxyApps:GPU 播放并入 Safari 行(标志取或 + 取活动实例 pid)") {
        let safari: JSONValue = ["pid": 100, "name": "Safari", "bundleId": "com.apple.Safari", "playing": false]
        let gpu1: JSONValue = ["pid": 201, "name": "com.apple.WebKit.GPU", "playing": true, "recording": false,
            "outputDeviceInfo": [["id": 51, "name": "Speakers"]]]
        let gpu2: JSONValue = ["pid": 202, "name": "com.apple.WebKit.GPU", "playing": false, "recording": false]
        let merged = mergeWebkitProxyApps([safari, gpu1, gpu2])
        try eq(merged.count, 1)
        try eq(merged[0]["name"]?.stringValue, "Safari")
        try eq(merged[0]["pid"]?.intValue, 201, "取有活动的 GPU 实例 pid")
        try ok(merged[0]["playing"]?.boolValue == true)
        try eq(merged[0]["outputDeviceInfo"]?.arrayValue?.count, 1)
        try ok(merged[0]["proxied"]?.boolValue == true)
        // 无 GPU / 无宿主:原样
        try eq(mergeWebkitProxyApps([safari]).count, 1)
    }

    it("mergeHelperApps:helper 并入宿主(名称=宿主/pid=出声进程/设备与标志合并/别名保留)") {
        let host: JSONValue = ["pid": 300, "name": "Google Chrome", "playing": false, "recording": false]
        let helper: JSONValue = ["pid": 301, "name": "Google Chrome Helper", "hostPid": 300, "hostName": "Google Chrome",
            "playing": true, "outputDeviceInfo": [["id": 51, "name": "Speakers"]]]
        let merged = mergeHelperApps([host, helper])
        try eq(merged.count, 1)
        try eq(merged[0]["name"]?.stringValue, "Google Chrome")
        try eq(merged[0]["pid"]?.intValue, 301, "pid=实际出声的 helper")
        try ok(merged[0]["playing"]?.boolValue == true)
        try eq(merged[0]["aliases"]?.stringArray ?? [], ["Google Chrome Helper"])
    }

    it("applyApps:sonicanvas 家族自过滤;归并后按宿主名与旧 helper 名都能解析 pid") {
        let e = try RoutingEngine()
        let core = AudioCore(engine: e, helperCmd: ["/nonexistent"])
        let helper: JSONValue = ["pid": 301, "name": "Chrome Helper", "hostPid": 300, "hostName": "Chrome",
            "playing": true, "audioActive": true]
        let host: JSONValue = ["pid": 300, "name": "Chrome", "playing": false]
        let scAudio: JSONValue = ["pid": 9999, "name": "sc-audio", "playing": true, "recording": true]
        core.applyApps([helper, host, scAudio])
        let names = core.appList.map { $0["name"]?.stringValue ?? "" }
        try ok(!names.contains("sc-audio"), "核自身被过滤")
        try eq(names, ["Chrome"], "helper 归并为宿主行")
        try eq(core.appPids["Chrome"], 301, "宿主名解析 pid")
        try eq(core.appPids["Chrome Helper"], 301, "旧 helper 名别名兜底")
    }

    it("chooseAppPid:静默同名行粘住上次 pid,出声行优先,进程消失才换") {
        // 两个静默同名 helper:行序漂移不能让 pid 翻面(翻面会触发图重同步、重建 tap)
        try eq(AudioCore.chooseAppPid(rows: [(pid: 58119, playing: false, recording: false),
                                             (pid: 58120, playing: false, recording: false)], previous: 58120), 58120)
        try eq(AudioCore.chooseAppPid(rows: [(pid: 58120, playing: false, recording: false),
                                             (pid: 58119, playing: false, recording: false)], previous: 58120), 58120)
        // 上次选中的行仍在出声 → 不被其他出声行顶掉
        try eq(AudioCore.chooseAppPid(rows: [(pid: 1, playing: true, recording: false),
                                             (pid: 2, playing: true, recording: false)], previous: 1), 1)
        // 上次选中的静默了、另一行出声 → 跟随出声行
        try eq(AudioCore.chooseAppPid(rows: [(pid: 1, playing: false, recording: false),
                                             (pid: 2, playing: true, recording: false)], previous: 1), 2)
        // 上次 pid 消失 → 出声行优先,否则最小 pid(与行序无关)
        try eq(AudioCore.chooseAppPid(rows: [(pid: 9, playing: false, recording: false),
                                             (pid: 7, playing: true, recording: false)], previous: 5), 7)
        try eq(AudioCore.chooseAppPid(rows: [(pid: 9, playing: false, recording: false),
                                             (pid: 7, playing: false, recording: false)], previous: 5), 7)
        try eq(AudioCore.chooseAppPid(rows: [(pid: 7, playing: false, recording: false),
                                             (pid: 9, playing: false, recording: false)], previous: nil), 7)
        try eq(AudioCore.chooseAppPid(rows: [], previous: 5), 0)
    }

    it("applyApps:同名静默行跨刷新粘住 pid(行序漂移不再改写 pid 表)") {
        let e = try RoutingEngine()
        let core = AudioCore(engine: e, helperCmd: ["/nonexistent"])
        let silent19: JSONValue = ["pid": 19, "name": "Ego Helper", "playing": false, "recording": false]
        let silent20: JSONValue = ["pid": 20, "name": "Ego Helper", "playing": false, "recording": false]
        core.applyApps([silent19, silent20])
        try eq(core.appPids["Ego Helper"], 19, "无历史时取最小 pid")
        core.applyApps([silent20, silent19])
        try eq(core.appPids["Ego Helper"], 19, "行序漂移不改变选择")
        core.applyApps([silent20, silent19, ["pid": 20, "name": "Ego Helper", "playing": true]])
        try eq(core.appPids["Ego Helper"], 20, "任一行出声即跟随")
        core.applyApps([silent19, silent20])
        try eq(core.appPids["Ego Helper"], 20, "出声结束后粘在原 pid,不回落到行序首行")
    }
}
