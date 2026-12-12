// separator.swift — SubRoFormer S' 流式人声/乐器分离（内置处理器 "separator"）。
//
// 引擎本体在 native/sprime（C ABI：srf_stream.h）。C 侧自带 worker 线程与固定延迟线：
// 音频线程每次回调只做 FIFO 进出（微秒级短持锁 + memcpy），网络与前后端 DSP 全在
// worker 上跑（实测步时 ~13ms @80ms 步长，独占 RTF 0.06–0.16）。
// 输出 8 声道 = vocals/bass/drums/other × L/R（端口即声道，画布上逐 stem 接线）。
//
// 权重定位顺序：$SONICANVAS_SPRIME_GGUF → 可执行文件旁的 ../Resources/models/（.app 内）
// → 逐级向上的 models/ 与 native/models/（源码树 bin/sc-audio）。
import Foundation
import CSprime

/// 引擎档位 = 模型 × 流式配置（原生 ggml 引擎 20 首 MUSDB 同口径 SDR；delayMs = 节点延迟线深度；
/// RTF 为 M6 独占实测，步时争抢时虚高）。S' = 29M 蒸馏学生（f16 GGUF 58MB）：v2（paper-recipe
/// 微调，GEGLU 门控）全档位优于 v1（+0.26~0.30 SDR），四个 S 档统一用 v2；B = 97M 教师原版
/// （q8_0 GGUF 117MB，与 f16 同速同质：20 首 8.937 vs 8.936）。
enum SprimePreset: String, CaseIterable {
    case balanced  // S' v2 62ms S2/A1/R7：SDR 8.01 · 延迟线 337ms · RTF 0.16
    case lowlat    // S' v2 62ms S1/A1/R7：SDR 7.89 · 207ms · RTF 0.38。
                   // 触发图级低延迟模式：源 ring 水位 100→50ms（AudioCore.compileGraph）
    case eco       // S' v2 62ms S6/A1/R9：SDR 8.16 · 497ms · RTF 0.064（算力最省）
    case quality   // S' v2 93ms S3/A2/R7：SDR 8.21 · 457ms · RTF 0.115
    case bBalanced = "b-balanced" // B 62ms S2/A1/R7：SDR 8.66 · 337ms · RTF ~0.36
    case bQuality  = "b-quality"  // B 93ms S3/A2/R7：SDR 8.94 · 457ms · RTF 0.28
    case bHiq      = "b-hiq"      // B 93ms S6/A2/R8：SDR 9.01 · 577ms · RTF 0.164（最高质量）
    case scnet     // plain SCNet CPU：SDR 7.86 · 延迟线 1157ms · RTF 0.2（CPU 兜底档，Separatit Lightweight）

    /// native/models/ 下的权重文件（scripts/fetch-sprime-model.sh 取回）。
    var weights: String {
        switch self {
        case .lowlat, .balanced, .eco, .quality: return "sprime_v2_f16.gguf"
        case .scnet: return "scnet_plain_t80_f32.gguf"
        default: return "subroformer-perceptual-q8_0.gguf"
        }
    }

    var s: Int32 {
        switch self {
        case .eco, .bHiq, .scnet: return 6
        case .quality, .bQuality: return 3
        case .lowlat: return 1
        default: return 2
        }
    }
    var a: Int32 {
        switch self {
        case .quality, .bQuality, .bHiq: return 2
        default: return 1
        }
    }
    var r: Int32 {
        switch self {
        case .eco: return 9
        case .bHiq: return 8
        default: return 7
        }
    }
    var analysisHalfMs: Double {
        switch self {
        case .quality, .bQuality, .bHiq: return 93
        default: return 62
        }
    }
    /// 0 = C 侧 auto（引擎最坏延迟 + 150ms 余量）
    var delayMs: Int32 { self == .lowlat ? 207 : 0 }
}

