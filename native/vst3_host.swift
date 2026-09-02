// VST3 插件宿主 —— sonicanvas 图内 VST3 效果节点的运行时。
// 设计要点（与 clap_host/au_host/lv2_host 对称）：
//   · 无 SDK 链接、无 vendor 头：VST3 是 C++ COM 风格接口，但 ABI 上每个对象只是
//     「vtable 指针 + vtable 函数指针数组」—— 本文件按 pluginterfaces 头文件的声明
//     顺序以 Swift 直调 vtable 槽位（x86_64/arm64 上 C++ 虚函数 == C 调用约定）。
//   · vtable 槽位（自 FUnknown 起按声明顺序累计）：
//       FUnknown        0 queryInterface / 1 addRef / 2 release
//       IPluginBase     +3 initialize / +4 terminate
//       IComponent      5 getControllerClassId 6 setIoMode 7 getBusCount 8 getBusInfo
//                       9 getRoutingInfo 10 activateBus 11 setActive 12/13 setState/getState
//       IAudioProcessor 3 setBusArrangements 4 getBusArrangement 5 canProcessSampleSize
//                       6 getLatencySamples 7 setupProcessing 8 setProcessing 9 process
//                       10 getTailSamples（直接继承 FUnknown，无 IPluginBase 槽！）
//       IEditController 8 getParameterCount 9 getParameterInfo 12 normalizedParamToPlain
//                       13 plainParamToNormalized 14 getParamNormalized 15 setParamNormalized
//       IPluginFactory  4 countClasses 5 getClassInfo 6 createInstance（v2 +7 getClassInfo2）
//   · IID：16 字节 TUID。macOS 分支（COM_COMPATIBLE=0）FUID 打包为 4×uint32 各自大端
//     （funknown.cpp 实测校准；与 Windows GUID 字节序不同）。
//   · 流程：dlopen(.vst3 内层二进制) → GetPluginFactory → 枚举 "Audio Module Class"
//     → createInstance(IComponent) → initialize(宿主上下文) → setupProcessing →
//     主总线通道求和 → setActive。参数走 IEditController（plain↔normalized 换算 ——
//     GUI 滑杆显示真实值域）。
//   · 参数：ParamID=uint32（与 CLAP/AU/LV2 键型一致）；setParamNormalized 控制线程直设
//     （与 AU 同语义），变更同时入队（inputParameterChanges 最小实现，仅在有变更的拍次递送）。
//   · 渲染：ProcessData（kSample32；每总线 AudioBusBuffers = numChannels/silenceFlags/
//     channelBuffers32[channel]）。
//   · 许可：VST3 SDK 自 2025.10 起 MIT；本文件只按头文件 ABI 直调，不复制 SDK 代码。

import Darwin
import AppKit
import Foundation



// MARK: - 常量（tresult / 枚举 / IID）

private let kVstResultOk: Int32 = 0
private let kVstNoInterface: Int32 = Int32(bitPattern: 0x80000004) // macOS 分支（COM_COMPATIBLE=0）

private let kVstAudio: Int32 = 0        // MediaType
private let kVstInput: Int32 = 0        // BusDirection
private let kVstOutput: Int32 = 1
private let kVstMainBus: Int32 = 0      // BusType
private let kVstRealtime: Int32 = 0     // ProcessMode
private let kVstSample32: Int32 = 0     // SymbolicSampleSize
private let kVstParamIsHidden: Int32 = 1 << 4
private let kVstParamIsReadOnly: Int32 = 1 << 1

let kVst3MaxFrames = 8192
private let kVst3MaxBuses = 8
private let kVst3MaxChannels = 16 // 主总线通道求和上限

/// IID：DECLARE_CLASS_IID 四段 uint32，按 macOS 分支大端打包成 16 字节。
private func vstIID(_ l1: UInt32, _ l2: UInt32, _ l3: UInt32, _ l4: UInt32) -> [UInt8] {
    var out = [UInt8]()
    out.reserveCapacity(16)
    for v in [l1, l2, l3, l4] {
        out.append(UInt8((v >> 24) & 0xff)); out.append(UInt8((v >> 16) & 0xff))
        out.append(UInt8((v >> 8) & 0xff)); out.append(UInt8(v & 0xff))
    }
    return out
}

private let kIIDIComponent = vstIID(0xE831FF31, 0xF2D54301, 0x928EBBEE, 0x25697802)
private let kIIDIAudioProcessor = vstIID(0x42043F99, 0xB7DA453C, 0xA569E79D, 0x9AAEC33D)
private let kIIDIEditController = vstIID(0xDCD7BBE3, 0x7742448D, 0xA874AACC, 0x979C759E)
private let kIIDIConnectionPoint = vstIID(0x70A4156F, 0x6E6E4026, 0x989148BF, 0xAA60D8D1)
private let kIIDIPluginFactory2 = vstIID(0x0007B650, 0xF24B4C0B, 0xA464EDB9, 0xF00B2ABB)
private let kIIDFUnknown = vstIID(0x00000000, 0x00000000, 0xC0000000, 0x00000046)
private let kIIDIHostApplication = vstIID(0x58E595CC, 0xDB2D4969, 0x8B6AAF8C, 0x36A664E5)
private let kIIDIComponentHandler = vstIID(0x93A0BEA3, 0x0BD045DB, 0x8E890B0C, 0xC1E46AC6)


// MARK: - COM 基础（对象 = 指针 → [vtable 指针, ...函数指针]）

/// 读对象 vtable 第 slot 槽的函数指针并转成 C 函数类型。
private func vstSlot<T>(_ obj: UnsafeRawPointer, _ slot: Int, as type: T.Type) -> T {
    let vt = obj.load(as: UnsafeRawPointer.self)
    return (vt + slot * MemoryLayout<UnsafeRawPointer>.stride).load(as: T.self)
}

private typealias VstQueryInterfaceFn = @convention(c) (UnsafeRawPointer, UnsafePointer<UInt8>?, UnsafeMutablePointer<UnsafeMutableRawPointer?>?) -> Int32
private typealias VstReleaseFn = @convention(c) (UnsafeRawPointer) -> UInt32

/// queryInterface 取接口（成功返回非 nil；引用 +1 —— 由 ownedQIRefs 统一释放）。
private func vstQuery(_ obj: UnsafeRawPointer, _ iid: [UInt8]) -> UnsafeMutableRawPointer? {
    var out: UnsafeMutableRawPointer? = nil
    let st = vstSlot(obj, 0, as: VstQueryInterfaceFn.self)(obj, iid, &out)
    return st == kVstResultOk ? out : nil
}


// MARK: - 宿主侧对象（FUnknown 语义 + refCon 回指 Swift 盒子；对象头 = vtable 指针 + refCon）

private func hostRefCon(_ selfPtr: UnsafeRawPointer) -> UnsafeMutableRawPointer? {
    (selfPtr + 8).load(as: UnsafeMutableRawPointer?.self)
}

/// 宿主对象公共前三槽：queryInterface（认 FUnknown/IHostApplication）/addRef/release（恒 1 ——
/// 生命周期由实例持有，不做引用计数拆除）。
private func hostQueryInterface(_ selfPtr: UnsafeRawPointer, _ iid: UnsafePointer<UInt8>?, _ obj: UnsafeMutablePointer<UnsafeMutableRawPointer?>?) -> Int32 {
    guard let iid else { return kVstNoInterface }
    let bytes = UnsafeBufferPointer(start: iid, count: 16)
    let match = [kIIDFUnknown, kIIDIHostApplication].contains { expected in
        zip(bytes, expected).allSatisfy { $0.0 == $0.1 }
    }
    if match {
        obj?.pointee = UnsafeMutableRawPointer(mutating: selfPtr)
        return kVstResultOk
    }
    obj?.pointee = nil
    return kVstNoInterface
}
private func hostAddRef(_: UnsafeRawPointer) -> UInt32 { 1 }
private func hostRelease(_: UnsafeRawPointer) -> UInt32 { 1 }

/// @convention(c) 函数值 → 裸指针（vtable 槽位存储用；Swift 函数需经闭包字面量包装）。
private func cfn<T>(_ fn: T) -> UnsafeRawPointer { unsafeBitCast(fn, to: UnsafeRawPointer.self) }

