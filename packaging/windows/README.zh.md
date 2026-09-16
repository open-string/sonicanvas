# Windows 单文件安装包

双击 `Sonicanvas-Windows-Preview-8-Setup-x64.exe`，按中文或英文向导安装。面向 Windows 10 22H2 x64（build 19045）与 Windows 11 x64，默认路径为 `%LOCALAPPDATA%\Programs\SonicanvasPreview`。

- 包含已通过 Windows CI 的 Preview 8 应用、.NET 运行时、CLI 和 VB-CABLE 基础版原始包。
- 缺少 WebView2 时，由包内微软 bootstrapper 联网安装；需要网络。Visual C++ v14 x64 安装程序随包提供，缺失或过旧时可能请求 UAC。两个依赖程序均在构建时及执行前检查微软数字签名和 SHA-256。
- 安装后可从开始菜单启动，在 Windows“已安装的应用”中卸载。升级沿用版本目录与原子指针，原配置、录音和用户额外文件保留。回退方式见 [原测试指南](../../windows/WINDOWS-TEST-GUIDE.md)。
- 完成页提供 VB-CABLE 官方安装入口，已有基础版复用。VB-Audio 品牌和捐赠/许可明确展示；安装需要管理员权限和重启。不改启动安全设置，卸载主程序保留 VB-CABLE。静默安装主程序不会自动启动交互式厂商安装器。
- 本安装程序尚无发布者代码签名；依赖安装程序的微软签名不等于 Sonicanvas 自身已签名。

## 构建与来源

`source.json` 固定已经验证的应用 ZIP、SHA-256 和应用源码提交。安装器来源提交单独记录在 `SETUP-BUILD-INFO.json`，不会把包装器改动误写成应用二进制来源。

在 Windows PowerShell 执行：

```powershell
packaging/windows/build.ps1 -Archive build/verified-preview/sonicanvas-windows-preview.8-x64.zip
```

输出位于 `build/windows-installer/`，包含 `.exe`、SHA-256 及构建来源记录。工作流 [windows-installer.yml](../../.github/workflows/windows-installer.yml) 检查实际安装器的中文窗口与取消、首次安装、含中文/空格/单引号的目录、开始菜单和卸载注册、已安装应用的原生 UI/WAV、安装后 MIDI 与包内运行库加载、重复安装、运行中卸载拒绝、卸载后数据保留。

安装日志保存在 `%LOCALAPPDATA%\Sonicanvas.WindowsPreview\logs\install-*.log`。依赖安装失败时向导显示原因并允许重试，应用文件只有在依赖检查通过后才安装。卸载先从托盘退出 Sonicanvas。

## 构建组件

使用 [Inno Setup 6.7.3](https://jrsoftware.org/isinfo.php)；保留其原有版权信息。`ChineseSimplified.isl` 与许可来自 `jrsoftware/issrc` 的 `is-6_7_3`，原有版权头保留。

WebView2 部署遵循 [微软官方说明](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/distribution)。Visual C++ 使用 [微软官方 v14 x64 安装程序](https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist)。具体依赖版本、下载地址、数字签名主体与哈希随每次安装器构建记录。

## 正式发布入口

正式发布采用独立配方：`prepare-release.ps1` 验证固定 VB-CABLE 原包及其签名、签署应用并生成候选包，`build.ps1 -Channel Release` 核对该候选包的签名、文件清单及实机验收证据，最后签署安装器。`release-evidence.example.json` 提供待填写模板，所有检查默认未通过。

正式配方安装于 Program Files，安装运行库并提供官方 VB-CABLE 安装入口；应用以普通用户启动。
主程序不再安装自研设备管理服务或删除共享第三方驱动。CI 编译配方不代表正式签名或实机音频验收通过。
具体用户流程、许可边界和正式版门槛见 [VB-CABLE 集成说明](../../windows/vbcable/README.zh.md)。

正式候选包使用自己的应用发布者证书；不再提交 Sonicanvas 内核驱动给微软：

```powershell
packaging/windows/prepare-release.ps1 -Application C:\build\sonicanvas-windows-x64 -SignTool C:\SDK\signtool.exe -PublisherThumbprint YOUR_CERTIFICATE_THUMBPRINT -Output C:\build\release-candidate -Version 1.1.0
packaging/windows/build.ps1 -Channel Release -Archive C:\build\release-candidate\sonicanvas-windows-1.1.0-x64.zip -SourceFile C:\build\release-candidate\source.json -SignTool C:\SDK\signtool.exe -PublisherThumbprint YOUR_CERTIFICATE_THUMBPRINT -Evidence C:\build\acceptance.json
```

构建机需要 Windows SDK SignTool。验收文件必须对应候选包精确哈希，按 `release-evidence.example.json` 填写真实证据；模板中的未通过项目不会被绕过。VB-CABLE 原始 ZIP、厂商品牌及许可保持完整，不用我们的证书重签厂商文件。
