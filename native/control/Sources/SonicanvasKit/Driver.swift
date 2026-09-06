import Foundation

/**
 * SonicanvasVirtualAudio HAL 驱动自动安装(driver.js 移植;仅打包 App 生效)。
 * 驱动 bundle 随 .app 分发;daemon 启动时与系统 HAL 目录比对主二进制 sha256:
 * 缺失/版本不一致 → osascript 管理员授权复制 + 重启 coreaudiod。
 * 状态:absent / current / needs-install / installed / canceled / failed。
 */
public let HAL_DRIVER_DIR = "/Library/Audio/Plug-Ins/HAL"
public let DRIVER_NAME = "SonicanvasVirtualAudio.driver"

public func bundledDriverPath(_ appRoot: String) -> String { appRoot + "/" + DRIVER_NAME }

/// 驱动版本指纹:主二进制 sha256(Info.plist 含构建时间戳,不适合比对)。
public func driverDigest(_ bundlePath: String) throws -> String {
    let bin = bundlePath + "/Contents/MacOS/SonicanvasVirtualAudio"
    guard let data = readFileData(bin) else { throw ModelError("cannot read \(bin)") }
    return sha256Hex(data)
}

/// 同步检查(不弹窗不安装):absent / current / needs-install。
public func checkBundledDriver(_ appRoot: String, halDir: String = HAL_DRIVER_DIR) -> String {
    let bundled = bundledDriverPath(appRoot)
    guard fileExists(bundled) else { return "absent" }
    let installed = halDir + "/" + DRIVER_NAME
    if fileExists(installed), let a = try? driverDigest(installed), let b = try? driverDigest(bundled), a == b {
        return "current"
    }
    return "needs-install"
}

func shq(_ s: String) -> String { "'" + s.replacingOccurrences(of: "'", with: "'\\''") + "'" }

public typealias DriverRunner = (String, [String]) -> (code: Int32, err: String)

public func defaultDriverRun(_ cmd: String, _ args: [String]) -> (code: Int32, err: String) {
    let r = runCommand(cmd, args, timeout: 600)
    return (r.code, r.stderr.trimmingCharacters(in: .whitespacesAndNewlines))
}

/// 安装(幂等):absent/current 直接返回;needs-install → 管理员授权复制 + 重启 coreaudiod。
public func installBundledDriver(appRoot: String, halDir: String = HAL_DRIVER_DIR,
                                 logger: (String) -> Void = { _ in },
                                 run: DriverRunner = defaultDriverRun) -> (status: String, error: String?) {
    let check = checkBundledDriver(appRoot, halDir: halDir)
    if check != "needs-install" { return (check, nil) }
    let bundled = bundledDriverPath(appRoot)
    let installed = halDir + "/" + DRIVER_NAME
    logger("安装虚拟声卡驱动 → \(halDir)(需要管理员权限)")
    let shell = "rm -rf \(shq(installed)) && cp -R \(shq(bundled)) \(shq(halDir + "/")) && (killall coreaudiod || true)"
    let script = "do shell script \(JSONValue.string(shell).encoded()) with administrator privileges with prompt \(JSONValue.string("sonicanvas:安装虚拟声卡驱动").encoded())"
    let (code, err) = run("/usr/bin/osascript", ["-e", script])
    if code == 0 {
        logger("虚拟声卡驱动已安装,coreaudiod 已重启")
        return ("installed", nil)
    }
    let canceled = err.range(of: "-128|canceled|取消", options: [.regularExpression, .caseInsensitive]) != nil
    logger(canceled ? "用户取消了驱动安装" : "驱动安装失败:\(err.isEmpty ? "exit \(code)" : err)")
    return (canceled ? "canceled" : "failed", err.isEmpty ? "exit \(code)" : err)
}
