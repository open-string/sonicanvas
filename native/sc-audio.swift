// sc-audio — CoreAudio helper for sonicanvas.
// Modes:
//   sc-audio list
//   sc-audio capture <deviceId> <channels> <rate>     (writes f32le interleaved PCM to stdout)
//   sc-audio play <deviceId> <channels> <rate>        (reads f32le interleaved PCM from stdin)
import Foundation
import CoreAudio
import AudioUnit
import Darwin
import AVFoundation
import AppKit // NSRunningApplication（进程是否为 .app —— collectAudioProcesses 的 isApp 标注）
import os // os_unfair_lock（优先级捐赠 —— 电平累计锁在渲染线程上使用）

/// 进程归责（TCC 同源语义）：helper 音频进程归属其宿主应用（Chrome/Electron 的音频
/// 出在「XX Helper」工具进程，用户认知与图标都应是宿主应用）。libsystem 私有符号
///（AudioCap 同款用法，macOS 10.14+ 恒在）；返回 <=0 或等于自身时不归责。
@_silgen_name("responsibility_get_pid_responsible_for_pid")
func responsibility_get_pid_responsible_for_pid(_ pid: pid_t) -> pid_t

/// os_unfair_lock 的堆封装（结构体直接存属性会被 Swift 拷贝，必须固定地址）。
/// 与 NSLock 的区别在于优先级捐赠：渲染线程等锁时持锁的普通线程会被临时提升，
/// 不会出现「快照线程持锁被抢占、实时线程干等」的优先级反转（audit C4）。
final class UnfairLock: @unchecked Sendable {
    private let p: UnsafeMutablePointer<os_unfair_lock>
    init() { p = .allocate(capacity: 1); p.initialize(to: os_unfair_lock()) }
    deinit { p.deinitialize(count: 1); p.deallocate() }
    func lock() { os_unfair_lock_lock(p) }
    func unlock() { os_unfair_lock_unlock(p) }
}

func die(_ msg: String) -> Never {
    let data = (msg + "\n").data(using: .utf8)!
    FileHandle.standardError.write(data)
    exit(1)
}

func check(_ err: OSStatus, _ what: String) {
    if err != noErr { die("sc-audio: \(what) failed (OSStatus \(err))") }
}


func makeFormat(channels: UInt32, rate: Float64) -> AudioStreamBasicDescription {
    return AudioStreamBasicDescription(
        mSampleRate: rate,
        mFormatID: kAudioFormatLinearPCM,
        mFormatFlags: kLinearPCMFormatFlagIsFloat | kLinearPCMFormatFlagIsPacked,
        mBytesPerPacket: 4 * channels,
        mFramesPerPacket: 1,
        mBytesPerFrame: 4 * channels,
        mChannelsPerFrame: channels,
        mBitsPerChannel: 32,
        mReserved: 0
    )
}

/* ------------------------------- list ------------------------------- */

func enumerateDeviceIds() -> [(id: AudioDeviceID, name: String, inputs: Int, outputs: Int)] {
    var out: [(id: AudioDeviceID, name: String, inputs: Int, outputs: Int)] = []
    var addr = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDevices,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain)
    var size: UInt32 = 0
    check(AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size), "device list size")
    let count = Int(size) / MemoryLayout<AudioDeviceID>.size
    guard count > 0 else { return out }
    var ids = [AudioDeviceID](repeating: 0, count: count)
    check(AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &ids), "device list")

    func deviceString(_ id: AudioDeviceID, _ selector: AudioObjectPropertySelector) -> String {
        var a = AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        var cf: CFString = "" as CFString
        var sz = UInt32(MemoryLayout<CFString>.size)
        guard AudioObjectGetPropertyData(id, &a, 0, nil, &sz, &cf) == noErr else { return "" }
        return cf as String
    }
    func channelCount(_ id: AudioDeviceID, _ scope: AudioObjectPropertyScope) -> Int {
        var a = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyStreams, mScope: scope, mElement: kAudioObjectPropertyElementMain)
        var sz: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(id, &a, 0, nil, &sz) == noErr, sz > 0 else { return 0 }
        let n = Int(sz) / MemoryLayout<AudioStreamID>.size
        var streams = [AudioStreamID](repeating: 0, count: n)
        guard AudioObjectGetPropertyData(id, &a, 0, nil, &sz, &streams) == noErr else { return 0 }
        var total = 0
        for s in streams {
            var pa = AudioObjectPropertyAddress(mSelector: kAudioStreamPropertyVirtualFormat, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
            var fmt = AudioStreamBasicDescription()
            var fsz = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
            if AudioObjectGetPropertyData(s, &pa, 0, nil, &fsz, &fmt) == noErr { total += Int(fmt.mChannelsPerFrame) }
        }
        return total
    }

    for id in ids {
        out.append((id, deviceString(id, kAudioDevicePropertyDeviceNameCFString), channelCount(id, kAudioObjectPropertyScopeInput), channelCount(id, kAudioObjectPropertyScopeOutput)))
    }
    return out
}

func deviceRunningSomewhere(_ id: AudioDeviceID, _ scope: AudioObjectPropertyScope) -> Bool {
    var addr = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyDeviceIsRunningSomewhere,
        mScope: scope, mElement: kAudioObjectPropertyElementMain)
    var v: UInt32 = 0
    var sz = UInt32(MemoryLayout<UInt32>.size)
    return AudioObjectGetPropertyData(id, &addr, 0, nil, &sz, &v) == noErr && v != 0
}

func defaultDevice(_ input: Bool) -> AudioDeviceID {
    var addr = AudioObjectPropertyAddress(
        mSelector: input ? kAudioHardwarePropertyDefaultInputDevice : kAudioHardwarePropertyDefaultOutputDevice,
        mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var dev = AudioDeviceID(0)
    var sz = UInt32(MemoryLayout<AudioDeviceID>.size)
    _ = AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &sz, &dev)
    return dev
}

func listDevices() {
    if let data = try? JSONSerialization.data(withJSONObject: deviceListFull()) {
        FileHandle.standardOutput.write(data)
    }
}

/// 设备全量信息（CLI list / core.hello / core.devices / devices.changed 共用）。
/// 音量/静音为系统设备真实状态（null = 该 scope 不支持，GUI 据此隐藏控件）。
func deviceListFull() -> [[String: Any]] {
    let ids = enumerateDeviceIds()
    var out: [[String: Any]] = []
    let defIn = defaultDevice(true), defOut = defaultDevice(false)
    for d in ids {
        let inVol = d.inputs > 0 ? deviceVolume(d.id, kAudioObjectPropertyScopeInput) : nil
        let outVol = d.outputs > 0 ? deviceVolume(d.id, kAudioObjectPropertyScopeOutput) : nil
        let inMute = d.inputs > 0 ? deviceMuted(d.id, kAudioObjectPropertyScopeInput) : nil
        let outMute = d.outputs > 0 ? deviceMuted(d.id, kAudioObjectPropertyScopeOutput) : nil
        var entry: [String: Any] = [:]
        entry["id"] = Int(d.id)
        entry["name"] = d.name
        entry["uid"] = deviceUIDString(d.id)
        entry["manufacturer"] = deviceStringProp(d.id, kAudioObjectPropertyManufacturer)
        entry["model"] = deviceStringProp(d.id, kAudioDevicePropertyModelUID)
        entry["inputs"] = d.inputs
        entry["outputs"] = d.outputs
        entry["defaultInput"] = (d.id == defIn) as NSNumber
        entry["defaultOutput"] = (d.id == defOut) as NSNumber
        entry["runningInput"] = (d.inputs > 0 && deviceRunningSomewhere(d.id, kAudioObjectPropertyScopeInput)) as NSNumber
        entry["runningOutput"] = (d.outputs > 0 && deviceRunningSomewhere(d.id, kAudioObjectPropertyScopeOutput)) as NSNumber
        entry["inputMuted"] = inMute ?? false
        entry["outMuted"] = outMute ?? false
        entry["inVolume"] = inVol.map { Double($0) } ?? NSNull()
        entry["outVolume"] = outVol.map { Double($0) } ?? NSNull()
        entry["hasInVolume"] = (inVol != nil) as NSNumber
        entry["hasOutVolume"] = (outVol != nil) as NSNumber
        var tAddr = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyTransportType, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        var tv: UInt32 = 0
        var tsz = UInt32(MemoryLayout<UInt32>.size)
        if AudioObjectGetPropertyData(d.id, &tAddr, 0, nil, &tsz, &tv) == noErr {
            entry["virtual"] = (tv == kAudioDeviceTransportTypeVirtual) as NSNumber
        }
        out.append(entry)
    }
    return out
}


// ===================== Sonicanvas 虚拟声卡驱动控制（HAL 插件自定义属性 'wvcg'） =====================

let kVAPluginBundleID = "audio.sonicanvas.virtualaudio"
let kVAConfigSelector: AudioObjectPropertySelector = 0x77766367 // 'wvcg'
let kVAUIDPrefix = "SonicanvasVA_"

func deviceStringProp(_ id: AudioDeviceID, _ selector: AudioObjectPropertySelector) -> String {
    var a = AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var cf: CFString = "" as CFString
    var sz = UInt32(MemoryLayout<CFString>.size)
    guard AudioObjectGetPropertyData(id, &a, 0, nil, &sz, &cf) == noErr else { return "" }
    return cf as String
}

func deviceUIDString(_ id: AudioDeviceID) -> String {
    var a = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyDeviceUID, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var cf: CFString = "" as CFString
    var sz = UInt32(MemoryLayout<CFString>.size)
    guard AudioObjectGetPropertyData(id, &a, 0, nil, &sz, &cf) == noErr else { return "" }
    return cf as String
}

/// 找到 SonicanvasVirtualAudio 插件对象（按 bundle id 匹配）。找不到 = 驱动未安装。
func findVAPluginObjectID() -> AudioObjectID? {
    var addr = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyPlugInList, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size) == noErr, size > 0 else { return nil }
    let count = Int(size) / MemoryLayout<AudioObjectID>.size
    var plugins = [AudioObjectID](repeating: 0, count: count)
    guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &plugins) == noErr else { return nil }
    for pid in plugins {
        var a = AudioObjectPropertyAddress(mSelector: kAudioPlugInPropertyBundleID, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        var cf: CFString = "" as CFString
        var sz = UInt32(MemoryLayout<CFString>.size)
        if AudioObjectGetPropertyData(pid, &a, 0, nil, &sz, &cf) == noErr, (cf as String) == kVAPluginBundleID {
            return pid
        }
    }
    return nil
}

/// 读取驱动设备表：[{uid, name, channels}]；驱动不在 → nil。
func vaDriverDevices() -> [[String: Any]]? {
    guard let plugin = findVAPluginObjectID() else { return nil }
    var addr = AudioObjectPropertyAddress(mSelector: kVAConfigSelector, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var cf: CFTypeRef?
    var sz = UInt32(MemoryLayout<CFTypeRef>.size)
    guard AudioObjectGetPropertyData(plugin, &addr, 0, nil, &sz, &cf) == noErr else { return nil }
    guard let arr = cf as? [Any] else { return nil }
    var out: [[String: Any]] = []
    for item in arr {
        guard let d = item as? [String: Any] else { continue }
        out.append([
            "uid": d["uid"] as? String ?? "",
            "name": d["name"] as? String ?? "",
            "channels": d["channels"] as? Int ?? 0,
        ])
    }
    return out
}

/// 向驱动下发一条配置命令（add/remove/update）。返回 false = 驱动不在或被拒。
@discardableResult
func vaDriverApply(_ cmd: [String: Any]) -> Bool {
    guard let plugin = findVAPluginObjectID() else { return false }
    let dict = cmd as CFDictionary
    var addr = AudioObjectPropertyAddress(mSelector: kVAConfigSelector, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var d = dict
    let ok = withUnsafePointer(to: &d) { ptr in
        AudioObjectSetPropertyData(plugin, &addr, 0, nil, UInt32(MemoryLayout<CFDictionary>.size), UnsafeRawPointer(ptr))
    }
    return ok == noErr
}

/// 等待 HAL 反映驱动配置（按 uid 找设备；channels 非 nil 时还需通道数一致）。
func waitForVADevice(uid: String, channels: Int? = nil, gone: Bool = false, timeout: TimeInterval = 3.0) -> (id: AudioDeviceID, inputs: Int, outputs: Int)? {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
        let hit = enumerateDeviceIds().first { deviceUIDString($0.id) == uid }
        if gone {
            if hit == nil { return (0, 0, 0) }
        } else if let h = hit {
            if let want = channels {
                if h.inputs == want && h.outputs == want { return (h.id, h.inputs, h.outputs) }
            } else {
                return (h.id, h.inputs, h.outputs)
            }
        }
        usleep(60_000)
    }
    return nil
}

/// 虚拟设备表（驱动配置 × HAL 实际设备合并，含 HAL id）。
func vaDeviceListFull() -> [[String: Any]] {
    guard let table = vaDriverDevices() else { return [] }
    let ids = enumerateDeviceIds()
    var out: [[String: Any]] = []
    for d in table {
        let uid = d["uid"] as? String ?? ""
        var entry: [String: Any] = [
            "uid": uid,
            "name": d["name"] ?? "",
            "channels": d["channels"] ?? 0,
            "id": NSNull(),
        ]
        if let hit = ids.first(where: { deviceUIDString($0.id) == uid }) {
            entry["id"] = Int(hit.id)
            entry["inputs"] = hit.inputs
            entry["outputs"] = hit.outputs
        }
        out.append(entry)
    }
    return out
}

/// 设备输入静音（kAudioDevicePropertyMute 按查询的 scope）—— nil = 不支持。
func deviceMuted(_ id: AudioDeviceID, _ scope: AudioObjectPropertyScope) -> Bool? {
    var addr = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyMute, mScope: scope, mElement: kAudioObjectPropertyElementMain)
    var v: UInt32 = 0
    var sz = UInt32(MemoryLayout<UInt32>.size)
    guard AudioObjectGetPropertyData(id, &addr, 0, nil, &sz, &v) == noErr else { return nil }
    return v != 0
}

func deviceInputMuted(_ id: AudioDeviceID) -> Bool {
    deviceMuted(id, kAudioObjectPropertyScopeInput) ?? false
}

/// 主元素不支持时退到声道 1/2（部分设备只支持逐声道音量）。
func deviceVolume(_ id: AudioDeviceID, _ scope: AudioObjectPropertyScope) -> Float32? {
    var addr = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyVolumeScalar, mScope: scope, mElement: kAudioObjectPropertyElementMain)
    var v: Float32 = -1
    var sz = UInt32(MemoryLayout<Float32>.size)
    if AudioObjectGetPropertyData(id, &addr, 0, nil, &sz, &v) == noErr { return v }
    addr.mElement = 1
    if AudioObjectGetPropertyData(id, &addr, 0, nil, &sz, &v) == noErr { return v }
    addr.mElement = 2
    if AudioObjectGetPropertyData(id, &addr, 0, nil, &sz, &v) == noErr { return v }
    return nil
}

@discardableResult
func setDeviceVolume(_ id: AudioDeviceID, _ scope: AudioObjectPropertyScope, _ value: Float32) -> Bool {
    var v = max(0, min(1, value))
    var addr = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyVolumeScalar, mScope: scope, mElement: kAudioObjectPropertyElementMain)
    if withUnsafeMutableBytes(of: &v, { AudioObjectSetPropertyData(id, &addr, 0, nil, UInt32(MemoryLayout<Float32>.size), UnsafeRawPointer($0.baseAddress!)) }) == noErr { return true }
    for el: AudioObjectPropertyElement in [1, 2] {
        v = max(0, min(1, value))
        addr.mElement = el
        if withUnsafeMutableBytes(of: &v, { AudioObjectSetPropertyData(id, &addr, 0, nil, UInt32(MemoryLayout<Float32>.size), UnsafeRawPointer($0.baseAddress!)) }) == noErr { return true }
    }
    return false
}

func setDeviceMute(_ id: AudioDeviceID, _ scope: AudioObjectPropertyScope, _ mute: Bool) -> Bool {
    var addr = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyMute, mScope: scope, mElement: kAudioObjectPropertyElementMain)
    var v: UInt32 = mute ? 1 : 0
    guard withUnsafeMutableBytes(of: &v, { AudioObjectSetPropertyData(id, &addr, 0, nil, UInt32(MemoryLayout<UInt32>.size), UnsafeRawPointer($0.baseAddress!)) }) == noErr else { return false }
    return deviceMuted(id, scope) == mute
}

func setDeviceInputMute(_ id: AudioDeviceID, _ mute: Bool) -> Bool {
    setDeviceMute(id, kAudioObjectPropertyScopeInput, mute)
}

/* ------------------------------ capture ------------------------------ */

var captureUnit: AudioUnit?
var captureABL: UnsafeMutablePointer<AudioBufferList>?
var captureCapacity = 0

func allocateCaptureBuffers(channels: UInt32) {
    // 8192 frames of interleaved f32 is far above any device IO block size
    captureCapacity = Int(8192 * channels * 4)
    let ptr = UnsafeMutablePointer<AudioBufferList>.allocate(capacity: 1)
    ptr.pointee.mNumberBuffers = 1
    ptr[0].mBuffers.mData = UnsafeMutableRawPointer.allocate(byteCount: captureCapacity, alignment: 16)
    ptr[0].mBuffers.mDataByteSize = UInt32(captureCapacity)
    ptr[0].mBuffers.mNumberChannels = channels
    captureABL = ptr
}

let captureCallback: @convention(c) (
    UnsafeMutableRawPointer, UnsafeMutablePointer<AudioUnitRenderActionFlags>, UnsafePointer<AudioTimeStamp>, UInt32, UInt32, UnsafeMutablePointer<AudioBufferList>?
) -> OSStatus = { _, ioActionFlags, inTimeStamp, inBusNumber, inNumberFrames, _ in
    guard let abl = captureABL, let unit = captureUnit else { return noErr }
    abl[0].mBuffers.mDataByteSize = UInt32(captureCapacity)
    let err = AudioUnitRender(unit, ioActionFlags, inTimeStamp, inBusNumber, inNumberFrames, abl)
    if err != noErr { return err }
    let byteSize = Int(abl[0].mBuffers.mDataByteSize)
    if byteSize > 0, let data = abl[0].mBuffers.mData {
        var written = 0
        let src = data.assumingMemoryBound(to: UInt8.self)
        while written < byteSize {
            let n = write(1, src + written, byteSize - written)
            if n <= 0 { exit(3) }
            written += n
        }
    }
    return noErr
}

func runCapture(deviceID: AudioDeviceID, channels: UInt32, rate: Float64) {
    var desc = AudioComponentDescription(
        componentType: kAudioUnitType_Output,
        componentSubType: kAudioUnitSubType_HALOutput,
        componentManufacturer: kAudioUnitManufacturer_Apple,
        componentFlags: 0,
        componentFlagsMask: 0)
    guard let comp = AudioComponentFindNext(nil, &desc) else { die("sc-audio: HALOutput component not found") }
    var unit: AudioUnit?
    check(AudioComponentInstanceNew(comp, &unit), "AudioComponentInstanceNew")
    captureUnit = unit

    var enable: UInt32 = 1
    check(AudioUnitSetProperty(unit!, kAudioOutputUnitProperty_EnableIO, kAudioUnitScope_Input, 1, &enable, UInt32(MemoryLayout.size(ofValue: enable))), "EnableIO input")
    // input-only devices reject CurrentDevice while the output element is still enabled
    var disable: UInt32 = 0
    check(AudioUnitSetProperty(unit!, kAudioOutputUnitProperty_EnableIO, kAudioUnitScope_Output, 0, &disable, UInt32(MemoryLayout.size(ofValue: disable))), "disable output IO")
    var dev = deviceID
    check(AudioUnitSetProperty(unit!, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0, &dev, UInt32(MemoryLayout.size(ofValue: dev))), "set capture device")

    var fmt = makeFormat(channels: channels, rate: rate)
    check(AudioUnitSetProperty(unit!, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Output, 1, &fmt, UInt32(MemoryLayout.size(ofValue: fmt))), "capture stream format")
    allocateCaptureBuffers(channels: channels)

    var cb = AURenderCallbackStruct(inputProc: captureCallback, inputProcRefCon: nil)
    check(AudioUnitSetProperty(unit!, kAudioOutputUnitProperty_SetInputCallback, kAudioUnitScope_Global, 1, &cb, UInt32(MemoryLayout.size(ofValue: cb))), "set input callback")

    check(AudioUnitInitialize(unit!), "AudioUnitInitialize capture")
    check(AudioOutputUnitStart(unit!), "AudioOutputUnitStart capture")

    FileHandle.standardError.write("sc-audio: capturing device \(deviceID) \(channels)ch @ \(Int(rate))Hz\n".data(using: .utf8)!)
    signal(SIGINT, SIG_IGN)
    while true { pause() }
}

/* -------------------------------- play -------------------------------- */

final class Ring: @unchecked Sendable {
    private var buf: [UInt8]
    private var head = 0
    private var tail = 0
    private var count = 0
    private let lock = NSLock()

    init(capacityBytes: Int) {
        buf = [UInt8](repeating: 0, count: capacityBytes)
    }

    func push(_ src: UnsafePointer<UInt8>, _ n: Int) {
        guard n <= buf.count else { return }
        lock.lock()
        if count + n > buf.count { // drop oldest to make room
            let need = count + n - buf.count
            head = (head + need) % buf.count
            count -= need
        }
        var off = 0
        while off < n {
            let contiguous = min(n - off, buf.count - tail)
            buf.withUnsafeMutableBufferPointer { bp in
                for i in 0..<contiguous { bp[tail + i] = src[off + i] }
            }
            tail = (tail + contiguous) % buf.count
            off += contiguous
        }
        count += n
        lock.unlock()
    }

    func byteCount() -> Int {
        lock.lock()
        let c = count
        lock.unlock()
        return c
    }

    func pop(_ dst: UnsafeMutablePointer<UInt8>, _ n: Int) {
        lock.lock()
        var filled = 0
        while filled < n {
            if count == 0 {
                // underrun -> silence
                while filled < n { dst[filled] = 0; filled += 1 }
                break
            }
            let contiguous = min(n - filled, count, buf.count - head)
            buf.withUnsafeMutableBufferPointer { bp in
                for i in 0..<contiguous { dst[filled + i] = bp[head + i] }
            }
            head = (head + contiguous) % buf.count
            count -= contiguous
            filled += contiguous
        }
        lock.unlock()
    }
}

let sharedRing = Ring(capacityBytes: 4 * 48000 * 2 * 4) // ~4s of stereo f32 @48k
let sharedRingCapacity = 4 * 48000 * 2 * 4
var renderedFrames: Int64 = 0
var nonZeroSamples: Int64 = 0
var lastReport = Date()
var playStructureLogged = false

let renderCallback: @convention(c) (
    UnsafeMutableRawPointer, UnsafeMutablePointer<AudioUnitRenderActionFlags>, UnsafePointer<AudioTimeStamp>, UInt32, UInt32, UnsafeMutablePointer<AudioBufferList>?
) -> OSStatus = { _, _, _, _, inNumberFrames, ioData in
    guard let ioData else { return noErr }
    let buffers = UnsafeMutableAudioBufferListPointer(ioData)
    for b in buffers {
        if let data = b.mData, b.mDataByteSize > 0 {
            sharedRing.pop(data.assumingMemoryBound(to: UInt8.self), Int(b.mDataByteSize))
        }
    }
    renderedFrames += Int64(inNumberFrames)
    for b in buffers {
        if let data = b.mData, b.mDataByteSize > 0 {
            let floats = data.assumingMemoryBound(to: Float32.self)
            let n = Int(b.mDataByteSize) / 4
            for i in 0..<n { if floats[i] != 0 { nonZeroSamples += 1 } }
        }
    }
    if Date().timeIntervalSince(lastReport) > 2.0 {
        lastReport = Date()
        FileHandle.standardError.write("sc-audio: rendered \(renderedFrames) frames, nonZero=\(nonZeroSamples)\n".data(using: .utf8)!)
    }
    return noErr
}

func runPlay(deviceID: AudioDeviceID, channels: UInt32, rate: Float64) {
    var desc = AudioComponentDescription(
        componentType: kAudioUnitType_Output,
        componentSubType: kAudioUnitSubType_HALOutput,
        componentManufacturer: kAudioUnitManufacturer_Apple,
        componentFlags: 0,
        componentFlagsMask: 0)
    guard let comp = AudioComponentFindNext(nil, &desc) else { die("sc-audio: HALOutput component not found") }
    var unit: AudioUnit?
    check(AudioComponentInstanceNew(comp, &unit), "AudioComponentInstanceNew")
    var dev = deviceID
    check(AudioUnitSetProperty(unit!, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0, &dev, UInt32(MemoryLayout.size(ofValue: dev))), "set play device")

    var fmt = makeFormat(channels: channels, rate: rate)
    check(AudioUnitSetProperty(unit!, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Input, 0, &fmt, UInt32(MemoryLayout.size(ofValue: fmt))), "play stream format")

    var cb = AURenderCallbackStruct(inputProc: renderCallback, inputProcRefCon: nil)
    check(AudioUnitSetProperty(unit!, kAudioUnitProperty_SetRenderCallback, kAudioUnitScope_Input, 0, &cb, UInt32(MemoryLayout.size(ofValue: cb))), "set render callback")

    check(AudioUnitInitialize(unit!), "AudioUnitInitialize play")
    check(AudioOutputUnitStart(unit!), "AudioOutputUnitStart play")
    FileHandle.standardError.write("sc-audio: playing to device \(deviceID) \(channels)ch @ \(Int(rate))Hz\n".data(using: .utf8)!)

    // feed stdin into the ring, pacing reads by the ring water level so long
    // inputs stream in real time instead of truncating to the ring capacity
    let tmp = UnsafeMutablePointer<UInt8>.allocate(capacity: 65536)
    defer { tmp.deallocate() }
    while true {
        if sharedRing.byteCount() > sharedRingCapacity - 131072 {
            Thread.sleep(forTimeInterval: 0.002) // near full: let the renderer drain it
            continue
        }
        let n = read(0, tmp, 65536)
        if n < 0 {
            if errno == EINTR { continue }
            break
        }
        if n == 0 {
            // stdin closed: wait for the ring to drain before exiting
            let deadline = Date().addingTimeInterval(30)
            while sharedRing.byteCount() > 0 && Date() < deadline {
                Thread.sleep(forTimeInterval: 0.02)
            }
            Thread.sleep(forTimeInterval: 0.1)
            break
        }
        sharedRing.push(tmp, n)
    }
    exit(0)
}


