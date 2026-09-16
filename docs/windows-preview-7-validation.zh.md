# Windows Preview 7：保留功能的体积精简

日期：2026-09-16。分支为 `codex/windows-preview-5`，应用版本为 **1.1.0-windows-preview.7**。本版只调整打包与运行库布局，保留 Preview 6 的功能、音频处理、语言资源、自包含 .NET 部署和 Windows 10 22H2 x64（19045）最低目标。

## 下载与来源

**推荐下载：[Preview 7 单文件 EXE 安装包](https://github.com/open-string/sonicanvas/actions/runs/35105814961/artifacts/10450401828)。** 解压 GitHub 外层归档后，双击 `Sonicanvas-Windows-Preview-7-Setup-x64.exe`。

- EXE 大小：94,132,328 字节。
- 安装器源码提交：`1b5f895bd8cd48b68041da00a8bdae3c8e625916`。
- [安装器 CI](https://github.com/open-string/sonicanvas/actions/runs/35105814961) 全部通过。
- EXE SHA-256：`ad905c955fc7b4a7226fa7e06f268db9070249a9c7598200ffd7ab0bb291fe5e`。

便携包：[sonicanvas-windows-preview-7-x64](https://github.com/open-string/sonicanvas/actions/runs/35104093717/artifacts/10449368032)。GitHub 下载的是外层归档，请取出并完整解压内层 `sonicanvas-windows-preview.7-x64.zip`。

| 项目 | 值 |
| --- | --- |
| 应用与驱动源码提交 | `70d54a1e1bc99950195b663bf6e2e131b2608713` |
| 内层应用 ZIP | 71,447,809 字节 |
| 内层 ZIP SHA-256 | `b9b35112657c239c5b0c6fc9f630c4551d66ee2fcf27e439a99c60a702642c07` |
| 逐文件校验 | 489 个文件通过 SHA-256 检查 |
| 自研驱动 | WaveRT 0.5.0.0，测试签名，预览安装器不自动安装 |

## 实际体积对比

基线为 [Preview 6 最终交付](windows-preview-6-validation.zh.md)。MB 按 1,000,000 字节计算。

| 内容 | Preview 6 | Preview 7 | 减少 |
| --- | ---: | ---: | ---: |
| 单文件 EXE 安装包 | 129.92 MB | 94.13 MB | 35.79 MB / 27.55% |
| 便携 ZIP | 107.23 MB | 71.45 MB | 35.79 MB / 33.37% |
| 单版本程序文件 | 268.17 MB | 187.19 MB | 80.98 MB / 30.20% |

程序文件数据为 ZIP 解压后的文件字节总和，包含校验清单；不包括磁盘分配单元、用户配置、录音、系统依赖和升级时保留的旧版本。

## 精简方式与保留内容

1. **主程序与 MIDI 子进程共用随包运行库。** 旧包在 `midi-service/` 再带了一份运行库，其中 185 个文件与主目录逐字节相同，占 80,319,240 字节。新包保留 MIDI 独立进程，将其程序和专属依赖放到主目录。
2. **先统一框架，再检查文件。** MIDI 显式引用与主窗口一致的 Windows Desktop 框架，保留 .NET 10.0.12。旧 MIDI 的 `Microsoft.VisualBasic.dll`、`System.Drawing.dll` 转发程序集与窗口框架不同，不能按文件名直接覆盖。统一后，发布目录只有逐字节一致的同名文件才能共用；任一冲突都会在复制前中止构建。开发构建仍支持原来的 `midi-service/` 路径。
3. **移除两份开发用 XML API 文档。** 删除 WebView2 Core / WinForms 的 IntelliSense 文档，共 653,900 字节。运行时 DLL、运行配置、SDK、语言资源、许可证、CLI、测试指南和驱动材料均保留。

包内 `PACKAGING-REPORT.json` 记录 266 个共享文件的路径、大小、哈希及两份移除文档。这是当前各项目独立发布输出的合并报告；MIDI 对齐 Windows Desktop 框架后，其独立发布目录会包含更多桌面运行库，因此报告的共享字节数与“相对 Preview 6 的实际减少量”口径不同。实际节省以本页体积表为准。

对旧包 677 个清单条目的独立检查结果：653 个条目在新路径下内容完全一致；20 个为本轮重编译程序、构建元数据、测试签名材料或版本说明；2 个为上述框架转发程序集对齐；2 个为移除的开发文档。全部运行依赖路径均有对应文件，所有语言资源和专属 MIDI SDK 内容保持一致。

音频 DSP、采样率设置、插件协议和产品功能未做精简。用户仍无需另外安装 .NET；首次安装时缺少 WebView2 的联网准备流程与 Preview 6 相同。

## 已通过验证

- [应用与驱动完整 CI](https://github.com/open-string/sonicanvas/actions/runs/35104093717)：全部必需作业通过，可选自托管 WDK transport 未启用。覆盖控制面、HTTP/SSE、CLI、Mac 模型对齐、音频/传输算法、真实插件测试 DLL、录音、设备管理服务及 WDK 构建。
- 新增打包回归：相同文件与语言资源保留、同名 DLL 冲突时不产生部分合并、只删除明确列出的 API 文档。
- 新增成品启动检查：将 `DOTNET_ROOT` 指向不存在的目录，启动 CLI、MIDI UMP 自测和服务能力探测；解析 .NET 加载日志，确认三次启动均选择包内同一个 `coreclr.dll`。四个托管程序的配置均为自包含部署。
- [桌面及运行库证据](https://github.com/open-string/sonicanvas/actions/runs/35104093717/artifacts/10450096183)：包含窗口截图、逐项结果、加载日志和录音。界面、键盘、音序器、插件替换、文件对话框、托盘恢复和正常退出通过。
- 独立验证下载归档、全部文件哈希、x64 二进制、构建提交及驱动最低系统版本。已查看界面截图并解码录音：48 kHz、双声道 PCM16、58,560 帧，左右一致，峰值约 0.85，无削波。

[实际安装器验收证据](https://github.com/open-string/sonicanvas/actions/runs/35105814961/artifacts/10449828986) 全部通过：中文向导与取消、489 个安装文件校验、中文/空格/单引号路径、PowerShell 模块隔离、安装后 CLI/MIDI 与包内运行库加载、开始菜单与卸载注册、已安装界面/录音、CLI、重复安装保留状态和自选目录、拒绝卸载运行中应用、卸载保留用户数据。已独立查看向导及应用截图并解码安装后录音。正式安装配方也已编译检查；这不代表正式签名验收完成。

新增运行库检查曾将路径中的单引号误识别为字段结束符；现已按日志字段边界解析，并在同一特殊路径下重跑通过。该修复只改变验收脚本，应用归档仍固定为上述已通过完整 CI 的提交。

## 验证边界

自动化环境为 **Windows Server 2022 build 20348**。MIDI 服务能力探测在该系统正常返回不可用；UMP 编解码自测和 MIDI 子进程启动通过，不代表 Windows MIDI Services 虚拟端点已实机验收。CI 没有装载内核驱动，也不代替 Win10/Win11 实际声卡、跨应用 MIDI 与长期音频稳定性测试。

本次精简保留原有兼容范围和签名状态。安装器尚无发布者正式签名，虚拟声卡仍需驱动测试签名环境。正式发布条件见 [正式版推进说明](windows-release-readiness.zh.md)，实机操作见 [Windows 测试指南](../windows/WINDOWS-TEST-GUIDE.md)。
