# Windows 开发入口

状态日期：2026-09-15；开发分支：`codex/windows-migration`。

Windows 与 Mac 在同一仓库开发，共用产品模型、Web UI 和协议语义。Windows 使用 **Sonicanvas 自有虚拟声卡驱动**。完整路线、排期和验收标准见 [迁移方案](../docs/windows-migration-plan.zh.md)。

## 本次已实现的起点

| 模块 | 已有代码 | 当前验证结果 |
|---|---|---|
| WASAPI 用户态程序 | 设备枚举、进程树捕获、输入设备捕获、输出设备回环、指定端点测试音 | LLVM-MinGW 交叉编译得到 Windows x64 EXE；尚未在 Windows 执行 |
| 录音 | 独立写盘线程、预分配队列、PCM WAV、周期性文件头更新、Ctrl+C 收尾 | WAV 库在 macOS 的 ASan/UBSan 测试通过；Windows 线程与录音路径待测 |
| 自有驱动传输核心 | 带绝对帧号的环形缓冲、独立读者、空洞/过期补零、流重置 | macOS ASan/UBSan 测试通过，含随机参考模型比对 |
| WDK 接入 | 非分页内存、自旋锁包装、x64 MSBuild 静态库工程 | 工程已建立；本机无 WDK，尚未编译 |
| 持续集成 | Linux 可移植测试、Windows MSVC 构建及 CLI 测试、手动 WDK 作业 | 工作流已编写；本次未推送或执行远程 CI |

**目前没有可安装的 Sonicanvas Windows 驱动。** WDK 工程的目标产物是 `SonicanvasTransport.lib`。WaveRT miniport、设备拓扑、INF、`.sys`、签名和安装程序属于下一阶段。

控制面已新增 .NET 10 实现，原 Web 画布可通过该服务编辑 Profile、节点、声道连线及 Block，支持撤销/重做、导入导出、SSE 同步与配置持久化。当前启动页如实显示音频核离线；下一步接入常驻原生音频图。该状态仍属于开发构建，完整功能清单见 [功能对齐记录](parity.md)。

### 编译和检查控制面

安装 .NET SDK 10.0.401，在仓库根目录执行：

```sh
dotnet build windows/control
dotnet run --project windows/control-tests
python3 windows/tests/control_http.py --dotnet dotnet --control windows/control/bin/Debug/net10.0/sonicanvasd.dll --web web
dotnet windows/control/bin/Debug/net10.0/sonicanvasd.dll --home build/windows-control-state --web web --port 18439
```

开发页面为 `http://127.0.0.1:18439`，仅监听回环地址。默认正式配置位置为 `%LOCALAPPDATA%/Sonicanvas`，开发时显式使用隔离目录。每次修改先保存完整草稿再提交内存状态；存储失败不消耗撤销记录。配置目录通过文件锁防止两个服务实例同时写入。

本次在 macOS 上完成：430 个 Mac/Windows 模型请求对比、358 个端口数量对比、32 个路由/历史/Block/持久化断言，以及实际 HTTP/SSE 集成测试。通过浏览器验证了原画布创建配置、任务模板创建录音节点和撤销。Windows 构建/运行结果仍需另行记录。

## 源码布局

```text
windows/
  audio/                 WASAPI CLI、COM 资源管理、写盘队列、WAV
  include/sonicanvas/     用户态公共头文件
  driver/include/         自有、可脱离操作系统测试的 PCM 转送核心
  driver/wdk/             WDK 非分页内存/同步封装及静态库工程
  driver/reference.lock.json  微软参考文件的提交与 SHA-256
  tests/                 传输、WAV、CLI 参数验证
  scripts/               驱动参考下载与 WDK 构建入口
  cmake/                 可选的交叉编译工具链配置
```

## 在 Windows 编译用户态程序

首个产品目标是 Windows 11 x64。安装 Visual Studio 2022 的“使用 C++ 的桌面开发”、Windows SDK、CMake 3.24+；测试脚本另需 Python 3。在仓库根目录的 Developer PowerShell 执行：

```powershell
cmake -S windows -B build/windows-x64 -A x64
cmake --build build/windows-x64 --config Release
ctest --test-dir build/windows-x64 -C Release --output-on-failure
python windows/tests/cli_smoke.py build/windows-x64/Release/sc-audio-win.exe
```

每一步成功后再执行下一步。用户态程序不需要 WDK，也不会安装驱动。MSVC 生成的开发产物可能需要匹配的 Visual C++ 运行库；安装器尚未处理该依赖。

进程捕获依赖 [微软 Application Loopback API](https://learn.microsoft.com/en-us/samples/microsoft/windows-classic-samples/applicationloopbackaudio-sample/)，官方示例要求系统 build 20348 或更高。此处选择 Windows 11 作为验证基线，暂不承诺 Windows 10 常见桌面版本。

## 手工音频验证

先列出端点；后续命令使用返回的完整 `endpointId`，不能用显示名称替代。

```powershell
$audio = '.\build\windows-x64\Release\sc-audio-win.exe'
& $audio list
& $audio capture-process --pid 1234 --seconds 10 --out '.\process-test.wav'
& $audio capture-input --seconds 10 --out '.\mic-test.wav'
& $audio capture-output --seconds 10 --out '.\system-test.wav'
```

把 `1234` 换成正在播放音频的应用进程 ID。默认包括它的子进程；`--exclude-tree` 则捕获该进程树之外的输出。进程捕获不会自动静音应用原来的播放，也尚未做应用身份绑定、浏览器多进程归组或 PID 变化后的自动恢复。

`capture-input` / `capture-output` 可以传入 `--endpoint '完整 ID'`；省略时使用系统当前默认端点，仅在启动时解析。设备移除、权限拒绝、格式不支持会报告失败，尚未自动重连。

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
- 这些命令是底层验证程序，尚未实现 Mac `sc-audio` 的完整 JSON 行协议、图调度、混音、效果器或 Web 控制面。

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

详见 [驱动开发说明](driver/README.md)。按下面顺序推进：

1. 在 Windows WDK 主机编译传输静态库，修复编译与静态分析结果。
2. 接入自有 WaveRT adapter/stream，定义一对固定的播放与录音端点、统一帧时钟、读写延迟和停止/恢复行为。
3. 加入 INF、设备身份和测试包，在测试机验证端点枚举及实际 Render→Capture 传音。
4. 完成多客户端、睡眠唤醒、服务重启、拔插、Driver Verifier、HVCI 等测试，再推进正式签名与安装/卸载。
5. 将通过验证的捕获/播放路径接入图引擎、控制协议和现有 Web UI。

固定端点驱动是 Windows 产品 MVP 的发布条件。驱动未完成期间交付开发原型；不引入 VB-CABLE 或其他第三方虚拟声卡来替代该条件。
