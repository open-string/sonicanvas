// LV2 插件宿主 —— sonicanvas 图内第三方 LV2 bundle 节点的运行时。
// 设计要点（与 clap_host/au_host 对称）：
//   · 纯 C ABI：dlopen(bundle 内 lv2:binary) → lv2_descriptor(index) 匹配 URI →
//     instantiate/connect_port/activate/run。LV2_Descriptor 等结构直接以 Swift 定义
//     （全指针布局，与 C 一致；参照 LV2 1.18 规范）—— 无需 vendor 头文件。
//   · 发现不走二进制：manifest.ttl（Turtle 子集解析器）给出插件 URI/binary/端口/
//     参数范围 —— 不实例化即可列目录；实例化仅用于探测验证。
//   · 参数 = 控制端口：queueParams 直接写 Float32 端口槽（对齐 4 字节存储原子），
//     param id = 端口 index（connect_port 的编号空间）。
//   · 宿主 feature：URID map/unmap（DPF/JUCE 系插件必需；http://lv2plug.in/ns/ext/urid#）。
//   · 扫描目录：标准 LV2 安装位（~/Library/Audio/Plug-Ins/LV2 等）。

import Darwin
import Foundation


// MARK: - LV2 C ABI（Swift 直定义；布局 = LV2 1.18 规范）

typealias LV2Handle = UnsafeMutableRawPointer?

struct LV2Feature {
    var uri: UnsafePointer<CChar>?
    var data: UnsafeMutableRawPointer?
}

typealias LV2URIDMapHandle = UnsafeMutableRawPointer?
typealias LV2URIDUnmapHandle = UnsafeMutableRawPointer?

struct LV2URIDMap {
    var handle: LV2URIDMapHandle
    var map: (@convention(c) (LV2URIDMapHandle, UnsafePointer<CChar>) -> UInt32)?
}

struct LV2URIDUnmap {
    var handle: LV2URIDUnmapHandle
    var unmap: (@convention(c) (LV2URIDUnmapHandle, UInt32) -> UnsafePointer<CChar>?)?
}

// options feature（DPF/JUCE 系要求 sampleRate 选项；key/type 为 URID，value 指针常驻）
struct LV2OptionsOption {
    var key: UInt32
    var size: UInt32
    var type: UInt32
    var value: UnsafeRawPointer?
}

struct LV2OptionsFeature {
    var context: UInt32
    var options: UnsafePointer<LV2OptionsOption>?
}

// worker feature（Dragonfly 等经 worker 线程异步加载 IR；schedule_work 音频线程入队，
// 宿主线程执行 work()，respond 回包在下一拍 run 后递送 work_response）
typealias LV2WorkerHandle = UnsafeMutableRawPointer?
typealias LV2WorkerRespond = (@convention(c) (LV2WorkerHandle, UInt32, UnsafeRawPointer?) -> Int32)?

/// 与 C 头 LV2_Worker_Schedule 逐字段对齐：{ handle; schedule_work }，handle 在前。
/// 旧定义只有 scheduleWork 一个字段 —— 插件从偏移 0 读到函数指针当 handle、从偏移 8
///（越过分配末尾）读堆垃圾当 schedule_work 去调用，任何在 run() 里派活的插件
///（Dragonfly 加载 IR、DPF 带 state 的插件）当场崩溃。
struct LV2WorkerSchedule {
    var handle: UnsafeMutableRawPointer?
    var scheduleWork: (@convention(c) (LV2WorkerHandle, UInt32, UnsafeRawPointer?) -> Int32)?
}

/// 与 C 头 LV2_Worker_Interface 对齐。work 是 5 参：
/// (instance, respond, respond_handle, size, data) —— 旧定义少了 respond_handle 与 size，
/// 插件把 data 指针当 respond_handle、寄存器垃圾当 size 拿去 memcpy。
struct LV2WorkerInterface {
    var work: (@convention(c) (LV2WorkerHandle, LV2WorkerRespond, UnsafeMutableRawPointer?, UInt32, UnsafeRawPointer?) -> Int32)?
    var workResponse: (@convention(c) (LV2WorkerHandle, UInt32, UnsafeRawPointer?) -> Int32)?
    var endRun: (@convention(c) (LV2WorkerHandle) -> Int32)?
}

struct LV2Descriptor {
    var uri: UnsafePointer<CChar>?
    // 参数/返回用 raw 指针（@convention(c) 不接受自定义结构指针类型；描述符本体经
    // assumingMemoryBound 绑定读取 —— 全指针布局与 C LV2_Descriptor 一致）
    var instantiate: (@convention(c) (UnsafeRawPointer?, Double, UnsafePointer<CChar>?, UnsafePointer<OpaquePointer?>?) -> UnsafeMutableRawPointer?)?
    var connectPort: (@convention(c) (UnsafeMutableRawPointer?, UInt32, UnsafeMutableRawPointer?) -> Void)?
    var activate: (@convention(c) (UnsafeMutableRawPointer?) -> Void)?
    var run: (@convention(c) (UnsafeMutableRawPointer?, UInt32) -> Void)?
    var deactivate: (@convention(c) (UnsafeMutableRawPointer?) -> Void)?
    var cleanup: (@convention(c) (UnsafeMutableRawPointer?) -> Void)?
    var extensionData: (@convention(c) (UnsafePointer<CChar>) -> UnsafeMutableRawPointer?)?
}

private let kLv2Core = "http://lv2plug.in/ns/lv2core#"
private let kLv2UridMapURI = "http://lv2plug.in/ns/ext/urid#map"
private let kLv2UridUnmapURI = "http://lv2plug.in/ns/ext/urid#unmap"
private let kLv2OptionsURI = "http://lv2plug.in/ns/ext/options#options"
private let kLv2WorkerURI = "http://lv2plug.in/ns/ext/worker#schedule"
private let kLv2WorkerIfaceURI = "http://lv2plug.in/ns/ext/worker#interface"
let kLv2MaxFrames = 8192

