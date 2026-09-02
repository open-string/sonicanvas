// AU（AudioUnit v2）插件宿主 —— sonicanvas 图内系统/第三方 AU 效果节点的运行时。
// 设计要点（与 clap_host 对称）：
//   · 系统框架 AudioToolbox：AudioComponentFindNext 枚举 + AudioComponentInstanceNew 实例化，
//     无需 vendor 头文件与 SDK；AU 是 macOS 事实标准（Apple 自带 20+ 效果器零成本可用）。
//   · 身份 = 组件描述三元组（type:subtype:manufacturer 4CC）—— 不依赖文件路径，
//     系统重装/升级后仍稳定。
//   · 参数用 AudioUnitGet/SetParameter（全局 scope；线程安全 —— 比 CLAP 事件制简单），
//     值域/默认值来自 kAudioUnitProperty_ParameterInfo。
//   · 渲染（离线语义）：kAudioUnitProperty_SetInputCallback 供给输入（AU 要求有输入连接，
//     直接往 ioData 塞输入会得到 kAudioUnitErr_NoConnection —— 实测 Apple 效果器如此），
//     AudioUnitRender 的 ioData 仅承载输出；图交错缓冲 ↔ 平面的转换在 processBlock 内完成。
//   · 通道配置：kAudioUnitProperty_SupportedNumChannels 里选最优（优先 2/2 立体声），
//     StreamFormat 按选定通道数显式设置（Float32/48k/非交错）。

import AppKit
import AudioToolbox
import CoreAudioKit
import Foundation


// MARK: - 常量（SDK 未导入 Swift 的按头文件值定义）

let kAuMaxFrames = 8192 // MaximumFramesPerSlice 上限；driveMix 单次帧数超过时分块
let kAuMaxChannels = 8
let kAuParamFlagHasCFName: UInt32 = 1 << 27
let kAuParamUnitIndexed: UInt32 = 1
let kAuParamUnitBoolean: UInt32 = 2
let kAuParamUnitCustom: UInt32 = 65535


// MARK: - AU 实例

final class AuInstance: @unchecked Sendable {
    let identity: String // pluginIdentity("au", "", "<type>:<subtype>:<manuf>") = "au|#aufx:bpas:appl"
    let pluginName: String
    let inChannels: Int
    let outChannels: Int
    var latency: Int = 0 // Initialize 后回填（AU 经 kAudioUnitProperty_Latency 报告秒数）
    var unit: AudioUnit? // internal：探测读取参数表
    var lastError: String?

    private var paramMeta: [UInt32: (min: Double, max: Double)] = [:]
    private var paramValues: [UInt32: Double] = [:]
    private let paramLock = NSLock()
    let acceptsNotesFlag: Bool // aumu（乐器）/ aumf（音乐效果）：可接收 MIDI 音符
    // 待递送音符（MIDI/键盘线程写，音频线程 swap 排空后经 MusicDeviceMIDIEvent 递送）
    private var pendingNotes: [(status: UInt8, data1: UInt8, data2: UInt8)] = []
    private var noteScratch: [(status: UInt8, data1: UInt8, data2: UInt8)] = []

    // 渲染 scratch：非交错 AudioBufferList（in/out 各一）+ 平面存储
    private let ablInStorage: UnsafeMutableRawPointer // 回调侧输入列表（count = inChannels）
    private let ablOutStorage: UnsafeMutableRawPointer // 渲染输出列表（count = outChannels）
    private let planeIn: UnsafeMutablePointer<Float32> // kAuMaxChannels * kAuMaxFrames
    private let planeOut: UnsafeMutablePointer<Float32>
    private var steadyTime: Double = 0
    private var selfOpaque: UnsafeRawPointer? // input callback 的 refCon（passUnretained self）

