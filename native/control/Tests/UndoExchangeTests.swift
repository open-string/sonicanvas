import Foundation
import SonicanvasKit

// undo / redo(快照式 + 600ms 合并)、Profile 导入导出、Block 库、placement。

func registerUndoTests() {

    it("undo: 用户操作可撤销(节点+连线级联还原)、redo 重放") {
        let e = try RoutingEngine()
        let p = try e.addProfile(["name": "U"])
        _ = try e.captureUndo(p.id)
        let tone = try e.addNode(p.id, ["kind": "tone"])
        let rec = try e.addNode(p.id, ["kind": "recorder"])
        _ = try e.addEdge(p.id, ["from": ["node": .string(tone.id), "ch": 0], "to": ["node": .string(rec.id), "ch": 0]])
        try eq(e.undoDepth(), 1)
        let r = e.undo()
        try ok(r["undone"]?.boolValue == true)
        try eq(e.getProfile(p.id)?.nodes.count, 0, "撤销还原到空画布(级联删边)")
        try eq(e.redoDepth(), 1)
        _ = e.redo()
        try eq(e.getProfile(p.id)?.nodes.count, 2)
        try eq(e.getProfile(p.id)?.edges.count, 1)
    }

    it("undo: 600ms 内同 profile 连续捕获合并为一步(批删=一次撤销)") {
        let e = try RoutingEngine()
        let p = try e.addProfile(["name": "Batch"])
        _ = try e.captureUndo(p.id)
        _ = try e.addNode(p.id, ["kind": "mixer"])
        _ = try e.addNode(p.id, ["kind": "filter"])
        try eq(e.undoDepth(), 1, "窗口内合并")
        waitMs(650)
        _ = try e.captureUndo(p.id)
        try eq(e.undoDepth(), 2, "窗口过期后新开一步")
    }

    it("undo: 变更失败回退栈(不消耗历史、不清空 redo)") {
        let e = try RoutingEngine()
        let p = try e.addProfile(["name": "F"])
        _ = try e.addNode(p.id, ["kind": "mixer"])
        waitMs(650)
        let depth = e.undoDepth()
        _ = try e.captureUndo(p.id) // 即将失败的操作
        do {
            _ = try e.addNode(p.id, ["kind": "input"]) // 无 device → 抛错
            throw TestFailure(message: "expect error")
        } catch let err as TestFailure { throw err } catch { /* 预期 */ }
        e.discardUndoAbove(depth)
        try eq(e.undoDepth(), depth, "失败操作不消耗历史")
    }

    it("undo: 撤销的永远是用户操作(AutoLife 编排不入栈)") {
        let e = try RoutingEngine()
        let p = try e.addProfile(["name": "Auto"])
        // 直接引擎调用(模拟 AutoLife)不入栈
        _ = try e.addNode(p.id, ["kind": "mixer"])
        try eq(e.undoDepth(), 0, "未 capture 的变更不可撤销")
    }
}

