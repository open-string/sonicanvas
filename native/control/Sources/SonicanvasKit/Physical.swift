import Foundation

// 设备/应用表(physical.js 移植):核内优先,一次性 helper 兜底,无核 = 空表。

let PHYSICAL_CACHE_MS: Int64 = 5000
var physicalCache: (ts: Int64, inputs: [JSONValue], outputs: [JSONValue], cards: [JSONValue])?
let physicalCacheLock = NSLock()

public func isSoundcardDevice(_ d: JSONValue) -> Bool {
    d["virtual"]?.boolValue == true && (d["inputs"]?.intValue ?? 0) > 0 && (d["outputs"]?.intValue ?? 0) > 0
}

/** hw-audio 设备 JSON → GUI 设备表(虚拟双向设备单条进 cards;managed = SonicanvasVA_ uid)。 */
public func mapNativeDevices(_ devices: [JSONValue]) -> JSONValue {
    var inputs: [JSONValue] = []
    var outputs: [JSONValue] = []
    var cards: [JSONValue] = []
    for d in devices {
        let name = d["name"]?.stringValue ?? ""
        let isVirtual = name.lowercased().range(of: "blackhole|loopback|sonicanvas|weave|aggregate", options: .regularExpression) != nil
            || d["virtual"]?.boolValue == true
        if isSoundcardDevice(d) {
            let uid = d["uid"]?.stringValue
            var c: [String: JSONValue] = [
                "id": .string(slugName(name)), "hwId": d["id"] ?? .null, "name": .string(name),
                "kind": "soundcard", "virtual": true,
                "managed": .bool(uid?.hasPrefix("SonicanvasVA_") == true),
                "default": .bool(d["defaultOutput"]?.boolValue == true),
                "running": .bool(d["runningInput"]?.boolValue == true || d["runningOutput"]?.boolValue == true),
                "channels": .int(Int64(d["inputs"]?.intValue ?? d["outputs"]?.intValue ?? 2)),
                "inputMuted": .bool(d["inputMuted"]?.boolValue == true),
                "outMuted": .bool(d["outMuted"]?.boolValue == true),
                "inVolume": d["inVolume"] ?? .null,
                "outVolume": d["outVolume"] ?? .null,
                "hasInVolume": .bool(d["hasInVolume"]?.boolValue == true),
                "hasOutVolume": .bool(d["hasOutVolume"]?.boolValue == true),
            ]
            if let uid { c["uid"] = .string(uid) } else { c["uid"] = .null }
            cards.append(.object(c))
            continue
        }
        if (d["inputs"]?.intValue ?? 0) > 0 {
            var o: [String: JSONValue] = [
                "id": .string(slugName(name) + "_in"), "hwId": d["id"] ?? .null,
                "name": .string("\(name) (Input)"), "kind": "input", "virtual": .bool(isVirtual),
                "default": .bool(d["defaultInput"]?.boolValue == true),
                "running": .bool(d["runningInput"]?.boolValue == true),
                "channels": .int(Int64(d["inputs"]?.intValue ?? 2)),
                "inputMuted": .bool(d["inputMuted"]?.boolValue == true),
                "inVolume": d["inVolume"] ?? .null,
            ]
            o["hwId"] = d["id"] ?? .null
            inputs.append(.object(o))
        }
        if (d["outputs"]?.intValue ?? 0) > 0 {
            outputs.append(.object([
                "id": .string(slugName(name) + "_out"), "hwId": d["id"] ?? .null,
                "name": .string("\(name) (Output)"), "kind": "output", "virtual": .bool(isVirtual),
                "default": .bool(d["defaultOutput"]?.boolValue == true),
                "running": .bool(d["runningOutput"]?.boolValue == true),
                "channels": .int(Int64(d["outputs"]?.intValue ?? 2)),
                "outMuted": .bool(d["outMuted"]?.boolValue == true),
                "outVolume": d["outVolume"] ?? .null,
            ]))
        }
    }
    return .object(["inputs": .array(inputs), "outputs": .array(outputs), "cards": .array(cards)])
}