/// worker 上下文盒：LV2_Worker_Schedule.handle 与 respond_handle 都指向它。
/// 设计要点（audit P1/P2）：
///  - feature 在 instantiate 之前构造，那时还没有插件 handle —— 不能拿插件 handle
///    当注册表键；handle 指向宿主自己的盒即可。
///  - 对实例只持弱引用，worker 线程持盒（而非实例）——旧实现「注册表强引用 +
///    线程闭包整段持强」互相锁死，deinit 永不可达：带 worker 的 LV2 实例退役后
///    内存与线程永久泄漏、插件保持 activate 不被 cleanup。
final class Lv2WorkerContext {
    weak var inst: Lv2Instance?
    let cond = NSCondition()
    var workQueue: [(data: UnsafeMutableRawPointer, size: UInt32)] = []
    var responseQueue: [(data: UnsafeMutableRawPointer, size: UInt32)] = []
    var stopping = false
    var alive = false

    /// 从不透明指针取回盒（schedule_work / respond 的 C 回调用）。
    static func from(_ handle: UnsafeMutableRawPointer?) -> Lv2WorkerContext? {
        guard let handle else { return nil }
        return Unmanaged<Lv2WorkerContext>.fromOpaque(handle).takeUnretainedValue()
    }
}


// MARK: - URID 映射（宿主 feature 回调的实体）

final class UridMapper {
    private let lock = NSLock()
    private var byString: [String: UInt32] = [:]
    private var byId: [UInt32: String] = [:]
    private var next: UInt32 = 1

    func map(_ uri: String) -> UInt32 {
        lock.lock()
        defer { lock.unlock() }
        if let id = byString[uri] { return id }
        let id = next
        next += 1
        byString[uri] = id
        byId[id] = uri
        return id
    }

    func unmap(_ id: UInt32) -> String? {
        lock.lock(); defer { lock.unlock() }
        return byId[id]
    }
}

/// 稳定 C 字符串（feature uri 指针生命周期内有效）。
private func stableCStr(_ s: String) -> UnsafePointer<CChar> {
    UnsafePointer(strdup(s)!)
}


// MARK: - Turtle（TTL）子集解析器
// 支持扫描 LV2 manifest 所需：@prefix、三元组（; , 分隔）、IRI/PNAME/literal/数字、
// a 关键字、_:标签、[ ... ] 匿名节点（DPF 的 doap:maker/端口组用）。不支持集合/路径。

struct TurtleTriple {
    var subject: String
    var predicate: String
    var object: String
    var objectIsLiteral: Bool
}

final class TurtleParser {
    private let src: [UInt8]
    private var pos = 0
    private var prefixes: [String: String] = [:]
    private var triples: [TurtleTriple] = []
    private var blankCounter = 0

    init(text: String) { src = Array(text.utf8) }

    static func parseFile(_ path: String) -> [TurtleTriple] {
        guard let text = try? String(contentsOfFile: path, encoding: .utf8) else { return [] }
        return TurtleParser(text: text).parse()
    }