private func allocHostObj(_ vtbl: UnsafeMutablePointer<UnsafeRawPointer>, refCon: UnsafeMutableRawPointer?) -> UnsafeMutableRawPointer {
    let obj = UnsafeMutableRawPointer.allocate(byteCount: 16, alignment: 8)
    obj.storeBytes(of: UnsafeRawPointer(vtbl), as: UnsafeRawPointer.self)
    (obj + 8).storeBytes(of: refCon, as: UnsafeMutableRawPointer?.self)
    return obj
}

/// 宿主上下文（IHostApplication：initialize(context) 传入；DPF 会查名字）。
private let kVst3HostNameUnits: [UInt16] = Array("sonicanvas".utf16)

private final class Vst3HostContext {
    let obj: UnsafeMutableRawPointer
    private let vtbl: UnsafeMutablePointer<UnsafeRawPointer>

    init() {
        typealias GetNameFn = @convention(c) (UnsafeRawPointer, UnsafeMutablePointer<UInt16>?) -> Int32
        typealias CreateInstFn = @convention(c) (UnsafeRawPointer, UnsafePointer<UInt8>?, UnsafePointer<UInt8>?, UnsafeMutablePointer<UnsafeMutableRawPointer?>?) -> Int32
        vtbl = UnsafeMutablePointer<UnsafeRawPointer>.allocate(capacity: 5)
        vtbl[0] = cfn({ hostQueryInterface($0, $1, $2) } as VstQueryInterfaceFn)
        vtbl[1] = cfn({ hostAddRef($0) } as (@convention(c) (UnsafeRawPointer) -> UInt32))
        vtbl[2] = cfn({ hostRelease($0) } as (@convention(c) (UnsafeRawPointer) -> UInt32))
        vtbl[3] = cfn({ _, out in
            guard let out else { return kVstResultOk }
            for (i, u) in kVst3HostNameUnits.enumerated() where i < 127 { out[i] = u }
            return kVstResultOk
        } as GetNameFn)
        vtbl[4] = cfn({ _, _, _, _ in kVstNoInterface } as CreateInstFn)
        obj = allocHostObj(vtbl, refCon: nil)
    }

    deinit {
        obj.deallocate()
        vtbl.deallocate()
    }
}


// MARK: - IComponentHandler（原生编辑器 → 宿主的参数编辑通道）

/// 插件 GUI 的旋钮/滑杆操作经 performEdit(normalized) 通知宿主 —— **不转发处理器就听不见**：
/// VST3 里控制器与处理器分离，GUI 只改控制器状态。转发链：performEdit → normalized→plain
/// → queueParams（影子 + processor 参数队列）→ nativeEditSink（回流 daemon 持久化，
/// 简易卡片滑杆同步）。beginEdit/endEdit（自动化手势）与 restartComponent 认可即可。
private final class Vst3ComponentHandler {
    let obj: UnsafeMutableRawPointer
    private let vtbl: UnsafeMutablePointer<UnsafeRawPointer>
    private let box: Unmanaged<Vst3HandlerBox>

    init(instance: Vst3Instance) {
        typealias EditFn = @convention(c) (UnsafeRawPointer, UInt32) -> Int32
        typealias PerformFn = @convention(c) (UnsafeRawPointer, UInt32, Double) -> Int32
        typealias RestartFn = @convention(c) (UnsafeRawPointer, Int32) -> Int32
        box = Unmanaged.passRetained(Vst3HandlerBox(instance: instance))
        vtbl = UnsafeMutablePointer<UnsafeRawPointer>.allocate(capacity: 7)
        vtbl[0] = cfn({ selfPtr, iid, out in
            guard let iid else { return kVstNoInterface }
            let bytes = UnsafeBufferPointer(start: iid, count: 16)
            let ok = [kIIDFUnknown, kIIDIComponentHandler].contains { exp in
                zip(bytes, exp).allSatisfy { $0.0 == $0.1 }
            }
            if ok { out?.pointee = UnsafeMutableRawPointer(mutating: selfPtr); return kVstResultOk }
            out?.pointee = nil
            return kVstNoInterface
        } as VstQueryInterfaceFn)
        vtbl[1] = cfn({ hostAddRef($0) } as (@convention(c) (UnsafeRawPointer) -> UInt32))
        vtbl[2] = cfn({ hostRelease($0) } as (@convention(c) (UnsafeRawPointer) -> UInt32))
        vtbl[3] = cfn({ _, _ in kVstResultOk } as EditFn) // beginEdit
        vtbl[4] = cfn({ selfPtr, id, norm in // performEdit
            guard let rc = hostRefCon(selfPtr) else { return kVstResultOk }
            Unmanaged<Vst3HandlerBox>.fromOpaque(rc).takeUnretainedValue().instance?
                .nativeParamEdited(id: id, normalized: norm)
            return kVstResultOk
        } as PerformFn)
        vtbl[5] = cfn({ _, _ in kVstResultOk } as EditFn) // endEdit
        vtbl[6] = cfn({ _, _ in kVstResultOk } as RestartFn) // restartComponent
        obj = allocHostObj(vtbl, refCon: box.toOpaque())
    }

    deinit {
        obj.deallocate()
        vtbl.deallocate()
        box.release()
    }
}

private final class Vst3HandlerBox {
    weak var instance: Vst3Instance? // weak：实例持 handler，避免环
    init(instance: Vst3Instance) { self.instance = instance }
}


// MARK: - 参数变更队列（宿主实现 IParameterChanges / IParamValueQueue）

/// 控制线程入队、音频线程取走的参数变更集（normalized 值）。
final class Vst3ParamEventSet {
    private var ids: [UInt32] = []
    private var values: [Double] = []
    private let lock = NSLock()

    func add(_ id: UInt32, _ norm: Double) {
        lock.lock()
        if let i = ids.firstIndex(of: id) { values[i] = norm } else { ids.append(id); values.append(norm) }
        lock.unlock()
    }

    func takeAll() -> [(UInt32, Double)] {
        lock.lock()
        let out = Array(zip(ids, values))
        ids.removeAll(); values.removeAll()
        lock.unlock()
        return out
    }
}

/// 单参数队列盒子（对象头 refCon 指向它；每拍最多一个变更点 @ sample 0）。
private final class Vst3QueueBox {
    var id: UInt32
    var value: Double = 0
    init(id: UInt32) { self.id = id }
}

private final class Vst3ParamHostObjects {
    let events = Vst3ParamEventSet()
    let queueObjs: [UnsafeMutableRawPointer] // 每槽一个队列对象（id 固定，值每拍填）
    let changesObj: UnsafeMutableRawPointer
    private var vtbls: [UnsafeMutablePointer<UnsafeRawPointer>] = []
    private var boxes: [Unmanaged<Vst3QueueBox>] = []

