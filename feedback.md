# 代码反馈（v5 · commit `153b851`）

> 本轮深度改造（录音归因/设备控制/自动节点生命周期）过程中积累的工程观察。
按优先级分四类：可改进、可简化、设计不统一、已知风险。条目附代码位置。

## 一、建议改进

### 架构

1. **自动节点生命周期应下沉到服务端**（`web/app.js` autoLoadOnce/autoNodes/autoEdges，约 120 行）
   目前"哪些节点该自动出现/消失"的裁决完全在浏览器内存里（会话级 Map/Set），导致：
   - GUI 重启后要靠启发式重新识别存量自动节点（`isAutoFeedEdge` 模式匹配），用户手画的
     "输入设备→应用"线与自动送音线**无法区分**，只能保守地当作采纳；
   - **多标签页/多客户端并发会重复建节点**（实测发生过：两个 tab 各自 ensureNode）。
   建议：Node 侧引入"节点来源"概念（engine 在创建时记录 `origin: auto|manual`），
   生命周期裁决放 daemon，GUI 只渲染。pinned 已开了个好头，可顺势统一。

2. **RecordState 全量驻内存**（`native/ww-audio.swift` RecordState.samples）
   600s 上限 × 48k × 2ch × Float32 ≈ 220MB 峰值内存，且超时**静默截断**。
   建议：环形缓冲流式写 WAV（data chunk 长度后补），超限事件上报。

3. **ambientSweep 触发粒度**：任何属性脏（含音量拖动的连发变化）都会跑完整巡检
   （collectAudioProcesses + deviceListFull，各 ~30 次 HAL IPC）。音量拖动时以 ~10Hz 全量扫。
   建议按属性分频道脏标记（设备属性脏只刷设备表），或对 sweep 加 200ms 合并窗口。

4. **tap 挂载串行且 3s 超时**（`audiocore.js` needSources 循环 await）：
   多应用源冷启动最坏 3s×N。tap.start 可并发（Promise.all），"只录音不播放的应用跳过"
   的启发式（tapEligible）也可在核内确认进程有输出流后再报错，减少猜测。

5. **GUI 无自动化测试**：视觉回归只有截图目录。核心画布逻辑（连线/端口数/自动隐藏）
   可用 fake-helper + Playwright 冒烟（现在 browser 环境已验证可行）。

### 功能

6. 电平只有 RMS：无峰值/削波指示，专业场景缺 clip 检测与 hold 时间可调。
7. 设备控制无批量接口：双向设备调音量要两次 POST（`device.control` 可接受 `{output:{...},input:{...}}`）。
8. 核事件 `devices.changed` 携带全量表：设备多时（虚拟驱动堆积到 20+）每秒数次全量 JSON 序列化，
   可改增量（哪些字段变了）。
9. daemon 无 launchd/smoke 自愈：term-agent 是人肉监督，崩溃重启靠 audiocore 内部退避，
   daemon 本身退出需要外部拉起。
10. `graph-selftest` 的 meters 断言依赖阈值，DSP 回归可补充频域断言（单频能量位置）。

## 二、可简化的代码

1. **`ww-audio` 一次性 CLI 模式过多**：`capture`/`play`/`loop`/`tap`/`vol`/`fmt`/`default*`
   与 core 协议能力重叠（现存价值是调试与 sysroute 的 set）。sysroute 写侧也可并入
   `device.control`（scope=output 的默认设备选择），一次性模式可砍到 `list`/`processes`/权限两三个。

2. **`_currentGraph()` 与 `_syncGraphInner()` 双份图编译**（`audiocore.js`）：
   tone 临时改图走 `_currentGraph` 重建，与主编译器已经漂移（如 capture 语义、/in sink 细节不一致）。
   应抽出单一 `compileGraph()`，tone 以"临时节点注入"表达。

3. **`physical.js` 的回退链是死重**：`detectMac`（system_profiler 解析）、`FALLBACK_APPS`
   在有真实 helper 时永不可达；无 helper 时这些假设备名反而制造 hwId 缺失的半功能节点。
   建议无 helper 直接进入"仅配置模式"并明示。

4. **FrameRing.push 残留占位循环**（`ww-audio.swift` ~L383）：`buf[...] = buf[...] // placeholder`
   的死代码紧跟被真正的写入覆盖，删掉即可。

5. **GUI `state.apps` 三条加载路径**（loadAll / onAmbientChange / autoLoadOnce 各自 fetch）：
   可统一为单一 `refreshAmbient()`（现在逻辑等价但有细微时序差）。