    func parse() -> [TurtleTriple] {
        skip()
        while pos < src.count {
            if match("@prefix") {
                skip()
                let pname = readToken() // 形如 "lv2:"
                skip()
                let iri = readIRI() ?? ""
                skip()
                _ = match(".")
                // 空前缀 `@prefix : <...>`（serd/lilv 生态导出的 manifest 常见）local 为空串，
                // 默认 split 会把 ":" 拆成空数组而整个丢弃 —— 必须保留空子串
                let local = pname.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false).first ?? ""
                prefixes[String(local) + ":"] = iri
            } else if match("@base") {
                skip()
                _ = readIRI()
                skip()
                _ = match(".")
            } else {
                parseStatement()
            }
            skip()
        }
        return triples
    }

    // MARK: 词法

    private func skip() {
        while pos < src.count {
            let c = src[pos]
            if c == 0x20 || c == 0x09 || c == 0x0a || c == 0x0d { pos += 1; continue }
            if c == UInt8(ascii: "#") { // 注释到行尾
                while pos < src.count && src[pos] != 0x0a { pos += 1 }
                continue
            }
            break
        }
    }

    private func peek() -> UInt8? { pos < src.count ? src[pos] : nil }

    private func match(_ kw: String) -> Bool {
        skip()
        let kwBytes = Array(kw.utf8)
        guard pos + kwBytes.count <= src.count else { return false }
        for (i, b) in kwBytes.enumerated() where src[pos + i] != b { return false }
        // 词边界（避免 "a" 匹配 "abc"）
        if let last = kwBytes.last, last.isLetter || last == UInt8(ascii: ":") {
            if pos + kwBytes.count < src.count {
                let nextB = src[pos + kwBytes.count]
                if nextB.isLetter || nextB.isDigit || nextB == UInt8(ascii: "_") || nextB == UInt8(ascii: ":") { return false }
            }
        }
        pos += kwBytes.count
        return true
    }

    // IRI/字面量按字节收集、整段 UTF-8 解码 —— 逐字节 Character(UnicodeScalar(b)) 是
    // Latin-1 语义，多字节 UTF-8（非 ASCII 插件名/厂商名）会被拆成乱码
    private func readIRI() -> String? {
        guard peek() == UInt8(ascii: "<") else { return nil }
        pos += 1
        var bytes: [UInt8] = []
        while pos < src.count, src[pos] != UInt8(ascii: ">") {
            bytes.append(src[pos])
            pos += 1
        }
        pos += 1 // '>'
        return String(decoding: bytes, as: UTF8.self)
    }

    private func readStringLiteral() -> String? {
        guard peek() == UInt8(ascii: "\"") else { return nil }
        pos += 1
        var bytes: [UInt8] = []
        while pos < src.count {
            let c = src[pos]
            if c == UInt8(ascii: "\\") { // 转义（\" \\ \n 等取下一字符）
                pos += 1
                if pos < src.count {
                    let e = src[pos]
                    switch e {
                    case UInt8(ascii: "n"): bytes.append(0x0a)
                    case UInt8(ascii: "t"): bytes.append(0x09)
                    default: bytes.append(e)
                    }
                }
                pos += 1
                continue
            }
            if c == UInt8(ascii: "\"") { pos += 1; return String(decoding: bytes, as: UTF8.self) }
            bytes.append(c)
            pos += 1
        }
        return String(decoding: bytes, as: UTF8.self)
    }

    /// 读取一个原子 token（PNAME/数字/关键字/标签；'.' 只在数字语境、'#' 只在 PNAME local 段接受）。
    private func readToken() -> String {
        var out = ""
        while pos < src.count {
            let c = src[pos]
            if c.isLetter || c.isDigit || c == UInt8(ascii: "_") || c == UInt8(ascii: "-")
                || c == UInt8(ascii: "%") || c == UInt8(ascii: ":") {
                out.append(Character(UnicodeScalar(c)))
                pos += 1
            } else if c == UInt8(ascii: ".") {
                // 数值 token 的小数点：前一字符必须是数字且下一字符也是数字
                let prevIsDigit = out.last?.isNumber ?? false
                let nextIsDigit = pos + 1 < src.count && src[pos + 1].isDigit
                guard prevIsDigit, nextIsDigit else { break }
                out.append(".")
                pos += 1
            } else if c == UInt8(ascii: "+") {
                guard out.isEmpty else { break }
                out.append("+")
                pos += 1
            } else if c == UInt8(ascii: "#") {
                // PNAME local 段允许 '#'（如 lv2core#Plugin 缩写场景）
                guard out.contains(":") else { break }
                out.append("#")
                pos += 1
            } else {
                break
            }
        }
        return out
    }

    // MARK: 语法

    private func expand(_ token: String) -> String {
        if token.hasPrefix("<") { return String(token.dropFirst().dropLast()) }
        // 允许 idx == startIndex：空前缀 PNAME（如 ":Plugin"）经 prefixes[":"] 展开
        guard let idx = token.firstIndex(of: ":") else { return token }
        let pref = String(token[...idx])
        if let base = prefixes[pref] { return base + String(token[token.index(after: idx)...]) }
        return token
    }

    /// 语句：subject 谓词-对象列表 '.'（含匿名节点对象）。
    private func parseStatement() {
        let subject = parseTerm()
        guard !subject.isEmpty else { pos += 1; return } // 无法解析的 token：跳一字节恢复
        parsePredicateObjectList(subject: subject)
        skip()
        _ = match(".")
    }

    /// 谓词-对象列表：verb 对象 (',' 对象)* (';' verb 对象列表)* —— 退化的 ';'/',' 也容忍。
    private func parsePredicateObjectList(subject: String) {
        while true {
            skip()
            guard peek() != UInt8(ascii: "."), peek() != UInt8(ascii: "]"), peek() != nil else { return }
            if peek() == UInt8(ascii: ";") { pos += 1; continue }
            let verbRaw = readToken()
            guard !verbRaw.isEmpty else { return }
            let verb = verbRaw == "a" ? "http://www.w3.org/1999/02/22-rdf-syntax-ns#type" : expand(verbRaw)
            while true {
                skip()
                let obj = parseTermAsObject()
                guard !obj.term.isEmpty else { return }
                triples.append(TurtleTriple(subject: subject, predicate: verb, object: obj.term, objectIsLiteral: obj.isLiteral))
                skip()
                if peek() == UInt8(ascii: ",") { pos += 1; continue }
                break
            }
            skip()
            if peek() == UInt8(ascii: ";") { pos += 1; continue }
            return
        }
    }

    /// 主语位置：IRI/PNAME/_:标签。
    private func parseTerm() -> String {
        skip()
        if let iri = readIRI() { return iri }
        if peek() == UInt8(ascii: "[") {
            pos += 1
            let node = freshBlank()
            parsePredicateObjectList(subject: node)
            skip()
            _ = match("]")
            return node
        }
        let tok = readToken()
        if tok.hasPrefix("_:") { return tok }
        guard !tok.isEmpty else { return "" }
        return expand(tok)
    }

    /// 宾语位置：IRI/PNAME/字面量/数字/布尔/_:标签/[ 匿名节点 ]。
    private func parseTermAsObject() -> (term: String, isLiteral: Bool) {
        skip()
        if let iri = readIRI() { return (iri, false) }
        if peek() == UInt8(ascii: "[") {
            pos += 1
            let node = freshBlank()
            parsePredicateObjectList(subject: node)
            skip()
            _ = match("]")
            return (node, false)
        }
        if peek() == UInt8(ascii: "\"") {
            guard let s = readStringLiteral() else { return ("", false) }
            skip()
            // 语言标签 / ^^datatype：跳过（值以字符串本体记录）
            if peek() == UInt8(ascii: "@") || peek() == UInt8(ascii: "^") {
                while pos < src.count, peek() != nil, src[pos] != UInt8(ascii: ";"), src[pos] != UInt8(ascii: "."), src[pos] != UInt8(ascii: ",") { pos += 1 }
            }
            return (s, true)
        }
        let tok = readToken()
        guard !tok.isEmpty else { return ("", false) }
        if tok.hasPrefix("_:") { return (tok, false) }
        let expanded = expand(tok)
        let isLiteral = tok.first?.isNumber ?? false || tok == "true" || tok == "false" || tok.hasPrefix("+") || tok.hasPrefix("-")
        return (expanded, isLiteral)
    }

    private func freshBlank() -> String {
        blankCounter += 1
        return "_:anon\(blankCounter)"
    }
}

private extension UInt8 {
    var isLetter: Bool { (self >= 0x41 && self <= 0x5a) || (self >= 0x61 && self <= 0x7a) }
    var isDigit: Bool { self >= 0x30 && self <= 0x39 }
}


// MARK: - manifest 数据模型（bundle 内 TTL 的语义抽取）

struct Lv2PortMeta {
    var index: UInt32
    var symbol: String
    var name: String
    var isInput: Bool
    var isAudio: Bool
    var isAtom: Bool // atom:AtomPort（事件/状态端口）—— 接专用清零缓冲，不进参数表
    var designated: Bool // lv2:designation（latency/freewheeling/enabled 等标准端口）—— 不作用户参数
    var min: Double?
    var max: Double?
    var def: Double?
}

struct Lv2PluginMeta {
    var uri: String
    var name: String
    var vendor: String
    var version: String
    var binary: String // bundle 相对路径
    var ports: [Lv2PortMeta]
    var audioIn: Int { ports.filter { $0.isAudio && $0.isInput }.count }
    var audioOut: Int { ports.filter { $0.isAudio && !$0.isInput }.count }
    var params: [Lv2PortMeta] { ports.filter { !$0.isAudio && !$0.isAtom && $0.isInput && !$0.designated } }
}