/* ============================ persistent audio core ============================
 * `sc-audio core` — a single resident process owning every CoreAudio stream.
 * Protocol: JSON lines on stdin (requests), JSON lines on stdout (responses + events).
 * The real-time path (tap/capture IOProc -> ring -> 10ms mix thread -> play IOProc)
 * never leaves the process; Node only manages the routing graph.
 */

final class FrameRing: @unchecked Sendable {
    private var buf: [Float32]
    private var head = 0
    private var tail = 0
    private var count = 0 // frames
    let channels: Int
    // 渲染/采集实时线程两侧都抢这把锁：os_unfair 有优先级捐赠 —— NSLock 持锁方
    // 被低优先级任务抢占时，实时线程可能等满一个调度量子（偶发爆音源）
    private let lock = UnfairLock()
    var overruns = 0
    var underruns = 0

    init(channels: Int, capacityFrames: Int) {
        self.channels = channels
        self.buf = [Float32](repeating: 0, count: capacityFrames * channels)
    }

    /// Push frames*channels samples; drops oldest on overflow. Returns frames pushed.
    @discardableResult
    func push(_ data: [Float32], frames: Int) -> Int {
        guard frames > 0 else { return 0 }
        lock.lock()
        let cap = buf.count / channels
        if count + frames > cap {
            let need = count + frames - cap
            head = (head + need) % cap
            count -= need
            overruns += 1
        }
        // write frames sequentially
        var f = 0
        while f < frames {
            let contiguous = min(frames - f, cap - tail)
            let base = tail * channels
            for i in 0..<contiguous * channels { buf[base + i] = data[f * channels + i] }
            tail = (tail + contiguous) % cap
            f += contiguous
        }
        count += frames
        lock.unlock()
        return frames
    }

    /// Pop up to `frames` frames into out (interleaved). Short reads are zero-filled.
    func pop(into out: UnsafeMutablePointer<Float32>, frames: Int) {
        lock.lock()
        let cap = buf.count / channels
        var f = 0
        while f < frames {
            if count == 0 {
                underruns += 1
                for i in 0..<channels { out[f * channels + i] = 0 }
                f += 1
                continue
            }
            let contiguous = min(frames - f, count, cap - head)
            let base = head * channels
            for i in 0..<contiguous * channels { out[f * channels + i] = buf[base + i] }
            head = (head + contiguous) % cap
            count -= contiguous
            f += contiguous
        }
        lock.unlock()
    }

    var framesAvailable: Int {
        lock.lock(); let c = count; lock.unlock(); return c
    }

    /// 丢弃全部积压（非主输出被提升为主时清残余延迟）。
    func clear() {
        lock.lock(); head = 0; tail = 0; count = 0; lock.unlock()
    }

    /// 只保留最新 target 帧（低延迟模式切换：水位 100→50ms 的一次性排水，丢最旧）。
    func drainTo(_ target: Int) {
        guard target > 0 else { return }
        lock.lock()
        let cap = buf.count / channels
        let drop = count - min(target, count)
        if drop > 0 { head = (head + drop) % cap; count -= drop }
        lock.unlock()
    }

    /// 预填静音垫底：新源/非主输出的 ring 从目标水位起步，避免起播阶段在零水位
    /// 附近随机游走导致的频繁欠载补零（水位伺服只做 ±200ppm 的慢回中，救不了冷启动）。
    func prefillSilence(_ frames: Int) {
        guard frames > 0 else { return }
        lock.lock()
        let cap = buf.count / channels
        let n = min(frames, cap - count)
        if n > 0 {
            // 静音即零 —— buf 初始为零且 pop 只在 count>0 时消费，直接推进 tail/count
            var f = 0
            while f < n {
                let contiguous = min(n - f, cap - tail)
                let base = tail * channels
                for i in 0..<contiguous * channels { buf[base + i] = 0 }
                tail = (tail + contiguous) % cap
                f += contiguous
            }
            count += n
        }
        lock.unlock()
    }
}

final class CoreSource {
    let key: String
    let kind: String // "tap" | "capture"
    let channels: Int
    let ring: FrameRing
    let resampler: TapResampler
    var inRate: Float64 = 48000
    var unit: AudioUnit?
    var aggID: AudioObjectID = kAudioObjectUnknown
    var tapID: AudioObjectID = kAudioObjectUnknown
    var ioProc: AudioDeviceIOProcID?
    var pid: Int32 = 0
    var hwId: AudioDeviceID = 0 // capture：目标设备（被动电平据此跳过已采集设备）
    var ended = false
    var scratch = [Float32]()
    var captureABL: UnsafeMutablePointer<AudioBufferList>? = nil // 核内采集的专属缓冲（互不共享）
    var captureCapacity = 0
    var toneFreq: Double = 440
    var toneAmp: Float32 = 0.85
    var tonePhase: Double = 0
    // 文件播放源（kind == "player"）：喂饲线程标志（stopSource 置位 → 线程退出）
    var playerStop = false
    var playerLoop = false
    var pullScratch = [Float32]() // driveMix 拉流的复用缓冲（driveLock 串行化，无并发）
    // 采集回调（tap/capture IO 线程）复用缓冲：整流 / 声道适配 —— 旧实现每回调新建
    // 1–3 个数组（每源每秒近百次 malloc 在实时线程上），malloc 偶发慢即丢采集节拍
    var ingestScratch = [Float32]()
    var adaptScratch = [Float32]()
    // 电平累计槽（meterLock 保护；取值即清零）——替代按 String 键的字典累计
    var meterSums: [Double] = []
    var meterN: Double = 0
    // 健康监测：最后一次收到数据的 host time（IOProc 写、watchLoop 读；单调递增的
    // 对齐 64 位写，撕裂风险可忽略）。聚合设备 master 失效后 IOProc 停摆，应用继续
    // 出声但这一路永久无声 —— watchLoop 据此上报 source.stalled 让控制面重建。
    var lastDataHostTime: UInt64 = 0
    var stallReported = false

    init(key: String, kind: String, channels: Int, prefillTarget: Int = kRingTargetFrames) {
        self.key = key
        self.kind = kind
        self.channels = channels
        // 250ms 环 + 100ms 目标水位（watchLoop 伺服回中）。旧的 2s 容量只统计漂移
        // 不纠正：快端延迟在长会话里单调涨到 2s，慢端每秒欠载补零。
        self.ring = FrameRing(channels: channels, capacityFrames: kRingCapacityFrames)
        self.resampler = TapResampler()
        if kind == "tap" || kind == "capture" {
            ring.prefillSilence(prefillTarget)
        }
    }
}

/// ring 几何：容量 250ms / 伺服目标水位 100ms（@48k）。
let kRingCapacityFrames = 12000
let kRingTargetFrames = 4800
let kRingLowLatencyTargetFrames = 2400   // 低延迟模式水位 50ms（分离器 lowlat 档触发）

final class CoreOutput {
    let key: String
    let hwId: AudioDeviceID
    let channels: Int
    let ring: FrameRing
    var unit: AudioUnit?
    var ioProc: AudioDeviceIOProcID?
    var isDriver = false
    let popResampler = PopResampler() // 非主输出的取流端漂移补偿（主输出恒直通）

    init(key: String, hwId: AudioDeviceID, channels: Int) {
        self.key = key
        self.hwId = hwId
        self.channels = channels
        self.ring = FrameRing(channels: channels, capacityFrames: kRingCapacityFrames)
    }
}

final class BiquadState {
    var z1: Float32 = 0
    var z2: Float32 = 0
}

/// RBJ biquad 系数（Q = 0.707；gain 类型为直通）。parseGraph 与 freq 调制重算共用
/// —— 几次三角函数，渲染线程按块调用零分配。
func rbjBiquad(type: String, freq: Double) -> (b0: Float32, b1: Float32, b2: Float32, a1: Float32, a2: Float32) {
    let f0 = min(max(freq, 20), 24000)
    let w0 = 2 * Double.pi * f0 / 48000.0
    let cosw0 = cos(w0)
    let alpha = sin(w0) / 2
    if type == "lowpass" {
        let a0: Double = 1 + alpha
        let b0n: Double = (1 - cosw0) / 2
        let b1n: Double = 1 - cosw0
        return (Float32(b0n / a0), Float32(b1n / a0), Float32(b0n / a0), Float32(-2 * cosw0 / a0), Float32((1 - alpha) / a0))
    }
    if type == "highpass" {
        let a0: Double = 1 + alpha
        let b0n: Double = (1 + cosw0) / 2
        let b1n: Double = -(1 + cosw0)
        return (Float32(b0n / a0), Float32(b1n / a0), Float32(b0n / a0), Float32(-2 * cosw0 / a0), Float32((1 - alpha) / a0))
    }
    return (1, 0, 0, 0, 0)
}

/// mix.set v2 图节点：源（拉取流）/ 处理（mixer·filter·plugin）/ 终端（sink·recorder）。
/// PDC 边延迟环（parseGraph 分配；渲染线程独占读写；跨 mix.set 按边身份+延迟量采纳保状态）。
final class EdgeDelay {
    var buf: [Float32]
    var pos = 0
    init(frames: Int) { buf = [Float32](repeating: 0, count: max(1, frames)) }
}

final class MixNode {
    let key: String
    let kind: String // "source" | "mixer" | "filter" | "plugin" | "seq" | "virtual" | "sink" | "recorder"
    let channels: Int
    let inChannels: Int
    var gain: Float32
    var muted: Bool
    let mono: Bool
    var source: String? // core source key（source 节点）
    var target: String? // core output key（sink/virtual 节点）
    var filterType: String = "gain"
    var filterFreq: Double = 1000
    var inputGains: [Float32] = [] // mixer 每输入端口一条音量（缺省 1.0）
    var bq = (b0: Float32(1), b1: Float32(0), b2: Float32(0), a1: Float32(0), a2: Float32(0))
    var biquads: [BiquadState] = []
    // —— 步进音序器（v14）：音频时钟驱动（driveMix 采样计数，不飘）——
    // 配置随 mix.set 重建（不可变）；走带状态在 SeqState（类引用跨 mix.set 采纳 ——
    // 与 BiquadState 同款：音频线程独占写，控制线程只传引用，不拷贝可变数组）
    var seqPlaying = false
    var seqBpm: Double = 120
    var seqStepsPerBeat: Double = 4 // division：1=1/4、2=1/8、4=1/16
    var seqGate: Double = 0.6
    var seqSteps: [(on: Bool, note: UInt8)] = [] // 16 步
    var seqTargets: [GraphPluginInstance] = [] // 乐器实例（parseGraph 解析；驱动零查表）
    var seqOuts: [MidiOutTarget] = [] // MIDI 输出目的地（virtual / destination）
    var seqState: SeqState? // 仅 seq 节点持有
    var pluginInst: GraphPluginInstance? // plugin 节点：格式宿主实例（CLAP/AU/LV2；实例缓存所有权的强引用副本）
    var pluginError: String? // 加载失败原因（节点降级直通）
    var sepEngine: SprimeSeparator? // separator 节点：SubRoFormer S' 分离引擎（SprimeEngineCache 所有权的强引用副本）
    var edgesIn: [(from: MixNode, fromCh: Int, toCh: Int, delay: EdgeDelay?)] = [] // delay = PDC 对齐环
    // —— 延迟补偿（PDC）——
    var totalLatency = 0 // 本节点输出的累计延迟（parseGraph 拓扑序回填；汇合点据此给快边挂环）
    var extraLatency = 0 // 测试钩子 testLatency：节点对输出施加的真实延迟（生产图恒 0）
    var selfDelay: [EdgeDelay] = [] // extraLatency > 0 时每输出声道一条

    // —— 渲染期状态（driveLock 串行化）——
    // 预分配缓冲：渲染回调内零堆分配（parseGraph 按默认块长分配，超长块时按需增长一次）
    var inScratch: [Float32] = []
    var outScratch: [Float32] = []
    var outValid = false // 本周期是否已产出（拓扑序防御：环破坏时读到 false 而非旧数据）
    // 增益斜坡：目标值改变时在一个块内线性过渡（512 帧 ≈ 10.7ms），消除 fader 的
    // zipper noise 与静音/取消静音的硬切咔哒。图重建时按节点键采纳旧值。
    var gainSmoothed: Float32 = -1 // <0 = 未初始化（新节点直接落到目标值，不做起始斜坡）
    var inputGainsSmoothed: [Float32] = []
    // 电平累计槽（meterLock 保护；快照取值即清零）
    var meterDevSums: [Double] = []
    var meterOutSums: [Double] = []
    var meterN: Double = 0

    init(key: String, kind: String, channels: Int, inChannels: Int, gain: Float32, muted: Bool, mono: Bool) {
        self.key = key
        self.kind = kind
        self.channels = channels
        self.inChannels = inChannels
        self.gain = gain
        self.muted = muted
        self.mono = mono
    }

    /// 本周期的目标增益（muted 也走斜坡 —— declick）。
    var targetGain: Float32 { muted ? 0 : gain }
}

/// 音序器走带状态：音频线程独占读写；跨 mix.set 按节点键采纳引用（拖参数不重置播放）。
final class SeqState {
    var clock: Double = 0 // 已推进的采样数
    var nextStepAt: Double = 0 // 下一步边界（采样时刻）
    var step = 0 // 当前步（meters 上报 → GUI 高亮；撕裂读容忍）
    var wasPlaying = false // false→true 沿检测（从头起步）
    var offs: [(note: UInt8, at: Double)] = [] // 悬留 note-off（预留容量，稳态零分配）
    init() { offs.reserveCapacity(33) }
}

/// 节点图（已解析连线 + 拓扑序）。mix.set 原子替换。
final class MixGraph {
    let order: [MixNode]
    init(order: [MixNode]) { self.order = order }
}

/// 流式录音状态：音频线程只拷进小缓冲（ioLock），writer 串行队列异步转 Int16 落盘；
/// 停止时回填 RIFF 头长度。取代旧的「samples 全量驻内存 + 600s 截断」
/// （10 分钟立体声 ≈ 230MB、超时静默丢数据 —— feedback #5）。
final class RecordState {
    let key: String; let device: String; let bus: String; let file: String; let channels: Int
    let startedAt = Date()
    private(set) var framesWritten: Int = 0
    private var pending: [Float32] = []
    private var flushBuf: [Float32] = [] // writer 队列复用：flush 与 pending 整体 swap，容量跨轮保留
    private let ioLock = UnfairLock() // 音频线程 enqueue vs writer 队列 swap：短持 + 优先级捐赠
    private let handle: FileHandle
    private let writer = DispatchQueue(label: "sonicanvas.rec.write")
    private var writeError: String?

    init(key: String, device: String, bus: String, file: String, channels: Int) throws {
        self.key = key; self.device = device; self.bus = bus; self.file = file; self.channels = max(1, channels)
        // 双缓冲各按「落盘阈值 + 一块余量」预留：音频线程 append 稳态零增长（不触 malloc）
        pending.reserveCapacity(12288 * self.channels)
        flushBuf.reserveCapacity(12288 * self.channels)
        // 占位 WAV 头（44B），停止时回填长度；创建失败立即报错（旧实现停止时才写盘，失败全丢）
        guard FileManager.default.createFile(atPath: file, contents: nil) else {
            throw NSError(domain: "core", code: 30, userInfo: [NSLocalizedDescriptionKey: "cannot create \(file)"])
        }
        handle = try FileHandle(forWritingTo: URL(fileURLWithPath: file))
        var header = Data(capacity: 44)
        func le16(_ v: UInt16) {
            let x = v.littleEndian
            header.append(contentsOf: [UInt8(x & 0xff), UInt8((x >> 8) & 0xff)])
        }
        func le32(_ v: UInt32) {
            let x = v.littleEndian
            header.append(contentsOf: [UInt8(x & 0xff), UInt8((x >> 8) & 0xff), UInt8((x >> 16) & 0xff), UInt8((x >> 24) & 0xff)])
        }
        header.append(contentsOf: Array("RIFF".utf8)); le32(0)
        header.append(contentsOf: Array("WAVE".utf8))
        header.append(contentsOf: Array("fmt ".utf8)); le32(16); le16(1); le16(UInt16(self.channels))
        le32(48000); le32(48000 * UInt32(self.channels) * 2); le16(UInt16(self.channels * 2)); le16(16)
        header.append(contentsOf: Array("data".utf8)); le32(0)
        handle.write(header)
    }

    /// 音频线程调用：拷入待写缓冲；积累到阈值由 writer 队列落盘（磁盘 I/O 不上音频线程）。
    func enqueue(_ inBuf: [Float32], frames: Int, inCh: Int) {
        let ch = min(inCh, channels)
        ioLock.lock()
        for f in 0..<frames { for c in 0..<ch { pending.append(inBuf[f * max(inCh, 1) + c]) } }
        let shouldFlush = pending.count >= 8192 * channels
        ioLock.unlock()
        if shouldFlush { writer.async { self.flush() } }
    }

    /// writer 队列（或 finish/salvage 经 writer.sync）调用：swap 缓冲 → 转 Int16 LE → 追加写 → 回填头长度。
    /// 旧实现 `let buf = pending; pending = []` 丢掉容量 —— 音频线程下一块从零重新增长
    ///（RT 线程反复 malloc/memcpy）；改为与 flushBuf 整体 swap，两侧容量都跨轮保留。
    private func flush() {
        ioLock.lock()
        swap(&pending, &flushBuf)
        ioLock.unlock()
        guard !flushBuf.isEmpty else { return }
        var pcm = Data(capacity: flushBuf.count * 2)
        for v in flushBuf {
            let x = max(-1.0, min(1.0, v))
            var s = Int16(x >= 0 ? x * 32767 : x * 32768)
            withUnsafeBytes(of: &s) { pcm.append(contentsOf: $0) }
        }
        do {
            try handle.seekToEnd()
            try handle.write(contentsOf: pcm)
            framesWritten += flushBuf.count / channels
        } catch {
            if writeError == nil { writeError = "\(error)" }
        }
        flushBuf.removeAll(keepingCapacity: true)
        // 每块回填一次长度（两次 4 字节 seek+write，都落在已缓存的首个 4K 页上）：
        // 崩溃、断管 exit(3)、core.shutdown exit(0) 都不会走 finish，而长度为 0 的
        // RIFF/data 头会让多数播放器把几十分钟完好的 PCM 判成空文件。
        backfillHeader()
    }

    /// 把当前已写帧数写进 RIFF/data 长度字段。writer 队列或 finish 调用。
    private func backfillHeader() {
        let dataBytes = UInt32(framesWritten) * UInt32(channels) * 2
        var riff = UInt32(36 + dataBytes).littleEndian
        var data = dataBytes.littleEndian
        do {
            try handle.seek(toOffset: 4); try handle.write(contentsOf: withUnsafeBytes(of: &riff) { Data($0) })
            try handle.seek(toOffset: 40); try handle.write(contentsOf: withUnsafeBytes(of: &data) { Data($0) })
        } catch {
            if writeError == nil { writeError = "\(error)" }
        }
    }

    /// 停止：排空缓冲 → 回填 RIFF/data 长度 → 关闭。返回 (frames, ms, error)。
    func finish() -> (frames: Int, ms: Int, error: String?) {
        writer.sync {
            self.flush()
            self.backfillHeader() // pending 为空时 flush 早返回，这里补一次
            try? self.handle.close()
        }
        let ms = Int(Date().timeIntervalSince(startedAt) * 1000)
        return (framesWritten, ms, writeError)
    }

    /// 进程退出路径调用（断管 / core.shutdown / 信号）：只排空与回填，不返回统计。
    /// finish 是幂等的补集 —— 这里不关句柄，进程退出会关。
    func salvage() {
        writer.sync {
            self.flush()
            self.backfillHeader()
            try? self.handle.synchronize()
        }
    }
}

final class CoreSession: @unchecked Sendable {
    let rate: Float64 = 48000
    var sources: [String: CoreSource] = [:]
    var outputs: [String: CoreOutput] = [:]
    var graph = MixGraph(order: [])
    // 旧图退休表（仅控制线程触碰，stdin 命令循环单线程）：换图时旧图不能就地释放 ——
    // 最后一个引用可能在 lock 临界区内（控制线程持渲染锁做几十次 free），也可能落在
    // 渲染线程（driveMix 每周期取 graph 引用，mix.set 恰在周期中间时 driveMix 返回即
    // 整图析构：节点 + 每节点数十 KB scratch 全在音频线程上 free）。拖参数滑杆 =
    // 高频 mix.set，正是卡顿窗口。暂存两代，第三次换图时在控制线程锁外释放
    // （两个 mix.set 间隔 ≥ 命令往返 >> 一个渲染周期，在飞引用必已归还）。
    private var retiredGraphs: [MixGraph] = []
    var records: [String: RecordState] = [:]
    private var recordsByDevice: [String: [RecordState]] = [:] // 渲染路径按节点键取扇出（免每周期 filter/map 分配）
    // 图/源/输出表的锁：渲染回调每周期高频短持。NSLock 无优先级捐赠 —— 控制线程
    // 恰在临界区内被抢占时，渲染线程要等满一个调度量子（≈10ms > 一个音频缓冲），
    // 高负载下即偶发爆音；os_unfair_lock 会把渲染线程的优先级捐给持锁方。
    private let lock = UnfairLock()
    private let emitLock = NSLock() // 仅控制/巡检线程使用（stdout 写），不上渲染路径
    private let driveLock = UnfairLock() // serializes driveMix (primary IOProc + fallback)
    // 电平槽的锁：持有时间为微秒级（槽累加 / 快照偷换），os_unfair 有优先级捐赠。
    // meterSnapshot 不再持 driveLock —— 旧实现每 100ms 在快照里持渲染锁构建字典，
    // 是周期性的优先级反转窗口（audit C4）。
    let meterLock = UnfairLock()
    private var running = true
    var scratchMix = [Float32](repeating: 0, count: 4096 * 2)
    var primaryOutput: CoreOutput?

    /// 异常退出前抢救所有进行中的录音：排空待写缓冲并回填 WAV 头长度。
    /// finish 只在正常 record.stop 走 —— 断管 exit(3)、core.shutdown、SIGTERM 都
    /// 曾直接退出，几十分钟的 PCM 完整躺在盘上却因头长度为 0 被播放器拒读。
    func salvageAllRecordings() {
        lock.lock(); let active = Array(records.values); lock.unlock()
        for rec in active { rec.salvage() }
    }

    func emit(_ obj: [String: Any]) {
        emitLock.lock()
        // autoreleasepool：emit 会从音频 IOProc / mixLoop 等无 autorelease pool 的线程调用，
        // JSONSerialization 的 Foundation 临时对象（NSJSONWriter/NSConcreteData）否则永久滞留
        // （实测 ~4KB/事件线性累积：33 分钟 67MB）。
        autoreleasepool {
            if let data = try? JSONSerialization.data(withJSONObject: obj),
               var line = String(data: data, encoding: .utf8) {
                line += "\n"
                let ok = line.withCString { cstr -> Bool in
                    var written = 0
                    let len = strlen(cstr)
                    while written < len {
                        let n = write(1, cstr + written, len - written)
                        if n <= 0 { return false }
                        written += n
                    }
                    return true
                }
                if !ok { emitLock.unlock(); salvageAllRecordings(); exit(3) } // parent closed the pipe
            }
        }
        emitLock.unlock()
    }

    func respond(_ id: Any?, result: [String: Any], error: String? = nil) {
        var obj: [String: Any] = ["id": id ?? 0]
        if let error = error { obj["error"] = error; obj["ok"] = false } else { obj["ok"] = true; obj["result"] = result }
        emit(obj)
    }

    /* ---------------- command handling ---------------- */

