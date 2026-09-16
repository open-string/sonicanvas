# Windows Preview 5：完整工作流与故障恢复

> **2026-09-16 状态更新：** 根据用户测试反馈，应用声音获取和绝大部分应用层功能已经跑通；虚拟声卡仍需准备驱动测试签名环境。当前分支为 `codex/windows-preview-5`，详见 [分支当前状态](windows-branch-status.zh.md)。以下保留 2026-09-15 的自动化验证记录及当时的待验收范围，用户反馈不扩充 CI 本身的验证覆盖。

日期：2026-09-15。开发分支为 `codex/windows-migration`，继续使用 Sonicanvas 自研 WaveRT 驱动，没有 VB-CABLE 依赖。

本版补上 Preview 4 剩余的主要应用工作流。**它是可进入 Windows 实机验收的预览版；真实设备、内核驱动装载和正式签名仍未验收，不能称为已验证的完整 Mac 等价版。**

## 新增能力

| 能力 | 本版实现 | 验证范围与边界 |
|---|---|---|
| MIDI | 最大 64 KiB SysEx、Windows MIDI Services 虚拟输出桥接 | UMP 编码与服务探测、真实插件接收 SysEx；虚拟端口需要匹配的 Windows 11 系统服务，跨 DAW 和物理 MIDI 待测 |
| 插件故障隔离 | 每实例独立进程、共享内存传音、超时停止、隔离后显式重试 | 实际 DLL 崩溃/卡死不结束音频核心，独立录音继续；100 ms 检测窗口可能产生一次停顿，不是权限沙箱 |
| LV2 文件状态 | makePath/mapPath/freePath、随配置保存并恢复文件资源 | 实际 LV2 测试 DLL 写入/恢复资源；每实例最多 128 文件、合计 768 KiB，大型采样库超限会明确报错 |
| AU / 插件替换 | 选择已扫描 Windows 插件、预览连线影响、保存原状态、支持撤销 | 旧引用/参数保留在配置；新插件从默认参数开始；Block 内 AU 先解散、替换后重建 |
| 设备与自动节点 | 系统音量/静音/默认选择、被动峰值、会话活动创建/回收、手动删除抑制 | 自动节点事务和活动判断已测；系统默认选择使用封装的私有 ABI，实际设备仍待测 |
| 长录音与休眠 | RIFF 上限自动分段；睡眠关闭 WAV，恢复时重新枚举并续写新文件 | 分段样本逐一核对；HTTP 驱动实际核心完成休眠/恢复流程；实际 OS 睡眠与磁盘满待测 |
| 桌面交互 | 托盘、原生文件选择、Windows 数据目录、持久节点故障提示 | 最终包原生窗口与文件选择器验收；实际高 DPI、多显示器和完整快捷键待测 |
| CLI | 自动发现当前实例、校验身份、图/插件/MIDI/录音 API、事件流、文件输出 | Windows/macOS/Linux 真实 HTTP 集成；较大请求可从文件或标准输入传入 |
| 安装更新 | 当前用户安装、哈希验证、原子版本切换、回退、保留数据的卸载 | Windows PowerShell 5 安装/升级/回退/篡改拒绝/卸载测试；应用仍未正式签名 |

自有声卡仍为 WaveRT **0.4.0.0**：最多 16 张，每卡 1–64 声道、48 kHz PCM16。动态管理、原声接管和多设备速率校正沿用上一版实现；本版补充生命周期和退出恢复。

### 退出与故障提示修复

- 路由守护进程使用独立标准流，避免服务退出后继续占用桌面日志。确认没有待恢复路由时，正常退出会结束并等待守护进程；存在未完成恢复时仍保留它。
- 原生音频选择器统一返回播放器所需的 `path`；手选应用使用真实 Windows 平台判断。原生模态对话框在 WebView2 事件回调返回后打开。
- Windows 节点故障在画布持续显示，并停止将故障节点标记为有流；恢复后提示消失。设置页显示当前数据目录、日志目录和实际核心状态。

## 交付与复核

