# wavway 架构

> 基于 v6 代码（v5 重构：连线红绿语义 / 设备拆分 / 混音台化 mixer / 单一生效 Profile / 自动节点生命周期下沉服务端）整理。快速上手见 [README](README.md)，开发实录见 [audio-dev.md](audio-dev.md)。

## 1. 总览

```
┌────────────────────────┐   ┌──────────────────────┐
│  Web GUI (vanilla JS)  │   │  wavway CLI (Node)   │
│  web/index.html        │   │  bin/wavway.js       │
│  web/app.js + style.css│   │  src/cli/main.js     │
└──────────┬─────────────┘   └──────────┬───────────┘
      REST {ok,data} + SSE       REST（client.js 统一解包信封）
           └───────────┬────────────┘
                ┌──────▼───────────────────────────────┐
                │  Node 控制面  src/api/server.js       │
                │  · REST 路由 + SSE 广播 + 静态文件     │
                │  · RoutingEngine：Profile 图 CRUD/    │
                │    校验/持久化（纯控制面，无 DSP）      │
                │  · AudioCore：常驻核客户端/单一编译器   │
                │  · AutoLife：自动节点生命周期（服务端） │
                │  · physical.js：设备/应用表（核内优先） │
                └──────┬───────────────────────────────┘
              JSON 行协议 (stdin/stdout, 请求-响应 + 事件)
                ┌──────▼───────────────────────────────┐
                │  ww-audio core（Swift 常驻核）          │
                │  native/ww-audio.swift                │
                │  · 采集：Process Tap / 设备 capture    │
                │    （设备按原生采样率开流，重采样到 48k 图）│
                │  · 混音：节点图拓扑执行（10ms 或设备钟） │
                │  · DSP：gain / RBJ biquad / mixer      │
                │    输入增益与全输入求和 / 单声道         │
                │  · 输出：HALOutput 播放 · WAV 录音     │
                │  · 巡检：进程/设备/默认设备/音量 差分事件 │
                └───────────────────────────────────────┘
```

音频样本**全程不离开 Swift 核**（tap/capture IOProc → FrameRing → 混音线程/主输出 IOProc → 播放/录音）；Node 侧零 DSP，浏览器只做图编辑与电平显示。

## 2. 目录与模块

```
wavway/
├── native/ww-audio.swift      # Swift CoreAudio 助手（约 2100 行，两种角色）
│   ├── 一次性 CLI：list / processes / default[-input] / request-av /
│   │   tap-permission / graph-selftest / capture / play（调试用，与核协议能力重叠）
│   └── 常驻核 `core`：JSON 行协议，全部实时音频与系统状态查询
├── src/
│   ├── core/
│   │   ├── model.js      # 纯数据模型 v3：createProfile/Node/Edge、端口数、
│   │   │                 #   edge.muted / node.origin、v1·v2→v3 迁移
│   │   ├── engine.js     # RoutingEngine v4：图事实源，CRUD+校验（越界/成环/同 ref 唯一）、
│   │   │                 #   单一生效 Profile、事件
│   │   ├── autolife.js   # 自动节点生命周期：服务端按系统活动增删 auto 节点
│   │   ├── store.js      # config.json 原子读写（rename 临时文件）
│   │   ├── audiocore.js  # AudioCore：核进程管理、compileGraph 单一编译器、
│   │   │                 #   端点并发同步、事件翻译、送音默认输入切换、设备控制转发
│   │   ├── physical.js   # 设备/应用表：核内存(core.devices/processes)优先，
│   │   │                 #   否则一次性 helper；无核=空表（仅配置模式，无假设备）
│   │   ├── util.js / wav.js
│   ├── api/server.js     # HTTP+SSE：统一 {ok,data} 信封、SSE 广播、静态文件(no-cache)
│   └── cli/
│       ├── main.js       # 命令注册与分发（profile on/off=生效、--ingain、doctor 等）
│       └── client.js     # REST 客户端（信封解包）+ 设备名模糊解析
├── web/                  # GUI（无构建步骤，vanilla ES Module）
│   ├── index.html        # 骨架：topbar + main + 三个浮层
│   ├── app.js            # 状态、渲染、画布连线（红/绿对象化）、meters 策略
│   └── style.css         # 设计 token + 组件样式
├── bin/ww-audio          # swiftc -O 产物（npm run build:native）
├── bin/wavway.js         # CLI 入口
├── scripts/term-agent.sh # FIFO 远程执行器（终端持音频权限，供 agent 驱动）
└── test/                 # node --test：core/dsp/api/cli/hardware/autolife/sysroute
    └── fixtures/fake-audio-helper.mjs  # 密闭测试桩：模拟核协议
```

