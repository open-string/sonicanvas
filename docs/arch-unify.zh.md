# macOS / Windows 架构与 API 层统一方案

状态：已采纳，执行中。记录日期：2026-09-25。分支：`ui-refine`。
决策背景：桌面壳保留各自原生实现（macOS Swift / Windows Tauri 2，`tauri-unify` spike 分支已验证
Tauri 在 macOS 技术可行但无必要）；统一收敛在**架构与 API 层**，目标是消除双实现漂移的维护成本。

## 一、现状盘点（按 2026-09-25 实测）

已同构（保持，不再投入）：

| 层 | 状态 |
|---|---|
| Web GUI | 单一代码库三态运行（浏览器 / mac 壳 / win 壳），ui-converge 已同源 |
| REST API 面 | ~90% 相同；`/api/player/pick`、`/api/apps/pick` 已双平台同路径 |
| SSE 主体 | hello / profiles / levels / apps / ambient / preferences / source-error / recordings 同名同形，帧格式一致 |
| 持久化语义 | 两侧 config.json schema v4、原子写、undo 600ms 合并/栈 50、同套 id 解析规则 |
| 进程拓扑 | 壳（窗口+权限 UX）→ daemon（模型+音频核生命周期）→ 音频核子进程；Windows 壳内嵌 daemon 仅为部署优化 |

分叉点（本方案要消除的）：

1. **壳↔daemon 桥**：mac 走 WKWebView 消息桥（`windowDrag`/`windowZoom`/`uiState`/`requestTapPermission`），
   Windows 走 daemon HTTP（`/api/shell/window`、`/api/shell/pick-result`、`health.desktopShell`）——
   同一网页养两条窗口控制路径。
2. **契约真源分裂**：`windows/control-rs/API-CONTRACT.md` 是"Rust 重写规格"，Swift 源码才是行为真源。
3. **一致性验证一次性**：430 请求对照是迁移期快照，无常跑套件，分叉会复发。
4. **平台探测靠 UA 嗅探**（`/Windows/`），而非 daemon 上报。
5. SSE 词表小差异（mac 有 perms/plugin-status；win 有 hardware/event-log）；win 另有
   `/api/capabilities`/`diagnostics`/`compatibility` 无 mac 对应。

## 二、任务分解（C1–C6）

### C1 双平台一致性测试套件（机制先行）

- 新建 `tests/conformance/`：平台无关的 REST/SSE 断言套件（Python 3，`--control <base-url>` 直连任意 daemon）。
- 覆盖：health 形状（必填字段子集）、profiles 快照形状、节点创建（BindNode）、NodePatch、edges 规则、
  undo/redo 语义、preferences 十键、SSE 核心词表（连接即 hello+profiles；levels/apps/ambient/
  preferences/recordings/source-error 的触发与负载形状）、config.json schema v4 持久化。
- 同一套件在本机跑两个 daemon：Swift（`native/control/.build/debug/sonicanvasd`）与 Rust
  （`windows/control-rs` 可在 macOS 构建运行——parity 已证实）。两侧全绿为准。
- `package.json` 增加 `test:conformance`。
- 包含 C5：profile export → import round-trip（同 daemon 与跨 daemon 两档）。

### C2 契约升格为仓库级真源

- `windows/control-rs/API-CONTRACT.md` → `docs/API-CONTRACT.md`，改写为平台无关措辞；
  平台扩展（capabilities/diagnostics/compatibility、pick-result 中转）显式标注「平台扩展」。
- 原地留指针文件；`windows/README.md`、`windows/parity.md`、`docs/windows-hardware-acceptance.zh.md`
  引用改指新位置；parity.md 角色注明退化为验收记录。

### C3 壳桥统一（窗口控制走 HTTP，双平台同一路径）

设计（mac 补 HTTP 通道，Windows 已有，不动）：

- **Swift daemon**：新环境变量 `SONICANVAS_SHELL_URL`（壳启动 daemon 时注入自己的监听地址）。
  有值时 `GET /api/health` 增加 `"desktopShell": true`；新增 `POST /api/shell/window {action}`
  转发到壳（action：minimize/maximize/restore/maximize-toggle/close/drag）。
- **Swift 壳**（`native/sonicanvas-app.swift`）：起本地 HTTP 监听（自由端口），spawn daemon 时注入
  env；实现各 action（drag 用 `ShellWebView` 已缓存的 mouseDown 做 `performDrag`）。
- **Web**（`web/app.js`）：
  - 窗口拖拽/双击缩放统一走 `POST /api/shell/window`（判定：`state.desktopShell`）；
    删除 webkit 桥的 `windowDrag`/`windowZoom` 路径。
  - `#win-controls` 显隐改为 `desktopShell && platform === 'windows'`（mac 壳用原生红绿灯）。
  - `app-shell` class（红绿灯留位 CSS）判定放宽为「桥在 或（desktopShell 且非 Windows）」。
  - **保留** webkit 桥的 `uiState`（菜单数据源）与 `requestTapPermission`（TCC 归责壳进程）——
    这两项是 mac 壳专属且稳定，统一收益不抵重写风险；在契约中记为「mac 壳菜单/权限通道」。
- Windows 侧零改动（`/api/shell/window` 与 `health.desktopShell` 已交付）。

### C4 平台能力上报统一

- 两侧 `GET /api/health` 增加 `"platform": "macos" | "windows"`；mac 实现 `GET /api/capabilities`
  （形状对齐 Windows：plugins/midi-virtual/system-audio 等，mac 全可用）。
- Web `state.platform` 改读 health（UA 嗅探作回退）；`windows.*` 文案门控语义不变。

### C5 Profile/Block 跨平台便携

- 承诺「导出即跨平台」：export/import 端点已存在；C1 套件加跨 daemon round-trip 断言。

### C6 SSE 词表收敛

- 以 Web GUI 实际监听集为基准，两侧 daemon 补齐缺失事件（mac 缺的补 mac、win 缺的补 win），
  结果写入 `docs/API-CONTRACT.md` SSE 表；C1 套件断言核心词表。

## 三、明确不统一的

音频核（CoreAudio / WASAPI）、驱动（HAL / WaveRT）、插件宿主加载机制、壳实现（Swift / Tauri）、
构建与签名链。平台语义本身就是差异，强行统一是伪需求。

## 四、验收口径

- C1：套件对两个 daemon 全绿（本机 macOS 同时跑 Swift 与 Rust daemon）。
- C2：仓库内无第二份契约真源；全部引用指向 `docs/API-CONTRACT.md`。
- C3/C4：`npm test`（Swift 单测 + i18n）与 `npm run test:gui` 全绿；mac 壳手工冒烟
  （拖拽/双击缩放/红绿灯/菜单/TCC 路径不回归）。
- C6：SSE 词表与 web 监听集对齐表落档。
