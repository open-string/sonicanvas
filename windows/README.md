# Windows 开发入口

状态日期：2026-09-16；开发分支：`codex/windows-preview-5`。

Windows 与 Mac 在同一仓库开发，共用产品模型、Web UI 和协议语义。Windows 使用 **Sonicanvas 自有虚拟声卡驱动**。完整路线、排期和验收标准见 [迁移方案](../docs/windows-migration-plan.zh.md)。

## Windows Preview 7

本版合并主程序与 MIDI 子进程的相同运行库，保留全部功能和自包含部署。仅逐字节一致的文件可以共用，差异会中止打包；`PACKAGING-REPORT.json` 记录共享文件及节省字节数。

本轮新增 Win10 目标、实际取音能力探测、受保护的设备管理服务和正式签名构建入口；详见 [正式版推进说明](../docs/windows-release-readiness.zh.md)。

当前功能和验收步骤见 [测试指南](WINDOWS-TEST-GUIDE.md)；[Preview 4 验证记录](../docs/windows-preview-4-validation.zh.md)仅保留历史构建证据。Preview 5 增加 SysEx、系统服务虚拟 MIDI、插件进程隔离、LV2 资源状态、AU 替换、设备管理、长录音、休眠、托盘、完整 CLI 和安装更新。

首个完整用户态测试包包括 `Sonicanvas.exe`（WinForms / WebView2）、`.NET 10` 控制服务、C++ 原生音频核心、现有 Web 画布、运行时、许可文件和 SHA-256 清单。测试入口见 [Windows 测试说明](WINDOWS-TEST-GUIDE.md)，完整未完成项见 [功能对齐记录](parity.md)。

| 模块 | 已实现 | 当前证据 |
|---|---|---|
| 原生音频图 | 输入/应用/系统声音、tone、mixer、gain/LP/HP、Block 展开、监听、录音、电平 | ASan/UBSan 信号测试通过；真实 HTTP → C++ DSP → WAV 测试通过 |
| WASAPI | 48 kHz 浮点共享流、声道绑定、独立采集/播放线程、起始预缓冲、错误与队列统计 | Windows x64 MSVC 编译；硬件采集与监听待 Windows 真机 |
| 应用识别 | 音频会话枚举、同路径父进程归组、路径/PID/创建时间绑定、退出与重新绑定 | Windows 代码编译；真实应用捕获范围待测 |
| 文件/录音 | Media Foundation 文件解码与循环、异步多声道 PCM16 WAV、周期性文件头更新、排空/失败保留 | WAV/队列/录音自动化信号验证；Windows Media Foundation 转换/播放专项测试通过 |
| 控制和生命周期 | 图更新保留健康采集流、配置事务、HTTP/SSE、核心监督与重启、关闭时保存录音 | 32 个行为断言、HTTP/SSE、崩溃恢复端到端测试通过 |
| Web / 桌面壳 | 原画布、Windows 快捷键与权限分支、文件选择、菜单、诊断导出 | 浏览器实际点击音源/录音机、自动连线、开始/停止及文件列表验证；Windows 原生窗口、新建/设置菜单、画布录音/停止、WAV 校验和正常退出通过 |
| MIDI | WinMM 输入/输出、软件键盘、16 步音序器、短消息透传、断线全音符关闭 | 采样位置/门长/连续性/扫尾测试；硬件待测 |
| 插件 | CLAP / VST3 / LV2 扫描、音频/MIDI、参数、原生编辑器、状态与延迟补偿 | 每种格式有实际 DLL 测试；兼容范围见测试指南 |
| 时钟与接管 | 每流自适应重采样；专用自有声卡接管应用、持久化恢复日志与退出守护 | ±750 ppm 模拟与恢复事务测试；实际设备/应用待测 |
| 自有驱动 | 统一时钟、WaveRT 多实例、1–64 声道、DMA 转送、界面创建/改名/改声道/删除、测试签名包 | 核心算法通过；驱动装载与真实音频待独立 Windows 测试 |

**已实现自有 WaveRT 驱动并加入独立测试签名包的构建流程**，实际可用性仍以 Windows 装载和传音验收为准。完整 CI 包的 `driver/` 目录提供内核实验材料，普通启动不安装驱动；详见 [驱动测试说明](driver/WINDOWS-DRIVER-TEST.md)。没有 VB-CABLE 依赖。Preview 4 新增 WinMM MIDI 输入/输出、键盘/音序器、CLAP/VST3/LV2 宿主、动态声卡、应用输出接管和自适应设备时钟桥接。范围和使用步骤见测试指南；硬件相关能力仍需 Windows 实机验收。

