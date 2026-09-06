import Foundation

/* 应用图标提取(appicons.js 移植)。解析应用名 → .app 路径 → iconutil/qlmanage 取 PNG,
 * 落盘缓存(键 = bundle 路径 + mtime 哈希)。找不到 / 提不出 → nil。 */

let APP_DIRS: [String] = [
    "/Applications", "/Applications/Utilities", "/System/Applications",
    "/System/Applications/Utilities", NSHomeDirectory() + "/Applications",
]

var appScanCache: (ts: Int64, map: [String: String])?
let appScanLock = NSLock()
let APP_SCAN_TTL: Int64 = 60_000

func scanAppDirs() -> [String: String] {
    appScanLock.lock(); defer { appScanLock.unlock() }
    if let c = appScanCache, nowMs() - c.ts < APP_SCAN_TTL { return c.map }
    var map: [String: String] = [:]
    for dir in APP_DIRS {
        for e in (try? FileManager.default.contentsOfDirectory(atPath: dir)) ?? [] where e.hasSuffix(".app") {
            let key = String(e.dropLast(4)).lowercased()
            if map[key] == nil { map[key] = dir + "/" + e }
        }
    }
    appScanCache = (nowMs(), map)
    return map
}

/// 应用名 → .app 路径(解析失败 nil)。含路径分隔符一律拒绝(防穿越)。
func resolveBundleFor(_ name: String, _ apps: [JSONValue]) -> String? {
    if let a = apps.first(where: { $0["name"]?.stringValue == name && ($0["bundle"]?.stringValue ?? "").isEmpty == false }),
       let b = a["bundle"]?.stringValue, fileExists(b) { return b }
    if name.isEmpty || name.contains("/") || name.contains("..") { return nil }
    for dir in APP_DIRS {
        let p = "\(dir)/\(name).app"
        if fileExists(p) { return p }
    }
    return scanAppDirs()[name.lowercased()]
}

func findIcns(_ appPath: String) -> String? {
    var iconName: String?
    let r = runCommand("/usr/bin/plutil", ["-extract", "CFBundleIconFile", "raw", "-o", "-", appPath + "/Contents/Info.plist"], timeout: 2)
    if r.code == 0 {
        let s = r.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
        if !s.isEmpty { iconName = s }
    }
    var cands: [String] = []
    if let iconName, !iconName.contains("/") { cands.append(iconName.hasSuffix(".icns") ? iconName : iconName + ".icns") }
    cands += ["AppIcon.icns", "app.icns", "icon.icns"]
    for c in cands {
        let p = appPath + "/Contents/Resources/" + c
        if fileExists(p) { return p }
    }
    return nil
}

/// iconset 文件里选最接近 256px 的(@2x 记倍数;同距优先 ≥256)。
func pickIconsetPng(_ files: [String]) -> String? {
    var best: (f: String, score: Double)?
    let re = try! NSRegularExpression(pattern: "^icon_(\\d+)x\\d+(@2x)?\\.png$")
    for f in files {
        let ns = f as NSString
        guard let m = re.firstMatch(in: f, range: NSRange(location: 0, length: ns.length)) else { continue }
        let base = Double(ns.substring(with: m.range(at: 1))) ?? 0
        let size = base * (m.range(at: 2).location != NSNotFound ? 2 : 1)
        let score = abs(size - 256) - (size >= 256 ? 0.5 : 0)
        if best == nil || score < best!.score { best = (f, score) }
    }
    return best?.f
}

func extractPng(_ appPath: String, _ outPng: String) -> Bool {
    let tmp = NSTemporaryDirectory() + "wwicon-" + UUID().uuidString
    try? FileManager.default.createDirectory(atPath: tmp, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(atPath: tmp) }
    if let icns = findIcns(appPath) {
        let setDir = tmp + "/x.iconset"
        let r = runCommand("/usr/bin/iconutil", ["-c", "iconset", icns, "-o", setDir], timeout: 5)
        if r.code == 0, let pick = pickIconsetPng((try? FileManager.default.contentsOfDirectory(atPath: setDir)) ?? []) {
            if (try? FileManager.default.copyItem(atPath: setDir + "/" + pick, toPath: outPng)) != nil { return true }
        }
    }
    let r = runCommand("/usr/bin/qlmanage", ["-t", "-s", "256", "-o", tmp, appPath], timeout: 5)
    _ = r
    let produced = tmp + "/" + (appPath as NSString).lastPathComponent + ".png"
    if fileExists(produced), (try? FileManager.default.copyItem(atPath: produced, toPath: outPng)) != nil { return true }
    return false
}

var iconInflight: [String: DispatchSemaphore] = [:]
let iconLock = NSLock()

/// 主入口:应用名 → 缓存 PNG 路径(nil = 解析/提取失败)。
public func appIconPng(name: String, apps: [JSONValue], cacheDir: String) -> String? {
    guard let bundle = resolveBundleFor(name.trimmingCharacters(in: .whitespaces), apps) else { return nil }
    var isDir: ObjCBool = false
    guard FileManager.default.fileExists(atPath: bundle, isDirectory: &isDir), isDir.boolValue else { return nil }
    var st = stat()
    stat(bundle, &st)
    let mtimeMs = Int64(Double(st.st_mtimespec.tv_sec) * 1000 + Double(st.st_mtimespec.tv_nsec) / 1e6)
    let key = insecureSha1Hex("\(bundle):\(mtimeMs)")
    let out = "\(cacheDir)/\(key).png"
    if fileExists(out) { return out }
    iconLock.lock()
    if let sem = iconInflight[key] {
        iconLock.unlock()
        sem.wait(); sem.signal()
        return fileExists(out) ? out : nil
    }
    let sem = DispatchSemaphore(value: 0)
    iconInflight[key] = sem
    iconLock.unlock()
    defer { iconLock.lock(); iconInflight.removeValue(forKey: key); iconLock.unlock(); sem.signal() }
    try? FileManager.default.createDirectory(atPath: cacheDir, withIntermediateDirectories: true)
    return extractPng(bundle, out) ? out : nil
}

import CryptoKit
func insecureSha1Hex(_ s: String) -> String {
    Insecure.SHA1.hash(data: Data(s.utf8)).map { String(format: "%02x", $0) }.joined()
}