    func handle(_ req: [String: Any]) {
        let id = req["id"]
        guard let method = req["method"] as? String else { respond(id, result: [:], error: "missing method"); return }
        let params = req["params"] as? [String: Any] ?? [:]
        switch method {
        case "core.hello":
            respond(id, result: [
                "pid": ProcessInfo.processInfo.processIdentifier,
                "version": 3,
                "rate": Int(rate),
                "devices": deviceListFull(),
                "defaults": ["input": Int(defaultDevice(true)), "output": Int(defaultDevice(false))],
                // 分离器档位能力：presets = 本机实时可用的档位（下拉只列这些），default = 默认档
                "separator": ["presets": SprimePreset.realtime.map { $0.rawValue },
                              "default": SprimePreset.defaultPreset.rawValue],
            ])
        case "core.processes":
            // 进程表在核内查询（供 Node 调和 / GUI 轮询 —— 不必另起 sc-audio processes 子进程）
            respond(id, result: ["processes": collectAudioProcesses()])
        case "core.devices":
            respond(id, result: ["devices": deviceListFull()])
        case "device.inputMute":
            // 声卡输入静音（对该设备全部录音进程生效 —— 等效控制中心的麦克风静音）
            guard let hwId = (params["hwId"] as? NSNumber)?.uint32Value else { respond(id, result: [:], error: "hwId required"); return }
            let mute = params["mute"] as? Bool ?? true
            let okSet = setDeviceInputMute(AudioDeviceID(hwId), mute)
            if !okSet { respond(id, result: [:], error: "device input mute not supported"); return }
            respond(id, result: ["hwId": Int(hwId), "inputMuted": deviceInputMuted(AudioDeviceID(hwId))])
        case "device.control":
            // 系统设备音量/静音（node 控件 ↔ 系统设置 双向同步的写入侧）
            guard let hwId = (params["hwId"] as? NSNumber)?.uint32Value else { respond(id, result: [:], error: "hwId required"); return }
            let scope = (params["scope"] as? String) == "input" ? kAudioObjectPropertyScopeInput : kAudioObjectPropertyScopeOutput
            let devID = AudioDeviceID(hwId)
            if let v = (params["volume"] as? NSNumber)?.floatValue {
                guard setDeviceVolume(devID, scope, v) else { respond(id, result: [:], error: "device volume not supported"); return }
            }
            if let m = params["mute"] as? Bool {
                guard setDeviceMute(devID, scope, m) else { respond(id, result: [:], error: "device mute not supported"); return }
            }
            respond(id, result: [
                "hwId": Int(hwId),
                "volume": deviceVolume(devID, scope).map { Double($0) } ?? NSNull(),
                "mute": deviceMuted(devID, scope) ?? NSNull(),
            ])
        case "system.setDefault":
            // 系统默认输入/输出设备切换（GUI 设备行「设为默认」；等效 控制中心/系统设置 的切换）
            guard let hwId = (params["hwId"] as? NSNumber)?.uint32Value else { respond(id, result: [:], error: "hwId required"); return }
            let scopeStr = params["scope"] as? String ?? "output"
            guard scopeStr == "input" || scopeStr == "output" else { respond(id, result: [:], error: "scope must be input|output"); return }
            var dAddr = AudioObjectPropertyAddress(
                mSelector: scopeStr == "input" ? kAudioHardwarePropertyDefaultInputDevice : kAudioHardwarePropertyDefaultOutputDevice,
                mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
            var dVal = AudioDeviceID(hwId)
            let dErr = AudioObjectSetPropertyData(AudioObjectID(kAudioObjectSystemObject), &dAddr, 0, nil, UInt32(MemoryLayout<AudioDeviceID>.size), &dVal)
            if dErr != noErr { respond(id, result: [:], error: "set default failed (OSStatus \(dErr))"); return }
            respond(id, result: ["hwId": Int(hwId), "scope": scopeStr])
        case "tap.start":
            let key = params["key"] as? String ?? "?"
            guard let pid = (params["pid"] as? NSNumber)?.int32Value else { respond(id, result: [:], error: "pid required"); return }
            let mute = params["mute"] as? Bool ?? true
            do { try startTap(key: key, pid: pid, mute: mute); respond(id, result: ["key": key]) }
            catch { respond(id, result: [:], error: "\(error)") }
        case "capture.start":
            let key = params["key"] as? String ?? "?"
            guard let hwId = (params["hwId"] as? NSNumber)?.uint32Value else { respond(id, result: [:], error: "hwId required"); return }
            let ch = (params["channels"] as? NSNumber)?.intValue ?? 2
            do { try startCapture(key: key, hwId: hwId, channels: ch); respond(id, result: ["key": key]) }
            catch { respond(id, result: [:], error: "\(error)") }
        case "tone.start":
            let key = params["key"] as? String ?? "tone"
            let freq = (params["freq"] as? NSNumber)?.doubleValue ?? 440
            let amp = (params["amp"] as? NSNumber)?.floatValue ?? 0.85
            stopSource(key: key)
            let src = CoreSource(key: key, kind: "tone", channels: 2)
            src.toneFreq = freq
            src.toneAmp = amp
            src.ended = false
            lock.lock(); sources[key] = src; lock.unlock()
            respond(id, result: ["key": key])
        case "player.start":
            // 文件播放源：AVAudioFile 解码（wav/aiff/mp3/m4a/flac… CoreAudio 全家）
            let key = params["key"] as? String ?? "player"
            guard let file = params["file"] as? String else { respond(id, result: [:], error: "file required"); return }
            let loop = params["loop"] as? Bool ?? false
            stopSource(key: key)
            do {
                try startPlayer(key: key, file: file, loop: loop)
                respond(id, result: ["key": key])
            } catch {
                respond(id, result: [:], error: "无法打开音频文件: \(error.localizedDescription)")
            }
        case "source.stop":
            guard let key = params["key"] as? String else { respond(id, result: [:], error: "key required"); return }
            stopSource(key: key)
            respond(id, result: ["key": key])
        case "output.start":
            let key = params["key"] as? String ?? "?"
            guard let hwId = (params["hwId"] as? NSNumber)?.uint32Value else { respond(id, result: [:], error: "hwId required"); return }
            let ch = (params["channels"] as? NSNumber)?.intValue ?? 2
            do { try startOutput(key: key, hwId: hwId, channels: ch); respond(id, result: ["key": key]) }
            catch { respond(id, result: [:], error: "\(error)") }
        case "output.stop":
            guard let key = params["key"] as? String else { respond(id, result: [:], error: "key required"); return }
            stopOutput(key: key)
            respond(id, result: ["key": key])
        case "mix.set":
            let g = parseGraph(params)
            lock.lock(); let old = graph; graph = g; lock.unlock()
            // driveLock 屏障：在飞的 driveMix（还拿着旧图引用）跑完，旧图才真正离开音频线程 ——
            // 此后控制线程触碰旧图的 seq 状态（悬留音符扫尾）无竞态
            driveLock.lock(); driveLock.unlock()
            flushOrphanSeqs(old: old, new: g)
            retiredGraphs.append(old) // 释放时序见 retiredGraphs 声明注释
            if retiredGraphs.count > 2 { retiredGraphs.removeFirst(retiredGraphs.count - 2) }
            // MIDI 路由（图外带内容）：midi 节点（硬件源 uniqueID / 键盘）→ 乐器插件实例
            // + MIDI 输出（"virtual" = sonicanvas 虚拟源 / destination uniqueID）
            var midiEntries: [(nodeKey: String, midiId: String, targets: [GraphPluginInstance], outs: [String])] = []
            if let midiRaw = params["midi"] as? [[String: Any]], !midiRaw.isEmpty {
                var instByKey: [String: GraphPluginInstance] = [:]
                for n in g.order { if let inst = n.pluginInst { instByKey[n.key] = inst } }
                for m in midiRaw {
                    guard let key = m["key"] as? String else { continue }
                    let mid = (m["id"] as? String) ?? String((m["id"] as? NSNumber)?.intValue ?? 0)
                    let targets = (m["targets"] as? [String] ?? []).compactMap { instByKey[$0] }.filter { $0.acceptsNotes }
                    let outs = (m["outs"] as? [String]) ?? []
                    midiEntries.append((key, mid, targets, outs))
                }
            }
            MidiManager.shared.sync(entries: midiEntries)
            let warnings = g.order.compactMap { node -> String? in
                node.pluginError.map { "\(node.key): \($0)" }
            }
            respond(id, result: warnings.isEmpty ? ["nodes": g.order.count] : ["nodes": g.order.count, "warnings": warnings])
            if !warnings.isEmpty {
                emit(["event": "log", "data": ["msg": "plugin 降级直通: " + warnings.joined(separator: "; ")]])
            }
        case "record.start":
            let key = params["key"] as? String ?? "rec"
            let device = params["device"] as? String ?? ""
            let bus = params["bus"] as? String ?? "device"
            let file = params["file"] as? String ?? "/tmp/sonicanvas-rec.wav"
            let ch = (params["channels"] as? NSNumber)?.intValue ?? 2
            // RecordState.init 做三次文件系统调用（create + open + 写 44B 头）。driveMix 进
            // 渲染回调第一件事就是取这把 lock —— 在锁内建构造会让「点下录音」这一刻的
            // 渲染回调等在一次磁盘写上（外置盘/APFS 快照/高负载下几毫秒到几十毫秒），
            // 直接丢帧爆音。所以：锁外构造，构造完再短锁插表。
            lock.lock()
            let existing = records[key] != nil
            lock.unlock()
            if existing { respond(id, result: [:], error: "recording already active"); return }
            let rec: RecordState
            do { rec = try RecordState(key: key, device: device, bus: bus, file: file, channels: ch) }
            catch {
                respond(id, result: [:], error: "\(error.localizedDescription)")
                return
            }
            lock.lock()
            // 构造期间可能有并发 record.start 抢先插入了同一个 key
            let raced = records[key] != nil
            if !raced {
                records[key] = rec
                recordsByDevice[rec.device, default: []].append(rec)
            }
            lock.unlock()
            if raced {
                _ = rec.finish() // 丢弃这一份：关句柄并回填长度，不留半截文件
                respond(id, result: [:], error: "recording already active"); return
            }
            respond(id, result: ["key": key])
        case "record.stop":
            lock.lock()
            guard let key = params["key"] as? String, let rec = records.removeValue(forKey: key) else {
                lock.unlock()
                respond(id, result: [:], error: "no such recording"); return
            }
            if var list = recordsByDevice[rec.device] {
                list.removeAll { $0 === rec }
                if list.isEmpty { recordsByDevice.removeValue(forKey: rec.device) } else { recordsByDevice[rec.device] = list }
            }
            lock.unlock()
            let done = rec.finish() // 流式落盘收尾：排空 + 回填头长度
            respond(id, result: ["file": rec.file, "frames": done.frames, "ms": done.ms, "error": done.error ?? ""])
        case "va.list":
            guard vaDriverDevices() != nil else { respond(id, result: [:], error: "driver not installed"); return }
            respond(id, result: ["devices": vaDeviceListFull()])
        case "va.create":
            guard vaDriverDevices() != nil else { respond(id, result: [:], error: "driver not installed"); return }
            let name = (params["name"] as? String)?.trimmingCharacters(in: .whitespaces) ?? ""
            guard !name.isEmpty, name.count <= 96 else { respond(id, result: [:], error: "invalid name"); return }
            let ch = (params["channels"] as? NSNumber)?.intValue ?? 2
            guard ch >= 1, ch <= 64 else { respond(id, result: [:], error: "channels must be 1..64"); return }
            let uid = kVAUIDPrefix + UUID().uuidString + "_UID"
            guard vaDriverApply(["action": "add", "uid": uid, "name": name, "channels": ch]) else {
                respond(id, result: [:], error: "driver rejected create (limit reached?)"); return
            }
            guard let found = waitForVADevice(uid: uid, channels: ch) else {
                _ = vaDriverApply(["action": "remove", "uid": uid])
                respond(id, result: [:], error: "device did not appear in HAL"); return
            }
            respond(id, result: ["uid": uid, "name": name, "channels": ch, "id": Int(found.id)])
        case "va.update":
            guard vaDriverDevices() != nil else { respond(id, result: [:], error: "driver not installed"); return }
            guard let uid = params["uid"] as? String else { respond(id, result: [:], error: "uid required"); return }
            var cmd: [String: Any] = ["action": "update", "uid": uid]
            if let ch = (params["channels"] as? NSNumber)?.intValue { cmd["channels"] = ch }
            if let nm = (params["name"] as? String)?.trimmingCharacters(in: .whitespaces), !nm.isEmpty { cmd["name"] = nm }
            guard vaDriverApply(cmd) else { respond(id, result: [:], error: "driver rejected update"); return }
            let wantCh = (params["channels"] as? NSNumber)?.intValue
            if wantCh != nil {
                guard waitForVADevice(uid: uid, channels: wantCh) != nil else {
                    respond(id, result: [:], error: "device did not reconfigure in time"); return
                }
            }
            let entry = vaDeviceListFull().first { $0["uid"] as? String == uid } ?? [:]
            respond(id, result: entry)
        case "va.remove":
            guard vaDriverDevices() != nil else { respond(id, result: [:], error: "driver not installed"); return }
            guard let uid = params["uid"] as? String else { respond(id, result: [:], error: "uid required"); return }
            guard vaDriverApply(["action": "remove", "uid": uid]) else { respond(id, result: [:], error: "driver rejected remove"); return }
            guard waitForVADevice(uid: uid, gone: true) != nil else { respond(id, result: [:], error: "device did not disappear"); return }
            respond(id, result: ["uid": uid])
        case "plugin.gui.open":
            // 打开插件原生编辑器（独立 NSWindow，窗口操作全在主线程；本命令线程 sync 等结果）。
            // 简易卡片不受影响 —— 两种界面并存，卡片滑杆照常可用。
            guard let key = params["key"] as? String else { respond(id, result: [:], error: "key required"); return }
            guard pluginGuiAvailable else { respond(id, result: [:], error: "no gui session"); return }
            guard let inst = PluginInstanceCache.shared.instanceFor(nodeKey: key) else {
                respond(id, result: [:], error: "plugin instance not loaded")
                return
            }
            var opened = false
            DispatchQueue.main.sync {
                opened = PluginGuiManager.shared.open(nodeKey: key, instance: inst, paramSink: { [weak self] pid, value in
                    // 原生界面参数编辑回流（VST3 performEdit）：daemon 持久化到 pluginParams
                    self?.emit(["event": "plugin.param", "data": ["key": key, "id": Int(pid), "value": value]])
                })
            }
            if opened {
                respond(id, result: ["key": key, "open": true])
            } else {
                respond(id, result: [:], error: "no native ui")
            }
        case "plugin.gui.close":
            guard let key = params["key"] as? String else { respond(id, result: [:], error: "key required"); return }
            if pluginGuiAvailable {
                DispatchQueue.main.sync { PluginGuiManager.shared.close(nodeKey: key) }
            }
            respond(id, result: ["key": key, "open": false])
        case "midi.list":
            MidiManager.shared.startIfNeeded() // 建 client 才有热插拔通知
            respond(id, result: [
                "devices": MidiManager.shared.devices(),
                "destinations": MidiManager.shared.destinations(),
            ])
        case "midi.note":
            // 键盘虚拟 MIDI 注入：按 midi 节点键走 mix.set 建立的路由表
            guard let key = params["key"] as? String else { respond(id, result: [:], error: "key required"); return }
            let status = UInt8(min(255, max(0, (params["status"] as? NSNumber)?.intValue ?? 0x90)))
            let d1 = UInt8(min(127, max(0, (params["data1"] as? NSNumber)?.intValue ?? 60)))
            let d2 = UInt8(min(127, max(0, (params["data2"] as? NSNumber)?.intValue ?? 100)))
            let delivered = MidiManager.shared.note(nodeKey: key, status: status, data1: d1, data2: d2)
            respond(id, result: ["delivered": delivered])
        case "core.perms":
            // TCC 权限状态进程内查询（daemon 经由常驻核零子进程获取；CLI perm-status 同源）
            respond(id, result: permStatusDict())
        case "meters.rate":
            respond(id, result: ["ms": 100])
        case "core.shutdown":
            stopPassiveMeters()
            running = false
            salvageAllRecordings()
            respond(id, result: [:])
            exit(0)
        default:
            respond(id, result: [:], error: "unknown method \(method)")
        }
    }

    /* ---------------- graph parsing (mix.set v2: nodes + edges) ---------------- */

    private func parseGraph(_ params: [String: Any]) -> MixGraph {
        let nodesRaw = params["nodes"] as? [[String: Any]] ?? []
        let edgesRaw = params["edges"] as? [[String: Any]] ?? []
        setLowLatency(params["lowLatency"] as? Bool == true)   // 分离器 lowlat 档：全局源缓冲 100→50ms
        // 旧图节点表：滤波器状态与平滑增益按节点键采纳 —— 每次 mix.set 都新建
        // BiquadState 意味着拖一下别处的音量就清零全部滤波器状态（可听瞬态咔哒）。
        // 插件实例早就按节点键采纳复用（PluginInstanceCache），内置 DSP 同理。
        lock.lock(); let oldGraph = graph; lock.unlock()
        var oldByKey: [String: MixNode] = [:]
        for n in oldGraph.order { oldByKey[n.key] = n }
        var byKey: [String: MixNode] = [:]
        var nodes: [MixNode] = []
        for n in nodesRaw {
            let key: String = n["key"] as? String ?? "?"
            let kind: String = n["kind"] as? String ?? "sink"
            // 分离器几何固定：4 单声道 stem 出 / 立体声进（旧控制面发 8 也钳到 4）
            let chNum = kind == "separator" ? 4 : (n["channels"] as? NSNumber)?.intValue ?? 2
            let inNum = kind == "separator" ? 2 : (n["inChannels"] as? NSNumber)?.intValue ?? 0
            let gainNum = (n["gain"] as? NSNumber)?.floatValue ?? 1.0
            let mutedFlag: Bool = n["muted"] as? Bool ?? false
            let monoFlag: Bool = n["mono"] as? Bool ?? false
            let node = MixNode(
                key: key,
                kind: kind,
                channels: max(1, min(chNum, 64)),
                inChannels: max(0, min(inNum, 64)),
                gain: gainNum,
                muted: mutedFlag,
                mono: monoFlag)
            node.source = n["source"] as? String
            node.target = n["target"] as? String
            if let gainsRaw = n["inputGains"] as? [Any] {
                node.inputGains = gainsRaw.compactMap { ($0 as? NSNumber)?.floatValue }
            }
            if let f = n["filter"] as? [String: Any] {
                node.filterType = f["type"] as? String ?? "gain"
                node.filterFreq = (f["freq"] as? NSNumber)?.doubleValue ?? 1000
            }
            // plugin 节点：实例缓存按节点键采纳/新建（失败降级直通 + 记错，不阻塞整图）
            if let pl = n["plugin"] as? [String: Any], let plid = pl["id"] as? String {
                var params: [UInt32: Double] = [:]
                if let pp = n["pluginParams"] as? [String: Any] {
                    for (k, v) in pp { if let idNum = UInt32(k), let num = v as? NSNumber { params[idNum] = num.doubleValue } }
                }
                let format = pl["format"] as? String ?? "clap" // 缺省 clap（v11 存量图兼容）
                let inst = PluginInstanceCache.shared.acquire(nodeKey: key, format: format, path: pl["path"] as? String ?? "", pluginID: plid, params: params)
                node.pluginInst = inst
                if inst == nil {
                    node.pluginError = "加载失败: \(plid)"
                }
            }
            // 步进音序器：16 步 + 走带参数 + 路由目标（乐器实例/MIDI 出口在此解析，驱动期零查表）
            if let sq = n["seq"] as? [String: Any] {
                node.seqBpm = min(300, max(30, (sq["bpm"] as? NSNumber)?.doubleValue ?? 120))
                node.seqStepsPerBeat = max(1, (sq["division"] as? NSNumber)?.doubleValue ?? 4)
                node.seqGate = min(1, max(0.05, (sq["gate"] as? NSNumber)?.doubleValue ?? 0.6))
                node.seqPlaying = (sq["playing"] as? Bool ?? false) && !node.muted
                var steps: [(on: Bool, note: UInt8)] = []
                steps.reserveCapacity(16)
                for s in (sq["steps"] as? [[Any]] ?? []) {
                    let on = ((s.first as? NSNumber)?.intValue ?? 0) != 0
                    let note = UInt8(min(127, max(0, (s.count > 1 ? (s[1] as? NSNumber)?.intValue : 60) ?? 60)))
                    steps.append((on, note))
                }
                while steps.count < 16 { steps.append((false, 60)) }
                node.seqSteps = steps
                node.seqState = SeqState() // 同键旧状态在下方采纳段按引用交接
                // seqTargets/seqOuts 在全部节点解析完后回填（乐器实例可能声明在后面的节点里）
            }
            // 分离器节点：按「节点键#档位」取/建引擎（C 侧自带 worker 线程与延迟线），
            // 固定延迟计入 PDC（extraLatency 不建 selfDelay 环 —— 引擎本身就是真延迟）。
            // 档位经 resolve 落到本机实时可用的档位（Intel Mac 只开放 eco；存量图里的 balanced 在那里是静音）
            if kind == "separator" {
                let preset = SprimePreset.resolve((n["sep"] as? [String: Any])?["preset"] as? String ?? "")
                let eng = SprimeEngineCache.shared.acquire(nodeKey: key, preset: preset)
                node.sepEngine = eng
            }
            // RBJ biquad 系数（Q = 0.707；gain 类型为直通）
            node.bq = rbjBiquad(type: node.filterType, freq: node.filterFreq)
            // 采纳旧节点的渲染态：滤波器 z1/z2（音频线程独占写，交接后继续连续）、
            // 平滑增益起点、音序器走带（SeqState 按引用交接 —— 数组不跨线程拷贝）。
            // 系数变了也保留状态 —— 瞬态远小于清零重启。
            if let old = oldByKey[node.key], old.kind == node.kind, old.channels == node.channels {
                node.biquads = old.biquads
                node.gainSmoothed = old.gainSmoothed
                node.inputGainsSmoothed = old.inputGainsSmoothed
                if node.kind == "seq", let st = old.seqState { node.seqState = st }
            } else {
                node.biquads = (0..<node.channels).map { _ in BiquadState() }
            }
            // 测试钩子：testLatency = 节点对输出施加的真实延迟 + 计入 PDC（密闭验证补偿正确性）
            node.extraLatency = max(0, min((n["testLatency"] as? NSNumber)?.intValue ?? 0, 48000))
            if node.extraLatency > 0 {
                node.selfDelay = (0..<node.channels).map { _ in EdgeDelay(frames: node.extraLatency) }
            }
            if let eng = node.sepEngine {
                // 分离引擎的延迟线是真实输出延迟：只报给 PDC，不再叠 selfDelay 环
                node.extraLatency += min(eng.delayFrames, 96000)
            }
            // 渲染缓冲预分配（默认块长；超长块在 driveMix 内一次性增长）
            let cap = 4096
            node.inScratch = [Float32](repeating: 0, count: cap * max(node.inChannels, 1))
            node.outScratch = [Float32](repeating: 0, count: cap * node.channels)
            // 槽形状与旧字典累计的最终形状一致（source 无输入侧、recorder 无输出侧）
            node.meterDevSums = [Double](repeating: 0, count: node.kind == "source" ? 0 : node.inChannels)
            node.meterOutSums = [Double](repeating: 0, count: node.kind == "recorder" ? 0 : node.channels)
            byKey[node.key] = node
            nodes.append(node)
        }
        for e in edgesRaw {
            guard let from = e["from"] as? [String: Any], let to = e["to"] as? [String: Any],
                  let fk = from["node"] as? String, let tk = to["node"] as? String,
                  let fch = (from["ch"] as? NSNumber)?.intValue,
                  let tch = (to["ch"] as? NSNumber)?.intValue,
                  let fn = byKey[fk], let tn = byKey[tk] else { continue }
            tn.edgesIn.append((from: fn, fromCh: fch, toCh: tch, delay: nil))
        }
        // 拓扑序（DFS；环在控制面加边时已拒绝，此处仅防御）
        var order: [MixNode] = []
        var state: [String: Int] = [:]
        func visit(_ n: MixNode) {
            if state[n.key] != nil { return }
            state[n.key] = 1
            for e in n.edgesIn where state[e.from.key] == nil { visit(e.from) }
            state[n.key] = 2
            order.append(n)
        }
        for n in nodes { visit(n) }
        // —— 插件延迟补偿（PDC）：拓扑序累计每节点输出延迟；汇合点（多入边）给
        // 「快」边挂延迟环，把并行路径对齐到最慢者 —— 同源信号过不同延迟的插件后
        // 在 mixer/sink 汇合不再梳状滤波。只做相对对齐（绝对延迟无法消除）。
        // 环状态跨 mix.set 按边身份+延迟量采纳（拖参数重编译不清零、无缝）。
        for node in order {
            var inLat = 0
            for e in node.edgesIn { inLat = max(inLat, e.from.totalLatency) }
            for i in node.edgesIn.indices {
                let need = min(inLat - node.edgesIn[i].from.totalLatency, 96000) // 2s 上限防插件乱报
                guard need > 0 else { continue }
                var adopted: EdgeDelay?
                if let old = oldByKey[node.key] {
                    for oe in old.edgesIn
                    where oe.from.key == node.edgesIn[i].from.key
                        && oe.fromCh == node.edgesIn[i].fromCh
                        && oe.toCh == node.edgesIn[i].toCh
                        && oe.delay?.buf.count == need {
                        adopted = oe.delay
                        break
                    }
                }
                node.edgesIn[i].delay = adopted ?? EdgeDelay(frames: need)
            }
            node.totalLatency = inLat + min((node.pluginInst?.latency ?? 0) + node.extraLatency, 96000)
        }
        // —— 音序器目标回填（乐器实例 + MIDI 出口）：控制线程解析，驱动期零查表 ——
        for n in nodesRaw {
            guard n["kind"] as? String == "seq", let key = n["key"] as? String, let node = byKey[key] else { continue }
            node.seqTargets = (n["seqTargets"] as? [String] ?? []).compactMap { byKey[$0]?.pluginInst }.filter { $0.acceptsNotes }
            node.seqOuts = MidiManager.shared.resolveOuts(n["seqOuts"] as? [String] ?? [])
        }
        PluginInstanceCache.shared.reconcile(activeKeys: Set(nodes.filter { $0.kind == "plugin" }.map { $0.key }))
        SprimeEngineCache.shared.reconcile(activeKeys: Set(nodes.filter { $0.kind == "separator" }
            .map { "\($0.key)#\($0.sepEngine?.preset.rawValue ?? "balanced")" }))
        return MixGraph(order: order)
    }

    /// 音序器退场扫尾（mix.set 换图后、driveLock 屏障后调用 —— 旧图已不在音频线程上）：
    /// 走带状态未被新图采纳的 seq（节点删除/换类型）把悬留音符全关，乐器不留长音。
    /// 停走（playing=false）与静音的扫尾在 driveMix 的 seq 分支内完成，这里只管消失的节点。
    func flushOrphanSeqs(old: MixGraph, new: MixGraph) {
        for node in old.order where node.kind == "seq" {
            guard let st = node.seqState, !st.offs.isEmpty else { continue }
            if new.order.contains(where: { $0.seqState === st }) { continue } // 状态被采纳：新图接着管
            for off in st.offs {
                for t in node.seqTargets { t.queueNotes([(0x80, off.note, 0)]) }
                MidiManager.shared.sendDirect(node.seqOuts, status: 0x80, data1: off.note, data2: 0)
            }
            st.offs.removeAll(keepingCapacity: true)
        }
    }

    /* ---------------- mix thread (10ms) ---------------- */

    // ---- event-driven mixing ----
    // driveMix runs inside the primary output's IOProc: the device clock pulls
    // exactly the frames it needs (no timer thread, no drift, no underrun).
    // A low-frequency fallback thread drives it only while no output exists
    // (record/meters still need progress).
    /// 原生编辑器窗口被用户关闭 → 事件通知控制面（GUI 卡片按钮状态复位）。主线程回调。
    func wirePluginGuiEvents() {
        PluginGuiManager.shared.onClosed = { [weak self] key in
            self?.emit(["event": "plugin.gui", "data": ["key": key, "open": false]])
        }
    }

    /// MIDI 设备热插拔 → 事件通知控制面（重同步接通新设备 + GUI 列表刷新）。
    func wireMidiEvents() {
        MidiManager.shared.onDevicesChanged = { [weak self] in
            self?.emit(["event": "midi.devices", "data": [:]])
        }
    }

    func mixLoop() {
        var t0 = Date()
        var produced = 0
        var tick = 0
        while running {
            lock.lock(); let hasOutput = !outputs.isEmpty; lock.unlock()
            if hasOutput {
                t0 = Date(); produced = 0 // outputs drive themselves
                Thread.sleep(forTimeInterval: 0.05)
                continue
            }
            let due = Int(Date().timeIntervalSince(t0) * rate)
            var frames = due - produced
            if frames <= 0 { Thread.sleep(forTimeInterval: 0.004); continue }
            if frames > 2048 { frames = 2048 }
            produced += frames
            driveMix(frames: frames)
            tick += 1
            if tick % 10 == 0 { reportMeters() }
            Thread.sleep(forTimeInterval: 0.008)
        }
    }

    /// 按拓扑序执行节点图：源拉流 → 连线求和（多线进同一输入端口即混音）
    /// → 节点处理（gain/biquad）→ 终端扇出（硬件输出/录音）。
    /// Called from the primary output IOProc (audio thread) or the fallback thread.
    /// 源拉流（source / soundcard 出侧共用）：ring/tone 取 frames 帧 → 写入 node.outScratch
    /// （D 声道交错）。计量点在 gain/mono 之前（pull 缓冲）：节点静音只哑化输出，电平条仍
    /// 反映源信号。渲染路径零堆分配：pull 缓冲挂在源上复用、无 CoW（旧实现
    /// `var pull = scratchPull` 在取指针时触发写时复制，预分配优化被整块击穿）。
    private func pullSourceBuffer(node: MixNode, src: CoreSource, frames: Int, D: Int, gStart: Float32, gEnd: Float32) {
        let inSC = src.channels
        if src.pullScratch.count < frames * inSC { src.pullScratch = [Float32](repeating: 0, count: frames * inSC) }
        src.pullScratch.withUnsafeMutableBufferPointer { bp in
            if src.kind == "tone" {
                for f in 0..<frames {
                    src.tonePhase += 2 * Double.pi * src.toneFreq / 48000.0
                    let v = Float32(sin(src.tonePhase)) * src.toneAmp
                    for c in 0..<inSC { bp[f * inSC + c] = v }
                }
            } else {
                src.ring.pop(into: bp.baseAddress!, frames: frames)
            }
        }
        let ramp = gStart != gEnd
        let dg = ramp ? (gEnd - gStart) / Float32(frames) : 0
        src.pullScratch.withUnsafeBufferPointer { pull in
            node.outScratch.withUnsafeMutableBufferPointer { ob in
                if node.mono {
                    for f in 0..<frames {
                        let g = ramp ? gStart + dg * Float32(f + 1) : gEnd
                        var s: Float32 = 0
                        for c in 0..<inSC { s += pull[f * inSC + c] }
                        s = s / Float32(inSC) * g
                        for c in 0..<D { ob[f * D + c] = s }
                    }
                } else {
                    let n = min(inSC, D)
                    for f in 0..<frames {
                        let g = ramp ? gStart + dg * Float32(f + 1) : gEnd
                        for c in 0..<n { ob[f * D + c] = pull[f * inSC + c] * g }
                        for c in n..<D { ob[f * D + c] = 0 }
                    }
                }
            }
            // 源电平：sums[D] 按通道累计平方和，n 按帧数计（与设备侧 accDeviceMeter 一致）。
            // 旧归一按「帧×有值通道」计 n，快照又拿它除每通道平方和 —— 立体声源的每通道
            // RMS 被低估 √2 倍（≈3dB），GUI 上源节点电平条比设备节点矮一截（audit C7）
            meterLock.lock()
            if src.meterSums.count < D { src.meterSums.append(contentsOf: [Double](repeating: 0, count: D - src.meterSums.count)) }
            let mch = min(inSC, D)
            for c in 0..<mch {
                var s = 0.0
                for f in 0..<frames { let v = Double(pull[f * inSC + c]); s += v * v }
                src.meterSums[c] += s
            }
            if mch > 0 { src.meterN += Double(frames) }
            meterLock.unlock()
        }
    }

    /// 音序器块驱动：步边界落在本块内 → note-on + 按门长排 note-off；到期的 off 递送。
    /// 事件递送经乐器实例队列（下一块生效）/ CoreMIDI 直发 —— 每步一次的小数组字面量
    /// 是本路径唯一的分配（音符级频率，非每回调；与录音落盘同级的摊销成本）。
    private func driveSeq(_ node: MixNode, frames: Int) {
        guard let st = node.seqState else { return }
        let sendOn = { (note: UInt8) in
            for t in node.seqTargets { t.queueNotes([(0x90, note, 100)]) }
            MidiManager.shared.sendDirect(node.seqOuts, status: 0x90, data1: note, data2: 100)
        }
        let sendOff = { (note: UInt8) in
            for t in node.seqTargets { t.queueNotes([(0x80, note, 0)]) }
            MidiManager.shared.sendDirect(node.seqOuts, status: 0x80, data1: note, data2: 0)
        }
        if !node.seqPlaying {
            // 停走/静音：悬留音符全关 + 走带复位（下次播放从第 1 步起，可预期）
            if !st.offs.isEmpty {
                for off in st.offs { sendOff(off.note) }
                st.offs.removeAll(keepingCapacity: true)
            }
            st.wasPlaying = false
            st.step = 0
            return
        }
        if !st.wasPlaying { // 起播沿：从头起步
            st.wasPlaying = true
            st.clock = 0
            st.nextStepAt = 0
            st.step = 0
        }
        let stepSamples = 48000.0 * 60.0 / node.seqBpm / node.seqStepsPerBeat
        let blockEnd = st.clock + Double(frames)
        while st.nextStepAt < blockEnd {
            let idx = st.step % 16
            if idx < node.seqSteps.count, node.seqSteps[idx].on {
                let note = node.seqSteps[idx].note
                sendOn(note)
                if st.offs.count < 32 { st.offs.append((note, st.nextStepAt + stepSamples * node.seqGate)) }
            }
            st.step = (st.step + 1) % 16
            st.nextStepAt += stepSamples
        }
        // 到期 note-off（v1 事件落块边界，≤ 一个块的抖动）
        if !st.offs.isEmpty {
            var w = 0
            for i in 0..<st.offs.count {
                if st.offs[i].at < blockEnd {
                    sendOff(st.offs[i].note)
                } else {
                    st.offs[w] = st.offs[i]
                    w += 1
                }
            }
            st.offs.removeLast(st.offs.count - w)
        }
        st.clock = blockEnd
    }

    func driveMix(frames: Int) {
        driveLock.lock()
        defer { driveLock.unlock() }
        lock.lock(); let g = graph; lock.unlock()
        // 渲染回调内零堆分配：所有节点缓冲在 parseGraph 预分配（超长块此处按需增长一次），
        // 上游输出经 edgesIn 里的节点引用直读（不再有按 String 键的 outs 字典）。
        for node in g.order {
            node.outValid = false
            if node.inScratch.count < frames * max(node.inChannels, 1) {
                node.inScratch = [Float32](repeating: 0, count: frames * max(node.inChannels, 1))
            }
            if node.outScratch.count < frames * node.channels {
                node.outScratch = [Float32](repeating: 0, count: frames * node.channels)
            }
        }
        for node in g.order {
            // 音序器：无音频端口 —— 按音频时钟驱动步进
            if node.kind == "seq" { driveSeq(node, frames: frames); continue }
            let D = node.channels
            let inCh = node.inChannels
            // 增益斜坡：目标变化在本块内线性过渡（消 zipper noise / 静音咔哒）
            let gEnd = node.targetGain
            let gStart = node.gainSmoothed >= 0 ? node.gainSmoothed : gEnd
            node.gainSmoothed = gEnd
            let gRamp = gStart != gEnd
            let gDelta = gRamp ? (gEnd - gStart) / Float32(frames) : 0

            // 1) 输入总线：按连线把上游输出声道累加到本节点输入声道
            //    （mixer 的每输入端口音量 inputGains 在求和时应用 —— 缺省 1.0，带斜坡）
            if inCh > 0 {
                if node.inputGainsSmoothed.count != inCh {
                    node.inputGainsSmoothed = (0..<inCh).map { $0 < node.inputGains.count ? node.inputGains[$0] : 1 }
                }
                node.inScratch.withUnsafeMutableBufferPointer { ib in
                    for i in 0..<frames * inCh { ib[i] = 0 }
                    for e in node.edgesIn {
                        guard e.from.outValid else { continue }
                        let uc = e.from.channels
                        guard e.fromCh < uc, e.toCh < inCh else { continue }
                        let pgEnd: Float32 = e.toCh < node.inputGains.count ? node.inputGains[e.toCh] : 1
                        let pgStart = node.inputGainsSmoothed[e.toCh]
                        e.from.outScratch.withUnsafeBufferPointer { up in
                            if let dl = e.delay {
                                // PDC 读穿延迟环：取出 pos 处旧样本入总线，写入当前样本（零分配）
                                let cap = dl.buf.count
                                dl.buf.withUnsafeMutableBufferPointer { db in
                                    var pos = dl.pos
                                    if pgStart == pgEnd {
                                        for f in 0..<frames {
                                            let y = db[pos]
                                            db[pos] = up[f * uc + e.fromCh]
                                            pos += 1; if pos == cap { pos = 0 }
                                            ib[f * inCh + e.toCh] += y * pgEnd
                                        }
                                    } else {
                                        let d = (pgEnd - pgStart) / Float32(frames)
                                        for f in 0..<frames {
                                            let y = db[pos]
                                            db[pos] = up[f * uc + e.fromCh]
                                            pos += 1; if pos == cap { pos = 0 }
                                            ib[f * inCh + e.toCh] += y * (pgStart + d * Float32(f + 1))
                                        }
                                    }
                                    dl.pos = pos
                                }
                            } else if pgStart == pgEnd {
                                if pgEnd == 1 {
                                    for f in 0..<frames { ib[f * inCh + e.toCh] += up[f * uc + e.fromCh] }
                                } else {
                                    for f in 0..<frames { ib[f * inCh + e.toCh] += up[f * uc + e.fromCh] * pgEnd }
                                }
                            } else {
                                let d = (pgEnd - pgStart) / Float32(frames)
                                for f in 0..<frames { ib[f * inCh + e.toCh] += up[f * uc + e.fromCh] * (pgStart + d * Float32(f + 1)) }
                            }
                        }
                    }
                }
                for c in 0..<inCh { node.inputGainsSmoothed[c] = c < node.inputGains.count ? node.inputGains[c] : 1 }
            }

            // 2) 源节点：从 ring/tone 拉取恰好 frames 帧（欠载补零，时钟前进）
            if node.kind == "source" {
                var pulled = false
                if let srcKey = node.source {
                    // sources 由控制线程增删（tap 重启/设备增减），音频线程读取必须持锁
                    lock.lock()
                    let src = sources[srcKey]
                    lock.unlock()
                    if let src = src, !src.ended {
                        pullSourceBuffer(node: node, src: src, frames: frames, D: D, gStart: gStart, gEnd: gEnd)
                        pulled = true
                    }
                }
                if !pulled {
                    node.outScratch.withUnsafeMutableBufferPointer { ob in for i in 0..<frames * D { ob[i] = 0 } }
                }
                node.outValid = true
                accDeviceMeter(node, inHasData: false, inCh: 0, outHasData: true, outCh: D, frames: frames)
                continue
            }

            // 2.5) 双向声卡节点：出侧 = 采集源拉流（与 source 同语义，供下游连线拉取）；
            //      入侧 = 输入总线对齐增益后扇出到播放端点（与 sink 同语义）
            if node.kind == "soundcard" {
                var pulled = false
                if let srcKey = node.source {
                    lock.lock()
                    let src = sources[srcKey]
                    lock.unlock()
                    if let src = src, !src.ended {
                        pullSourceBuffer(node: node, src: src, frames: frames, D: D, gStart: gStart, gEnd: gEnd)
                        pulled = true
                    }
                }
                if !pulled {
                    node.outScratch.withUnsafeMutableBufferPointer { ob in for i in 0..<frames * D { ob[i] = 0 } }
                }
                if !node.muted, inCh > 0, let tKey = node.target {
                    lock.lock()
                    let target = outputs[tKey]
                    lock.unlock()
                    if let target = target {
                        // 入侧增益（带斜坡）就地作用到 scratchMix 装载路径
                        pushToOutput(target, buf: node.inScratch, ch: inCh, frames: frames, gStart: gStart, gEnd: gEnd, outCh: D)
                    }
                }
                node.outValid = true
                accDeviceMeter(node, inHasData: inCh > 0, inCh: inCh, outHasData: true, outCh: D, frames: frames)
                continue
            }

            // 3) 处理 / 终端节点
            var hasOut = false
            if node.kind == "recorder" {
                // 录音机：输入总线直接落盘（recordsByDevice 由控制线程维护，读取持锁；
                // 免掉旧实现每周期的 values.filter{}.map{} 闭包分配）
                lock.lock()
                let active = recordsByDevice[node.key]
                lock.unlock()
                if let active = active {
                    for rec in active { rec.enqueue(node.inScratch, frames: frames, inCh: inCh) }
                }
            } else if node.kind == "filter" {
                let n = min(inCh, D)
                node.inScratch.withUnsafeBufferPointer { ib in
                    node.outScratch.withUnsafeMutableBufferPointer { ob in
                        for i in 0..<frames * D { ob[i] = 0 }
                        for c in 0..<n {
                            guard c < node.biquads.count else { continue }
                            let st = node.biquads[c]
                            for f in 0..<frames {
                                let gf = gRamp ? gStart + gDelta * Float32(f + 1) : gEnd
                                let x = ib[f * max(inCh, 1) + c] * gf
                                let y = node.bq.b0 * x + st.z1
                                st.z1 = node.bq.b1 * x - node.bq.a1 * y + st.z2
                                st.z2 = node.bq.b2 * x - node.bq.a2 * y
                                ob[f * D + c] = y
                            }
                        }
                    }
                }
                hasOut = true
            } else if node.kind == "plugin" {
                // 插件：交错 → 平面 → plugin.process → 交错。增益改为宿主侧后置斜坡
                // （processBlock 传 1.0）—— 数学等价于旧的插件内后增益，但可逐帧过渡。
                if let inst = node.pluginInst {
                    node.inScratch.withUnsafeBufferPointer { inPtr in
                        node.outScratch.withUnsafeMutableBufferPointer { outPtr in
                            inst.processBlock(inBuf: inCh > 0 ? inPtr.baseAddress : nil, inCh: inCh,
                                              outBuf: outPtr.baseAddress!, outCh: D, frames: frames, gain: 1.0)
                        }
                    }
                    if gRamp || gEnd != 1.0 {
                        node.outScratch.withUnsafeMutableBufferPointer { ob in
                            for f in 0..<frames {
                                let gf = gRamp ? gStart + gDelta * Float32(f + 1) : gEnd
                                for c in 0..<D { ob[f * D + c] *= gf }
                            }
                        }
                    }
                } else {
                    let n = min(inCh, D)
                    node.inScratch.withUnsafeBufferPointer { ib in
                        node.outScratch.withUnsafeMutableBufferPointer { ob in
                            for i in 0..<frames * D { ob[i] = 0 }
                            for f in 0..<frames {
                                let gf = gRamp ? gStart + gDelta * Float32(f + 1) : gEnd
                                for c in 0..<n { ob[f * D + c] = ib[f * max(inCh, 1) + c] * gf }
                            }
                        }
                    }
                }
                hasOut = true
            } else if node.kind == "mixer" {
                // mixer：全部输入声道求和 → 输出总线（配合 inputGains = N 路 fader 的混音台）
                let inC = max(inCh, 1)
                node.inScratch.withUnsafeBufferPointer { ib in
                    node.outScratch.withUnsafeMutableBufferPointer { ob in
                        for f in 0..<frames {
                            let gf = gRamp ? gStart + gDelta * Float32(f + 1) : gEnd
                            var s: Float32 = 0
                            for c in 0..<inCh { s += ib[f * inC + c] }
                            s *= gf
                            for c in 0..<D { ob[f * D + c] = s }
                        }
                    }
                }
                hasOut = true
            } else if node.kind == "separator" {
                // 分离器：立体声进 → 4 单声道 stem 出（vocals/bass/drums/other；引擎内部
                // 仍为每 stem 立体声，process 里 0.5·(L+R) 下混到端口）。引擎在 C 侧
                // worker 线程跑，本回调只做搬运/下混/增益；延迟线欠载自动补零不偏移流。
                let stems = max(1, D)
                if let eng = node.sepEngine, eng.loadError == nil {
                    node.inScratch.withUnsafeBufferPointer { ib in
                        node.outScratch.withUnsafeMutableBufferPointer { ob in
                            let ok = eng.process(inBuf: ib.baseAddress!, inCh: max(inCh, 1),
                                                  out: ob.baseAddress!, frames: frames,
                                                  stems: stems) { f in
                                gRamp ? gStart + gDelta * Float32(f + 1) : gEnd
                            }
                            if !ok { // 引擎故障：单声道直通第一 stem（诊断可听），其余静音
                                for f in 0..<frames {
                                    let gf = gRamp ? gStart + gDelta * Float32(f + 1) : gEnd
                                    for c in 0..<stems { ob[f * stems + c] = 0 }
                                    if inCh > 0 {
                                        let l = ib[f * max(inCh, 1)]
                                        let r = ib[f * max(inCh, 1) + min(1, inCh - 1)]
                                        ob[f * stems] = (l + r) * 0.5 * gf
                                    }
                                }
                            }
                        }
                    }
                } else {
                    // 权重缺失/加载失败：单声道直通（与 plugin 降级同款，别让整条链路哑掉）
                    node.inScratch.withUnsafeBufferPointer { ib in
                        node.outScratch.withUnsafeMutableBufferPointer { ob in
                            for i in 0..<frames * D { ob[i] = 0 }
                            for f in 0..<frames {
                                let gf = gRamp ? gStart + gDelta * Float32(f + 1) : gEnd
                                if inCh > 0 {
                                    let l = ib[f * max(inCh, 1)]
                                    let r = ib[f * max(inCh, 1) + min(1, inCh - 1)]
                                    ob[f * D] = (l + r) * 0.5 * gf
                                }
                            }
                        }
                    }
                }
                hasOut = true
            } else {
                // virtual / sink：声道对齐 + 增益
                let n = min(inCh, D)
                node.inScratch.withUnsafeBufferPointer { ib in
                    node.outScratch.withUnsafeMutableBufferPointer { ob in
                        for i in 0..<frames * D { ob[i] = 0 }
                        for f in 0..<frames {
                            let gf = gRamp ? gStart + gDelta * Float32(f + 1) : gEnd
                            for c in 0..<n { ob[f * D + c] = ib[f * max(inCh, 1) + c] * gf }
                        }
                    }
                }
                hasOut = true
            }

            // 3.5) 测试钩子：testLatency 节点对输出施加真实延迟（PDC 密闭验证；生产图恒空）
            if hasOut, !node.selfDelay.isEmpty {
                node.outScratch.withUnsafeMutableBufferPointer { ob in
                    for c in 0..<min(node.selfDelay.count, D) {
                        let dl = node.selfDelay[c]
                        let cap = dl.buf.count
                        dl.buf.withUnsafeMutableBufferPointer { db in
                            var pos = dl.pos
                            for f in 0..<frames {
                                let y = db[pos]
                                db[pos] = ob[f * D + c]
                                ob[f * D + c] = y
                                pos += 1; if pos == cap { pos = 0 }
                            }
                            dl.pos = pos
                        }
                    }
                }
            }

            // 4) 终端扇出：sink = 输出设备，virtual = 虚拟声卡转发（outputs 读取持锁）
            if !node.muted, node.kind == "sink" || node.kind == "virtual", hasOut {
                if let tKey = node.target {
                    lock.lock()
                    let target = outputs[tKey]
                    lock.unlock()
                    if let target = target {
                        pushToOutput(target, buf: node.outScratch, ch: D, frames: frames)
                    }
                }
            }
            node.outValid = hasOut
            accDeviceMeter(node, inHasData: inCh > 0, inCh: inCh, outHasData: hasOut, outCh: hasOut ? D : 0, frames: frames)
        }
    }

    /// 电平累计：写入节点上的固定槽（meterLock 微秒级短持）。
    private func accDeviceMeter(_ node: MixNode, inHasData: Bool, inCh: Int, outHasData: Bool, outCh: Int, frames: Int) {
        meterLock.lock()
        if inHasData, inCh > 0, node.meterDevSums.count >= inCh {
            node.inScratch.withUnsafeBufferPointer { ib in
                for c in 0..<inCh {
                    var s = 0.0
                    for f in 0..<frames { let v = Double(ib[f * inCh + c]); s += v * v }
                    node.meterDevSums[c] += s
                }
            }
        }
        if outHasData, outCh > 0, node.meterOutSums.count >= outCh {
            node.outScratch.withUnsafeBufferPointer { ob in
                for c in 0..<outCh {
                    var s = 0.0
                    for f in 0..<frames { let v = Double(ob[f * outCh + c]); s += v * v }
                    node.meterOutSums[c] += s
                }
            }
        }
        let n = Double(max(inHasData && inCh > 0 ? frames : 0, outHasData && outCh > 0 ? frames : 0))
        node.meterN += n
        meterLock.unlock()
    }

    private func pushToOutput(_ target: CoreOutput, buf: [Float32], ch: Int, frames: Int,
                              gStart: Float32 = 1, gEnd: Float32 = 1, outCh: Int = 0) {
        let tc = target.channels
        if scratchMix.count < frames * tc { scratchMix = [Float32](repeating: 0, count: frames * tc) }
        // soundcard 入侧：buf 是 inScratch（inCh 交错），先对齐到 outCh 再套增益斜坡；
        // 常规路径 gStart==gEnd==1、outCh==0，走纯对齐拷贝
        let srcCh = ch
        let n = min(outCh > 0 ? min(srcCh, outCh) : srcCh, tc)
        let ramp = gStart != gEnd
        let d = ramp ? (gEnd - gStart) / Float32(frames) : 0
        scratchMix.withUnsafeMutableBufferPointer { mp in
            buf.withUnsafeBufferPointer { bp in
                for f in 0..<frames {
                    let g = ramp ? gStart + d * Float32(f + 1) : gEnd
                    for c in 0..<tc { mp[f * tc + c] = 0 }
                    if g == 1 {
                        for c in 0..<n { mp[f * tc + c] = bp[f * srcCh + c] }
                    } else {
                        for c in 0..<n { mp[f * tc + c] = bp[f * srcCh + c] * g }
                    }
                }
            }
        }
        target.ring.push(scratchMix, frames: frames)
    }

    private func reportMeters() {
        let snap = meterSnapshot()
        emit(["event": "meters", "data": snap])
    }

    /* ---------- 被动输入电平（ambient input meters） ----------
     输入设备正被其他进程录音、而 sonicanvas 图未采集时，开只读 IOProc 量 RMS——
     设备节点（麦克风等）据此显示能量条（与应用节点一致），不产生任何图内数据流。
     累计字典为 static：@convention(c) IOProc 闭包不能捕获 self。 */

    /// 被动电平累计槽：类引用 + 原地累加。旧实现是字典里存元组 ——`var m = passiveAccum[hw]`
    /// 取出后写 sums 触发 CoW（每回调一次 malloc，发生在 HAL 实时线程持锁期间）。
    /// sums 预分配 32 通道上限稳态零增长；used 记录实际通道数（快照按它出形状）。
    final class PassiveMeter {
        var proc: AudioDeviceIOProcID?
        var sums = [Double](repeating: 0, count: 32)
        var used = 0
        var n: Double = 0
        init(proc: AudioDeviceIOProcID?) { self.proc = proc }
    }
    nonisolated(unsafe) private static var passiveAccum: [UInt32: PassiveMeter] = [:]
    // 被动 IOProc 在设备 IO 线程（实时）上抢这把锁 —— 必须有优先级捐赠
    nonisolated(unsafe) private static let passiveSLock = UnfairLock()

    private func deviceRunningSomewhereInput(_ id: AudioDeviceID) -> Bool {
        var addr = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyDeviceIsRunningSomewhere,
                                              mScope: kAudioDevicePropertyScopeInput,
                                              mElement: kAudioObjectPropertyElementMain)
        var v: UInt32 = 0
        var sz = UInt32(MemoryLayout<UInt32>.size)
        return AudioObjectGetPropertyData(id, &addr, 0, nil, &sz, &v) == noErr && v != 0
    }