/// 一次性 helper(sc-audio list)兜底探测。
func detectNative(_ helper: [String]?) -> JSONValue? {
    guard let helper, fileExists(helper[0]) else { return nil }
    let r = runCommand(helper[0], Array(helper.dropFirst()) + ["list"], timeout: 5)
    guard r.code == 0, let parsed = JSONValue.parse(r.stdout), let result = mapIfNonEmpty(parsed) else { return nil }
    return result
}

func mapIfNonEmpty(_ parsed: JSONValue) -> JSONValue? {
    let mapped = mapNativeDevices(parsed.arrayValue ?? [])
    if (mapped["inputs"]?.arrayValue ?? []).isEmpty && (mapped["outputs"]?.arrayValue ?? []).isEmpty
        && (mapped["cards"]?.arrayValue ?? []).isEmpty { return nil }
    return mapped
}

/**
 * List physical audio hardware。常驻核在线时优先核内查询(零子进程);
 * 否则 spawn 一次性 helper;都不可用 → 空表(仅配置模式)。
 */
public func listPhysical(refresh: Bool = false, hardware: AudioCore? = nil, helper: [String]? = nil) -> JSONValue {
    physicalCacheLock.lock()
    if !refresh, let c = physicalCache, nowMs() - c.ts < PHYSICAL_CACHE_MS {
        physicalCacheLock.unlock()
        return .object(["inputs": .array(c.inputs), "outputs": .array(c.outputs), "cards": .array(c.cards)])
    }
    physicalCacheLock.unlock()
    var result: JSONValue? = nil
    if let hw = hardware, !(hw.devices.isEmpty) { result = mapNativeDevices(hw.devices) }
    if result == nil, refresh, let hw = hardware {
        if let list = hw.devicesList() { result = mapNativeDevices(list) }
    }
    if result == nil { result = detectNative(helper) }
    if result == nil { result = .object(["inputs": .array([]), "outputs": .array([])]) }
    physicalCacheLock.lock()
    physicalCache = (nowMs(), result!["inputs"]?.arrayValue ?? [], result!["outputs"]?.arrayValue ?? [], result!["cards"]?.arrayValue ?? [])
    physicalCacheLock.unlock()
    return result!
}

/// List applications(核内查询;无核 → 空表)。
public func listApps(_ hardware: AudioCore?) -> [JSONValue] {
    if let list = hardware?.processesList(), !list.isEmpty { return list }
    return []
}

// ---------------- 应用包解析(“未运行应用”经文件选择上画布) ----------------

/** 读 .app 的可执行名(plutil 转 raw;失败回退 bundle 文件名)。 */
public func bundleExecutable(_ appPath: String) -> String {
    let r = runCommand("/usr/bin/plutil", ["-extract", "CFBundleExecutable", "raw", "-o", "-",
                                           appPath + "/Contents/Info.plist"], timeout: 2)
    if r.code == 0 {
        let name = r.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
        if !name.isEmpty && !name.contains("\n") { return name }
    }
    return ((appPath as NSString).lastPathComponent as NSString).deletingPathExtension
}

/// 解析用户选择的 .app 路径 → {name, path}。校验绝对路径 + .app 后缀 + 存在。
public func resolveAppBundle(_ rawPath: String) throws -> JSONValue {
    var path = rawPath.trimmingCharacters(in: .whitespaces)
    while path.hasSuffix("/") { path.removeLast() }
    guard path.hasPrefix("/"), path.lowercased().hasSuffix(".app") else {
        throw ModelError("请选择一个应用(.app)")
    }
    var isDir: ObjCBool = false
    guard FileManager.default.fileExists(atPath: path, isDirectory: &isDir), isDir.boolValue else {
        throw ModelError("应用不存在:\(path)")
    }
    return .object(["name": .string(bundleExecutable(path)), "path": .string(path)])
}
