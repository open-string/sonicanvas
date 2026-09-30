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

## 五、执行记录：C3/C4/C6 落地（2026-09-24，分支 ui-refine）

### C3 壳桥统一（mac 补 HTTP 通道，Windows 零改动）

- **Swift daemon**（`native/control/Sources/SonicanvasKit/`）：`Daemon.swift` 读 env
  `SONICANVAS_SHELL_URL`（壳注入，`readShellURL()` 校验 127.0.0.1 形态）；
  `ApiServer.swift` 新增 `POST /api/shell/window`——无壳 400 `no desktop shell window attached`、
  缺/非法 action 400（文案对齐契约 §6.1）、有壳同步 URLSession 转发（5s 超时）并透传壳的
  状态码与 JSON；`health.desktopShell` 恒输出布尔（shellURL 在场即 true）。
- **Swift 壳**（`native/sonicanvas-app.swift`）：新增 `ShellBridge`（POSIX socket 自由端口，
  单线程 accept-parse-respond，~150 行）处理 `POST /` `{"action"}`；动作映射——minimize→
  miniaturize、maximize/restore/maximize-toggle→zoom 语义（restore 先 deminiaturize）、
  close→close、drag→`performDrag(with: ShellWebView.lastMouseDown)`，全部主线程派发；
  spawnDaemon env 注入 `SONICANVAS_SHELL_URL`；**删除** webkit 桥 `windowDrag`/`windowZoom`
  两个 case（保留 `uiState`/`requestTapPermission`，§6.2）。已知边界：壳 attach 复用已有
  daemon（终端 serve 场景）时不注入 env → desktopShell:false，窗口控制回退原生红绿灯。
- **Web**（`web/app.js`）：顶栏拖拽/双击缩放/窗口按钮统一走 `POST /api/shell/window`
  （`renderWinControls` 扩为平台无关，守卫选择器合并两套历史路径）；`#win-controls` 显隐
  改 `desktopShell && platform==='windows'`；`app-shell` class = 桥在场或
  （desktopShell 且非 Windows），health 加载后补挂；浏览器模式零变化（desktopShell falsy）。

### C4 平台能力上报

- Swift health 补齐 `platform:"macos"`/`instanceId`（SONICANVAS_SHUTDOWN_TOKEN→SHA256-hex，
  否则随机 16 字节 hex，对齐 windows/control-rs instance_id）/`processId`/`dataDirectory`/
  `logDirectory`（home/logs，启动即建目录）。
- Swift 新增 `GET /api/capabilities`（契约 §3.46）：公共键对齐 Windows，mac 取真实能力
  （virtualDeviceCreate:true 自研 HAL 驱动、pluginFormats 含 au、audioGraph=核 ready），
  另加 mac 扩展键 `systemAudio`/`midiVirtual`。
- Rust（`windows/control-rs/src/lib.rs`）新增 `platform_name()`（`cfg!(windows)`），
  health/capabilities/SSE hello 三处由硬编码 `"windows"` 改为按实际 OS——本 crate 在 macOS
  上为一致性测试构建，上报必须反映真实宿主。
- Web：`state.platform = health?.platform || UA 回退`；`setPlatform()` 原已有调用（loadAll）。

### C6 SSE/快照收敛

- 快照 `revision`：`Engine.swift` Mutation 计数（emitChanged++，进程内单调、不持久化，与
  Rust routing.revision 同语义），随 `snapshot()` 下发（GET/SSE/初始帧同形）。
- SSE 连接即发初始 `profiles` 帧：`HttpServer` 新增 `onSSEOpen` 钩子（hello + 初始快照由
  Daemon 注入）；web 的 profiles 监听器是全量替换渲染，双帧无害，test:gui 证实。
- hello 载荷：Swift `{"ok":true,"platform":"macos"}`（保 ok 键的超集，契约已注明 GUI 只读
  platform，不视为分叉）；Rust 改用 platform_name()。
- `hardware` SSE：Swift daemon 2s poll `status()`，比对键剔除单调递增的 players.samplesWritten，
  变化才广播（对齐 win 发布时机）。
- SSE 头 `Cache-Control: no-cache→no-store`、空闲注释帧 `: ping→: keepalive` 对齐契约 §4。

### conformance 套件 SKIP→PASS 升级（`tests/conformance/run.py`，含注释）

1. health 平台身份键五项 + desktopShell 布尔 → 硬断言（且 platform 必须等于宿主 OS）。
2. 快照 revision 键 → 硬断言；新增 `check_revision_monotonic`（一次 Mutate 前后严格递增）。
3. SSE 连接即发初始 profiles 帧 → 硬断言。
4. SSE hello 载荷 → 硬断言携带 platform 且与 health.platform 一致。
（tests/conformance/README.md 的「已知差异」节未在本次授权文件清单内，保留为历史记录，
其中 revision/初始 profiles/health 平台键/hello 负载四条已由上述升级收敛。）