    init(count: Int) {
        typealias QueueGetIdFn = @convention(c) (UnsafeRawPointer) -> UInt32
        typealias QueueGetPointCountFn = @convention(c) (UnsafeRawPointer) -> Int32
        typealias QueueGetPointFn = @convention(c) (UnsafeRawPointer, Int32, UnsafeMutablePointer<Int32>?, UnsafeMutablePointer<Double>?) -> Int32
        typealias QueueAddPointFn = @convention(c) (UnsafeRawPointer, Int32, Double, UnsafeMutablePointer<Int32>?) -> Int32
        typealias ChangesGetCountFn = @convention(c) (UnsafeRawPointer) -> Int32
        typealias ChangesGetDataFn = @convention(c) (UnsafeRawPointer, Int32) -> UnsafeMutableRawPointer?
        typealias ChangesAddDataFn = @convention(c) (UnsafeRawPointer, UnsafePointer<UInt32>?, UnsafeMutablePointer<Int32>?) -> UnsafeMutableRawPointer?

        var objs: [UnsafeMutableRawPointer] = []
        for _ in 0..<max(1, count) {
            let vt = UnsafeMutablePointer<UnsafeRawPointer>.allocate(capacity: 7)
            // IParamValueQueue：0-2 FUnknown + 3 getParameterId + 4 getPointCount + 5 getPoint + 6 addPoint
            vt[0] = cfn({ hostQueryInterface($0, $1, $2) } as VstQueryInterfaceFn)
            vt[1] = cfn({ hostAddRef($0) } as (@convention(c) (UnsafeRawPointer) -> UInt32))
            vt[2] = cfn({ hostRelease($0) } as (@convention(c) (UnsafeRawPointer) -> UInt32))
            vt[3] = cfn({ selfPtr in
                hostRefCon(selfPtr).map { Unmanaged<Vst3QueueBox>.fromOpaque($0).takeUnretainedValue().id } ?? 0
            } as QueueGetIdFn)
            vt[4] = cfn({ _ in 1 } as QueueGetPointCountFn)
            vt[5] = cfn({ selfPtr, idx, sampleOffset, value in
                guard idx == 0, let sampleOffset, let value else { return kVstResultOk }
                sampleOffset.pointee = 0
                if let box = hostRefCon(selfPtr) {
                    value.pointee = Unmanaged<Vst3QueueBox>.fromOpaque(box).takeUnretainedValue().value
                }
                return kVstResultOk
            } as QueueGetPointFn)
            vt[6] = cfn({ _, _, _, _ in kVstResultOk } as QueueAddPointFn)
            let box = Unmanaged.passRetained(Vst3QueueBox(id: 0))
            boxes.append(box)
            objs.append(allocHostObj(vt, refCon: UnsafeMutableRawPointer(box.toOpaque())))
            vtbls.append(vt)
        }
        queueObjs = objs

        // IParameterChanges：0-2 FUnknown + 3 getParameterCount + 4 getParameterData + 5 addParameterData
        let vt = UnsafeMutablePointer<UnsafeRawPointer>.allocate(capacity: 6)
        vt[0] = cfn({ selfPtr, iid, obj in
            // 参数对象只认 FUnknown（插件不会 QI 别的）
            guard let iid else { return kVstNoInterface }
            let bytes = UnsafeBufferPointer(start: iid, count: 16)
            if zip(bytes, kIIDFUnknown).allSatisfy({ $0.0 == $0.1 }) {
                obj?.pointee = UnsafeMutableRawPointer(mutating: selfPtr)
                return kVstResultOk
            }
            obj?.pointee = nil
            return kVstNoInterface
        } as VstQueryInterfaceFn)
        vt[1] = cfn({ hostAddRef($0) } as (@convention(c) (UnsafeRawPointer) -> UInt32))
        vt[2] = cfn({ hostRelease($0) } as (@convention(c) (UnsafeRawPointer) -> UInt32))
        vt[3] = cfn({ selfPtr in
            guard let box = hostRefCon(selfPtr) else { return 0 }
            let host = Unmanaged<Vst3ParamHostSelfBox>.fromOpaque(box).takeUnretainedValue().objects
            return Int32(host.activeCount)
        } as ChangesGetCountFn)
        let getDataFn: ChangesGetDataFn = { selfPtr, idx in
            guard let box = hostRefCon(selfPtr) else { return nil }
            let host = Unmanaged<Vst3ParamHostSelfBox>.fromOpaque(box).takeUnretainedValue().objects
            if idx >= 0 && Int(idx) < host.activeCount { return host.queueObjs[Int(idx)] }
            return nil
        }
        vt[4] = cfn(getDataFn)
        let addDataFn: ChangesAddDataFn = { selfPtr, idPtr, index in
            guard let box = hostRefCon(selfPtr), let idPtr else { return nil }
            let host = Unmanaged<Vst3ParamHostSelfBox>.fromOpaque(box).takeUnretainedValue().objects
            let id = UnsafeRawPointer(idPtr).assumingMemoryBound(to: UInt32.self).pointee
            for (i, q) in host.queueObjs.enumerated() {
                let qb = hostRefCon(q).map { Unmanaged<Vst3QueueBox>.fromOpaque($0).takeUnretainedValue() }
                if qb?.id == id, i < host.activeCount {
                    index?.pointee = Int32(i)
                    return q
                }
            }
            return nil
        }
        vt[5] = cfn(addDataFn)
        changesObj = allocHostObj(vt, refCon: nil)
        vtbls.append(vt)
        eventsBox = Unmanaged.passRetained(events)
        // 存储属性齐后写入 selfBox（回调经 refCon 取回宿主对象）
        let selfBox = Unmanaged.passRetained(Vst3ParamHostSelfBox(objects: self)).toOpaque()
        (changesObj + 8).storeBytes(of: UnsafeMutableRawPointer(selfBox), as: UnsafeMutableRawPointer?.self)
    }

    /// 本拍活跃变更数（音频线程填完队列对象后设置；process 后清零）
    var activeCount = 0
    private let eventsBox: Unmanaged<Vst3ParamEventSet>

    deinit {
        eventsBox.release()
        for b in boxes { b.release() }
        changesObj.deallocate()
        for vt in vtbls { vt.deallocate() }
        for q in queueObjs { q.deallocate() }
        // selfBox 泄漏到进程结束（对象生命周期与宿主对象绑定，无从取回 —— 8 字节级，可忽略）
    }
}

private final class Vst3ParamHostSelfBox {
    let objects: Vst3ParamHostObjects
    init(objects: Vst3ParamHostObjects) { self.objects = objects }
}


// MARK: - 库句柄（dlopen 缓存；GetPluginFactory）

final class Vst3Library {
    static let lock = NSLock()
    static var cache: [String: Vst3Library] = [:]

    let path: String
    let factory: UnsafeMutableRawPointer // IPluginFactory*（模块所有，不 release）
    private let cfBundle: CFBundle? // bundleEntry 的实参 —— 模块生命周期内持有（不 bundleExit，同不 dlclose）

    static func open(bundlePath: String) throws -> Vst3Library {
        // .vst3 bundle：Contents/MacOS/* 内层二进制（与 .clap 同布局）；也容忍单文件
        let binary = bundleBinary(path: bundlePath) ?? bundlePath
        let key = URL(fileURLWithPath: binary).resolvingSymlinksInPath().path
        lock.lock()
        if let lib = cache[key] { lock.unlock(); return lib }
        lock.unlock()
        guard let h = dlopen(key, RTLD_NOW | RTLD_LOCAL) else {
            throw CoreError.plugin("dlopen 失败: \(String(cString: dlerror()))")
        }
        guard let sym = dlsym(h, "GetPluginFactory") else {
            dlclose(h)
            throw CoreError.plugin("缺少 GetPluginFactory 符号（不是 VST3 插件）")
        }
        // macOS VST3 模块生命周期：bundleEntry(CFBundleRef) 初始化插件描述符（DPF 在此建
        // sPlugin 并生成类 TUID —— 不调则 getClassInfo 内空指针崩溃；实测 Dragonfly VST3）。
        // （Windows=InitDll / Linux=ModuleEntry；macOS 恒为 bundleEntry/bundleExit）
        // 实参必须是 **CFBundleRef**（VST3 SDK macmain.cpp 契约）：旧实现传 char* 路径 ——
        // DPF 忽略参数侥幸能跑，JUCE 系（Surge/Vital/Krotos）把它当 CFBundle 解引用，
        // 枚举子进程整批 SIGTRAP（backlog「VST3 全崩」的根因）。
        var bundleRef: CFBundle?
        if let entrySym = dlsym(h, "bundleEntry") {
            typealias EntryFn = @convention(c) (UnsafeRawPointer?) -> Bool
            let entry = unsafeBitCast(entrySym, to: EntryFn.self)
            var isDir: ObjCBool = false
            if FileManager.default.fileExists(atPath: bundlePath, isDirectory: &isDir), isDir.boolValue {
                bundleRef = CFBundleCreate(kCFAllocatorDefault, URL(fileURLWithPath: bundlePath) as CFURL)
            }
            let arg = bundleRef.map { UnsafeRawPointer(Unmanaged.passUnretained($0).toOpaque()) }
            let ok = entry(arg) // 单文件模块（无 bundle）传 NULL —— 按惯例被忽略
            if !ok {
                dlclose(h)
                throw CoreError.plugin("bundleEntry() 失败")
            }
        }
        typealias FactoryFn = @convention(c) () -> UnsafeMutableRawPointer?
        let fn = unsafeBitCast(sym, to: FactoryFn.self) // 函数符号：dlsym 值即函数地址
        guard let fac = fn() else {
            dlclose(h)
            throw CoreError.plugin("GetPluginFactory() 返回空")
        }
        let lib = Vst3Library(path: key, factory: fac, cfBundle: bundleRef)
        lock.lock(); cache[key] = lib; lock.unlock()
        return lib
    }

