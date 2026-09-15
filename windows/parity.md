# Windows 与 Mac 功能对齐记录

目标：用户要求继续迁移到产品功能与 Mac 一致；先形成值得在 Windows 上试用的版本，再交付真机测试。下面列出的暂缺能力全部继续属于目标，不因首个测试包范围而删除。

基线：Mac 产品提交 `765fb9e`，模型 v4；当前源文件仍是行为真源。记录日期 2026-09-15。

| 能力 | Mac 真源 | Windows 当前证据 | 尚需完成 |
|---|---|---|---|
| Profile / 节点 / 声道端口 | `Model.swift`、`Engine.swift` | C# 模型通过 430 个创建请求和 358 个端口数对照 | 持续增加完整交互契约用例 |
| 连线、静音、防环、声道裁剪 | `Engine.swift` | 控制层及音频图实际信号测试通过 | Windows 声卡信号验证 |
| 撤销/重做、配置保存 | `Engine.swift`、`Store.swift` | 内存事务、原子替换、错误回滚、文件锁测试 | Windows 文件锁及异常断电验证 |
| Profile 交换、Block 库、实例/解散 | `Engine.swift`、`AudioCore.swift` | 自包含实例、端口派生、外部连线重接、DSP 展开与实际信号测试 | 插件状态交换、更多异常导入用例 |
| 原 Web 画布、主题、中英、快捷键 | `web/` | 原画布的创建、自动连线、播放、录音保存已验证；Windows 快捷键及 WebView2 壳代码 | 原生窗口、新建配置/设置菜单、画布录音已在 Windows CI 验证；文件对话框和真实设备仍待验收 |
| 输入/输出设备与单应用捕获 | `sc-audio.swift`、`Physical.swift` | WASAPI 常驻图、通道绑定、音频会话/进程身份、归组、重试；Windows MSVC 编译 | Windows 真实采集与格式兼容 |
| 系统音频与原声接管 | `ApiServer.swift`、`AudioCore.swift` | 常驻系统捕获排除自身进程树；Windows 模板接入录音机 | 原声接管、系统默认路由设置/恢复、自有入口、真机反馈防护 |
| tone / mixer / gain / LP / HP | `sc-audio.swift` | 原生 DSP、参数平滑、监听接口、电平；信号测试通过 | Windows 监听真机验收 |
| WAV / 文件播放 / 分轨录音 | `sc-audio.swift` | 多声道 WAV、图内录音、保存/崩溃恢复测试；Windows Media Foundation 实际解码/转换/播放通过 | 真机播放、长录音分段、磁盘满实测 |
| MIDI 输入/键盘/输出/音序器 | `sc-audio.swift` | 配置模型与 MIDI 连线规则 | Windows MIDI 后端、设备热插拔、步进/调度 |
| CLAP / VST3 / LV2 | `plugin_host.swift` 等 | 引用和参数模型已保留 | Windows 插件加载、扫描隔离、编辑器、状态、延迟补偿 |
| AU 导入 | `au_host.swift` | 导入保留节点并给出替换提示 | Windows 无法加载 macOS AU 二进制；需在产品中完成显式重绑定与等效插件工作流，不能静默丢弃或伪称执行 |
| 自动生命周期、设备恢复、环境电平 | `AutoLife.swift`、`AudioCore.swift` | 核心崩溃自动重启已测；进程重启/PID 身份和设备重试代码 | 自动节点生命周期、休眠、环境电平、Windows 插拔/应用重启实测 |
| 自有虚拟声卡 | `virtual-audio.c`、`Driver.swift` | 自有统一时钟、WaveRT 流、固定端点、INF、安装工具；Windows WDK 编译/静态检查/INF校验与测试签名通过 | Windows 装载/真实转送、动态实例、声道/名称修改、Driver Verifier |
| 原生壳、菜单、CLI、诊断 | `sonicanvas-app.swift`、CLI、`Daemon.swift` | WebView2、菜单、文件对话框、退出收尾、诊断导出和底层音频 CLI | 文件选择/定位、快捷键和 DPI 真机验收、托盘、完整 CLI |
| 打包/安装/升级/卸载/签名 | 构建脚本、驱动安装器 | Windows x64 应用/运行时/驱动测试包，逐文件哈希、许可收集、测试签名和显式设备安装/卸载 | 真机启动/装载/卸载、正式应用/驱动签名、HVCI |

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
