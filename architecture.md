# wavway 架构

> 基于 v5 代码（commit `153b851`）整理。快速上手见 [README](README.md)，开发实录见 [audio-dev.md](audio-dev.md)。

## 1. 总览

```
┌────────────────────────┐   ┌──────────────────────┐
│  Web GUI (vanilla JS)  │   │  wavway CLI (Node)   │
│  web/index.html        │   │  bin/wavway.js       │
│  web/app.js + style.css│   │  src/cli/main.js     │
└──────────┬─────────────┘   └──────────┬───────────┘
      REST + SSE                 REST (client.js)
           └───────────┬────────────┘
                ┌──────▼───────────────────────────────┐
                │  Node 控制面  src/api/server.js       │
                │  · REST 路由 + SSE 广播 + 静态文件     │
                │  · RoutingEngine：Profile 图 CRUD/    │
                │    校验/持久化（纯控制面，无 DSP）      │
                │  · AudioCore：常驻核客户端/图编译      │
                │  · physical.js：设备/应用表（核内存优先）│
                └──────┬───────────────────────────────┘
              JSON 行协议 (stdin/stdout, 请求-响应 + 事件)
                ┌──────▼───────────────────────────────┐
                │  ww-audio core（Swift 常驻核）          │
                │  native/ww-audio.swift                │
                │  · 采集：Process Tap / 设备 capture    │
                │  · 混音：节点图拓扑执行（10ms 或设备钟） │
                │  · DSP：gain / RBJ biquad / 单声道     │
                │  · 输出：HALOutput 播放 · WAV 录音     │
                │  · 巡检：进程/设备/默认设备/音量 差分事件 │
                └───────────────────────────────────────┘
```

音频样本**全程不离开 Swift 核**（tap/capture IOProc → FrameRing → 混音线程/主输出 IOProc → 播放/录音）；Node 侧零 DSP，浏览器只做图编辑与电平显示。

## 2. 目录与模块

```
wavway/
├── native/ww-audio.swift      # Swift CoreAudio 助手（约 2100 行，两种角色）
│   ├── 一次性 CLI：list / processes / capture / play / tap / vol / fmt /
│   │   default[-input] / loop / request-av / tap-permission / graph-selftest
│   └── 常驻核 `core`：JSON 行协议，全部实时音频与系统状态查询
├── src/
│   ├── core/
│   │   ├── model.js      # 纯数据模型：createProfile/Node/Edge、端口数、v1 迁移
│   │   ├── engine.js     # RoutingEngine：图事实源，CRUD+校验(越界/成环)+事件
│   │   ├── store.js      # config.json 原子读写（rename 临时文件）
│   │   ├── audiocore.js  # AudioCore：核进程管理、图编译(mix.set)、事件翻译、
│   │   │                 #   应用 PID 调和、送音默认输入切换、设备控制转发
│   │   ├── physical.js   # 设备/应用表：核内存(core.devices/processes)优先，
│   │   │                 #   回退 spawn ww-audio / system_profiler / 内置默认
│   │   ├── util.js / wav.js
│   ├── api/server.js     # HTTP+SSE：路由表、SSE 广播、静态文件(no-cache)
│   └── cli/
│       ├── main.js       # 命令注册与分发（serve/status/profile/node/connect/
│       │                 #   physical/apps/graph/hardware/sysroute/tap/…）
│       └── client.js     # REST 客户端 + 设备名模糊解析
├── web/                  # GUI（无构建步骤，vanilla ES Module）
│   ├── index.html        # 骨架：topbar + main + 三个浮层
│   ├── app.js            # 状态、渲染、画布连线、meters、自动节点生命周期
│   └── style.css         # 设计 token + 组件样式
├── bin/ww-audio          # swiftc -O 产物（npm run build:native）
├── bin/wavway.js         # CLI 入口
├── scripts/term-agent.sh # FIFO 远程执行器（终端持音频权限，供 agent 驱动）
└── test/                 # node --test：core/dsp/api/cli/hardware/sysroute
    └── fixtures/fake-audio-helper.mjs  # 密闭测试桩：模拟核协议 v2
```

### 模块职责边界