    /// 巡检（ambientSweep 调用）：需要的设备开被动 IOProc，不需要的关掉。
    /// wanted = 有输入通道 && 正被录音使用 && 图未采集（避免与核心采集重复占用）。
    func managePassiveMeters(_ devs: [[String: Any]]) {
        lock.lock()
        // 被动电平只针对「被其他进程使用」的物理输入设备：跳过本核已占用的
        // （capture 源的设备，以及 tap 源的聚合设备 —— 在同一设备上再开只读
        // IOProc 会顶掉 tap 的数据回调，实测 tap 流 0.3s 后永久静音）
        var busy = Set<UInt32>()
        for s in sources.values {
            if s.kind == "capture" { busy.insert(UInt32(s.hwId)) }
            if s.kind == "tap" && s.aggID != kAudioObjectUnknown { busy.insert(UInt32(s.aggID)) }
        }
        lock.unlock()
        var wanted = Set<UInt32>()
        for d in devs {
            guard (d["inputs"] as? Int ?? 0) > 0, let id = d["id"] as? Int else { continue }
            let hw = UInt32(id)
            if busy.contains(hw) { continue }
            // sonicanvas 自建的私有聚合（tap/权限探针）一律不做被动电平
            if let name = d["name"] as? String, name.lowercased().hasPrefix("sonicanvas") { continue }
            if deviceRunningSomewhereInput(AudioDeviceID(hw)) { wanted.insert(hw) }
        }
        // 表快照（短锁）决定开/关集合 —— HAL 的 Create/Start/Stop/Destroy 是毫秒级阻塞
        // RPC，绝不能拿着 passiveSLock 做：被动回调在设备 IO 线程上抢同一把锁，而该
        // 设备完全可能同时跑着主输出的渲染回调（虚拟声卡被别的 App 录制是常态用法），
        // 渲染回调被整段 RPC 卡住 → 爆音
        CoreSession.passiveSLock.lock()
        let have = Set(CoreSession.passiveAccum.keys)
        CoreSession.passiveSLock.unlock()
        for hw in wanted.subtracting(have) {
            var proc: AudioDeviceIOProcID?
            let cb: AudioDeviceIOProc = { _, _, inData, _, _, _, ctx in
                guard let hPtr = ctx else { return noErr }
                let h = UInt32(UInt(bitPattern: Int(bitPattern: uintptr_t(UInt(bitPattern: hPtr)))))
                let abl = inData.pointee
                guard abl.mNumberBuffers > 0, let data = abl.mBuffers.mData?.assumingMemoryBound(to: Float32.self) else { return noErr }
                let ch = max(Int(abl.mBuffers.mNumberChannels), 1)
                let n = Int(abl.mBuffers.mDataByteSize) / MemoryLayout<Float32>.size / ch
                guard n > 0 else { return noErr }
                CoreSession.passiveIOAccumStatic(h, data, ch, n)
                return noErr
            }
            if AudioDeviceCreateIOProcID(AudioDeviceID(hw), cb, UnsafeMutableRawPointer(bitPattern: Int(hw)), &proc) == noErr {
                if AudioDeviceStart(AudioDeviceID(hw), proc) == noErr {
                    let m = PassiveMeter(proc: proc)
                    CoreSession.passiveSLock.lock()
                    CoreSession.passiveAccum[hw] = m
                    CoreSession.passiveSLock.unlock()
                } else if let p = proc {
                    AudioDeviceDestroyIOProcID(AudioDeviceID(hw), p)
                }
            }
        }
        for hw in have.subtracting(wanted) {
            CoreSession.passiveSLock.lock()
            let m = CoreSession.passiveAccum.removeValue(forKey: hw)
            CoreSession.passiveSLock.unlock()
            if let p = m?.proc {
                AudioDeviceStop(AudioDeviceID(hw), p)
                AudioDeviceDestroyIOProcID(AudioDeviceID(hw), p)
            }
        }
    }