### 模块职责边界

| 模块 | 负责 | 明确不做 |
|---|---|---|
| `model.js` | 数据形状与不变量（端口数、mixer 单输出、声道上限） | 任何 I/O |
| `engine.js` | 图的事实源、校验、生效 Profile、持久化触发、事件 | DSP、CoreAudio |
| `autolife.js` | auto 节点的增删裁决（采纳/回收/用户删除记忆） | 图校验、DSP |
| `audiocore.js` | 图→核协议编译（compileGraph 单一编译器）、核生命周期监督、事件翻译 | 图校验、存储 |
| `ww-audio core` | 全部实时音频、HAL 状态查询与事件 | 路由语义（按收到的图执行） |
| `web/app.js` | 图编辑 UI、两类连线渲染、电平策略、生效开关 | 路由语义、自动节点裁决（只发起 API） |

## 3. 数据结构

### 3.1 持久化：`~/.wavway/config.json`

```jsonc
{
  "version": 3,
  "profiles": [ /* Profile[]，见下 */ ],
  "meta": {
    "activeProfileId": "prf_xxx",       // 全局唯一生效的 Profile（null=全部停止生效）
    "systemAudioActive": true,          // sysroute 是否已切系统输出到环回
    "systemAudioPrev": { "id": 137, "name": "..." },   // 切换前的原输出
    "inputFeedPrev":   { "id": 144, "name": "..." }    // 送音前的原默认输入
  }
}
```

### 3.2 Profile / Node / Edge（`model.js` v3）

```
Profile { id, name, nodes: Node[], edges: Edge[], createdAt, updatedAt }
Node    { id: "nd_*", type, kind, ref, channels, inChannels, params, x, y, createdAt }
Edge    { id: "ed_*", from: {node, ch}, to: {node, ch}, muted? }   // 声道级，ch 从 0 起
```

**Node 按 `type` 分三类（决定端口方向），按 `kind` 分七种（决定语义）：**

| type | kind | 端口 | ref / 关键 params |
|---|---|---|---|
| source | `input` | channels 出 | `ref = {id:"hw_*_in", name}`；**无电平条**；音量/静音=系统输入控制 |
| source | `application` | channels 出 + 录音时 inChannels 入 | `ref = {id:"app:名", name, muteOriginal, pid}`（音量=内部增益） |
| source | `system` | 2 出 | 指向环回输入（sysroute 自动建） |
| processor | `mixer` | inChannels 入 / **恒 1 出** | `params.inputGains[]` 每输入端口一条音量；全部输入**求和**到单输出 |
| processor | `filter` | in 入 / channels 出 | `params.filterType: gain\|lowpass\|highpass, freq` |
| processor | `recorder` | in 入 / 无出 | 录制输入总线为 WAV |
| output | `device` | channels 入 | `ref` 指输出侧；音量/静音=系统输出控制 |

**v3 关键变化**：
- 双向设备（BlackHole 等）拆为 **input + device 两个节点**（不同 ref，各自唯一）；`virtual` 处理节点与 `device.params.capture` 已移除。
- `params.origin: manual|auto`：auto 节点由 AutoLife 管理；用户在其上连线即「采纳」（engine.addEdge 置 `pinned`）。
- 同 ref（设备 id / 应用名）在 profile 内**唯一**——多客户端并发不会重复建节点。
- `edge.muted`：点击绿线静音；编译期跳过（等效音量归零），不参与环判定。

**不变量**：端口越界/自连/成环被 engine 拒绝；`inChannels` PATCH 自动 `pruneEdges`；mixer `channels` 恒 1（PATCH 被拒绝）。

### 3.3 核协议（`ww-audio core`，stdin/stdout JSON 行）

请求（带 `id`，响应 `{id, ok, result|error}`）：

| 方法 | 参数 | 说明 |
|---|---|---|
| `core.hello` | — | pid/version/rate/devices 全量/defaults |
| `core.processes` | — | HAL 客户端进程表（归因数据，核内查询零 spawn） |
| `core.devices` | — | 设备全量（占用/默认/音量/静音标志） |
| `tap.start` | key,pid,mute | 进程 tap（mute=静音原声；需 System Audio Recording 权限） |
| `capture.start` | key,hwId,channels | 设备输入采集 |
| `tone.start` / `source.stop` | | 测试音 / 停端点 |
| `output.start` / `output.stop` | key,hwId,channels | 播放端点 |
| `mix.set` | nodes+edges | **原子替换**执行图（见 3.4） |
| `record.start` / `record.stop` | key,file,channels | 核内录音→WAV |
| `device.control` | hwId,scope,volume?,mute? | 系统设备音量/静音统一入口（scope=input 的 mute = 声卡输入静音） |