### 生成测试包

先编译用户态和 [自有驱动测试包](driver/README.md)，再执行（省略 `--driver-package` 可只打包用户态）：

```powershell
python windows/scripts/package_windows.py --native build/windows-x64/Release/sc-audio-win.exe --driver-package build/windows-driver-test/driver
```

输出 `build/windows-preview/sonicanvas-windows-preview.7-x64.zip`。脚本编译并打包自包含 .NET 应用，收集许可文件，逐文件校验 ZIP；已有输出必须带有脚本生成的标记才允许重建。不会打包用户配置、日志或录音。`BUILD-INFO.json` 明确记录构建机器，交叉编译不能作为 Windows 真机证据。

### 编译和检查控制面

安装 .NET SDK 10.0.401，在仓库根目录执行：

```sh
dotnet build windows/control
dotnet run --project windows/control-tests
python3 windows/tests/control_http.py --dotnet dotnet --control windows/control/bin/Debug/net10.0/sonicanvasd.dll --web web
dotnet windows/control/bin/Debug/net10.0/sonicanvasd.dll --home build/windows-control-state --web web --port 18439 --native build/windows-x64/Release/sc-audio-win.exe
```

开发页面为 `http://127.0.0.1:18439`，仅监听回环地址。默认正式配置位置为 `%LOCALAPPDATA%/Sonicanvas`，开发时显式使用隔离目录。每次修改先保存完整草稿再提交内存状态；存储失败不消耗撤销记录。配置目录通过文件锁防止两个服务实例同时写入。

模型对照在 macOS 上完成：430 个 Mac/Windows 模型请求对比、358 个端口数量对比、32 个路由/历史/Block/持久化断言，以及实际 HTTP/SSE 集成测试。通过浏览器验证了原画布创建配置、任务模板创建录音节点和撤销。Windows 主机的控制测试、HTTP/SSE、Media Foundation 转换、C++ DSP 与录音集成已通过；原生 WinForms/WebView2 窗口启动及菜单桥接已在 Windows CI 验证；物理设备、单应用捕获和内核驱动仍需真机验收。

## 源码布局

```text
windows/
  audio/                 WASAPI CLI、COM 资源管理、写盘队列、WAV
  include/sonicanvas/     用户态公共头文件
  driver/include/         自有、可脱离操作系统测试的 PCM 转送核心
  driver/wdk/             自有 WaveRT miniport、流、INF 及 WDK 工程
  driver/reference.lock.json  微软参考文件的提交与 SHA-256
  tests/                 传输、WAV、CLI 参数验证
  scripts/               驱动参考下载与 WDK 构建入口
  cmake/                 可选的交叉编译工具链配置
```

## 在 Windows 编译用户态程序

当前目标为 Windows 10 22H2 x64（19045）与 Windows 11 x64。安装 Visual Studio 2022 的“使用 C++ 的桌面开发”、Windows SDK、CMake 3.24+；测试脚本另需 Python 3。在仓库根目录的 Developer PowerShell 执行：

```powershell
cmake -S windows -B build/windows-x64 -A x64
cmake --build build/windows-x64 --config Release
ctest --test-dir build/windows-x64 -C Release --output-on-failure
python windows/tests/cli_smoke.py build/windows-x64/Release/sc-audio-win.exe
```

每一步成功后再执行下一步。用户态程序不需要 WDK，也不会安装驱动。MSVC 原生目标使用静态 CRT；桌面预览包附带 .NET 运行时，WebView2 Evergreen Runtime 由系统提供。

