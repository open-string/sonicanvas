# 待修清单（backlog）

> 2026-08-28 审计整改后的遗留项。当轮已修：全部 严重/高/中 级问题（驱动 D1–D5、音频核 C1–C6/C8、
> 插件宿主 P1–P8、后端 B1–B3、前端 F1–F6、开源表面积 O1–O5 的可本地执行部分），提交
> `5c954e2..0a2767f`。本文件记录**未修的低优先级项**与**待办的发布动作**，编号沿用审计报告。
> 标 `[GFI]` 的适合作为 good-first-issue 开给新贡献者。

## 一、低优先级修复项（审计「低 / 观感」，当轮明确跳过）

### C7 · 源节点电平归一错误 `[GFI]`

- **位置**：`native/ww-audio.swift` `pullSourceBuffer` 电平累计段（≈L1321-1333，`src.meterN += cnt`）
  对照 `meterSnapshot` 的除法
- **现象**：源侧按「帧×有值通道」计 n（立体声 n = 2×帧数），快照却拿它除**每通道**平方和 ——
  每通道 RMS 被低估 √ch 倍；设备侧 `accDeviceMeter` 按帧数归一是对的。同一信号，GUI 上源节点
  电平条比设备节点矮约 3dB（立体声）。
- **修法**：源侧 n 改按帧数累计（`meterN += Double(frames)`，去掉 cnt×通道），与设备侧一致。
  当轮重写 driveMix 时**有意保留了旧归一**以不动 DSP 测试基线 —— 修掉后需同步更新
  `test/dsp.test.js` 里依赖源 rms 数值的断言。

### P9 · LV2 Turtle 解析器三处兼容缺口 `[GFI]`

- **位置**：`native/lv2_host.swift` `parseLv2Bundle`（≈L433 起）及 `instantiate` 调用（≈L762）
- **现象**：
  1. 不支持空前缀 `@prefix : <...>`——serd/lilv 生态导出的 manifest 很常见，命中即整体解析失败或端口缺失；
  2. 逐字节按 Latin-1 解码（≈L250 的转义处理 `Character(UnicodeScalar(e))` 一族），非 ASCII 的
     插件名/厂商名乱码；
  3. 传给 `instantiate` 的 `bundle_path` 无尾部斜杠 —— 规范要求「直接拼文件名即可得包内路径」，
     插件做 `bundle_path + "res.wav"` 会拼出 `...foo.lv2res.wav`，资源加载失败。
- **修法**：①前缀名允许空串；②按 UTF-8 解码（多字节聚簇后再转 Character）；③`bundleCStr`
  统一补 `/` 结尾（`bundlePath.hasSuffix("/") ? bundlePath : bundlePath + "/"`）。

### P10 · App 壳零散问题 `[GFI]`

- **位置**：`native/wavway-app.swift`
- **现象**（三个独立小项）：
  1. **无 Edit 菜单**（菜单构建段 ≈L294-330 只有 app/Profile/View/Window）——WKWebView 里
     ⌘C/⌘V/⌘X/⌘A 全部失效，重命名 Profile、给虚拟声卡起名的输入框没法粘贴；
  2. `windowDidExitFullscreen`（≈L427）拼写错误 —— NSWindowDelegate 规范是大写 S 的
     `windowDidExitFullScreen(_:)`，该方法永远不会被调用，退全屏后红绿灯不复位（注释恰好还
     强调了这个场景）；
  3. `stopDaemon`（≈L484）信号与注释不符：`proc.interrupt()` 发的是 **SIGINT**（注释写 SIGTERM），
     兜底 `proc.terminate()` 发的是 **SIGTERM**（注释写 SIGKILL）——声明的强杀兜底并不存在，
     真挂死的 daemon 4 秒后仍杀不掉。
- **修法**：①标准 Edit 菜单（`NSMenuItem` + selector `cut:/copy:/paste:/selectAll:` 交给
  responder chain 即可）；②改正方法名；③兜底改 `kill(proc.processIdentifier, SIGKILL)`，
  注释与实现对齐。

### F7 · 正在填写的表单被 SSE 全量重建清空 `[GFI]`

- **位置**：`web/app.js` `profiles` SSE 事件（≈L3688）→ `markPopoverAdded`（≈L2724）→
  `refreshPopoverBody`（≈L2495，`body.innerHTML = addBodyHtml()`）
- **现象**：添加弹层的 body 被整个重建，且不受 `interactingUntil` 保护。在新建虚拟声卡的名称
  输入框打字时，任何配置变更回声 —— 包括自己拖节点产生的 PATCH 回证 —— 都会清空输入、丢焦点
  和列表滚动位置。
- **修法**：`refreshPopoverBody` 在 body 内有聚焦的 `input/select/textarea` 时跳过（或延后到
  focusout）；更彻底是弹层 body 也走键控 diff（同 `renderMain` 的 NodePool 思路）。

### F8 · 多录音机同时录音只有第一个计时走 `[GFI]`

- **位置**：`web/app.js` `applyRecordings`（≈L2316-2333）与其下的 `setInterval`
- **现象**：循环体内 `$('[data-rec-time]')` 恒取 DOM 第一个匹配；每秒推进的定时器也只处理
  `state.recordings[0]` —— 第二个录音机的计时冻结在 00:00。
