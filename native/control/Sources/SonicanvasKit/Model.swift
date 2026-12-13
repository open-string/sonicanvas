import Foundation

// 数据模型 v3/v4 —— 与 src/core/model.js 逐语义移植(端口数、kind 表、校验消息原样保留)。

public let MAX_CHANNELS = 64
public let CONFIG_VERSION = 4

public let SOURCE_KINDS = ["input", "application", "system", "tone", "midi", "player", "seq"]
public let PROCESSOR_KINDS = ["mixer", "filter", "recorder", "plugin", "block", "separator"]
public let PLUGIN_FORMATS = ["clap", "au", "lv2", "vst3"]
public let OUTPUT_KINDS = ["device", "midiout"]
public let SOUNDCARD_KINDS = ["soundcard"]
public let NODE_KINDS = SOURCE_KINDS + PROCESSOR_KINDS + OUTPUT_KINDS + SOUNDCARD_KINDS

public let KIND_TYPE: [String: String] = [
    "input": "source", "application": "source", "system": "source", "tone": "source",
    "midi": "source", "player": "source", "seq": "source",
    "midiout": "output",
    "mixer": "processor", "filter": "processor", "recorder": "processor",
    "plugin": "processor", "block": "processor", "separator": "processor",
    "device": "output", "soundcard": "soundcard",
]

public let KIND_LABEL: [String: String] = [
    "input": "输入设备", "application": "应用程序", "system": "系统音频", "tone": "信号发生器",
    "midi": "MIDI 设备", "player": "播放器", "seq": "音序器", "midiout": "MIDI 输出",
    "mixer": "混音器", "filter": "滤波器", "recorder": "录音机", "plugin": "音频插件",
    "block": "Block", "device": "输出设备", "soundcard": "声卡", "separator": "分离器",
]

public let FILTER_TYPES = ["gain", "lowpass", "highpass"]
/// 分离器引擎档位（音频核 native/sprime：SubRoFormer S'/B 流式分离 + plain SCNet CPU）。
public let SEPARATOR_PRESETS = ["balanced", "lowlat", "eco", "quality", "b-balanced", "b-quality", "b-hiq", "scnet"]
public let SEQ_STEPS = 16
public let SEQ_DIVISIONS = [1, 2, 4]
public let BLOCK_INNER_KINDS = ["mixer", "filter", "plugin", "tone", "player", "seq"]

public func defaultInputGains(_ n: Int) -> [Double] {
    Array(repeating: 1.0, count: max(1, n))
}

public struct ModelError: Error, CustomStringConvertible {
    public let message: String
    public init(_ message: String) { self.message = message }
    public var description: String { message }
}

// ---------------- 类型定义(wire 兼容:可选字段 encodeIfPresent) ----------------

public struct SeqStep: Codable, Equatable {
    public var on: Bool
    public var note: Int
    public init(on: Bool, note: Int) { self.on = on; self.note = note }
}

public struct NodeRef: Codable {
    public var id: String
    public var name: String
    public var format: String?
    public var path: String?
    public var pluginId: String?
    public var vendor: String?
    public var version: String?
    public var notes: Bool?
    public var uid: String?
    public var virtual: Bool?
    public var pid: Int?
    public var muteOriginal: Bool?

    public init(id: String, name: String) { self.id = id; self.name = name }
    enum CodingKeys: String, CodingKey {
        case id, name, format, path, pluginId, vendor, version, notes, uid, virtual, pid, muteOriginal
    }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decodeIfPresent(String.self, forKey: .id) ?? ""
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? ""
        format = try c.decodeIfPresent(String.self, forKey: .format)
        path = try c.decodeIfPresent(String.self, forKey: .path)
        pluginId = try c.decodeIfPresent(String.self, forKey: .pluginId)
        vendor = try c.decodeIfPresent(String.self, forKey: .vendor)
        version = try c.decodeIfPresent(String.self, forKey: .version)
        notes = try c.decodeIfPresent(Bool.self, forKey: .notes)
        uid = try c.decodeIfPresent(String.self, forKey: .uid)
        virtual = try c.decodeIfPresent(Bool.self, forKey: .virtual)
        pid = try c.decodeIfPresent(Int.self, forKey: .pid)
        muteOriginal = try c.decodeIfPresent(Bool.self, forKey: .muteOriginal)
    }
}