    private init(path: String, factory: UnsafeMutableRawPointer, cfBundle: CFBundle?) {
        self.path = path
        self.factory = factory
        self.cfBundle = cfBundle
    }
}


// MARK: - 类枚举（PClassInfo / PClassInfo2）

struct Vst3ClassMeta {
    var cid: [UInt8] // 16 字节
    var name: String
    var vendor: String
    var version: String
    var subCategories: String
}

private func fixedCStr8(_ ptr: UnsafeRawPointer, _ max: Int) -> String {
    let buf = UnsafeBufferPointer(start: ptr.assumingMemoryBound(to: CChar.self), count: max)
    var s = ""
    for c in buf { if c == 0 { break }; s += String(UnicodeScalar(UInt8(bitPattern: c))) }
    return s
}

private func fixedCStr16(_ ptr: UnsafeRawPointer, _ maxChars: Int) -> String {
    let units = UnsafeBufferPointer(start: ptr.assumingMemoryBound(to: UInt16.self), count: maxChars)
    var arr: [UInt16] = []
    for u in units { if u == 0 { break }; arr.append(u) }
    return String(utf16CodeUnits: arr, count: arr.count)
}

private let kVstCategoryAudioModule = "Audio Module Class"

/// 枚举工厂内全部 "Audio Module Class" 类（优先 PClassInfo2 拿厂商/版本）。
func vst3EnumerateClasses(factory: UnsafeMutableRawPointer) -> [Vst3ClassMeta] {
    typealias CountFn = @convention(c) (UnsafeRawPointer) -> Int32
    typealias GetInfoFn = @convention(c) (UnsafeRawPointer, Int32, UnsafeMutablePointer<UInt8>?) -> Int32
    typealias GetInfo2Fn = @convention(c) (UnsafeRawPointer, Int32, UnsafeMutablePointer<UInt8>?) -> Int32

    let fac = UnsafeRawPointer(factory)
    let count = vstSlot(fac, 4, as: CountFn.self)(fac)
    guard count > 0 else { return [] }
    let factory2 = vstQuery(fac, kIIDIPluginFactory2)
    var out: [Vst3ClassMeta] = []
    for i in 0..<count {
        // PClassInfo：cid[16] + cardinality(i32) + category char8[32] + name char8[64] = 120 字节
        var info1 = [UInt8](repeating: 0, count: 120)
        let st = info1.withUnsafeMutableBufferPointer { buf in
            vstSlot(fac, 5, as: GetInfoFn.self)(fac, i, buf.baseAddress)
        }
        guard st == kVstResultOk else { continue }
        let category = fixedCStr8(info1.withUnsafeBufferPointer { UnsafeRawPointer($0.baseAddress! + 20) }, 32)
        guard category == kVstCategoryAudioModule else { continue }
        let cid = Array(info1[0..<16])
        var meta = Vst3ClassMeta(cid: cid,
                                 name: fixedCStr8(info1.withUnsafeBufferPointer { UnsafeRawPointer($0.baseAddress! + 52) }, 64),
                                 vendor: "", version: "", subCategories: "")
        // PClassInfo2（440B）：name@52, flags@116, subCat@120, vendor@248, version@312, sdk@376
        if let f2 = factory2 {
            var info2 = [UInt8](repeating: 0, count: 440)
            let st2 = info2.withUnsafeMutableBufferPointer { buf in
                vstSlot(UnsafeRawPointer(f2), 7, as: GetInfo2Fn.self)(UnsafeRawPointer(f2), i, buf.baseAddress)
            }
            if st2 == kVstResultOk {
                meta.name = fixedCStr8(info2.withUnsafeBufferPointer { UnsafeRawPointer($0.baseAddress! + 52) }, 64)
                meta.subCategories = fixedCStr8(info2.withUnsafeBufferPointer { UnsafeRawPointer($0.baseAddress! + 120) }, 128)
                meta.vendor = fixedCStr8(info2.withUnsafeBufferPointer { UnsafeRawPointer($0.baseAddress! + 248) }, 64)
                meta.version = fixedCStr8(info2.withUnsafeBufferPointer { UnsafeRawPointer($0.baseAddress! + 312) }, 64)
            }
        }
        out.append(meta)
    }
    return out
}

private func cidHex(_ cid: [UInt8]) -> String { cid.map { String(format: "%02x", $0) }.joined() }
private func cidFromHex(_ hex: String) -> [UInt8]? {
    var out: [UInt8] = []
    var it = hex.makeIterator()
    while out.count < 16 {
        guard let h = it.next(), let l = it.next(),
              let hv = UInt8(String(h) + String(l), radix: 16) else { return nil }
        out.append(hv)
    }
    return out
}


// MARK: - VST3 实例

final class Vst3Instance: @unchecked Sendable {
    let identity: String // "vst3|<bundle>#<cidHex>"
    let pluginName: String
    let inChannels: Int
    let outChannels: Int
    let latency: Int
    var lastError: String?
    var controller: UnsafeMutableRawPointer? // internal：探测读参数表

    private let hostContext = Vst3HostContext()
    private let paramHost: Vst3ParamHostObjects
    private var component: UnsafeMutableRawPointer? // createInstance 持有引用
    private var audioProcessor: UnsafeMutableRawPointer? // QI 引用（ownedQIRefs 释放）
    private var controllerOwned = false // controller 是否为 createInstance 所得（QI 所得不释放）
    private var ownedQIRefs: [UnsafeMutableRawPointer] = []

    // 参数影子（plain 值域；normalized 转换经 controller）
    private var paramMeta: [UInt32: (min: Double, max: Double)] = [:]
    private var paramValues: [UInt32: Double] = [:] // plain
    private let paramLock = NSLock()

    // 原生编辑器（主线程触碰）：IPlugView + IComponentHandler + 参数编辑回流
    fileprivate var plugView: UnsafeMutableRawPointer? // createView 所得（+1，removed 后 release）
    private var componentHandler: Vst3ComponentHandler?
    fileprivate var nativeEditSink: ((UInt32, Double) -> Void)?

    // 渲染 scratch：平面声道（in 前 8 / out 后 8）+ 每总线 AudioBusBuffers + 每总线声道指针数组
    private var inBusArr: [Int] = [] // 各主输入总线通道数
    private var outBusArr: [Int] = []
    private let plane: UnsafeMutablePointer<Float32>
    private var abInStorage: UnsafeMutableRawPointer? // bus×24B
    private var abOutStorage: UnsafeMutableRawPointer?
    private var chPtrArrays: [UnsafeMutableRawPointer] = [] // 每总线的 channelBuffers32 数组
    private var processData: UnsafeMutableRawPointer? // 64B
    private var processingStarted = false

