// separator_host.swift — 音乐分离 worker（bin/scnet-worker）宿主
//
// "separator" 节点的引擎侧：管理 C++ SCNet 流式分离子进程（--stream 模式）。
// 协议（见 native/separator/scnet_worker.cpp 头注释）：
//   stdin : raw 交错 float32 立体声 @48k（EOF = 排空退出）
//   stdout: 首行 handshake JSON（权重加载完成后），
//           之后 raw 交错 float32 4ch @48k（drums/bass/other/vocals 单声道下混）
//
// 音频线程只做双 SPSC ring 的短临界区拷贝（零堆分配；照 recorder 分支的锁先例，
// 临界区为微秒级 memcpy）。管道读写、handshake 解析都在独立线程：
//   音频线程 → inRing → writer 线程 → stdin 管道
//   stdout 管道 → reader 线程 → outRing → 音频线程（未预热完成前输出静音）
//
// 降级（照 pluginError 模式，不阻塞整图）：worker 缺失/权重加载失败/中途退出/
// in-ring 溢出 → 节点输出静音 + 计数；下一次 mix.set 重编译时重新 acquire 即重试。
// PDC：handshake 上报 latency_sec → latencySamples 计入 totalLatency（2s 上限内）。

import Foundation

// MARK: - SPSC 环形缓冲（锁保护；临界区只有 memcpy）

final class SepRing {
    private let lock = NSLock()
    private var buf: [Float32]
    private var head = 0 // 下一个读位置
    private var count = 0
    let capacity: Int
    private(set) var overflow = 0   // 满溢丢弃的样本数（诊断）
    private(set) var underflow = 0  // 取空补零的样本数（诊断）

    init(capacityFrames: Int, channels: Int) {
        capacity = capacityFrames * channels
        buf = [Float32](repeating: 0, count: capacity)
    }

    var fill: Int {
        lock.lock(); defer { lock.unlock() }
        return count
    }

    /// 写入 n 个 float；满时丢最旧（保实时，不阻塞）。
    func push(_ src: UnsafePointer<Float32>, n: Int) {
        guard n > 0 else { return }
        lock.lock()
        if count + n > capacity {
            let drop = count + n - capacity
            head = (head + drop) % capacity
            count -= drop
            overflow += drop
        }
        let tail = (head + count) % capacity
        let first = min(n, capacity - tail)
        buf.withUnsafeMutableBufferPointer { bp in
            memcpy(bp.baseAddress! + tail, src, first * 4)
            if n > first {
                memcpy(bp.baseAddress!, src + first, (n - first) * 4)
            }
        }
        count += n
        lock.unlock()
    }

    /// 读 n 个 float 到 dst；不足补零（underrun 记账）。返回实际可读数。
    @discardableResult
    func pop(into dst: UnsafeMutablePointer<Float32>, n: Int) -> Int {
        guard n > 0 else { return 0 }
        lock.lock()
        let avail = min(n, count)
        buf.withUnsafeMutableBufferPointer { bp in
            let first = min(avail, capacity - head)
            memcpy(dst, bp.baseAddress! + head, first * 4)
            if avail > first {
                memcpy(dst + first, bp.baseAddress!, (avail - first) * 4)
            }
        }
        head = (head + avail) % capacity
        count -= avail
        if avail < n {
            memset(dst + avail, 0, (n - avail) * 4)
            underflow += n - avail
        }
        lock.unlock()
        return avail
    }

    /// 非破坏读头部最多 n 个 float（自适应 playpoint 的回收路径找零交叉用）。
    @discardableResult
    func peek(into dst: UnsafeMutablePointer<Float32>, n: Int) -> Int {
        guard n > 0 else { return 0 }
        lock.lock()
        let avail = min(n, count)
        buf.withUnsafeMutableBufferPointer { bp in
            let first = min(avail, capacity - head)
            memcpy(dst, bp.baseAddress! + head, first * 4)
            if avail > first {
                memcpy(dst + first, bp.baseAddress!, (avail - first) * 4)
            }
        }
        lock.unlock()
        return avail
    }

    /// 丢弃头部 n 个 float（与 peek 配对；上界钳制到当前水位）。
    func advance(_ n: Int) {
        guard n > 0 else { return }
        lock.lock()
        let drop = min(n, count)
        head = (head + drop) % capacity
        count -= drop
        lock.unlock()
    }
}

// MARK: - 引擎

