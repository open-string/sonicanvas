# 代码反馈（v7 · DMG 打包 + 设置/权限 + 节点 pin 化时期）

> v5 版反馈中过半条目已在 v6/v7 落地（见「已解决」）；本文为当前代码的工程观察快照。
> 体例：已解决 → 建议改进 → 可简化 → 设计不统一 → 已知风险。条目附代码位置。

## 〇、v5 → v7 已解决（对照旧条目）

| 旧条目 | 现状 |
|---|---|
| 自动节点生命周期下沉服务端 | ✅ v6 AutoLife（`src/core/autolife.js`），GUI 只渲染 |
| 双份图编译 `_currentGraph` | ✅ 单一 `compileGraph()`（`audiocore.js`） |
| tap 挂载串行 | ✅ 端点并发增停 + `mix.set` 原子换图 |
| `physical.js` 回退死链 | ✅ 无核=空表「仅配置模式」明示 |
| REST 形状不一致 | ✅ 统一 `{ok,data}` 信封 |
| `captures.hwId` 撒谎 | ✅ 拆 `pid`/`hwId` 字段 |
| 连线渲染耦合 | ✅ 连线对象化（type ∈ user/vsys/live + 行为表） |
| 同 ref 重复建节点 | ✅ 引擎同 ref 唯一约束 |
| 送音默认输入依赖 | ✅ 应用输入连线整体禁用（macOS 无注入 API） |
| daemon 无宿主管理 | ✅（部分）Wavway.app 壳拉起/SIGTERM 收割 + 孤儿看门狗（`wavway-app.swift` / `main.js`） |
| GUI 状态位冗余（daemon/实时核） | ✅ v7 header 只剩 生效/Profile 胶囊/设置，状态信息进「设置 → 关于」 |

## 一、建议改进

### 架构

1. **GUI 无自动化测试**（v5 遗留，更痛了）：v7 连续两个真 bug（`devState` 块作用域 ReferenceError、
   `markPopoverAdded ↔ refreshPopoverBody` 无限递归）都发生在弹层渲染路径，纯靠手工发现。
   `scripts/debug-ui.mjs`（DOM stub 加载 app.js + 合成点击）已是可用雏形——补齐 querySelector
   语义即可当回归 harness 用；比引入 Playwright 便宜得多。
2. **设置项仅客户端 localStorage**（`web/app.js` settings）：多客户端不同步；
   「显示 wavway 自身节点」是纯 GUI 过滤，服务端 AutoLife 仍会建/管自身节点——
   长期应把偏好下沉 daemon（`~/.wavway/preferences`）并让 AutoLife 感知 selfNode。
3. **被动输入电平的盲区**（`ww-audio.swift` passiveAccum）：无麦克风权限时输入是数字静音
   （rms=0），UI 无法区分「静音」与「没权限」；多 buffer 非交错输入只测首 buffer（罕见，可接受）。
4. **输出设备「被外部播放」电平是归因近似**（`web/app.js` computeTargets）：取画布应用 tap 电平
   与 wavway 驱动电平的最大值——硬件输出流本身不可读（macOS 无输出侧旁路采集），不在画布的
   播放应用不计入。 tooltip 已注明，属平台限制。
5. **RecordState 全量驻内存**（v5 遗留，`ww-audio.swift`）：环形缓冲流式写 WAV 仍值得做。
6. **ambientSweep 全量粒度**（v5 遗留）：被动电平管理挂在 sweep 里（每 500ms 全设备
   `DeviceIsRunningSomewhere` 查询），设备多时可按 devices.changed 差分驱动。
7. **分发身份**：ad-hoc 签名每次重编译 cdhash 变化 → TCC 授权全部失效需重弹（v7 反复踩）。
   对外分发必须 Developer ID 签名 + 公证，`build-dmg.sh` 已留注释位。
8. **`doAction` 错误只 toast 一句话**：已加 `console.error` 完整栈，但用户仍看不见——
   可考虑把错误也写 daemon.log（POST 一个轻量 `/api/log`）。

### 功能