    init(auID: String, log: ((String) -> Void)? = nil) throws {
        // 身份解析："aufx:bpas:appl" → AudioComponentDescription
        let parts = auID.split(separator: ":").map(String.init)
        guard parts.count == 3 else { throw CoreError.plugin("AU 身份非法: \(auID)") }
        let type = fourCCValue(parts[0]), sub = fourCCValue(parts[1]), mfr = fourCCValue(parts[2])
        guard type != 0, sub != 0 else { throw CoreError.plugin("AU 4CC 非法: \(auID)") }
        let isInstrument = parts[0] == "aumu" // 乐器：无音频输入总线，声音由 MIDI 驱动
        self.acceptsNotesFlag = isInstrument || parts[0] == "aumf"
        // 必须与 acquire 里的 pluginIdentity(...) 逐字符一致，否则缓存命中恒 false、
        // 每次 mix.set（含调参去抖）都重建 AU 实例 —— 混响尾清零 + 可听爆音。
        self.identity = pluginIdentity(format: "au", path: "", pluginID: auID)

        var desc = AudioComponentDescription(componentType: type, componentSubType: sub,
                                             componentManufacturer: mfr, componentFlags: 0, componentFlagsMask: 0)
        guard let comp = AudioComponentFindNext(nil, &desc) else {
            throw CoreError.plugin("找不到 AU 组件 \(auID)（可能已卸载）")
        }
        var name = parts[1]
        var nameCF: Unmanaged<CFString>?
        if AudioComponentCopyName(comp, &nameCF) == noErr, let cf = nameCF?.takeUnretainedValue() as String? {
            // 组件名形如 "Apple: AUBandpass" —— 冒号后段即插件名
            name = cf.contains(":") ? String(cf.split(separator: ":", maxSplits: 1).last ?? cf[...]).trimmingCharacters(in: .whitespaces) : cf
        }
        self.pluginName = name

        var ciu: AudioComponentInstance?
        guard AudioComponentInstanceNew(comp, &ciu) == noErr, let inst = ciu else {
            throw CoreError.plugin("AudioComponentInstanceNew 失败: \(auID)")
        }
        self.unit = inst

        // 通道配置：SupportedNumChannels 选最优（优先 2/2；-1 = 任意）。
        // 乐器（aumu）无音频输入总线：inCh 恒 0，只挑输出通道（优先立体声）。
        var inCh = isInstrument ? 0 : 2, outCh = 2
        var found = false
        var infoSize = UInt32(0)
        if AudioUnitGetPropertyInfo(inst, kAudioUnitProperty_SupportedNumChannels, kAudioUnitScope_Global, 0, &infoSize, nil) == noErr,
           infoSize >= UInt32(MemoryLayout<AUChannelInfo>.stride) {
            let n = min(Int(infoSize) / MemoryLayout<AUChannelInfo>.stride, 64)
            var chans = [AUChannelInfo](repeating: AUChannelInfo(inChannels: 0, outChannels: 0), count: n)
            var sz = infoSize
            if AudioUnitGetProperty(inst, kAudioUnitProperty_SupportedNumChannels, kAudioUnitScope_Global, 0, &chans, &sz) == noErr {
                for info in chans {
                    let ic = info.inChannels < 0 ? 2 : Int(info.inChannels)
                    let oc = info.outChannels < 0 ? 2 : Int(info.outChannels)
                    if isInstrument {
                        guard oc >= 1, oc <= kAuMaxChannels else { continue }
                        if oc == 2 { outCh = 2; found = true; break }
                        if !found { outCh = oc; found = true }
                    } else if ic >= 1, oc >= 1, ic <= kAuMaxChannels, oc <= kAuMaxChannels {
                        if ic == 2 && oc == 2 { inCh = 2; outCh = 2; found = true; break }
                        if !found || ic > inCh { inCh = ic; outCh = oc; found = true }
                    }
                }
            }
        }
        self.inChannels = inCh
        self.outChannels = outCh

        // 渲染 scratch（先于 Initialize 分配 —— input callback 属性要在 Initialize 前设置）
        let ablSize = MemoryLayout<AudioBufferList>.size + (kAuMaxChannels - 1) * MemoryLayout<AudioBuffer>.size
        ablInStorage = UnsafeMutableRawPointer.allocate(byteCount: ablSize, alignment: MemoryLayout<AudioBufferList>.alignment)
        ablOutStorage = UnsafeMutableRawPointer.allocate(byteCount: ablSize, alignment: MemoryLayout<AudioBufferList>.alignment)
        planeIn = UnsafeMutablePointer<Float32>.allocate(capacity: kAuMaxChannels * kAuMaxFrames)
        planeOut = UnsafeMutablePointer<Float32>.allocate(capacity: kAuMaxChannels * kAuMaxFrames)
        planeIn.initialize(repeating: 0, count: kAuMaxChannels * kAuMaxFrames)
        planeOut.initialize(repeating: 0, count: kAuMaxChannels * kAuMaxFrames)
        AuInstance.configureABL(ablInStorage.assumingMemoryBound(to: AudioBufferList.self), channels: max(1, inCh), plane: planeIn)
        AuInstance.configureABL(ablOutStorage.assumingMemoryBound(to: AudioBufferList.self), channels: outCh, plane: planeOut)
        // 乐器无输入总线：input scope 的格式/回调都不能设（部分 AU 会报 kAudioUnitErr_InvalidElement）。
        // 格式必须带 NonInterleaved：ABL 是每声道独立 buffer（平面），bytesPerFrame=4 只在
        // 非交错语义下自洽。旧 ASBD 缺该标志 —— Apple 系 AU（AUBase）宽容地按平面处理，
        // JUCE 封装的第三方 AU（Surge/Vital 等）拒绝矛盾格式后保持自身缺省，AudioUnitRender
        // 与我们的平面 ABL 对不上 → 恒渲染静音（实测 Surge XT AU 乐器无声的根因）。
        for (scope, ch) in (inCh > 0 ? [(kAudioUnitScope_Input, inCh), (kAudioUnitScope_Output, outCh)] : [(kAudioUnitScope_Output, outCh)]) {
            var asbd = AudioStreamBasicDescription(
                mSampleRate: 48000, mFormatID: kAudioFormatLinearPCM,
                mFormatFlags: kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked | kAudioFormatFlagIsNonInterleaved,
                mBytesPerPacket: 4, mFramesPerPacket: 1, mBytesPerFrame: 4,
                mChannelsPerFrame: UInt32(ch), mBitsPerChannel: 32, mReserved: 0)
            let st = AudioUnitSetProperty(inst, kAudioUnitProperty_StreamFormat, scope, 0, &asbd, UInt32(MemoryLayout<AudioStreamBasicDescription>.size))
            if st != noErr, getenv("WW_PLUGIN_DEBUG") != nil {
                FileHandle.standardError.write("[au] set format scope=\(scope) ch=\(ch) -> \(st)\n".data(using: .utf8)!)
            }
        }
        var maxFrames = UInt32(kAuMaxFrames)
        AudioUnitSetProperty(inst, kAudioUnitProperty_MaximumFramesPerSlice, kAudioUnitScope_Global, 0, &maxFrames, UInt32(MemoryLayout<UInt32>.size))

        selfOpaque = UnsafeRawPointer(Unmanaged.passUnretained(self).toOpaque())
        if inCh > 0 {
            var cbStruct = AURenderCallbackStruct(inputProc: AuInstance.inputCallback, inputProcRefCon: UnsafeMutableRawPointer(mutating: selfOpaque))
            AudioUnitSetProperty(inst, kAudioUnitProperty_SetRenderCallback, kAudioUnitScope_Input, 0, &cbStruct, UInt32(MemoryLayout<AURenderCallbackStruct>.size))
        }

        guard AudioUnitInitialize(inst) == noErr else {
            AudioComponentInstanceDispose(inst)
            self.unit = nil
            throw CoreError.plugin("AudioUnitInitialize 失败: \(auID)")
        }

        // 参数元数据 + 影子初值（实例化后的当前值 = 出厂默认）
        for (id, m) in AuProbe.readParams(unit: inst) {
            paramMeta[id] = m.meta
            paramValues[id] = m.current
        }

        // 延迟（秒 → 帧）
        var lat: Float64 = 0
        var latSz = UInt32(MemoryLayout<Float64>.size)
        _ = AudioUnitGetProperty(inst, kAudioUnitProperty_Latency, kAudioUnitScope_Global, 0, &lat, &latSz)
        self.latency = Int((lat * 48000).rounded())
    }

