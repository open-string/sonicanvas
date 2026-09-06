import Foundation

/// 动态 JSON 值 —— 与 CoreAudio 核协议 / REST 信封 / GUI wire 格式逐字段兼容的通用载体。
/// 移植自 JS 的动态对象操作(等价于 JS 里直接改 obj.key),避免为每个半结构化形状建模。
public enum JSONValue: Equatable, Hashable {
    case null
    case bool(Bool)
    case int(Int64)
    case double(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    // ---------------- 动态访问(移植 JS obj.key / truthy 语义) ----------------

    public var isNull: Bool { if case .null = self { return true }; return false }
    public var truthy: Bool {
        switch self {
        case .null: return false
        case .bool(let b): return b
        case .int(let i): return i != 0
        case .double(let d): return d != 0
        case .string(let s): return !s.isEmpty
        case .array(let a): return !a.isEmpty
        case .object(let o): return !o.isEmpty
        }
    }
    public var boolValue: Bool? {
        switch self {
        case .bool(let b): return b
        case .int(let i): return i != 0
        case .double(let d): return d != 0
        default: return nil
        }
    }
    public var boolOrFalse: Bool { boolValue ?? false }
    public var doubleValue: Double? {
        switch self {
        case .bool(let b): return b ? 1 : 0
        case .int(let i): return Double(i)
        case .double(let d): return d
        case .string(let s): return Double(s)
        default: return nil
        }
    }
    public var doubleOrZero: Double { doubleValue ?? 0 }
    public var intValue: Int? {
        switch self {
        case .int(let i): return Int(i)
        case .double(let d): return d.isFinite && d == d.rounded() ? Int(d) : nil
        case .string(let s): return Int(s)
        default: return nil
        }
    }
    public var intOrZero: Int { intValue ?? 0 }
    public var stringValue: String? {
        if case .string(let s) = self { return s }
        return nil
    }
    public var arrayValue: [JSONValue]? {
        if case .array(let a) = self { return a }
        return nil
    }
    public var objectValue: [String: JSONValue]? {
        if case .object(let o) = self { return o }
        return nil
    }
    /// JS `String(x)` 语义(对象给 nil 由调用方兜底)
    public var coercedString: String? {
        switch self {
        case .string(let s): return s
        case .int(let i): return String(i)
        case .double(let d): return String(d)
        case .bool(let b): return String(b)
        default: return nil
        }
    }

    public subscript(key: String) -> JSONValue? {
        get { objectValue?[key] }
        set { self = Self.setting(self, key, newValue) }
    }
    public subscript(index: Int) -> JSONValue? {
        guard let a = arrayValue, index >= 0, index < a.count else { return nil }
        return a[index]
    }

    private static func setting(_ base: JSONValue, _ key: String, _ value: JSONValue?) -> JSONValue {
        if case .object(var o) = base {
            if let value { o[key] = value } else { o.removeValue(forKey: key) }
            return .object(o)
        }
        return base
    }

    public static func obj(_ pairs: [(String, JSONValue?)]) -> JSONValue {
        var o: [String: JSONValue] = [:]
        for (k, v) in pairs where v != nil { o[k] = v! }
        return .object(o)
    }

    // ---------------- 编解码 ----------------

    public func encoded(pretty: Bool = false) -> String {
        guard let data = encodedData(pretty: pretty) else { return "null" }
        return String(data: data, encoding: .utf8) ?? "null"
    }

    public func encodedData(pretty: Bool = false) -> Data? {
        guard let obj = nsObject else { return nil }
        if JSONSerialization.isValidJSONObject(obj) {
            var opts: JSONSerialization.WritingOptions = [.withoutEscapingSlashes]
            if pretty { opts.insert(.prettyPrinted); opts.insert(.sortedKeys) }
            return try? JSONSerialization.data(withJSONObject: obj, options: opts)
        }
        // 标量根(fragment)兜底
        return switch self {
        case .string(let s): "\"\(s)\"".data(using: .utf8)
        case .int(let i): String(i).data(using: .utf8)
        case .double(let d): String(d).data(using: .utf8)
        case .bool(let b): String(b).data(using: .utf8)
        default: "null".data(using: .utf8)
        }
    }

    public static func parse(_ data: Data) -> JSONValue? {
        if let obj = (try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])) {
            return fromNS(obj)
        }
        return nil
    }
    public static func parse(_ text: String) -> JSONValue? {
        parse(Data(text.utf8))
    }
    /// 宽松解析:JS `Number()` 语义(字符串数字/bool → number)
    public var asDoubleLoose: Double? {
        switch self {
        case .int, .double, .bool: return doubleValue
        case .string(let s): return Double(s.trimmingCharacters(in: .whitespaces))
        default: return nil
        }
    }

    private var nsObject: Any? {
        switch self {
        case .null: return NSNull()
        case .bool(let b): return NSNumber(value: b)
        case .int(let i): return NSNumber(value: i)
        case .double(let d): return NSNumber(value: d)
        case .string(let s): return s
        case .array(let a): return a.map { $0.nsObject as Any }
        case .object(let o):
            var dict: [String: Any] = [:]
            for (k, v) in o { dict[k] = v.nsObject as Any }
            return dict
        }
    }

    private static func fromNS(_ obj: Any) -> JSONValue {
        switch obj {
        case is NSNull: return .null
        case let n as NSNumber:
            // CFBoolean 判定(避免 true 被当 1)
            if CFGetTypeID(n) == CFBooleanGetTypeID() { return .bool(n.boolValue) }
            if let i = Int64(exactly: n) { return .int(i) }
            return .double(n.doubleValue)
        case let s as String: return .string(s)
        case let a as [Any]: return .array(a.map(fromNS))
        case let d as [String: Any]:
            var o: [String: JSONValue] = [:]
            for (k, v) in d { o[k] = fromNS(v) }
            return .object(o)
        default: return .null
        }
    }
}