/// 解析 bundle：manifest.ttl → 插件条目（seeAlso 引用的数据文件合并解析）。
func parseLv2Bundle(path: String) -> [Lv2PluginMeta] {
    let manifest = TurtleParser.parseFile(URL(fileURLWithPath: path).appendingPathComponent("manifest.ttl").path)
    let type = "\(kLv2Core)Plugin"
    var plugins: [String: [String]] = [:] // uri -> seeAlso 文件
    var binaries: [String: String] = [:]
    for t in manifest where t.subject != "_:x" {
        if t.predicate == "http://www.w3.org/1999/02/22-rdf-syntax-ns#type" && t.object == type {
            plugins[t.subject] = []
        }
    }
    guard !plugins.isEmpty else { return [] }
    for t in manifest {
        if plugins[t.subject] != nil {
            if t.predicate == "\(kLv2Core)binary" { binaries[t.subject] = t.object }
            if t.predicate == "http://www.w3.org/2000/01/rdf-schema#seeAlso" { plugins[t.subject]?.append(t.object) }
        }
    }
    var out: [Lv2PluginMeta] = []
    for (uri, seeAlso) in plugins.sorted(by: { $0.key < $1.key }) {
        var triples = manifest.filter { $0.subject == uri }
        for f in seeAlso {
            let dataPath = resolveRelative(base: path, rel: f)
            triples.append(contentsOf: TurtleParser.parseFile(dataPath))
        }
        out.append(buildMeta(uri: uri, triples: triples, binary: binaries[uri]))
    }
    return out
}

func resolveRelative(base: String, rel: String) -> String {
    if rel.hasPrefix("/") { return rel }
    return URL(fileURLWithPath: base).appendingPathComponent(rel).standardized.path
}

private func buildMeta(uri: String, triples: [TurtleTriple], binary: String?) -> Lv2PluginMeta {
    var name = uri
    var vendor = ""
    var version = ""
    var ports: [UInt32: Lv2PortMeta] = [:]

    let portNodes = triples.filter { $0.predicate == "\(kLv2Core)port" }.map(\.object)
    var portInfo: [String: [TurtleTriple]] = [:]
    for node in portNodes {
        portInfo[node] = triples.filter { $0.subject == node }
    }
    // DPF 等「端口属性直接写在插件主体」以外的形态：属性挂在端口节点上
    for (node, ts) in portInfo {
        var p = Lv2PortMeta(index: 0, symbol: node, name: node, isInput: false, isAudio: false, isAtom: false, designated: false, min: nil, max: nil, def: nil)
        for t in ts {
            switch t.predicate {
            case "\(kLv2Core)index": p.index = UInt32(Double(t.object) ?? 0)
            case "\(kLv2Core)symbol": p.symbol = t.object
            case "\(kLv2Core)designation": p.designated = true
            case "http://www.w3.org/2000/01/rdf-schema#label": p.name = t.object
            case "http://www.w3.org/1999/02/22-rdf-syntax-ns#type":
                if t.object == "\(kLv2Core)InputPort" { p.isInput = true }
                if t.object == "\(kLv2Core)OutputPort" { p.isInput = false }
                if t.object == "\(kLv2Core)AudioPort" { p.isAudio = true }
                if t.object == "\(kLv2Core)ControlPort" { p.isAudio = false }
                if t.object == "http://lv2plug.in/ns/ext/atom#AtomPort" { p.isAtom = true; p.isAudio = false }
            case "\(kLv2Core)minimum": p.min = Double(t.object.filter { "0123456789+-.eE".contains($0) })
            case "\(kLv2Core)maximum": p.max = Double(t.object.filter { "0123456789+-.eE".contains($0) })
            case "\(kLv2Core)default": p.def = Double(t.object.filter { "0123456789+-.eE".contains($0) })
            default: break
            }
        }
        if p.name == node { p.name = p.symbol }
        ports[p.index] = p
    }
    for t in triples where portInfo[t.subject] == nil {
        switch t.predicate {
        case "http://usefulinc.com/ns/doap#name": name = t.object
        case "http://usefulinc.com/ns/doap#maker":
            vendor = t.object // 字符串直接用；资源节点取其 foaf:name
        case "http://usefulinc.com/ns/doap#version", "http://lv2plug.in/ns/lv2core#minorVersion":
            version = t.object
        case "http://xmlns.com/foaf/0.1/name":
            if vendor.isEmpty { vendor = t.object }
        default: break
        }
    }
    // doap:maker 为资源节点（[ foaf:name "..." ]）时：从 maker 对象的 foaf:name 三元组回填
    if vendor.isEmpty || vendor.hasPrefix("_:") {
        let makerNode = triples.first { $0.predicate == "http://usefulinc.com/ns/doap#maker" }?.object
        if let node = makerNode, let foaf = triples.first(where: { $0.subject == node && $0.predicate == "http://xmlns.com/foaf/0.1/name" }) {
            vendor = foaf.object
        }
    }
    return Lv2PluginMeta(uri: uri, name: name, vendor: vendor.hasPrefix("_:") ? "" : vendor,
                         version: version, binary: binary ?? "", ports: ports.values.sorted { $0.index < $1.index })
}


// MARK: - 库句柄（dlopen 缓存）

final class Lv2Library {
    static let lock = NSLock()
    static var cache: [String: Lv2Library] = [:]

    let path: String
    private let handle: UnsafeMutableRawPointer
    private let descriptorFn: (@convention(c) (UInt32) -> UnsafeRawPointer?)?

