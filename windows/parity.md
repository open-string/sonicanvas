# Windows 与 Mac 功能对齐记录

行为真源为 [docs/API-CONTRACT.md](../docs/API-CONTRACT.md)（仓库级跨平台契约）；本文件是验收/对齐记录。

目标：用户要求继续迁移到产品功能与 Mac 一致；先形成值得在 Windows 上试用的版本，再交付真机测试。下面列出的暂缺能力全部继续属于目标，不因首个测试包范围而删除。

基线：Mac 产品提交 `765fb9e`，模型 v4；当时以源文件为行为真源（现由 docs/API-CONTRACT.md 承担）。记录日期 2026-09-15。

| 能力 | Mac 真源 | Windows 当前证据 | 尚需完成 |
|---|---|---|---|
| Profile / 节点 / 声道端口 | `Model.swift`、`Engine.swift` | C# 模型通过 430 个创建请求和 358 个端口数对照 | 持续增加完整交互契约用例 |
| 连线、静音、防环、声道裁剪 | `Engine.swift` | 控制层及音频图实际信号测试通过 | Windows 声卡信号验证 |
| 撤销/重做、配置保存 | `Engine.swift`、`Store.swift` | 内存事务、原子替换、错误回滚、文件锁测试 | Windows 文件锁及异常断电验证 |
| Profile 交换、Block 库、实例/解散 | `Engine.swift`、`AudioCore.swift` | 自包含实例、端口派生、外部连线重接、DSP 展开与实际信号测试 | 插件状态交换、更多异常导入用例 |
| 原 Web 画布、主题、中英、快捷键 | `web/` | 原画布的创建、自动连线、播放、录音保存已验证；Windows 快捷键及 WebView2 壳代码 | 原生窗口、新建配置/设置菜单、画布录音已在 Windows CI 验证；文件对话框和真实设备仍待验收 |
| 输入/输出设备与单应用捕获 | `sc-audio.swift`、`Physical.swift` | WASAPI 常驻图、通道绑定、音频会话/进程身份、归组、重试；Windows MSVC 编译 | Windows 真实采集与格式兼容 |
| 系统音频与原声接管 | `ApiServer.swift`、`AudioCore.swift` | 系统捕获排除自身；专用自有入口、应用三角色输出接管、先写日志/CAS 恢复、退出守护 | Windows 私有路由 ABI 实机验收、私有默认设备选择 ABI、反馈防护实测 |
| tone / mixer / gain / LP / HP | `sc-audio.swift` | 原生 DSP、参数平滑、监听接口、电平；信号测试通过 | Windows 监听真机验收 |
| WAV / 文件播放 / 分轨录音 | `sc-audio.swift` | 多声道 WAV、图内录音、保存/崩溃恢复测试；Windows Media Foundation 实际解码/转换/播放通过 | 自动 RIFF 分段已实现并验证样本连续；真机播放、磁盘满实测 |
| MIDI 输入/键盘/输出/音序器 | `sc-audio.swift` | WinMM 输入/输出、软件键盘、短 MIDI 消息、采样调度音序器、断线扫尾；时序测试 | SysEx 与系统服务虚拟 MIDI 已接入；物理热插拔、跨 DAW / 匹配系统服务实测 |
| CLAP / VST3 / LV2 | `plugin_host.swift` 等 | 三种格式宿主、独立扫描进程、原生 HWND 编辑器、状态保存/恢复、延迟补偿；每格式 DLL 测试 | 每插件进程隔离与有限容量 LV2 文件状态已接入；实际厂商插件、大型资源归档兼容仍待验收 |
| AU 导入 | `au_host.swift` | 导入保留节点并给出替换提示 | Windows 无法加载 macOS AU 二进制；已提供显式替换、连线预览、旧状态保留与撤销，不能静默丢弃或伪称执行 |
| 自动生命周期、设备恢复、环境电平 | `AutoLife.swift`、`AudioCore.swift` | 核心崩溃自动重启已测；进程重启/PID 身份和设备重试代码 | 自动生命周期、休眠恢复、被动电平已接入；Windows 插拔/应用重启/实际睡眠验收 |
| 多设备时钟 | `sc-audio.swift` | 独立采集/播放缓冲 + 32 tap 重采样、占用率反馈、±2000 ppm 调整；±750 ppm 两分钟模拟通过 | 真实 USB/Bluetooth 多设备长时验收；无绝对相位锁定保证（Mac 基线亦未提供这一验收保证） |
| 自有虚拟声卡 | `virtual-audio.c`、`Driver.swift` | WaveRT 0.4、最多 16 实例、每卡 1–64 声道、界面创建/改名/改声道/删除；全声道算法与 WDK 构建 | Windows 实际装载、重配置/多实例转送、Driver Verifier |
| 原生壳、菜单、CLI、诊断 | `sonicanvas-app.swift`、CLI、`Daemon.swift` | WebView2、菜单、文件对话框、退出收尾、诊断导出和底层音频 CLI | 文件选择/定位、快捷键和 DPI 真机验收；托盘与完整 API CLI 已接入 |
| 打包/安装/升级/卸载/签名 | 构建脚本、驱动安装器 | Windows x64 应用/运行时/驱动测试包，逐文件哈希、许可收集、测试签名和显式设备安装/卸载 | 真机启动/装载/卸载、版本化安装/更新/回退/卸载已接入；正式应用/驱动签名、HVCI |

