# Sonicanvas 跨平台 Tauri 壳（spike，tauri-unify 分支）

状态：探索实现，验证「mac 与 win 统一 Tauri」的可行性风险点。记录日期：2026-09-25。
基线调研：`docs/tauri-unify-evaluation`（会话内结论）+ `windows/shell-rs`（Windows 已交付的 Tauri 2 壳）。

## 本 crate 验证的四个风险点

| # | 风险点 | 方案 | 结论 |
|---|---|---|---|
| 1 | 远程页面 IPC 被禁（daemon 是 `http://127.0.0.1:P` 外部源，Tauri 2 默认禁用其 `invoke`） | `initialization_script` 在页面脚本运行前注入 `window.webkit.messageHandlers.sonicanvasShell` 兼容桥 → 壳侧 localhost HTTP；**网页零改动**（app-shell 类、拖拽绑定、`__shellCommand`、`__shellPermResult` 全部沿用现有代码） | 见下方「验证结果」 |
| 2 | 原生菜单动态同步（Profile 菜单 + 偏好勾选） | 网页既有 `uiState` 推送 → 桥 → 壳 `rebuild_menu`（Tauri 2 Menu API 全量重建） | 同上 |
| 3 | 红绿灯保留（macOS 不能像 Windows 一样做纯无边框） | `TitleBarStyle::Overlay`（等价 Swift 壳 fullSizeContentView + 隐标题） | 同上 |
| 4 | TCC 系统音频录制权限必须由有效签名 .app 进程请求 | Rust dlopen `TCC.framework` 私有符号（`TCCAccessPreflight`/`TCCAccessRequest`），与 Swift 壳同源移植 | 同上 |

## 与 Swift 壳（native/sonicanvas-app.swift）的行为对齐

已对齐：daemon 子进程监督（自由端口/健康探测 25s/异常退出退避重启 ×5/日志落 `~/Library/Application Support/sonicanvas/daemon.log`）、菜单命令集（settings/perms/new-profile/toggle-active/add-node/zoom-*/pref:*/activate:*/reload）、编辑菜单预置项（WKWebView ⌘C/⌘V 的 responder chain 前提）、外链默认行为（WKWebView 默认交给系统浏览器打开 http 外链 —— 未显式守卫，正式版需补导航守卫）。

已知差异（spike 简化，正式版需收敛）：
- `windowZoom` 双击缩放：NSWindow zoom 无 Tauri 公开等价，暂以最大化切换近似。
- 红绿灯垂直位置：Overlay 默认在标准标题栏高度（≈14pt）居中，Swift 壳手动居中到工具栏中线（22pt）——需 decorum 插件或 objc2 微调。
- daemon 退出收尾用 kill（SIGKILL）；Swift 壳 SIGINT 优雅停音频核。
- 无启动闪屏（Swift 壳 loadHTMLString 过渡页）、无窗口位置记忆（setFrameAutosaveName）。
- daemon 重启后端口变化用 `location.replace` 重载窗口；Swift 壳同端口重试。

## 构建与运行

```sh
cd shell-rs && cargo build                 # 壳
./shell-rs/assemble-app.sh                 # 组装 .app（含 daemon/sc-audio/web，ad-hoc 签名）
open build/tauri-shell/SonicanvasTauri.app # TCC 归责验证必须走 .app（裸二进制会被 tccd 拒）
# 或开发态直跑（cwd=仓库根，daemon 用 bin/、web 用仓库 web/）：
SONICANVAS_DAEMON=bin/sonicanvasd ./shell-rs/target/debug/sonicanvas-shell
```

## Windows 并入点

`windows/shell-rs` 已交付同进程内嵌 control-rs 的路径（`start_daemon` + `/api/shell/window` WindowController）。
合流方案：本 crate 加 `cfg(windows)` 分支 —— daemon 段换内嵌启动（参照 windows/shell-rs/src/main.rs），
菜单段 `cfg` 掉（Windows 无菜单栏惯例），桥/窗口控制/TCC（Windows 走 daemon 的 osascript 路径）通用。

## 验证结果（2026-09-25，本机 macOS x86_64，ad-hoc 签名 .app）

四风险点全部实测通过（截图见 `evidence/`）：

| # | 风险点 | 结果 | 证据 |
|---|---|---|---|
| 1 | 远程页面桥接 | ✅ initialization_script 注入的 webkit 兼容桥在 app.js 前生效：顶栏进入壳模式（红绿灯留位、无品牌、居中搜索框）、`__shellCommand` 可用；桥 HTTP（CORS POST）实测 204 | evidence/tauri-window.png |
| 2 | 原生菜单 | ✅ 菜单栏出现 SonicanvasTauri + 配置/编辑/显示/窗口（中文）；uiState 推送 → 重建链路已跑通（Profile 动态项的逐条目视留待正式验证） | evidence/tauri-window.png |
| 3 | 红绿灯 Overlay | ✅ TitleBarStyle::Overlay 下红绿灯浮于 Web 顶栏，融合外观正确（默认垂直位置略高于工具栏中线 —— Swift 壳手动居中到 22pt，见差异表） | evidence/tauri-window.png |
| 4 | TCC 归责 | ✅ 经桥触发 requestTapPermission，系统弹窗归责到 SonicanvasTauri .app（"想要录制屏幕与系统音频"） | evidence/tcc-dialog.png |
| + | daemon 监督 | ✅ kill -9 daemon → 壳存活 + 3 秒级自动重启（新端口）+ 窗口 location.replace 切换后画布完整恢复 | evidence/after-restart.png |

### 实测中发现并已修/待办

1. **【已修】TCCAccessRequest 回调必须是 Objective-C block**：传裸 C 函数指针时弹窗能出现，
   但 TCC 内部 `dispatch_async` 的 `_Block_copy` 直接 SIGSEGV（崩溃栈实锤；触发组合 =
   弹窗挂起期间 daemon 被杀）。修复 = 静态全局 block（`_NSConcreteGlobalBlock`）。
   **Swift 壳同款代码未踩坑是因为 Swift runtime 对 `@convention(c)` 闭包参的处理不同。**
2. **【待办】daemon 优雅停可能挂死**：SIGINT/SIGTERM 后 30 秒不退出（音频设备清理卡住，
   Swift 壳注释里的"真挂死强杀"同源）。壳退出路径已实现 SIGINT → 4s → SIGKILL 升级；
   监督路径（daemon 自己挂死但进程未退）需同样升级。
3. **【待办】Apple Event quit 未生效**：`osascript ... quit` 对 ad-hoc 包未触发退出
   （菜单栏 Quit 项存在；正式版需验证 ⌘Q / Quit 菜单 / Dock 退出的完整路径）。
4. **【待办】导航守卫未实现**（Swift 壳只放行 127.0.0.1、外链走系统浏览器）。

