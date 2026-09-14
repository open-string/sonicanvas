import Foundation
import SonicanvasKit

// sonicanvasd —— 常驻控制面 daemon(Swift,取代 node bin/sonicanvas.js serve)。
//   serve [--port N] [--host H] [--home DIR] [--no-hardware] [--no-seed] [--no-autolife]
//        [--web-root DIR] [--helper PATH]
// SIGINT/SIGTERM 走正常退出流程(停音频核/落盘配置);SONICANVAS_SUPERVISED=1 时
// 壳被强杀(ppid=1)自退,不遗留孤儿 daemon 与音频核。

var args = Array(CommandLine.arguments.dropFirst())
let sub = args.first ?? "serve"
if sub != "serve" {
    FileHandle.standardError.write(Data("usage: sonicanvasd serve [--port N] [--host H] [--home DIR]\n".utf8))
    exit(2)
}
args.removeFirst()

func takeFlag(_ name: String) -> String? {
    guard let i = args.firstIndex(of: name) else { return nil }
    let v = i + 1 < args.count ? args[i + 1] : nil
    if i + 1 < args.count { args.removeSubrange(i...i + 1) } else { args.remove(at: i) }
    return v
}

let env = ProcessInfo.processInfo.environment
let port = takeFlag("--port").flatMap { UInt16($0) } ?? UInt16(env["SONICANVAS_PORT"] ?? "") ?? 17788
let host = takeFlag("--host") ?? "127.0.0.1"
let defaultHome = NSHomeDirectory() + "/.sonicanvas"
var home = takeFlag("--home") ?? env["SONICANVAS_HOME"] ?? defaultHome
let webRoot = takeFlag("--web-root")
let helperPath = takeFlag("--helper")
let noHardware = args.contains("--no-hardware")
let noSeed = args.contains("--no-seed")
let noAutolife = args.contains("--no-autolife")

// .app 首启迁移:Application Support/sonicanvas 为空且旧位置 ~/.sonicanvas 有配置 → 复制一次
func migrateLegacyHome() {
    guard home != defaultHome else { return }
    let dst = home + "/config.json"
    let src = defaultHome + "/config.json"
    if !fileExists(dst), fileExists(src) {
        try? FileManager.default.createDirectory(atPath: home, withIntermediateDirectories: true)
        try? FileManager.default.copyItem(atPath: src, toPath: dst)
        print("migrated config from \(src) → \(dst)")
    }
}
migrateLegacyHome()

var opts = DaemonOptions(home: home)
opts.port = port
opts.host = host
opts.useHardware = !noHardware
opts.firstRunSeed = !noSeed
opts.autolife = !noAutolife
if let webRoot { opts.webRoot = webRoot }
if let helperPath { opts.helperCmd = helperPath.split(separator: " ").map(String.init) }

// 信号 → 正常退出(自管道:异步信号安全)
let shutdownSem = DispatchSemaphore(value: 0)
var sigpipe: [Int32] = [0, 0]
pipe(&sigpipe)
let sigWrite = sigpipe[1]
for sig in [SIGINT, SIGTERM] {
    signal(sig) { _ in
        _ = write(sigWrite, [1], 1)
    }
}
let sigSrc = DispatchSource.makeReadSource(fileDescriptor: sigpipe[0], queue: .main)
sigSrc.setEventHandler { shutdownSem.signal() }
sigSrc.resume()

let daemon: Daemon
do {
    daemon = try startDaemon(opts)
} catch {
    FileHandle.standardError.write(Data("error: \(error)\n".utf8))
    exit(1)
}
print("sonicanvas daemon listening on \(daemon.url)")
print("web GUI: \(daemon.url)/   (config: \(home))")
if let hw = daemon.hardware {
    let st = hw.status()
    print("audio core: running — \((st["coreaudioDevices"]?.arrayValue ?? []).count) CoreAudio device(s)")
    print("提示: 内置麦克风需在 系统设置 → 隐私与安全性 → 麦克风 中授权 sc-audio / 终端")
} else {
    print("audio core: unavailable (bin/sc-audio missing — 仅配置模式,无实时音频)")
}
print("press Ctrl-C to stop")
fflush(stdout)

// 孤儿看门狗:壳被强杀后本进程 ppid 变 1 → 自退
if env["SONICANVAS_SUPERVISED"] == "1" {
    let t = DispatchSource.makeTimerSource(queue: .global())
    t.schedule(deadline: .now() + 3, repeating: 3)
    t.setEventHandler {
        if getppid() == 1 { exit(0) }
    }
    t.resume()
}

// 阻塞等退出信号
_ = shutdownSem.wait(timeout: .distantFuture)
daemon.shutdown()
exit(0)
