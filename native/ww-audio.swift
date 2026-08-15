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

func die(_ msg: String) -> Never {
    let data = (msg + "\n").data(using: .utf8)!
    FileHandle.standardError.write(data)
    exit(1)
}

func check(_ err: OSStatus, _ what: String) {
    if err != noErr { die("ww-audio: \(what) failed (OSStatus \(err))") }
}

signal(SIGPIPE, SIG_IGN)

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

func listDevices() {
    let ids = enumerateDeviceIds()
    var out: [[String: Any]] = []
    var defIn = AudioDeviceID(0)
    var defOut = AudioDeviceID(0)
    var a1 = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultInputDevice, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var sz1 = UInt32(MemoryLayout<AudioDeviceID>.size)
    var a2 = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultOutputDevice, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var sz2 = UInt32(MemoryLayout<AudioDeviceID>.size)
    _ = AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &a1, 0, nil, &sz1, &defIn)
    _ = AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &a2, 0, nil, &sz2, &defOut)
    for d in ids {
        out.append([
            "id": Int(d.id),
            "name": d.name,
            "inputs": d.inputs,
            "outputs": d.outputs,
            "defaultInput": d.id == defIn,
            "defaultOutput": d.id == defOut,
        ])
    }
    if let data = try? JSONSerialization.data(withJSONObject: out) {
        FileHandle.standardOutput.write(data)
    }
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
        for i in 0..<frames * channels {
            buf[tail * channels + i % channels == 0 ? 0 : 0] = buf[tail * channels + 0] // placeholder (replaced below)
            break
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
    var ended = false
    var scratch = [Float32]()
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

final class MixGraph {
    struct SrcRef { let source: String; var gain: Float32; var muted: Bool; var mono: Bool; var passthru: Bool; var map: [Int]? }
    struct OutRef { let target: String; var gain: Float32; var muted: Bool }
    struct Dev {
        let key: String; let channels: Int
        var sources: [SrcRef]
        var outputs: [OutRef]
        var monitor: OutRef? // monitor target is an output key
    }
    let devices: [Dev]
    init(devices: [Dev]) { self.devices = devices }
}

final class RecordState {
    let key: String; let device: String; let bus: String; let file: String; let channels: Int
    var samples: [Float32] = []
    let startedAt = Date()
    static let maxSeconds = 600
    init(key: String, device: String, bus: String, file: String, channels: Int) {
        self.key = key; self.device = device; self.bus = bus; self.file = file; self.channels = channels
    }
}

final class CoreSession: @unchecked Sendable {
    let rate: Float64 = 48000
    var sources: [String: CoreSource] = [:]
    var outputs: [String: CoreOutput] = [:]
    var graph = MixGraph(devices: [])
    var records: [String: RecordState] = [:]
    private let lock = NSLock()
    private let emitLock = NSLock()
    private let driveLock = NSLock() // serializes driveMix (primary IOProc + fallback)
    private var running = true
    var scratchPull = [Float32](repeating: 0, count: 4096 * 2)
    var scratchMix = [Float32](repeating: 0, count: 4096 * 2)
    var primaryOutput: CoreOutput?

    // meter accumulators (reset every report window)
    private var meterSources: [String: (sum: Double, n: Double)] = [:]
    private var meterDevices: [String: (devSum: Double, outSum: Double, n: Double)] = [:]

    func emit(_ obj: [String: Any]) {
        emitLock.lock()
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
                "version": 2,
                "rate": Int(rate),
                "devices": enumerateDeviceIds().map { ["id": $0.id, "name": $0.name, "inputs": $0.inputs, "outputs": $0.outputs] },
            ])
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
            respond(id, result: ["devices": g.devices.count])
        case "record.start":
            let key = params["key"] as? String ?? "rec"
            let device = params["device"] as? String ?? ""
            let bus = params["bus"] as? String ?? "device"
            let file = params["file"] as? String ?? "/tmp/wavway-rec.wav"
            let ch = (params["channels"] as? NSNumber)?.intValue ?? 2
            if records[key] != nil { respond(id, result: [:], error: "recording already active"); return }
            records[key] = RecordState(key: key, device: device, bus: bus, file: file, channels: ch)
            respond(id, result: ["key": key])
        case "record.stop":
            guard let key = params["key"] as? String, let rec = records.removeValue(forKey: key) else {
                respond(id, result: [:], error: "no such recording"); return
            }
            let ms = Int(Date().timeIntervalSince(rec.startedAt) * 1000)
            writeWav16(file: rec.file, channels: rec.channels, rate: Int(rate), samples: rec.samples)
            respond(id, result: ["file": rec.file, "frames": rec.samples.count / max(rec.channels, 1), "ms": ms])
        case "meters.rate":
            respond(id, result: ["ms": 100])
        case "core.shutdown":
            running = false
            respond(id, result: [:])
            exit(0)
        default:
            respond(id, result: [:], error: "unknown method \(method)")
        }
    }

    /* ---------------- graph parsing ---------------- */

    private func parseGraph(_ params: [String: Any]) -> MixGraph {
        var devs: [MixGraph.Dev] = []
        guard let list = params["devices"] as? [[String: Any]] else { return MixGraph(devices: []) }
        for d in list {
            let key = d["key"] as? String ?? "?"
            let ch = (d["channels"] as? NSNumber)?.intValue ?? 2
            var srcs: [MixGraph.SrcRef] = []
            for s in (d["sources"] as? [[String: Any]]) ?? [] {
                srcs.append(MixGraph.SrcRef(
                    source: s["source"] as? String ?? "",
                    gain: (s["gain"] as? NSNumber)?.floatValue ?? 1.0,
                    muted: s["muted"] as? Bool ?? false,
                    mono: s["mono"] as? Bool ?? false,
                    passthru: s["passthru"] as? Bool ?? true,
                    map: s["map"] as? [Int]))
            }
            var outs: [MixGraph.OutRef] = []
            for o in (d["outputs"] as? [[String: Any]]) ?? [] {
                outs.append(MixGraph.OutRef(target: o["target"] as? String ?? "",
                                            gain: (o["gain"] as? NSNumber)?.floatValue ?? 1.0,
                                            muted: o["muted"] as? Bool ?? false))
            }
            var monitor: MixGraph.OutRef? = nil
            if let m = d["monitor"] as? [String: Any], let t = m["target"] as? String {
                monitor = MixGraph.OutRef(target: t, gain: (m["gain"] as? NSNumber)?.floatValue ?? 1.0, muted: m["muted"] as? Bool ?? false)
            }
            devs.append(MixGraph.Dev(key: key, channels: ch, sources: srcs, outputs: outs, monitor: monitor))
        }
        return MixGraph(devices: devs)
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

    /// Mixes `frames` of every graph device; returns (reused) scratch buffers.
    /// Called from the primary output IOProc (audio thread) or the fallback thread.
    func driveMix(frames: Int) {
        driveLock.lock()
        defer { driveLock.unlock() }
        var deviceBuf = [Float32](repeating: 0, count: 2048 * 64)
        var outputBuf = [Float32](repeating: 0, count: 2048 * 64)
        lock.lock(); let g = graph; lock.unlock()
            for dev in g.devices {
                let D = min(dev.channels, 64)
                for i in 0..<frames * D { deviceBuf[i] = 0; outputBuf[i] = 0 }
                for srcRef in dev.sources {
                    guard let src = sources[srcRef.source], !src.ended else { continue }
                    let inCh = src.channels
                    if scratchPull.count < frames * inCh { scratchPull = [Float32](repeating: 0, count: frames * inCh) }
                    var pull = scratchPull
                    if src.kind == "tone" {
                        for f in 0..<frames {
                            src.tonePhase += 2 * Double.pi * src.toneFreq / 48000.0
                            let v = Float32(sin(src.tonePhase)) * src.toneAmp
                            for c in 0..<inCh { pull[f * inCh + c] = v }
                        }
                    } else {
                        src.ring.pop(into: &pull, frames: frames)
                    }
                    let gain: Float32 = srcRef.muted ? 0 : srcRef.gain
                    // channel map (identity by default), mono = average -> all mapped channels
                    var targets: [Int] = []
                    if srcRef.mono {
                        var set = Set<Int>()
                        for c in 0..<inCh {
                            let v = srcRef.map?[c] ?? (c < D ? c : -1)
                            if v >= 0 && v < D { set.insert(v) }
                        }
                        targets = set.sorted(); if targets.isEmpty { targets = [0] }
                    }
                    for c in 0..<inCh {
                        let dc = srcRef.map?[c] ?? (c < D ? c : -1)
                        guard dc >= 0 || srcRef.mono, dc < D || srcRef.mono else { continue }
                        if !srcRef.mono && dc < 0 { continue }
                        for f in 0..<frames {
                            let sample: Float32
                            if srcRef.mono {
                                var sum: Float32 = 0
                                for cc in 0..<inCh { sum += pull[f * inCh + cc] }
                                sample = sum / Float32(inCh)
                                for t in targets { deviceBuf[f * D + t] += sample * gain; outputBuf[f * D + t] += srcRef.passthru ? sample * gain : 0 }
                            } else {
                                sample = pull[f * inCh + c]
                                deviceBuf[f * D + dc] += sample * gain
                                if srcRef.passthru { outputBuf[f * D + dc] += sample * gain }
                            }
                            if srcRef.mono { break } // single pass per frame for mono
                        }
                    }
                    // meters: post-gain RMS over pulled frames
                    var acc = 0.0; var n = 0.0
                    for f in 0..<frames { for c in 0..<inCh { let v = Double(pull[f * inCh + c]) * Double(gain); acc += v * v; n += 1 } }
                    let prev = meterSources[srcRef.source] ?? (0.0, 0.0)
                    meterSources[srcRef.source] = (prev.0 + acc, prev.1 + n)
                }
                // meters for buses
                var dAcc = 0.0, oAcc = 0.0, n = 0.0
                for f in 0..<frames { for c in 0..<D { dAcc += Double(deviceBuf[f * D + c]) * Double(deviceBuf[f * D + c]); oAcc += Double(outputBuf[f * D + c]) * Double(outputBuf[f * D + c]); n += 1 } }
                let prev = meterDevices[dev.key] ?? (0.0, 0.0, 0.0)
                meterDevices[dev.key] = (prev.0 + dAcc, prev.1 + oAcc, prev.2 + n)
                // fan out to output targets
                for out in dev.outputs where !out.muted {
                    guard let target = outputs[out.target] else { continue }
                    pushToOutput(target, outputBuf: outputBuf, D: D, frames: frames, gain: out.gain)
                }
                if let mon = dev.monitor, !mon.muted, let target = outputs[mon.target] {
                    pushToOutput(target, outputBuf: outputBuf, D: D, frames: frames, gain: mon.gain)
                }
                // record buses
                for rec in records.values where rec.device == dev.key {
                    guard rec.samples.count < RecordState.maxSeconds * Int(rate) * rec.channels else { continue }
                    let src = rec.bus == "output" ? outputBuf : deviceBuf
                    for f in 0..<frames { for c in 0..<min(D, rec.channels) { rec.samples.append(src[f * D + c]) } }
                }
            }
    }

    private func pushToOutput(_ target: CoreOutput, outputBuf: [Float32], D: Int, frames: Int, gain: Float32) {
        if scratchMix.count < frames * target.channels { scratchMix = [Float32](repeating: 0, count: frames * target.channels) }
        var mixed = scratchMix
        for f in 0..<frames {
            for c in 0..<min(D, target.channels) { mixed[f * target.channels + c] = outputBuf[f * D + c] * gain }
        }
        target.ring.push(mixed, frames: frames)
    }

    private func reportMeters() {
        driveLock.lock()
        defer { driveLock.unlock() }
        var srcs: [String: Double] = [:]
        for (k, v) in meterSources { srcs[k] = v.n > 0 ? (v.sum / Double(v.n)).squareRoot() : 0 }
        var devs: [String: [String: Double]] = [:]
        for (k, v) in meterDevices {
            devs[k] = ["device": v.n > 0 ? (v.devSum / v.n).squareRoot() : 0,
                       "output": v.n > 0 ? (v.outSum / v.n).squareRoot() : 0]
        }
        meterSources = [:]; meterDevices = [:]
        emit(["event": "meters", "data": ["sources": srcs, "devices": devs]])
    }

    /* ---------------- watch thread: process exits / device changes ---------------- */

    func watchLoop() {
        var lastDevices = ""
        var lastActive: Set<Int32> = []
        var hundredMs = 0
        while running {
            Thread.sleep(forTimeInterval: 0.1)
            hundredMs += 1
            lock.lock(); let hasOutput = !outputs.isEmpty; lock.unlock()
            if hasOutput { reportMeters() } // IOProc-driven mixing has no timer to do it
            if hundredMs < 10 { continue }
            hundredMs = 0
            let devs = enumerateDeviceIds()
            let sig = devs.map { "\($0.id):\($0.name):\($0.inputs):\($0.outputs)" }.joined(separator: "|")
            if sig != lastDevices {
                lastDevices = sig
                emit(["event": "devices.changed", "data": ["devices": devs.map { ["id": $0.id, "name": $0.name, "inputs": $0.inputs, "outputs": $0.outputs] }]])
            }
            // tap sources: end when their pid leaves the audio process list
            var live: Set<Int32> = []
            for s in sources.values where s.kind == "tap" {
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
        var fmt = makeFormat(channels: UInt32(channels), rate: 48000)
        try checkCore(AudioUnitSetProperty(unit!, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Output, 1, &fmt, UInt32(MemoryLayout.size(ofValue: fmt))), "capture fmt")
        var abl = UnsafeMutablePointer<AudioBufferList>.allocate(capacity: 1)
        abl.pointee.mNumberBuffers = 1
        let capBytes = 8192 * channels * 4
        abl[0].mBuffers.mData = UnsafeMutableRawPointer.allocate(byteCount: capBytes, alignment: 16)
        abl[0].mBuffers.mDataByteSize = UInt32(capBytes)
        abl[0].mBuffers.mNumberChannels = UInt32(channels)
        captureABL = abl
        var cb = AURenderCallbackStruct(inputProc: coreCaptureCallback, inputProcRefCon: Unmanaged.passUnretained(src).toOpaque())
        try checkCore(AudioUnitSetProperty(unit!, kAudioOutputUnitProperty_SetInputCallback, kAudioUnitScope_Global, 1, &cb, UInt32(MemoryLayout.size(ofValue: cb))), "input cb")
        try checkCore(AudioUnitInitialize(unit!), "init capture")
        try checkCore(AudioOutputUnitStart(unit!), "start capture")
        src.unit = unit
        lock.lock(); sources[key] = src; lock.unlock()
        emit(["event": "log", "data": ["msg": "capture \(key) hw \(hwId) \(channels)ch"]])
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
        } else if let p = src.ioProc, let unit = src.unit {
            AudioOutputUnitStop(unit)
            AudioUnitUninitialize(unit)
            AudioComponentInstanceDispose(unit)
        }
        if src.aggID != kAudioObjectUnknown { AudioHardwareDestroyAggregateDevice(src.aggID) }
        if src.tapID != kAudioObjectUnknown { AudioHardwareDestroyProcessTap(src.tapID) }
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
    guard let abl = captureABL else { return noErr }
    abl[0].mBuffers.mDataByteSize = UInt32(captureCapacity)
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
    // capture already delivers the requested interleaved format at 48k
    src.ring.push(chunk, frames: chunk.count / channels)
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

var coreSessionRef: CoreSession?

/* --------------------------- process tap capture --------------------------- */

/* ------------------- TCC System Audio Recording SPI (AudioCap port) ------------------- */

typealias TCCPreflightFunc = @convention(c) (CFString, CFDictionary?) -> Int
typealias TCCRequestFunc = @convention(c) (CFString, CFDictionary?, @escaping (Bool) -> Void) -> Void

private var tccHandle: UnsafeMutableRawPointer? = {
    dlopen("/System/Library/PrivateFrameworks/TCC.framework/Versions/A/TCC", RTLD_NOW)
}()

func tccPreflightAudioCapture() -> Int {
    guard let handle = tccHandle, let sym = dlsym(handle, "TCCAccessPreflight") else { return -1 }
    let fn = unsafeBitCast(sym, to: TCCPreflightFunc.self)
    return fn("kTCCServiceAudioCapture" as CFString, nil) // 1 = denied, 0 = authorized, other = unknown
}

func tccRequestAudioCapture() -> Bool {
    guard let handle = tccHandle, let sym = dlsym(handle, "TCCAccessRequest") else {
        FileHandle.standardError.write("ww-audio: TCC.framework unavailable\n".data(using: .utf8)!)
        return false
    }
    let fn = unsafeBitCast(sym, to: TCCRequestFunc.self)
    let sem = DispatchSemaphore(value: 0)
    var granted = false
    DispatchQueue.global().async {
        fn("kTCCServiceAudioCapture" as CFString, nil) { ok in
            granted = ok
            sem.signal()
        }
    }
    // spin the main run loop while waiting for the TCC answer (the prompt needs it)
    let deadline = Date().addingTimeInterval(180)
    while Date() < deadline {
        _ = sem.wait(timeout: .now() + 0.05)
        if sem.wait(timeout: .now() ) == .success || granted { break }
        RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.05))
        if sem.wait(timeout: .now()) == .success { break }
    }
    return granted
}

func tapPropAddr(_ sel: AudioObjectPropertySelector) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress(mSelector: sel, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
}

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

let args = CommandLine.arguments
guard args.count >= 2 else { die("usage: ww-audio <list|processes|tap|tap-permission|capture|play|check|vol|fmt|default|loop> ...") }
switch args[1] {
case "list":
    listDevices()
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
case "check":
    // TCC / hardware self-check
    let micOnly = enumerateDeviceIds().filter { $0.inputs > 0 }
    FileHandle.standardError.write("== ww-audio 权限自检 ==\n".data(using: .utf8)!)
    // 1) try to open the default input device
    var addr = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultInputDevice, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var defIn = AudioDeviceID(0)
    var sz = UInt32(MemoryLayout<AudioDeviceID>.size)
    _ = AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &sz, &defIn)
    for d in micOnly.prefix(3) {
        var desc = AudioComponentDescription(componentType: kAudioUnitType_Output, componentSubType: kAudioUnitSubType_HALOutput, componentManufacturer: kAudioUnitManufacturer_Apple, componentFlags: 0, componentFlagsMask: 0)
        guard let comp = AudioComponentFindNext(nil, &desc) else { die("no HALOutput") }
        var unit: AudioUnit?
        check(AudioComponentInstanceNew(comp, &unit), "instanceNew")
        var enable: UInt32 = 1
        _ = AudioUnitSetProperty(unit!, kAudioOutputUnitProperty_EnableIO, kAudioUnitScope_Input, 1, &enable, 4)
        var disable: UInt32 = 0
        _ = AudioUnitSetProperty(unit!, kAudioOutputUnitProperty_EnableIO, kAudioUnitScope_Output, 0, &disable, 4)
        var dev = d.id
        let e = AudioUnitSetProperty(unit!, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0, &dev, 4)
        if e != noErr {
            FileHandle.standardError.write("[\(d.name)] 设置设备失败 OSStatus \(e) → 麦克风权限(TCC)未授予\n".data(using: .utf8)!)
        } else {
            FileHandle.standardError.write("[\(d.name)] 设备可打开 → 权限正常或为虚拟设备\n".data(using: .utf8)!)
        }
        AudioComponentInstanceDispose(unit!)
    }
    FileHandle.standardError.write(("responsible process 权限决定采集是否被静音。\n"
        + "若上方失败: 系统设置 → 隐私与安全性 → 麦克风 → 为 ZCode(或运行终端)开启，\n"
        + "必要时点 + 添加，然后重新运行本命令。\n").data(using: .utf8)!)
case "tap-permission":
    // Check / request the System Audio Recording TCC permission (AudioCap's approach).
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
        FileHandle.standardError.write("ww-audio: 权限状态未知，发起请求（若见弹窗请点“允许”）…\n".data(using: .utf8)!)
    }
    let ok = tccRequestAudioCapture()
    print(ok ? "GRANTED" : "DENIED")
    FileHandle.standardError.write((ok ? "ww-audio: 已授权 ✓\n" : "ww-audio: 未授权 ✗（被拒绝或超时）\n").data(using: .utf8)!)
    exit(ok ? 0 : 1)
