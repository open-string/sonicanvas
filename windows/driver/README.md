# Sonicanvas Windows 自有音频驱动

## Preview 4 实现

本项目直接实现 PortCls / WaveRT 接口，包含原始 MIT 许可的 miniport、端点拓扑、流状态机、非分页缓冲、统一时钟、通知与 Render → Capture PCM 转送。**产品驱动没有链接 SysVAD 源文件，也不依赖 VB-CABLE。** SysVAD 保留为固定版本的设计参考，其 MS-PL 许可边界见 [来源说明](THIRD_PARTY_NOTICES.md)。

```text
Sonicanvas 混音 / Windows 播放应用
        ↓ WASAPI Render
Sonicanvas Send（播放端点）
        ↓ 自有 WaveRT 驱动 / 统一 QPC 时钟 / PCM 历史缓冲
Sonicanvas Microphone（录音端点）
        ↓ WASAPI Capture
OBS / 会议软件 / 其他录音客户端
```

当前代码与构建入口已经包含 `.sys`、INF、测试签名包和显式安装工具。是否通过构建以具体 CI 记录为准；**尚未取得实际 Windows 驱动装载、转送、Driver Verifier 或 HVCI 验收证据**。试用流程见 [驱动测试说明](WINDOWS-DRIVER-TEST.md)。

## 格式与生命周期

- 48 kHz、每实例 1–64 声道、PCM16，最多 16 个动态实例。驱动不声明其他格式；共享模式的应用格式转换由 Windows 音频引擎完成。
- 每个 PnP adapter 一条独立线缆，两个端点共享 QPC epoch / frequency。采集相对播放延后 1440 帧（30 ms），使播放 DPC 有时间完成写入。
- 时间戳缓冲容量 4096 帧（约 85.3 ms）；槽位有绝对帧号。空洞、尚未写入、覆盖或过期的数据读为零。缓冲容量不是实际延迟。
- 单个底层 Render pin，Windows 共享模式由音频引擎混合多应用；最多 8 个 Capture pin，各自读取，不消耗其他读者的数据。实际多客户端兼容性仍需测试。
- WaveRT DMA 缓冲为 1–100 ms。活动流使用 1 ms 高精度内核计时器；事件按协商的包长度通知。没有运行流时停止计时器。
- 流暂停后保留线性位置，恢复时重新绑定统一设备时间；停止/新播放代际清除旧转送历史。已消费的播放 DMA 内容清零，以免客户端欠载时重复上一环声音。
- 一次 DPC 最多推进一圈 DMA；长停顿跳过过期部分，避免持锁追赶几秒音频。设备休眠恢复仍需要实际压力测试。
- 缓冲由 PortCls 分配 MDL 并映射到内核；对外不开放任意内存读写 IOCTL。音频操作持流锁，再持 adapter 锁；释放先停止并等待计时器，再解除映射和释放引用。

## 源码

| 文件 | 用途 |
|---|---|
| `include/sonicanvas/multichannel_cable.hpp` | 自有多声道时间戳 PCM 转送核心，全部 1–64 声道独立读者测试与内核共用 |
| `include/sonicanvas/cable_clock.hpp` | 不依赖浮点、避免 uptime 乘法溢出的统一时钟换算 |
| `wdk/wavert_driver.cpp` | DriverEntry、PnP 启动、miniport 与物理桥连接 |
| `wdk/wavert_descriptors.cpp` | 每实例格式、拓扑和协商验证 |
| `wdk/wavert_stream.cpp` | WaveRT DMA、时钟、事件、状态和音频转送 |
| `wdk/SonicanvasAudio.inf` | Root\SonicanvasAudio 身份、端点、Driver Store 服务 |
| `setup/main.cpp` | 显式安装/创建、改名/声道、列出、按完整实例 ID 卸载；管理员权限仅用于变更 |

旧 `SonicanvasTransport.vcxproj` 继续作为小型静态库测试入口；它不是产品 `.sys` 工程。

## 构建

使用 **x64 MSBuild / VS 2022**，SDK 和 WDK 均固定 NuGet 版本 `10.0.26100.6584`，目录版本 `10.0.26100.0`：

```powershell
.\windows\scripts\build-driver.ps1 -Configuration Release -RestorePackages
.\windows\scripts\package-driver-test.ps1 -Configuration Release
```

第一步进行内核编译、静态分析、INF 校验与链接；第二步生成测试证书，签 `.sys`、生成并校验 `.cat`、签 `.cat`，输出 `build/windows-driver-test/driver`。私钥只留在构建机内存/证书存储，签完删除，不放入源码或包。公钥、指纹、过期日期、版本与哈希随测试包分发。

CI 的 `wdk_driver` 使用 GitHub Windows 主机及固定 NuGet 工具链，不依赖已有自托管 WDK 主机。`package_preview` 等待 Windows 用户态、控制面、可移植测试和驱动作业成功后，组合同一提交的桌面包与测试驱动。CI 不执行驱动安装或修改启动策略。

## 实际测试与剩余工作

[驱动测试说明](WINDOWS-DRIVER-TEST.md)覆盖安装、真实左右声道信号、双客户端、播放流停止/重启、卸载和系统设置恢复。`windows/tests/validate_cable.py` 在真实 Windows 端点上执行并保存报告，不能在无驱动主机上把模拟结果算作通过。

仍须完成：实际装载/传音、长时运行、Driver Verifier、HVCI、睡眠恢复、动态实例和重命名/声道变化的实机验收、正式签名与安装升级。现阶段测试签名包用于独立测试环境；不能作为无需准备即可安装的零售驱动。