## 首个测试包的验证状态

- [x] Windows x64 构建、打包、逐文件校验；打包后的 WinForms/WebView2 原生窗口启动。
- [x] 原生“新建配置”菜单 → 画布添加测试音/录音机 → 两声道自动连线 → 播放/录音/停止；WAV 样本校验和服务正常退出。
- [x] 自有 WaveRT `.sys`、INF/catalog、安装工具与独立测试签名包构建通过；驱动静态检查 0 警告、0 错误。
- [x] 给出测试步骤、已验证结果和全部暂缺能力。
- [ ] Windows 真实输入/应用 → 处理/混音 → 录音或输出；验证取音范围、格式和设备错误。
- [ ] Windows 文件选择/文件定位、实际回放、完整快捷键、配置重启后的原生交互验收。
- [ ] 自有驱动在测试机实际装载，并通过 Render → Capture 传音、多客户端、停止重启测试。传送算法和 `.sys` 构建通过不能代替这一项。

这些勾选只表示对应测试完成。未勾选的真机步骤已写入测试指南，仍是产品验收条件。

## 完整目标的额外门槛

上述所有能力完成各自实际运行验证；包含自有驱动、多声卡、插件、MIDI、长录音、重连、安装更新卸载及系统兼容。测试通过的算法、交叉编译或静态配置不能替代 Windows 原生行为证据。

## Preview 2 本地验证记录

- 2026-09-15：C++ ASan/UBSan 4 组测试通过（传输、WAV、并发队列、DSP 图）。
- HTTP → 常驻 C++ DSP → WAV 通过：双声道、增益自动化、无效编辑回滚、核心被杀后重启、删除录音节点时收尾。
- 浏览器实际添加信号发生器与录音机、自动连接两声道、播放、录制、停止、最近录音列表通过；文件位于隔离测试目录。
- Windows x64 原生音频程序与 WebView2 壳交叉编译成功，自包含 ZIP 内容逐一校验。
- 这些证据不包含 WASAPI 真机音频、Windows 原生窗口或 WDK 验证。CI 中新增 Windows Media Foundation / 44.1 kHz 转换及完整包构建，以远程运行结果为准。

## Preview 3 Windows 构建与原生操作证据