struct SepConfig {
    var binPath: String
    var weights: String
    var ctxFrames: Int
    var emitFrames: Int
    var marginSec: Double
    var selfTestSec: Double? // 测试钩子：worker --self-test 模式（不加载权重）
    var selfTestStallChunks = 0 // 测试钩子：每 N 块注入一次停顿（模拟计算抖动）
    var selfTestStallMs = 0

    var identity: String {
        [binPath, selfTestSec != nil ? "selftest\(selfTestSec!)" : weights,
         String(ctxFrames), String(emitFrames), String(marginSec),
         "\(selfTestStallChunks)/\(selfTestStallMs)"].joined(separator: "|")
    }

    /// 环境变量覆盖（全部可选）。默认权重束 t64：本机级 CPU 上 RTF≈0.56（t80 档
    /// ≈0.98 临界，热节流易欠载）；质量差距约零点几 dB，追求极致可切回 t80。
    static func fromEnv() -> SepConfig {
        let env = ProcessInfo.processInfo.environment
        func str(_ k: String) -> String? { env[k] }
        let bin = str("SONICANVAS_SEPARATOR_BIN") ?? defaultBinPath()
        var cfg = SepConfig(
            binPath: bin,
            weights: str("SONICANVAS_SEPARATOR_WEIGHTS")
                ?? "/Users/yihui/lab/music_separation/Music-Source-Separation-Training/pretrained/scnet_scratch_t64",
            ctxFrames: str("SONICANVAS_SEPARATOR_CTX_FRAMES").flatMap(Int.init) ?? 64,
            emitFrames: str("SONICANVAS_SEPARATOR_EMIT_FRAMES").flatMap(Int.init) ?? 32,
            marginSec: str("SONICANVAS_SEPARATOR_MARGIN_SEC").flatMap(Double.init) ?? 0.9,
            selfTestSec: str("SONICANVAS_SEPARATOR_SELFTEST").flatMap(Double.init))
        // "N,M"：每 N 块停 M 毫秒
        if let st = str("SONICANVAS_SEPARATOR_SELFTEST_STALL"), let comma = st.firstIndex(of: ",") {
            cfg.selfTestStallChunks = Int(st[..<comma]) ?? 0
            cfg.selfTestStallMs = Int(st[st.index(after: comma)...]) ?? 0
        }
        return cfg
    }

    /// worker 与 sc-audio 同目录（bin/scnet-worker）。
    static func defaultBinPath() -> String {
        let exe = URL(fileURLWithPath: CommandLine.arguments.first ?? "sc-audio")
        return exe.deletingLastPathComponent().appendingPathComponent("scnet-worker").path
    }
}

final class SeparatorEngine {
    let config: SepConfig
    private(set) var latencySamples = 0 // 48k 帧单位（预热门限 + PDC）
    private(set) var ready = false
    private(set) var failed = false
    private(set) var error: String?
    private let stateLock = NSLock()

    private let proc = Process()
    private var stdinHandle: FileHandle?
    private var stdoutHandle: FileHandle?
    private var stderrText = "" // 诊断（封顶）
    private var stopped = false
    private var writerThread: Thread?
    private var readerThread: Thread?
    private let handshakeSem = DispatchSemaphore(value: 0)

    let inRing = SepRing(capacityFrames: 48000 * 2, channels: 2)   // 2s 立体声
    let outRing = SepRing(capacityFrames: 48000 * 6, channels: 4)  // 6s × 4ch
    private var primed = false
    private var silentChunk = [Float32](repeating: 0, count: 8192) // 无输入时喂零（帧对齐）

    // —— 自适应 playpoint（NetEQ 式；全部音频线程私有写）——
    // 欠载事件 → 目标延迟 +32ms（上限 +1.5s）并暂停消费等回充：代价是插入一段
    // 静音间隙，换取此后整块不断流；连续 30s 干净回放 → 在头部 16ms 窗口内四声道
    // 最大幅度最小的帧处丢 ≤8ms，缓慢回收额外延迟（近似零交叉丢弃，咔哒最小化）。
    private var targetExtra = 0     // 基准之上的额外延迟（48k 帧）
    private var holding = false     // 欠载后暂停消费，直到回充到目标水位
    private var inEvent = false     // 连续欠载帧归并为一个事件（只 bump 一次）
    private var cleanFrames = 0     // 自上次事件起的干净播放帧数（回收计时）
    private var shrinkBuf = [Float32](repeating: 0, count: 768 * 4) // 回收窥视窗 16ms×4ch