进程捕获依赖 [微软 Application Loopback API](https://learn.microsoft.com/en-us/samples/microsoft/windows-classic-samples/applicationloopbackaudio-sample/)，官方示例要求系统 build 20348 或更高。Preview 6 使用实际 activation、初始化和启动探测，并将安装与驱动目标降至 Win10 22H2。Win10 与 Win11 仍需分别运行真实双应用隔离验收，不能仅用示例 build 数字判定支持。

## 手工音频验证

先列出端点；后续命令使用返回的完整 `endpointId`，不能用显示名称替代。

```powershell
$audio = '.\build\windows-x64\Release\sc-audio-win.exe'
& $audio list
& $audio capture-process --pid 1234 --seconds 10 --out '.\process-test.wav'
& $audio capture-input --seconds 10 --out '.\mic-test.wav'
& $audio capture-output --seconds 10 --out '.\system-test.wav'
```

把 `1234` 换成正在播放音频的应用进程 ID。默认包括它的子进程；`--exclude-tree` 则捕获该进程树之外的输出。CLI 进程捕获不会自动静音应用原来的播放。常驻音频图已实现路径/创建时间绑定、同路径进程树归组和约 5 秒间隔的故障重试，仍需真机验证。

`capture-input` / `capture-output` 可以传入 `--endpoint '完整 ID'`；省略时使用系统当前默认端点，仅在启动时解析。CLI 在设备移除、权限拒绝、格式不支持时报告失败；常驻图由控制服务重试失败流。

向明确选中的播放设备发送低电平测试音：

```powershell
& $audio tone --endpoint '从 list 复制的 render endpointId' --seconds 5 --frequency 440 --gain 0.05
```

驱动完成后，真实转送验收顺序是：从 `Sonicanvas Microphone` 开始录音，再向 `Sonicanvas Send` 播放测试信号，分析录音频率、左右声道、幅度和时间；随后验证多个录音客户端同时读取。当前 `list` 只报告系统确实存在的端点。

### 原型的格式与结果边界

- 目前统一请求 **48 kHz、双声道、PCM16、共享模式**，使用系统 PCM 自动转换标志；仍不能保证每个端点接受这个组合。不支持时明确失败，后续补格式枚举与重采样。
- `--seconds` 范围为 1–3600。输出必须是新文件，程序拒绝覆盖已有文件；父目录需已存在。
- 退出码：`0` 成功；`1` 请求或运行错误；`3` 没有收到音频帧。标准输出报告帧数、静音标记、断流数、时间戳错误和取消状态，标准错误报告错误 JSON。
- `silentFrames` 只统计 WASAPI 的静音标记；尚未对每个样本计算能量，不能当作可听性证明。
- 录音暂时按收到的音频包顺序保存。报告时间戳/断流异常，但尚未按设备时钟补齐丢失的时间；WAV 时长可能短于请求时间。
- 写盘队列满时停止并报告错误，不悄悄丢帧。每秒更新文件头；正常停止会完整收尾。断电/强制终止不保证完整恢复，`fflush` 也不等于物理磁盘持久化。
- 这些命令是底层诊断入口。同一个 `sc-audio-win.exe core` 已提供常驻 JSON 行协议、图调度、基础 DSP 和录音，由控制服务连接 Web 画布。

## 在 macOS / Linux 验证公共代码

```sh
cmake -S windows -B build/windows-portable -DCMAKE_BUILD_TYPE=Debug -DSONICANVAS_SANITIZERS=ON
cmake --build build/windows-portable
ctest --test-dir build/windows-portable --output-on-failure
```

测试覆盖：环形回绕、读者互不消耗、空洞和陈旧音频补零、晚到帧拒绝、边界/溢出、重置、随机模型对照；WAV 文件头、声道字节、静音、Unicode 路径、拒绝覆盖和中途收尾。它们验证算法和文件实现，不能证明 Windows 音频、内核 IRQL 或设备生命周期正确。

本次另用 [LLVM-MinGW 20260908](https://github.com/mstorsjo/llvm-mingw/releases/tag/20260908) 的 macOS UCRT 工具链编译 Windows x64：

```sh
cmake -S windows -B build/windows-x64-cross \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_TOOLCHAIN_FILE=cmake/mingw-toolchain.cmake \
  -DSONICANVAS_MINGW_ROOT=/absolute/path/to/llvm-mingw
cmake --build build/windows-x64-cross
```

对应归档 `llvm-mingw-20260908-ucrt-macos-universal.tar.xz` 的 SHA-256 为 `d1dc5d1ecf3a3ced5ed5544c72f1acd0c8e84eb3024d520ecc6b143eec62a149`。交叉编译只检查 Windows API 声明、目标代码和链接，不会运行 EXE 或编译 WDK 项目。SDK 未带进程回环参数头时，使用单独文件中的公开 ABI 声明，并检查结构大小和偏移。

## 自有驱动的下一步

多实例与 1–64 声道端点、统一时钟、DMA/通知、INF 与显式安装工具已写入项目。请按 [驱动测试说明](driver/WINDOWS-DRIVER-TEST.md)在独立 Windows x64 测试环境验证真实 Render → Capture 转送、多客户端、停止重启、睡眠、Verifier 和 HVCI；并继续推进正式签名。

MIDI 硬件/热插拔、实际第三方插件、原声接管、多声卡传音及长时间漂移需实机覆盖；虚拟 MIDI 输出、系统默认设备管理、长录音分段与安装升级已实现，其中 Windows MIDI Services 虚拟输出需要受支持的 Win11 系统；普通 Win10 可使用硬件 MIDI、软件键盘、音序器和插件。测试包交付不代表完整目标已经完成。