### 验证结果（全绿）

- `swift build --package-path native/control` ✅；`npm test`（91 Swift 单测 + 2 i18n）✅
- `npm run test:conformance`（swift/rust/cross 三段，SKIP 仅剩音频依赖软断言）✅
- `npm run test:gui`（浏览器模式全量）✅
- mac 壳手工冒烟 ✅：最小 .app（swiftc -O 壳 + .build/debug daemon + bin/sc-audio，ad-hoc 签名，
  无 GUI web 资源——避免真实 GUI 的权限引导链触发 TCC 弹窗；音频核指向不存在路径——daemon
  无核运行，AutoLife/驱动安装/用户配置写入全部旁路）。断言通过：health `desktopShell:true`、
  `platform:"macos"`、身份键齐全；`/api/capabilities` 形状；`POST /api/shell/window`
  minimize→窗口离屏（CGWindowList onscreen 0）→restore→回屏、maximize-toggle 1360x860→
  1792x1021→还原、非法 action/缺 action→400 契约文案、drag 无缓存事件→500 透传；
  SSE `Cache-Control: no-store`、hello `{"ok":true,"platform":"macos"}`、初始 profiles 帧
  带 revision；结束后 SIGTERM 清理无残留。


## 五、D 系列：残余差异收敛方案（less but better，2026-09-25）

C1–C6 后契约附录余量七项。处置原则（差异分类学，写入契约总则）：

- **R1 平台语义**（TCC / 驱动 / 壳机制 / 音频栈）→ 保留，契约「平台扩展」标注；
- **R2 单侧能力**（另一侧无此概念）→ capabilities 声明 + web 按能力降级，**不复制实现**；
- **R3 其余一切** → 必须收敛；收敛方向 = 删分支 / 统一常数，**禁止兼容垫片与别名**；
- **R4** 每项收敛必须落入 conformance 断言，防复发。

逐项裁决（已实测核查，含一处对附录自身的勘误）：

| # | 差异 | 裁决 | 动作 |
|---|---|---|---|
| D1 | 未知 `/api/**`：win 501 CAPABILITY_UNAVAILABLE vs mac 404 | **收敛（净删码）** | win 删除迁移期遗留的 501 兜底（"not implemented in this build" 信号已过时，web 也不消费 501 语义），两侧统一 404 + mac 现行错误体；conformance 断言未知路径 → 404 `ok:false` |
| D2 | `/api/record/files`：mac 截 20 vs win ≤100 | **收敛（常数）** | mac `prefix(20)`→`prefix(100)`，契约定 100 |
| D3 | reveal 路径「复数 vs 单数」 | **勘误（非差异）** | 两侧实现与 web 调用同为 `/api/record/reveal`；附录/§1 表中「macOS 复数」为错记，删除 |
| D4 | diagnostics/compatibility 仅 win | **保留（R2）** | web 零调用（win 原生帮助菜单专用）；mac 无驱动诊断需求，复制为负收益 |
| D5 | `GET /api/permissions` win 占位 | **保留（R1）** | win 无 TCC 概念，占位是 GUI 形状兼容的最小实现；契约措辞改为「返回平台可用的权限状态」 |
| D6 | mac-only：tone / audio/tap / icon-cache / permissions/request | **保留（R1/R2）** | Process Tap、AU 图标缓存、TCC 请求各有 mac 专属语义，已在契约标注 |
| D7 | win-only：pick-result 壳中转 | **保留（R1）** | §6.3 设计如此；mac 走 daemon 原生对话框 |
| — | SSE 残余（perms/plugin-status 仅 mac；hello 含 ok 超集键） | **保留（R1）** | web 空等无害，契约 §4 已注 |

执行量：代码 2 处（win 删兜底约 10 行、mac 改 1 常数）+ 契约勘误 3 处 + conformance 新增
2 组断言（未知路由 404、reveal 非法 file 400）+ 全门禁复跑。预计半小时级。

净效果：代码净删、1 处事实勘误、5 项从「悬而未决」变为「有规则的保留」——less but better：
差异收敛的终点不是两侧完全相同，而是**每条差异都有存在理由且被测试锁定**。

**D 系列执行记录（2026-09-25，提交见 git）**：D1（win 未知路由 501→404 统一错误体，501
仅保留给已注册未实现的能力桩）、D2（mac files 20→100）、D3（reveal 勘误 + win 非法文件
消息改 400 语义）全部落地；R1-R4 总则入契约 §0；附录重写为带标签的合法差异清单；
conformance 新增未知路由 404 / reveal 400 两组断言（双侧 PASS）。全门禁绿：
npm test（91 Swift + 2 i18n）、test:conformance（swift/rust/cross）、test:gui ALL PASS。