    static func open(binaryPath: String) throws -> Lv2Library {
        let key = URL(fileURLWithPath: binaryPath).resolvingSymlinksInPath().path
        lock.lock()
        if let lib = cache[key] { lock.unlock(); return lib }
        lock.unlock()
        guard let h = dlopen(key, RTLD_NOW | RTLD_LOCAL) else {
            throw CoreError.plugin("dlopen 失败: \(String(cString: dlerror()))")
        }
        guard let sym = dlsym(h, "lv2_descriptor") else {
            dlclose(h)
            throw CoreError.plugin("缺少 lv2_descriptor 符号（不是 LV2 插件）")
        }
        // lv2_descriptor 是函数：dlsym 返回的即函数地址（不能当指针解引用 —— 与 clap_entry
        // 结构体变量不同），unsafeBitCast 到 C 函数类型直接调用
        let fn = unsafeBitCast(sym, to: (@convention(c) (UInt32) -> UnsafeRawPointer?).self)
        let lib = Lv2Library(path: key, handle: h, descriptorFn: fn)
        lock.lock(); cache[key] = lib; lock.unlock()
        return lib
    }

    private init(path: String, handle: UnsafeMutableRawPointer, descriptorFn: (@convention(c) (UInt32) -> UnsafeRawPointer?)?) {
        self.path = path
        self.handle = handle
        self.descriptorFn = descriptorFn
    }

    /// 按 URI 查描述符（遍历 lv2_descriptor 索引直到 NULL）。
    func descriptor(uri: String) -> UnsafePointer<LV2Descriptor>? {
        guard let fn = descriptorFn else { return nil }
        var i: UInt32 = 0
        while let raw = fn(i) {
            let d = raw.assumingMemoryBound(to: LV2Descriptor.self)
            if let u = d.pointee.uri, String(cString: u) == uri { return UnsafePointer(d) }
            i += 1
        }
        return nil
    }

    /// 全部描述符 URI（探测）。
    func allUris() -> [String] {
        guard let fn = descriptorFn else { return [] }
        var out: [String] = []
        var i: UInt32 = 0
        while let raw = fn(i) {
            let d = raw.assumingMemoryBound(to: LV2Descriptor.self)
            if let u = d.pointee.uri { out.append(String(cString: u)) }
            i += 1
        }
        return out
    }
}


// MARK: - LV2 实例

final class Lv2Instance: @unchecked Sendable {
    let identity: String // "lv2|<bundle>#<uri>"
    let pluginName: String
    let inChannels: Int
    let outChannels: Int
    let latency: Int // LV2 延迟经 latency 控制端口报告 —— v1 先不消费（0）

    private var handle: UnsafeMutableRawPointer?
    private var descriptor: UnsafePointer<LV2Descriptor>?
    private var paramMeta: [UInt32: (min: Double, max: Double)] = [:]
    private var paramValues: [UInt32: Double] = [:]
    private let paramLock = NSLock()
    // 端口连接：音频端口 → 平面通道；控制端口 → Float32 槽（paramSlots 含输出控制端口）
    private var audioInPorts: [UInt32] = []
    private var audioOutPorts: [UInt32] = []
    private var paramSlots: [UInt32: UnsafeMutablePointer<Float32>] = [:]
    private let mapper = UridMapper()
    private var featureStorage: UnsafeMutablePointer<OpaquePointer?>?
    private var mapStruct: UnsafeMutablePointer<LV2URIDMap>?
    private var unmapStruct: UnsafeMutablePointer<LV2URIDUnmap>?
    private var optionsRaw: UnsafeMutableRawPointer?
    private var sampleRateStorage: UnsafeMutablePointer<Float32>?
    private var blockLenStorage: UnsafeMutablePointer<Int32>?
    private var workerStruct: UnsafeMutablePointer<LV2WorkerSchedule>?
    private let mapURI = stableCStr(kLv2UridMapURI)
    private let unmapURI = stableCStr(kLv2UridUnmapURI)
    private let optionsURI = stableCStr(kLv2OptionsURI)
    private let workerURI = stableCStr(kLv2WorkerURI)
    // worker 线程与队列（schedule_work 入队；线程执行 work()；respond 回包入队待音频线程递送）。
    // 状态全部住在 workerCtx（线程持盒不持实例 —— deinit 可达性见 Lv2WorkerContext 注释）
    var workerInterface: UnsafeMutablePointer<LV2WorkerInterface>?
    private var workerThread: Thread?
    private let workerCtx = Lv2WorkerContext()
    private var workerCtxOpaque: UnsafeMutableRawPointer?
    private let plane: UnsafeMutablePointer<Float32> // 8 声道上限 * maxFrames
    private var atomScratch: UnsafeMutableRawPointer!
    private var steadyFrames: UInt32 = 0
    var lastError: String?