    init?(config: SepConfig) {
        self.config = config

        guard FileManager.default.fileExists(atPath: config.binPath) else {
            fail("worker 未找到: \(config.binPath)（npm run build:worker）")
            return nil
        }
        let stdinPipe = Pipe()
        let stdoutPipe = Pipe()
        let stderrPipe = Pipe()
        proc.executableURL = URL(fileURLWithPath: config.binPath)
        var args: [String]
        if let st = config.selfTestSec {
            args = ["--self-test", String(format: "%.4f", st)]
            if config.selfTestStallChunks > 0, config.selfTestStallMs > 0 {
                args += ["--stall-every", String(config.selfTestStallChunks),
                         "--stall-ms", String(config.selfTestStallMs)]
            }
        } else {
            args = ["--stream", "--weights", config.weights,
                    "--ctx-frames", String(config.ctxFrames),
                    "--emit-frames", String(config.emitFrames),
                    "--margin-sec", String(format: "%.3f", config.marginSec)]
        }
        proc.arguments = args
        proc.standardInput = stdinPipe
        proc.standardOutput = stdoutPipe
        proc.standardError = stderrPipe
        do {
            try proc.run()
        } catch {
            fail("worker 启动失败: \(error.localizedDescription)")
            return nil
        }
        stdinHandle = stdinPipe.fileHandleForWriting
        stdoutHandle = stdoutPipe.fileHandleForReading

        // stderr 排水线程（防 64KB 管道满堵死 worker；保留尾部供诊断）
        let stderrHandle = stderrPipe.fileHandleForReading
        Thread.detachNewThread { [weak self] in
            var acc = ""
            while let s = self, !s.isStopped {
                let d = stderrHandle.availableData
                if d.isEmpty { break }
                if let t = String(data: d, encoding: .utf8) {
                    acc += t
                    if acc.count > 16384 { acc = String(acc.suffix(8192)) }
                    s.stateLock.lock(); s.stderrText = acc; s.stateLock.unlock()
                }
            }
        }

        // reader：首行 handshake → 之后 PCM 进 outRing
        readerThread = Thread(block: { [weak self] in self?.readerLoop() })
        readerThread?.name = "sep-reader"
        readerThread?.qualityOfService = .userInitiated
        readerThread?.start()

        // 等待 handshake（权重加载约 1-3s；超时按失败降级）
        let wait = handshakeSem.wait(timeout: .now() + 15)
        stateLock.lock()
        let ok = ready
        stateLock.unlock()
        if wait == .timedOut && !ok {
            fail("worker handshake 超时")
            shutdown()
            return nil
        }
        if !ok {
            shutdown()
            return nil
        }
        primed = false

        writerThread = Thread(block: { [weak self] in self?.writerLoop() })
        writerThread?.name = "sep-writer"
        writerThread?.qualityOfService = .userInitiated
        writerThread?.start()
    }

    private var isStopped: Bool {
        stateLock.lock(); defer { stateLock.unlock() }
        return stopped
    }

    /// worker 进程是否仍在运行（诊断/退役断言）。
    var isProcessRunning: Bool { proc.isRunning }

    private func fail(_ msg: String) {
        stateLock.lock()
        if error == nil { error = msg }
        failed = true
        ready = false
        stateLock.unlock()
    }

    private func readerLoop() {
        guard let out = stdoutHandle else { return }
        var handshakeDone = false
        var line = Data()
        while !isStopped {
            let chunk = out.availableData
            if chunk.isEmpty { break } // EOF：worker 退出
            if !handshakeDone {
                line.append(chunk)
                if let nl = line.firstIndex(of: 0x0A) {
                    let jsonPart = line[line.startIndex..<nl]
                    var rest = line[line.index(after: nl)...]
                    if !parseHandshake(Data(jsonPart)) {
                        fail("handshake 无效")
                        handshakeSem.signal()
                        return
                    }
                    handshakeDone = true
                    handshakeSem.signal()
                    line = Data()
                    pushPCM(&rest)
                }
            } else {
                var d = chunk
                pushPCM(&d)
            }
        }
        if !handshakeDone {
            fail("worker 在 handshake 前退出: \(tailStderr())")
            handshakeSem.signal()
        } else if !isStopped {
            fail("worker 退出: \(tailStderr())")
        }
    }

    private func parseHandshake(_ data: Data) -> Bool {
        guard let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              obj["ok"] as? Bool == true,
              let lat = obj["latency_sec"] as? Double else { return false }
        stateLock.lock()
        latencySamples = max(0, Int(lat * 48000))
        ready = true
        stateLock.unlock()
        return true
    }