case "processes":
    // CoreAudio-visible audio processes with their audio-active state.
    var addr = tapPropAddr(kAudioHardwarePropertyProcessObjectList)
    var size: UInt32 = 0
    _ = AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size)
    let count = Int(size) / MemoryLayout<AudioObjectID>.size
    var ids = [AudioObjectID](repeating: 0, count: count)
    _ = AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &ids)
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
        var bidAddr = tapPropAddr(kAudioProcessPropertyBundleID)
        var bid: CFString = "" as CFString
        var bsz = UInt32(MemoryLayout<CFString>.size)
        _ = withUnsafeMutablePointer(to: &bid) { AudioObjectGetPropertyData(id, &bidAddr, 0, nil, &bsz, $0) }
        let nameBuf = UnsafeMutablePointer<UInt8>.allocate(capacity: Int(MAXPATHLEN))
        let nameLen = pid > 0 ? proc_name(pid, nameBuf, UInt32(MAXPATHLEN)) : 0
        let procName = nameLen > 0 ? String(cString: nameBuf) : (bid as String)
        nameBuf.deallocate()
        out.append(["pid": Int(pid), "name": procName, "bundleId": bid as String, "audioActive": running != 0])
    }
    if let data = try? JSONSerialization.data(withJSONObject: out) {
        FileHandle.standardOutput.write(data)
    }
case "core":
    runCore()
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