    init(bundlePath: String, uri: String, log: ((String) -> Void)? = nil) throws {
        self.identity = pluginIdentity(format: "lv2", path: bundlePath, pluginID: uri)

        // manifest 元数据（端口/参数来自 TTL —— 权威，不依赖实例自报）
        let metas = parseLv2Bundle(path: bundlePath)
        guard let meta = metas.first(where: { $0.uri == uri }) ?? metas.first else {
            throw CoreError.plugin("bundle 内无此插件: \(uri)")
        }
        self.pluginName = meta.name.isEmpty ? uri : meta.name
        guard meta.audioIn > 0 else {
            throw CoreError.plugin("该插件没有音频输入端口（乐器插件需要 MIDI，暂不支持）")
        }
        guard meta.audioIn <= 8, meta.audioOut <= 8 else {
            throw CoreError.plugin("音频端口数超限（>8）")
        }
        self.inChannels = meta.audioIn
        self.outChannels = meta.audioOut
        self.latency = 0 // LV2 延迟经 latency 控制端口报告 —— v1 先不消费

        // dlopen 二进制（manifest lv2:binary；缺省 bundle 内任一 .so/.dylib）
        var binary = resolveRelative(base: bundlePath, rel: meta.binary)
        if meta.binary.isEmpty || !FileManager.default.fileExists(atPath: binary) {
            let items = (try? FileManager.default.contentsOfDirectory(atPath: bundlePath)) ?? []
            if let so = items.first(where: { $0.hasSuffix(".so") || $0.hasSuffix(".dylib") }) {
                binary = URL(fileURLWithPath: bundlePath).appendingPathComponent(so).path
            }
        }
        let lib = try Lv2Library.open(binaryPath: binary)
        guard let desc = lib.descriptor(uri: uri) else {
            throw CoreError.plugin("二进制内无此 URI: \(uri)")
        }
        self.descriptor = desc

        // features：URID map/unmap（回调经 handle 取回 mapper）
        let mapperOpaque = Unmanaged.passRetained(mapper).toOpaque()
        let mapP = UnsafeMutablePointer<LV2URIDMap>.allocate(capacity: 1)
        mapP.initialize(to: LV2URIDMap(handle: mapperOpaque, map: { handle, uri in
            guard let handle else { return 0 }
            let m = Unmanaged<UridMapper>.fromOpaque(handle).takeUnretainedValue()
            let s = String(cString: uri)
            let id = m.map(s)
            if getenv("WW_PLUGIN_DEBUG") != nil {
                FileHandle.standardError.write("[lv2] map '\(s)' -> \(id)\n".data(using: .utf8)!)
            }
            return id
        }))
        mapStruct = mapP
        let unmapP = UnsafeMutablePointer<LV2URIDUnmap>.allocate(capacity: 1)
        unmapP.initialize(to: LV2URIDUnmap(handle: mapperOpaque, unmap: { handle, id in
            guard let handle else { return nil }
            let m = Unmanaged<UridMapper>.fromOpaque(handle).takeUnretainedValue()
            return m.unmap(id).flatMap { strdup($0).map { UnsafePointer($0) } } // 极少调用：strdup 泄漏可忽略
        }))
        unmapStruct = unmapP

        // options feature：sampleRate（atom:Float）+ nominal/maxBlockLength（atom:Int）。
        // 官方 options.h：feature data 直接指向 option 数组（零值项终止）；
        // LV2_Options_Option = ctx(u32) subject(u32) key(u32) size(u32) type(u32) pad value(ptr)
        // = 32 字节/项 —— 按 C 布局手工写字节（Swift 结构布局无跨语言保证）
        let optRaw = UnsafeMutableRawPointer.allocate(byteCount: 4 * 32, alignment: 8)
        func writeOption(_ i: Int, key: UInt32, size: UInt32, type: UInt32, value: UnsafeRawPointer?) {
            let p = optRaw + i * 32
            p.storeBytes(of: UInt32(0), as: UInt32.self) // context
            (p + 4).storeBytes(of: UInt32(0), as: UInt32.self) // subject
            (p + 8).storeBytes(of: key, as: UInt32.self)
            (p + 12).storeBytes(of: size, as: UInt32.self)
            (p + 16).storeBytes(of: type, as: UInt32.self)
            (p + 24).storeBytes(of: value, as: UnsafeRawPointer?.self)
        }
        let sampleRateP = UnsafeMutablePointer<Float32>.allocate(capacity: 1)
        sampleRateP.initialize(to: 48000)
        sampleRateStorage = sampleRateP
        let blockLenP0 = UnsafeMutablePointer<Int32>.allocate(capacity: 2)
        blockLenP0[0] = 512 // nominal（DPF 只做优化提示）
        blockLenP0[1] = Int32(kLv2MaxFrames) // max（run 单次上限，与 scratch 一致）
        blockLenStorage = blockLenP0
        writeOption(0, key: mapper.map("http://lv2plug.in/ns/ext/options#sampleRate"),
                    size: UInt32(MemoryLayout<Float32>.size),
                    type: mapper.map("http://lv2plug.in/ns/ext/atom#Float"),
                    value: UnsafeRawPointer(sampleRateP))
        writeOption(1, key: mapper.map("http://lv2plug.in/ns/ext/buf-size#nominalBlockLength"),
                    size: UInt32(MemoryLayout<Int32>.size),
                    type: mapper.map("http://lv2plug.in/ns/ext/atom#Int"),
                    value: UnsafeRawPointer(blockLenP0))
        writeOption(2, key: mapper.map("http://lv2plug.in/ns/ext/buf-size#maxBlockLength"),
                    size: UInt32(MemoryLayout<Int32>.size),
                    type: mapper.map("http://lv2plug.in/ns/ext/atom#Int"),
                    value: UnsafeRawPointer(blockLenP0 + 1))
        writeOption(3, key: 0, size: 0, type: 0, value: nil) // 终止项
        if getenv("WW_PLUGIN_DEBUG") != nil {
            for i in 0..<3 {
                let p = optRaw + i * 32
                let k = (p + 8).load(as: UInt32.self)
                FileHandle.standardError.write("[lv2] option[\(i)] key=\(k)\n".data(using: .utf8)!)
            }
        }
        optionsRaw = optRaw

        // worker feature：handle 指向宿主上下文盒（feature 在 instantiate 之前构造，
        // 此时还没有插件 handle）；schedule_work 音频线程入队
        let ctxOpaque = Unmanaged.passRetained(workerCtx).toOpaque()
        workerCtxOpaque = ctxOpaque
        let workerP = UnsafeMutablePointer<LV2WorkerSchedule>.allocate(capacity: 1)
        workerP.initialize(to: LV2WorkerSchedule(handle: ctxOpaque, scheduleWork: { handle, size, data in
            guard let ctx = Lv2WorkerContext.from(handle), let data, size > 0 else { return 0 }
            let copy = malloc(Int(size))!
            memcpy(copy, data, Int(size))
            ctx.cond.lock()
            ctx.workQueue.append((copy, size))
            ctx.cond.signal()
            ctx.cond.unlock()
            return 0
        }))
        workerStruct = workerP

        let feats = UnsafeMutablePointer<OpaquePointer?>.allocate(capacity: 5)
        let f1 = UnsafeMutablePointer<LV2Feature>.allocate(capacity: 1)
        f1.initialize(to: LV2Feature(uri: mapURI, data: UnsafeMutableRawPointer(mapP)))
        let f2 = UnsafeMutablePointer<LV2Feature>.allocate(capacity: 1)
        f2.initialize(to: LV2Feature(uri: unmapURI, data: UnsafeMutableRawPointer(unmapP)))
        let f3 = UnsafeMutablePointer<LV2Feature>.allocate(capacity: 1)
        f3.initialize(to: LV2Feature(uri: optionsURI, data: optionsRaw))
        let f4 = UnsafeMutablePointer<LV2Feature>.allocate(capacity: 1)
        f4.initialize(to: LV2Feature(uri: workerURI, data: UnsafeMutableRawPointer(workerP)))
        feats[0] = OpaquePointer(f1)
        feats[1] = OpaquePointer(f2)
        feats[2] = OpaquePointer(f3)
        feats[3] = OpaquePointer(f4)
        feats[4] = nil
        featureStorage = feats

        // 实例化 + 端口连接 + 激活
        // LV2 规范要求 bundle_path「直接拼文件名即得包内路径」—— 必须以 '/' 结尾，
        // 否则插件 bundle_path + "res.wav" 会拼出 "...foo.lv2res.wav"，资源加载失败
        let bundleCStr = stableCStr(bundlePath.hasSuffix("/") ? bundlePath : bundlePath + "/")
        defer { free(UnsafeMutablePointer(mutating: bundleCStr)) }
        guard let h = desc.pointee.instantiate?(UnsafeRawPointer(desc), 48000, bundleCStr, UnsafePointer(feats)) else {
            throw CoreError.plugin("instantiate 失败（feature 不满足？）")
        }
        self.handle = h

        // worker 扩展（可选）：extension_data 取接口（线程启动延后到全部属性就绪）
        let workerIfaceURI = stableCStr(kLv2WorkerIfaceURI)
        defer { free(UnsafeMutablePointer(mutating: workerIfaceURI)) }
        if let raw = desc.pointee.extensionData?(workerIfaceURI) {
            workerInterface = raw.assumingMemoryBound(to: LV2WorkerInterface.self)
        }

        plane = UnsafeMutablePointer<Float32>.allocate(capacity: 16 * kLv2MaxFrames)
        plane.initialize(repeating: 0, count: 16 * kLv2MaxFrames)
        atomScratch = UnsafeMutableRawPointer.allocate(byteCount: 8192, alignment: 8)
        memset(atomScratch, 0, 8192)
        var inUsed = 0, outUsed = 0
        for p in meta.ports {
            if p.isAudio {
                let ch = p.isInput ? inUsed : outUsed
                desc.pointee.connectPort?(h, p.index, plane + (p.isInput ? 0 : 8) * kLv2MaxFrames + ch * kLv2MaxFrames)
                if p.isInput { audioInPorts.append(p.index); inUsed += 1 } else { audioOutPorts.append(p.index); outUsed += 1 }
            } else if p.isAtom {
                // 事件/状态端口：8KB 清零缓冲（零 = 空 atom 序列；插件读不到事件即跳过）
                desc.pointee.connectPort?(h, p.index, atomScratch)
            } else {
                let slot = UnsafeMutablePointer<Float32>.allocate(capacity: 1)
                slot.initialize(to: Float32(p.def ?? 0))
                desc.pointee.connectPort?(h, p.index, slot)
                paramSlots[p.index] = slot
                if p.isInput {
                    if let mn = p.min, let mx = p.max { paramMeta[p.index] = (mn, mx) }
                    paramValues[p.index] = p.def ?? 0
                }
            }
        }
        desc.pointee.activate?(h)
        // worker 线程最后启动。线程闭包只持盒（对实例弱引用）——闭包整段持实例强引用
        // 会让 deinit 永不可达（audit P2）。
        if workerInterface != nil {
            workerCtx.inst = self
            let ctx = workerCtx
            let thread = Thread { Lv2Instance.workerMain(ctx) }
            thread.name = "sonicanvas.lv2.worker"
            thread.start()
            workerThread = thread
        }
    }

