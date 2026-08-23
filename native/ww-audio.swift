// ww-audio — CoreAudio helper for wavway.
// Modes:
//   ww-audio list
//   ww-audio capture <deviceId> <channels> <rate>     (writes f32le interleaved PCM to stdout)
//   ww-audio play <deviceId> <channels> <rate>        (reads f32le interleaved PCM from stdin)
import Foundation
import CoreAudio
import AudioUnit
import Darwin
import AVFoundation
import AppKit // NSRunningApplication（进程是否为 .app —— collectAudioProcesses 的 isApp 标注）

func die(_ msg: String) -> Never {
    let data = (msg + "\n").data(using: .utf8)!
    FileHandle.standardError.write(data)
    exit(1)
}

func check(_ err: OSStatus, _ what: String) {
    if err != noErr { die("ww-audio: \(what) failed (OSStatus \(err))") }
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


// ===================== Wavway 虚拟声卡驱动控制（HAL 插件自定义属性 'wvcg'） =====================

let kVAPluginBundleID = "audio.wavway.virtualaudio"
let kVAConfigSelector: AudioObjectPropertySelector = 0x77766367 // 'wvcg'
let kVAUIDPrefix = "WavwayVA_"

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

/// 找到 WavwayVirtualAudio 插件对象（按 bundle id 匹配）。找不到 = 驱动未安装。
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
func deviceMuted(_ id: AudioDeviceID, _ scope: AudioObjectPropertyScope) -> Bool? {    var addr = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyMute, mScope: scope, mElement: kAudioObjectPropertyElementMain)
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
    guard let comp = AudioComponentFindNext(nil, &desc) else { die("ww-audio: HALOutput component not found") }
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

    FileHandle.standardError.write("ww-audio: capturing device \(deviceID) \(channels)ch @ \(Int(rate))Hz\n".data(using: .utf8)!)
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
        FileHandle.standardError.write("ww-audio: rendered \(renderedFrames) frames, nonZero=\(nonZeroSamples)\n".data(using: .utf8)!)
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
    guard let comp = AudioComponentFindNext(nil, &desc) else { die("ww-audio: HALOutput component not found") }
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
    FileHandle.standardError.write("ww-audio: playing to device \(deviceID) \(channels)ch @ \(Int(rate))Hz\n".data(using: .utf8)!)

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
 * `ww-audio core` — a single resident process owning every CoreAudio stream.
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
    private let lock = NSLock()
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

    init(key: String, kind: String, channels: Int) {
        self.key = key
        self.kind = kind
        self.channels = channels
        self.ring = FrameRing(channels: channels, capacityFrames: 48000 * 2)
        self.resampler = TapResampler()
    }
}

final class CoreOutput {
    let key: String
    let hwId: AudioDeviceID
    let channels: Int
    let ring: FrameRing
    var unit: AudioUnit?
    var ioProc: AudioDeviceIOProcID?
    var isDriver = false

    init(key: String, hwId: AudioDeviceID, channels: Int) {
        self.key = key
        self.hwId = hwId
        self.channels = channels
        self.ring = FrameRing(channels: channels, capacityFrames: 48000 * 2)
    }
}

final class BiquadState {
    var z1: Float32 = 0
    var z2: Float32 = 0
}

/// mix.set v2 图节点：源（拉取流）/ 处理（mixer·filter·plugin）/ 终端（sink·recorder）。
final class MixNode {
    let key: String
    let kind: String // "source" | "mixer" | "filter" | "plugin" | "virtual" | "sink" | "recorder"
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
    var pluginInst: GraphPluginInstance? // plugin 节点：格式宿主实例（CLAP/AU/LV2；实例缓存所有权的强引用副本）
    var pluginError: String? // 加载失败原因（节点降级直通）
    var edgesIn: [(from: MixNode, fromCh: Int, toCh: Int)] = []

    init(key: String, kind: String, channels: Int, inChannels: Int, gain: Float32, muted: Bool, mono: Bool) {
        self.key = key
        self.kind = kind
        self.channels = channels
        self.inChannels = inChannels
        self.gain = gain
        self.muted = muted
        self.mono = mono
    }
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
    private let ioLock = NSLock()
    private let handle: FileHandle
    private let writer = DispatchQueue(label: "wavway.rec.write")
    private var writeError: String?

    init(key: String, device: String, bus: String, file: String, channels: Int) throws {
        self.key = key; self.device = device; self.bus = bus; self.file = file; self.channels = max(1, channels)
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

    /// writer 队列（或 finish）调用：swap 缓冲 → 转 Int16 LE → 追加写。
    private func flush() {
        ioLock.lock()
        let buf = pending; pending = []
        ioLock.unlock()
        guard !buf.isEmpty else { return }
        var pcm = Data(capacity: buf.count * 2)
        for v in buf {
            let x = max(-1.0, min(1.0, v))
            var s = Int16(x >= 0 ? x * 32767 : x * 32768)
            withUnsafeBytes(of: &s) { pcm.append(contentsOf: $0) }
        }
        do {
            try handle.seekToEnd()
            try handle.write(contentsOf: pcm)
            framesWritten += buf.count / channels
        } catch {
            if writeError == nil { writeError = "\(error)" }
        }
    }

    /// 停止：排空缓冲 → 回填 RIFF/data 长度 → 关闭。返回 (frames, ms, error)。
    func finish() -> (frames: Int, ms: Int, error: String?) {
        writer.sync { self.flush() }
        let dataBytes = UInt32(framesWritten) * UInt32(channels) * 2
        var riff = UInt32(36 + dataBytes).littleEndian
        var data = dataBytes.littleEndian
        do {
            try handle.seek(toOffset: 4); try handle.write(contentsOf: withUnsafeBytes(of: &riff) { Data($0) })
            try handle.seek(toOffset: 40); try handle.write(contentsOf: withUnsafeBytes(of: &data) { Data($0) })
            try handle.close()
        } catch {
            if writeError == nil { writeError = "\(error)" }
        }
        let ms = Int(Date().timeIntervalSince(startedAt) * 1000)
        return (framesWritten, ms, writeError)
    }
}

final class CoreSession: @unchecked Sendable {
    let rate: Float64 = 48000
    var sources: [String: CoreSource] = [:]
    var outputs: [String: CoreOutput] = [:]
    var graph = MixGraph(order: [])
    var records: [String: RecordState] = [:]
    private let lock = NSLock()
    private let emitLock = NSLock()
    private let driveLock = NSLock() // serializes driveMix (primary IOProc + fallback)
    private var running = true
    var scratchPull = [Float32](repeating: 0, count: 4096 * 2)
    var scratchMix = [Float32](repeating: 0, count: 4096 * 2)
    var primaryOutput: CoreOutput?