6. **进程表 payload 冗余字段**：`devices`（in∪out id 并集）自 v5 起已有 `inputDevices`/`outputDevices`
   分列，`devices` 仅 CLI graph 兼容使用，可标 deprecated。

7. **`tapProcessObjectID` 每次全表扫描 PID**（watchLoop 每 10s 对每个 tap 调一次）：
   可缓存 AudioProcess 对象 id，仅 processObjectList 变化时重解。

## 三、设计不统一处

1. **"静音"有三种语义**，UI 文案勉强区分但概念负担真实存在：
   - 节点静音（`params.muted`）：wavway 路由副本 gain=0；应用节点**额外**静音原声（tap）；
   - 原声静音（`ref.muteOriginal`）：只静 tap 原声；
   - 声卡输入静音（`device.control`/`inputMute`）：系统级，影响该设备**所有**录音进程。
   建议：应用节点静音不再隐式联动原声，改为静音按钮旁显式说明或拆成两个开关——
   现在的行为正确但"静音一个节点改了系统里另一个声音"需要用户建立心智模型。

2. **音量语义按节点类型漂移**：设备节点音量=系统音量、应用/处理节点=内部增益，
   两者 UI 控件完全同形（`input[type=range]`），仅 tooltip 区分。建议设备节点控件加
   系统图标（⌘）或独立样式。

3. **REST 响应形状不一致**：`/api/profiles` 返回裸数组，`/api/health` 返回 `{ok,...}`，
   `/api/profiles/:id` 返回 profile 裸对象；SSE `profiles` 又是 `{profiles}` 包装。
   CLI/GUI 各处 `.profiles ?? list` 兜底（本次开发中两次踩到）。建议统一信封。

4. **`/api/hardware` 的 captures.hwId 字段名撒谎**（`audiocore.js` status()：
   `hwId: spec.params.pid ?? spec.params.hwId`）——tap 模式下 hwId 里放的是 PID。
   应拆成 `pid`/`hwId` 两字段（GUI/测试都靠 mode 猜）。

5. **端口数"配置值 vs 渲染值"双轨**：`node.channels`（持久化、引擎校验边）与
   GUI 渲染时的实时通道覆盖（`physCh`/`appInCh`/`appOutCh`）并存——有边的存量节点
   不会同步 channels，可能出现"显示 1 个端口但引擎允许连 ch2"。长期应把"实时通道数"
   作为一等属性由引擎维护。

6. **核内两套 mute 属性名**：`device.inputMute`（旧，v4 录音线）与 `device.control{scope}`
   （新，统一入口）并存，Node 侧两条路由两个方法。`/api/devices/mute` 可并入
   `/api/devices/control`（scope=input, mute）。

7. **GUI 状态连线与配置边渲染耦合**：vsys/live 线在 drawFlows 里靠约定 key 前缀
   （`vsys-`/`live-`）区分点击行为，与配置边共用 makeFlow。行为分支（dataset.virtual/live/muted）
   已有三个布尔，建议连线对象化（type 字段 + 行为表）。

## 四、已知风险与边角

1. **多客户端并发**：引擎层无节点唯一性约束（同 ref 可重复建），靠 GUI 端 Set 去重；
   CLI 与 GUI 同时操作同一 profile 可能产生重复节点/竞态（本轮实测两 tab 重复建节点）。
2. **送音依赖"应用用默认输入录音"**：应用显式选择了别的输入设备时，默认输入切换送不进音，
   此时自动送音连线存在但不生效（无检测、无提示）。
3. **录音归因的 inputDevices 语义是"进程选定的输入设备"**：个别应用全选设备导致
   inputDeviceInfo 多项（GUI 取 slice(0,2) 绘制），极端情况归因可能"过报"。
4. **GUI 渲染的时序假设**：autoLoad 依赖 SSE 可达 + 5s tick；SSE 断链期间自动节点
   会滞留（重连后 onAmbientChange 全量校准，可接受但值得知晓）。
5. **`interactingUntil` 抑制渲染**（拖拽/滑条 800ms）：长拖期间 SSE 状态变化延迟上屏，
   电平动画不受影响（独立 rAF）。
6. **`test.wav` 与 `gui-test-screenshots/` 混入仓库根目录**：建议移入 `test/fixtures/` 或加 .gitignore。
7. **安全**：daemon 绑 127.0.0.1 无鉴权（本机工具合理），但 `POST /api/devices/control`
   等已可改系统音频状态，若未来开放 LAN 需先加鉴权层。