    deinit {
        if let inst = unit {
            AudioUnitUninitialize(inst)
            AudioComponentInstanceDispose(inst)
        }
        ablInStorage.deallocate()
        ablOutStorage.deallocate()
        planeIn.deallocate()
        planeOut.deallocate()
    }

    private static func configureABL(_ abl: UnsafeMutablePointer<AudioBufferList>, channels: Int, plane: UnsafeMutablePointer<Float32>) {
        let list = UnsafeMutableAudioBufferListPointer(abl)
        list.count = channels
        for c in 0..<channels {
            list[c].mNumberChannels = 1
            list[c].mDataByteSize = UInt32(kAuMaxFrames * MemoryLayout<Float32>.size)
            list[c].mData = UnsafeMutableRawPointer(plane + c * kAuMaxFrames)
        }
    }

    /// 输入回调（AU 拉取本块输入）：把 planeIn 的当前内容暴露给 AU。
    /// 经 refCon 取回实例（@convention(c) 闭包不能捕获上下文）。
    private static let inputCallback: @convention(c) (UnsafeMutableRawPointer, UnsafeMutablePointer<AudioUnitRenderActionFlags>, UnsafePointer<AudioTimeStamp>, UInt32, UInt32, UnsafeMutablePointer<AudioBufferList>? ) -> OSStatus = { refCon, _, _, _, frames, ioData in
        guard let ioData else { return noErr }
        let inst = Unmanaged<AuInstance>.fromOpaque(refCon).takeUnretainedValue()
        let list = UnsafeMutableAudioBufferListPointer(ioData)
        for c in 0..<list.count {
            let ch = min(c, inst.inChannels - 1)
            list[c].mNumberChannels = 1
            list[c].mDataByteSize = UInt32(frames * UInt32(MemoryLayout<Float32>.size))
            list[c].mData = UnsafeMutableRawPointer(inst.planeIn + ch * kAuMaxFrames)
        }
        return noErr
    }