/// 一个运行中的分离引擎（一个节点键 + 档位对应一个实例，跨 mix.set 复用）。
final class SprimeSeparator {
    private var handle: OpaquePointer?
    private let lock = UnfairLock()
    let preset: SprimePreset
    private(set) var loadError: String?
    /// 节点引入的固定延迟（采样数，48kHz）——计入 PDC。
    let delayFrames: Int
    /// RT 线程暂存：deinterleave 输入 / 引擎平面输出（块长超限一次性增长）。
    private var stageL: [Float32] = []
    private var stageR: [Float32] = []
    private var stageOut: [Float32] = []

    init(preset: SprimePreset) {
        self.preset = preset
        guard let gguf = SprimeSeparator.locateWeights(file: preset.weights) else {
            loadError = "模型权重缺失（native/models/\(preset.weights)）"
            delayFrames = 0
            return
        }
        var err = [CChar](repeating: 0, count: 256)
        let h: OpaquePointer?
        switch preset {
        case .scnet:      // plain SCNet CPU 引擎（Separatit Lightweight 档）
            h = srf_stream_open_scnet(gguf, 0, &err, err.count)
        case .balanced:   // = Separatit S′ v2 Low Latency 档：Metal 加速布局（TimeMix 融合、缓存旋转等）
            h = srf_stream_open_sprime_tier(gguf, Int32(SRF_TIER_LOW_LATENCY), "metal", &err, err.count)
        case .bHiq:       // = Separatit Original Base 配置（S6/A2/R8@93ms）：同一加速布局
            h = srf_stream_open_original_base(gguf, "metal", &err, err.count)
        default:          // 其余档位沿用参考路径（与研究侧 CLI 同配置逐位一致）
            h = srf_stream_open(gguf, preset.s, preset.a, preset.r, 50, 12,
                                preset.analysisHalfMs, 16, "metal", preset.delayMs, &err, err.count)
        }
        if let h = h {
            handle = h
            delayFrames = Int(srf_stream_delay_samples(h))
            stageL = [Float32](repeating: 0, count: 4096)
            stageR = [Float32](repeating: 0, count: 4096)
            stageOut = [Float32](repeating: 0, count: 8 * 4096)
        } else {
            loadError = String(cString: err)
            delayFrames = 0
        }
    }

    deinit {
        if let h = handle { srf_stream_close(h) }
    }

    /// 音频线程：立体声进（交错 inScratch）、4 单声道 stem 出（交错 outScratch）。
    /// 引擎产出 8 声道（stem×2），此处按 0.5·(L+R) 下混到节点端口。返回 false = 引擎不可用。
    /// out 写 [f*stems + s]；gain 为本块节点增益（含斜坡，由调用方逐帧给）。
    func process(inBuf: UnsafePointer<Float32>, inCh: Int, out: UnsafeMutablePointer<Float32>, frames: Int,
                 stems: Int, gainAt: (Int) -> Float32) -> Bool {
        guard handle != nil else { return false }
        lock.lock()
        if stageL.count < frames { stageL = [Float32](repeating: 0, count: frames) }
        if stageR.count < frames { stageR = [Float32](repeating: 0, count: frames) }
        if stageOut.count < 8 * frames { stageOut = [Float32](repeating: 0, count: 8 * frames) }
        stageL.withUnsafeMutableBufferPointer { lp in
            stageR.withUnsafeMutableBufferPointer { rp in
                if inCh >= 2 {
                    for f in 0..<frames { lp[f] = inBuf[f * inCh]; rp[f] = inBuf[f * inCh + 1] }
                } else {
                    for f in 0..<frames { lp[f] = inBuf[f]; rp[f] = inBuf[f] }
                }
            }
        }
        let ok: Int32 = stageL.withUnsafeMutableBufferPointer { lp in
            stageR.withUnsafeMutableBufferPointer { rp in
                stageOut.withUnsafeMutableBufferPointer { op in
                    srf_stream_process(handle, lp.baseAddress, rp.baseAddress, Int32(frames), op.baseAddress)
                }
            }
        }
        if ok != 0 { lock.unlock(); return false }
        stageOut.withUnsafeBufferPointer { sp in
            for f in 0..<frames {
                let gf = gainAt(f)
                let base = f * stems
                for st in 0..<stems {
                    let l = sp[(st * 2) * frames + f], r = sp[(st * 2 + 1) * frames + f]
                    out[base + st] = (l + r) * 0.5 * gf
                }
            }
        }
        lock.unlock()
        return true
    }

