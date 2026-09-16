# Windows 单文件安装包

双击 `Sonicanvas-Windows-Preview-7-Setup-x64.exe`，按中文或英文向导安装。面向 Windows 10 22H2 x64（build 19045）与 Windows 11 x64，默认路径为 `%LOCALAPPDATA%\Programs\SonicanvasPreview`。

- 包含已通过 Windows CI 的 Preview 7 应用、.NET 运行时、CLI 和驱动测试材料。
- 缺少 WebView2 时，由包内微软 bootstrapper 联网安装；需要网络。Visual C++ v14 x64 安装程序随包提供，缺失或过旧时可能请求 UAC。两个依赖程序均在构建时及执行前检查微软数字签名和 SHA-256。
- 安装后可从开始菜单启动，在 Windows“已安装的应用”中卸载。升级沿用版本目录与原子指针，原配置、录音和用户额外文件保留。回退方式见 [原测试指南](../../windows/WINDOWS-TEST-GUIDE.md)。
- 本向导不会安装音频内核驱动、修改测试签名或安全启动。虚拟声卡与原声接管仍按应用目录内 `driver/WINDOWS-DRIVER-TEST.txt` 单独验收。
- 本安装程序尚无发布者代码签名；依赖安装程序的微软签名不等于 Sonicanvas 自身已签名。

## 构建与来源

`source.json` 固定已经验证的应用 ZIP、SHA-256 和应用源码提交。安装器来源提交单独记录在 `SETUP-BUILD-INFO.json`，不会把包装器改动误写成应用二进制来源。

在 Windows PowerShell 执行：

```powershell
packaging/windows/build.ps1 -Archive build/verified-preview/sonicanvas-windows-preview.7-x64.zip
```

输出位于 `build/windows-installer/`，包含 `.exe`、SHA-256 及构建来源记录。工作流 [windows-installer.yml](../../.github/workflows/windows-installer.yml) 检查实际安装器的中文窗口与取消、首次安装、含中文/空格/单引号的目录、开始菜单和卸载注册、已安装应用的原生 UI/WAV、安装后 MIDI 与包内运行库加载、重复安装、运行中卸载拒绝、卸载后数据保留。

安装日志保存在 `%LOCALAPPDATA%\Sonicanvas.WindowsPreview\logs\install-*.log`。依赖安装失败时向导显示原因并允许重试，应用文件只有在依赖检查通过后才安装。卸载先从托盘退出 Sonicanvas。

## 构建组件

使用 [Inno Setup 6.7.3](https://jrsoftware.org/isinfo.php)；保留其原有版权信息。`ChineseSimplified.isl` 与许可来自 `jrsoftware/issrc` 的 `is-6_7_3`，原有版权头保留。

WebView2 部署遵循 [微软官方说明](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/distribution)。Visual C++ 使用 [微软官方 v14 x64 安装程序](https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist)。具体依赖版本、下载地址、数字签名主体与哈希随每次安装器构建记录。

## 正式发布入口

正式发布采用独立配方：`prepare-release.ps1` 验证微软返回驱动、签署应用并生成候选包，`build.ps1 -Channel Release` 核对该候选包的签名、文件清单及实机验收证据，最后签署安装器。`release-evidence.example.json` 提供待填写模板，所有检查默认未通过。

正式配方安装于 Program Files，一次管理员授权安装运行库、驱动和设备管理服务；应用以普通用户启动。CI 编译该配方仅证明可构建，不代表签名和内核实机验收已完成。当前可下载包仍为预览通道，不会自动安装测试签名驱动。具体条件见 [正式版推进说明](../../docs/windows-release-readiness.zh.md)。