    deinit {
        if let h = handle {
            // worker 线程先收（bounded 等待），再 deactivate/cleanup —— 避免 work() 执行中拆插件。
            // 此刻对 self 的弱引用已归零：线程即使正拿着队列项也取不到实例，只会释放数据退出。
            workerCtx.cond.lock()
            workerCtx.stopping = true
            workerCtx.cond.broadcast()
            let deadline = Date().addingTimeInterval(2.0)
            while workerCtx.alive && Date() < deadline {
                workerCtx.cond.unlock(); usleep(2000); workerCtx.cond.lock()
            }
            workerCtx.cond.unlock()
            descriptor?.pointee.deactivate?(h)
            descriptor?.pointee.cleanup?(h)
        }
        for item in workerCtx.workQueue { free(item.data) }
        for item in workerCtx.responseQueue { free(item.data) }
        if let op = workerCtxOpaque { Unmanaged<Lv2WorkerContext>.fromOpaque(op).release() }
        if let op = mapStruct?.pointee.handle {
            Unmanaged<UridMapper>.fromOpaque(op).release()
        }
        mapStruct?.deallocate()
        unmapStruct?.deallocate()
        optionsRaw?.deallocate()
        sampleRateStorage?.deallocate()
        blockLenStorage?.deallocate()
        workerStruct?.deallocate()
        if let feats = featureStorage {
            for i in 0..<5 { feats[i].flatMap { UnsafeMutableRawPointer($0).assumingMemoryBound(to: LV2Feature.self).deallocate() } }
        }
        featureStorage?.deallocate()
        for slot in paramSlots.values { slot.deallocate() }
        plane.deallocate()
        if atomScratch != nil { atomScratch.deallocate() }
        free(UnsafeMutablePointer(mutating: mapURI))
        free(UnsafeMutablePointer(mutating: unmapURI))
        free(UnsafeMutablePointer(mutating: optionsURI))
        free(UnsafeMutablePointer(mutating: workerURI))
    }

    /// worker 线程主体（静态：闭包只捕获盒）：取 work 项 → plugin.work()（respond 回包入队）。
    private static func workerMain(_ ctx: Lv2WorkerContext) {
        ctx.cond.lock()
        ctx.alive = true
        ctx.cond.unlock()
        while true {
            ctx.cond.lock()
            while ctx.workQueue.isEmpty && !ctx.stopping {
                ctx.cond.wait()
            }
            if ctx.workQueue.isEmpty && ctx.stopping {
                ctx.alive = false
                ctx.cond.broadcast()
                ctx.cond.unlock()
                return
            }
            let item = ctx.workQueue.removeFirst()
            let inst = ctx.inst // 每项按弱引用取实例（仅在本次调用期间持强）
            ctx.cond.unlock()
            if let inst, let wi = inst.workerInterface, let work = wi.pointee.work, let h = inst.handle,
               let ctxOpaque = inst.workerCtxOpaque {
                // 规范 5 参：respond_handle 传宿主盒；respond 回包入队，音频线程下一拍
                // 经 work_response 递送
                _ = work(h, { rhandle, size, data in
                    guard let ctx = Lv2WorkerContext.from(rhandle), let data, size > 0 else { return 0 }
                    let copy = malloc(Int(size))!
                    memcpy(copy, data, Int(size))
                    ctx.cond.lock()
                    ctx.responseQueue.append((copy, size))
                    ctx.cond.unlock()
                    return 0
                }, ctxOpaque, item.size, UnsafeRawPointer(item.data))
            }
            free(item.data)
        }
    }