    func reset() {
        lock.lock()
        if let h = handle { srf_stream_reset(h) }
        lock.unlock()
    }

    /// 关停引擎（join worker、释放 Metal 资源）。进程 exit() 前必须调用 ——
    /// ggml 的静态析构会断言设备上没有残留 residency set。
    func close() {
        lock.lock()
        if let h = handle { srf_stream_close(h) }
        handle = nil
        lock.unlock()
    }

    // 诊断（meters/status 上报用；撕裂读容忍）
    var starved: Int64 { handle.map { srf_stream_starved($0) } ?? -1 }
    var stepMsP95: Double { handle.map { srf_stream_step_ms_p95($0) } ?? -1 }
    var stepsRun: Int64 { handle.map { srf_stream_steps($0) } ?? -1 }

    /// 权重查找（file: native/models/ 文件名）：env → .app Resources → 源码树。
    static func locateWeights(file: String) -> String? {
        let envKey: String
        switch file {
        case "subroformer-perceptual-q8_0.gguf": envKey = "SONICANVAS_SUBROB_GGUF"
        case "scnet_plain_t80_f32.gguf": envKey = "SONICANVAS_SCNET_GGUF"
        default: envKey = "SONICANVAS_SPRIME_GGUF"
        }
        let fm = FileManager.default
        if let p = ProcessInfo.processInfo.environment[envKey], fm.fileExists(atPath: p) { return p }
        var dir = URL(fileURLWithPath: CommandLine.arguments[0]).resolvingSymlinksInPath().deletingLastPathComponent()
        for _ in 0..<6 {
            for rel in ["../Resources/models/\(file)", "models/\(file)", "native/models/\(file)"] {
                let cand = dir.appendingPathComponent(rel).standardized
                if fm.fileExists(atPath: cand.path) { return cand.path }
            }
            if dir.pathComponents.count <= 1 { break }
            dir = dir.deletingLastPathComponent()
        }
        return nil
    }
}

/// 引擎实例缓存：按「节点键#档位」复用 —— 图重编译（拖任何参数）不清零分离状态；
/// 档位切换 = 新实例。parseGraph 在协议线程 acquire（首次加载 GGUF + Metal 管线 ~秒级）。
final class SprimeEngineCache {
    static let shared = SprimeEngineCache()
    private var engines: [String: SprimeSeparator] = [:]
    private let lock = NSLock()

    func acquire(nodeKey: String, preset: SprimePreset) -> SprimeSeparator {
        let key = "\(nodeKey)#\(preset.rawValue)"
        lock.lock()
        if let e = engines[key] { lock.unlock(); return e }
        lock.unlock()
        let e = SprimeSeparator(preset: preset)
        lock.lock()
        engines[key] = e
        lock.unlock()
        return e
    }

    /// 图解析尾声调用：释放不再被引用的引擎（~数百 MB GPU/内存）。
    func reconcile(activeKeys: Set<String>) {
        lock.lock()
        let stale = engines.filter { !activeKeys.contains($0.key) }.map { $0.key }
        for k in stale { engines[k] = nil }
        lock.unlock()
    }

    /// 进程收尾：关闭全部引擎（join worker、释放 Metal residency set）。
    func shutdownAll() {
        lock.lock()
        let all = Array(engines.values)
        engines.removeAll()
        lock.unlock()
        for e in all { e.close() }
    }
}
