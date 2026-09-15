# Sonicanvas Windows 自有音频驱动

目标数据通路：

```text
Sonicanvas 用户态混音输出
        ↓ WASAPI Render
Sonicanvas Send（播放端点）
        ↓ 自有驱动内 PCM 转送
Sonicanvas Microphone（录音端点）
        ↓ WASAPI Capture
OBS / 会议软件
```

**已实现传输核心和 WDK 静态库接入；端点、WaveRT 流、INF 和可安装 `.sys` 尚未实现。** 当前阶段不改变系统设备、默认输入输出或启动配置。

## 已有传输设计

`include/sonicanvas/cable_transport.hpp` 是本项目自有 MIT 代码，不依赖第三方音频线缆。它只做音频帧存取，不调用操作系统、不分配内存、不处理设备安装。

- 首版格式：48 kHz、双声道、16 位有符号整数。
- 环形容量 4096 帧，约 85.3 ms；这是可保存的历史长度，不是目标或实测延迟。
- 每个槽存绝对帧号；空洞、未写入、被覆盖、过期位置读取为零。
- 一个生产者按递增帧号写入。读者各自持有读取位置，读取不消费共享缓冲。
- `reset()` 清除所有有效标签，避免新流听见上一段音频。
- `wdk/cable_device.cpp` 在非分页内存分配整个对象，用自旋锁串行保护访问；读写一次至多 480 帧。更大 WaveRT 包必须分片。

### 接入者必须满足的约束

1. Render 与 Capture 不能各自从零独立计数后直接访问缓冲。需要由 adapter 管理统一的设备时钟、流起点、时间戳到绝对帧号的转换，以及允许的读取滞后。
2. Capture 可能先于 Render 启动；尚未写入的时刻输出静音。落后超过容量的读者只能收到静音，必须上报统计。
3. 传入缓冲必须在当前 IRQL 可访问，并由内核拥有或正确映射。现有接口不是接受用户指针的 IOCTL。
4. Read/Write/Reset 最高运行于 DISPATCH_LEVEL；创建和销毁在 PASSIVE_LEVEL。停止时先排空 DPC 和所有引用，再销毁 adapter 对象。
5. `Reset` 需处于协调后的流状态。自旋锁只保证互斥，不会自动解决流代际、时间轴或对象生命周期。
6. 首版只承诺一个驱动传输生产者。多个共享模式播放应用由 Windows 音频引擎混合后的行为，以及实际 capture pin 的多实例限制，必须在 WaveRT 接入时验证。

## WDK 构建入口

在配有匹配 Windows SDK/WDK 和驱动工具集的 Developer PowerShell 中：

```powershell
.\windows\scripts\build-driver.ps1 -Configuration Release
```

输出目标：`build/wdk/x64/Release/SonicanvasTransport.lib`。本次 macOS 环境无法运行此构建；只有编译命令成功后才能把“WDK 编译通过”标为完成。

工程默认 SDK 目录版本 `10.0.26100.0`，可以用 `-KitVersion` 指定本机安装的匹配版本。当前 VS 2022 路径应配套 WDK `26100.6584`；微软更新的 WDK 已有 VS 2026 路径，不应混装后假定兼容。完整版本选择以 [WDK 下载说明](https://learn.microsoft.com/en-us/windows-hardware/drivers/download-the-wdk) 为准，并在首次 Windows 成功构建时记录 SDK、WDK 和 MSVC 的完整版本。

CI 的 `wdk_transport` 作业仅在手动启用时运行，要求已有标签为 `sonicanvas-wdk` 的 Windows x64 自托管主机；仓库工作流不会自动创建或注册该主机。

## 微软样例的使用边界

参考仓库：`microsoft/Windows-driver-samples`；固定提交：`97429c5623590d52f001249460daf43e6749d777`。该版本根许可证为 **MS-PL**，不是本项目的 MIT。[固定上游许可证](https://github.com/microsoft/Windows-driver-samples/blob/97429c5623590d52f001249460daf43e6749d777/LICENSE)

```sh
python3 windows/scripts/prepare_driver_reference.py
python3 windows/scripts/prepare_driver_reference.py --verify-only
```

脚本读取 `reference.lock.json`，下载必要参考文件并逐一检查 SHA-256。文件保存于被 Git 忽略的 `.reference/<commit>/`，包含上游完整 LICENSE。现有文件哈希不符时停止，不覆盖本地修改。它不会复制样例进产品源文件、生成驱动或安装设备。

已审阅的关键差异：

| 上游位置 | 样例行为 | Sonicanvas 接入工作 |
|---|---|---|
| `EndpointsCommon/minwavertstream.cpp` 的 `WriteBytes` | Capture 生成测试正弦波 | 改为从自有传输读取实际 Render 样本 |
| 同文件的 `ReadBytes` / `UpdatePosition` | Render 含保存样本文件的路径，且受文件输出开关控制 | 转送必须独立于调试写文件开关，接入正确的周期与缓冲偏移 |
| `TabletAudioSample/minipairs.h` | 声明多组样例设备 | 收敛到产品所需的固定端点及稳定身份 |
| `micinwavtable.h` / `speakerwavtable.h` | 样例输入输出格式不直接等于本产品配对格式 | 显式声明配对格式并验证协商与声道布局 |

后续如果纳入或修改 SysVAD 源码，必须保留文件声明及完整 MS-PL，明确标出派生来源；不能给整套派生框架统一改贴 MIT。当前自有缓冲核心与未来框架派生文件应保持文件级许可边界。详见 [来源说明](THIRD_PARTY_NOTICES.md)。

## 下一阶段完成条件

- [ ] WDK 编译和静态分析通过，记录完整工具链版本。
- [ ] 实现 WaveRT adapter、端点拓扑、统一时钟、DMA 环形偏移和通知。
- [ ] 写入可审阅的 INF / 测试安装包，唯一设备身份与产品端点名称正确。
- [ ] Windows 11 x64 枚举配对端点，真实音频可以从播放端读回录音端。
- [ ] 多客户端独立读取；停止、重启、睡眠恢复不泄露旧数据。
- [ ] 完成 Driver Verifier、HVCI 和卸载恢复测试，再进入正式签名/发行。

仅设备可枚举不算音频转送完成；仅可在测试签名环境加载不算可正式发行。