事件（`{event, data}` 主动推送）：

| 事件 | 触发 | data |
|---|---|---|
| `meters` | 每 ~100ms | `{sources:{key:{rms,ch[]}}, devices:{key:{device:{rms,ch}, output:{rms,ch}}}}`（ch=每通道 RMS） |
| `processes.changed` | 进程表签名变化（含 inputDevices） | `{processes:[…]}` |
| `devices.changed` | 设备列表/音量/静音签名变化 | `{devices:[…全量…]}` |
| `defaults.changed` | 系统默认输入/输出变化 | `{input, output}` |
| `source.ended` | tap 的进程退出 | `{key, pid, reason}` |
| `log` | 端点起停 | `{msg}` |

### 3.4 执行图 `mix.set`（核内数据结构）

```
nodes: [{ key, kind: source|mixer|filter|sink|recorder,
          channels, inChannels, gain, muted, mono?,
          inputGains?: [Float],   // mixer：每输入端口音量（求和时应用）
          source?,                // source 节点拉取的核端流 key
          target?,                // sink 节点推送的核端输出 key（"hw:<id>"）
          filter?{type,freq} }]
edges: [{ from:{node,ch}, to:{node,ch} }]
```

核侧 `MixNode`（含预算的 RBJ 系数/每声道 biquad 状态/inputGains）、`MixGraph`（DFS 拓扑序）。
执行：主输出端点的 **IOProc 设备钟驱动** `driveMix(frames)`（无输出时 10ms 兜底线程）：
连线求和（多线进同口=混音；mixer 额外**全部输入声道求和**到输出总线，按 inputGains 加权）→
节点处理 → 终端扇出（硬件 ring / 录音累加）→ meters 累计。
**应用入边重定向**：编译时指向应用节点的边改写进 `<appId>/in` 隐藏 sink（播放到环回，配合系统默认输入切换完成送音）。

### 3.5 REST 与 SSE（`server.js`，统一 `{ok,data}` 信封）

| 路由 | 说明 |
|---|---|
| `GET/POST/PATCH/DELETE /api/profiles[/:id][/nodes|/edges]` | 图 CRUD（PATCH profile 支持 `{active}` 生效切换；PATCH edge 支持 `{muted}`） |
| `POST /api/profiles/:id/activate` | 激活（等价 PATCH {active:true}） |
| `GET /api/physical?refresh=1` | 设备表（refresh 走核内 `core.devices`；无核=空表） |
| `GET /api/apps` | 应用表（核缓存≤3s；无核=空表） |
| `POST /api/devices/control` `{hwId,scope,volume?,mute?}` | 系统音量/静音统一入口（含声卡输入静音） |
| `POST /api/system-audio` `{action: on/off, profileId?}` | sysroute 编排（on+profileId 时自动激活该 Profile） |
| `POST /api/record/start|stop`、`POST /api/audio/tone`、`GET /api/audio/tap/:id` | 录音/测试音/电平（tone·record 仅对生效 Profile） |
| `GET /api/hardware`、`GET /api/health` | 核状态（captures 拆分 `pid`/`hwId` 字段）/健康 |

SSE `/api/events`：`hello` / `profiles`（快照含 meta.activeProfileId）/ `levels` / `apps` / `ambient`。

### 3.6 GUI 状态（`web/app.js`）

```
state = { profiles, activeId, physical:{inputs,outputs}, apps, selectedId,
          connected, hardware, sysAudio, recordings, levels, addTab }
+ 会话级： flowEls / meterTargets      // 连线动画与电平目标（连线对象化：type ∈ user|vsys|live）
```

自动节点生命周期**不在 GUI**（服务端 AutoLife 裁决，`profiles` SSE 带新图）；GUI 的 ambient 刷新统一为单一 `onAmbientChange()`（节流 500ms）。

## 4. 关键数据流

**图编译**：GUI/CLI 改图 → engine 校验+持久化 → `profiles` 事件 → AudioCore.scheduleSync(150ms 去抖)
→ `_syncGraphInner`：`compileGraph()`（**仅生效 Profile**；muted 边跳过；mixer 附 inputGains）→
解析应用 PID → 对比 need/have **并发**增停端点 → 送音开关（`_manageDefaultInput`：存在"正在录音的应用"入边 → 默认输入切环回；否则恢复/冷启动从 meta 补恢复）→ `mix.set` 原子换图。