    init(bundlePath: String, cidHexString: String, log: ((String) -> Void)? = nil) throws {
        self.identity = pluginIdentity(format: "vst3", path: bundlePath, pluginID: cidHexString)
        let lib = try Vst3Library.open(bundlePath: bundlePath)
        guard let cid = cidFromHex(cidHexString) else { throw CoreError.plugin("VST3 cid 非法: \(cidHexString)") }

        let classes = vst3EnumerateClasses(factory: lib.factory)
        guard let meta = classes.first(where: { $0.cid == cid }) ?? classes.first else {
            throw CoreError.plugin("工厂内无此类（可能已升级变更）")
        }
        self.pluginName = meta.name.isEmpty ? cidHexString : meta.name

        // createInstance(cid, IComponent)（IPluginFactory 槽 6）
        var comp: UnsafeMutableRawPointer? = nil
        let st = kIIDIComponent.withUnsafeBufferPointer { iidBuf in
            cid.withUnsafeBufferPointer { cidBuf in
                comp = Vst3Instance.createInstance(factory: lib.factory, cid: cidBuf.baseAddress!, iid: iidBuf.baseAddress!)
                return comp != nil
            }
        }
        guard st, let component = comp else { throw CoreError.plugin("createInstance(IComponent) 失败") }
        self.component = component

        // component.initialize(宿主上下文)（槽 3）
        if Self.vstCall_i32(component, 3, hostContext.obj) != kVstResultOk {
            vstSlot(component, 2, as: VstReleaseFn.self)(component)
            self.component = nil
            throw CoreError.plugin("component.initialize 失败")
        }

        // IAudioProcessor（QI）+ setupProcessing（槽 7：realtime/32bit/48k/maxFrames）
        guard let ap = vstQuery(component, kIIDIAudioProcessor) else {
            throw CoreError.plugin("无 IAudioProcessor（非音频效果器？）")
        }
        ownedQIRefs.append(ap)
        audioProcessor = ap
        var setup = [UInt8](repeating: 0, count: 24)
        setup.withUnsafeMutableBytes { raw in
            let p = raw.baseAddress!
            p.storeBytes(of: kVstRealtime, as: Int32.self)
            (p + 4).storeBytes(of: kVstSample32, as: Int32.self)
            (p + 8).storeBytes(of: Int32(kVst3MaxFrames), as: Int32.self)
            (p + 16).storeBytes(of: Double(48000), as: Double.self)
        }
        let sst = setup.withUnsafeBytes { raw in
            Self.vstCall_i32(ap, 7, UnsafeMutableRawPointer(mutating: raw.baseAddress!))
        }
        guard sst == kVstResultOk else { throw CoreError.plugin("setupProcessing 失败") }

        // 总线：主（Main）总线求和通道数；激活全部音频主总线
        func collectBuses(_ dir: Int32) -> [Int] {
            let n = Self.vstCall_i32ret(component, 7, kVstAudio, dir) // getBusCount
            var chans: [Int] = []
            for i in 0..<min(Int(n), kVst3MaxBuses) {
                var info = [UInt8](repeating: 0, count: 280) // 4×i32 + String128(256) + u32 flags
                let st = info.withUnsafeMutableBufferPointer { buf in
                    Self.vstCallBusInfo(component, 8, kVstAudio, dir, Int32(i), buf.baseAddress)
                }
                    guard st == kVstResultOk else { continue }
                // BusInfo（276B）：media@0 dir@4 channelCount@8 name@12(char16[128]=256B) busType@268 flags@272
                let busType = info.withUnsafeBytes { $0.load(fromByteOffset: 268, as: Int32.self) }
                let ch = info.withUnsafeBytes { $0.load(fromByteOffset: 8, as: Int32.self) }
                guard busType == kVstMainBus, ch > 0 else { continue }
                _ = Self.vstCall_i32(component, 10, [kVstAudio, dir, Int32(i), Int32(1)]) // activateBus
                chans.append(Int(ch))
            }
            return chans
        }
        inBusArr = collectBuses(kVstInput)
        outBusArr = collectBuses(kVstOutput)
        let totalIn = inBusArr.reduce(0, +)
        let totalOut = outBusArr.reduce(0, +)
        guard totalIn > 0 else {
            throw CoreError.plugin("该插件没有音频输入总线（乐器插件需要 MIDI，暂不支持）")
        }
        guard totalIn <= kVst3MaxChannels, totalOut <= kVst3MaxChannels else {
            throw CoreError.plugin("音频通道数超限（>16）")
        }
        self.inChannels = totalIn
        self.outChannels = totalOut

        // 控制器（分离类或单体 QI）+ 参数表
        paramHost = Vst3ParamHostObjects(count: 128)
        let ctrl = Vst3Instance.makeController(component: component, factory: lib.factory,
                                               hostContext: hostContext, refs: &ownedQIRefs,
                                               owned: &controllerOwned)
        self.controller = ctrl

        // setActive(true)（槽 11）
        _ = Self.vstCall_i32(component, 11, Int32(1))

        // 延迟（IAudioProcessor 槽 6 = getLatencySamples）
        self.latency = Int(Self.vstCall_u32ret(ap, 6))


        // 渲染 scratch。平面按 totalIn + totalOut 实际分配：输入区 [0, totalIn)、输出区
        // [totalIn, totalIn+totalOut)，各总线顺排。旧布局固定「输入占 0–7、输出从 8 起、
        // 总共 16 声道」——16 声道输出总线会拿到指向第 23 声道的越界指针交给插件写
        //（二阶/三阶 Ambisonics 恰好过 16 上限校验），输入第 9 声道起则与输出区重叠。
        plane = UnsafeMutablePointer<Float32>.allocate(capacity: (totalIn + totalOut) * kVst3MaxFrames)
        plane.initialize(repeating: 0, count: (totalIn + totalOut) * kVst3MaxFrames)
        abInStorage = UnsafeMutableRawPointer.allocate(byteCount: kVst3MaxBuses * 24, alignment: 8)
        abOutStorage = UnsafeMutableRawPointer.allocate(byteCount: kVst3MaxBuses * 24, alignment: 8)
        memset(abInStorage!, 0, kVst3MaxBuses * 24)
        memset(abOutStorage!, 0, kVst3MaxBuses * 24)
        configureBuses(abInStorage!, channels: inBusArr, startChannel: 0)
        configureBuses(abOutStorage!, channels: outBusArr, startChannel: totalIn)
        // ProcessData（80B）：mode@0 symbolic@4 nframes@8 numIn@12 numOut@16（pad@20）
        // inputs@24 outputs@32 inParams@40 outParams@48 inEvents@56 outEvents@64 ctx@72
        processData = UnsafeMutableRawPointer.allocate(byteCount: 80, alignment: 8)
        memset(processData!, 0, 80)
        loadParamTable() // 存储属性齐备后加载参数表

        // IComponentHandler（槽 16 setComponentHandler）：原生编辑器的参数编辑经此
        // 回流处理器（不设则 GUI 拧旋钮只改控制器状态 —— 听不见）
        if let ctrl = controller {
            let handler = Vst3ComponentHandler(instance: self)
            componentHandler = handler
            _ = Self.vstCall_i32(ctrl, 16, UnsafeRawPointer(handler.obj))
        }
    }

    deinit {
        if let ap = audioProcessor, let comp = component {
            _ = Self.vstCallNoArg_i32(ap, 8, false) // setProcessing(false)
            _ = Self.vstCall_i32(comp, 11, Int32(0)) // setActive(false)
        }
        for ref in ownedQIRefs.reversed() {
            vstSlot(ref, 2, as: VstReleaseFn.self)(ref)
        }
        if let ctrl = controller, controllerOwned {
            _ = Self.vstCallTerminate(ctrl) // IPluginBase::terminate
            vstSlot(ctrl, 2, as: VstReleaseFn.self)(ctrl)
        }
        if let comp = component {
            _ = Self.vstCallTerminate(comp)
            vstSlot(comp, 2, as: VstReleaseFn.self)(comp)
        }
        plane.deallocate()
        abInStorage?.deallocate()
        abOutStorage?.deallocate()
        for a in chPtrArrays { a.deallocate() }
        processData?.deallocate()
    }

    /// (self, TBool) -> i32（setProcessing）
    private static func vstCallNoArg_i32(_ obj: UnsafeMutableRawPointer, _ slot: Int, _ state: Bool) -> Int32 {
        typealias Fn = @convention(c) (UnsafeRawPointer, Int32) -> Int32
        return vstSlot(UnsafeRawPointer(obj), slot, as: Fn.self)(UnsafeRawPointer(obj), state ? 1 : 0)
    }

    /// IPluginBase::terminate（无参）
    private static func vstCallTerminate(_ obj: UnsafeMutableRawPointer) -> Int32 {
        typealias Fn = @convention(c) (UnsafeRawPointer) -> Int32
        return vstSlot(UnsafeRawPointer(obj), 4, as: Fn.self)(UnsafeRawPointer(obj))
    }