    /// 控制线程：参数变更（AudioUnitSetParameter —— 全局参数线程安全）。
    func queueParams(_ values: [UInt32: Double]) {
        guard let inst = unit else { return }
        paramLock.lock()
        for (id, v) in values.sorted(by: { $0.key < $1.key }) {
            let clamped: Double
            if let m = paramMeta[id] { clamped = min(max(v, m.min), m.max) } else { clamped = v }
            if paramValues[id] == clamped { continue }
            paramValues[id] = clamped
            let st = AudioUnitSetParameter(inst, id, kAudioUnitScope_Global, 0, AudioUnitParameterValue(clamped), 0)
            if getenv("WW_PLUGIN_DEBUG") != nil {
                FileHandle.standardError.write("[au] setParam id=\(id) v=\(clamped) -> \(st)\n".data(using: .utf8)!)
            }
        }
        paramLock.unlock()
    }

    func paramValue(_ id: UInt32) -> Double? {
        paramLock.lock(); defer { paramLock.unlock() }
        return paramValues[id]
    }

    /// 音频线程：交错 → 平面 in（input callback 供给）→ AudioUnitRender → 平面 out → 交错（后增益）。
    func processBlock(inBuf: UnsafePointer<Float32>?, inCh: Int, outBuf: UnsafeMutablePointer<Float32>, outCh: Int, frames: Int, gain: Float32) {
        guard let inst = unit else {
            bypassCopy(inBuf, inCh, outBuf, outCh, frames, gain)
            return
        }
        // 音符递送（乐器/音乐效果）：swap 排空（弹奏热路径零稳态分配），offset 0 = 块首生效。
        // MusicDeviceMIDIEvent 在渲染线程调用是合法姿势（AU 内部按 offsetFrame 调度）。
        if acceptsNotesFlag {
            paramLock.lock()
            if !pendingNotes.isEmpty { swap(&pendingNotes, &noteScratch) }
            paramLock.unlock()
            if !noteScratch.isEmpty {
                for ev in noteScratch { MusicDeviceMIDIEvent(inst, UInt32(ev.status), UInt32(ev.data1), UInt32(ev.data2), 0) }
                noteScratch.removeAll(keepingCapacity: true)
            }
        }
        let outABL = ablOutStorage.assumingMemoryBound(to: AudioBufferList.self)
        let outList = UnsafeMutableAudioBufferListPointer(outABL)
        var offset = 0
        while offset < frames {
            let n = min(frames - offset, kAuMaxFrames)
            // 交错 → 平面（缺声道补静音）；回调在本块 AudioUnitRender 期间读取
            for c in 0..<inChannels {
                let dst = planeIn + c * kAuMaxFrames
                if let inBuf, c < inCh {
                    let src = inBuf + offset * inCh + c
                    for f in 0..<n { dst[f] = src[f * inCh] }
                } else {
                    for f in 0..<n { dst[f] = 0 }
                }
            }
            memset(planeOut, 0, MemoryLayout<Float32>.stride * kAuMaxChannels * kAuMaxFrames)
            let byteSz = UInt32(n * MemoryLayout<Float32>.size)
            for c in 0..<outChannels { outList[c].mDataByteSize = byteSz }

            var flags = AudioUnitRenderActionFlags()
            var ts = AudioTimeStamp()
            ts.mSampleTime = steadyTime
            ts.mFlags = .sampleTimeValid
            let status = AudioUnitRender(inst, &flags, &ts, 0, UInt32(n), outABL)
            if getenv("WW_PLUGIN_DEBUG") != nil {
                FileHandle.standardError.write("[au] render n=\(n) -> \(status)\n".data(using: .utf8)!)
            }
            if status != noErr {
                lastError = "AudioUnitRender 错误 \(status)"
                // 直通兜底（保音频不中断）
                let cp = min(inChannels, outCh)
                for c in 0..<cp {
                    for f in 0..<n { (outBuf + (offset + f) * outCh + c).pointee = (planeIn + c * kAuMaxFrames)[f] * gain }
                }
                steadyTime += Double(n)
                offset += n
                continue
            }
            // 平面 out → 交错（后增益）
            for c in 0..<outChannels where c < outCh {
                let src = planeOut + c * kAuMaxFrames
                let dst = outBuf + offset * outCh + c
                for f in 0..<n { dst[f * outCh] = src[f] * gain }
            }
            if outChannels < outCh {
                for f in 0..<n { for c in outChannels..<outCh { (outBuf + (offset + f) * outCh + c).pointee = 0 } }
            }
            steadyTime += Double(n)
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

/// AUCocoaUIBase 的选择器声明（AudioUnit SDK 的 ObjC 协议未导入 Swift）：只为让
/// AnyObject 动态派发认识 `uiViewForAudioUnit:withSize:` —— 不要求工厂类形式遵从本协议。
@objc private protocol WWAUCocoaUIBase {
    @objc(uiViewForAudioUnit:withSize:)
    func uiView(forAudioUnit au: AudioUnit, withSize size: NSSize) -> NSView?
}

extension AuInstance: GraphPluginInstance {
    var acceptsNotes: Bool { acceptsNotesFlag }

    /// MIDI/键盘/控制线程：音符事件入队（音频线程 processBlock 首部递送）。
    func queueNotes(_ events: [(status: UInt8, data1: UInt8, data2: UInt8)]) {
        guard acceptsNotesFlag, unit != nil else { return }
        paramLock.lock()
        pendingNotes.append(contentsOf: events)
        if pendingNotes.count > 512 { pendingNotes.removeFirst(pendingNotes.count - 512) } // 失控保护
        paramLock.unlock()
    }

    /// 主线程：自定义 Cocoa 视图（kAudioUnitProperty_CocoaUI：bundle + 工厂类）优先，
    /// 没有则回退 CoreAudioKit 通用参数面板（AUGenericView —— 所有 AU 都有原生界面）。
    /// AU 参数线程安全（GUI 直接 AudioUnitSetParameter），无需宿主转发即可听。
    func createEditorView() -> NSView? {
        guard let unit else { return nil }
        if let custom = Self.customCocoaView(unit: unit) { return custom }
        let generic = AUGenericView(audioUnit: unit)
        generic.showsExpertParameters = true
        if generic.frame.width < 360 || generic.frame.height < 160 {
            generic.setFrameSize(NSSize(width: max(420, generic.frame.width), height: max(240, generic.frame.height)))
        }
        return generic
    }

    private static func customCocoaView(unit: AudioUnit) -> NSView? {
        var size: UInt32 = 0
        var writable: DarwinBoolean = false
        guard AudioUnitGetPropertyInfo(unit, kAudioUnitProperty_CocoaUI, kAudioUnitScope_Global, 0, &size, &writable) == noErr,
              size >= UInt32(MemoryLayout<AudioUnitCocoaViewInfo>.size) else { return nil }
        let raw = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: MemoryLayout<AudioUnitCocoaViewInfo>.alignment)
        defer { raw.deallocate() }
        var sz = size
        guard AudioUnitGetProperty(unit, kAudioUnitProperty_CocoaUI, kAudioUnitScope_Global, 0, raw, &sz) == noErr else { return nil }
        // AudioUnitCocoaViewInfo{ CFURLRef bundle; CFStringRef classes[1] }（Copy 语义：取回即持有）
        let bundleURL = raw.load(as: Unmanaged<CFURL>.self).takeRetainedValue() as URL
        let className = raw.load(fromByteOffset: MemoryLayout<UnsafeRawPointer>.stride, as: Unmanaged<CFString>.self).takeRetainedValue() as String
        guard let bundle = Bundle(url: bundleURL), bundle.load(),
              let factoryClass = bundle.classNamed(className) as? NSObject.Type else { return nil }
        let factory = factoryClass.init()
        let sel = #selector(WWAUCocoaUIBase.uiView(forAudioUnit:withSize:))
        guard factory.responds(to: sel) else { return nil }
        return (factory as AnyObject).uiView?(forAudioUnit: unit, withSize: NSSize(width: 640, height: 400))
    }
}


// MARK: - 探测（plugin-probe 子进程内执行）

enum AuProbe {
    struct ParamMeta {
        var name: String
        var meta: (min: Double, max: Double)
        var current: Double
        var stepped: Bool
        var unit: UInt32 = 0
        var unitName: String = ""
    }

    /// 单组件探测：描述/通道/参数/延迟（JSON 形状与 CLAP 探测输出对齐 + format:"au"）。
    static func probeComponent(type: String, subType: String, manufacturer: String, withParams: Bool) -> [[String: Any]] {
        let auID = "\(type):\(subType):\(manufacturer)"
        guard let inst = try? AuInstance(auID: auID) else {
            return [["format": "au", "id": auID, "error": "实例化失败"]]
        }
        var entry: [String: Any] = [
            "format": "au",
            "id": auID,
            "path": "",
            "name": inst.pluginName,
            "vendor": manufacturer == "appl" ? "Apple" : manufacturer,
            "version": "",
            "description": "\(type) \(subType) \(manufacturer)",
            "inChannels": inst.inChannels,
            "outChannels": inst.outChannels,
            "latency": inst.latency,
            "notes": inst.acceptsNotesFlag, // 乐器/音乐效果：可接 MIDI 连线
        ]
        if withParams, let unit = inst.unit {
            let params = readParams(unit: unit)
            entry["params"] = params.sorted(by: { $0.key < $1.key }).map { (id, m) -> [String: Any] in
                var p: [String: Any] = [
                    "id": UInt64(id),
                    "name": m.name,
                    "module": "",
                    "min": m.meta.min,
                    "max": m.meta.max,
                    "default": m.current,
                    "flags": m.stepped ? 1 : 0, // 对齐 CLAP IS_STEPPED 位（GUI 步进滑杆）
                ]
                if m.unit != 0 { p["unit"] = Int(m.unit) } // AudioUnitParameterUnit（GUI 值格式化；0=generic 省略）
                if !m.unitName.isEmpty { p["unitName"] = m.unitName }
                return p
            }
        }
        return [entry]
    }

    /// 参数表读取（kAudioUnitProperty_ParameterList + ParameterInfo + 当前值）。
    static func readParams(unit: AudioUnit) -> [UInt32: ParamMeta] {
        var size = UInt32(0)
        guard AudioUnitGetPropertyInfo(unit, kAudioUnitProperty_ParameterList, kAudioUnitScope_Global, 0, &size, nil) == noErr,
              size > 0 else { return [:] }
        let n = min(Int(size) / MemoryLayout<AudioUnitParameterID>.size, 1024)
        guard n > 0 else { return [:] }
        var ids = [AudioUnitParameterID](repeating: 0, count: n)
        var sz = UInt32(n * MemoryLayout<AudioUnitParameterID>.size)
        guard AudioUnitGetProperty(unit, kAudioUnitProperty_ParameterList, kAudioUnitScope_Global, 0, &ids, &sz) == noErr else { return [:] }

        var out: [UInt32: ParamMeta] = [:]
        for id in ids.prefix(n) {
            var info = AudioUnitParameterInfo()
            var infoSz = UInt32(MemoryLayout<AudioUnitParameterInfo>.size)
            guard AudioUnitGetProperty(unit, kAudioUnitProperty_ParameterInfo, kAudioUnitScope_Global, id, &info, &infoSz) == noErr else { continue }
            var name = "Param \(id)"
            if info.flags.rawValue & kAuParamFlagHasCFName != 0, let cf = info.cfNameString?.takeUnretainedValue() as String? {
                name = cf // CFNameRelease（+1 引用）的动态名场景罕见且扫描进程短命 —— 不做释放
            }
            var value: AudioUnitParameterValue = 0
            _ = AudioUnitGetParameter(unit, id, kAudioUnitScope_Global, 0, &value)
            // 自定义单位名（kAudioUnitParameterUnit_Custom 时多数插件给 unitName CFString）
            var unitName = ""
            if info.unit.rawValue == kAuParamUnitCustom,
               info.flags.rawValue & kAuParamFlagHasCFName != 0,
               let cf = info.unitName?.takeUnretainedValue() as String? {
                unitName = cf
            }
            out[id] = ParamMeta(
                name: name,
                meta: (Double(info.minValue), Double(info.maxValue)),
                current: Double(value),
                stepped: info.unit.rawValue == kAuParamUnitIndexed || info.unit.rawValue == kAuParamUnitBoolean,
                unit: info.unit.rawValue,
                unitName: unitName)
        }
        return out
    }
}