**自动节点生命周期**：核事件（processes/devices/defaults.changed）+ 5s 例行 → AutoLife.reconcile()（400ms 合并）：
对生效 Profile 计算期望集合（有音频流的节点全部上画布：播放/录音应用、录音来源声卡（含环回）、
播放应用的全部播放去向设备、有播放时的默认输出兜底），缺失则 `addNode({origin:'auto'})`；
活动停止或 Profile 未生效的未采纳 auto 节点统一回收；用户删除的 ref 记入 `engine._userHidden`
（**60s TTL**：删除后短期不复活，超时后活动仍在则自动恢复显示 —— 删除是即时的，不是永久的）。

**状态事件**：HAL 属性监听 → `ambientSweep` 差分 → 核事件 → AudioCore 翻译（devices/defaults/appList 缓存回填）→
SSE → GUI 节流 500ms 刷新。

**录音归因链**：`kAudioProcessPropertyIsRunningInput`('piri') + `Devices`(input scope,'pdv#')
→ `inputDeviceInfo[{id,name,channels,rate}]` → processes.changed → /api/apps → GUI 红色系统连线/端口数。

## 5. UI 设计

### 5.1 原则

- **自由画布 + 三泳道**：播放应用/输入设备 x=36（左）、录音应用 x=390（中）、输出设备 x=780（右）；同泳道水平带内向下堆叠防重叠；坐标持久化在节点上（AutoLife 建节点时按泳道摆放）。
- **端口即声道**：每节点按真实通道数展开端口；连线=端口→端口。
- **连线统一显示规则（连线对象化 type + 行为表）**：流存在 = 实线，**着色只看 mute 状态**（未静音着色 + 辉光；静音 = 灰实线，0 数据，动画照常）；无流 = 灰虚线（路径待命，无动画圆点）。

| 连线 | 语义色 | 流判定 | 交互 |
|---|---|---|---|
| 用户音频流 | 绿 | 上游 live（边静音 = 灰） | **点击 = 静音/恢复**；悬停「断开」/选中 Delete 删除 |
| 应用原声（vsys） | 红 | 应用正在播放（原输出 OFF = 灰；未播放 = 端口与连线隐藏） | 点击 = 切换原输出；端口播放中自动连接，不支持手动 |
| 系统录音链路（live） | 红 | 录音进行中（声卡输入静音 = 灰） | 点击 = 静音/恢复**声卡输入** |

- **应用节点双层**：上层 = 原输出（系统默认流，ON/OFF 开关 + 2 个专属端口——播放中显示，ON 红 / OFF 灰，未播放时端口与连线隐藏；自动连线到输出设备不支持手动）；开关即 `ref.muteOriginal` → tap 的 mute 参数；虚线分隔；下层 = taps（音量/静音/电平/连线端口——**静音只管 wavway 路由副本，与原输出互不关联**）。
- **混音器 = 混音台**：N 个输入端口各一条音量滑条，全部输入求和到唯一输出端口；只有输出侧一条能量条。
- **电平条策略**：按节点类型取测量位置（application/system/mixer/filter=输出总线；recorder/device=输入总线）；**麦克风等纯输入源不显示能量条**；电平条与通道挂钩（核上报每通道 RMS，只连左通道时右通道条不动）。
- **应用静音语义（解耦）**：下层静音 = 仅 wavway 路由副本 gain=0；原输出开关（上层/红线点击）= tap 的 mute 参数（应用自身播放），二者互不关联。
- **自动 vs 手动节点**：auto 节点（服务端 AutoLife 管理）灰虚线边框；用户连线即采纳（实线化、永不移除）；手动添加打 `pinned`。
- 动画：**跟随真实音频流**（`computeLive`：应用在播放/采集端点常驻/上游 live 且未静音）——已激活的流即使数据全 0 也恒流动，应用未播放则其连线静止；电平只调制速度与辉度；同组声道 `syncKey` 共享相位。
- 输入设备节点不提供单声道开关（单声道仅系统音频源保留）。

### 5.2 UI Tree