    // MARK: vtable 调用包装（按签名形态）

    private static func createInstance(factory: UnsafeMutableRawPointer, cid: UnsafePointer<UInt8>, iid: UnsafePointer<UInt8>) -> UnsafeMutableRawPointer? {
        typealias Fn = @convention(c) (UnsafeRawPointer, UnsafePointer<UInt8>?, UnsafePointer<UInt8>?, UnsafeMutablePointer<UnsafeMutableRawPointer?>?) -> Int32
        var out: UnsafeMutableRawPointer? = nil
        let st = vstSlot(UnsafeRawPointer(factory), 6, as: Fn.self)(UnsafeRawPointer(factory), cid, iid, &out)
        return st == kVstResultOk ? out : nil
    }

    /// (self, ptr) -> i32
    private static func vstCall_i32(_ obj: UnsafeMutableRawPointer, _ slot: Int, _ arg: UnsafeRawPointer?) -> Int32 {
        typealias Fn = @convention(c) (UnsafeRawPointer, UnsafeRawPointer?) -> Int32
        return vstSlot(UnsafeRawPointer(obj), slot, as: Fn.self)(UnsafeRawPointer(obj), arg)
    }
    private static func vstCall_i32(_ obj: UnsafeMutableRawPointer, _ slot: Int, _ arg: Int32) -> Int32 {
        typealias Fn = @convention(c) (UnsafeRawPointer, Int32) -> Int32
        return vstSlot(UnsafeRawPointer(obj), slot, as: Fn.self)(UnsafeRawPointer(obj), arg)
    }
    /// (self, a, b) -> i32
    private static func vstCall_i32ret(_ obj: UnsafeMutableRawPointer, _ slot: Int, _ a: Int32, _ b: Int32) -> Int32 {
        typealias Fn = @convention(c) (UnsafeRawPointer, Int32, Int32) -> Int32
        return vstSlot(UnsafeRawPointer(obj), slot, as: Fn.self)(UnsafeRawPointer(obj), a, b)
    }
    /// (self) -> u32
    private static func vstCall_u32ret(_ obj: UnsafeMutableRawPointer, _ slot: Int) -> UInt32 {
        typealias Fn = @convention(c) (UnsafeRawPointer) -> UInt32
        return vstSlot(UnsafeRawPointer(obj), slot, as: Fn.self)(UnsafeRawPointer(obj))
    }
    /// (self, type, dir, idx, BusInfo*) -> i32
    private static func vstCallBusInfo(_ obj: UnsafeMutableRawPointer, _ slot: Int, _ t: Int32, _ d: Int32, _ i: Int32, _ info: UnsafeMutablePointer<UInt8>?) -> Int32 {
        typealias Fn = @convention(c) (UnsafeRawPointer, Int32, Int32, Int32, UnsafeMutablePointer<UInt8>?) -> Int32
        return vstSlot(UnsafeRawPointer(obj), slot, as: Fn.self)(UnsafeRawPointer(obj), t, d, i, info)
    }
    /// (self, a, b, c, d) -> i32（activateBus）
    private static func vstCall_i32(_ obj: UnsafeMutableRawPointer, _ slot: Int, _ args: [Int32]) -> Int32 {
        typealias Fn = @convention(c) (UnsafeRawPointer, Int32, Int32, Int32, Int32) -> Int32
        return vstSlot(UnsafeRawPointer(obj), slot, as: Fn.self)(UnsafeRawPointer(obj), args[0], args[1], args[2], args[3])
    }
    /// (self, u32, f64) -> f64（plain↔normalized 换算）
    private static func vstCallParamF64(_ obj: UnsafeMutableRawPointer, _ slot: Int, _ id: UInt32, _ v: Double) -> Double {
        typealias Fn = @convention(c) (UnsafeRawPointer, UInt32, Double) -> Double
        return vstSlot(UnsafeRawPointer(obj), slot, as: Fn.self)(UnsafeRawPointer(obj), id, v)
    }

    /// 控制器创建 + 初始化 + 双向连接（组件/控制器分离类；失败回退单体 QI）。
    private static func makeController(component: UnsafeMutableRawPointer, factory: UnsafeMutableRawPointer,
                                       hostContext: Vst3HostContext, refs: inout [UnsafeMutableRawPointer],
                                       owned: inout Bool) -> UnsafeMutableRawPointer? {
        var ctrlCid = [UInt8](repeating: 0, count: 16)
        let st = ctrlCid.withUnsafeMutableBufferPointer { buf in
            vstCallStatic(component, 5, buf.baseAddress) // getControllerClassId
        }
        if st == kVstResultOk, let ctrl = cidWith(IID: kIIDIEditController, factory: factory, cid: ctrlCid) {
            // initialize(槽 3)
            _ = callStaticPtr(ctrl, 3, hostContext.obj)
            // 双向连接（IConnectionPoint 槽 3 = connect）
            if let cpComp = vstQuery(component, kIIDIConnectionPoint), let cpCtrl = vstQuery(ctrl, kIIDIConnectionPoint) {
                _ = callStaticPtr(cpComp, 3, cpCtrl)
                _ = callStaticPtr(cpCtrl, 3, UnsafeRawPointer(cpComp))
                refs.append(cpComp)
                refs.append(cpCtrl)
            }
            owned = true
            return ctrl
        }
        // 单体实现：组件自身实现 IEditController（QI 引用归 refs）
        if let c2 = vstQuery(component, kIIDIEditController) {
            refs.append(c2)
            owned = false
            return c2
        }
        return nil
    }

    private static func cidWith(IID: [UInt8], factory: UnsafeMutableRawPointer, cid: [UInt8]) -> UnsafeMutableRawPointer? {
        IID.withUnsafeBufferPointer { iidBuf in
            cid.withUnsafeBufferPointer { cidBuf in
                createInstance(factory: factory, cid: cidBuf.baseAddress!, iid: iidBuf.baseAddress!)
            }
        }
    }
    fileprivate static func vstCallStatic(_ obj: UnsafeMutableRawPointer, _ slot: Int, _ out: UnsafeMutablePointer<UInt8>?) -> Int32 {
        typealias Fn = @convention(c) (UnsafeRawPointer, UnsafeMutablePointer<UInt8>?) -> Int32
        return vstSlot(UnsafeRawPointer(obj), slot, as: Fn.self)(UnsafeRawPointer(obj), out)
    }
    /// (self, idx i32, out ptr) -> i32（get_parameter_info / get_class_info 等）
    fileprivate static func vstCallIdxPtr(_ obj: UnsafeMutableRawPointer, _ slot: Int, _ idx: Int32, _ out: UnsafeMutablePointer<UInt8>?) -> Int32 {
        typealias Fn = @convention(c) (UnsafeRawPointer, Int32, UnsafeMutablePointer<UInt8>?) -> Int32
        return vstSlot(UnsafeRawPointer(obj), slot, as: Fn.self)(UnsafeRawPointer(obj), idx, out)
    }
    private static func callStaticPtr(_ obj: UnsafeMutableRawPointer, _ slot: Int, _ arg: UnsafeRawPointer?) -> Int32 {
        typealias Fn = @convention(c) (UnsafeRawPointer, UnsafeRawPointer?) -> Int32
        return vstSlot(UnsafeRawPointer(obj), slot, as: Fn.self)(UnsafeRawPointer(obj), arg)
    }

