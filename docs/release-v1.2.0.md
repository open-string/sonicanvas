# Sonicanvas v1.2.0

## 界面与分支合并

将 `ui-converge` 与 `ui-refine` 合入 `main`，保留两条分支的历史。

- 顶部居中搜索统一添加节点、设备、应用和插件；中文处理器搜索与空分组处理同步。
- macOS 顶栏恢复 Profile 胶囊；添加页签图标与文字对齐、中文名称缩短。
- 修复英文页签文字裁切：按内容宽度布局，窄窗口自动换行。
- 右侧检查器移除；节点操作集中在卡片、右键菜单和参数弹层。
- 适配、自动整理、缩放、快捷键和设置集中到更多菜单。
- 保留跨平台窗口桥接修复；Windows 窗口控制按钮仅在 Windows 桌面壳显示。
- 保留 main 的 macOS 默认端口 17788。Windows 交付改为当前 Rust/Tauri 栈。

## 下载与安装

从 [v1.2.0 Release](https://github.com/open-string/sonicanvas/releases/tag/v1.2.0) 下载：

| 文件 | 用途 |
|---|---|
| `Sonicanvas_1.2.0_arm64.dmg` | Apple 芯片 Mac，拖入 Applications |
| `Sonicanvas_1.2.0_x86_64.dmg` | Intel Mac，拖入 Applications |
| `Sonicanvas_1.2.0_Windows_x64-Setup.exe` | Windows x64 安装程序 |
| `Sonicanvas_1.2.0_Windows_x64-Portable.zip` | Windows 便携版，完整解压后运行 Sonicanvas.exe |
| `Sonicanvas_1.2.0_macOS-Windows.zip` | 两种架构 DMG 与 Windows 安装程序合集 |

macOS 13+；按应用捕获需要 macOS 14.2+。Mac 包采用 ad-hoc 签名，未经 Apple 公证，首次打开可能需要在「隐私与安全性」允许打开。

Windows 目标系统为 Windows 10 22H2（19045）和 Windows 11 x64。安装器按用户安装，缺少 WebView2 时下载微软运行库；该步骤需要联网。应用和安装器未签名。虚拟路由需要用户另装 VB-CABLE 等外部线材；本包不含 Windows 内核驱动，不修改启动签名设置。卸载保留用户数据。

## 发布验证

正式发布前运行 Swift/DSP、国际化、GUI、双控制面契约，以及 Windows C++ 音频文件和安装测试。GUI 增加 macOS/Windows 桌面模式下的 Profile、双语页签、防裁字与窗口按钮回归。构建日志与 `Windows-validation.zip` 随 GitHub Release 提供。

GitHub 正式 Release 不代表 Apple 公证、Windows 发布者签名或实机声卡认证。本次 CI 的文件播放/录音、安装、重装、卸载与窗口测试不替代 Win10/Win11 真实硬件验收；早期 C# 预览版的用户反馈不作为本次 Rust 构建的验收证据。

## 构建与发布流程

版本在 package.json、Cargo manifests 与 Tauri 配置中统一。Mac 使用 `scripts/build-dmg.sh`，Windows 使用 `packaging/windows-rust/build.ps1`。

在精确源码提交上创建草稿 Release，以 `delivery_tag` 调度两种平台构建。产物先上传草稿以避免 Actions artifact 容量限制；核对提交、版本、签名、文件内容、测试结果和 SHA-256 后再发布。构建工作流不会自动发布未经验证的 Release。