| 模块 | 负责 | 明确不做 |
|---|---|---|
| `model.js` | 数据形状与不变量（端口数、声道上限） | 任何 I/O |
| `engine.js` | 图的事实源、校验、持久化触发、事件 | DSP、CoreAudio |
| `audiocore.js` | 图→核协议编译、核生命周期监督、事件翻译 | 图校验、存储 |
| `ww-audio core` | 全部实时音频、HAL 状态查询与事件 | 路由语义（按收到的图执行） |
| `web/app.js` | 图编辑 UI、三类连线渲染、电平、自动节点生命周期 | 路由语义（只发起 API） |

## 3. 数据结构

### 3.1 持久化：`~/.wavway/config.json`

```jsonc
{
  "version": 3,
  "profiles": [ /* Profile[]，见下 */ ],
  "meta": {            // 跨重启的系统编排状态
    "systemAudioActive": true,        // sysroute 是否已切系统输出到环回
    "systemAudioPrev": { "id": 137, "name": "..." },   // 切换前的原输出
    "inputFeedPrev":   { "id": 144, "name": "..." }    // 送音前的原默认输入
  }
}
```

### 3.2 Profile / Node / Edge（`model.js`）

```
Profile { id, name, enabled, nodes: Node[], edges: Edge[], createdAt, updatedAt }
Node    { id: "nd_*", type, kind, ref, channels, inChannels, params, x, y, createdAt }
Edge    { id: "ed_*", from: {node, ch}, to: {node, ch} }   // 声道级，ch 从 0 起
```

**Node 按 `type` 分三类（决定端口方向），按 `kind` 分八种（决定语义）：**

| type | kind | 端口 | ref / 关键 params |
|---|---|---|---|
| source | `input` | channels 出 | `ref = {id:"hw_*_in", name}`（音量/静音=系统输入控制） |
| source | `application` | channels 出 + 录音时 inChannels 入 | `ref = {id:"app:名", name, muteOriginal, pid}`（音量=内部增益，静音联动原声） |
| source | `system` | 2 出 | 指向环回输入（sysroute 自动建） |
| processor | `mixer` | in 入 / channels 出 | `params.name` |
| processor | `filter` | in 入 / channels 出 | `params.filterType: gain\|lowpass\|highpass, freq` |
| processor | `recorder` | in 入 / 无出 | 录制输入总线为 WAV |
| processor | `virtual` | in 入 / channels 出 | 转发目标=环回输出 |
| output | `device` | channels 入（`params.capture` 时另有 captureChannels 出） | `ref` 指输出侧；`params.captureRef` 指采集侧（双向设备） |

**params 通用字段**：`volume`(内部增益 0..1)、`muted`、`pinned`(手动添加标记，自动隐藏豁免)、`mono`、`x/y` 坐标。
**不变量**：端口越界/自连/成环被 engine 拒绝；`channels` PATCH 自动 `pruneEdges`。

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
| `device.control` | hwId,scope,volume?,mute? | 系统设备音量/静音写入 |
| `device.inputMute` | hwId,mute | 声卡输入静音（兼容旧名） |

事件（`{event, data}` 主动推送）：

| 事件 | 触发 | data |
|---|---|---|
| `meters` | 每 ~100ms | `{sources:{key:rms}, devices:{key:{device,output}}}` |
| `processes.changed` | 进程表签名变化（含 inputDevices） | `{processes:[…]}` |
| `devices.changed` | 设备列表/音量/静音签名变化 | `{devices:[…全量…]}` |
| `defaults.changed` | 系统默认输入/输出变化 | `{input, output}` |
| `source.ended` | tap 的进程退出 | `{key, pid, reason}` |
| `log` | 端点起停 | `{msg}` |

### 3.4 执行图 `mix.set` v2（核内数据结构）

```
nodes: [{ key, kind: source|mixer|filter|virtual|sink|recorder,
          channels, inChannels, gain, muted, mono?,
          source?            // source 节点拉取的核端流 key
          target?            // sink/virtual 节点推送的核端输出 key（"hw:<id>"）
          filter?{type,freq} }]
edges: [{ from:{node,ch}, to:{node,ch} }]
```

核侧对应 `MixNode`（含预算的 RBJ 系数/每声道 biquad 状态）、`MixGraph`（DFS 拓扑序）。
执行：主输出端点的 **IOProc 设备钟驱动** `driveMix(frames)`（无输出时 10ms 兜底线程）：
连线求和（多线进同口=混音）→ 节点处理 → 终端扇出（硬件 ring / 录音累加）→ meters 累计。
**应用入边重定向**：编译时指向应用节点的边改写进 `<appId>/in` 隐藏 sink（播放到环回，配合系统默认输入切换完成送音）。

