# Windows Preview 5 单文件安装包

**2026-09-16 状态更新：** 用户反馈已跑通应用声音获取和绝大部分应用层功能；虚拟声卡仍需准备驱动测试签名环境。当前发布分支及验收范围见 [分支当前状态](windows-branch-status.zh.md)。以下安装包与构建记录保持不变。

## 下载

[下载安装包归档](https://github.com/open-string/sonicanvas/actions/runs/34997916798/artifacts/10408771160)，取出其中的 **`Sonicanvas-Windows-Preview-5-Setup-x64.exe`** 即可安装。其余两个文件是校验值和构建来源记录，无需一同运行。GitHub Actions 下载可能要求登录，当前归档有效期到 2026-12-14（UTC）；本地保存的 EXE 不受归档有效期影响。

| 项目 | 值 |
| --- | --- |
| 应用版本 | `1.1.0-windows-preview.5` |
| EXE 大小 | 129,850,326 字节，约 130 MB |
| 安装器源码 | `a7bd448fd1733ad924bac4d00cb15ed0c8534204` |
| 应用源码 | `788248cc6ec84951987f248849b362f9f935711e` |
| 构建与验收 | [Windows CI 34997916798](https://github.com/open-string/sonicanvas/actions/runs/34997916798)，全部通过 |

EXE 的 SHA-256：

```text
dbc7bc7629b2de4e449b33ad52a6df749ca76999602f83325b51485700e3afd2
```

在 Windows PowerShell 中可使用 `Get-FileHash .\Sonicanvas-Windows-Preview-5-Setup-x64.exe -Algorithm SHA256` 核对。哈希用于检查文件完整性，不能替代发布者代码签名。

## 安装与启动

使用 **Windows 11 x64**，双击 `Sonicanvas-Windows-Preview-5-Setup-x64.exe`，按向导选择目录并安装；完成后可直接启动，也可从开始菜单打开 **Sonicanvas Windows Preview**。

- 默认安装到 `%LOCALAPPDATA%\Programs\SonicanvasPreview`，面向当前用户。
- 包含 Preview 5 应用、.NET 运行时、命令行工具和自研驱动测试材料。
- 缺少 WebView2 时自动调用微软安装程序下载运行时，因此首次安装应保持联网。包内已包含 Visual C++ v14 x64 安装程序，缺失或过旧时会请求管理员权限。
- 配置、录音与日志位于 `%LOCALAPPDATA%\Sonicanvas.WindowsPreview`。安装日志为其中的 `logs\install-*.log`。
- 安装器和应用目前没有发布者代码签名。微软运行库自身的数字签名会在构建和安装时检查。

安装包沿用已验证应用归档，应用文件没有重新编译或改写。应用与安装器的源码提交分别记录在 `SETUP-BUILD-INFO.json`。

## 升级与卸载

重复运行安装包会验证应用归档及逐文件哈希，再沿用版本目录安装，并自动识别上一次选择的自定义目录。请先从托盘退出旧程序，安装后重新启动。已有配置和录音保留。

在 Windows“设置 → 应用 → 已安装的应用”中卸载 **Sonicanvas Windows Preview**。卸载前从托盘退出程序；卸载会保留配置、录音与用户额外文件。驱动使用独立卸载流程。

版本回退命令与完整功能测试步骤见 [Windows 测试指南](../windows/WINDOWS-TEST-GUIDE.md)。便携 ZIP 方式仍然可用，见 [Preview 5 应用交付记录](windows-preview-5-validation.zh.md)。

## 自研音频驱动

安装包包含自研 WaveRT 驱动材料，没有 VB-CABLE 依赖。应用向导不安装内核驱动、不修改测试签名或安全启动；动态虚拟声卡和原声接管需要按已安装版本目录下的 `driver\WINDOWS-DRIVER-TEST.txt` 单独准备并验收。

普通文件播放、录音、插件和复制模式的应用捕获可以先测试。最新用户反馈与剩余验收见 [分支当前状态](windows-branch-status.zh.md)，历史自动化覆盖见 [Preview 5 记录](windows-preview-5-validation.zh.md)。

## 构建

安装包使用 Inno Setup；固定应用归档及编译器版本，校验来源哈希，保留许可证。构建入口、依赖来源和自动化验收方法见 [安装包源码说明](../packaging/windows/README.zh.md)。

## 已完成的安装验收

[验收证据归档](https://github.com/open-string/sonicanvas/actions/runs/34997916798/artifacts/10408124043) 包含中文向导截图、应用 UI/WAV、安装日志和机器可读结果。Windows Server 2022 x64 上实际执行了：

- 中文向导显示与取消，取消后没有创建安装目录。
- 安装到含中文、空格和单引号的目录，并校验已安装版本的全部 **675 个文件**。
- 从带 PowerShell 7 模块路径的环境启动安装器，验证安装脚本的系统模块隔离。
- 已安装应用的原生界面、文件选择、插件替换、录音与正常退出。
- 通过实际开始菜单快捷方式启动普通用户会话，再用 CLI 验证实例身份和版本。
- 不传安装目录重复运行安装包，自动找到原自定义目录，版本指针与用户数据保持一致。
- 音频核心运行时明确拒绝卸载；停止后通过注册的卸载命令成功卸载，移除开始菜单与卸载项，并保留录音、配置和额外用户文件。

根目录的管理入口增加了 PowerShell 5 参数兼容处理；开始菜单由 Inno Setup 写入 Unicode 快捷方式，并记录哈希用于卸载时核对归属。版本目录内的应用、原管理引擎和驱动材料保持原归档的完整内容。

下载到本地后，另行核对了 GitHub 外层归档、EXE 与校验文件的 SHA-256、构建来源和 Windows PE 标识，并查看最终中文向导与应用录音截图。重新读取录音得到 48 kHz、PCM16 双声道、56,160 帧（1.17 秒），左右样本一致，RMS 为 0.6011198703，峰值为 0.8500061035。此次应用 UI 运行时为 WebView2 131.0.2903.86。

**验收范围：** CI 主机已有 WebView2 和 Visual C++ 运行库。本次验证了依赖检测及安装后的可用性；缺少依赖时的首次联网安装、标准用户的管理员授权，以及真实音频设备和内核驱动装载仍需 Windows 实机确认。跨版本升级/回退的原引擎验证见 [Preview 5 记录](windows-preview-5-validation.zh.md)，本次单文件安装包验证的是同版本重复安装。