    /// 被动 IOProc 线程累计（HAL 实时线程调用）：短锁 + 原地累加，锁内零分配。
    private static func passiveIOAccumStatic(_ hw: UInt32, _ data: UnsafePointer<Float32>, _ ch: Int, _ frames: Int) {
        guard frames > 0 else { return }
        passiveSLock.lock(); defer { passiveSLock.unlock() }
        guard let m = passiveAccum[hw] else { return } // Start 与插表之间的首帧：丢弃
        let use = min(ch, 32)
        if use > m.used { m.used = use }
        m.sums.withUnsafeMutableBufferPointer { sp in
            for f in 0..<frames { for c in 0..<use { let v = Double(data[f * ch + c]); sp[c] += v * v } }
        }
        m.n += Double(frames)
    }

    private func stopPassiveMeters() {
        CoreSession.passiveSLock.lock()
        let taken = CoreSession.passiveAccum
        CoreSession.passiveAccum = [:]
        CoreSession.passiveSLock.unlock()
        for (hw, m) in taken {
            if let p = m.proc {
                AudioDeviceStop(AudioDeviceID(hw), p)
                AudioDeviceDestroyIOProcID(AudioDeviceID(hw), p)
            }
        }
    }

    /// 当前 meter 累计的 RMS 快照（reportMeters 与 graph-selftest 共用）。
    /// 形状：sources:{key:{rms, ch:[…]}}、devices:{key:{device:{rms,ch}, output:{rms,ch}}}
    /// （ch = 每通道 RMS —— GUI 电平条按通道显示）
    // meterSnapshot 复用暂存（仅快照线程访问）：值拷入平铺缓冲、原地清零，容量跨轮
    // 保留 —— 首轮扩容后每 100ms 一次的快照在各把锁内不再触碰堆。
    private var snapSrcRefs: [CoreSource] = []
    private var snapVals: [Double] = []
    private var snapSrcMeta: [(key: String, off: Int, count: Int, n: Double)] = []
    private var snapDevMeta: [(key: String, devOff: Int, devCount: Int, outOff: Int, outCount: Int, n: Double)] = []
    private var snapAmbient: [(hw: UInt32, off: Int, count: Int, n: Double)] = []

    func meterSnapshot() -> [String: Any] {
        // 不持 driveLock（audit C4）；各锁内零分配：旧实现把 sums 数组引用 append 进
        // 本地数组再清零 —— 清零触发 CoW 拷贝，malloc 发生在 meterLock 内，而渲染回调
        // 每周期都要拿这把锁计电平。优先级捐赠救不了 malloc 内部 zone 锁被第三方
        // 低优先级线程占住的情形（偶发毫秒级）→ 渲染线程被卡出爆音。现在：值逐个
        // 拷入复用的平铺缓冲并原地清零（无第二引用，无 CoW），字典与开方全在锁外。
        snapSrcRefs.removeAll(keepingCapacity: true)
        lock.lock()
        let g = graph
        for (_, s) in sources { snapSrcRefs.append(s) }
        lock.unlock()

        snapVals.removeAll(keepingCapacity: true)
        snapSrcMeta.removeAll(keepingCapacity: true)
        snapDevMeta.removeAll(keepingCapacity: true)
        meterLock.lock()
        for src in snapSrcRefs where src.meterN > 0 {
            let off = snapVals.count
            for i in src.meterSums.indices { snapVals.append(src.meterSums[i]); src.meterSums[i] = 0 }
            snapSrcMeta.append((src.key, off, snapVals.count - off, src.meterN))
            src.meterN = 0
        }
        for node in g.order {
            let dOff = snapVals.count
            for i in node.meterDevSums.indices { snapVals.append(node.meterDevSums[i]); node.meterDevSums[i] = 0 }
            let oOff = snapVals.count
            for i in node.meterOutSums.indices { snapVals.append(node.meterOutSums[i]); node.meterOutSums[i] = 0 }
            snapDevMeta.append((node.key, dOff, oOff - dOff, oOff, snapVals.count - oOff, node.meterN))
            node.meterN = 0
        }
        meterLock.unlock()

        var srcs: [String: Any] = [:]
        for m in snapSrcMeta {
            let n = max(m.n, 1)
            var total = 0.0
            var ch = [Double](); ch.reserveCapacity(m.count)
            for i in 0..<m.count { let s = snapVals[m.off + i]; total += s; ch.append((s / n).squareRoot()) }
            srcs[m.key] = ["rms": (total / (n * Double(max(m.count, 1)))).squareRoot(), "ch": ch]
        }
        var devs: [String: Any] = [:]
        for m in snapDevMeta {
            let n = max(m.n, 1)
            var devTotal = 0.0
            var devCh = [Double](); devCh.reserveCapacity(m.devCount)
            for i in 0..<m.devCount { let s = snapVals[m.devOff + i]; devTotal += s; devCh.append((s / n).squareRoot()) }
            var outTotal = 0.0
            var outCh = [Double](); outCh.reserveCapacity(m.outCount)
            for i in 0..<m.outCount { let s = snapVals[m.outOff + i]; outTotal += s; outCh.append((s / n).squareRoot()) }
            devs[m.key] = [
                "device": ["rms": m.devCount == 0 ? 0 : (devTotal / (n * Double(m.devCount))).squareRoot(), "ch": devCh],
                "output": ["rms": m.outCount == 0 ? 0 : (outTotal / (n * Double(m.outCount))).squareRoot(), "ch": outCh],
            ]
        }
        // 分离器诊断（撕裂读容忍）：starved = 延迟线欠载补零的采样数（非 0 = 供给不上）；
        // backend = 实际承接推理的后端（balanced 档在 Metal / 独显 Vulkan 间择优，见 separator.swift）；
        // preset = 引擎实际运行的档位（节点请求的档位本机不开放时已回退，见 SprimePreset.resolve）
        var seps: [String: Any] = [:]
        for node in g.order where node.kind == "separator" {
            if let eng = node.sepEngine, eng.loadError == nil {
                seps[node.key] = ["steps": eng.stepsRun, "starved": eng.starved,
                                  "stepMsP95": eng.stepMsP95, "delayFrames": eng.delayFrames,
                                  "backend": eng.backend, "preset": eng.preset.rawValue]
            }
        }
        if !seps.isEmpty { devs["_seps"] = seps }
        // 被动输入电平（设备被外部录音）：ambient:{ "hwId": {rms, ch[]} }，取值即清零。
        // 字典/字符串构建全在锁外 —— passiveSLock 由被动 IOProc 在设备 IO 线程上抢，
        // 该线程可能同时跑着主输出的渲染回调
        snapAmbient.removeAll(keepingCapacity: true)
        CoreSession.passiveSLock.lock()
        for (hw, m) in CoreSession.passiveAccum where m.n > 0 {
            let off = snapVals.count
            for i in 0..<m.used { snapVals.append(m.sums[i]); m.sums[i] = 0 }
            snapAmbient.append((hw, off, m.used, m.n))
            m.n = 0
        }
        CoreSession.passiveSLock.unlock()
        var ambient: [String: Any] = [:]
        for a in snapAmbient {
            let n = a.n
            var total = 0.0
            var ch = [Double](); ch.reserveCapacity(a.count)
            for i in 0..<a.count { let s = snapVals[a.off + i]; total += s; ch.append((s / n).squareRoot()) }
            ambient[String(a.hw)] = ["rms": (total / (n * Double(max(a.count, 1)))).squareRoot(), "ch": ch]
        }
        // 音序器播放位置（GUI 步进高亮随播放跑；~100ms 粒度足够，撕裂读容忍）
        var seqPos: [String: Any] = [:]
        for node in g.order where node.kind == "seq" {
            // st.step 是「下一步」——正在响的是它的前一步
            seqPos[node.key] = ["step": ((node.seqState?.step ?? 1) + 15) % 16, "playing": node.seqPlaying]
        }
        var out: [String: Any] = ["sources": srcs, "devices": devs]
        if !ambient.isEmpty { out["ambient"] = ambient }
        if !seqPos.isEmpty { out["seq"] = seqPos }
        return out
    }

    /// 解析并原子替换图（graph-selftest 复用）。
    func applyGraphParams(_ params: [String: Any]) -> MixGraph {
        let g = parseGraph(params)
        lock.lock(); graph = g; lock.unlock()
        return g
    }

    /// graph-selftest：把内联 tone 配置变成进程内源。
    func attachSelftestSource(_ src: CoreSource) {
        lock.lock(); sources[src.key] = src; lock.unlock()
    }

    /* ---------------- watch thread: process exits / device changes ---------------- */

    private var ambientDirty = true
    private var lastProcSig = ""
    private var lastDevSigAmbient = ""
    private var lastDefaults = ""
    private var devPropListened = Set<AudioObjectID>()
    // watchLoop 复用暂存：每 100ms 的巡检不在 lock 内做 Array(values) 分配
    private var watchSrcScratch: [CoreSource] = []
    private var watchOutScratch: [CoreOutput] = []

    /// 音频系统属性监听：进程对象列表 / 设备列表 / 默认输入输出 —— 变化即置脏，由 watchLoop 巡检上报。
    func installAmbientListeners() {
        let sels: [AudioObjectPropertySelector] = [
            kAudioHardwarePropertyProcessObjectList,
            kAudioHardwarePropertyDevices,
            kAudioHardwarePropertyDefaultInputDevice,
            kAudioHardwarePropertyDefaultOutputDevice,
        ]
        for sel in sels {
            var addr = AudioObjectPropertyAddress(mSelector: sel, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
            AudioObjectAddPropertyListener(AudioObjectID(kAudioObjectSystemObject), &addr, { _, _, _, _ in
                coreSessionRef?.markAmbientDirty()
                return noErr
            }, nil)
        }
    }

    /// 每台设备监听音量/静音（系统设置或控制中心调整 → 差分上报，GUI 同步）。
    func installDevicePropListeners() {
        for d in enumerateDeviceIds() {
            guard !devPropListened.contains(d.id) else { continue }
            devPropListened.insert(d.id)
            for sel in [kAudioDevicePropertyVolumeScalar, kAudioDevicePropertyMute] {
                for scope in [kAudioObjectPropertyScopeInput, kAudioObjectPropertyScopeOutput] {
                    for el: AudioObjectPropertyElement in [kAudioObjectPropertyElementMain, 1, 2] {
                        var addr = AudioObjectPropertyAddress(mSelector: sel, mScope: scope, mElement: el)
                        AudioObjectAddPropertyListener(d.id, &addr, { _, _, _, _ in
                            coreSessionRef?.markAmbientDirty()
                            return noErr
                        }, nil)
                    }
                }
            }
        }
    }
    func markAmbientDirty() { ambientDirty = true }

    /// 差分上报：应用播放/录音状态（含录音来源设备）、设备列表、默认输入输出。
    func ambientSweep() {
        let procs = collectAudioProcesses()
        // 签名含 input/output 设备：录音换声卡、播放切换输出（如插入耳机后默认输出切换）
        // 都触发上报 —— GUI 的红色原声连线与 AutoLife 依赖 outputDeviceInfo 跟随
        let procSig = procs.map { "\($0["pid"] ?? 0):\(($0["playing"] as? Bool) ?? false ? 1 : 0)\(($0["recording"] as? Bool) ?? false ? 1 : 0):\(($0["inputDevices"] as? [Int]) ?? []):\(($0["outputDevices"] as? [Int]) ?? [])" }.joined(separator: "|")
        if procSig != lastProcSig {
            lastProcSig = procSig
            emit(["event": "processes.changed", "data": ["processes": procs]])
        }
        let devs = deviceListFull()
        installDevicePropListeners()
        managePassiveMeters(devs)
        // 签名含音量/静音：系统侧调整（控制中心/声音设置）也触发上报，GUI 同步
        let devSig = devs.map { "\($0["id"] ?? 0):\($0["name"] ?? ""):\($0["inputs"] ?? 0):\($0["outputs"] ?? 0):\($0["inVolume"] ?? "-"):\($0["outVolume"] ?? "-"):\($0["inputMuted"] ?? false):\($0["outMuted"] ?? false)" }.joined(separator: "|")
        if devSig != lastDevSigAmbient {
            lastDevSigAmbient = devSig
            emit(["event": "devices.changed", "data": ["devices": devs]])
        }
        let defIn = defaultDevice(true), defOut = defaultDevice(false)
        let defSig = "\(defIn):\(defOut)"
        if defSig != lastDefaults {
            lastDefaults = defSig
            emit(["event": "defaults.changed", "data": ["input": Int(defIn), "output": Int(defOut)]])
        }
    }

    /// 低延迟模式（分离器 lowlat 档触发）：源/非主输出 ring 目标水位 100→50ms。
    /// 开启时对既有源做一次性排水（丢最旧 50ms）；关闭时只抬目标，由伺服慢慢回中。
    private var lowLatencyMode = false
    var ringTargetFrames: Int { lowLatencyMode ? kRingLowLatencyTargetFrames : kRingTargetFrames }
    func setLowLatency(_ on: Bool) {
        guard on != lowLatencyMode else { return }
        lowLatencyMode = on
        guard on else { return }
        lock.lock()
        let srcs = Array(sources.values)
        lock.unlock()
        let target = kRingLowLatencyTargetFrames
        for src in srcs where src.kind != "tone" { src.ring.drainTo(target) }
    }

    /// 时钟漂移伺服（audit C1）：按 ring 水位微调重采样比。围绕目标水位、±10ms 死区、
    /// 最大 ±200ppm（0.35 音分，不可闻）；比例式 —— 稳态下恰好抵消晶振差
    /// （100ppm 漂移的平衡水位偏移约 ±目标值的一半，仍在 250ms 环内，欠载/过载双双归零）。
    private func servoScale(level: Int, target: Int) -> Double {
        let err = Double(level - target)
        if abs(err) < 480 { return 1.0 } // 死区 10ms
        let c = max(-1.0, min(1.0, err / Double(target))) * 0.0002
        return 1.0 + c
    }

    func watchLoop() {
        installAmbientListeners()
        var lastActive: Set<Int32> = []
        var hundredMs = 0
        var timebase = mach_timebase_info(numer: 0, denom: 0)
        mach_timebase_info(&timebase)
        let ticksPerSec = Double(timebase.denom) / Double(timebase.numer) * 1_000_000_000.0
        while running {
            Thread.sleep(forTimeInterval: 0.1)
            hundredMs += 1
            watchSrcScratch.removeAll(keepingCapacity: true)
            watchOutScratch.removeAll(keepingCapacity: true)
            lock.lock()
            let hasOutput = !outputs.isEmpty
            for (_, s) in sources { watchSrcScratch.append(s) }
            for (_, o) in outputs { watchOutScratch.append(o) }
            lock.unlock()
            if hasOutput { reportMeters() } // IOProc-driven mixing has no timer to do it
            // 漂移伺服：源在推流端（重采样比）、非主输出在取流端（微重采样）回中水位
            let target = ringTargetFrames
            for s in watchSrcScratch where s.kind != "tone" {
                s.resampler.setServoScale(servoScale(level: s.ring.framesAvailable, target: target))
            }
            for o in watchOutScratch where !o.isDriver {
                o.popResampler.setScale(servoScale(level: o.ring.framesAvailable, target: target))
            }
            // 环境巡检：属性变化立即触发；否则 500ms 例行差分（捕捉 per-app 播放/录音标志翻转）
            if ambientDirty || hundredMs % 5 == 0 {
                ambientDirty = false
                ambientSweep()
            }
            if hundredMs < 10 { continue }
            hundredMs = 0
            // tap sources: end when their pid leaves the audio process list
            var live: Set<Int32> = []
            watchSrcScratch.removeAll(keepingCapacity: true)
            lock.lock()
            for (_, s) in sources where s.kind == "tap" { watchSrcScratch.append(s) }
            lock.unlock()
            let now = mach_absolute_time()
            for s in watchSrcScratch {
                live.insert(s.pid)
                do {
                    _ = try tapProcessObjectID(forPID: s.pid)
                } catch {
                    if !s.ended {
                        s.ended = true
                        emit(["event": "source.ended", "data": ["key": s.key, "pid": s.pid, "reason": "process-gone"]])
                    }
                }
                // 聚合健康（audit C8）：tap 的私有聚合以创建时的默认输出为 master，
                // master 切换/消失（AirPods 断开最典型）后 IOProc 停摆 —— 应用继续出声、
                // sonicanvas 这一路永久无声。进程存活检查抓不到它；按「持续 3 秒零回调」上报，
                // 控制面收到 source.stalled 重建 tap。
                // 时钟差必须夹紧到非负：now 是本轮巡检开头的一次性快照，逐源 HAL 查询
                // 期间采集回调仍在刷新 lastDataHostTime —— 时间戳比快照新时 `&-` 回绕成
                // ~2^64 ticks（÷24MHz ≈ 7686 亿秒），必大于 3s 阈值 → 每隔几秒误报 stalled
                // → tap 反复重建：拆除空窗内 mute 失效（原声漏出、听感断续播放）、采集流
                // 也随之断一截。回调比快照新 = 刚有数据 = 健康，idle 记 0。
                let last = s.lastDataHostTime
                let idleSec = now > last ? Double(now - last) / ticksPerSec : 0
                if !s.ended, last > 0, !s.stallReported {
                    if idleSec > 3.0 {
                        s.stallReported = true
                        emit(["event": "source.stalled", "data": ["key": s.key, "pid": s.pid, "idleSec": Int(idleSec)]])
                    }
                } else if s.stallReported, last > 0, idleSec < 1.0 {
                    s.stallReported = false // 自愈（master 恢复）：允许下次再报
                }
            }
            _ = lastActive; lastActive = live
        }
    }
}

extension CoreSession {

    /* ---------------- tap source (per-app process tap) ---------------- */

    func startTap(key: String, pid: Int32, mute: Bool) throws {
        stopSource(key: key)
        let src = CoreSource(key: key, kind: "tap", channels: 2, prefillTarget: ringTargetFrames)
        src.pid = pid
        guard #available(macOS 14.2, *) else { throw NSError(domain: "core", code: 1, userInfo: [NSLocalizedDescriptionKey: "process taps require macOS 14.2+"]) }
        let procID = try tapProcessObjectID(forPID: pid)
        let desc = CATapDescription(stereoMixdownOfProcesses: [procID])
        desc.uuid = UUID()
        desc.muteBehavior = mute ? .mutedWhenTapped : .unmuted
        var newTap = AudioObjectID(kAudioObjectUnknown)
        let err = AudioHardwareCreateProcessTap(desc, &newTap)
        guard err == noErr else { throw NSError(domain: "core", code: 2, userInfo: [NSLocalizedDescriptionKey: "AudioHardwareCreateProcessTap failed (\(err)) — System Audio Recording 权限？"]) }
        src.tapID = newTap
        var fmtAddr = tapPropAddr(kAudioTapPropertyFormat)
        var asbd = AudioStreamBasicDescription()
        var fsz = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        _ = AudioObjectGetPropertyData(newTap, &fmtAddr, 0, nil, &fsz, &asbd)
        src.inRate = asbd.mSampleRate > 0 ? asbd.mSampleRate : 48000
        guard let master = tapDefaultOutputUID() else { throw NSError(domain: "core", code: 3, userInfo: [NSLocalizedDescriptionKey: "no default output"]) }
        let aggDesc: [String: Any] = [
            kAudioAggregateDeviceNameKey: "sonicanvas core tap",
            kAudioAggregateDeviceUIDKey: "sonicanvas.core." + UUID().uuidString,
            kAudioAggregateDeviceIsPrivateKey: true,
            kAudioAggregateDeviceIsStackedKey: false,
            kAudioAggregateDeviceTapAutoStartKey: true,
        ]
        var aggID = AudioObjectID(kAudioObjectUnknown)
        guard AudioHardwareCreateAggregateDevice(aggDesc as CFDictionary, &aggID) == noErr else {
            AudioHardwareDestroyProcessTap(newTap)
            throw NSError(domain: "core", code: 4, userInfo: [NSLocalizedDescriptionKey: "create aggregate failed"])
        }
        _ = tapSetCFArrayProperty(aggID, kAudioAggregateDevicePropertyFullSubDeviceList, [master])
        var uidAddr = tapPropAddr(kAudioTapPropertyUID)
        var uidCF: CFString = "" as CFString
        var usz = UInt32(MemoryLayout<CFString>.size)
        var tapUID = desc.uuid.uuidString
        if withUnsafeMutablePointer(to: &uidCF, { AudioObjectGetPropertyData(newTap, &uidAddr, 0, nil, &usz, $0) }) == noErr {
            let rb = uidCF as String; if !rb.isEmpty { tapUID = rb }
        }
        guard tapSetCFArrayProperty(aggID, kAudioAggregateDevicePropertyTapList, [tapUID]) == noErr else {
            AudioHardwareDestroyAggregateDevice(aggID); AudioHardwareDestroyProcessTap(newTap)
            throw NSError(domain: "core", code: 5, userInfo: [NSLocalizedDescriptionKey: "attach tap failed"])
        }
        // wait for input streams
        var streamsAddr = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyStreams, mScope: kAudioObjectPropertyScopeInput, mElement: kAudioObjectPropertyElementMain)
        var ready = false
        for _ in 0..<100 {
            var sz: UInt32 = 0
            _ = AudioObjectGetPropertyDataSize(aggID, &streamsAddr, 0, nil, &sz)
            if Int(sz) / MemoryLayout<AudioObjectID>.size > 0 { ready = true; break }
            Thread.sleep(forTimeInterval: 0.05)
        }
        guard ready else {
            AudioHardwareDestroyAggregateDevice(aggID); AudioHardwareDestroyProcessTap(newTap)
            throw NSError(domain: "core", code: 6, userInfo: [NSLocalizedDescriptionKey: "aggregate streams never appeared"])
        }
        src.aggID = aggID
        var ioProc: AudioDeviceIOProcID?
        guard AudioDeviceCreateIOProcID(aggID, { _, _, inInputData, _, _, _, clientData in
            let src = Unmanaged<CoreSource>.fromOpaque(clientData!).takeUnretainedValue()
            coreSourceInput(src, inInputData)
            return noErr
        }, Unmanaged.passUnretained(src).toOpaque(), &ioProc) == noErr, let p = ioProc else {
            throw NSError(domain: "core", code: 7, userInfo: [NSLocalizedDescriptionKey: "create ioproc failed"])
        }
        src.ioProc = p
        guard AudioDeviceStart(aggID, p) == noErr else {
            AudioDeviceDestroyIOProcID(aggID, p)
            throw NSError(domain: "core", code: 8, userInfo: [NSLocalizedDescriptionKey: "start failed"])
        }
        lock.lock(); sources[key] = src; lock.unlock()
        emit(["event": "log", "data": ["msg": "tap \(key) pid \(pid) sr \(src.inRate) mute=\(mute)"]])
    }

    /* ---------------- capture source (physical input) ---------------- */

    func startCapture(key: String, hwId: AudioDeviceID, channels: Int) throws {
        stopSource(key: key)
        let src = CoreSource(key: key, kind: "capture", channels: channels, prefillTarget: ringTargetFrames)
        src.hwId = hwId
        // 按设备原生采样率开流（如 MacBook 麦克风 44.1k）：客户端强制 48k 时
        // IOProc 不投递（数据全无）；重采样到 48k 图在 coreSourceInput 统一做
        let nativeRate = deviceNativeRate(hwId)
        src.inRate = nativeRate
        var desc = AudioComponentDescription(componentType: kAudioUnitType_Output, componentSubType: kAudioUnitSubType_HALOutput, componentManufacturer: kAudioUnitManufacturer_Apple, componentFlags: 0, componentFlagsMask: 0)
        guard let comp = AudioComponentFindNext(nil, &desc) else { throw NSError(domain: "core", code: 10, userInfo: [NSLocalizedDescriptionKey: "no HALOutput"]) }
        var unit: AudioUnit?
        try checkCore(AudioComponentInstanceNew(comp, &unit), "instanceNew")
        var enable: UInt32 = 1
        try checkCore(AudioUnitSetProperty(unit!, kAudioOutputUnitProperty_EnableIO, kAudioUnitScope_Input, 1, &enable, 4), "enableIO")
        var disable: UInt32 = 0
        try checkCore(AudioUnitSetProperty(unit!, kAudioOutputUnitProperty_EnableIO, kAudioUnitScope_Output, 0, &disable, 4), "disable output IO")
        var dev = hwId
        try checkCore(AudioUnitSetProperty(unit!, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0, &dev, 4), "set device")
        var fmt = makeFormat(channels: UInt32(channels), rate: nativeRate)
        try checkCore(AudioUnitSetProperty(unit!, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Output, 1, &fmt, UInt32(MemoryLayout.size(ofValue: fmt))), "capture fmt")
        var abl = UnsafeMutablePointer<AudioBufferList>.allocate(capacity: 1)
        abl.pointee.mNumberBuffers = 1
        let capBytes = 8192 * channels * 4
        abl[0].mBuffers.mData = UnsafeMutableRawPointer.allocate(byteCount: capBytes, alignment: 16)
        abl[0].mBuffers.mDataByteSize = UInt32(capBytes)
        abl[0].mBuffers.mNumberChannels = UInt32(channels)
        // 专属缓冲挂在源上（回调据此渲染）——v5 存量 bug：只设了共享 captureABL
        // 而 captureCapacity 恒为 0，导致常驻核全部设备采集静音
        src.captureABL = abl
        src.captureCapacity = capBytes
        var cb = AURenderCallbackStruct(inputProc: coreCaptureCallback, inputProcRefCon: Unmanaged.passUnretained(src).toOpaque())
        do {
            try checkCore(AudioUnitSetProperty(unit!, kAudioOutputUnitProperty_SetInputCallback, kAudioUnitScope_Global, 1, &cb, UInt32(MemoryLayout.size(ofValue: cb))), "input cb")
            try checkCore(AudioUnitInitialize(unit!), "init capture")
            try checkCore(AudioOutputUnitStart(unit!), "start capture")
        } catch {
            // 半启动失败也要拆干净（AU 已 Initialize 时回调可能已挂上）
            AudioOutputUnitStop(unit!)
            AudioUnitUninitialize(unit!)
            AudioComponentInstanceDispose(unit!)
            if let data = abl[0].mBuffers.mData { data.deallocate() }
            abl.deallocate()
            src.captureABL = nil
            throw error
        }
        src.unit = unit
        lock.lock(); sources[key] = src; lock.unlock()
        emit(["event": "log", "data": ["msg": "capture \(key) hw \(hwId) \(channels)ch @ \(Int(nativeRate))Hz"]])
    }