### 3.5 REST 与 SSE（`server.js`）

| 路由 | 说明 |
|---|---|
| `GET/POST/PATCH/DELETE /api/profiles[/:id][/nodes|/edges]` | 图 CRUD |
| `GET /api/physical?refresh=1` | 设备表（refresh 走核内 `core.devices`） |
| `GET /api/apps` | 应用表（核缓存≤3s，否则核内查询） |
| `POST /api/devices/control` `{hwId,scope,volume?,mute?}` | 系统音量/静音 |
| `POST /api/devices/mute` `{hwId,mute}` | 声卡输入静音（录音线点击） |
| `POST /api/system-audio` `{action: on/off, profileId?}` | sysroute 编排 |
| `POST /api/record/start|stop`、`POST /api/audio/tone`、`GET /api/audio/tap/:id` | 录音/测试音/电平 |
| `GET /api/hardware`、`GET /api/health` | 核状态/健康 |

SSE `/api/events`：`hello` / `profiles`（快照）/ `levels`（电平）/ `apps`（应用表）/ `ambient`（设备·默认设备·设备控制变化）。

### 3.6 GUI 状态（`web/app.js`）

```
state = { profiles, physical:{inputs,outputs}, apps, selectedId,
          connected, hardware, sysAudio, recordings, levels, addTab }
+ 会话级： userRemoved / autoEdgeRemoved     // 用户删除过的自动节点/连线（不再自动恢复）
           autoNodes / autoEdges             // 本会话自动创建的节点/连线（可自动隐藏）
           flowEls / meterTargets            // 连线动画与电平目标
```

## 4. 关键数据流

**图编译**：GUI/CLI 改图 → engine 校验+持久化 → `profiles` 事件 → AudioCore.scheduleSync(150ms 去抖)
→ `_syncGraphInner`：解析应用 PID → 对比 need/have 增停端点 → 送音开关（`_manageDefaultInput`：
存在"正在录音的应用"入边 → 默认输入切环回；否则恢复/冷启动从 meta 补恢复）→ `mix.set` 原子换图。

**状态事件**：HAL 属性监听（进程列表/设备列表/默认设备/每设备音量·静音）
→ `ambientSweep` 差分（签名含录音来源与音量值）→ 核事件 → AudioCore 翻译
（`this.devices/defaults/appList` 缓存回填）→ SSE → GUI 节流 500ms 刷新。

**录音归因链**：`kAudioProcessPropertyIsRunningInput`('piri') + `Devices`(input scope,'pdv#')
→ `inputDeviceInfo[{id,name,channels,rate}]` → processes.changed → /api/apps → GUI 红色录音连线/端口数。

## 5. UI 设计

### 5.1 原则

- **自由画布 + 三泳道**：播放应用/输入设备 x=36（左）、录音应用 x=390（中，恰在信号流向上：左设备→中送音→右输出）、输出设备 x=780（右）；同泳道水平带内向下堆叠防重叠；坐标持久化在节点上。
- **端口即声道**：每节点按真实通道数展开端口（输入设备=声卡输入通道，录音应用=来源声卡通道，播放应用=输出去向通道）；连线=端口→端口。
- **三类连线**（视觉/语义严格区分）：

| 连线 | 颜色/线型 | 来源 | 交互 |
|---|---|---|---|
| 配置边（图的一部分） | 蓝 实线 | profile.edges | 点击断开 |
| 应用原声 vsys | 红 实线（灰=静音） | 状态推导：播放中应用→系统默认输出 | 点击切换原声静音（或节点静音联动变灰） |
| 系统录音链路 live | 红 实线（灰=声卡已静音） | 状态推导：输入设备⇢正在录音的应用，按来源通道数逐声道 | 点击静音/恢复**声卡输入**（对该设备全部录音生效） |

- **自动 vs 手动节点**：自动显示的节点（活动驱动）灰虚线边框、活动停止立即移除；手动添加自动打 `pinned`（实线边框、永不移除）。
- 动画：电平低通平滑→相位按帧推进（速度连续），同组声道 `syncKey` 共享相位（左右严格同步），录音线恒流动，停止原地淡出。