    /// 音频线程：run 后递送 worker 回包（work_response）。
    private func drainResponses() {
        workerCtx.cond.lock()
        guard !workerCtx.responseQueue.isEmpty else { workerCtx.cond.unlock(); return }
        let items = workerCtx.responseQueue
        workerCtx.responseQueue.removeAll()
        workerCtx.cond.unlock()
        if let wi = workerInterface, let resp = wi.pointee.workResponse, let h = handle {
            for item in items {
                _ = resp(h, item.size, UnsafeRawPointer(item.data))
                free(item.data)
            }
        } else {
            for item in items { free(item.data) }
        }
    }

    /// 控制线程：参数变更 → 直接写控制端口槽（对齐 Float32 存储原子）。
    func queueParams(_ values: [UInt32: Double]) {
        guard handle != nil else { return }
        paramLock.lock()
        for (id, v) in values.sorted(by: { $0.key < $1.key }) {
            let clamped: Double
            if let m = paramMeta[id] { clamped = min(max(v, m.min), m.max) } else { clamped = v }
            if paramValues[id] == clamped { continue }
            paramValues[id] = clamped
            paramSlots[id]?.pointee = Float32(clamped)
        }
        paramLock.unlock()
    }

    func paramValue(_ id: UInt32) -> Double? {
        paramLock.lock(); defer { paramLock.unlock() }
        return paramValues[id]
    }

    /// 音频线程：交错 → 平面（音频端口按序）→ run → 交错（后增益）；run 后递送 worker 回包。
    func processBlock(inBuf: UnsafePointer<Float32>?, inCh: Int, outBuf: UnsafeMutablePointer<Float32>, outCh: Int, frames: Int, gain: Float32) {
        guard let h = handle, let d = descriptor else {
            bypassCopy(inBuf, inCh, outBuf, outCh, frames, gain)
            return
        }
        var offset = 0
        while offset < frames {
            let n = min(frames - offset, kLv2MaxFrames)
            // 交错 → 平面 in（plane 前 8 通道）
            for c in 0..<inChannels {
                let dst = plane + c * kLv2MaxFrames
                if let inBuf, c < inCh {
                    let src = inBuf + offset * inCh + c
                    for f in 0..<n { dst[f] = src[f * inCh] }
                } else {
                    for f in 0..<n { dst[f] = 0 }
                }
            }
            d.pointee.run?(h, UInt32(n))
            drainResponses()
            // 平面 out（plane 后 8 通道）→ 交错（后增益）
            let cp = min(outChannels, outCh)
            for c in 0..<cp {
                let src = plane + (8 + c) * kLv2MaxFrames
                let dst = outBuf + offset * outCh + c
                for f in 0..<n { dst[f * outCh] = src[f] * gain }
            }
            if outChannels < outCh {
                for f in 0..<n { for c in outChannels..<outCh { (outBuf + (offset + f) * outCh + c).pointee = 0 } }
            }
            steadyFrames += UInt32(n)
            offset += n
        }
    }

    private func bypassCopy(_ inBuf: UnsafePointer<Float32>?, _ inCh: Int, _ outBuf: UnsafeMutablePointer<Float32>, _ outCh: Int, _ frames: Int, _ gain: Float32) {
        for f in 0..<frames {
            for c in 0..<outCh {
                let v: Float32 = (inBuf != nil && c < inCh) ? inBuf![f * inCh + c] * gain : 0
                outBuf[f * outCh + c] = v
            }
        }
    }
}

extension Lv2Instance: GraphPluginInstance {}


// MARK: - 探测（plugin-probe 子进程内执行）

enum Lv2Probe {
    /// 单 bundle 探测：manifest 元数据 + 实例化验证（调用方在 plugin-probe 子进程内执行；
    /// 崩溃只影响该子进程，扫描侧逐 URI spawn 不连坐）。
    static func probeBundle(path: String, uri: String?, withParams: Bool) -> [[String: Any]] {
        let metas = parseLv2Bundle(path: path)
        guard !metas.isEmpty else { return [["format": "lv2", "path": path, "error": "manifest 无插件条目"]] }
        var out: [[String: Any]] = []
        for meta in metas where uri == nil || uri == meta.uri {
            var entry: [String: Any] = [
                "format": "lv2",
                "path": path,
                "id": meta.uri,
                "name": meta.name.isEmpty ? URL(fileURLWithPath: path).lastPathComponent : meta.name,
                "vendor": meta.vendor,
                "version": meta.version,
                "description": "",
                "inChannels": meta.audioIn,
                "outChannels": meta.audioOut,
                "latency": 0,
            ]
            if withParams {
                entry["params"] = meta.params.map { p in
                    [
                        "id": UInt64(p.index),
                        "name": p.name.isEmpty ? p.symbol : p.name,
                        "module": "",
                        "min": p.min ?? 0,
                        "max": p.max ?? 1,
                        "default": p.def ?? 0,
                        "flags": 0,
                    ] as [String: Any]
                }
            }
            // 实例化验证（dlopen + instantiate + activate + 立即拆）—— 在 plugin-probe
            // 子进程内执行；崩溃/失败的插件带 error 条目（GUI 隐藏），不进目录 →
            // 不会被核内实例化（实测 carla.lv2 系列在第三方宿主内实例化 SIGSEGV）。
            do {
                let inst = try Lv2Instance(bundlePath: path, uri: meta.uri)
                _ = inst.inChannels
            } catch {
                entry["error"] = "实例化失败: \(error.localizedDescription)"
            }
            out.append(entry)
        }
        return out
    }
}