    /// 参数表：IEditController::getParameterInfo（槽 9）→ plain 值域（槽 12 换算 0/1/default）。
    private func loadParamTable() {
        guard let ctrl = controller else { return }
        let n = min(Self.vstCall_i32ret(ctrl, 8, 0, 0), 512) // getParameterCount（单参：借用双参包装）
        for i in 0..<n {
            var info = [UInt8](repeating: 0, count: 792) // ParameterInfo
            let st = info.withUnsafeMutableBufferPointer { buf in
                Vst3Instance.vstCallIdxPtr(ctrl, 9, Int32(i), buf.baseAddress)
            }
            guard st == kVstResultOk else { continue }
            let id = info.withUnsafeBytes { $0.load(fromByteOffset: 0, as: UInt32.self) }
            // ParameterInfo 布局：id@0 title@4 shortTitle@260 units@516 stepCount@772
            // defaultNormalized@776 unitId@784 flags@788 —— 784 是 unitId 不是 flags：按 784 读
            // 会把编进 unit 的参数（unitId 含 bit1/bit4）误判成 readonly/hidden 剔除，
            // 而真正 hidden/readonly 的反被暴露可写。
            let flags = info.withUnsafeBytes { $0.load(fromByteOffset: 788, as: Int32.self) }
            guard flags & kVstParamIsHidden == 0, flags & kVstParamIsReadOnly == 0 else { continue }
            let defNorm = info.withUnsafeBytes { $0.load(fromByteOffset: 776, as: Double.self) }
            let mn = Self.vstCallParamF64(ctrl, 12, id, 0.0)
            let mx = Self.vstCallParamF64(ctrl, 12, id, 1.0)
            let def = Self.vstCallParamF64(ctrl, 12, id, defNorm)
            paramMeta[id] = (min(mn, mx), max(mn, mx))
            paramValues[id] = def
        }
    }

    /// 写入 AudioBusBuffers 数组（每总线 24B：numChannels i32 / pad / silenceFlags u64 /
    /// channelBuffers32 ptr → 本总线的声道指针数组）。声道在平面里跨总线顺排
    ///（startChannel 起步、逐总线累进 —— 旧实现所有总线共用同一段起点，互相重叠）。
    private func configureBuses(_ storage: UnsafeMutableRawPointer, channels: [Int], startChannel: Int) {
        var next = startChannel
        for (bi, ch) in channels.enumerated() {
            let bus = storage + bi * 24
            bus.storeBytes(of: Int32(ch), as: Int32.self)
            (bus + 8).storeBytes(of: UInt64(0), as: UInt64.self) // silenceFlags
            let arr = UnsafeMutableRawPointer.allocate(byteCount: max(1, ch) * 8, alignment: 8)
            for c in 0..<ch {
                (arr + c * 8).storeBytes(of: plane + (next + c) * kVst3MaxFrames, as: UnsafeMutablePointer<Float32>.self)
            }
            next += ch
            (bus + 16).storeBytes(of: arr, as: UnsafeMutableRawPointer?.self)
            chPtrArrays.append(arr)
        }
    }

    /// 控制线程：参数变更（plain → normalized → setParamNormalized + 入队）。
    func queueParams(_ values: [UInt32: Double]) {
        guard let ctrl = controller else { return }
        paramLock.lock()
        for (id, plain) in values.sorted(by: { $0.key < $1.key }) {
            let clamped: Double
            if let m = paramMeta[id] { clamped = min(max(plain, m.min), m.max) } else { clamped = plain }
            if paramValues[id] == clamped { continue }
            paramValues[id] = clamped
            var norm: Double
            if let m = paramMeta[id], m.max > m.min {
                let n = Self.vstCallParamF64(ctrl, 13, id, clamped) // plainParamToNormalized
                if n >= 0 && n <= 1 && !n.isNaN {
                    norm = n
                } else {
                    norm = (clamped - m.min) / (m.max - m.min) // 未实现换算（恒等返回越界）→ 线性回退
                }
            } else {
                norm = min(max(plain, 0), 1)
            }
            _ = Self.vstSetParam(ctrl, id, norm) // setParamNormalized（槽 15）
            paramHost.events.add(id, norm)
        }
        paramLock.unlock()
    }

    private static func vstSetParam(_ ctrl: UnsafeMutableRawPointer, _ id: UInt32, _ norm: Double) -> Double {
        typealias Fn = @convention(c) (UnsafeRawPointer, UInt32, Double) -> Int32
        return Double(vstSlot(UnsafeRawPointer(ctrl), 15, as: Fn.self)(UnsafeRawPointer(ctrl), id, norm))
    }

    /// 主线程（编辑器 performEdit）：normalized → plain → 常规参数链（影子 + processor
    /// 队列；queueParams 内的 setParamNormalized 回写同值，插件幂等）→ 回流 daemon。
    fileprivate func nativeParamEdited(id: UInt32, normalized: Double) {
        guard let ctrl = controller else { return }
        let plain = Self.vstCallParamF64(ctrl, 12, id, normalized) // normalizedParamToPlain
        let value = plain.isNaN ? normalized : plain
        queueParams([id: value])
        nativeEditSink?(id, value)
    }

    func paramValue(_ id: UInt32) -> Double? {
        paramLock.lock(); defer { paramLock.unlock() }
        return paramValues[id]
    }