- **修法**：按节点定位（`$('.pnode[data-node="' + r.nodeId + '"] [data-rec-time]')`），定时器
  遍历 `state.recordings` 全量推进。

### B4 · 辅助进程超时后不杀子进程也不清定时器 `[GFI]`

- **位置**：`src/core/audiocore.js` `_spawnGet`（≈L860-869）；对照 `src/core/perms.js`
  `runHelper`（正确做了 SIGKILL + clearTimeout）
- **现象**：超时只 reject，被 spawn 的 ww-audio 继续跑成孤儿进程，4s 定时器也不清理。
- **修法**：照 `perms.js` 改（timeout 时 `proc.kill('SIGKILL')` + resolve/reject 后
  `clearTimeout`）；三处子进程辅助逻辑（`_spawnGet`、`runHelper`、插件 `_scan`）建议抽成
  一个公共 helper。

### B5 · 配置文件损坏时静默清空，无备份、无 fsync

- **位置**：`src/core/store.js` `load`（≈L12-19：任何解析错误 `return null`）与 `save`
  （临时文件 + rename，缺 fsync）；`src/core/engine.js` 构造段按「全新环境」处理 null
- **现象**：config.json 损坏（半写/位翻转/手改坏）时引擎当全新环境，下一次变更就把旧文件
  覆盖 —— 用户全部 Profile 无声无息地没了。对照同模块「版本不符」是响亮抛错并给指引的，
  两种失败的处理规格差距很大。另外断电时 rename 理论上可先于数据落盘。
- **修法**：解析失败时把原文件改名 `.corrupt.<时间戳>` 备份 + 抛错指路（与版本不符同款体验）；
  `save` 在 rename 前对临时文件 `fsyncSync`（`openSync`/`fsyncSync`/`closeSync`）。

## 二、发布待办（依赖外部动作，代码已就绪）

| 事项 | 依赖 | 说明 |
|---|---|---|
| `git push` | 仓库写权限 | 本地 main 领先 7 个提交（6 个整改 + backlog）；push 后 `test.yml` 首跑即出徽章 |
| 转公开 + description/topics | **仓库 owner**（本机 gh 账号 `nolangz` 无 `xiongyihui/wavway` 管理权限） | `gh repo edit xiongyihui/wavway --visibility public --accept-visibility-change-consequences --description "Open-source audio routing studio for macOS — per-app capture, virtual sound cards, mixing, AU/CLAP/LV2/VST3 effects, and recording on a node canvas. A free Loopback alternative." --add-topic macos --add-topic audio-routing --add-topic core-audio --add-topic virtual-audio-device --add-topic blackhole-alternative --add-topic clap --add-topic vst3` |
| Developer ID 公证（O4 本体） | Apple Developer 账号（$99/年） | 「要管理员密码装音频驱动」的品类里公证是转化率基础设施；也解锁 Homebrew cask 主库与 macOS 15 正常打开体验。README 的 Gatekeeper 引导已先按 macOS 15 流程改对 |
| Homebrew cask | 公证完成后 | 提交到 homebrew-cask（未公证包主库不收） |
| 30 秒演示 GIF 置顶 | 录屏 | 审计建议的一镜到底：「音乐 App 自动跳上画布 → 拉线进 AU 混响 → 连到录音机 → 电平流起来」——相对 BlackHole 类项目唯一性最强的画面。`scripts/readme-shot.mjs` 的密闭 harness 可扩展成逐帧驱动 |
| Show HN / r/macapps / 中文渠道发布 | 前三项就绪后 | 讲动机（Loopback 贵、Soundflower 死、BlackHole 无 UI）+ 架构一句话 + 诚实列限制；中英 README 已双线就绪 |
| 建 8–10 个 good-first-issue | 转公开后 | 本文件标 `[GFI]` 的 6 项 + 审计另点名的：`html lang` 跟随 i18n 切换、服务端错误文案 i18n（现为中文硬编码） |

## 三、当轮整改的工程备注（非缺陷，后续迭代可考虑）

- **插件探测读线程微竞态**：`plugin_host.swift` `runProbeProcess` 超时路径下，2s 收尾等待
  到期后主线程读 `NSMutableData` 时读线程理论上仍可能在 append（子进程把管道传给了孙进程时）。
  最坏是该插件条目解析失败记为错误，不影响其他插件；要绝对干净可在读盒上加锁。
- **连线 tooltip 的键盘可达性**：focusout 已在焦点移入 tooltip 时保持显示，但 tooltip 挂在
  body 末尾、Tab 顺序距离远 —— 完整方案是把「断开」做成连线聚焦时的快捷键（如 Delete 已可用，
  可补 Enter=静音已有；或 tooltip 移进 SVG 邻近 DOM）。
- **`meterSnapshot` 槽清零的 CoW 分配发生在 meterLock 内**：os_unfair_lock 有优先级捐赠、
  分配为几百字节级，实测无碍；若未来图规模大增，可改双缓冲槽交换把分配挪到锁外。
- **断路器粒度**：当前按「图中插件集合签名」整体降级/解除；审计的长期方向是插件宿主独立
  进程 + 共享内存环（崩溃隔离到单插件），以及重启后逐插件试探定位肇事者。