public struct NodeParams: Codable {
    public var volume: Double = 1
    public var muted: Bool = false
    public var origin: String? = "manual"   // Block 库内定义会删掉该键(与画布生命周期无关)
    public var pinned: Bool?
    public var mono: Bool?
    public var filterType: String?
    public var freq: Double?
    public var amp: Double?
    public var on: Bool?
    public var file: String?
    public var loop: Bool?
    public var steps: [SeqStep]?
    public var bpm: Int?
    public var division: Int?
    public var gate: Double?
    public var playing: Bool?
    public var name: String?
    public var pluginParams: [String: Double]?
    public var inputGains: [Double]?
    public var sepPreset: String?

    public init() {}
    enum CodingKeys: String, CodingKey {
        case volume, muted, origin, pinned, mono, filterType, freq, amp, on, file, loop,
             steps, bpm, division, gate, playing, name, pluginParams, inputGains, sepPreset
    }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        // 存量 config.json 由 JS 写入、未经校验 —— 单字段类型不符只丢该字段,不整单拒绝
        func opt<T: Decodable>(_ t: T.Type, _ k: CodingKeys) -> T? { (try? c.decodeIfPresent(t, forKey: k)) ?? nil }
        volume = opt(Double.self, .volume) ?? 1
        muted = opt(Bool.self, .muted) ?? false
        origin = opt(String.self, .origin)
        pinned = opt(Bool.self, .pinned)
        mono = opt(Bool.self, .mono)
        filterType = opt(String.self, .filterType)
        freq = opt(Double.self, .freq)
        amp = opt(Double.self, .amp)
        on = opt(Bool.self, .on)
        file = opt(String.self, .file)
        loop = opt(Bool.self, .loop)
        steps = opt([SeqStep].self, .steps)
        bpm = opt(Int.self, .bpm) ?? opt(Double.self, .bpm).map { Int($0) }
        division = opt(Int.self, .division) ?? opt(Double.self, .division).map { Int($0) }
        gate = opt(Double.self, .gate)
        playing = opt(Bool.self, .playing)
        name = opt(String.self, .name)
        pluginParams = opt([String: Double].self, .pluginParams)
        inputGains = opt([Double].self, .inputGains)
        sepPreset = opt(String.self, .sepPreset)
    }
}

public struct EdgeEndpoint: Codable, Equatable {
    public var node: String
    public var ch: Int
    public init(node: String, ch: Int) { self.node = node; self.ch = ch }
}

public struct Edge: Codable {
    public var id: String
    public var from: EdgeEndpoint
    public var to: EdgeEndpoint
    public var muted: Bool?
    public var midi: Bool?
    public init(id: String, from: EdgeEndpoint, to: EdgeEndpoint, muted: Bool? = nil, midi: Bool? = nil) {
        self.id = id; self.from = from; self.to = to; self.muted = muted; self.midi = midi
    }
}

public struct BlockPortRef: Codable {
    public var node: String
    public var ch: Int?
    public init(node: String, ch: Int? = nil) { self.node = node; self.ch = ch }
}

public struct BlockDef: Codable {
    public var id: String?
    public var name: String?
    public var nodes: [Node]
    public var edges: [Edge]
    public var inputs: [BlockPortRef]
    public var outputs: [BlockPortRef]
    public var midiIns: [BlockPortRef]?
    public var createdAt: Int64?