    /* ---------------- output endpoint ---------------- */

    func startOutput(key: String, hwId: AudioDeviceID, channels: Int) throws {
        stopOutput(key: key)
        let out = CoreOutput(key: key, hwId: hwId, channels: channels)
        var desc = AudioComponentDescription(componentType: kAudioUnitType_Output, componentSubType: kAudioUnitSubType_HALOutput, componentManufacturer: kAudioUnitManufacturer_Apple, componentFlags: 0, componentFlagsMask: 0)
        guard let comp = AudioComponentFindNext(nil, &desc) else { throw NSError(domain: "core", code: 20, userInfo: [NSLocalizedDescriptionKey: "no HALOutput"]) }
        var unit: AudioUnit?
        try checkCore(AudioComponentInstanceNew(comp, &unit), "instanceNew")
        var dev = hwId
        try checkCore(AudioUnitSetProperty(unit!, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0, &dev, 4), "set device")
        var fmt = makeFormat(channels: UInt32(channels), rate: 48000)
        try checkCore(AudioUnitSetProperty(unit!, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Input, 0, &fmt, UInt32(MemoryLayout.size(ofValue: fmt))), "out fmt")
        var rc = AURenderCallbackStruct(inputProc: coreRenderCallback, inputProcRefCon: Unmanaged.passUnretained(out).toOpaque())
        try checkCore(AudioUnitSetProperty(unit!, kAudioUnitProperty_SetRenderCallback, kAudioUnitScope_Input, 0, &rc, UInt32(MemoryLayout.size(ofValue: rc))), "render cb")
        try checkCore(AudioUnitInitialize(unit!), "init out")
        try checkCore(AudioOutputUnitStart(unit!), "start out")
        out.unit = unit
        lock.lock()
        let hadDriver = outputs.values.contains { $0.isDriver }
        if !hadDriver {
            out.isDriver = true; primaryOutput = out
        } else {
            // 非主输出：预填目标水位的静音垫底 —— 否则水位在零附近随机游走、频繁欠载
            // 补零；伺服只做 ±200ppm 慢回中，冷启动救不了（audit C1）
            out.ring.prefillSilence(ringTargetFrames)
        }
        outputs[key] = out
        lock.unlock()
        emit(["event": "log", "data": ["msg": "output \(key) hw \(hwId) \(channels)ch\(out.isDriver ? " [driver]" : "")"]])
    }

    /// 文件播放源：喂饲线程读盘 → ingest（重采样 + 声道适配，与 tap/capture 同尾段）→ ring
    /// → 图按需拉流。ring 蓄水限速（0.5s）—— 长文件不整段进内存。loop = EOF 回卷。
    func startPlayer(key: String, file: String, loop: Bool) throws {
        let af = try AVAudioFile(forReading: URL(fileURLWithPath: file)) // 不存在/不支持在此抛
        let src = CoreSource(key: key, kind: "player", channels: 2, prefillTarget: ringTargetFrames)
        src.inRate = af.processingFormat.sampleRate
        src.playerLoop = loop
        src.ended = false
        lock.lock(); sources[key] = src; lock.unlock()
        let thread = Thread { [weak self] in self?.playerFeedLoop(src: src, file: af) }
        thread.name = "sonicanvas-player"
        thread.start()
        emit(["event": "log", "data": ["msg": "player \(key) \(URL(fileURLWithPath: file).lastPathComponent) sr \(Int(src.inRate)) loop=\(loop)"]])
    }

    private func playerFeedLoop(src: CoreSource, file initialFile: AVAudioFile) {
        var file = initialFile
        let url = initialFile.url
        let fmt = file.processingFormat // 平面 Float32、文件原生采样率
        let fileCh = max(1, Int(fmt.channelCount))
        let outCh = min(fileCh, 2) // >2 声道截前 2（图源恒 2ch，ingest 做 1→2 复制）
        let chunk: AVAudioFrameCount = 4096 // 蓄水线 6000 + 4096@44.1k→48k(≈4800) < 环容量 12000：不溢出
        guard var buf = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: chunk) else {
            src.ended = true
            return
        }
        let lowWater = 6000 // ring 蓄水 125ms（环容量 250ms —— 阈值必须低于容量，否则永不满足、读盘空转）
        while !src.playerStop {
            if src.ring.framesAvailable > lowWater {
                Thread.sleep(forTimeInterval: 0.05)
                continue
            }
            buf.frameLength = 0
            var hitEOF = false
            do {
                try file.read(into: buf, frameCount: chunk)
                if buf.frameLength == 0 { hitEOF = true }
            } catch {
                if file.framePosition >= file.length {
                    hitEOF = true // 实测（macOS 26）：恰好 EOF 处 read 抛 nilError 而非返回 0 帧
                } else {
                    emit(["event": "log", "data": ["msg": "player \(src.key) 读文件失败: \(error.localizedDescription)"]])
                    break
                }
            }
            let n = Int(buf.frameLength)
            if hitEOF {
                if src.playerLoop {
                    // EOF 循环：一律重开文件 + 重建缓冲。framePosition=0 回卷后再读、
                    // 以及拿旧文件的 format 建的 buffer 读新文件对象，实测都抛
                    // _GenericObjCError（read(into:) 要求 buffer 与当前文件对象的
                    // processingFormat 配套）。重开每文件时长一次、只是头解析，稳且便宜。
                    guard let reopened = try? AVAudioFile(forReading: url),
                          let rebuf = AVAudioPCMBuffer(pcmFormat: reopened.processingFormat, frameCapacity: chunk) else {
                        emit(["event": "log", "data": ["msg": "player \(src.key) 循环重开失败"]])
                        break
                    }
                    file = reopened
                    buf = rebuf
                    continue
                }
                // 尾水流完再报（ring 清空 = 图已消费完最后一段）
                while !src.playerStop && src.ring.framesAvailable > 0 { Thread.sleep(forTimeInterval: 0.05) }
                break
            }
            // 平面 → 交错（复用 ingestScratch —— 喂饲线程独占，ring 是与渲染线程的同步边界）
            if src.ingestScratch.count < n * outCh {
                src.ingestScratch = [Float32](repeating: 0, count: n * outCh)
            }
            if let planes = buf.floatChannelData {
                src.ingestScratch.withUnsafeMutableBufferPointer { ip in
                    for c in 0..<outCh {
                        let p = planes[c]
                        for f in 0..<n { ip[f * outCh + c] = p[f] }
                    }
                }
            }
            coreSourceIngest(src, frames: n, channels: outCh)
        }
        // 统一收场（EOF 播完 / 读错 / 重开失败）：报 ended 让卡片播放按钮复位；
        // 主动 stop（playerStop）不报 —— 是用户/图收敛发起的
        if !src.playerStop && !src.ended {
            src.ended = true
            emit(["event": "player.ended", "data": ["key": src.key]])
        }
    }

    func stopSource(key: String) {
        lock.lock(); let src = sources.removeValue(forKey: key); lock.unlock()
        guard let src = src else { return }
        src.playerStop = true // 播放源：喂饲线程随标志退出（下方 HAL 拆除对其全为 no-op）
        if let p = src.ioProc, src.aggID != kAudioObjectUnknown {
            AudioDeviceStop(src.aggID, p)
            AudioDeviceDestroyIOProcID(src.aggID, p)
            src.ioProc = nil
        }
        // 采集源（HALOutput AU 输入回调）：ioProc 恒为 nil —— 旧代码把它并进上面的
        // ioProc 条件导致采集 AU 从不被拆除，回调线程持有已释放的 CoreSource 指针
        // 继续跑（实测 SIGSEGV）。Uninitialize 返回后回调保证不再触发，期间 src 由
        // 本函数强引用保活。
        if let unit = src.unit {
            AudioOutputUnitStop(unit)
            AudioUnitUninitialize(unit)
            AudioComponentInstanceDispose(unit)
            src.unit = nil
        }
        if src.aggID != kAudioObjectUnknown { AudioHardwareDestroyAggregateDevice(src.aggID) }
        if #available(macOS 14.2, *), src.tapID != kAudioObjectUnknown {
            AudioHardwareDestroyProcessTap(src.tapID)
        }
        if let abl = src.captureABL {
            for i in 0..<Int(abl.pointee.mNumberBuffers) {
                if let data = abl[i].mBuffers.mData { data.deallocate() }
            }
            abl.deallocate()
            src.captureABL = nil
        }
        emit(["event": "log", "data": ["msg": "source \(key) stopped"]])
    }

    func stopOutput(key: String) {
        lock.lock(); let out = outputs.removeValue(forKey: key); lock.unlock()
        guard let out = out else { return }
        if let unit = out.unit { AudioOutputUnitStop(unit); AudioUnitUninitialize(unit); AudioComponentInstanceDispose(unit) }
        lock.lock()
        if out.isDriver || primaryOutput === out {
            primaryOutput = outputs.values.first
            primaryOutput?.isDriver = true
            // 被提升的输出从此与图同回调推拉：清掉伺服垫底的积压，不然这段水位
            // 变成主输出上的固定附加延迟
            primaryOutput?.ring.clear()
        }
        lock.unlock()
        emit(["event": "log", "data": ["msg": "output \(key) stopped"]])
    }
}

func checkCore(_ err: OSStatus, _ what: String) throws {
    guard err == noErr else { throw NSError(domain: "core", code: Int(err), userInfo: [NSLocalizedDescriptionKey: "\(what) failed (\(err))"]) }
}

/// Normalize an input AudioBufferList (interleaved or per-channel) and push into the source ring,
/// resampling from the tap's native rate to 48k with cross-block continuity.
func coreSourceInput(_ src: CoreSource, _ input: UnsafePointer<AudioBufferList>) {
    let nBuffers = Int(input.pointee.mNumberBuffers)
    guard nBuffers > 0 else { return }
    let buffers = UnsafeRawPointer(input).advanced(by: tapBuffersOffset).assumingMemoryBound(to: AudioBuffer.self)
    let frames: Int
    let channels: Int
    if nBuffers == 1 {
        let b = buffers[0]
        let ch = max(1, Int(b.mNumberChannels))
        let fr = b.mDataByteSize > 0 ? Int(b.mDataByteSize) / (4 * ch) : 0
        guard fr > 0, let data = b.mData else { return }
        if src.ingestScratch.count < fr * ch { src.ingestScratch = [Float32](repeating: 0, count: fr * ch) }
        let p = UnsafeRawPointer(data).assumingMemoryBound(to: Float32.self)
        src.ingestScratch.withUnsafeMutableBufferPointer { ib in
            for i in 0..<fr * ch { ib[i] = p[i] }
        }
        frames = fr; channels = ch
    } else {
        channels = nBuffers
        var fr = Int.max
        for c in 0..<channels { fr = min(fr, Int(buffers[c].mDataByteSize) / 4) }
        guard fr > 0, fr != Int.max else { return }
        frames = fr
        if src.ingestScratch.count < frames * channels { src.ingestScratch = [Float32](repeating: 0, count: frames * channels) }
        src.ingestScratch.withUnsafeMutableBufferPointer { ib in
            for c in 0..<channels {
                guard let data = buffers[c].mData else { continue }
                let p = UnsafeRawPointer(data).assumingMemoryBound(to: Float32.self)
                for f in 0..<frames { ib[f * channels + c] = p[f] }
            }
        }
    }
    coreSourceIngest(src, frames: frames, channels: channels)
}

/// 整流后的公共尾段（tap ABL / AU capture 共用）：ingestScratch（frames×channels 交错）
/// →（重采样到 48k 图，capture 以设备原生采样率开流）→ 声道适配 → ring。
/// 全程复用挂在源上的缓冲 —— 旧实现每回调新建 1–3 个数组（interleaved/重采样输出/
/// 声道适配），采集实时线程每秒近百次 malloc，malloc 偶发慢即丢采集节拍。
func coreSourceIngest(_ src: CoreSource, frames: Int, channels: Int) {
    src.lastDataHostTime = mach_absolute_time() // watchLoop 健康监测（聚合 master 失效即停摆）
    var outFrames = frames
    var resampled = false
    if src.resampler.shouldRun(inRate: src.inRate, outRate: 48000) {
        outFrames = src.resampler.process(src.ingestScratch, frames: frames, channels: channels, fromRate: src.inRate, toRate: 48000)
        resampled = true
    }
    guard outFrames > 0 else { return }
    let out = resampled ? src.resampler.outBuf : src.ingestScratch
    // adapt channel count to the ring's channel count (2)
    if channels == src.channels {
        src.ring.push(out, frames: outFrames)
    } else if channels == 1 && src.channels == 2 {
        if src.adaptScratch.count < outFrames * 2 { src.adaptScratch = [Float32](repeating: 0, count: outFrames * 2) }
        src.adaptScratch.withUnsafeMutableBufferPointer { ap in
            out.withUnsafeBufferPointer { op in
                for i in 0..<outFrames { ap[i * 2] = op[i]; ap[i * 2 + 1] = op[i] }
            }
        }
        src.ring.push(src.adaptScratch, frames: outFrames)
    } else if channels > src.channels {
        let sc = src.channels
        if src.adaptScratch.count < outFrames * sc { src.adaptScratch = [Float32](repeating: 0, count: outFrames * sc) }
        src.adaptScratch.withUnsafeMutableBufferPointer { ap in
            out.withUnsafeBufferPointer { op in
                for f in 0..<outFrames { for c in 0..<sc { ap[f * sc + c] = op[f * channels + c] } }
            }
        }
        src.ring.push(src.adaptScratch, frames: outFrames)
    }
}

let coreCaptureCallback: @convention(c) (
    UnsafeMutableRawPointer, UnsafeMutablePointer<AudioUnitRenderActionFlags>, UnsafePointer<AudioTimeStamp>, UInt32, UInt32, UnsafeMutablePointer<AudioBufferList>?
) -> OSStatus = { refCon, ioActionFlags, inTimeStamp, inBusNumber, inNumberFrames, _ in
    let src = Unmanaged<CoreSource>.fromOpaque(refCon).takeUnretainedValue()
    guard let abl = src.captureABL else { return noErr }
    abl[0].mBuffers.mDataByteSize = UInt32(src.captureCapacity)
    let err = AudioUnitRender(src.unit!, ioActionFlags, inTimeStamp, inBusNumber, inNumberFrames, abl)
    guard err == noErr else { return err }
    let byteSize = Int(abl[0].mBuffers.mDataByteSize)
    guard byteSize > 0, let data = abl[0].mBuffers.mData else { return noErr }
    let floats = data.assumingMemoryBound(to: Float32.self)
    let n = byteSize / 4
    if src.ingestScratch.count < n { src.ingestScratch = [Float32](repeating: 0, count: n) }
    src.ingestScratch.withUnsafeMutableBufferPointer { ib in
        for i in 0..<n { ib[i] = floats[i] }
    }
    coreSourceIngest(src, frames: n / src.channels, channels: src.channels)
    return noErr
}

/// 设备原生采样率（采集按它开流，避免客户端速率不匹配导致 IOProc 不投递）。
func deviceNativeRate(_ id: AudioDeviceID) -> Float64 {
    var addr = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyNominalSampleRate, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var rate: Float64 = 48000
    var sz = UInt32(MemoryLayout<Float64>.size)
    if AudioObjectGetPropertyData(id, &addr, 0, nil, &sz, &rate) != noErr || rate <= 0 { return 48000 }
    return rate
}

let coreRenderCallback: @convention(c) (
    UnsafeMutableRawPointer, UnsafeMutablePointer<AudioUnitRenderActionFlags>, UnsafePointer<AudioTimeStamp>, UInt32, UInt32, UnsafeMutablePointer<AudioBufferList>?
) -> OSStatus = { refCon, _, _, _, inNumberFrames, ioData in
    let out = Unmanaged<CoreOutput>.fromOpaque(refCon).takeUnretainedValue()
    // the primary output's device clock drives the entire graph (event-driven)
    if out.isDriver, let session = coreSessionRef {
        session.driveMix(frames: Int(inNumberFrames))
    }
    guard let ioData else { return noErr }
    let buffers = UnsafeMutableAudioBufferListPointer(ioData)
    for b in buffers {
        if let data = b.mData, b.mDataByteSize > 0 {
            let frames = Int(b.mDataByteSize) / (4 * out.channels)
            data.assumingMemoryBound(to: Float32.self).withMemoryRebound(to: Float32.self, capacity: frames * out.channels) { p in
                // 非主输出按自己的设备时钟消费，与推图的主时钟有 30–100ppm 常态晶振差：
                // 伺服介入后走微重采样（水位回中），否则原始直通。主输出恒直通
                //（生产与消费同回调，无漂移）。
                if out.isDriver || !out.popResampler.popResampled(from: out.ring, into: p, frames: frames, channels: out.channels) {
                    out.ring.pop(into: p, frames: frames)
                }
            }
        }
    }
    return noErr
}

/// Minimal 16-bit PCM WAV writer used by in-core recordings.
func writeWav16(file: String, channels: Int, rate: Int, samples: [Float32]) {
    let dataBytes = samples.count * 2
    var buf = Data(capacity: 44 + dataBytes)
    func le32(_ v: UInt32) { var x = v.littleEndian; withUnsafeBytes(of: &x) { buf.append(contentsOf: $0) } }
    func le16(_ v: UInt16) { var x = v.littleEndian; withUnsafeBytes(of: &x) { buf.append(contentsOf: $0) } }
    buf.append(contentsOf: Array("RIFF".utf8)); le32(UInt32(36 + dataBytes)); buf.append(contentsOf: Array("WAVE".utf8))
    buf.append(contentsOf: Array("fmt ".utf8)); le32(16); le16(1); le16(UInt16(channels)); le32(UInt32(rate))
    le32(UInt32(rate * channels * 2)); le16(UInt16(channels * 2)); le16(16)
    buf.append(contentsOf: Array("data".utf8)); le32(UInt32(dataBytes))
    for s in samples {
        let v = max(-1.0, min(1.0, s))
        var i = Int16(v * 32767).littleEndian
        withUnsafeBytes(of: &i) { buf.append(contentsOf: $0) }
    }
    try? buf.write(to: URL(fileURLWithPath: file))
}

// 音频进程枚举（CLI processes 与事件巡检共用）
// kAudioProcessPropertyDevices（'pdv#'）按 scope 返回该进程使用的输入/输出设备列表
// （Global scope 拿不到数据 —— HAL 头文件明确 "The scope will select the input or output device list"）。
func collectAudioProcesses() -> [[String: Any]] {
    // CoreAudio-visible audio processes with playback/recording activity.
    var addr = tapPropAddr(kAudioHardwarePropertyProcessObjectList)
    var size: UInt32 = 0
    _ = AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size)
    let count = Int(size) / MemoryLayout<AudioObjectID>.size
    var ids = [AudioObjectID](repeating: 0, count: count)
    _ = AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &ids)

    // 设备信息表（名字/通道/采样率）一次建好，进程循环里复用
    let allDevs = enumerateDeviceIds()
    var devName: [AudioDeviceID: String] = [:]
    var devInCh: [AudioDeviceID: Int] = [:]
    var devOutCh: [AudioDeviceID: Int] = [:]
    var devRate: [AudioDeviceID: Int] = [:]
    for d in allDevs {
        devName[d.id] = d.name
        devInCh[d.id] = d.inputs
        devOutCh[d.id] = d.outputs
        var rAddr = tapPropAddr(kAudioDevicePropertyNominalSampleRate)
        var rate: Float64 = 0
        var rsz = UInt32(MemoryLayout<Float64>.size)
        if AudioObjectGetPropertyData(d.id, &rAddr, 0, nil, &rsz, &rate) == noErr { devRate[d.id] = Int(rate) }
    }

    var out: [[String: Any]] = []
    for id in ids {
        var pidAddr = tapPropAddr(kAudioProcessPropertyPID)
        var pid: Int32 = 0
        var psz = UInt32(MemoryLayout<Int32>.size)
        guard AudioObjectGetPropertyData(id, &pidAddr, 0, nil, &psz, &pid) == noErr else { continue }
        var runAddr = tapPropAddr(kAudioProcessPropertyIsRunning)
        var running: UInt32 = 0
        var rsz = UInt32(MemoryLayout<UInt32>.size)
        _ = AudioObjectGetPropertyData(id, &runAddr, 0, nil, &rsz, &running)
        // 播放/录音运行标志（'piro'/'piri'，macOS 15+；失败回退 IsRunning）
        func flag(_ sel: AudioObjectPropertySelector) -> UInt32 {
            var a = tapPropAddr(sel)
            var v: UInt32 = 0
            var sz = UInt32(MemoryLayout<UInt32>.size)
            let err = AudioObjectGetPropertyData(id, &a, 0, nil, &sz, &v)
            return err == noErr ? v : 0
        }
        let playing = max(flag(kProcIsRunningOutput), 0)
        let recording = max(flag(kProcIsRunningInput), 0)
        let consuming = max(running, max(playing, recording))
        var bidAddr = tapPropAddr(kAudioProcessPropertyBundleID)
        var bid: CFString = "" as CFString
        var bsz = UInt32(MemoryLayout<CFString>.size)
        _ = withUnsafeMutablePointer(to: &bid) { AudioObjectGetPropertyData(id, &bidAddr, 0, nil, &bsz, $0) }
        let nameBuf = UnsafeMutablePointer<UInt8>.allocate(capacity: Int(MAXPATHLEN))
        let nameLen = pid > 0 ? proc_name(pid, nameBuf, UInt32(MAXPATHLEN)) : 0
        let procName = nameLen > 0 ? String(cString: nameBuf) : (bid as String)
        nameBuf.deallocate()

        // 进程正在使用的设备（'pdv#' 按 scope 查询：input = 录音来源，output = 播放去向）
        func scopedDeviceIds(_ scope: AudioObjectPropertyScope) -> [AudioDeviceID] {
            var a = AudioObjectPropertyAddress(mSelector: kAudioProcessPropertyDevices, mScope: scope, mElement: kAudioObjectPropertyElementMain)
            var sz: UInt32 = 0
            guard AudioObjectGetPropertyDataSize(id, &a, 0, nil, &sz) == noErr, sz > 0 else { return [] }
            let n = Int(sz) / MemoryLayout<AudioDeviceID>.size
            var dids = [AudioDeviceID](repeating: 0, count: n)
            guard AudioObjectGetPropertyData(id, &a, 0, nil, &sz, &dids) == noErr else { return [] }
            return dids
        }
        let inDevs = scopedDeviceIds(kAudioObjectPropertyScopeInput)
        let outDevs = scopedDeviceIds(kAudioObjectPropertyScopeOutput)
        let allUsed = Set(inDevs).union(outDevs)
        let inInfo: [[String: Any]] = inDevs.compactMap { d in
            guard let nm = devName[d] else { return nil }
            return ["id": Int(d), "name": nm, "channels": devInCh[d] ?? 0, "rate": devRate[d] ?? 0]
        }
        let outInfo: [[String: Any]] = outDevs.compactMap { d in
            guard let nm = devName[d] else { return nil }
            return ["id": Int(d), "name": nm, "channels": devOutCh[d] ?? 0, "rate": devRate[d] ?? 0]
        }
        // isApp：真 .app  bundle（GUI 应用 tab 默认只显示这些；系统守护进程为 false）；
        // bundle = .app 路径（GUI 应用图标提取 /api/apps/icon 的解析源，非应用为空串）
        let runningApp = pid > 0 ? NSRunningApplication(processIdentifier: pid) : nil
        let isApp = runningApp?.bundleURL != nil
        var row: [String: Any] = ["pid": Int(pid), "name": procName, "bundleId": bid as String,
                    "audioActive": consuming != 0, "playing": playing != 0, "recording": recording != 0,
                    "isApp": isApp as NSNumber,
                    "bundle": (runningApp?.bundleURL?.path ?? "") as String,
                    "devices": allUsed.map { Int($0) },
                    "inputDevices": inDevs.map { Int($0) },
                    "outputDevices": outDevs.map { Int($0) },
                    "inputDeviceInfo": inInfo,
                    "outputDeviceInfo": outInfo]
        // 归责宿主：respPid 有效、异于自身、且宿主是真 .app → 附 host 三元组，
        // JS 侧 mergeHelperApps 据此把 helper 行并入宿主应用行（名称/图标/tap pid 三统一）
        let respPid = pid > 0 ? responsibility_get_pid_responsible_for_pid(pid) : -1
        if respPid > 0, respPid != pid, let hostApp = NSRunningApplication(processIdentifier: respPid), let hb = hostApp.bundleURL {
            row["hostPid"] = Int(respPid)
            row["hostName"] = hostApp.localizedName ?? hb.deletingPathExtension().lastPathComponent
            row["hostBundle"] = hb.path
        }
        out.append(row)
    }
    return out
}