交付代码提交 `369974a60e8c8bb8e4f4204bb47a764f6a578780` 的 [Windows CI](https://github.com/open-string/sonicanvas/actions/runs/34948579268) 全部必需作业通过，桌面 ZIP 已上传为 `sonicanvas-windows-preview-3-x64`。详细交付信息见 [Preview 3 验证记录](../docs/windows-preview-3-validation.zh.md)。

- Windows x64 原生核心/安装工具：8 项 CTest 通过，CLI 的 13 个无效请求均被拒绝。
- Windows Media Foundation 实际完成 44.1 kHz 单声道 → 48 kHz 双声道、图内增益及 WAV 录制；输入电平在静音后仍可观测，输出电平归零。
- Windows / macOS / Linux 控制面与 HTTP/SSE 通过；430 个 Mac 模型请求、358 个端口数对照一致。
- HTTP → C++ DSP → WAV 验证增益变化、无效编辑回滚、核心崩溃恢复、删除录音节点和带 SSE/活动录音的正常退出。
- 自有 WaveRT `.sys` 编译、静态分析、链接与 INF 校验：**0 警告、0 错误**。Inf2Cat 验证 Windows 11 22H2 / 24H2 目标，`.sys` 和 `.cat` 测试签名完成；私钥未分发。
- 真正的 WinForms/WebView2 窗口中，经原生菜单和画布控件录下 **58,560 帧（1.22 秒）、48 kHz、双声道 PCM16**；左右一致，RMS 0.601116，峰值 0.850006。结果 JSON、截图、WAV 位于 `sonicanvas-windows-ui-evidence`。

CI UI 主机为 Windows Server 2022（build 20348），WebView2 153.0.4234.32。它证明该 Windows 原生构建和操作链运行过，**没有在 CI 安装或运行内核驱动，也没有验证物理声卡或单应用捕获**。Windows 11 x64 的真实音频、驱动、文件对话框与完整设备兼容仍待验收。完整 Mac 对齐仍未完成，表中剩余项继续有效。

## Preview 4 迭代范围

本轮将 MIDI、CLAP/VST3/LV2、动态声卡、原声接管和时钟校正从“待接入”推进到实现与分层测试。当前交付的准确代码、CI 和包哈希见 [Preview 4 验证记录](../docs/windows-preview-4-validation.zh.md)。上面的 Preview 2/3 是历史证据，不作为新功能的测试结果。

- ABI 测试 DLL 会真正经过生产宿主，验证 MIDI 发声/关音、增益、保存/重新加载、编辑器打开/点击/关闭和断开 MIDI 线时的扫尾。它们是测试夹具，不代表所有厂商插件兼容。
- LV2 用 Serd 读取 Turtle，支持音频、Control、Atom MIDI、URID、Worker、块长/采样率 Options、POD 状态和 Windows UI；缺少必须扩展时拒绝加载。含采样文件的 mapPath/makePath 状态尚未提供。
- 图路径补偿支持串联插件与并行直达路径；动态报告延迟后重新编译补偿。独立设备通过缓冲和重采样校正速率，尚未测量多设备起始时间偏差或相位同步。
- 普通应用无需驱动；动态声卡/原声接管需要已准备好的测试签名环境和本包驱动。UAC 授权只对应明确的设备管理操作。
- Windows 虚拟 MIDI 输出、SysEx、AU 替换工作流、系统默认设备管理、长录音分段、完整休眠恢复、托盘、正式签名与安装更新仍未完成。不能将 Preview 4 称为已验证的完整 Mac 等价版。


## Preview 5 迭代范围

本轮补齐长录音无缝分段、自动节点生命周期、设备音量/静音/默认选择、被动电平、托盘、休眠图重建与录音续写、AU/插件显式替换、完整 API CLI、版本化安装升级回退和卸载。

MIDI 增加 64 KiB SysEx 和 Windows MIDI Services 虚拟输出桥接；三种插件移入独立进程，崩溃/超时隔离并显式重试；LV2 状态增加最多 128 文件、768 KiB 内嵌资源的路径保存/恢复。插件隔离不是文件权限沙箱，100 ms 处理超时可能让图出现一次停顿。

Windows MIDI Services 使用官方开发预览 SDK，受系统服务可用性限制。Mac 的 CoreMIDI 虚拟端口在旧版 Windows 上没有完全等价的内置公开接口；这里不安装第三方虚拟 MIDI 驱动来掩盖平台差异。正式签名、真实音频设备、内核驱动装载、跨应用 MIDI 和用户插件仍须实际验收。不能用代码覆盖率或 CI 无声卡环境替代这些门槛。