    public init(name: String, nodes: [Node], edges: [Edge], inputs: [BlockPortRef],
                outputs: [BlockPortRef], midiIns: [BlockPortRef]?, id: String? = nil, createdAt: Int64? = nil) {
        self.id = id; self.name = name; self.nodes = nodes; self.edges = edges
        self.inputs = inputs; self.outputs = outputs; self.midiIns = midiIns
        self.createdAt = createdAt
    }
}

public struct Node: Codable {
    public var id: String
    public var type: String
    public var kind: String
    public var ref: NodeRef?
    public var channels: Int
    public var inChannels: Int
    public var params: NodeParams
    public var createdAt: Int64
    public var x: Int?
    public var y: Int?
    public var block: BlockDef?

    enum CodingKeys: String, CodingKey { case id, type, kind, ref, channels, inChannels, params, createdAt, x, y, block }
}

public struct Profile: Codable {
    public var id: String
    public var name: String
    public var nodes: [Node]
    public var edges: [Edge]
    public var createdAt: Int64
    public var updatedAt: Int64
    public var autolife: Bool?

    public init(id: String, name: String, nodes: [Node], edges: [Edge], createdAt: Int64, updatedAt: Int64, autolife: Bool?) {
        self.id = id; self.name = name; self.nodes = nodes; self.edges = edges
        self.createdAt = createdAt; self.updatedAt = updatedAt; self.autolife = autolife
    }
    /// 载入存量的弱类型容错:缺 createdAt/updatedAt 时补 0(不丢数据)
    enum CodingKeys: String, CodingKey { case id, name, nodes, edges, createdAt, updatedAt, autolife }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decode(String.self, forKey: .name)
        nodes = try c.decodeIfPresent([Node].self, forKey: .nodes) ?? []
        edges = try c.decodeIfPresent([Edge].self, forKey: .edges) ?? []
        createdAt = (try? c.decodeIfPresent(Int64.self, forKey: .createdAt)) ?? 0 ?? 0
        updatedAt = (try? c.decodeIfPresent(Int64.self, forKey: .updatedAt)) ?? 0 ?? 0
        autolife = (try? c.decodeIfPresent(Bool.self, forKey: .autolife)) ?? nil
    }
}

// ---------------- 工厂(与 createProfile / createNode / createEdge 同语义) ----------------