    private func pushPCM(_ data: inout Data) {
        let floats = data.count / 4
        guard floats > 0 else { return }
        data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) in
            guard let base = raw.baseAddress else { return }
            outRing.push(base.assumingMemoryBound(to: Float32.self), n: floats)
        }
    }

    private func tailStderr() -> String {
        stateLock.lock(); defer { stateLock.unlock() }
        return String(stderrText.suffix(240)).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func writerLoop() {
        var scratch = [Float32](repeating: 0, count: 16384)
        while !isStopped {
            let n = inRing.fill
            if n == 0 {
                usleep(1000)
                continue
            }
            let take = min(n, scratch.count)
            _ = inRing.pop(into: &scratch, n: take)
            // 管道写阻塞只挂 writer 线程；SIGPIPE 已在 SeparatorCache 初始化时忽略
            let data = Data(bytes: scratch, count: take * 4)
            do {
                try stdinHandle?.write(contentsOf: data)
            } catch {
                fail("stdin 写入失败（worker 已退出?）")
                return
            }
        }
    }

    /// 音频线程入口（driveMix separator 分支）：交错立体声入 → 交错 4ch 出。
    /// 未预热/欠载保持/失败时输出静音。零堆分配（outCh≠4 为冷路径除外）。
    func process(inBuf: UnsafePointer<Float32>?, inCh: Int,
                 outBuf: UnsafeMutablePointer<Float32>, outCh: Int, frames: Int) {
        if failed {
            memset(outBuf, 0, frames * outCh * 4)
            return
        }
        // 输入侧：喂 in-ring（inCh 不足 2 时补零声道，保持流连续）
        if let ib = inBuf, inCh >= 2 {
            inRing.push(ib, n: frames * 2)
        } else {
            var done = 0
            while done < frames * 2 {
                let n = min(silentChunk.count, frames * 2 - done)
                inRing.push(&silentChunk, n: n)
                done += n
            }
        }
        // —— 输出侧：自适应 playpoint（水位一律按 4ch 帧数计，ring 的 fill 是
        // float 计数 —— 旧实现此处错拿帧数比 float 数，门限实际只有设计值 1/4）——
        let targetFrames = latencySamples + targetExtra
        let fillFrames = outRing.fill / 4
        if holding {
            guard fillFrames >= targetFrames else {
                memset(outBuf, 0, frames * outCh * 4)
                return
            }
            holding = false
        } else if !primed {
            guard fillFrames >= targetFrames else {
                memset(outBuf, 0, frames * outCh * 4)
                return
            }
            primed = true
        }
        if outCh == 4 {
            let got = outRing.pop(into: outBuf, n: frames * 4)
            adapt(gotFloats: got, wantFloats: frames * 4, frames: frames)
        } else {
            // 防御路径（正常 createNode 恒为 4）：4ch → outCh 重排
            var tmp = [Float32](repeating: 0, count: frames * 4) // 冷路径，可分配
            let got = outRing.pop(into: &tmp, n: frames * 4)
            let nc = min(outCh, 4)
            tmp.withUnsafeBufferPointer { tb in
                for f in 0..<frames {
                    for c in 0..<outCh {
                        outBuf[f * outCh + c] = c < nc ? tb[f * 4 + c] : 0
                    }
                }
            }
            adapt(gotFloats: got, wantFloats: frames * 4, frames: frames)
        }
    }

    /// pop 后的自适应记账（音频线程私有）。
    private func adapt(gotFloats: Int, wantFloats: Int, frames: Int) {
        if gotFloats < wantFloats {
            if !inEvent {
                inEvent = true
                holding = true
                cleanFrames = 0
                targetExtra = min(targetExtra + 1536, 72000) // +32ms/事件，上限 +1.5s
            }
        } else {
            inEvent = false
            cleanFrames += frames
            if cleanFrames >= 30 * 48000 && targetExtra > 0 {
                shrinkDelay()
                cleanFrames = 0
            }
        }
    }

    /// 干净期回收：头部 16ms 窗口内找四声道最大幅度最小的帧，从该处丢弃 ≤8ms。
    private func shrinkDelay() {
        let W = 768
        guard outRing.fill / 4 > W + 480 else { return } // 水位太低不回收
        var drop = min(384, targetExtra)
        shrinkBuf.withUnsafeMutableBufferPointer { sb in
            let got = outRing.peek(into: sb.baseAddress!, n: W * 4) / 4
            guard got > 64 else { return }
            var bestFrame = 0
            var bestScore = Float.greatestFiniteMagnitude
            for f in 0..<got {
                var s: Float = 0
                for c in 0..<4 { s = max(s, abs(sb[f * 4 + c])) }
                if s < bestScore { bestScore = s; bestFrame = f }
            }
            drop = min(drop, got - bestFrame)
            guard drop > 0 else { return }
            outRing.advance(drop * 4)
            targetExtra -= drop
        }
    }

    /// 诊断快照（控制线程；自适应字段为音频线程写的良性竞读，同 meters 口径）。
    func statusDict() -> [String: Any] {
        stateLock.lock(); defer { stateLock.unlock() }
        return [
            "ready": ready, "failed": failed, "latencySamples": latencySamples,
            "inOverflow": inRing.overflow, "outUnderflow": outRing.underflow,
            "targetExtraMs": targetExtra * 1000 / 48000,
            "holding": holding,
            "error": error ?? NSNull(),
        ]
    }

    /// 退役：关 stdin 触发 worker 排空退出；超时强杀（照 plugin-probe 收尸模式）。
    func shutdown() {
        stateLock.lock()
        if stopped { stateLock.unlock(); return }
        stopped = true
        stateLock.unlock()
        try? stdinHandle?.close()
        DispatchQueue.global().async { [weak self] in
            guard let self else { return }
            let grace = Date().addingTimeInterval(1.0)
            while self.proc.isRunning && Date() < grace { usleep(50_000) }
            if self.proc.isRunning { self.proc.terminate() }
            let killAt = Date().addingTimeInterval(2.0)
            while self.proc.isRunning && Date() < killAt { usleep(50_000) }
            if self.proc.isRunning { kill(self.proc.processIdentifier, SIGKILL) }
            try? self.stdoutHandle?.close()
        }
    }
}

