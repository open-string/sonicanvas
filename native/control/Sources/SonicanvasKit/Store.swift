import Foundation

/// config.json 原子读写(与 store.js 同语义:tmp + fsync + rename;损坏改名备份并抛错)。
public final class Store {
    public let home: String
    public var file: String { home + "/config.json" }

    public init(_ home: String) { self.home = home }

    /// 读 config.json:缺失返回 nil(全新环境);存在但损坏时改名 .corrupt.<时间戳> 备份并抛错
    /// —— 静默按全新环境处理会在下一次 save 时无声覆盖用户全部 Profile。
    public func load() throws -> JSONValue? {
        guard fileExists(file) else { return nil }
        guard let text = readFileText(file), let parsed = JSONValue.parse(text) else {
            let ts = ISO8601DateFormatter().string(from: Date())
                .replacingOccurrences(of: ":", with: "-").replacingOccurrences(of: ".", with: "-")
            let backup = "\(file).corrupt.\(ts)"
            try? FileManager.default.moveItem(atPath: file, toPath: backup)
            throw ModelError("配置文件损坏（JSON 解析失败）：\(file) —— 原文件已备份为 \(backup)；修复后改回原名可恢复，或删除后重新配置")
        }
        if case .object = parsed { return parsed }
        // 顶层非对象视同损坏(与 JS parsed && typeof parsed === 'object' 一致)
        let ts = ISO8601DateFormatter().string(from: Date())
            .replacingOccurrences(of: ":", with: "-").replacingOccurrences(of: ".", with: "-")
        let backup = "\(file).corrupt.\(ts)"
        try? FileManager.default.moveItem(atPath: file, toPath: backup)
        throw ModelError("配置文件损坏（JSON 解析失败）：\(file) —— 原文件已备份为 \(backup)；修复后改回原名可恢复，或删除后重新配置")
    }

    public func save(_ state: JSONValue) {
        try? FileManager.default.createDirectory(atPath: home, withIntermediateDirectories: true)
        let tmp = file + ".tmp"
        // 临时文件先 fsync 再 rename:断电时 rename 可先于数据落盘,两个文件一起丢
        let data = state.encodedData(pretty: true) ?? Data("{}".utf8)
        let fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC, 0o644)
        guard fd >= 0 else { return }
        defer { close(fd) }
        _ = data.withUnsafeBytes { write(fd, $0.baseAddress, $0.count) }
        fsync(fd)
        rename(tmp, file)
    }
}