public func createProfile(name specName: String?, autolife: Bool = false) throws -> Profile {
    let n = (specName ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    if n.isEmpty { throw ModelError("profile name is required") }
    return Profile(id: makeId("prf"), name: n, nodes: [], edges: [], createdAt: nowMs(), updatedAt: nowMs(), autolife: autolife ? true : nil)
}

private func channelsOk(_ ch: JSONValue?, lo: Int = 1) -> Int? {
    guard let n = roundedInt(ch), n >= lo, n <= MAX_CHANNELS else { return nil }
    return n
}

/// JS `Math.round(Number(x))` 且为整数的语义(nil = 非法/缺失)。
func roundedInt(_ v: JSONValue?) -> Int? {
    guard let v else { return nil }
    guard let d = v.asDoubleLoose, d.isFinite else { return nil }
    return Int(d.rounded())
}

/// 节点工厂 —— spec 为 REST/导入来的动态 JSON(与 model.js createNode(spec) 一致)。
/// separatorDefault:分离器节点没指定档位时用的默认档(引擎的 separatorDefaultPreset;音频核上报本机
/// 默认档后 Intel Mac 上是 eco —— 那里只有它跟得上实时)。
public func createNode(_ spec: JSONValue, separatorDefault: String = "balanced") throws -> Node {
    guard let kind = spec["kind"]?.stringValue else {
        throw ModelError("node kind must be one of \(NODE_KINDS.joined(separator: ", "))")
    }
    guard NODE_KINDS.contains(kind) else {
        throw ModelError("node kind must be one of \(NODE_KINDS.joined(separator: ", "))")
    }
    let type = KIND_TYPE[kind]!
    // JS `spec.plugin || spec.ref` 的 truthy 回退(空串/null/undefined 均跳过)
    var pluginSpec: JSONValue? = kind == "plugin" ? firstTruthy(spec["plugin"], spec["ref"]) : nil
    let pluginFormat = kind == "plugin" ? pluginSpec?["format"]?.stringValue : nil
    if kind == "plugin", let ps = pluginSpec, let pluginId = ps["pluginId"]?.stringValue,
       pluginId != ps["id"]?.stringValue {
        // 复制路径(duplicateSelection 整体传 spec.ref = 既有节点 ref):ref.id 带格式前缀
        //(au:aufx:mrev:appl),裸身份在 ref.pluginId —— 不归一化会双重前缀(加载失败直通)
        var norm = ps.objectValue ?? [:]
        norm["id"] = .string(pluginId)
        pluginSpec = .object(norm)
    }
    if kind == "plugin" {
        if let f = pluginFormat, PLUGIN_FORMATS.contains(f) {
            let hasId = pluginSpec?["id"]?.truthy == true
            let hasPath = pluginSpec?["path"]?.truthy == true
            if f == "au" {
                if !hasId { throw ModelError("plugin node requires plugin {id}") }
            } else if !hasId || !hasPath {
                throw ModelError("plugin node requires plugin {path, id}")
            }
        } else {
            throw ModelError("plugin node requires format ∈ \(PLUGIN_FORMATS.joined(separator: "/"))")
        }
    }

    // Block:内嵌子图定义(deriveBlockPorts 的产物),端口数从定义来
    var blockDef: BlockDef? = kind == "block" ? spec["block"].flatMap { try? BlockDef.decode(from: $0) } : nil
    if kind == "block" {
        guard let def = blockDef else {
            throw ModelError("block node requires an embedded definition {name, nodes, edges, inputs, outputs}")
        }
        for n in def.nodes where !BLOCK_INNER_KINDS.contains(n.kind) {
            throw ModelError("Block 内不允许 \(n.kind) 节点（仅 \(BLOCK_INNER_KINDS.joined(separator: "/")))")
        }
    }

    let zeroChKinds = ["midi", "midiout", "seq"]
    let ch: Int
    if kind == "mixer" {
        // JS:channels 缺省或 Number(channels)===1 → 1,否则 null(报错)
        if let raw = spec["channels"], raw.isNull == false {
            guard (raw.asDoubleLoose.map { $0 == 1 }) == true else {
                throw ModelError("mixer 输出端口恒为 1（全部输入混到单输出）")
            }
        }
        ch = 1
    } else if zeroChKinds.contains(kind) {
        ch = 0
    } else if kind == "separator" {
        ch = 4 // 4 stems（vocals/bass/drums/other）单声道 —— 端口即声道，逐 stem 接线
    } else if kind == "block" {
        ch = min(blockDef!.outputs.count, 8)
    } else {
        let fallback = kind == "plugin" ? (pluginSpec?["outChannels"]?.doubleValue ?? 2) : 2
        guard let v = channelsOk(spec["channels"] ?? .double(Double(fallback))) else {
            throw ModelError("channels must be an integer between 1 and \(MAX_CHANNELS)")
        }
        ch = v
    }

    var inChannels = 0
    if type == "soundcard" {
        inChannels = ch // 声卡:入(播放侧)与出(采集侧)端口数相同
    } else if kind == "block" {
        inChannels = min(blockDef!.inputs.count, 8)
    } else if kind == "plugin", roundedInt(spec["inChannels"] ?? pluginSpec?["inChannels"]) == 0 {
        inChannels = 0 // 乐器插件:无音频输入端口,声音由 MIDI 连线驱动
    } else if type == "processor" {
        let raw: JSONValue?
        if kind == "filter" {
            raw = .double(Double(ch))
        } else if kind == "separator" {
            raw = .double(2) // 立体声进（模型固定 48k/2ch）
        } else if let v = spec["inChannels"] {
            raw = v
        } else if kind == "mixer" {
            raw = .double(2)
        } else if kind == "plugin" {
            raw = pluginSpec?["inChannels"] ?? .double(Double(ch))
        } else {
            raw = .double(Double(ch))
        }
        guard let v = channelsOk(raw) else {
            throw ModelError("inChannels must be an integer between 1 and \(MAX_CHANNELS)")
        }
        inChannels = v
    } else if kind == "application" {
        inChannels = 2 // 应用常驻输入端口:送音(经虚拟输入设备)
    }

    var ref: NodeRef? = nil
    switch kind {
    case "input", "device":
        let dev = spec["device"] ?? spec["ref"]
        guard let dev, !dev.isNull else { throw ModelError("\(kind) node requires a device (id or name)") }
        if let s = dev.stringValue {
            ref = NodeRef(id: s, name: spec["name"]?.stringValue ?? s)
        } else if let d = dev.objectValue {
            guard let id = d["id"]?.coercedString else {
                throw ModelError("\(kind) node requires a device (id or name)")
            }
            ref = NodeRef(id: id, name: d["name"]?.stringValue ?? id)
        } else { throw ModelError("\(kind) node requires a device (id or name)") }
    case "soundcard":
        let dev = spec["device"] ?? spec["ref"]
        guard let dev, !dev.isNull else { throw ModelError("soundcard node requires a device (id or name)") }
        if let s = dev.stringValue {
            ref = NodeRef(id: s, name: spec["name"]?.stringValue ?? s)
        } else if let d = dev.objectValue {
            guard let id = d["id"]?.coercedString else {
                throw ModelError("soundcard node requires a device (id or name)")
            }
            ref = NodeRef(id: id, name: d["name"]?.stringValue ?? id)
            if let uid = d["uid"]?.stringValue { ref?.uid = uid }
        } else { throw ModelError("soundcard node requires a device (id or name)") }
        ref?.virtual = true
    case "application":
        let app = spec["app"]?.stringValue ?? spec["ref"]?["name"]?.stringValue ?? spec["name"]?.stringValue
        guard let app, !app.isEmpty else { throw ModelError("application node requires an app name") }
        ref = NodeRef(id: "app:\(app)", name: app)
        if let mo = spec["muteOriginal"] { ref?.muteOriginal = mo.boolValue }
    case "system":
        if let r = spec["ref"], let rid = r["id"]?.stringValue {
            var nr = NodeRef(id: rid, name: r["name"]?.stringValue ?? rid)
            nr.muteOriginal = r["muteOriginal"]?.boolValue
            ref = nr
        } else {
            ref = NodeRef(id: "system", name: "系统音频")
        }
    case "tone":
        ref = NodeRef(id: "tone", name: spec["name"]?.stringValue ?? KIND_LABEL["tone"]!)
    case "separator":
        ref = NodeRef(id: "separator", name: spec["name"]?.stringValue ?? KIND_LABEL["separator"]!)
    case "seq":
        ref = NodeRef(id: "seq", name: spec["name"]?.stringValue ?? KIND_LABEL["seq"]!)
    case "player":
        let f = spec["file"]?.stringValue
        let name = spec["name"]?.stringValue ?? f.flatMap { $0.split(separator: "/").last.map(String.init) } ?? KIND_LABEL["player"]!
        ref = NodeRef(id: "player", name: name)
    case "midiout":
        let dev = spec["device"] ?? spec["ref"]
        let isVirtual = spec["virtual"]?.boolValue == true
            || dev?["id"]?.stringValue == "virtual" || dev?["virtual"]?.boolValue == true
        if isVirtual {
            ref = NodeRef(id: "virtual", name: spec["name"]?.stringValue ?? dev?["name"]?.stringValue ?? "sonicanvas MIDI 输出")
            ref?.virtual = true
        } else {
            guard let dev, dev["id"] != nil, dev["id"]!.isNull == false else {
                throw ModelError("midiout node requires a device {id, name} or virtual:true")
            }
            let id = dev["id"]!.coercedString ?? ""
            ref = NodeRef(id: id, name: dev["name"]?.stringValue ?? id)
        }
    case "midi":
        let dev = spec["device"] ?? spec["ref"]
        let isVirtual = spec["virtual"]?.boolValue == true
            || dev?["id"]?.stringValue == "keyboard" || dev?["virtual"]?.boolValue == true
        if isVirtual {
            ref = NodeRef(id: "keyboard", name: spec["name"]?.stringValue ?? dev?["name"]?.stringValue ?? "键盘 MIDI")
            ref?.virtual = true
        } else {
            guard let dev, dev["id"] != nil, dev["id"]!.isNull == false else {
                throw ModelError("midi node requires a device {id, name} or virtual:true")
            }
            let id = dev["id"]!.coercedString ?? ""
            ref = NodeRef(id: id, name: dev["name"]?.stringValue ?? id)
        }
    case "plugin":
        let f = pluginFormat!
        let pid = pluginSpec?["id"]?.stringValue ?? ""
        var r = NodeRef(id: f == "au" ? "au:\(pid)" : "\(f):\(pluginSpec?["path"]?.stringValue ?? "")#\(pid)", name: spec["name"]?.stringValue ?? pluginSpec?["name"]?.stringValue ?? pid)
        r.format = f
        r.path = pluginSpec?["path"]?.stringValue ?? ""
        r.pluginId = pid
        r.vendor = pluginSpec?["vendor"]?.stringValue ?? ""
        r.version = pluginSpec?["version"]?.stringValue ?? ""
        if pluginSpec?["notes"]?.boolValue == true { r.notes = true }
        ref = r
    default:
        break
    }

    var params = NodeParams()
    params.volume = clamp(spec["volume"]?.asDoubleLoose ?? 1, 0, 1)
    params.muted = spec["muted"]?.boolValue ?? false
    params.origin = spec["origin"]?.stringValue == "auto" ? "auto" : "manual"
    if let p = spec["pinned"] { params.pinned = p.boolValue }
    else if params.origin == "manual" { params.pinned = true } // 手动添加默认常驻
    if kind == "filter" {
        params.filterType = FILTER_TYPES.contains(spec["filterType"]?.stringValue ?? "") ? spec["filterType"]!.stringValue! : "gain"
        params.freq = clamp(spec["freq"]?.asDoubleLoose ?? 1000, 20, 20000)
    }
    if kind == "separator" {
        let fallback = SEPARATOR_PRESETS.contains(separatorDefault) ? separatorDefault : "balanced"
        let v = spec["sepPreset"]?.stringValue ?? spec["preset"]?.stringValue ?? fallback
        params.sepPreset = SEPARATOR_PRESETS.contains(v) ? v : fallback
    }
    if kind == "tone" {
        params.freq = clamp(spec["freq"]?.asDoubleLoose ?? 440, 20, 20000)
        params.amp = clamp(spec["amp"]?.asDoubleLoose ?? 0.85, 0, 1)
        params.on = spec["on"]?.boolValue == true
    }
    if kind == "player" {
        params.file = spec["file"]?.stringValue
        params.loop = spec["loop"]?.boolValue == true
        params.on = spec["on"]?.boolValue == true && params.file != nil
    }
    if kind == "seq" {
        let raw = spec["steps"]?.arrayValue ?? []
        var steps: [SeqStep] = []
        for i in 0..<SEQ_STEPS {
            let s: JSONValue? = i < raw.count ? raw[i] : nil
            let note = clamp(Double(roundedInt(s?["note"] ?? .int(60)) ?? 60), 0, 127)
            steps.append(SeqStep(on: s?["on"]?.boolValue == true, note: Int(note)))
        }
        params.steps = steps
        params.bpm = Int(clamp(Double(roundedInt(spec["bpm"] ?? .int(120)) ?? 120), 30, 300))
        let div = roundedInt(spec["division"]) ?? 0
        params.division = SEQ_DIVISIONS.contains(div) ? div : 4
        params.gate = clamp(spec["gate"]?.asDoubleLoose ?? 0.6, 0.05, 1)
        params.playing = spec["playing"]?.boolValue == true
    }
    if ["mixer", "filter", "recorder", "plugin", "block", "separator"].contains(kind) {
        let fallback: String
        switch kind {
        case "plugin": fallback = ref?.name ?? ""
        case "block": fallback = blockDef?.name ?? KIND_LABEL["block"]!
        default: fallback = KIND_LABEL[kind]!
        }
        params.name = ((spec["name"]?.stringValue ?? fallback).trimmingCharacters(in: .whitespacesAndNewlines))
    }
    if kind == "plugin" {
        var pp: [String: Double] = [:]
        if let src = spec["pluginParams"]?.objectValue {
            for (k, v) in src {
                if let d = v.asDoubleLoose, d.isFinite { pp[k] = d }
            }
        }
        params.pluginParams = pp
    }
    if kind == "mixer" {
        var gains = (spec["inputGains"]?.arrayValue ?? []).map { clamp($0.asDoubleLoose ?? 0, 0, 1) }
        while gains.count < inChannels { gains.append(1) }
        params.inputGains = Array(gains.prefix(inChannels))
    }

    var node = Node(id: makeId("nd"), type: type, kind: kind, ref: ref, channels: ch,
                    inChannels: inChannels, params: params, createdAt: nowMs(), x: nil, y: nil, block: nil)
    if kind == "block" {
        // 内嵌定义副本(自包含:删库不坏图、导出 profile 自带)
        node.block = blockDef
        node.ref = NodeRef(id: "block", name: params.name ?? "Block")
        blockDef = nil
    }
    if let x = roundedInt(spec["x"]) { node.x = x }
    if let y = roundedInt(spec["y"]) { node.y = y }
    return node
}

// ---------------- 端口数 ----------------

public func outPortCount(_ node: Node) -> Int {
    if node.kind == "midi" || node.kind == "seq" { return 0 }
    if node.type == "source" || node.type == "soundcard" { return node.channels }
    if node.type == "processor" { return node.kind == "recorder" ? 0 : node.channels }
    return 0
}

public func inPortCount(_ node: Node) -> Int {
    if node.type == "output" || node.type == "soundcard" { return node.channels }
    if node.type == "processor" { return node.inChannels }
    if node.kind == "application" { return node.inChannels != 0 ? node.inChannels : 2 }
    return 0
}

public func midiOutCount(_ node: Node) -> Int {
    (node.kind == "midi" || node.kind == "seq") ? 1 : 0
}

public func midiInCount(_ node: Node) -> Int {
    if node.kind == "block" { return ((node.block?.midiIns?.count ?? 0) > 0) ? 1 : 0 }
    if node.kind == "plugin" && node.ref?.notes == true { return 1 }
    if node.kind == "midiout" { return 1 }
    return 0
}

public func nodeKey(_ node: Node) -> String {
    if node.kind == "application" { return "application|\(node.ref?.name ?? "")" }
    return "\(node.kind)|\(node.ref?.id ?? "")"
}

// ---------------- 连线 ----------------

public func createEdge(from fromSpec: JSONValue?, to toSpec: JSONValue?,
                       muted: JSONValue? = nil, midi: Bool? = nil) throws -> Edge {
    guard let f = fromSpec?.objectValue, let t = toSpec?.objectValue,
          let fn = f["node"]?.stringValue, let tn = t["node"]?.stringValue else {
        throw ModelError("edge requires from:{node,ch} and to:{node,ch}")
    }
    var fch = roundedInt(f["ch"]) ?? -1
    var tch = roundedInt(t["ch"]) ?? -1
    let isMidi = midi ?? false
    if isMidi { fch = 0; tch = 0 }
    for ch in [fch, tch] {
        if ch < 0 || ch >= MAX_CHANNELS {
            throw ModelError("edge channel must be a non-negative integer")
        }
    }
    if fn == tn { throw ModelError("cannot connect a node to itself") }
    var edge = Edge(id: makeId("ed"), from: EdgeEndpoint(node: fn, ch: fch), to: EdgeEndpoint(node: tn, ch: tch))
    if isMidi { edge.midi = true }
    if let m = muted { edge.muted = m.boolValue }
    return edge
}

public func edgeKey(_ edge: Edge) -> String {
    "\(edge.from.node):\(edge.from.ch)->\(edge.to.node):\(edge.to.ch)"
}

public func edgeKey(from: EdgeEndpoint, to: EdgeEndpoint) -> String {
    "\(from.node):\(from.ch)->\(to.node):\(to.ch)"
}

/// 节点删除/声道变化后,丢弃引用不存在端口的连线。
public func pruneEdges(_ profile: inout Profile) {
    let byId = Dictionary(uniqueKeysWithValues: profile.nodes.map { ($0.id, $0) })
    profile.edges = profile.edges.filter { e in
        guard let f = byId[e.from.node], let t = byId[e.to.node] else { return false }
        if e.midi == true { return midiOutCount(f) > 0 && midiInCount(t) > 0 }
        return e.from.ch < outPortCount(f) && e.to.ch < inPortCount(t)
    }
}

// ---------------- Block 端口推导 ----------------

/// 从内部子图自动推导 Block 端口(音频 + MIDI 全覆盖;上限 8)。
public func deriveBlockPorts(_ nodes: [Node], _ edges: [Edge]) -> (inputs: [BlockPortRef], outputs: [BlockPortRef], midiIns: [BlockPortRef]) {
    let audio = edges.filter { $0.midi != true }
    var fedIn = Set<String>()
    var consumedOut = Set<String>()
    for e in audio {
        fedIn.insert("\(e.to.node):\(e.to.ch)")
        consumedOut.insert("\(e.from.node):\(e.from.ch)")
    }
    var midiFed = Set<String>()
    for e in edges where e.midi == true { midiFed.insert(e.to.node) }
    let sorted = nodes.sorted {
        let ay = $0.x != nil || $0.y != nil ? ($0.y ?? 0) : 0
        let by = $1.x != nil || $1.y != nil ? ($1.y ?? 0) : 0
        if ay != by { return ay < by }
        return ($0.x ?? 0) < ($1.x ?? 0)
    }
    var inputs: [BlockPortRef] = []
    var outputs: [BlockPortRef] = []
    for n in sorted {
        for c in 0..<inPortCount(n) where !fedIn.contains("\(n.id):\(c)") {
            inputs.append(BlockPortRef(node: n.id, ch: c))
        }
        for c in 0..<outPortCount(n) where !consumedOut.contains("\(n.id):\(c)") {
            outputs.append(BlockPortRef(node: n.id, ch: c))
        }
    }
    let midiIns = sorted.filter { midiInCount($0) > 0 && !midiFed.contains($0.id) }.map { BlockPortRef(node: $0.id) }
    return (Array(inputs.prefix(8)), Array(outputs.prefix(8)), midiIns)
}

// ---------------- JSON 桥 ----------------

extension Decodable {
    /// 从动态 JSON 值解码(JSONDecoder 全量解码)
    static func decode(from json: JSONValue) throws -> Self {
        guard let data = json.encodedData() else { throw ModelError("encode failure") }
        return try JSONDecoder().decode(Self.self, from: data)
    }
    static func decode(from data: Data) throws -> Self {
        try JSONDecoder().decode(Self.self, from: data)
    }
}

extension Encodable {
    var json: JSONValue { JSONValue(from: self) }
}