func registerExchangeTests() {

    it("importProfile: 逐节点经 createNode 重建(id 重生成、非法节点丢弃、越界边丢弃)") {
        let e = try RoutingEngine()
        _ = try e.addProfile(["name": "Existing"])
        let imported = try e.importProfile([
            "name": "Imported",
            "nodes": [
                ["id": "old1", "kind": "tone", "params": ["freq": 880, "on": true], "x": 10, "y": 20],
                ["id": "old2", "kind": "recorder"],
                ["id": "bad", "kind": "bogus-kind"],
            ],
            "edges": [
                ["from": ["node": "old1", "ch": 0], "to": ["node": "old2", "ch": 0]],
                ["from": ["node": "old1", "ch": 9], "to": ["node": "old2", "ch": 0]], // 越界丢弃
                ["from": ["node": "gone", "ch": 0], "to": ["node": "old2", "ch": 0]],  // 引用缺失丢弃
            ],
        ])
        try eq(imported.nodes.count, 2, "非法节点丢弃,其余导入")
        try eq(imported.edges.count, 1, "越界/失连引用丢弃")
        try ok(!imported.nodes.contains { $0.id == "old1" }, "id 重生成")
        let tone = imported.nodes.first { $0.kind == "tone" }!
        try eq(tone.params.freq ?? 0, 880)
        try ok(tone.params.on == true)
    }

    it("importProfile: 重名加序号;空 payload 报错;全部非法报错") {
        let e = try RoutingEngine()
        _ = try e.addProfile(["name": "Same"])
        let p2 = try e.importProfile(["name": "Same", "nodes": [["id": "a", "kind": "mixer"]], "edges": []])
        try eq(p2.name, "Same 2")
        try throwsMatch("invalid profile payload") { _ = try e.importProfile(["name": "X"]) }
        try throwsMatch("no valid nodes") {
            _ = try e.importProfile(["name": "X", "nodes": [["kind": "bogus"]], "edges": []])
        }
    }

    it("importProfile: 手改坏图(成环边)不落库 —— 静默边丢弃") {
        let e = try RoutingEngine()
        let p = try e.importProfile([
            "name": "Loop",
            "nodes": [
                ["id": "a", "kind": "mixer"],
                ["id": "b", "kind": "filter", "channels": 1],
            ],
            "edges": [
                ["from": ["node": "a", "ch": 0], "to": ["node": "b", "ch": 0]],
                ["from": ["node": "b", "ch": 0], "to": ["node": "a", "ch": 0]], // 成环
            ],
        ])
        try eq(p.edges.count, 1, "成环边丢弃")
    }

    it("blocks: 画布多选存块 → 端口推导 → 实例化(内嵌副本) → 编译期展开 → 解散") {
        let e = try RoutingEngine()
        let p = try e.addProfile(["name": "B", "active": true])
        let tone = try e.addNode(p.id, ["kind": "tone", "x": 0, "y": 0])
        let f = try e.addNode(p.id, ["kind": "filter", "channels": 2, "x": 100, "y": 0])
        let out = try e.addNode(p.id, ["kind": "recorder", "inChannels": 2, "x": 200, "y": 0])
        _ = try e.addEdge(p.id, ["from": ["node": .string(tone.id), "ch": 0], "to": ["node": .string(f.id), "ch": 0]])
        _ = try e.addEdge(p.id, ["from": ["node": .string(f.id), "ch": 0], "to": ["node": .string(out.id), "ch": 0]])
        // 设备节点不能进 Block
        try throwsMatch("不能进入 Block") {
            _ = try e.saveBlockFromSelection(p.id, [tone.id, out.id, try e.addNode(p.id, ["kind": "device", "device": ["id": "hw_x", "name": "X"]]).id], "Bad")
        }
        let def = try e.saveBlockFromSelection(p.id, [tone.id, f.id], "Tone+Filter")
        try eq(def.inputs.count, 1, "filter ch1 未被内部喂 → Block 输入")
        try eq(def.outputs.count, 3, "未被内部消费的出端口(tone.ch1 + filter.ch0/ch1)")
        try ok(def.nodes.allSatisfy { $0.x ?? 0 >= 0 }, "坐标归一 0 基准")
        // 实例化(内嵌定义副本)
        let inst = try e.placeBlock(p.id, def.id!, x: 300, y: 0)
        try ok(inst.block != nil, "内嵌定义副本")
        try eq(inst.channels, 3, "端口数 = Block 出端口数")
        // 编译期展开:expandBlocks 后内部节点命名空间化
        var aliases = BlockAliases()
        let (nodes, edges) = expandBlocks(e.getProfile(p.id)!, &aliases)
        try ok(nodes.contains { $0.id.hasPrefix("\(inst.id)/") }, "内部节点命名空间化")
        try ok(!edges.isEmpty)
        // 外部线改接:Block 出口连 recorder
        _ = try e.addEdge(p.id, ["from": ["node": .string(inst.id), "ch": 0], "to": ["node": .string(out.id), "ch": 1]])
        let (nodes2, edges2) = expandBlocks(e.getProfile(p.id)!, &aliases)
        try ok(edges2.contains { $0.to.node == out.id && $0.to.ch == 1 && $0.from.node.hasPrefix("\(inst.id)/") },
              "外部线按端口映射改接内部节点")
        _ = nodes
        // 解散:内部节点回画布、外部线改接回来
        let dissolved = try e.dissolveBlock(p.id, inst.id)
        try ok(dissolved["nodes"]?.arrayValue?.count == 2, "两个内部节点回画布")
        try ok(e.getProfile(p.id)?.nodes.contains { $0.kind == "block" } == false, "Block 节点移除")
    }

    it("blocks: 导入(.scblock 载荷;端口重推导 + 重名加序号)+ 导出 + 删库不影响实例") {
        let e2 = try RoutingEngine()
        let p = try e2.addProfile(["name": "BI"])
        let tone = try e2.addNode(p.id, ["kind": "tone"])
        _ = try e2.addNode(p.id, ["kind": "mixer"])
        let def = try e2.saveBlockFromSelection(p.id, [tone.id], "Solo")
        // 导入同名义 Block → 重名加序号
        let payload: JSONValue = ["name": "Solo",
            "nodes": [["id": "z", "kind": "tone", "type": "source", "ref": ["id": "tone", "name": "信号发生器"], "params": ["volume": 0.5, "muted": false, "origin": "manual"], "channels": 2, "inChannels": 0, "createdAt": 0]],
            "edges": []]
        let imported = try e2.importBlockDef(payload)
        try eq(imported.name, "Solo 2")
        try eq(imported.outputs.count, 2, "端口重推导(不信外来端口表)")
        // 非法 kind 拒绝
        try throwsMatch("不允许") { _ = try e2.importBlockDef(["nodes": [["id": "x", "kind": "device", "params": [:], "channels": 2, "inChannels": 2, "createdAt": 0, "type": "output"]], "edges": []]) }
        // 实例后删库:实例自包含不受影响
        let inst = try e2.placeBlock(p.id, def.id!)
        _ = try e2.removeBlock(def.id!)
        try ok(e2.getProfile(p.id)!.nodes.first { $0.id == inst.id }?.block != nil, "实例内嵌定义仍在")
    }
}