[本次 Windows CI](https://github.com/open-string/sonicanvas/actions/runs/34981901995) 的全部必需作业通过；可选的自托管 `wdk_transport` 任务未启用。应用包下载入口为 [sonicanvas-windows-preview-5-x64](https://github.com/open-string/sonicanvas/actions/runs/34981901995/artifacts/10402426902)。

GitHub 下载的是外层归档；先取出 `sonicanvas-windows-preview.5-x64.zip`，再完整解压。下表与校验值对应**内层应用 ZIP**。

| 项目 | 交付值 |
|---|---|
| 产品版本 | `1.1.0-windows-preview.5` |
| 二进制源码提交 | `788248cc6ec84951987f248849b362f9f935711e` |
| 应用 ZIP 大小 | 107,165,907 字节 |
| 已校验文件 | 675 个，另含校验清单本身 |
| 构建 | Windows x64 主机，干净源码；.NET SDK 10.0.401 |
| 驱动工具链 | Windows SDK / WDK 10.0.26100.6584 |
| 驱动版本 | 自研 WaveRT 0.4.0.0，单独测试签名 |

SHA-256：

```text
ba108b07898f3b2adc09155475da1c0c9299e552614f5968cd4c046dec493942
```

下载后独立核对了 GitHub 外层归档哈希、应用 ZIP 哈希、675 个文件的完整成员集合和逐文件哈希、7 个主要应用/工具/驱动文件的 x64 PE 标识、应用与驱动的源码提交一致性。没有测试插件、PDB、证书私钥；许可清单包含 Windows MIDI Services、CLAP、VST3、LV2、Serd、EarTrumpet 及运行时许可。UI WAV 的全部左右样本、帧数、RMS 与峰值也已重新读取核对。

本包驱动测试证书指纹为 `4B0F8103CAC1DA03FA4ED48E294CD55ED5DCABEE`，到期时间 **2026-11-15 14:30:19 UTC**。这是测试证书，不是微软发行签名。后续文档提交不改变上述二进制构建身份。

## 自动化测试覆盖

- Windows MSVC Release：**11 项 CTest 全部通过**。Linux ASan/UBSan：**7 组全部通过**，包括音频图、MIDI、传送、PCM 队列、时钟桥接与 WAV 分段。
- Windows/macOS/Linux：32 项控制行为断言、路由恢复、插件快照、自动节点生命周期、插件替换、HTTP/SSE 和 CLI 测试通过。Mac 模型对照为 **430 个创建请求、358 个端口数**。
- Windows Media Foundation：44.1 kHz 单声道文件实际解码、转换为 48 kHz 双声道并经图内增益录下 **33,600 帧**；静音前后的电平语义正确。
- HTTP → C++ 音频图 → WAV：**59,040 帧**双声道结果通过，覆盖增益变化、无效编辑回滚、核心崩溃重启、移除录音节点和有活动录音/SSE 时正常退出。
- HTTP → CLAP：原生编辑器改参数、自动保存/导出、MIDI 与 SysEx 发声/停止、WAV、完整服务退出重启、状态恢复；再执行休眠/唤醒 API，验证续录文件名与实际音量；插件替换保留原参数。
- Windows PowerShell 5：安装、升级、回退、篡改拒绝、卸载及额外用户文件保留通过。CLI 的 13 个无效底层请求均被拒绝。
- 自有 WaveRT 驱动 WDK 构建、静态检查与 INF 验证：**0 警告、0 错误**。算法层验证 1–64 声道、独立读取者与静音重置；时钟模拟覆盖 ±750 ppm、包抖动及断流恢复。

### 最终包的原生交互

Windows Server 2022 build 20348、WebView2 153.0.4234.32 上，直接启动最终包中的 WinForms/WebView2 程序，通过原生菜单和页面控件完成：

- 新建配置、设置、添加音源/录音机、双声道自动连线、播放/REC/停止、最近录音列表。
- 实际原生音频和应用选择器：预填已有文件，用 Enter 确认，检查 FileOk 事件与控制服务保存的路径。
- MIDI 键盘 keydown/keyup/Escape、音序器开始/停止、第一张虚拟卡表单和全部 64 个声道选项。
- 插件替换确认、原设置备份、显式重新加载、托盘隐藏/恢复，以及正常关闭后的服务退出。

实际录音为 **58,080 帧、1.21 秒、48 kHz 双声道 PCM16**，左右样本一致，RMS **0.6009788685**，峰值 **0.8500061035**。已经检查插件替换、MIDI/音序器、虚拟卡创建和录音文件列表截图。手选测试程序用于验证可执行文件身份保存；截图中的该应用节点显示故障，不作为单应用取音成功证据。

这轮使用测试程序驱动真实控件及原生文件对话框，没有人工键鼠、物理声卡或内核驱动验收。原始截图、结果 JSON 与 WAV 位于 [UI 验收附件](https://github.com/open-string/sonicanvas/actions/runs/34981901995/artifacts/10403055038)。

测试 DLL 是每种格式实际可加载的原生插件，使用生产宿主。测试覆盖扫描、线程约束、音符与扫尾、参数、37 帧延迟元数据、状态、原生 HWND 编辑器，以及 CLAP 崩溃/卡死隔离。它们不会进入产品 ZIP，也不代表所有厂商插件兼容。

Windows MIDI Services 使用微软官方 `inbox-dev-preview-8` / `0.99.75-devpreview.8`，版本与包哈希固定。CI 主机的服务探测返回不可用，因此**没有完成虚拟端口创建或跨 DAW 传音验收**。普通 WinMM 硬件 MIDI、键盘、音序器和插件不依赖该服务。接口要求见 [微软虚拟设备说明](https://microsoft.github.io/MIDI/kb/virtual-device-app/)。

额外的系统依赖：微软 MIDI SDK DLL 导入 `MSVCP140.dll`、`VCRUNTIME140.dll` 和 `VCRUNTIME140_1.dll`。使用系统服务虚拟 MIDI 前，应安装当前 [Microsoft Visual C++ v14 Redistributable x64](https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist)。.NET 自包含运行时不能替代这组 C++ 运行库；无需安装 Visual Studio。这三项 DLL 未随本 ZIP 分发；不要将 CI 开发机已有的运行库视为干净系统默认具备。

## 在 Windows 上开始测试

现在可使用[单文件 EXE 安装包](windows-preview-5-installer.zh.md)，通过向导安装并自动检查所需运行库。下列步骤保留便携 ZIP 的启动方式。

1. 使用 Windows 11 x64，完整解压应用 ZIP，运行 `Sonicanvas.exe`；可先测试文件播放、录音、插件和配置。包含 .NET 运行时，缺少 WebView2 时按包内说明安装微软运行时。
2. 需要开始菜单和升级/回退时，运行包内 `installer/Install.cmd`。配置、日志和录音继续保存在 `%LOCALAPPDATA%\Sonicanvas.WindowsPreview`。
3. 动态虚拟声卡和原声接管另按 `driver/WINDOWS-DRIVER-TEST.txt` 准备测试环境；普通应用启动不会安装驱动。
4. 按 [完整测试指南](../windows/WINDOWS-TEST-GUIDE.md) 验证单应用捕获、MIDI、实际厂商插件、两张虚拟卡、原声恢复和多设备长时运行；异常时从“帮助 → 保存诊断报告”导出证据。

## 仍需实机完成的验收

- 自研驱动装载、PnP 重配置、多卡/多客户端音频、Driver Verifier 和 HVCI。
- WASAPI 单应用范围、麦克风/多声道设备格式、原声接管与恢复的真实 Windows ABI。
- 物理 MIDI 热插拔、系统服务虚拟 MIDI 与其他 DAW、实际插件和大型资源兼容。
- 两个独立 USB / 蓝牙设备 30 分钟与 2 小时运行、实际睡眠/唤醒、实测往返延迟。时钟算法校正持续速率偏差，不提供绝对相位锁定。
- 发布者应用签名与微软驱动发行签名；目前仅包含独立测试签名驱动材料，没有私钥。

本次执行环境是 macOS 开发机加 Windows Server CI，没有 Windows 物理音频测试机。以上项目不能用编译成功、模拟时钟或无声卡的 GUI 测试替代。原迁移设计见 [迁移方案](windows-migration-plan.zh.md)，历史交付见 [Preview 4](windows-preview-4-validation.zh.md)。