func runCore() {
    let session = CoreSession()
    coreSessionRef = session
    FileHandle.standardError.write("sc-audio core: ready (JSON lines on stdin/stdout)\n".data(using: .utf8)!)
    // SIGTERM/SIGINT：抢救录音（回填 WAV 头）再退。signal handler 内做文件 IO 不是
    // async-signal-safe —— 经 DispatchSource 转到队列上处理。
    signal(SIGTERM, SIG_IGN)
    signal(SIGINT, SIG_IGN)
    let sigTerm = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
    sigTerm.setEventHandler { session.salvageAllRecordings(); exit(0) }
    sigTerm.resume()
    let sigInt = DispatchSource.makeSignalSource(signal: SIGINT, queue: .global())
    sigInt.setEventHandler { session.salvageAllRecordings(); exit(0) }
    sigInt.resume()
    let mixThread = Thread { session.mixLoop() }
    mixThread.name = "sonicanvas-mix"; mixThread.start()
    let watchThread = Thread { session.watchLoop() }
    watchThread.name = "sonicanvas-watch"; watchThread.start()
    // 原生插件编辑器需要 AppKit 主线程事件循环：有图形会话时 stdin 命令循环挪到
    // 后台线程（控制面仍单线程），主线程跑 NSApp（.accessory = 无 Dock 图标，窗口
    // 照常可见可交互）。无图形会话（SSH/CI/LaunchDaemon）保持旧行为 —— 主线程直接
    // 跑命令循环，plugin.gui.open 明确报错。
    // 插件实例日志此前无人接收（setLogSink 无调用方）—— 实例化失败原因等全部丢失。
    // 桥到 stderr（daemon 侧 [audio-core] 前缀）+ 事件流（GUI 最近事件可见）。
    PluginInstanceCache.shared.setLogSink { msg in
        FileHandle.standardError.write("[plugin] \(msg)\n".data(using: .utf8)!)
        coreSessionRef?.emit(["event": "log", "data": ["msg": msg]])
    }
    session.wireMidiEvents() // MIDI 热插拔通知（有无图形会话都工作）
    if CGSessionCopyCurrentDictionary() != nil {
        pluginGuiAvailable = true
        session.wirePluginGuiEvents()
        let stdinThread = Thread { coreStdinLoop(session) }
        stdinThread.name = "sonicanvas-stdin"; stdinThread.start()
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        app.run()
    } else {
        coreStdinLoop(session)
    }
}

/// stdin line loop (POSIX blocking read: 0 = EOF)。命令全部在本线程串行处理（控制面单线程）。
private func coreStdinLoop(_ session: CoreSession) {
    let buf = UnsafeMutablePointer<UInt8>.allocate(capacity: 65536)
    defer { buf.deallocate() }
    var buffer = Data()
    while true {
        let n = read(0, buf, 65536)
        if n < 0 {
            if errno == EINTR { continue }
            break
        }
        if n == 0 { session.salvageAllRecordings(); exit(0) } // stdin closed: controlling daemon is gone
        buffer.append(buf, count: n)
        while let nl = buffer.firstIndex(of: 0x0A) {
            let lineData = buffer[buffer.startIndex..<nl]
            buffer = Data(buffer[buffer.index(after: nl)...])
            if let line = String(data: lineData, encoding: .utf8),
               let req = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any] {
                session.handle(req)
            }
        }
    }
    session.salvageAllRecordings()
    exit(0) // read 硬错误：与 EOF 同语义收场（GUI 模式下本循环在子线程，不能靠函数返回退出进程）
}

/// graph-selftest — 无 CoreAudio 的进程内图执行：stdin 读 mix.set 格式的图
/// （源节点可用 "tone":{freq,amp} 内联音频），跑 N 拍后输出各节点 RMS。
/// 供测试验证真实 Swift DSP（混音求和、biquad、静音、连线语义）。
func runGraphSelftest() {
    let stdinData = FileHandle.standardInput.readDataToEndOfFile()
    guard let obj = (try? JSONSerialization.jsonObject(with: stdinData)) as? [String: Any] else {
        die("sc-audio: graph-selftest expects a JSON graph on stdin")
    }
    let session = CoreSession()
    coreSessionRef = session
    var params = obj
    var nodes = (params["nodes"] as? [[String: Any]]) ?? []
    for i in nodes.indices {
        guard nodes[i]["kind"] as? String == "source" else { continue }
        let key = (nodes[i]["key"] as? String) ?? "src\(i)"
        let ch = max(1, min((nodes[i]["channels"] as? NSNumber)?.intValue ?? 2, 64))
        let toneCfg = (nodes[i]["tone"] as? [String: Any]) ?? ["freq": 440, "amp": 0.5]
        let src = CoreSource(key: key, kind: "tone", channels: ch)
        src.toneFreq = (toneCfg["freq"] as? NSNumber)?.doubleValue ?? 440
        src.toneAmp = (toneCfg["amp"] as? NSNumber)?.floatValue ?? 0.5
        session.attachSelftestSource(src)
        nodes[i]["source"] = key
    }
    params["nodes"] = nodes
    if getenv("WW_CLAP_DEBUG") != nil { FileHandle.standardError.write("[gs] applying graph\n".data(using: .utf8)!) }
    _ = session.applyGraphParams(params)
    if getenv("WW_CLAP_DEBUG") != nil { FileHandle.standardError.write("[gs] graph applied\n".data(using: .utf8)!) }
    let ticks = max(1, (obj["ticks"] as? NSNumber)?.intValue ?? 100)
    let frames = max(1, (obj["frames"] as? NSNumber)?.intValue ?? 480)
    // pace：按真实音频节奏跑（每拍 sleep frames/48 ms）。分离器这类带 worker + 延迟线的
    // 处理器以墙钟为界 —— 不 pace 的全速快跑会让读端永远跑在算端前（全是伪饥饿）。
    let pace = obj["pace"] as? Bool == true
    let paceUs = useconds_t(Double(frames) / 48000.0 * 1e6)
    for t in 0..<ticks {
        session.driveMix(frames: frames)
        if pace { usleep(paceUs) }
        if t == 0 && getenv("WW_CLAP_DEBUG") != nil { FileHandle.standardError.write("[gs] first tick done\n".data(using: .utf8)!) }
    }
    // reapply：同一张图再 mix.set 一次（模拟拖参数滑杆触发的重编译），继续跑几拍。
    // 配合输出的 pluginInstancesCreated 断言插件实例被采纳复用而非重建 ——
    // AU 身份串曾两处生成不一致（"au|#…" vs "au|…"），缓存命中恒 false，每次调参
    // 都重建实例、混响尾清零（audit P3 的回归测试钩子）。
    if obj["reapply"] as? Bool == true {
        _ = session.applyGraphParams(params)
        for _ in 0..<10 { session.driveMix(frames: frames); if pace { usleep(paceUs) } }
    }
    var snap = session.meterSnapshot()
    snap["pluginInstancesCreated"] = PluginInstanceCache.shared.created
    if let out = try? JSONSerialization.data(withJSONObject: snap) {
        FileHandle.standardOutput.write(out)
    }
    SprimeEngineCache.shared.shutdownAll()   // 先关引擎再 exit：ggml 静态析构断言无残留 rset
    exit(0)
}

var coreSessionRef: CoreSession?

/* --------------------------- process tap capture --------------------------- */

/* ------------------- TCC System Audio Recording SPI (AudioCap port) ------------------- */

typealias TCCPreflightFunc = @convention(c) (CFString, CFDictionary?) -> Int

private var tccHandle: UnsafeMutableRawPointer? = {
    dlopen("/System/Library/PrivateFrameworks/TCC.framework/Versions/A/TCC", RTLD_NOW)
}()

func tccPreflightAudioCapture() -> Int {
    guard let handle = tccHandle, let sym = dlsym(handle, "TCCAccessPreflight") else { return -1 }
    let fn = unsafeBitCast(sym, to: TCCPreflightFunc.self)
    return fn("kTCCServiceAudioCapture" as CFString, nil) // 1 = denied, 0 = authorized, other = unknown
}

/* kTCCServiceAudioCapture 不允许 TCCAccessRequest 主动弹窗（tccd 静默忽略，实测 macOS 15）——
   唯一能触发系统弹窗的方式是实际创建一个 process tap（Apple 的设计，WWDC23 Core Audio taps）。
   流程：把自己变成 HAL 客户端（输出单元 initialize，无需 IO）→ tap 自身进程 → 轮询 preflight
   等用户应答（弹窗由系统弹出）→ 销毁 tap。 */
/// TCC 权限状态（不弹窗）：麦克风（AVFoundation）+ 系统音频录制（TCC SPI preflight）。
/// CLI `perm-status` 与常驻核 `core.perms` 共用 —— 核内查询零子进程。
func permStatusDict() -> [String: String] {
    let micMap: [AVAuthorizationStatus: String] = [
        .authorized: "authorized", .denied: "denied",
        .restricted: "restricted", .notDetermined: "notDetermined",
    ]
    let tapStatus: String
    switch tccPreflightAudioCapture() {
    case 0: tapStatus = "authorized"
    case 1: tapStatus = "denied"
    default: tapStatus = "notDetermined" // TCC 未决（首次请求会弹窗）
    }
    return [
        "mic": micMap[AVCaptureDevice.authorizationStatus(for: .audio)] ?? "unknown",
        "audioCapture": tapStatus,
    ]
}

func requestTapPermissionViaTapCreation(timeout: TimeInterval = 600) -> Bool {
    guard #available(macOS 14.2, *) else {
        FileHandle.standardError.write("sc-audio: process taps require macOS 14.2+\n".data(using: .utf8)!)
        return false
    }
    // 0. 已决状态直接返回
    let pre = tccPreflightAudioCapture()
    if pre == 0 { return true }
    if pre == 1 { return false }

    // 1. 自身进程先尝试注册为 HAL 客户端（initialize 一个输出单元即可，不启 IO）
    var bootUnit: AudioComponentInstance?
    if (try? tapProcessObjectID(forPID: getpid())) == nil {
        var desc = AudioComponentDescription(
            componentType: kAudioUnitType_Output, componentSubType: kAudioUnitSubType_DefaultOutput,
            componentManufacturer: kAudioUnitManufacturer_Apple, componentFlags: 0, componentFlagsMask: 0)
        if let comp = AudioComponentFindNext(nil, &desc) {
            var unit: AudioComponentInstance?
            if AudioComponentInstanceNew(comp, &unit) == noErr, let u = unit {
                bootUnit = u
                _ = AudioUnitInitialize(u)
            }
        }
    }

    // 2. 解析 tap 目标：优先自身（零副作用），否则进程表中任取一个（unmuted，仅拿副本）
    var targetErr = "no audio process found"
    var createdTap = AudioObjectID(kAudioObjectUnknown)
    if let selfObj = try? tapProcessObjectID(forPID: getpid()) {
        let td = CATapDescription(stereoMixdownOfProcesses: [selfObj])
        td.uuid = UUID()
        td.muteBehavior = .unmuted
        let err = AudioHardwareCreateProcessTap(td, &createdTap)
        if err != noErr || createdTap == kAudioObjectUnknown {
            targetErr = "AudioHardwareCreateProcessTap(self) failed (\(err))"
            createdTap = kAudioObjectUnknown
        }
    }
    if createdTap == kAudioObjectUnknown {
        // 退路：tap 任一 HAL 进程
        var listAddr = tapPropAddr(kAudioHardwarePropertyProcessObjectList)
        var size: UInt32 = 0
        if AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &listAddr, 0, nil, &size) == noErr, size > 0 {
            let count = Int(size) / MemoryLayout<AudioObjectID>.size
            var ids = [AudioObjectID](repeating: 0, count: count)
            if AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &listAddr, 0, nil, &size, &ids) == noErr {
                for id in ids {
                    let td = CATapDescription(stereoMixdownOfProcesses: [id])
                    td.uuid = UUID()
                    td.muteBehavior = .unmuted
                    var t = AudioObjectID(kAudioObjectUnknown)
                    if AudioHardwareCreateProcessTap(td, &t) == noErr, t != kAudioObjectUnknown {
                        createdTap = t
                        break
                    }
                }
            }
        }
    }
    if createdTap == kAudioObjectUnknown {
        // tap 创建本身被拒 = 权限被拒
        FileHandle.standardError.write("sc-audio: 无法创建触发 tap（\(targetErr)）— preflight=\(tccPreflightAudioCapture())\n".data(using: .utf8)!)
        if let u = bootUnit { AudioComponentInstanceDispose(u) }
        return tccPreflightAudioCapture() == 0
    }

    // 3. 激活 tap（关键）：包进 auto-start 私有聚合设备 —— 未激活的"哑 tap"不触发 TCC 检查，
    //    系统不会弹窗（与常驻核/一次性 tap 命令同一管线）。
    var aggID = AudioObjectID(kAudioObjectUnknown)
    if let master = tapDefaultOutputUID() {
        let aggDesc: [String: Any] = [
            kAudioAggregateDeviceNameKey: "sonicanvas perm probe",
            kAudioAggregateDeviceUIDKey: "sonicanvas.permprobe." + UUID().uuidString,
            kAudioAggregateDeviceIsPrivateKey: true,
            kAudioAggregateDeviceIsStackedKey: false,
            kAudioAggregateDeviceTapAutoStartKey: true,
        ]
        if AudioHardwareCreateAggregateDevice(aggDesc as CFDictionary, &aggID) == noErr {
            _ = tapSetCFArrayProperty(aggID, kAudioAggregateDevicePropertyFullSubDeviceList, [master])
            var uidCF: CFString = "" as CFString
            var usz = UInt32(MemoryLayout<CFString>.size)
            var uidAddr = tapPropAddr(kAudioTapPropertyUID)
            var tapUID = ""
            if withUnsafeMutablePointer(to: &uidCF, { AudioObjectGetPropertyData(createdTap, &uidAddr, 0, nil, &usz, $0) }) == noErr {
                tapUID = uidCF as String
            }
            let attach = tapUID.isEmpty ? -1 : tapSetCFArrayProperty(aggID, kAudioAggregateDevicePropertyTapList, [tapUID])
            if attach != noErr {
                FileHandle.standardError.write("sc-audio: 激活聚合附加 tap 失败（\(attach)）\n".data(using: .utf8)!)
            }
        } else {
            FileHandle.standardError.write("sc-audio: 创建激活聚合失败\n".data(using: .utf8)!)
        }
    }

    // 4. 在聚合上启动 IOProc 持续读取 tap 数据 —— 没有消费者的 tap 会被 coreaudiod
    //    当空闲回收，权限弹窗随之数秒内消失（实测）；跑起 IO 弹窗才能持续等用户点击。
    if aggID != kAudioObjectUnknown {
        var ioProc: AudioDeviceIOProcID?
        let ioCallback: AudioDeviceIOProc = { _, _, _, _, _, _, _ in noErr }
        if AudioDeviceCreateIOProcID(aggID, ioCallback, nil, &ioProc) == noErr {
            if AudioDeviceStart(aggID, ioProc) == noErr {
                permsIOProc = ioProc
                permsAggID = aggID
            } else if let p = ioProc {
                AudioDeviceDestroyIOProcID(aggID, p)
            }
        }
    }

    // 5. 弹窗已出现：轮询 preflight 等用户应答（保持 run loop 活跃供 TCC 回调）
    FileHandle.standardError.write("sc-audio: 已请求系统音频录制权限 —— 若见弹窗请点「允许」…\n".data(using: .utf8)!)
    let deadline = Date().addingTimeInterval(timeout)
    var result = false
    while Date() < deadline {
        RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.3))
        let s = tccPreflightAudioCapture()
        if s == 0 { result = true; break }
        if s == 1 { result = false; break }
    }
    // 6. 清理：停 IO、聚合、tap 与引导用输出单元
    if let p = permsIOProc, permsAggID != kAudioObjectUnknown {
        AudioDeviceStop(permsAggID, p)
        AudioDeviceDestroyIOProcID(permsAggID, p)
    }
    if aggID != kAudioObjectUnknown { AudioHardwareDestroyAggregateDevice(aggID) }
    if createdTap != kAudioObjectUnknown { AudioHardwareDestroyProcessTap(createdTap) }
    if let u = bootUnit { AudioComponentInstanceDispose(u) }
    return result
}

private var permsIOProc: AudioDeviceIOProcID?
private var permsAggID = AudioObjectID(kAudioObjectUnknown)

func tapPropAddr(_ sel: AudioObjectPropertySelector) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress(mSelector: sel, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
}

// macOS 15 SDK 才导出的进程输入/输出运行标志（'piri'/'piro'）；
// 手工声明四字符码，老 SDK 也能编译；运行时不支持时 GetPropertyData 失败回退 IsRunning。
let kProcIsRunningInput: AudioObjectPropertySelector = AudioObjectPropertySelector(bitPattern: 0x70697269)  // 'piri'
let kProcIsRunningOutput: AudioObjectPropertySelector = AudioObjectPropertySelector(bitPattern: 0x7069726F) // 'piro'

func tapProcessObjectID(forPID pid: Int32) throws -> AudioObjectID {
    var addr = tapPropAddr(kAudioHardwarePropertyProcessObjectList)
    var size: UInt32 = 0
    _ = AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size)
    let count = Int(size) / MemoryLayout<AudioObjectID>.size
    guard count > 0 else { throw NSError(domain: "sc-audio", code: 1) }
    var ids = [AudioObjectID](repeating: 0, count: count)
    _ = AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &ids)
    for id in ids {
        var pidAddr = tapPropAddr(kAudioProcessPropertyPID)
        var p: Int32 = 0
        var sz = UInt32(MemoryLayout<Int32>.size)
        if AudioObjectGetPropertyData(id, &pidAddr, 0, nil, &sz, &p) == noErr, p == pid {
            return id
        }
       }
    throw NSError(domain: "sc-audio", code: 2)
}

func tapDefaultOutputUID() -> String? {
    var addr = tapPropAddr(kAudioHardwarePropertyDefaultOutputDevice)
    var devID: AudioObjectID = kAudioObjectUnknown
    var sz = UInt32(MemoryLayout<AudioObjectID>.size)
    guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &sz, &devID) == noErr,
          devID != kAudioObjectUnknown else { return nil }
    var uaddr = tapPropAddr(kAudioDevicePropertyDeviceUID)
    var uid: CFString = "" as CFString
    var usz = UInt32(MemoryLayout<CFString>.size)
    let ok = withUnsafeMutablePointer(to: &uid) { AudioObjectGetPropertyData(devID, &uaddr, 0, nil, &usz, $0) }
    return ok == noErr ? (uid as String) : nil
}

@discardableResult
func tapSetCFArrayProperty(_ id: AudioObjectID, _ selector: AudioObjectPropertySelector, _ values: [String]) -> OSStatus {
    var arr: CFArray? = values as CFArray
    var addr = tapPropAddr(selector)
    return withUnsafeMutablePointer(to: &arr) { ptr in
        AudioObjectSetPropertyData(id, &addr, 0, nil, UInt32(MemoryLayout<CFArray?>.size), ptr)
    }
}

let tapAlignUp = { (v: Int, a: Int) in (v + a - 1) & ~(a - 1) }
let tapBuffersOffset = tapAlignUp(MemoryLayout<UInt32>.size, MemoryLayout<AudioBuffer>.alignment)

let tapIOProc: @convention(c) (
    UInt32, UnsafePointer<AudioTimeStamp>, UnsafePointer<AudioBufferList>,
    UnsafePointer<AudioTimeStamp>, UnsafeMutablePointer<AudioBufferList>, UnsafePointer<AudioTimeStamp>, UnsafeMutableRawPointer?
) -> OSStatus = { _, _, inInputData, _, _, _, _ in
    let input = inInputData
    let nBuffers = Int(input.pointee.mNumberBuffers)
    guard nBuffers > 0 else { return noErr }
    let buffers = UnsafeRawPointer(input).advanced(by: tapBuffersOffset).assumingMemoryBound(to: AudioBuffer.self)

    func writeAll(_ ptr: UnsafePointer<UInt8>, _ count: Int) {
        var written = 0
        while written < count {
            let n = write(1, ptr + written, count - written)
            if n <= 0 { exit(3) }
            written += n
        }
    }

    if nBuffers == 1 {
        // interleaved mixdown: passthrough
        let b = buffers[0]
        if let data = b.mData, b.mDataByteSize > 0 {
            let p8 = UnsafeRawPointer(data).assumingMemoryBound(to: UInt8.self)
            writeAll(p8, Int(b.mDataByteSize))
        }
    } else {
        // non-interleaved: interleave channel buffers into a scratch frame buffer
        let channels = nBuffers
        let frames = (0..<channels).map { Int(buffers[$0].mDataByteSize) / MemoryLayout<Float32>.size }.min() ?? 0
        guard frames > 0 else { return noErr }
        var scratch = [Float32](repeating: 0, count: frames * channels)
        for c in 0..<channels {
            guard let data = buffers[c].mData else { continue }
            let p = UnsafeRawPointer(data).assumingMemoryBound(to: Float32.self)
            for f in 0..<frames { scratch[f * channels + c] = p[f] }
        }
        scratch.withUnsafeBufferPointer { bp in
            let p8 = UnsafeRawPointer(bp.baseAddress!).assumingMemoryBound(to: UInt8.self)
            writeAll(p8, frames * channels * 4)
        }
    }
    tapCallbackCount += 1
    if tapCallbackCount % 100 == 1 {
        FileHandle.standardError.write("sc-audio: ioproc callbacks=\(tapCallbackCount)\n".data(using: .utf8)!)
    }
    return noErr
}

var tapCallbackCount: Int64 = 0
var tapInRate: Float64 = 48000
var tapOutRate: Float64 = 48000
var tapResampleActive = false

// Cross-block resampler state: last input frame + fractional read position.
final class TapResampler: @unchecked Sendable {
    var lastFrame: [Float32] = []
    var pos: Double = 0 // absolute position within the (virtual) continuous input stream
    var consumed: Double = 0 // input frames consumed so far (integer boundary bookkeeping)
    var outBuf: [Float32] = [] // process 输出复用缓冲（仅本源 IO 线程写/读；只增不缩）
    let lock = UnfairLock() // 采集实时线程 vs watchLoop setServoScale：短持 + 优先级捐赠
    //	时钟漂移伺服：watchLoop 按 ring 水位微调（1±200ppm），乘在 step 上。
    //	一旦偏离过 1.0 就保持 engaged —— 48k 源的旁路直通与重采样之间来回切换会因
    //	相位簿记重置产生咔哒；engaged 后即使回到 1.0（step 恒 1、frac 恒定）数值上也
    //	等于直通，且相位连续。
    private var servoScale: Double = 1.0
    private var engaged = false

    func setServoScale(_ s: Double) {
        lock.lock()
        servoScale = s
        if s != 1.0 { engaged = true }
        lock.unlock()
    }

    /// 源回调据此决定是否走重采样：非 48k 恒走；48k 源在伺服首次介入后粘住。
    func shouldRun(inRate: Float64, outRate: Float64) -> Bool {
        if abs(inRate - outRate) > 0.5 { return true }
        lock.lock(); let e = engaged; lock.unlock()
        return e
    }

    func reset(channels: Int) {
        lock.lock(); lastFrame = [Float32](repeating: 0, count: channels); pos = 0; consumed = 0; lock.unlock()
    }

    /// Seamless linear-interpolation resample; keeps phase continuity across calls.
    /// 输出写入复用的 outBuf，返回实际帧数（调用方按帧数取用，缓冲可能偏大）——
    /// 旧版每回调新建返回数组（实时线程每回调一次 malloc）；input 允许比
    /// frames×channels 大（调用方传复用缓冲），只读前 frames 帧。
    func process(_ input: [Float32], frames: Int, channels: Int, fromRate: Float64, toRate: Float64) -> Int {
        lock.lock(); defer { lock.unlock() }
        if lastFrame.count != channels { lastFrame = [Float32](repeating: 0, count: channels); pos = consumed }
        // virtual stream: [lastFrame] ++ input ; read positions pos..pos+step*...
        let step = (fromRate / toRate) * servoScale
        let base = consumed // position of input[0] in the virtual stream
        let end = base + Double(frames) - 1.0 // last available virtual index
        let outFrames = pos < end ? Int(ceil((end - pos) / step)) : 0
        if outBuf.count < outFrames * channels { outBuf = [Float32](repeating: 0, count: outFrames * channels) }
        var read = pos
        var w = 0
        if outFrames > 0 {
            input.withUnsafeBufferPointer { ip in
                lastFrame.withUnsafeBufferPointer { lp in
                    outBuf.withUnsafeMutableBufferPointer { op in
                        while read < end && w < outFrames {
                            let idx = read - base
                            let i0 = Int(floor(idx))
                            let frac = Float32(idx - Double(i0))
                            if i0 < 0 {
                                for c in 0..<channels {
                                    let a = lp[c], b = ip[c]
                                    op[w * channels + c] = a + (b - a) * frac
                                }
                            } else {
                                let hasNext = (i0 + 1) < frames
                                for c in 0..<channels {
                                    let a = ip[i0 * channels + c]
                                    let b = hasNext ? ip[(i0 + 1) * channels + c] : a
                                    op[w * channels + c] = a + (b - a) * frac
                                }
                            }
                            w += 1
                            read += step
                        }
                    }
                }
            }
        }
        // retain the final input frame and advance bookkeeping
        if frames > 0 {
            for c in 0..<channels { lastFrame[c] = input[(frames - 1) * channels + c] }
        }
        consumed += Double(frames)
        pos = read
        return w
    }
}

/// 非主输出的取流端微重采样：主输出时钟推图（push 定速），非主输出按自己的设备时钟
/// pop —— 晶振差 30–100ppm 是常态，没有补偿时慢端每秒欠载补零一两次（连续音乐上
/// 每秒一次细咔哒）、快端延迟单调涨满整个 ring。watchLoop 按 ring 水位设 scale
///（1±200ppm），本类在 pop 时做保相位的线性插值，把消费速率对齐到设备时钟。
final class PopResampler: @unchecked Sendable {
    private let lock = UnfairLock() // 非主输出的渲染回调 vs watchLoop setScale：短持 + 优先级捐赠
    private var scale = 1.0 // input frames consumed per output frame
    private var engaged = false // 与 TapResampler 同理：介入后粘住，避免直通↔插值切换的相位跳变
    private var inited = false
    private var phase = 0.0 // [0,1) 位于 prev 与 cur 两输入帧之间
    private var prev: [Float32] = []
    private var cur: [Float32] = []
    private var scratch: [Float32] = []

    func setScale(_ s: Double) {
        lock.lock()
        scale = s
        if s != 1.0 { engaged = true }
        lock.unlock()
    }