9. 电平只有 RMS：无峰值/削波（v5 遗留）。
10. 设备控制无批量接口：双向设备调音量仍要两次 POST（v5 遗留）。
11. `devices.changed` 全量事件（v5 遗留；被动电平使设备表消费方又多一个）。
12. daemon 崩溃自愈：壳现在弹窗提供「重新启动」——可改为静默退避重启 + 状态点。

## 二、可简化的代码

1. **`ww-audio` 一次性 CLI 模式仍多**（v5 遗留）：`capture/play/loop/tap/vol/fmt/default*`
   与核协议重叠；`tap-permission` 是新常驻成员（权限专用）。
2. **`add-device` 的 `cap:'both'` 路径成死代码**（`web/app.js`）：v7 弹层双向设备已拆两行独立
   固定，both 分支保留兼容但 UI 不再触达，可择机删除（连带 `data-cap-id/cap-name`）。
3. **两套 popover**：添加弹层与 Profile 下拉/新建模板各一套渲染函数（`renderPopover` vs
   `renderProfilePopover`），锚定/键盘导航逻辑重复，可抽公共底座。
4. **`scripts/debug-ui.mjs` 的 DOM stub 半成品**：querySelector 只支持 id/属性/类正则三种，
   想复用先补齐；或标注「仅回归弹层路径」。
5. **进程表 `devices` 冗余字段**（v5 遗留，CLI graph 兼容）：可标 deprecated。

## 三、设计不统一处

1. **「静音」三语义并存**（v5 遗留）：节点静音（路由副本）/ 原输出开关（tap mute）/
   声卡输入静音（系统级）。v7 移除了 ⌘ 图标后，设备音量=系统音量 与 应用音量=内部增益
   的区分只剩 tooltip——文案压力更大了，可考虑设备控件加「系统」文字徽标（比图标大）。
2. **端口数「配置值 vs 实时值」双轨**（v5 遗留）：v7 电平条已改用物理表实时通道数渲染，
   但端口数仍取 `node.channels` 存量值——两者来源不一致的窗口仍在。
3. **核内 `inputMute` 与 `device.control` 并存**（v5 遗留）。

## 四、已知风险与平台坑（v7 新增为主）

1. **TCC 系统音频录制三坑**（实测 macOS 15，已全部绕过并写入 architecture.md §6）：
   - Info.plist 必须有隐藏键 `NSAudioCaptureUsageDescription`（Xcode 下拉没有）；
   - 请求进程需有效签名身份——裸 helper（InvalidCode）的 TCCAccessRequest 被 tccd 静默吞掉，
     .app 内走壳进程消息桥（WKWebView `wavwayShell`）；
   - 无消费者的 tap 会被 coreaudiod 回收，弹窗随之消失——须聚合 auto-start + IOProc 激活。
2. **ad-hoc 签名的 TCC 失效**：重编译即换 cdhash，麦克风/系统音频录制授权全部重来
   （v7 调试期间反复发生）；终端开发模式归责 Terminal 不受影响。
3. **`hdiutil create -srcfolder` 对含大二进制（node ~120MB）的目录会误算容量报 ENOSPC**：
   `build-dmg.sh` 已改显式大小稀疏镜像 → 挂载拷贝 → UDZO 转换，勿改回。
4. **视觉模型核验截图会「脑补」不存在的系统弹窗**：v7 权限排查中被误导多轮——
   截图结论只能作线索，弹窗有无以用户证词/tccd 统一日志为准。
5. **WKWebView 环境**：SSE/EventSource 正常；`window.webkit.messageHandlers` 探测是
   壳桥唯一入口（浏览器无此对象自动落回 REST）。
6. **多客户端并发**（v5 遗留收敛）：引擎同 ref 唯一后已安全；但设置（localStorage）
   与 selfNode 过滤是每客户端独立的。
7. **安全**：daemon 127.0.0.1 无鉴权（v5 遗留）——`/api/devices/control`、
   `/api/permissions/request`（可弹 TCC 窗）都属本机敏感面，开放 LAN 前必须加鉴权。
8. **`test.wav`、`gui-test-screenshots/` 仍在仓库根目录**（v5 遗留）。
