# Windows 单文件安装包

双击 `Sonicanvas-Windows-Preview-5-Setup-x64.exe`，按中文或英文向导安装。面向 Windows 11 x64，默认路径为 `%LOCALAPPDATA%\Programs\SonicanvasPreview`。

- 包含已通过 Windows CI 的 Preview 5 应用、.NET 运行时、CLI 和驱动测试材料。
- 缺少 WebView2 时，由包内微软 bootstrapper 联网安装；需要网络。Visual C++ v14 x64 安装程序随包提供，缺失或过旧时可能请求 UAC。两个依赖程序均在构建时及执行前检查微软数字签名和 SHA-256。
- 安装后可从开始菜单启动，在 Windows“已安装的应用”中卸载。升级沿用版本目录与原子指针，原配置、录音和用户额外文件保留。回退方式见 [原测试指南](../../windows/WINDOWS-TEST-GUIDE.md)。
- 本向导不会安装音频内核驱动、修改测试签名或安全启动。虚拟声卡与原声接管仍按应用目录内 `driver/WINDOWS-DRIVER-TEST.txt` 单独验收。
- 本安装程序尚无发布者代码签名；依赖安装程序的微软签名不等于 Sonicanvas 自身已签名。

## 构建与来源

`source.json` 固定已经验证的应用 ZIP、SHA-256 和应用源码提交。安装器来源提交单独记录在 `SETUP-BUILD-INFO.json`，不会把包装器改动误写成应用二进制来源。

在 Windows PowerShell 执行：

```powershell
packaging/windows/build.ps1 -Archive build/verified-preview/sonicanvas-windows-preview.5-x64.zip
```

输出位于 `build/windows-installer/`，包含 `.exe`、SHA-256 及构建来源记录。工作流 [windows-installer.yml](../../.github/workflows/windows-installer.yml) 检查实际安装器的中文窗口与取消、首次安装、含中文/空格/单引号的目录、开始菜单和卸载注册、已安装应用的原生 UI/WAV、重复安装、运行中卸载拒绝、卸载后数据保留。

安装日志保存在 `%LOCALAPPDATA%\Sonicanvas.WindowsPreview\logs\install-*.log`。依赖安装失败时向导显示原因并允许重试，应用文件只有在依赖检查通过后才安装。卸载先从托盘退出 Sonicanvas。

## 构建组件

使用 [Inno Setup 6.7.3](https://jrsoftware.org/isinfo.php)；保留其原有版权信息。`ChineseSimplified.isl` 与许可来自 `jrsoftware/issrc` 的 `is-6_7_3`，原有版权头保留。

WebView2 部署遵循 [微软官方说明](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/distribution)。Visual C++ 使用 [微软官方 v14 x64 安装程序](https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist)。具体依赖版本、下载地址、数字签名主体与哈希随每次安装器构建记录。