### 5.2 UI Tree

```
body
└── #app
    ├── header#topbar
    │   ├── .brand（logo + wavway）
    │   ├── nav#profile-tabs            // role=tablist；.prf-pill：状态点+名称+节点数
    │   │                               //   点击切换 / 双击重命名
    │   ├── button#new-profile（＋）
    │   ├── .spacer
    │   ├── #profile-actions            // 测试音 / 启用开关 / 删除 Profile
    │   └── .topbar-status
    │       ├── #conn-line  .dot + 文本   // daemon 连接状态
    │       └── #hw-line    .dot + 文本   // 实时核 / 采集/播放端点数
    └── main#main
        └── #canvas-scroll
            └── #field                   // position:relative 画布
                ├── svg#flow-svg         // 三类连线（贝塞尔 + glow + 流动圆点 + hit 命中区）
                ├── .card.kind-input     // 输入设备源卡：出端口 / 头 / 系统输入音量·静音 / 单声道 / L/R 电平
                ├── .card.kind-application  // 应用源卡：入端口(录音时,通道=来源) / 出端口 /
                │                        //   头(名称+REC徽标) / 内部音量·静音(联动原声) / L/R 电平
                ├── .card.kind-system    // 系统音频源卡
                ├── .pnode.kind-mixer|filter|virtual|recorder   // 处理节点：
                │                        //   入/出端口 / 头 / 子标题(N入/N出) / 类型控件 / 增益 / 电平
                │                        //   recorder: 录音按钮+计时
                ├── .card.kind-device    // 输出设备卡：入端口(+capture 出端口) / 头 /
                │                        //   系统输出音量·静音（双向设备再加"采集"输入行）/ 电平
                └── .canvas-empty        // 空画布引导
        └── button.fab（＋ 添加节点）
浮层：
├── #popover-layer > .popover            // 添加节点：标题+搜索(三页签统一)+页签(设备/应用/插件)
│                                        //   + .pop-body(固定高度,列表/已添加标记)；新建 Profile 模板
├── #modal-layer > .modal                // 危险操作确认（删除 Profile）
├── #toast-layer > .toast                // 操作反馈（成功/错误,可关闭,最多3条）
└── #flow-tip                            // 连线 hover 浮动标签
```

### 5.3 主要交互

- **连线**：端口点击-点击（sticky）或拖拽；兼容端口高亮；Esc 取消。
- **节点**：header 拖拽移动（PATCH 坐标）；双击标题重命名（应用除外）；×移除。
- **设备控制**：设备卡音量条=系统音量（去抖写+乐观更新+事件回读校准），静音=系统静音。
- **自动生命周期**（autoLoadTick 5s + SSE ambient 即时）：活动应用/被录音设备自动上画布并接送音连线；停止立即移除；用户连线即"采纳"（永不自动移除）。
- **meters**：`levels` SSE → meterTargets → rAF+interval 双驱动；-60..0 dBFS 刻度、峰值保持、静默 3s 自停。

## 6. 权限模型（macOS TCC）

| 权限 | 用途 | 获取 |
|---|---|---|
| 麦克风 (`kTCCServiceMicrophone`) | 设备采集、CLI capture | `ww-audio request-av`（daemon 必须从 Terminal.app 启动，权限归责宿主） |
| 屏幕与系统音频录制 (`kTCCServiceAudioCapture`) | Process Tap | `ww-audio tap-permission` |
| 输入静音（设备级） | 录音连线点击 | 无需额外权限（`kAudioDevicePropertyMute`） |

注意：无麦克风权限的进程拿到的输入流是**数字静音**而非报错（macOS 行为）——排查录音无声先查 TCC。

## 7. 测试结构

`npm test`（57 个）：`core`（模型/引擎/迁移/pinned）、`dsp`（真实二进制 graph-selftest 验证混音/滤波/静音语义）、`api`（REST 语义）、`cli`（命令行+graph）、`hardware`（fake 核协议密闭测试：端点编译/送音/默认输入切换/设备控制/静音联动）、`sysroute`（系统音频编排）。
`test/fixtures/fake-audio-helper.mjs` 完整模拟核协议 v2（meters 传播、录音 WAV、设备控制状态），保证无 CoreAudio 环境可测。
