# Windows Preview 6：Win10 兼容与正式版安装准备

日期：2026-09-16。分支仍为 `codex/windows-preview-5`，包版本为 **1.1.0-windows-preview.6**。本版目标为 **Windows 10 22H2 x64（build 19045）及 Windows 11 x64**；当前仍是应用未正式签名、驱动仅测试签名的预览包。

## 下载与来源

**推荐下载：[Preview 6 单文件 EXE 安装包](https://github.com/open-string/sonicanvas/actions/runs/35058085475/artifacts/10430714172)。** 解压 GitHub 外层归档后，双击 `Sonicanvas-Windows-Preview-6-Setup-x64.exe`。

- EXE 大小：129,918,636 字节。
- 安装器源码提交：`ff9498961d493df5fe46bc97aaa698dbff1b7c95`。
- [安装器 CI](https://github.com/open-string/sonicanvas/actions/runs/35058085475) 全部通过；[安装验收证据](https://github.com/open-string/sonicanvas/actions/runs/35058085475/artifacts/10431062636) 包含结果、界面截图与录音。
- 已验证中文向导完整显示与取消、677 个安装文件、中文/空格/单引号路径、模块隔离、开始菜单与卸载注册、已安装应用 UI/WAV、CLI、重复安装保留状态与自选目录、拒绝卸载运行中应用、卸载保留用户数据。
- CI 主机已有运行库；缺失依赖时的首次联网安装、普通用户授权及真实音频设备仍需实机覆盖。预览安装器不自动安装内核驱动。

EXE SHA-256：

```text
cf15481457149cd0956adf8a39c06227573fadebf0310de74eb463f038a2def3
```


便携包：[sonicanvas-windows-preview-6-x64](https://github.com/open-string/sonicanvas/actions/runs/35057189694/artifacts/10431048147)。GitHub 下载的是外层归档，请取出并完整解压内层 `sonicanvas-windows-preview.6-x64.zip`。

| 项目 | 值 |
| --- | --- |
| 应用与驱动源码提交 | `ff9ac42cd7d7cdd8f9972b39740fac3388449bd2` |
| 内层应用 ZIP 大小 | 107,234,115 字节 |
| 逐文件校验 | 677 个文件通过 SHA-256 检查 |
| 应用 / INF 最低目标 | Windows build 19045 |
| 自研驱动 | WaveRT 0.5.0.0，1–64 声道，最多 16 卡 |
| 内核驱动自动安装 | 预览安装器不自动安装；正式配方已接入签名检查与统一安装 |

内层应用 ZIP SHA-256：

```text
8a03b9722105f15ce246255ca6d3259b79680988e6fbf07cdaddbc8c280833b4
```

## 本轮新增内容

- 修复旧安装器 build 20348、旧驱动 INF build 22621 排除普通 Win10 的问题；最低目标统一为 19045，并加入 Win10 Inf2Cat 验证。
- 单应用音频接口执行真实 activation、48 kHz 浮点初始化与启动探测；返回 `supported / unavailable / failed` 与 HRESULT。成功启动不等于已证明实际声音隔离。
- 新增受保护的 `SonicanvasDeviceManager` 系统服务，通过本机命名管道管理固定的自研驱动；普通交互用户无需为每次卡操作再次授权，服务不接受任意命令、路径或驱动包。
- 帮助菜单加入兼容性检查和虚拟声卡修复，诊断包含系统版本、驱动和服务状态。修复使用独立的较长请求超时并阻止重复发起。
- Win10 不启动 Windows MIDI Services 虚拟设备桥；WinMM 硬件 MIDI、软件键盘、音序器与插件保持独立。
- 正式发布新增签名候选包组装、统一安装配方、应用与微软驱动签名校验、文件完整性及绑定包哈希的验收记录检查。具体发布入口见 [正式版推进说明](windows-release-readiness.zh.md)。

## 已通过的验证

[应用与驱动完整 CI](https://github.com/open-string/sonicanvas/actions/runs/35057189694) 的全部必需作业通过；可选自托管 WDK transport 作业未启用。

| 范围 | 证据与边界 |
| --- | --- |
| 公共音频、传输、MIDI 与时钟算法 | 8 组 CTest，包括新服务请求的允许列表边界；Linux ASan/UBSan 通过 |
| 控制面、HTTP/SSE、CLI、Mac 协议对齐 | Windows / Linux / macOS 回归与 Mac 模型对比通过 |
| Windows 原生层 | MSVC、CLAP/VST3/LV2 实际测试 DLL、MIDI/SysEx、插件故障隔离、Media Foundation、HTTP → DSP → WAV 通过 |
| Windows 设备服务 | 真实 SCM 服务启动/停止、管道畸形请求与断开恢复、服务进程身份检查通过；实际标准账户可调用服务、不能删除系统服务。此测试没有装载内核驱动 |
| 正式发布检查 | 测试签名驱动、多余文件、开发证书、篡改文件和未签名应用被拒绝；正式安装配方编译通过，尚无微软返回包的正向签名验收 |
| 驱动 | WDK 构建、Win10/Win11 INF 校验和临时测试签名包生成通过；不能代替驱动装载/传音验收 |
| 打包后的界面 | 原生窗口、设置/新建菜单、文件对话框、画布连线/录音、MIDI 键盘/音序器、插件替换/重试、托盘恢复与正常退出通过 |
| 独立产物检查 | 应用 ZIP 与 GitHub 归档哈希、全部文件清单、构建提交、x64 PE 格式、INF 最低版本通过；已查看界面截图并解码录音文件 |

界面证据：[sonicanvas-windows-ui-evidence](https://github.com/open-string/sonicanvas/actions/runs/35057189694/artifacts/10431660703)。录音为 48 kHz、双声道、PCM16、60,000 帧，左右一致，峰值约 0.85，无削波。

自动化桌面环境是 **Windows Server 2022 build 20348**，WebView2 153.0.4234.32。CI 报告明确记录 `hardwareAudioValidated: false`、`driverInstalledByTest: false`，不能据此宣称 Win10/Win11 实机与虚拟卡已通过。

## 在 Win10 上测试

1. 运行 `winver`，确认 Windows 10 22H2、build 19045、x64。更早 Win10 / LTSC 19044 不在本次安装器基线内。
2. 退出托盘中的旧版，使用本页新的 Preview 6 安装包；旧 Preview 5 文件不会自动变成新版。普通应用功能不要求驱动测试环境。
3. 打开帮助菜单中的音频兼容性检查，保存诊断报告。
4. 让两个应用同时播放不同声音，录制其中一个并回放，确认未混入另一个。完整步骤及自动取音验收脚本见 [测试指南](../windows/WINDOWS-TEST-GUIDE.md) 和 [正式版推进说明](windows-release-readiness.zh.md)。
5. 文件、录音、插件、MIDI 测试通过后，再按 [驱动测试指南](../windows/driver/WINDOWS-DRIVER-TEST.md) 准备独立驱动环境，测试虚拟卡和原声接管。

现有用户关于“应用取音和大部分功能已跑通”的反馈来自先前预览版，尚未记录足以替代本轮 Win10 验收的系统与设备信息。

## 正式版剩余条件

需要微软 Hardware Developer/Partner Center 及签名材料、适用的 HLK/WHCP 与微软返回驱动，随后完成 Win10/Win11 的真实取音和虚拟卡传音、标准用户、升级/卸载、睡眠恢复、Verifier、Secure Boot/HVCI 验收，并验证最终签名安装器。当前仓库尚未接入发布签名身份，也没有已注册的 Win10 实机测试节点。