// MARK: - 字面量构造(写图/测试时顺手;刻意不实现 ExpressibleByNilLiteral —— 否则 `cond ? x : nil`
// 会被推成 .null 而非 Optional,埋下可选链失效的坑)

extension JSONValue: ExpressibleByStringLiteral, ExpressibleByIntegerLiteral,
    ExpressibleByFloatLiteral, ExpressibleByBooleanLiteral,
    ExpressibleByArrayLiteral, ExpressibleByDictionaryLiteral {
    public init(stringLiteral value: String) { self = .string(value) }
    public init(integerLiteral value: Int64) { self = .int(value) }
    public init(floatLiteral value: Double) { self = .double(value) }
    public init(booleanLiteral value: Bool) { self = .bool(value) }
    public init(arrayLiteral elements: JSONValue...) { self = .array(elements) }
    public init(dictionaryLiteral elements: (String, JSONValue)...) {
        var o: [String: JSONValue] = [:]
        for (k, v) in elements { o[k] = v }
        self = .object(o)
    }
}

extension JSONValue {
    /// [String: Double] 视图(pluginParams 等)
    public var doubleMap: [String: Double]? {
        guard let o = objectValue else { return nil }
        var out: [String: Double] = [:]
        for (k, v) in o { if let d = v.doubleValue { out[k] = d } }
        return out
    }
    /// [Double] 视图
    public var doubleArray: [Double]? { arrayValue?.map { $0.doubleOrZero } }
    public var stringArray: [String]? {
        guard let a = arrayValue else { return nil }
        return a.compactMap { $0.stringValue }
    }
}

// MARK: - Encodable 桥(强类型模型 → wire JSON)

public struct AnyEncodable: Encodable {
    let encodeFn: (Encoder) throws -> Void
    public init(_ wrap: some Encodable) {
        encodeFn = { try wrap.encode(to: $0) }
    }
    public func encode(to encoder: Encoder) throws { try encodeFn(encoder) }
}

extension JSONValue {
    /// 强类型 Encodable → JSONValue(JSONEncoder 出的键按字母序,不影响语义)
    public init<T: Encodable>(from value: T) {
        guard let data = try? JSONEncoder().encode(AnyEncodable(value)),
              let parsed = JSONValue.parse(data) else {
            self = .null
            return
        }
        self = parsed
    }
}

// MARK: - 深拷贝

extension JSONValue {
    public func deepCopy() -> JSONValue { self } // 值类型,天然深拷贝
}