// MARK: - 引擎缓存（控制线程；mix.set 重编译时按节点键采纳/退役）

final class SeparatorCache {
    static let shared = SeparatorCache()
    private let lock = NSLock()
    private var byNode: [String: SeparatorEngine] = [:]
    private var createdCount = 0

    // worker 意外死亡后写 stdin 会触发 SIGPIPE —— 进程级忽略（写失败由 writer 线程降级）
    private static let ignoreSigpipe: Void = { signal(SIGPIPE, SIG_IGN) }()

    var created: Int {
        lock.lock(); defer { lock.unlock() }
        return createdCount
    }

    /// parseGraph 调用（控制线程）：同键同配置 → 采纳复用；失败/变更 → 重建。
    /// 返回引擎或 nil（worker 缺失/权重坏——节点降级静音）。
    func acquire(nodeKey: String, config: SepConfig) -> SeparatorEngine? {
        _ = SeparatorCache.ignoreSigpipe
        let wanted = config.identity
        var replaced: SeparatorEngine?
        lock.lock()
        if let old = byNode[nodeKey] {
            if old.config.identity == wanted, !old.failed {
                lock.unlock()
                return old
            }
            byNode.removeValue(forKey: nodeKey) // 换配置/旧已失败：先退役再重建
            replaced = old
        }
        lock.unlock()
        if let replaced {
            DispatchQueue.global().asyncAfter(deadline: .now() + 1.0) { [weak replaced] in
                replaced?.shutdown()
            }
        }

        guard let engine = SeparatorEngine(config: config) else { return nil }
        lock.lock()
        byNode[nodeKey] = engine
        createdCount += 1
        lock.unlock()
        return engine
    }

    /// 图重编译后：未出现的节点键退役。与插件缓存不同，退役物是**子进程**——
    /// 不能等下一次 reconcile 再收尸（图稳定后不会有下一个 mix.set，worker 会
    /// 一直活着），退役即调度 1s 宽限后的 shutdown（宽限让旧图的音频周期走完；
    /// shutdown 本身线程安全：音频线程只碰 ring，proc 句柄由收尸闭包独占）。
    func reconcile(activeKeys: Set<String>) {
        var toRetire: [SeparatorEngine] = []
        lock.lock()
        for (k, e) in byNode where !activeKeys.contains(k) {
            toRetire.append(e)
            byNode.removeValue(forKey: k)
        }
        lock.unlock()
        for e in toRetire {
            DispatchQueue.global().asyncAfter(deadline: .now() + 1.0) { [weak e] in
                e?.shutdown()
            }
        }
    }

    /// 诊断快照（graph-selftest 输出自适应 playpoint 状态供回归断言）。
    func statuses() -> [String: [String: Any]] {
        lock.lock(); defer { lock.unlock() }
        return byNode.mapValues { $0.statusDict() }
    }

    /// 存活 worker 进程数（graph-selftest 断言退役收尸用）。
    func aliveProcessCount() -> Int {
        lock.lock(); defer { lock.unlock() }
        return byNode.values.filter { $0.isProcessRunning }.count
    }
}