```
body
└── #app
    ├── header#topbar
    │   ├── .brand（logo + wavway）
    │   ├── nav#profile-tabs            // role=tablist；.prf-pill：状态点（绿=生效）+名称+节点数
    │   │                               //   点击切换查看 / 双击重命名
    │   ├── button#new-profile（＋）
    │   ├── .spacer
    │   ├── #profile-actions            // 测试音（需生效中）/ 「生效」开关 / 删除 Profile
    │   └── .topbar-status
    │       ├── #conn-line  .dot + 文本   // daemon 连接状态
    │       └── #hw-line    .dot + 文本   // 实时核 / 采集/播放端点数
    └── main#main
        └── #canvas-scroll
            └── #field                   // position:relative 画布
                ├── svg#flow-svg         // 两类连线（贝塞尔 + glow + 流动圆点 + hit 命中区）
                ├── .card.kind-input     // 输入设备源卡：出端口 / 头 / 系统输入音量·静音（⌘）/ 单声道 /（无电平条）
                ├── .card.kind-application  // 应用源卡：入端口(录音时) / 出端口 / 头(REC徽标) /
                │                        //   内部音量·静音（只管 wavway 副本）/ L/R 电平
                ├── .card.kind-system    // 系统音频源卡
                ├── .pnode.kind-mixer|filter|recorder   // 处理节点：
                │                        //   mixer: 每输入端口音量行 + 唯一出端口 + 输出能量条
                │                        //   recorder: 录音按钮+计时
                ├── .card.kind-device    // 输出设备卡：入端口 / 头 / 系统输出音量·静音（⌘）/ 电平
                └── .canvas-empty        // 空画布引导
浮层：
├── #popover-layer > .popover            // 添加节点：搜索+页签(设备/应用/插件)；
│                                        //   双向设备一次添加 输出+输入 两节点；新建 Profile 模板
├── #modal-layer > .modal                // 危险操作确认（删除 Profile）
├── #toast-layer > .toast                // 操作反馈（成功/错误,可关闭,最多3条）
└── #flow-tip                            // 连线 hover 浮动标签（用户连线附「断开」按钮；
                                         //   鼠标移入 tip 不隐藏，移出延迟隐藏）
```

### 5.3 主要交互

- **连线**：端口点击-点击（sticky）或拖拽；兼容端口高亮；Esc 取消。点击已有连线 = 静音/恢复 + 选中（绿线 PATCH edge.muted；红线按类型走 muteOriginal / 声卡输入静音）。
- **选中与删除**：点击节点（卡片/头部非交互区）或连线选中（描边高亮，跨 SSE 重渲染保持）；**Delete/Backspace 删除选中项**（节点连带连线；红线为系统默认流不可删，仅提示）；Esc/点击空白取消。输入框与弹层内按键不触发。
- **节点**：header 拖拽移动（PATCH 坐标）；双击标题重命名（应用除外）；×移除（用户删除的 ref 本会话不再自动重建）。
- **设备控制**：设备卡音量条=系统音量（⌘ 图标、去抖写+乐观更新+事件回读校准），静音=系统静音。
- **生效**：顶部「生效」开关（全局唯一）；未生效 Profile 画布降饱和、测试音/录音停用。
- **meters**：`levels` SSE → meterTargets（按 METER_BUS 策略）→ rAF+interval 双驱动；-60..0 dBFS 刻度、峰值保持、静默 3s 自停。

## 6. 权限模型（macOS TCC）

| 权限 | 用途 | 获取 |
|---|---|---|
| 麦克风 (`kTCCServiceMicrophone`) | 设备采集 | `ww-audio request-av`（daemon 必须从 Terminal.app 启动，权限归责宿主） |
| 屏幕与系统音频录制 (`kTCCServiceAudioCapture`) | Process Tap | `ww-audio tap-permission` |
| 输入静音（设备级） | 红色录音连线点击 | 无需额外权限（`kAudioDevicePropertyMute`） |

注意：无麦克风权限的进程拿到的输入流是**数字静音**而非报错（macOS 行为）——排查录音无声先查 TCC。

## 7. 测试结构

`npm test`（73 个）：`core`（模型 v3/引擎/生效 Profile/唯一性/连线静音/origin/迁移）、`dsp`（真实二进制 graph-selftest 验证混音/滤波/静音/输入增益语义）、`api`（REST 信封与语义）、`cli`（命令行+graph+doctor）、`hardware`（fake 核协议密闭测试：端点编译/生效约束/送音/默认输入切换/设备控制/静音语义拆分）、`autolife`（服务端自动节点生命周期：自动出现/采纳/回收/用户删除记忆）、`sysroute`（系统音频编排）。
`test/fixtures/fake-audio-helper.mjs` 完整模拟核协议（meters 传播、录音 WAV、设备控制状态），保证无 CoreAudio 环境可测。