    /// 音频线程：交错 → 平面（in 声道按序）→ process（槽 9）→ 平面 → 交错（后增益）。
    func processBlock(inBuf: UnsafePointer<Float32>?, inCh: Int, outBuf: UnsafeMutablePointer<Float32>, outCh: Int, frames: Int, gain: Float32) {
        guard let ap = audioProcessor, let pd = processData else {
            bypassCopy(inBuf, inCh, outBuf, outCh, frames, gain)
            return
        }
        if !processingStarted {
            processingStarted = Self.vstCall_i32(ap, 8, Int32(1)) == kVstResultOk // setProcessing(true) 首拍懒调
        }
        var offset = 0
        while offset < frames {
            let n = min(frames - offset, kVst3MaxFrames)
            for c in 0..<inChannels {
                let dst = plane + c * kVst3MaxFrames
                if let inBuf, c < inCh {
                    let src = inBuf + offset * inCh + c
                    for f in 0..<n { dst[f] = src[f * inCh] }
                } else {
                    for f in 0..<n { dst[f] = 0 }
                }
            }
            memset(plane + inChannels * kVst3MaxFrames, 0, MemoryLayout<Float32>.stride * outChannels * kVst3MaxFrames)
            // 本拍参数变更 → 填队列对象（前 activeCount 个：id + 值）
            let evs = paramHost.events.takeAll()
            for (i, ev) in evs.enumerated() where i < paramHost.queueObjs.count {
                if let boxRaw = hostRefCon(paramHost.queueObjs[i]) {
                    let box = Unmanaged<Vst3QueueBox>.fromOpaque(boxRaw).takeUnretainedValue()
                    box.id = ev.0
                    box.value = ev.1
                }
            }
            paramHost.activeCount = min(evs.count, paramHost.queueObjs.count)

            // ProcessData（64B；偏移见头文件）
            pd.storeBytes(of: kVstRealtime, as: Int32.self)
            (pd + 4).storeBytes(of: kVstSample32, as: Int32.self)
            (pd + 8).storeBytes(of: Int32(n), as: Int32.self)
            (pd + 12).storeBytes(of: Int32(inBusArr.count), as: Int32.self)
            (pd + 16).storeBytes(of: Int32(outBusArr.count), as: Int32.self)
            (pd + 24).storeBytes(of: abInStorage, as: UnsafeMutableRawPointer?.self)
            (pd + 32).storeBytes(of: abOutStorage, as: UnsafeMutableRawPointer?.self)
            (pd + 40).storeBytes(of: paramHost.changesObj, as: UnsafeMutableRawPointer?.self)
            (pd + 48).storeBytes(of: paramHost.changesObj, as: UnsafeMutableRawPointer?.self) // 输出侧共用空集（count=0）
            (pd + 56).storeBytes(of: UnsafeMutableRawPointer?.none, as: UnsafeMutableRawPointer?.self) // inputEvents（无 MIDI）
            (pd + 64).storeBytes(of: UnsafeMutableRawPointer?.none, as: UnsafeMutableRawPointer?.self) // outputEvents
            (pd + 72).storeBytes(of: UnsafeMutableRawPointer?.none, as: UnsafeMutableRawPointer?.self) // processContext

            let st = Self.vstCall_i32(ap, 9, pd) // process
            if st != kVstResultOk {
                lastError = "process() 错误 \(st)"
                let cp = min(inChannels, outCh)
                for c in 0..<cp {
                    for f in 0..<n { (outBuf + (offset + f) * outCh + c).pointee = (plane + c * kVst3MaxFrames)[f] * gain }
                }
                paramHost.activeCount = 0
                offset += n
                continue
            }
            let cp = min(outChannels, outCh)
            for c in 0..<cp {
                let src = plane + (inChannels + c) * kVst3MaxFrames
                let dst = outBuf + offset * outCh + c
                for f in 0..<n { dst[f * outCh] = src[f] * gain }
            }
            if outChannels < outCh {
                for f in 0..<n { for c in outChannels..<outCh { (outBuf + (offset + f) * outCh + c).pointee = 0 } }
            }
            paramHost.activeCount = 0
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

extension Vst3Instance: GraphPluginInstance {
    func setNativeParamEditSink(_ sink: ((UInt32, Double) -> Void)?) { nativeEditSink = sink }

    /// 主线程：IEditController::createView("editor")（槽 17）→ IPlugView attach 到 NSView。
    /// IPlugView vtable：FUnknown(0-2) isPlatformTypeSupported(3) attached(4) removed(5)
    /// onWheel(6) onKeyDown(7) onKeyUp(8) getSize(9) onSize(10) onFocus(11) setFrame(12)
    /// canResize(13) checkSizeConstraint(14)。IPlugFrame 未提供（插件侧发起的改尺寸不支持）。
    func createEditorView() -> NSView? {
        guard let ctrl = controller, plugView == nil else { return nil }
        typealias CreateViewFn = @convention(c) (UnsafeRawPointer, UnsafePointer<CChar>?) -> UnsafeMutableRawPointer?
        guard let view = "editor".withCString({ vstSlot(UnsafeRawPointer(ctrl), 17, as: CreateViewFn.self)(UnsafeRawPointer(ctrl), $0) }) else {
            return nil // 无编辑器（纯 DSP 插件）
        }
        typealias PlatFn = @convention(c) (UnsafeRawPointer, UnsafePointer<CChar>?) -> Int32
        guard "NSView".withCString({ vstSlot(view, 3, as: PlatFn.self)(view, $0) }) == kVstResultOk else {
            vstSlot(view, 2, as: VstReleaseFn.self)(view)
            return nil
        }
        // getSize（槽 9）：ViewRect{left,top,right,bottom} 各 i32
        var rect = [Int32](repeating: 0, count: 4)
        typealias SizeFn = @convention(c) (UnsafeRawPointer, UnsafeMutableRawPointer?) -> Int32
        _ = rect.withUnsafeMutableBytes { vstSlot(view, 9, as: SizeFn.self)(view, $0.baseAddress) }
        let w = max(280, Int(rect[2] - rect[0])), h = max(120, Int(rect[3] - rect[1]))
        let ns = NSView(frame: NSRect(x: 0, y: 0, width: w, height: h))
        typealias AttachFn = @convention(c) (UnsafeRawPointer, UnsafeMutableRawPointer?, UnsafePointer<CChar>?) -> Int32
        let ok = "NSView".withCString {
            vstSlot(view, 4, as: AttachFn.self)(view, UnsafeMutableRawPointer(Unmanaged.passUnretained(ns).toOpaque()), $0)
        }
        guard ok == kVstResultOk else {
            vstSlot(view, 2, as: VstReleaseFn.self)(view)
            return nil
        }
        plugView = view
        return ns
    }

    func destroyEditorView() {
        guard let view = plugView else { return }
        plugView = nil
        typealias RemovedFn = @convention(c) (UnsafeRawPointer) -> Int32
        _ = vstSlot(view, 5, as: RemovedFn.self)(view) // removed
        vstSlot(view, 2, as: VstReleaseFn.self)(view)
    }
}


// MARK: - 探测（plugin-probe 子进程内执行）

enum Vst3Probe {
    /// 单 bundle 探测：枚举 "Audio Module Class" → 每类实例化（端口/参数/延迟）。
    /// 调用方在子进程内执行；逐类 spawn 不连坐（与 LV2 同策略）。
    static func probeBundle(path: String, cidHex: String?, withParams: Bool) -> [[String: Any]] {
        guard let lib = try? Vst3Library.open(bundlePath: path) else {
            return [["format": "vst3", "path": path, "error": "打开失败（非 VST3 或损坏）"]]
        }
        let classes = vst3EnumerateClasses(factory: lib.factory)
        guard !classes.isEmpty else { return [["format": "vst3", "path": path, "error": "工厂内无 Audio Module 类"]] }
        var out: [[String: Any]] = []
        for meta in classes where cidHex == nil || cidHex == hexOf(meta.cid) {
            let hex = hexOf(meta.cid)
            var entry: [String: Any] = [
                "format": "vst3",
                "path": path,
                "id": hex,
                "name": meta.name.isEmpty ? URL(fileURLWithPath: path).lastPathComponent : meta.name,
                "vendor": meta.vendor,
                "version": meta.version,
                "description": meta.subCategories,
                "latency": 0,
            ]
            if let inst = try? Vst3Instance(bundlePath: path, cidHexString: hex) {
                entry["inChannels"] = inst.inChannels
                entry["outChannels"] = inst.outChannels
                entry["latency"] = inst.latency
                if withParams {
                    entry["params"] = readParams(inst: inst)
                }
            } else {
                entry["error"] = "实例化失败"
                entry["inChannels"] = 0
                entry["outChannels"] = 0
            }
            out.append(entry)
        }
        return out
    }

    private static func hexOf(_ cid: [UInt8]) -> String { cid.map { String(format: "%02x", $0) }.joined() }

    /// 参数表（plain 值域 + 工厂默认 + title；STEPPED 位对齐 CLAP）。
    private static func readParams(inst: Vst3Instance) -> [[String: Any]] {
        guard let ctrl = inst.controller else { return [] }
        let n = min(vstCountParams(ctrl), 512)
        var out: [[String: Any]] = []
        for i in 0..<n {
            var info = [UInt8](repeating: 0, count: 792)
            let st = info.withUnsafeMutableBufferPointer { buf in
                Vst3Instance.vstCallIdxPtr(ctrl, 9, Int32(i), buf.baseAddress)
            }
            guard st == kVstResultOk else { continue }
            let id = info.withUnsafeBytes { $0.load(fromByteOffset: 0, as: UInt32.self) }
            // ParameterInfo 布局：id@0 title@4 shortTitle@260 units@516 stepCount@772
            // defaultNormalized@776 unitId@784 flags@788 —— 784 是 unitId 不是 flags：按 784 读
            // 会把编进 unit 的参数（unitId 含 bit1/bit4）误判成 readonly/hidden 剔除，
            // 而真正 hidden/readonly 的反被暴露可写。
            let flags = info.withUnsafeBytes { $0.load(fromByteOffset: 788, as: Int32.self) }
            guard flags & kVstParamIsHidden == 0, flags & kVstParamIsReadOnly == 0 else { continue }
            let defNorm = info.withUnsafeBytes { $0.load(fromByteOffset: 776, as: Double.self) }
            let stepCount = info.withUnsafeBytes { $0.load(fromByteOffset: 772, as: Int32.self) }
            let title = fixedCStr16(info.withUnsafeBytes { UnsafeRawPointer($0.baseAddress! + 4) }, 128)
            typealias N2PFn = @convention(c) (UnsafeRawPointer, UInt32, Double) -> Double
            let n2p: N2PFn = vstSlot(UnsafeRawPointer(ctrl), 12, as: N2PFn.self)
            let mn = n2p(UnsafeRawPointer(ctrl), id, 0.0)
            let mx = n2p(UnsafeRawPointer(ctrl), id, 1.0)
            let def = n2p(UnsafeRawPointer(ctrl), id, defNorm)
            out.append([
                "id": UInt64(id),
                "name": title.isEmpty ? "Param \(id)" : title,
                "module": "",
                "min": min(mn, mx),
                "max": max(mn, mx),
                "default": def,
                "flags": stepCount > 0 ? 1 : 0,
            ])
        }
        return out
    }

    private static func vstCountParams(_ ctrl: UnsafeMutableRawPointer) -> Int32 {
        typealias Fn = @convention(c) (UnsafeRawPointer) -> Int32
        return vstSlot(UnsafeRawPointer(ctrl), 8, as: Fn.self)(UnsafeRawPointer(ctrl))
    }
}