    // meter accumulators (reset every report window) — in/out 各自按通道累计
    private var meterSources: [String: (sums: [Double], n: Double)] = [:]
    private var meterDevices: [String: (devSums: [Double], outSums: [Double], n: Double)] = [:]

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
                if !ok { emitLock.unlock(); exit(3) } // parent closed the pipe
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
            ])
        case "core.processes":
            // 进程表在核内查询（供 Node 调和 / GUI 轮询 —— 不必另起 ww-audio processes 子进程）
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
            lock.lock(); graph = g; lock.unlock()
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
            let file = params["file"] as? String ?? "/tmp/wavway-rec.wav"
            let ch = (params["channels"] as? NSNumber)?.intValue ?? 2
            lock.lock()
            let existing = records[key] != nil
            if !existing {
                do { records[key] = try RecordState(key: key, device: device, bus: bus, file: file, channels: ch) }
                catch {
                    lock.unlock()
                    respond(id, result: [:], error: "\(error.localizedDescription)")
                    return
                }
            }
            lock.unlock()
            if existing { respond(id, result: [:], error: "recording already active"); return }
            respond(id, result: ["key": key])
        case "record.stop":
            lock.lock()
            guard let key = params["key"] as? String, let rec = records.removeValue(forKey: key) else {
                lock.unlock()
                respond(id, result: [:], error: "no such recording"); return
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
        case "core.perms":
            // TCC 权限状态进程内查询（daemon 经由常驻核零子进程获取；CLI perm-status 同源）
            respond(id, result: permStatusDict())
        case "meters.rate":
            respond(id, result: ["ms": 100])
        case "core.shutdown":
            stopPassiveMeters()
            running = false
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
        var byKey: [String: MixNode] = [:]
        var nodes: [MixNode] = []
        for n in nodesRaw {
            let key: String = n["key"] as? String ?? "?"
            let kind: String = n["kind"] as? String ?? "sink"
            let chNum = (n["channels"] as? NSNumber)?.intValue ?? 2
            let inNum = (n["inChannels"] as? NSNumber)?.intValue ?? 0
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
            // RBJ biquad 系数（Q = 0.707；gain 类型为直通）
            let f0 = min(max(node.filterFreq, 20), 24000)
            let w0 = 2 * Double.pi * f0 / 48000.0
            let cosw0 = cos(w0)
            let alpha = sin(w0) / 2
            if node.filterType == "lowpass" {
                let a0: Double = 1 + alpha
                let b0n: Double = (1 - cosw0) / 2
                let b1n: Double = 1 - cosw0
                node.bq = (Float32(b0n / a0), Float32(b1n / a0), Float32(b0n / a0), Float32(-2 * cosw0 / a0), Float32((1 - alpha) / a0))
            } else if node.filterType == "highpass" {
                let a0: Double = 1 + alpha
                let b0n: Double = (1 + cosw0) / 2
                let b1n: Double = -(1 + cosw0)
                node.bq = (Float32(b0n / a0), Float32(b1n / a0), Float32(b0n / a0), Float32(-2 * cosw0 / a0), Float32((1 - alpha) / a0))
            } else {
                node.bq = (1, 0, 0, 0, 0)
            }
            node.biquads = (0..<node.channels).map { _ in BiquadState() }
            byKey[node.key] = node
            nodes.append(node)
        }
        for e in edgesRaw {
            guard let from = e["from"] as? [String: Any], let to = e["to"] as? [String: Any],
                  let fk = from["node"] as? String, let tk = to["node"] as? String,
                  let fch = (from["ch"] as? NSNumber)?.intValue,
                  let tch = (to["ch"] as? NSNumber)?.intValue,
                  let fn = byKey[fk], let tn = byKey[tk] else { continue }
            tn.edgesIn.append((from: fn, fromCh: fch, toCh: tch))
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
        PluginInstanceCache.shared.reconcile(activeKeys: Set(nodes.filter { $0.kind == "plugin" }.map { $0.key }))
        return MixGraph(order: order)
    }

    /* ---------------- mix thread (10ms) ---------------- */

    // ---- event-driven mixing ----
    // driveMix runs inside the primary output's IOProc: the device clock pulls
    // exactly the frames it needs (no timer thread, no drift, no underrun).
    // A low-frequency fallback thread drives it only while no output exists
    // (record/meters still need progress).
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
    /// 源拉流（source / soundcard 出侧共用）：ring/tone 取 frames 帧 → D 声道交错缓冲。
    /// 计量点在 gain/mono 之前（pull 缓冲）：节点静音只哑化输出，电平条仍反映源信号。
    private func pullSourceBuffer(node: MixNode, src: CoreSource, srcKey: String, frames: Int, D: Int, gain: Float32) -> [Float32] {
        var outBuf = [Float32](repeating: 0, count: frames * D)
        let inSC = src.channels
        if scratchPull.count < frames * inSC { scratchPull = [Float32](repeating: 0, count: frames * inSC) }
        var pull = scratchPull
        pull.withUnsafeMutableBufferPointer { bp in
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
        if node.mono {
            for f in 0..<frames {
                var s: Float32 = 0
                for c in 0..<inSC { s += pull[f * inSC + c] }
                s = s / Float32(inSC) * gain
                for c in 0..<D { outBuf[f * D + c] = s }
            }
        } else {
            let n = min(inSC, D)
            for f in 0..<frames { for c in 0..<n { outBuf[f * D + c] = pull[f * inSC + c] * gain } }
        }
        var prevS = meterSources[srcKey] ?? ([], 0)
        while prevS.sums.count < D { prevS.sums.append(0) }
        let mch = min(inSC, D)
        var cnt = 0.0
        for c in 0..<D {
            var s = 0.0
            if c < mch {
                for f in 0..<frames { let v = Double(pull[f * inSC + c]); s += v * v; cnt += 1 }
            }
            prevS.sums[c] += s
        }
        meterSources[srcKey] = (prevS.sums, prevS.n + cnt)
        return outBuf
    }

    func driveMix(frames: Int) {
        driveLock.lock()
        defer { driveLock.unlock() }
        lock.lock(); let g = graph; lock.unlock()
        var outs: [String: [Float32]] = [:]
        var outsCh: [String: Int] = [:]
        for node in g.order {
            let D = node.channels
            let inCh = node.inChannels
            let gain: Float32 = node.muted ? 0 : node.gain

            // 1) 输入总线：按连线把上游输出声道累加到本节点输入声道
            //    （mixer 的每输入端口音量 inputGains 在求和时应用 —— 缺省 1.0）
            var inBuf = [Float32](repeating: 0, count: frames * max(inCh, 1))
            if inCh > 0 {
                for e in node.edgesIn {
                    guard let up = outs[e.from.key] else { continue }
                    let uc = outsCh[e.from.key] ?? 1
                    guard e.fromCh < uc, e.toCh < inCh else { continue }
                    let uf = up.count / max(uc, 1)
                    let n = min(frames, uf)
                    let g: Float32 = e.toCh < node.inputGains.count ? node.inputGains[e.toCh] : 1
                    if g == 1 {
                        for f in 0..<n { inBuf[f * inCh + e.toCh] += up[f * uc + e.fromCh] }
                    } else {
                        for f in 0..<n { inBuf[f * inCh + e.toCh] += up[f * uc + e.fromCh] * g }
                    }
                }
            }

            // 2) 源节点：从 ring/tone 拉取恰好 frames 帧（欠载补零，时钟前进）
            if node.kind == "source" {
                var outBuf = [Float32](repeating: 0, count: frames * D)
                if let srcKey = node.source {
                    // sources 由控制线程增删（tap 重启/设备增减），音频线程读取必须持锁
                    lock.lock()
                    let src = sources[srcKey]
                    lock.unlock()
                    if let src = src, !src.ended {
                        outBuf = pullSourceBuffer(node: node, src: src, srcKey: srcKey, frames: frames, D: D, gain: gain)
                    }
                }
                outs[node.key] = outBuf
                outsCh[node.key] = D
                accDeviceMeter(node.key, inBuf: nil, inCh: 0, outBuf: outBuf, outCh: D)
                continue
            }

            // 2.5) 双向声卡节点：出侧 = 采集源拉流（与 source 同语义，供下游连线拉取）；
            //      入侧 = 输入总线对齐增益后扇出到播放端点（与 sink 同语义）
            if node.kind == "soundcard" {
                var outBuf = [Float32](repeating: 0, count: frames * D)
                if let srcKey = node.source {
                    lock.lock()
                    let src = sources[srcKey]
                    lock.unlock()
                    if let src = src, !src.ended {
                        outBuf = pullSourceBuffer(node: node, src: src, srcKey: srcKey, frames: frames, D: D, gain: gain)
                    }
                }
                if !node.muted, inCh > 0, let tKey = node.target {
                    var playBuf = [Float32](repeating: 0, count: frames * D)
                    let n = min(inCh, D)
                    for f in 0..<frames { for c in 0..<n { playBuf[f * D + c] = inBuf[f * max(inCh, 1) + c] * gain } }
                    lock.lock()
                    let target = outputs[tKey]
                    lock.unlock()
                    if let target = target { pushToOutput(target, buf: playBuf, ch: D, frames: frames) }
                }
                outs[node.key] = outBuf
                outsCh[node.key] = D
                accDeviceMeter(node.key, inBuf: inCh > 0 ? inBuf : nil, inCh: inCh, outBuf: outBuf, outCh: D)
                continue
            }

            // 3) 处理 / 终端节点
            var outBuf = [Float32]()
            var hasOut = false
            if node.kind == "recorder" {
                // 录音机：输入总线直接落盘（records 由控制线程增删，读取持锁）
                lock.lock()
                let active = records.values.filter { $0.device == node.key }.map { $0 }
                lock.unlock()
                for rec in active { rec.enqueue(inBuf, frames: frames, inCh: inCh) }
            } else if node.kind == "filter" {
                outBuf = [Float32](repeating: 0, count: frames * D)
                let n = min(inCh, D)
                for c in 0..<n {
                    guard c < node.biquads.count else { continue }
                    let st = node.biquads[c]
                    let base = c
                    for f in 0..<frames {
                        let x = inBuf[f * max(inCh, 1) + base] * gain
                        let y = node.bq.b0 * x + st.z1
                        st.z1 = node.bq.b1 * x - node.bq.a1 * y + st.z2
                        st.z2 = node.bq.b2 * x - node.bq.a2 * y
                        outBuf[f * D + c] = y
                    }
                }
                hasOut = true
            } else if node.kind == "plugin" {
                // CLAP 插件：交错 → 平面 → plugin.process → 交错（后增益；失败直通）
                outBuf = [Float32](repeating: 0, count: frames * D)
                if let inst = node.pluginInst {
                    inBuf.withUnsafeBufferPointer { inPtr in
                        outBuf.withUnsafeMutableBufferPointer { outPtr in
                            inst.processBlock(inBuf: inCh > 0 ? inPtr.baseAddress : nil, inCh: inCh,
                                              outBuf: outPtr.baseAddress!, outCh: D, frames: frames, gain: gain)
                        }
                    }
                } else {
                    let n = min(inCh, D)
                    for f in 0..<frames { for c in 0..<n { outBuf[f * D + c] = inBuf[f * max(inCh, 1) + c] * gain } }
                }
                hasOut = true
            } else if node.kind == "mixer" {
                // mixer：全部输入声道求和 → 输出总线（配合 inputGains = N 路 fader 的混音台）
                outBuf = [Float32](repeating: 0, count: frames * D)
                let inC = max(inCh, 1)
                for f in 0..<frames {
                    var s: Float32 = 0
                    for c in 0..<inCh { s += inBuf[f * inC + c] }
                    for c in 0..<D { outBuf[f * D + c] = s * gain }
                }
                hasOut = true
            } else {
                // virtual / sink：声道对齐 + 增益
                outBuf = [Float32](repeating: 0, count: frames * D)
                let n = min(inCh, D)
                for f in 0..<frames { for c in 0..<n { outBuf[f * D + c] = inBuf[f * max(inCh, 1) + c] * gain } }
                hasOut = true
            }

            // 4) 终端扇出：sink = 输出设备，virtual = 虚拟声卡转发（outputs 读取持锁）
            if !node.muted, node.kind == "sink" || node.kind == "virtual", hasOut {
                if let tKey = node.target {
                    lock.lock()
                    let target = outputs[tKey]
                    lock.unlock()
                    if let target = target {
                        pushToOutput(target, buf: outBuf, ch: D, frames: frames)
                    }
                }
            }
            if hasOut {
                outs[node.key] = outBuf
                outsCh[node.key] = D
            }
            accDeviceMeter(node.key, inBuf: inCh > 0 ? inBuf : nil, inCh: inCh, outBuf: hasOut ? outBuf : nil, outCh: hasOut ? D : 0)
        }
    }

    private func accDeviceMeter(_ key: String, inBuf: [Float32]?, inCh: Int, outBuf: [Float32]?, outCh: Int) {
        var prev = meterDevices[key] ?? ([], [], 0)
        while prev.devSums.count < inCh { prev.devSums.append(0) }
        while prev.outSums.count < outCh { prev.outSums.append(0) }
        if let ib = inBuf, inCh > 0 {
            for c in 0..<inCh {
                var s = 0.0
                for f in 0..<ib.count / max(inCh, 1) { let v = Double(ib[f * inCh + c]); s += v * v }
                prev.devSums[c] += s
            }
        }
        if let ob = outBuf, outCh > 0 {
            for c in 0..<outCh {
                var s = 0.0
                for f in 0..<ob.count / max(outCh, 1) { let v = Double(ob[f * outCh + c]); s += v * v }
                prev.outSums[c] += s
            }
        }
        let n = Double(max(inCh > 0 ? inBuf!.count / max(inCh, 1) : 0, outCh > 0 ? outBuf!.count / max(outCh, 1) : 0))
        meterDevices[key] = (prev.devSums, prev.outSums, prev.n + n)
    }

    private func pushToOutput(_ target: CoreOutput, buf: [Float32], ch: Int, frames: Int) {
        if scratchMix.count < frames * target.channels { scratchMix = [Float32](repeating: 0, count: frames * target.channels) }
        var mixed = scratchMix
        let n = min(ch, target.channels)
        for f in 0..<frames {
            for c in 0..<target.channels { mixed[f * target.channels + c] = 0 }
            for c in 0..<n { mixed[f * target.channels + c] = buf[f * ch + c] }
        }
        target.ring.push(mixed, frames: frames)
    }

    private func reportMeters() {
        let snap = meterSnapshot()
        emit(["event": "meters", "data": snap])
    }

    /* ---------- 被动输入电平（ambient input meters） ----------
     输入设备正被其他进程录音、而 wavway 图未采集时，开只读 IOProc 量 RMS——
     设备节点（麦克风等）据此显示能量条（与应用节点一致），不产生任何图内数据流。
     累计字典为 static：@convention(c) IOProc 闭包不能捕获 self。 */

    nonisolated(unsafe) private static var passiveAccum: [UInt32: (proc: AudioDeviceIOProcID?, sums: [Double], n: Double)] = [:]
    nonisolated(unsafe) private static let passiveSLock = NSLock()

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
            // wavway 自建的私有聚合（tap/权限探针）一律不做被动电平
            if let name = d["name"] as? String, name.lowercased().hasPrefix("wavway") { continue }
            if deviceRunningSomewhereInput(AudioDeviceID(hw)) { wanted.insert(hw) }
        }
        CoreSession.passiveSLock.lock(); defer { CoreSession.passiveSLock.unlock() }
        for hw in wanted where CoreSession.passiveAccum[hw] == nil {
            var proc: AudioDeviceIOProcID?
            let cb: AudioDeviceIOProc = { _, _, inData, _, _, _, ctx in
                guard let hPtr = ctx else { return noErr }
                let h = UInt32(UInt(bitPattern: Int(bitPattern: uintptr_t(UInt(bitPattern: hPtr)))))
                let abl = inData.pointee
                guard abl.mNumberBuffers > 0, let data = abl.mBuffers.mData?.assumingMemoryBound(to: Float32.self) else { return noErr }
                let ch = max(Int(abl.mBuffers.mNumberChannels), 1)
                let n = Int(abl.mBuffers.mDataByteSize) / MemoryLayout<Float32>.size / ch
                guard n > 0 else { return noErr }
                var sums = [Double](repeating: 0, count: min(ch, 32))
                for f in 0..<n { for c in 0..<sums.count { let v = Double(data[f * ch + c]); sums[c] += v * v } }
                CoreSession.passiveIOAccumStatic(h, sums, Double(n))
                return noErr
            }
            if AudioDeviceCreateIOProcID(AudioDeviceID(hw), cb, UnsafeMutableRawPointer(bitPattern: Int(hw)), &proc) == noErr {
                if AudioDeviceStart(AudioDeviceID(hw), proc) == noErr {
                    CoreSession.passiveAccum[hw] = (proc, [], 0)
                } else if let p = proc {
                    AudioDeviceDestroyIOProcID(AudioDeviceID(hw), p)
                }
            }
        }
        for (hw, m) in CoreSession.passiveAccum where !wanted.contains(hw) {
            if let p = m.proc {
                AudioDeviceStop(AudioDeviceID(hw), p)
                AudioDeviceDestroyIOProcID(AudioDeviceID(hw), p)
            }
            CoreSession.passiveAccum[hw] = nil
        }
    }

    /// 被动 IOProc 线程累计（HAL 线程调用；独立小锁避免与主图锁竞争）。
    private static func passiveIOAccumStatic(_ hw: UInt32, _ sums: [Double], _ frames: Double) {
        guard frames > 0 else { return }
        passiveSLock.lock(); defer { passiveSLock.unlock() }
        var m = passiveAccum[hw] ?? (nil, [], 0)
        if m.sums.count < sums.count { m.sums.append(contentsOf: [Double](repeating: 0, count: sums.count - m.sums.count)) }
        for c in 0..<sums.count { m.sums[c] += sums[c] }
        m.n += frames
        passiveAccum[hw] = m
    }

    private func stopPassiveMeters() {
        CoreSession.passiveSLock.lock(); defer { CoreSession.passiveSLock.unlock() }
        for (hw, m) in CoreSession.passiveAccum {
            if let p = m.proc {
                AudioDeviceStop(AudioDeviceID(hw), p)
                AudioDeviceDestroyIOProcID(AudioDeviceID(hw), p)
            }
        }
        CoreSession.passiveAccum = [:]
    }

    /// 当前 meter 累计的 RMS 快照（reportMeters 与 graph-selftest 共用）。
    /// 形状：sources:{key:{rms, ch:[…]}}、devices:{key:{device:{rms,ch}, output:{rms,ch}}}
    /// （ch = 每通道 RMS —— GUI 电平条按通道显示）
    func meterSnapshot() -> [String: Any] {
        driveLock.lock()
        defer { driveLock.unlock() }
        var srcs: [String: Any] = [:]
        for (k, v) in meterSources {
            let n = max(v.n, 1)
            var total = 0.0
            for s in v.sums { total += s }
            let ch = v.sums.map { ($0 / n).squareRoot() }
            srcs[k] = ["rms": (total / (n * Double(max(v.sums.count, 1)))).squareRoot(), "ch": ch]
        }
        var devs: [String: Any] = [:]
        for (k, v) in meterDevices {
            let n = max(v.n, 1)
            var devTotal = 0.0
            for s in v.devSums { devTotal += s }
            var outTotal = 0.0
            for s in v.outSums { outTotal += s }
            devs[k] = [
                "device": ["rms": v.devSums.isEmpty ? 0 : (devTotal / (n * Double(v.devSums.count))).squareRoot(),
                           "ch": v.devSums.map { ($0 / n).squareRoot() }],
                "output": ["rms": v.outSums.isEmpty ? 0 : (outTotal / (n * Double(v.outSums.count))).squareRoot(),
                           "ch": v.outSums.map { ($0 / n).squareRoot() }],
            ]
        }
        meterSources = [:]; meterDevices = [:]
        // 被动输入电平（设备被外部录音）：ambient:{ "hwId": {rms, ch[]} }，取值即清零
        CoreSession.passiveSLock.lock()
        var ambient: [String: Any] = [:]
        for (hw, m) in CoreSession.passiveAccum where m.n > 0 {
            let n = m.n
            ambient[String(hw)] = [
                "rms": (m.sums.reduce(0, +) / (n * Double(max(m.sums.count, 1)))).squareRoot(),
                "ch": m.sums.map { ($0 / n).squareRoot() },
            ]
            CoreSession.passiveAccum[hw] = (m.proc, [], 0)
        }
        CoreSession.passiveSLock.unlock()
        return ambient.isEmpty ? ["sources": srcs, "devices": devs] : ["sources": srcs, "devices": devs, "ambient": ambient]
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

    func watchLoop() {
        installAmbientListeners()
        var lastActive: Set<Int32> = []
        var hundredMs = 0
        while running {
            Thread.sleep(forTimeInterval: 0.1)
            hundredMs += 1
            lock.lock(); let hasOutput = !outputs.isEmpty; lock.unlock()
            if hasOutput { reportMeters() } // IOProc-driven mixing has no timer to do it
            // 环境巡检：属性变化立即触发；否则 500ms 例行差分（捕捉 per-app 播放/录音标志翻转）
            if ambientDirty || hundredMs % 5 == 0 {
                ambientDirty = false
                ambientSweep()
            }
            if hundredMs < 10 { continue }
            hundredMs = 0
            // tap sources: end when their pid leaves the audio process list
            var live: Set<Int32> = []
            lock.lock()
            let tapSources = sources.values.filter { $0.kind == "tap" }.map { $0 }
            lock.unlock()
            for s in tapSources {
                live.insert(s.pid)
                do {
                    _ = try tapProcessObjectID(forPID: s.pid)
                } catch {
                    if !s.ended {
                        s.ended = true
                        emit(["event": "source.ended", "data": ["key": s.key, "pid": s.pid, "reason": "process-gone"]])
                    }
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
        let src = CoreSource(key: key, kind: "tap", channels: 2)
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
            kAudioAggregateDeviceNameKey: "wavway core tap",
            kAudioAggregateDeviceUIDKey: "wavway.core." + UUID().uuidString,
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
        let src = CoreSource(key: key, kind: "capture", channels: channels)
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
        if !hadDriver { out.isDriver = true; primaryOutput = out }
        outputs[key] = out
        lock.unlock()
        emit(["event": "log", "data": ["msg": "output \(key) hw \(hwId) \(channels)ch\(out.isDriver ? " [driver]" : "")"]])
    }

    func stopSource(key: String) {
        lock.lock(); let src = sources.removeValue(forKey: key); lock.unlock()
        guard let src = src else { return }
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
        if src.tapID != kAudioObjectUnknown { AudioHardwareDestroyProcessTap(src.tapID) }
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
    var interleaved: [Float32]
    var frames: Int
    let channels: Int
    if nBuffers == 1 {
        let b = buffers[0]
        let ch = max(1, Int(b.mNumberChannels))
        let fr = b.mDataByteSize > 0 ? Int(b.mDataByteSize) / (4 * ch) : 0
        guard fr > 0, let data = b.mData else { return }
        interleaved = [Float32](repeating: 0, count: fr * ch)
        let p = UnsafeRawPointer(data).assumingMemoryBound(to: Float32.self)
        for i in 0..<fr * ch { interleaved[i] = p[i] }
        frames = fr; channels = ch
    } else {
        channels = nBuffers
        frames = (0..<channels).map { Int(buffers[$0].mDataByteSize) / 4 }.min() ?? 0
        guard frames > 0 else { return }
        interleaved = [Float32](repeating: 0, count: frames * channels)
        for c in 0..<channels {
            guard let data = buffers[c].mData else { continue }
            let p = UnsafeRawPointer(data).assumingMemoryBound(to: Float32.self)
            for f in 0..<frames { interleaved[f * channels + c] = p[f] }
        }
    }
    var out = interleaved
    if abs(src.inRate - 48000) > 0.5 {
        out = src.resampler.process(interleaved, frames: frames, channels: channels, fromRate: src.inRate, toRate: 48000)
    }
    // adapt channel count to the ring's channel count (2)
    if channels == src.channels {
        src.ring.push(out, frames: out.count / src.channels)
    } else if channels == 1 && src.channels == 2 {
        var stereo = [Float32](repeating: 0, count: out.count * 2)
        for i in 0..<out.count { stereo[i * 2] = out[i]; stereo[i * 2 + 1] = out[i] }
        src.ring.push(stereo, frames: out.count)
    } else if channels > src.channels {
        var down = [Float32](repeating: 0, count: (out.count / channels) * src.channels)
        for f in 0..<out.count / channels { for c in 0..<src.channels { down[f * src.channels + c] = out[f * channels + c] } }
        src.ring.push(down, frames: out.count / channels)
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
    var chunk = [Float32](repeating: 0, count: n)
    for i in 0..<n { chunk[i] = floats[i] }
    coreSourceInput(src, withList: chunk, channels: src.channels)
    return noErr
}

// convenience wrapper: build a pseudo interleaved payload and feed coreSourceInput
func coreSourceInput(_ src: CoreSource, withList chunk: [Float32], channels: Int) {
    // capture 以设备原生采样率开流（如 MacBook 麦克风 44.1k）→ 统一重采样到 48k 图
    var out = chunk
    let frames = chunk.count / channels
    if abs(src.inRate - 48000) > 0.5 {
        out = src.resampler.process(chunk, frames: frames, channels: channels, fromRate: src.inRate, toRate: 48000)
    }
    src.ring.push(out, frames: out.count / channels)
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
                out.ring.pop(into: p, frames: frames)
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
        // isApp：真 .app  bundle（GUI 应用 tab 默认只显示这些；系统守护进程为 false）
        let isApp = pid > 0 && NSRunningApplication(processIdentifier: pid)?.bundleURL != nil
        out.append(["pid": Int(pid), "name": procName, "bundleId": bid as String,
                    "audioActive": consuming != 0, "playing": playing != 0, "recording": recording != 0,
                    "isApp": isApp as NSNumber,
                    "devices": allUsed.map { Int($0) },
                    "inputDevices": inDevs.map { Int($0) },
                    "outputDevices": outDevs.map { Int($0) },
                    "inputDeviceInfo": inInfo,
                    "outputDeviceInfo": outInfo])
    }
    return out
}

func runCore() {
    let session = CoreSession()
    coreSessionRef = session
    FileHandle.standardError.write("ww-audio core: ready (JSON lines on stdin/stdout)\n".data(using: .utf8)!)
    let mixThread = Thread { session.mixLoop() }
    mixThread.name = "wavway-mix"; mixThread.start()
    let watchThread = Thread { session.watchLoop() }
    watchThread.name = "wavway-watch"; watchThread.start()
    // stdin line loop (POSIX blocking read: 0 = EOF)
    let buf = UnsafeMutablePointer<UInt8>.allocate(capacity: 65536)
    defer { buf.deallocate() }
    var buffer = Data()
    while true {
        let n = read(0, buf, 65536)
        if n < 0 {
            if errno == EINTR { continue }
            break
        }
        if n == 0 { exit(0) } // stdin closed: controlling daemon is gone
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
}

/// graph-selftest — 无 CoreAudio 的进程内图执行：stdin 读 mix.set 格式的图
/// （源节点可用 "tone":{freq,amp} 内联音频），跑 N 拍后输出各节点 RMS。
/// 供测试验证真实 Swift DSP（混音求和、biquad、静音、连线语义）。
func runGraphSelftest() {
    let stdinData = FileHandle.standardInput.readDataToEndOfFile()
    guard let obj = (try? JSONSerialization.jsonObject(with: stdinData)) as? [String: Any] else {
        die("ww-audio: graph-selftest expects a JSON graph on stdin")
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
    for t in 0..<ticks {
        session.driveMix(frames: frames)
        if t == 0 && getenv("WW_CLAP_DEBUG") != nil { FileHandle.standardError.write("[gs] first tick done\n".data(using: .utf8)!) }
    }
    let snap = session.meterSnapshot()
    if let out = try? JSONSerialization.data(withJSONObject: snap) {
        FileHandle.standardOutput.write(out)
    }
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
        FileHandle.standardError.write("ww-audio: process taps require macOS 14.2+\n".data(using: .utf8)!)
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
        FileHandle.standardError.write("ww-audio: 无法创建触发 tap（\(targetErr)）— preflight=\(tccPreflightAudioCapture())\n".data(using: .utf8)!)
        if let u = bootUnit { AudioComponentInstanceDispose(u) }
        return tccPreflightAudioCapture() == 0
    }

    // 3. 激活 tap（关键）：包进 auto-start 私有聚合设备 —— 未激活的"哑 tap"不触发 TCC 检查，
    //    系统不会弹窗（与常驻核/一次性 tap 命令同一管线）。
    var aggID = AudioObjectID(kAudioObjectUnknown)
    if let master = tapDefaultOutputUID() {
        let aggDesc: [String: Any] = [
            kAudioAggregateDeviceNameKey: "wavway perm probe",
            kAudioAggregateDeviceUIDKey: "wavway.permprobe." + UUID().uuidString,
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
                FileHandle.standardError.write("ww-audio: 激活聚合附加 tap 失败（\(attach)）\n".data(using: .utf8)!)
            }
        } else {
            FileHandle.standardError.write("ww-audio: 创建激活聚合失败\n".data(using: .utf8)!)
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
    FileHandle.standardError.write("ww-audio: 已请求系统音频录制权限 —— 若见弹窗请点「允许」…\n".data(using: .utf8)!)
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
    guard count > 0 else { throw NSError(domain: "ww-audio", code: 1) }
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
    throw NSError(domain: "ww-audio", code: 2)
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
        FileHandle.standardError.write("ww-audio: ioproc callbacks=\(tapCallbackCount)\n".data(using: .utf8)!)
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
    let lock = NSLock()

    func reset(channels: Int) {
        lock.lock(); lastFrame = [Float32](repeating: 0, count: channels); pos = 0; consumed = 0; lock.unlock()
    }

    /// Seamless linear-interpolation resample; keeps phase continuity across calls.
    func process(_ input: [Float32], frames: Int, channels: Int, fromRate: Float64, toRate: Float64) -> [Float32] {
        lock.lock(); defer { lock.unlock() }
        if lastFrame.count != channels { lastFrame = [Float32](repeating: 0, count: channels); pos = consumed }
        // virtual stream: [lastFrame] ++ input ; read positions pos..pos+step*... 
        let step = fromRate / toRate
        let base = consumed // position of input[0] in the virtual stream
        var out: [Float32] = []
        out.reserveCapacity(Int(Double(frames) * toRate / fromRate) * channels + channels)
        var read = pos
        let end = base + Double(frames) - 1.0 // last available virtual index
        while read < end {
            let idx = read - base
            let i0 = Int(floor(idx))
            let frac = Float32(idx - Double(i0))
            let a: [Float32]
            let b: [Float32]
            if i0 < 0 { a = lastFrame; b = input.prefix(channels).map { $0 } }
            else { a = Array(input[(i0 * channels)..<((i0 + 1) * channels)]); b = (i0 + 1) < frames ? Array(input[((i0 + 1) * channels)..<((i0 + 2) * channels)]) : a }
            for c in 0..<channels { out.append(a[c] + (b[c] - a[c]) * frac) }
            read += step
        }
        // retain the final input frame and advance bookkeeping
        if frames > 0 { lastFrame = Array(input[((frames - 1) * channels)...]) }
        consumed += Double(frames)
        pos = read
        return out
    }
}
let tapResampler = TapResampler()

func runProcessTap(pid: Int32, muteOriginal: Bool = true) {
    guard #available(macOS 14.2, *) else { die("ww-audio: process taps require macOS 14.2+") }
    // 1. resolve the pid in Core Audio's process list
    let procID: AudioObjectID
    do {
        procID = try tapProcessObjectID(forPID: pid)
    } catch {
        die("ww-audio: process \(pid) not found in Core Audio process list (is it playing audio?)")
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
        die("ww-audio: AudioHardwareCreateProcessTap failed (\(tapErr))" + (perm == 1 ? " — System Audio Recording 权限被拒绝（系统设置 → 隐私与安全性）" : perm == 0 ? "" : " — 可用 `ww-audio tap-permission` 请求授权"))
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
    FileHandle.standardError.write("ww-audio: tap pid=\(pid) ch=\(asbd.mChannelsPerFrame) sr=\(asbd.mSampleRate) -> out=\(tapOutRate)\(tapResampleActive ? " (resampling)" : "") muteSrc=\(muteOriginal)\n".data(using: .utf8)!)

    // 4. private aggregate device, built empty first then configured via properties
    //    (inline sub-device dictionaries yield an aggregate with no streams — see weave's
    //     TapSource notes; property-setting is the reliable path for CLI processes)
    guard let master = tapDefaultOutputUID() else {
        AudioHardwareDestroyProcessTap(newTap)
        die("ww-audio: no default output device for aggregate master")
    }
    let aggDesc: [String: Any] = [
        kAudioAggregateDeviceNameKey: "wavway app tap",
        kAudioAggregateDeviceUIDKey: "wavway.tap." + UUID().uuidString,
        kAudioAggregateDeviceIsPrivateKey: true,
        kAudioAggregateDeviceIsStackedKey: false,
        kAudioAggregateDeviceTapAutoStartKey: true,
    ]
    var aggID = AudioObjectID(kAudioObjectUnknown)
    let aggErr = AudioHardwareCreateAggregateDevice(aggDesc as CFDictionary, &aggID)
    guard aggErr == noErr else {
        AudioHardwareDestroyProcessTap(newTap)
        die("ww-audio: create aggregate failed (\(aggErr))")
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
        die("ww-audio: attach tap to aggregate failed (\(tapStatus))")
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
        die("ww-audio: aggregate never exposed input streams")
    }

    // 6. run the IOProc; captured app audio flows to stdout
    var ioProc: AudioDeviceIOProcID?
    let cErr = AudioDeviceCreateIOProcID(aggID, tapIOProc, nil, &ioProc)
    guard cErr == noErr, let proc = ioProc else {
        AudioHardwareDestroyAggregateDevice(aggID)
        AudioHardwareDestroyProcessTap(newTap)
        die("ww-audio: create IOProc failed (\(cErr))")
    }
    let sErr = AudioDeviceStart(aggID, proc)
    guard sErr == noErr else {
        AudioDeviceDestroyIOProcID(aggID, proc)
        AudioHardwareDestroyAggregateDevice(aggID)
        AudioHardwareDestroyProcessTap(newTap)
        die("ww-audio: start failed (\(sErr))")
    }
    FileHandle.standardError.write("ww-audio: capturing app pid \(pid)\n".data(using: .utf8)!)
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
    FileHandle.standardError.write("ww-audio: loop test running on device \(deviceID)…\n".data(using: .utf8)!)
    for _ in 0..<10 {
        Thread.sleep(forTimeInterval: 1.0)
        FileHandle.standardError.write("ww-audio: input seen frames=\(loopSeen.frames) nonZero=\(loopSeen.nonZero)\n".data(using: .utf8)!)
    }
    AudioOutputUnitStop(unit!)
    exit(0)
}

/* -------------------------------- main -------------------------------- */

@main
enum WavwayCli {
    static func main() {
        signal(SIGPIPE, SIG_IGN)
        let args = CommandLine.arguments
        guard args.count >= 2 else { die("usage: ww-audio <list|processes|perm-status|tap|tap-permission|capture|play|check|vol|fmt|default|loop> ...") }
        switch args[1] {
        case "list":
            listDevices()
        case "va":
            // ww-audio va list | add <name> <channels> | setch <uid> <channels> | remove <uid>
            guard args.count >= 3 else { die("usage: ww-audio va <list|add|setch|remove> ...") }
            guard vaDriverDevices() != nil else { die("WavwayVirtualAudio driver not installed") }
            switch args[2] {
            case "list":
                if let data = try? JSONSerialization.data(withJSONObject: vaDeviceListFull(), options: [.prettyPrinted]) {
                    print(String(data: data, encoding: .utf8) ?? "[]")
                }
            case "add":
                guard args.count >= 5, let ch = Int(args[4]), ch >= 1, ch <= 64 else { die("usage: ww-audio va add <name> <channels 1..64>") }
                let uid = kVAUIDPrefix + UUID().uuidString + "_UID"
                guard vaDriverApply(["action": "add", "uid": uid, "name": args[3], "channels": ch]) else { die("driver rejected add") }
                guard let found = waitForVADevice(uid: uid, channels: ch) else { die("device did not appear") }
                print("{\"uid\":\"\(uid)\",\"id\":\(found.id),\"channels\":\(ch)}")
            case "setch":
                guard args.count >= 5, let ch = Int(args[4]), ch >= 1, ch <= 64 else { die("usage: ww-audio va setch <uid> <channels>") }
                guard vaDriverApply(["action": "update", "uid": args[3], "channels": ch]) else { die("driver rejected update") }
                guard waitForVADevice(uid: args[3], channels: ch) != nil else { die("device did not reconfigure") }
                print("OK \(args[3]) -> \(ch)ch")
            case "remove":
                guard args.count >= 4 else { die("usage: ww-audio va remove <uid>") }
                guard vaDriverApply(["action": "remove", "uid": args[3]]) else { die("driver rejected remove") }
                guard waitForVADevice(uid: args[3], gone: true) != nil else { die("device still present") }
                print("OK removed \(args[3])")
            default:
                die("usage: ww-audio va <list|add|setch|remove> ...")
            }
        case "capture":
            guard args.count >= 5, let id = UInt32(args[2]), let ch = UInt32(args[3]), let rate = Float64(args[4]) else {
                die("usage: ww-audio capture <deviceId> <channels> <rate>")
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
            FileHandle.standardError.write(granted ? "ww-audio: 麦克风权限已授予 ✓\n".data(using: .utf8)!
                                                  : "ww-audio: 麦克风权限被拒绝/超时\n".data(using: .utf8)!)
            try? (granted ? "GRANTED\n" : "DENIED\n").write(toFile: "/tmp/ww-perm-result.txt", atomically: true, encoding: .utf8)
            print(granted ? "GRANTED" : "DENIED")
            exit(granted ? 0 : 1)
        case "request-permission":
            // Keep trying to open the default input device until TCC grants access.
            var addr = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultInputDevice, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
            var defIn = AudioDeviceID(0)
            var sz = UInt32(MemoryLayout<AudioDeviceID>.size)
            _ = AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &sz, &defIn)
            FileHandle.standardError.write("ww-audio: 等待麦克风权限（若见弹窗请点“允许”）…\n".data(using: .utf8)!)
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
                    FileHandle.standardError.write("ww-audio: 麦克风权限已授予 ✓ (attempt \(attempt + 1))\n".data(using: .utf8)!)
                    print("GRANTED")
                    exit(0)
                }
                Thread.sleep(forTimeInterval: 2.0)
            }
            FileHandle.standardError.write("ww-audio: 120 秒内未获得权限\n".data(using: .utf8)!)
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
                FileHandle.standardError.write("ww-audio: System Audio Recording 权限已授予 ✓\n".data(using: .utf8)!)
                exit(0)
            case 1:
                print("DENIED")
                FileHandle.standardError.write("ww-audio: System Audio Recording 权限已被拒绝 — 请到 系统设置 → 隐私与安全性 → 屏幕与系统音频录制 打开开关\n".data(using: .utf8)!)
                exit(1)
            default:
                break
            }
            let ok = requestTapPermissionViaTapCreation()
            print(ok ? "GRANTED" : "DENIED")
            FileHandle.standardError.write((ok ? "ww-audio: 已授权 ✓\n" : "ww-audio: 未授权 ✗（被拒绝或超时）\n").data(using: .utf8)!)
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
            // JSON 到 stdout。usage: ww-audio plugin-scan [dir ...]（缺省标准 CLAP/LV2 目录 + ~/.wavway/plugins）
            runPluginScan(dirs: Array(args.count > 2 ? args[2...] : []))
        case "plugin-probe":
            // 单插件探测（被 plugin-scan spawn）：描述符/端口/参数/延迟。
            // usage: ww-audio plugin-probe <path.clap> [--params]
            //        ww-audio plugin-probe --au <type> <subtype> <manuf> [--params]
            //        ww-audio plugin-probe --lv2 <bundle> [uri] [--params]
            guard args.count >= 3 else { die("usage: ww-audio plugin-probe <path.clap> | --au <t> <s> <m> | --lv2 <bundle> [uri]") }
            runPluginProbe(args: Array(args[2...]))
        case "tap":
            // Per-app audio capture via Core Audio Process Taps (macOS 14.2+).
            // usage: ww-audio tap <pid> [channels] [targetRate] [muteSrc 0|1] — f32le at targetRate.
            guard args.count >= 3, let pid = Int32(args[2]) else { die("usage: ww-audio tap <pid>") }
            if args.count >= 5, let r = Float64(args[4]) { tapOutRate = r }
            let muteSrc = args.count >= 6 ? (args[5] == "1" || args[5] == "true") : true
            runProcessTap(pid: pid, muteOriginal: muteSrc)
        case "vol":
            guard args.count >= 3, let id = UInt32(args[2]) else { die("usage: ww-audio vol <deviceId> [0..1]") }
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
            guard args.count >= 3, let id = UInt32(args[2]) else { die("usage: ww-audio fmt <deviceId>") }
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
            guard args.count >= 3, let id = UInt32(args[2]) else { die("usage: ww-audio loop <deviceId>") }
            runLoopbackTest(deviceID: AudioDeviceID(id))
        case "play":
            guard args.count >= 5, let id = UInt32(args[2]), let ch = UInt32(args[3]), let rate = Float64(args[4]) else {
                die("usage: ww-audio play <deviceId> <channels> <rate>")
            }
            runPlay(deviceID: AudioDeviceID(id), channels: ch, rate: rate)
        default:
            die("unknown mode: \(args[1])")
        }

    }
}