    /// 已介入时从 ring 弹出并重采样恰好 frames 帧到 out，返回 true；未介入返回 false
    ///（调用方走原始直通 pop）。ring 不足由 FrameRing.pop 补零（欠载语义不变）。
    func popResampled(from ring: FrameRing, into out: UnsafeMutablePointer<Float32>, frames: Int, channels: Int) -> Bool {
        lock.lock()
        if !engaged { lock.unlock(); return false }
        let r = scale
        if !inited || prev.count != channels {
            prev = [Float32](repeating: 0, count: channels)
            cur = [Float32](repeating: 0, count: channels)
            phase = 0
            inited = true
            ring.pop(into: &cur, frames: 1)
        }
        // 本次总共前进的输入帧数：floor(phase + frames*r) —— 结束相位回落到 [0,1)
        let advances = max(0, Int(floor(phase + Double(frames) * r)))
        if scratch.count < advances * channels { scratch = [Float32](repeating: 0, count: advances * channels) }
        if advances > 0 {
            scratch.withUnsafeMutableBufferPointer { sp in ring.pop(into: sp.baseAddress!, frames: advances) }
        }
        var next = 0
        scratch.withUnsafeBufferPointer { sp in
            for f in 0..<frames {
                let fr = Float32(phase)
                for c in 0..<channels { out[f * channels + c] = prev[c] + (cur[c] - prev[c]) * fr }
                phase += r
                while phase >= 1.0 {
                    phase -= 1.0
                    for c in 0..<channels {
                        prev[c] = cur[c]
                        cur[c] = next < advances ? sp[next * channels + c] : cur[c]
                    }
                    next += 1
                }
            }
        }
        lock.unlock()
        return true
    }
}
let tapResampler = TapResampler()

func runProcessTap(pid: Int32, muteOriginal: Bool = true) {
    guard #available(macOS 14.2, *) else { die("sc-audio: process taps require macOS 14.2+") }
    // 1. resolve the pid in Core Audio's process list
    let procID: AudioObjectID
    do {
        procID = try tapProcessObjectID(forPID: pid)
    } catch {
        die("sc-audio: process \(pid) not found in Core Audio process list (is it playing audio?)")
    }

    // 2. create the tap (TCC-gated) — stereo mixdown, private, unmuted
    let desc = CATapDescription(stereoMixdownOfProcesses: [procID])
    desc.uuid = UUID()
    // mutedWhenTapped: the app's own output is silenced while we tap it, so the
    // routed copy doesn't overlap with the original (comb-filter harshness)
    desc.muteBehavior = muteOriginal ? .mutedWhenTapped : .unmuted
    var newTap = AudioObjectID(kAudioObjectUnknown)
    let tapErr = AudioHardwareCreateProcessTap(desc, &newTap)
    guard tapErr == noErr, newTap != kAudioObjectUnknown else {
        let perm = tccPreflightAudioCapture()
        die("sc-audio: AudioHardwareCreateProcessTap failed (\(tapErr))" + (perm == 1 ? " — System Audio Recording 权限被拒绝（系统设置 → 隐私与安全性）" : perm == 0 ? "" : " — 可用 `sc-audio tap-permission` 请求授权"))
    }

    // 3. read format + UID (the tap's native rate drives on-the-fly resampling)
    var fmtAddr = tapPropAddr(kAudioTapPropertyFormat)
    var asbd = AudioStreamBasicDescription()
    var fsz = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
    _ = AudioObjectGetPropertyData(newTap, &fmtAddr, 0, nil, &fsz, &asbd)
    if asbd.mSampleRate > 0 { tapInRate = asbd.mSampleRate }
    tapResampleActive = abs(tapInRate - tapOutRate) > 0.5
    if tapResampleActive { tapResampler.reset(channels: max(1, Int(asbd.mChannelsPerFrame))) }
    var uidAddr = tapPropAddr(kAudioTapPropertyUID)
    var uidCF: CFString = "" as CFString
    var usz = UInt32(MemoryLayout<CFString>.size)
    _ = withUnsafeMutablePointer(to: &uidCF) { AudioObjectGetPropertyData(newTap, &uidAddr, 0, nil, &usz, $0) }
    let tapUID = uidCF as String
    FileHandle.standardError.write("sc-audio: tap pid=\(pid) ch=\(asbd.mChannelsPerFrame) sr=\(asbd.mSampleRate) -> out=\(tapOutRate)\(tapResampleActive ? " (resampling)" : "") muteSrc=\(muteOriginal)\n".data(using: .utf8)!)

    // 4. private aggregate device, built empty first then configured via properties
    //    (inline sub-device dictionaries yield an aggregate with no streams — see weave's
    //     TapSource notes; property-setting is the reliable path for CLI processes)
    guard let master = tapDefaultOutputUID() else {
        AudioHardwareDestroyProcessTap(newTap)
        die("sc-audio: no default output device for aggregate master")
    }
    let aggDesc: [String: Any] = [
        kAudioAggregateDeviceNameKey: "sonicanvas app tap",
        kAudioAggregateDeviceUIDKey: "sonicanvas.tap." + UUID().uuidString,
        kAudioAggregateDeviceIsPrivateKey: true,
        kAudioAggregateDeviceIsStackedKey: false,
        kAudioAggregateDeviceTapAutoStartKey: true,
    ]
    var aggID = AudioObjectID(kAudioObjectUnknown)
    let aggErr = AudioHardwareCreateAggregateDevice(aggDesc as CFDictionary, &aggID)
    guard aggErr == noErr else {
        AudioHardwareDestroyProcessTap(newTap)
        die("sc-audio: create aggregate failed (\(aggErr))")
    }
    _ = tapSetCFArrayProperty(aggID, kAudioAggregateDevicePropertyFullSubDeviceList, [master])
    // prefer the tap's actual UID as exposed by the HAL
    var uidAddr2 = tapPropAddr(kAudioTapPropertyUID)
    var uidCF2: CFString = "" as CFString
    var usz2 = UInt32(MemoryLayout<CFString>.size)
    var effectiveTapUID = tapUID
    if withUnsafeMutablePointer(to: &uidCF2, { AudioObjectGetPropertyData(newTap, &uidAddr2, 0, nil, &usz2, $0) }) == noErr {
        let readBack = uidCF2 as String
        if !readBack.isEmpty { effectiveTapUID = readBack }
    }
    let tapStatus = tapSetCFArrayProperty(aggID, kAudioAggregateDevicePropertyTapList, [effectiveTapUID])
    guard tapStatus == noErr else {
        AudioHardwareDestroyAggregateDevice(aggID)
        AudioHardwareDestroyProcessTap(newTap)
        die("sc-audio: attach tap to aggregate failed (\(tapStatus))")
    }

    // 5. wait for the aggregate to expose input streams
    var streamsAddr = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyStreams, mScope: kAudioObjectPropertyScopeInput, mElement: kAudioObjectPropertyElementMain)
    var ready = false
    for _ in 0..<100 {
        var sz: UInt32 = 0
        _ = AudioObjectGetPropertyDataSize(aggID, &streamsAddr, 0, nil, &sz)
        if Int(sz) / MemoryLayout<AudioObjectID>.size > 0 { ready = true; break }
        Thread.sleep(forTimeInterval: 0.05)
    }
    guard ready else {
        AudioHardwareDestroyAggregateDevice(aggID)
        AudioHardwareDestroyProcessTap(newTap)
        die("sc-audio: aggregate never exposed input streams")
    }

    // 6. run the IOProc; captured app audio flows to stdout
    var ioProc: AudioDeviceIOProcID?
    let cErr = AudioDeviceCreateIOProcID(aggID, tapIOProc, nil, &ioProc)
    guard cErr == noErr, let proc = ioProc else {
        AudioHardwareDestroyAggregateDevice(aggID)
        AudioHardwareDestroyProcessTap(newTap)
        die("sc-audio: create IOProc failed (\(cErr))")
    }
    let sErr = AudioDeviceStart(aggID, proc)
    guard sErr == noErr else {
        AudioDeviceDestroyIOProcID(aggID, proc)
        AudioHardwareDestroyAggregateDevice(aggID)
        AudioHardwareDestroyProcessTap(newTap)
        die("sc-audio: start failed (\(sErr))")
    }
    FileHandle.standardError.write("sc-audio: capturing app pid \(pid)\n".data(using: .utf8)!)
    signal(SIGINT, SIG_IGN)
    while true { pause() }
}

/* ------------------------- same-process loopback ------------------------- */

var loopUnit: AudioUnit?
var loopPhase: Double = 0
var loopSeen: (frames: Int, nonZero: Int) = (0, 0)

let loopRender: @convention(c) (
    UnsafeMutableRawPointer, UnsafeMutablePointer<AudioUnitRenderActionFlags>, UnsafePointer<AudioTimeStamp>, UInt32, UInt32, UnsafeMutablePointer<AudioBufferList>?
) -> OSStatus = { _, _, _, _, inNumberFrames, ioData in
    guard let ioData else { return noErr }
    let buffers = UnsafeMutableAudioBufferListPointer(ioData)
    for b in buffers {
        if let data = b.mData {
            let floats = data.assumingMemoryBound(to: Float32.self)
            let n = Int(b.mDataByteSize) / 4
            for i in 0..<n {
                loopPhase += (2 * Double.pi * 440) / 48000.0
                floats[i] = Float32(sin(loopPhase) * 0.5)
            }
        }
    }
    return noErr
}

let loopInput: @convention(c) (
    UnsafeMutableRawPointer, UnsafeMutablePointer<AudioUnitRenderActionFlags>, UnsafePointer<AudioTimeStamp>, UInt32, UInt32, UnsafeMutablePointer<AudioBufferList>?
) -> OSStatus = { _, ioActionFlags, inTimeStamp, inBusNumber, inNumberFrames, _ in
    guard let abl = captureABL, let unit = loopUnit else { return noErr }
    abl[0].mBuffers.mDataByteSize = UInt32(captureCapacity)
    let err = AudioUnitRender(unit, ioActionFlags, inTimeStamp, inBusNumber, inNumberFrames, abl)
    if err != noErr { return err }
    let byteSize = Int(abl[0].mBuffers.mDataByteSize)
    if byteSize > 0, let data = abl[0].mBuffers.mData {
        let floats = data.assumingMemoryBound(to: Float32.self)
        let n = byteSize / 4
        var nz = 0
        for i in 0..<n { if floats[i] != 0 { nz += 1 } }
        loopSeen.frames += n
        loopSeen.nonZero += nz
    }
    return noErr
}

func runLoopbackTest(deviceID: AudioDeviceID) {
    allocateCaptureBuffers(channels: 2)
    var desc = AudioComponentDescription(componentType: kAudioUnitType_Output, componentSubType: kAudioUnitSubType_HALOutput, componentManufacturer: kAudioUnitManufacturer_Apple, componentFlags: 0, componentFlagsMask: 0)
    guard let comp = AudioComponentFindNext(nil, &desc) else { die("no HALOutput") }
    var unit: AudioUnit?
    check(AudioComponentInstanceNew(comp, &unit), "instanceNew")
    loopUnit = unit
    var dev = deviceID
    check(AudioUnitSetProperty(unit!, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0, &dev, 4), "set device")
    var enable: UInt32 = 1
    check(AudioUnitSetProperty(unit!, kAudioOutputUnitProperty_EnableIO, kAudioUnitScope_Input, 1, &enable, 4), "enableIO input")
    var fmt = makeFormat(channels: 2, rate: 48000)
    check(AudioUnitSetProperty(unit!, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Output, 0, &fmt, UInt32(MemoryLayout.size(ofValue: fmt))), "out fmt")
    check(AudioUnitSetProperty(unit!, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Output, 1, &fmt, UInt32(MemoryLayout.size(ofValue: fmt))), "in fmt")
    var rc = AURenderCallbackStruct(inputProc: loopRender, inputProcRefCon: nil)
    check(AudioUnitSetProperty(unit!, kAudioUnitProperty_SetRenderCallback, kAudioUnitScope_Input, 0, &rc, UInt32(MemoryLayout.size(ofValue: rc))), "render cb")
    var ic = AURenderCallbackStruct(inputProc: loopInput, inputProcRefCon: nil)
    check(AudioUnitSetProperty(unit!, kAudioOutputUnitProperty_SetInputCallback, kAudioUnitScope_Global, 1, &ic, UInt32(MemoryLayout.size(ofValue: ic))), "input cb")
    check(AudioUnitInitialize(unit!), "init")
    check(AudioOutputUnitStart(unit!), "start")
    FileHandle.standardError.write("sc-audio: loop test running on device \(deviceID)…\n".data(using: .utf8)!)
    for _ in 0..<10 {
        Thread.sleep(forTimeInterval: 1.0)
        FileHandle.standardError.write("sc-audio: input seen frames=\(loopSeen.frames) nonZero=\(loopSeen.nonZero)\n".data(using: .utf8)!)
    }
    AudioOutputUnitStop(unit!)
    exit(0)
}

/* -------------------------------- main -------------------------------- */

@main
enum SonicanvasCli {
    static func main() {
        signal(SIGPIPE, SIG_IGN)
        let args = CommandLine.arguments
        guard args.count >= 2 else { die("usage: sc-audio <list|processes|perm-status|tap|tap-permission|capture|play|check|vol|fmt|default|loop> ...") }
        switch args[1] {
        case "list":
            listDevices()
        case "va":
            // sc-audio va list | add <name> <channels> | setch <uid> <channels> | remove <uid>
            guard args.count >= 3 else { die("usage: sc-audio va <list|add|setch|remove> ...") }
            guard vaDriverDevices() != nil else { die("SonicanvasVirtualAudio driver not installed") }
            switch args[2] {
            case "list":
                if let data = try? JSONSerialization.data(withJSONObject: vaDeviceListFull(), options: [.prettyPrinted]) {
                    print(String(data: data, encoding: .utf8) ?? "[]")
                }
            case "add":
                guard args.count >= 5, let ch = Int(args[4]), ch >= 1, ch <= 64 else { die("usage: sc-audio va add <name> <channels 1..64>") }
                let uid = kVAUIDPrefix + UUID().uuidString + "_UID"
                guard vaDriverApply(["action": "add", "uid": uid, "name": args[3], "channels": ch]) else { die("driver rejected add") }
                guard let found = waitForVADevice(uid: uid, channels: ch) else { die("device did not appear") }
                print("{\"uid\":\"\(uid)\",\"id\":\(found.id),\"channels\":\(ch)}")
            case "setch":
                guard args.count >= 5, let ch = Int(args[4]), ch >= 1, ch <= 64 else { die("usage: sc-audio va setch <uid> <channels>") }
                guard vaDriverApply(["action": "update", "uid": args[3], "channels": ch]) else { die("driver rejected update") }
                guard waitForVADevice(uid: args[3], channels: ch) != nil else { die("device did not reconfigure") }
                print("OK \(args[3]) -> \(ch)ch")
            case "remove":
                guard args.count >= 4 else { die("usage: sc-audio va remove <uid>") }
                guard vaDriverApply(["action": "remove", "uid": args[3]]) else { die("driver rejected remove") }
                guard waitForVADevice(uid: args[3], gone: true) != nil else { die("device still present") }
                print("OK removed \(args[3])")
            default:
                die("usage: sc-audio va <list|add|setch|remove> ...")
            }
        case "capture":
            guard args.count >= 5, let id = UInt32(args[2]), let ch = UInt32(args[3]), let rate = Float64(args[4]) else {
                die("usage: sc-audio capture <deviceId> <channels> <rate>")
            }
            runCapture(deviceID: AudioDeviceID(id), channels: ch, rate: rate)
        case "request-av":
            // Explicit TCC request via AVFoundation — always shows the prompt.
            let sem = DispatchSemaphore(value: 0)
            var granted = false
            AVCaptureDevice.requestAccess(for: .audio) { ok in
                granted = ok
                sem.signal()
            }
            _ = sem.wait(timeout: .now() + 180)
            FileHandle.standardError.write(granted ? "sc-audio: 麦克风权限已授予 ✓\n".data(using: .utf8)!
                                                  : "sc-audio: 麦克风权限被拒绝/超时\n".data(using: .utf8)!)
            try? (granted ? "GRANTED\n" : "DENIED\n").write(toFile: "/tmp/sc-perm-result.txt", atomically: true, encoding: .utf8)
            print(granted ? "GRANTED" : "DENIED")
            exit(granted ? 0 : 1)
        case "request-permission":
            // Keep trying to open the default input device until TCC grants access.
            var addr = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultInputDevice, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
            var defIn = AudioDeviceID(0)
            var sz = UInt32(MemoryLayout<AudioDeviceID>.size)
            _ = AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &sz, &defIn)
            FileHandle.standardError.write("sc-audio: 等待麦克风权限（若见弹窗请点“允许”）…\n".data(using: .utf8)!)
            for attempt in 0..<60 {
                var desc = AudioComponentDescription(componentType: kAudioUnitType_Output, componentSubType: kAudioUnitSubType_HALOutput, componentManufacturer: kAudioUnitManufacturer_Apple, componentFlags: 0, componentFlagsMask: 0)
                guard let comp = AudioComponentFindNext(nil, &desc) else { die("no HALOutput") }
                var unit: AudioUnit?
                check(AudioComponentInstanceNew(comp, &unit), "instanceNew")
                var enable: UInt32 = 1
                _ = AudioUnitSetProperty(unit!, kAudioOutputUnitProperty_EnableIO, kAudioUnitScope_Input, 1, &enable, 4)
                var dev = defIn
                let e = AudioUnitSetProperty(unit!, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0, &dev, 4)
                AudioComponentInstanceDispose(unit!)
                if e == noErr {
                    FileHandle.standardError.write("sc-audio: 麦克风权限已授予 ✓ (attempt \(attempt + 1))\n".data(using: .utf8)!)
                    print("GRANTED")
                    exit(0)
                }
                Thread.sleep(forTimeInterval: 2.0)
            }
            FileHandle.standardError.write("sc-audio: 120 秒内未获得权限\n".data(using: .utf8)!)
            print("DENIED")
            exit(1)
        case "perm-status":
            // 权限状态查询（不弹窗）：麦克风（AVFoundation TCC）+ 系统音频录制（TCC SPI preflight）。
            // 输出 JSON：{"mic":"authorized|denied|restricted|notDetermined","audioCapture":"authorized|denied|notDetermined|unknown"}
            if let data = try? JSONSerialization.data(withJSONObject: permStatusDict()) {
                FileHandle.standardOutput.write(data)
            }
            print()
            exit(0)
        case "tap-permission":
            // Check / request the System Audio Recording TCC permission.
            // 请求 = 创建临时 process tap（唯一能触发系统弹窗的方式；TCCAccessRequest 对本服务静默无效）。
            switch tccPreflightAudioCapture() {
            case 0:
                print("AUTHORIZED")
                FileHandle.standardError.write("sc-audio: System Audio Recording 权限已授予 ✓\n".data(using: .utf8)!)
                exit(0)
            case 1:
                print("DENIED")
                FileHandle.standardError.write("sc-audio: System Audio Recording 权限已被拒绝 — 请到 系统设置 → 隐私与安全性 → 屏幕与系统音频录制 打开开关\n".data(using: .utf8)!)
                exit(1)
            default:
                break
            }
            let ok = requestTapPermissionViaTapCreation()
            print(ok ? "GRANTED" : "DENIED")
            FileHandle.standardError.write((ok ? "sc-audio: 已授权 ✓\n" : "sc-audio: 未授权 ✗（被拒绝或超时）\n").data(using: .utf8)!)
            exit(ok ? 0 : 1)
        case "processes":
            let procList = collectAudioProcesses()
            if let data = try? JSONSerialization.data(withJSONObject: procList) {
                FileHandle.standardOutput.write(data)
            }
        case "core":
            runCore()
        case "graph-selftest":
            runGraphSelftest()
        case "plugin-scan":
            // 多格式插件目录扫描（CLAP/LV2 目录文件 + AU 系统组件；逐条子进程探测，崩溃隔离）：
            // JSON 到 stdout。usage: sc-audio plugin-scan [dir ...]（缺省标准 CLAP/LV2 目录 + ~/.sonicanvas/plugins）
            runPluginScan(dirs: Array(args.count > 2 ? args[2...] : []))
        case "plugin-probe":
            // 单插件探测（被 plugin-scan spawn）：描述符/端口/参数/延迟。
            // usage: sc-audio plugin-probe <path.clap> [--params]
            //        sc-audio plugin-probe --au <type> <subtype> <manuf> [--params]
            //        sc-audio plugin-probe --lv2 <bundle> [uri] [--params]
            guard args.count >= 3 else { die("usage: sc-audio plugin-probe <path.clap> | --au <t> <s> <m> | --lv2 <bundle> [uri]") }
            runPluginProbe(args: Array(args[2...]))
        case "tap":
            // Per-app audio capture via Core Audio Process Taps (macOS 14.2+).
            // usage: sc-audio tap <pid> [channels] [targetRate] [muteSrc 0|1] — f32le at targetRate.
            guard args.count >= 3, let pid = Int32(args[2]) else { die("usage: sc-audio tap <pid>") }
            if args.count >= 5, let r = Float64(args[4]) { tapOutRate = r }
            let muteSrc = args.count >= 6 ? (args[5] == "1" || args[5] == "true") : true
            runProcessTap(pid: pid, muteOriginal: muteSrc)
        case "vol":
            guard args.count >= 3, let id = UInt32(args[2]) else { die("usage: sc-audio vol <deviceId> [0..1]") }
            let devid = AudioDeviceID(id)
            var vol: Float32 = -1
            var addr = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyVolumeScalar, mScope: kAudioObjectPropertyScopeOutput, mElement: kAudioObjectPropertyElementMain)
            var sz = UInt32(MemoryLayout<Float32>.size)
            let e1 = AudioObjectGetPropertyData(devid, &addr, 0, nil, &sz, &vol)
            var volIn: Float32 = -1
            addr.mScope = kAudioObjectPropertyScopeInput
            let e2 = AudioObjectGetPropertyData(devid, &addr, 0, nil, &sz, &volIn)
            var mute: UInt32 = 2
            var maddr = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyMute, mScope: kAudioObjectPropertyScopeOutput, mElement: kAudioObjectPropertyElementMain)
            var msz = UInt32(MemoryLayout<UInt32>.size)
            let e3 = AudioObjectGetPropertyData(devid, &maddr, 0, nil, &msz, &mute)
            var muteIn: UInt32 = 2
            maddr.mScope = kAudioObjectPropertyScopeInput
            let e4 = AudioObjectGetPropertyData(devid, &maddr, 0, nil, &msz, &muteIn)
            print("volume output=\(e1 == noErr ? String(vol) : "n/a (\(e1))") input=\(e2 == noErr ? String(volIn) : "n/a (\(e2))") mute(out)=\(e3 == noErr ? String(mute) : "n/a") mute(in)=\(e4 == noErr ? String(muteIn) : "n/a")")
            if args.count >= 4 {
                let v = Float32(args[3]) ?? 0.8
                var value = v
                addr.mScope = kAudioObjectPropertyScopeOutput
                _ = AudioObjectSetPropertyData(devid, &addr, 0, nil, UInt32(MemoryLayout<Float32>.size), &value)
                addr.mScope = kAudioObjectPropertyScopeInput
                _ = AudioObjectSetPropertyData(devid, &addr, 0, nil, UInt32(MemoryLayout<Float32>.size), &value)
                print("set to \(v)")
            }
        case "default-input":
            var addr = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultInputDevice, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
            if args.count >= 3, let id = UInt32(args[2]) {
                var dev = AudioDeviceID(id)
                check(AudioObjectSetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, UInt32(MemoryLayout<AudioDeviceID>.size), &dev), "set default input")
                print("default input set to \(id)")
            } else {
                var dev = AudioDeviceID(0)
                var sz = UInt32(MemoryLayout<AudioDeviceID>.size)
                check(AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &sz, &dev), "get default input")
                print("default input = \(dev)")
            }
        case "default":
            var addr = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultOutputDevice, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
            if args.count >= 3, let id = UInt32(args[2]) {
                var dev = AudioDeviceID(id)
                check(AudioObjectSetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, UInt32(MemoryLayout<AudioDeviceID>.size), &dev), "set default output")
                print("default output set to \(id)")
            } else {
                var dev = AudioDeviceID(0)
                var sz = UInt32(MemoryLayout<AudioDeviceID>.size)
                check(AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &sz, &dev), "get default output")
                print("default output = \(dev)")
            }
        case "fmt":
            guard args.count >= 3, let id = UInt32(args[2]) else { die("usage: sc-audio fmt <deviceId>") }
            let devid = AudioDeviceID(id)
            var rate: Float64 = 0
            var addr = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyNominalSampleRate, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
            var sz = UInt32(MemoryLayout<Float64>.size)
            let e = AudioObjectGetPropertyData(devid, &addr, 0, nil, &sz, &rate)
            print("nominalRate=\(e == noErr ? String(rate) : "err \(e)")")
            for scopeName in [("input", kAudioObjectPropertyScopeInput), ("output", kAudioObjectPropertyScopeOutput)] {
                var a2 = AudioObjectPropertyAddress(mSelector: kAudioStreamPropertyVirtualFormat, mScope: scopeName.1, mElement: kAudioObjectPropertyElementMain)
                var fmt = AudioStreamBasicDescription()
                var fsz = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
                let e2 = AudioObjectGetPropertyData(devid, &a2, 0, nil, &fsz, &fmt)
                if e2 == noErr {
                    let interleaved = (fmt.mFormatFlags & kLinearPCMFormatFlagIsNonInterleaved) == 0
                    print("\(scopeName.0): rate=\(fmt.mSampleRate) ch=\(fmt.mChannelsPerFrame) bits=\(fmt.mBitsPerChannel) flags=0x\(String(fmt.mFormatFlags, radix: 16)) interleaved=\(interleaved)")
                } else {
                    print("\(scopeName.0): fmt err \(e2)")
                }
            }
        case "loop":
            // same-process duplex test: play a sine to the device and capture it back
            guard args.count >= 3, let id = UInt32(args[2]) else { die("usage: sc-audio loop <deviceId>") }
            runLoopbackTest(deviceID: AudioDeviceID(id))
        case "play":
            guard args.count >= 5, let id = UInt32(args[2]), let ch = UInt32(args[3]), let rate = Float64(args[4]) else {
                die("usage: sc-audio play <deviceId> <channels> <rate>")
            }
            runPlay(deviceID: AudioDeviceID(id), channels: ch, rate: rate)
        default:
            die("unknown mode: \(args[1])")
        }

    }
}