func registerPlacementTests() {

    it("placement: 空位扫描 —— 被占时先向下再换列,绝不覆盖") {
        let others = [Rect(x: 0, y: 0, w: 230, h: 200), Rect(x: 0, y: 214, w: 230, h: 200)]
        let spot = findFreeSpot(0, 0, others)
        try ok(!others.contains { rectsOverlapGap(Rect(x: spot.x, y: spot.y, w: 230, h: 200), $0) }, "落位不与任何矩形重叠")
        try ok(spot.y > 0 || spot.x > 230, "避开占位区")
    }

    it("placement: 无障碍时原位返回;极限兜底 +4000") {
        let spot = findFreeSpot(36, 36, [])
        try eq(spot.x, 36)
        try eq(spot.y, 36)
        // 密集障碍最终兜底(y+4000)
        var dense: [Rect] = []
        for row in 0...110 {
            for col in 0...3 {
                dense.append(Rect(x: Double(-500 + col * 470), y: Double(row * 80), w: 230, h: 60))
            }
        }
        let far = findFreeSpot(0, 0, dense)
        try ok(far.y >= 4000, "兜底落位 \(far.y)")
    }

    it("placement: freeSpot(节点表)按类型估尺寸,seq 宽 258") {
        let nodes = [try createNode(["kind": "seq", "x": 36, "y": 36])]
        let spot = freeSpot(nodes, 36, 36)
        try ok(spot.x != 36 || spot.y != 36, "SEQ 宽卡(258)与 230 尺寸落位错开")
        try eq(estW("seq"), 258)
        try eq(estW("mixer"), 230)
    }
}

func registerPluginModelTests() {

    it("plugin: 目录服务(缓存 + find + 偏好过滤前的原始表)") {
        let catalog = PluginCatalog(helper: ["/nonexistent/sc-audio"], ttlMs: 60_000)
        let fake: [JSONValue] = [
            ["path": "/fake/Gain.clap", "format": "clap", "id": "com.fake.gain", "name": "Fake Gain",
             "vendor": "FakeLabs", "version": "1.2.3", "inChannels": 2, "outChannels": 2,
             "params": [["id": 101, "name": "Gain", "min": 0, "max": 2, "default": 1]]],
            ["path": "", "format": "au", "id": "aufx:lpas:appl", "name": "Fake AU", "inChannels": 2, "outChannels": 2, "params": []],
        ]
        catalog.scanOverride = { PluginScanResult(plugins: fake, scannedAt: nowMs(), error: nil) }
        let r = catalog.list()
        try eq(r.plugins.count, 2)
        try ok(r.error == nil)
        let found = catalog.find("/fake/Gain.clap", "com.fake.gain")
        try ok(found != nil)
        try eq(found!["vendor"]?.stringValue, "FakeLabs")
    }

    it("plugin: 模型校验(format 必填/乐器 0 入可建用于 MIDI/参数表数值过滤)") {
        try throwsMatch("format") { _ = try createNode(["kind": "plugin", "plugin": ["id": "x", "path": "/p"]]) }
        try throwsMatch("path, id") { _ = try createNode(["kind": "plugin", "plugin": ["format": "clap", "id": "x"]]) }
        // AU 身份 = 组件三元组(免 path)
        let au = try createNode(["kind": "plugin", "plugin": ["format": "au", "id": "aufx:lpas:appl", "name": "AU LP"]])
        try eq(au.ref?.id, "au:aufx:lpas:appl")
        try eq(au.ref?.path, "")
        // 乐器插件(0 入)
        let synth = try createNode(["kind": "plugin", "inChannels": 0, "plugin": ["format": "clap", "id": "synth", "path": "/s.clap", "notes": true]])
        try eq(synth.inChannels, 0)
        try ok(synth.ref?.notes == true, "notes → 卡片出 MIDI 输入端口")
        try eq(midiInCount(synth), 1)
        // pluginParams 数值过滤
        let withParams = try createNode(["kind": "plugin", "pluginParams": ["1": 0.5, "bad": "x"], "plugin": ["format": "clap", "id": "g", "path": "/g.clap"]])
        try eq(withParams.params.pluginParams?.count, 1)
        // 参数合并语义(updateNode PATCH)
        let e = try RoutingEngine()
        let p = try e.addProfile(["name": "PP"])
        let n = try e.addNode(p.id, ["kind": "plugin", "plugin": ["format": "clap", "id": "g", "path": "/g.clap"], "pluginParams": ["1": 0.5]])
        _ = try e.updateNode(p.id, n.id, ["pluginParams": ["2": 0.8]])
        try eq(e.getProfile(p.id)!.nodes[0].params.pluginParams ?? [:], ["1": 0.5, "2": 0.8])
        try throwsMatch("finite number") {
            _ = try e.updateNode(p.id, n.id, ["pluginParams": ["x": "abc"]])
        }
    }
}
