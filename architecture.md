# sonicanvas 架构

> 基于 v1.1.0 代码整理（2026-09；控制面已由 Node 全量重构为原生 Swift——文中 `model.js`/`engine.js` 等历史文件名已同步替换为 SonicanvasKit 对应模块）。快速上手见 [README](README.zh.md)，开发实录见 [docs/audio-dev.md](docs/audio-dev.md)。

> Windows 平台采用自有虚拟声卡驱动，迁移已启动。设计见 [Windows 迁移方案](docs/windows-migration-plan.zh.md)，已实现内容与验证边界见 [Windows 开发入口](windows/README.md)。

## 1. 总览

```
┌────────────────────────┐   ┌──────────────────────┐
│  Web GUI (vanilla JS)  │   │  sonicanvas CLI (Swift)  │
│  web/index.html        │   │  native/control/…/sonicanvas │
│  web/app.js + style.css│   │  （serve 在本进程内跑 daemon）  │
└──────────┬─────────────┘   └──────────┬───────────┘
      REST {ok,data} + SSE       REST（统一解包信封）
           └───────────┬────────────┘
                ┌──────▼───────────────────────────────┐
                │  原生控制面 sonicanvasd（Swift）        │
                │  native/control/Sources/SonicanvasKit │
                │  · HTTP/SSE 服务器 + 静态文件（POSIX）  │
                │  · RoutingEngine：Profile 图 CRUD/    │
                │    校验/持久化（纯控制面，无 DSP）      │
                │  · AudioCore：常驻核客户端/单一编译器   │
                │  · AutoLife：自动节点生命周期（服务端） │
                │  · Physical：设备/应用表（核内优先）    │
                │  （自 Node 控制面全量移植；Engine 与    │
                │    AudioCore 共享一把递归锁 —— Node     │
                │    单线程事件循环的等价物，无锁序死锁）  │
                └────────┬──────────────────────────────┘
              JSON 行协议 (stdin/stdout, 请求-响应 + 事件)
                ┌──────▼───────────────────────────────┐
                │  sc-audio core（Swift 常驻核）          │
                │  native/sc-audio.swift                │
                │  · 采集：Process Tap / 设备 capture    │
                │    （设备按原生采样率开流，重采样到 48k 图）│
                │  · 混音：节点图拓扑执行（10ms 或设备钟） │
                │  · DSP：gain / RBJ biquad / mixer      │
                │    输入增益与全输入求和 / 单声道         │
                │  · 输出：HALOutput 播放 · WAV 录音     │
                │  · 巡检：进程/设备/默认设备/音量 差分事件 │
                └───────────────────────────────────────┘
```

音频样本**全程不离开 Swift 核**（tap/capture IOProc → FrameRing → 混音线程/主输出 IOProc → 播放/录音）；控制面与 GUI 零 DSP，浏览器只做图编辑与电平显示。

**实时路径契约**（2026-08 审计整改后的不变量）：

- **时钟漂移伺服**：整图由主输出设备钟拉动；每个源（推流端重采样比）与每个非主输出（取流端微重采样）按 ring 水位回中（250ms 环 / 100ms 目标水位 / ±200ppm，watchLoop 每 100ms 调整）——晶振差被纠正而非只被统计。
- **渲染回调零分配**：`driveMix` 内无堆分配、无字典、无 CoW（节点缓冲 parseGraph 预分配、上游经节点引用直读、录音扇出走预建索引）；电平累计走节点固定槽 + os_unfair_lock（优先级捐赠），`meterSnapshot` 不持渲染锁。
- **DSP 状态连续**：mix.set 按节点键采纳旧 BiquadState 与平滑增益；gain / inputGains / muted 全部逐块线性斜坡（≈10ms），无 zipper noise / 静音咔哒。插件实例四格式身份串统一经 `pluginIdentity()` 生成（跨 mix.set 采纳复用有回归测试把守）。
- **录音抗崩溃**：WAV 头长度每次落盘块回填；断管 / shutdown / SIGTERM 全部路径先 salvage（排空 + 回填 + fsync）再退。
- **插件断路器**：核 30s 内连续快速崩溃且图含插件 → 后续编译降级直通（`core.plugin` 不下发）先恢复音频；用户改动插件集合自动解除重试。
- **HAL 驱动锁序**：IO 路径只取 `gIO_Mutex`（控制路径在 `gState_Mutex` 下构建 CF 对象与持久化，绝不阻塞 IO）；通道数与采样率均走「暂存 → PerformDeviceConfigurationChange 提交」，采样率变更对全部设备一起请求；共享虚拟时钟在活跃设备 0→1 时重锚。

## 2. 目录与模块

```
sonicanvas/
├── native/sc-audio.swift      # Swift CoreAudio 助手（约 3800 行，两种角色）
│   ├── 一次性 CLI：list / processes / default[-input] / request-av /
│   │   tap-permission / perm-status（无弹窗状态查询）/ graph-selftest /
│   │   plugin-scan / plugin-probe（多格式目录扫描与单插件探测）/ capture / play
│   │   （调试用，与核协议能力重叠）
│   └── 常驻核 `core`：JSON 行协议，全部实时音频与系统状态查询
├── native/plugin_host.swift   # 多格式公共层：GraphPluginInstance 协议（交错进出统一签名）+
│                              #   PluginInstanceCache（格式身份采纳复用）+ 扫描聚合
├── native/clap_host.swift     # CLAP 宿主：库缓存/参数事件/平面缓冲/端口布局（端口数≠声道数）；
│                              #   MIT 头 vendor 于 native/clap/
├── native/au_host.swift       # AUv2 宿主：AudioToolbox 零依赖；SetRenderCallback 供输入 +
│                              #   AudioUnitRender；参数 Get/SetParameter；通道配置选优
├── native/lv2_host.swift      # LV2 宿主：Swift 直定义 ABI 结构（无 vendor 头）+ Turtle 子集
│                              #   manifest 解析 + urid/options/worker features + 控制端口参数
├── native/clap/               # CLAP 1.2.3 C 头文件（MIT；module.modulemap → import CLAP）
├── native/virtual-audio.c     # SonicanvasVirtualAudio HAL 驱动（AudioServerPlugIn，方案 A 重构）：
│                              #   单 bundle 运行时 N 设备（≤16）× 任意通道（≤64）、自定义属性 'wvcg'
│                              #   控制（add/remove/update）、配置持久化 coreaudiod storage、
│                              #   通道数变更走 RequestDeviceConfigurationChange；构建 scripts/build-driver.sh；
│                              #   真机校准的四条硬经验 —— ① 自定义属性必须经插件对象的
│                              #   kAudioObjectPropertyCustomPropertyInfoList('cust') 声明数据类型
│                              #   （CFPropertyList）HAL 才会跨 XPC 序列化；② 流必须实现
│                              #   Available(Virtual|Physical)Formats('sfma'/'pfta')，缺失即设备
│                              #   构造中断；③ 设备音量控件 class='vlme'(Volume)/base='levl'(Level)
│                              #   —— 泛 Level 类 HAL 不聚合进设备 VolumeScalar；④ 设备重配置/
│                              #   删除前先静默停端点（quiesceDevice），带活跃 IOProc 重配会卡死
│                              #   HAL 客户端侧锁。另：无 TCC 麦克风权限的进程开输入流会数字静音
│                              #   且偶发 HAL 锁死 —— 端到端音频验证需在有授权的宿主（终端）跑
├── native/sonicanvas-app.swift    # Sonicanvas.app 壳（AppKit+WKWebView，约 700 行）：
│                              #   拉起内嵌原生 sonicanvasd（端口复用探测 / spawn 时传
│                              #   SONICANVAS_APP_VERSION=Info.plist 版本，daemon 健康检查
│                              #   与设置页据此显示版本）/ 加载 GUI / 原生菜单栏
│                              #   （Profile 切换·新建、偏好、缩放、⌘N）/ WKWebView 消息桥
│                              #   （sonicanvasShell：TCC 授权代请求、菜单命令下发）；
│                              #   自管道模式捕获 SIGTERM/SIGHUP 走正常退出流程
├── native/control/           # 原生控制面（SPM 包，取代 src/ 的 Node 控制面）
│   ├── Package.swift         # targets：SonicanvasKit（库）/ sonicanvasd（daemon）/
│   │                         #   sonicanvas（CLI）/ sonicanvas-tests（自研回归运行器）
│   └── Sources/SonicanvasKit/
│       ├── JSONValue.swift   # 动态 JSON（核协议/REST 信封/wire 格式逐字段兼容）
│       ├── Model.swift       # 数据模型 v3/v4：createNode/Edge、端口数、Block 端口推导
│       ├── Engine.swift      # RoutingEngine：图事实源 + 校验 + 单一生效 Profile +
│       │                     #   undo/redo（快照式 600ms 合并）+ 偏好 + Block 库 + 事件
│       ├── Store.swift       # config.json 原子读写（tmp+fsync+rename；损坏备份报错）
│       ├── AudioCore.swift   # 常驻核客户端：compileGraph 单一编译器、端点并发同步、
│       │                     #   meters 回填、插件断路器、WebKit GPU/helper 应用归并
│       ├── AutoLife.swift    # 自动节点生命周期（服务端裁决；400ms 合并 + 5s 例行）
│       ├── Soundcards.swift  # 声卡节点 uid/通道归一化 + 按 uid 删节点
│       ├── Placement.swift   # 画布落位纯几何（与 web/lib/place.js 同算法）
│       ├── Physical.swift    # 设备/应用表映射 + .app 包解析（CFBundleExecutable）
│       ├── PluginCatalog.swift # 插件目录服务（plugin-scan 子进程、TTL 缓存、
│       │                     #   SONICANVAS_PLUGIN_SCAN_JSON 密闭注入钩子）
│       ├── Perms.swift       # TCC 查询/请求（一次性 helper + TCC.db mtime 监视）
│       ├── AppIcons.swift    # 应用图标提取（iconutil/qlmanage + 落盘缓存）
│       ├── Driver.swift      # 随包 HAL 驱动自动安装（sha256 比对 + osascript 授权）
│       ├── HttpServer.swift  # POSIX HTTP/1.1 + SSE（每连接一线程；Origin 白名单）
│       ├── ApiServer.swift   # REST 路由（{ok,data} 信封）+ sysroute 编排 + 删除保护
│       └── Daemon.swift      # startDaemon 启动编排（驱动安装/首启种子/AutoLife/SSE 接线）
│   └── Tests/                # 91 项密闭回归（自研断言运行器，CLT 无 XCTest 也能跑）
├── web/                  # GUI（无构建步骤，vanilla ES Module）
│   ├── index.html        # 骨架：topbar + main + 四个浮层（含 onboarding）
│   ├── app.js            # 状态、渲染、画布连线（红/绿对象化）、meters 策略、
│   │                     #   Profile 胶囊下拉、权限授权引导（onboarding）、
│   │                     #   主题（dark/light/auto）与语言（zh/en）偏好；
│   │                     #   renderMain = NodePool retained 化（卡片按 node.id 键控
│   │                     #   HTML 串比对，未变化的卡片跨渲染保留 —— SSE 高频刷新
│   │                     #   不再整块重建：悬停/拖拽状态、电平动画相位、滚动位置
│   │                     #   天然保留）；⌘Z/⇧⌘Z 撤销重做走服务端命令栈；
│   │                     #   ⌘K 命令面板（全动作模糊搜索+键盘导航）与 F 专注模式
│   │                     #   （隐藏全部界面元素，画布独占）
│   ├── i18n.js           # zh/en 双语词典 + t() 取值（{xxx} 插值，缺失回退 zh→key）
│   ├── lib/              # 无 DOM 依赖的纯逻辑模块（依赖经参数/live-binding 注入）
│   │   ├── dom/net/icons # $/$$/esc、api 信封、图标常量
│   │   ├── zoom.js       # 缩放状态与指针锚定算法（live binding + 重绘回调注入）
│   │   └── place.js      # 落位纯几何（NODE_GAP/重叠判定/findFreeSpot/尺寸估计）——
│   │                     #   GUI 与服务端 Placement.swift 共用的单一来源
│   └── style.css         # 设计 token（:root dark / [data-theme=light] 整组覆盖）+ 组件样式
├── bin/sc-audio          # 音频核 swiftc -O 产物（npm run build:native）
├── bin/sonicanvasd       # 原生控制面 daemon（npm run build:control）
├── bin/sonicanvas        # CLI（npm run build:control；serve 本进程跑 daemon）
├── scripts/
│   ├── build-dmg.sh      # 打包 Sonicanvas.app → DMG（npm run build:dmg）
│   ├── build-driver.sh   # 编译 HAL 虚拟声卡驱动 bundle
│   ├── gui-test.mjs      # GUI 回归（密闭 daemon + Playwright 无头）
│   └── make-icon.swift   # CoreGraphics 渲染应用图标 1024 PNG → icns
└── test/                 # node --test：i18n（zh/en 键对称 + app.js 用键可解析）
    └── fixtures/fake-audio-helper.mjs  # 密闭测试桩：模拟核协议（Swift 套件与 GUI 回归共用）
```

### 模块职责边界

| 模块 | 负责 | 明确不做 |
|---|---|---|
| `Model.swift` | 数据形状与不变量（端口数、mixer 单输出、声道上限） | 任何 I/O |
| `Engine.swift` | 图的事实源、校验、生效 Profile、持久化触发、事件 | DSP、CoreAudio |
| `AutoLife.swift` | auto 节点的增删裁决（采纳/回收/用户删除记忆） | 图校验、DSP |
| `AudioCore.swift` | 图→核协议编译（compileGraph 单一编译器）、核生命周期监督、事件翻译 | 图校验、存储 |
| `sc-audio core` | 全部实时音频、HAL 状态查询与事件 | 路由语义（按收到的图执行） |
| `web/app.js` | 图编辑 UI、两类连线渲染、电平策略、启用开关、主题/语言偏好 | 路由语义、自动节点裁决（只发起 API） |
| `web/i18n.js` | 全部 GUI 文案（zh/en），用户视角措辞（「默认输出」等） | 业务逻辑 |

## 3. 数据结构

### 3.1 持久化：`$SONICANVAS_HOME/config.json`（终端默认 `~/.sonicanvas`；.app 为 `~/Library/Application Support/sonicanvas`，首启自动从旧位置迁移一次。v4：只加载当前版本，旧版本直接拒绝；meta 字段白名单 RoutingEngine.META_KEYS，跨模块写经 setMeta/deleteMeta）

```jsonc
{
  "version": 3,
  "profiles": [ /* Profile[]，见下 */ ],
  "meta": {
    "activeProfileId": "prf_xxx",       // 全局唯一生效的 Profile（null=全部停止生效）
    "systemAudioActive": true,          // sysroute 是否已切系统输出到环回
    "systemAudioPrev": { "id": 137, "name": "..." },   // 切换前的原输出
  }
}
```

### 3.2 Profile / Node / Edge（`Model.swift`）

```
Profile { id, name, nodes: Node[], edges: Edge[], createdAt, updatedAt }
Node    { id: "nd_*", type, kind, ref, channels, inChannels, params, x, y, createdAt }
Edge    { id: "ed_*", from: {node, ch}, to: {node, ch}, muted? }   // 声道级，ch 从 0 起
```

**Node 按 `type` 分四类（决定端口方向）：source / processor / output / soundcard，按 `kind` 分 14 种（决定语义）：**

| type | kind | 端口 | ref / 关键 params |
|---|---|---|---|
| source | `input` | channels 出 | `ref = {id:"hw_*_in", name}`；**无电平条**；音量/静音=系统输入控制 |
| source | `application` | channels 出 + 录音时 inChannels 入 | `ref = {id:"app:名", name, muteOriginal, pid}`（音量=内部增益） |
| source | `system` | 2 出 | 指向环回输入（sysroute 自动建） |
| source | `midi` | 1 个 MIDI 出（无音频口） | CoreMIDI 输入设备：`ref={id:设备id, name}`；`virtual` 键盘（ref.id=keyboard，音符经 /api/midi/keys 注入） |
| processor | `mixer` | inChannels 入 / **恒 1 出** | `params.inputGains[]` 每输入端口一条音量；全部输入**求和**到单输出 |
| processor | `filter` | in 入 / channels 出 | `params.filterType: gain\|lowpass\|highpass, freq` |
| source | `tone` | 2 出 / 无入 | 信号发生器（常驻测试音）：`params {freq(20..20k 对数), amp(0..1), on}`；on=true 编译为 `tone.start` 端点 + source 节点（与临时注入同机制），off=空端点静音待命（接线保留）；freq/amp 变更经端点重启生效（toneChanged） |
| processor | `recorder` | in 入 / 无出 | 录制输入总线为 WAV |
| processor | `plugin` | inChannels 入 / channels 出 | `ref = {format:'clap'\|'au'\|'lv2', id, path?, pluginId, name, vendor}`（AU 身份=组件三元组无 path；format 缺省 clap 兼容存量）；`params.pluginParams {id→value}`（缺省=插件工厂默认）；同插件可多实例 |
| source | `seq` | 无音频端口 / 1 个 MIDI 出 | 步进音序器（v14）：`params {steps: 16×{on,note}, bpm 30–300, division 1/2/4(每拍步数), gate 0.05–1, playing}`；音频时钟驱动，走既有 MIDI 路由 |
| processor | `block` | 端口从定义推导 | 自定义 Block（v14）：`node.block` 内嵌子图定义副本（`{name,nodes,edges,inputs,outputs,midiIns}`）；编译期展开，核无感知；v1 不透出内部参数，编辑=解散重存 |
| output | `device` | channels 入 | `ref` 指输出侧；音量/静音=系统输出控制 |
| output | `midiout` | 1 个 MIDI 入（无音频口） | CoreMIDI 目的地：`ref={id:设备id}`；`virtual` = sonicanvas 虚拟 MIDI 输出（软音源直连） |
| soundcard | `soundcard` | channels 入 + channels 出 | 虚拟双向设备合一节点：入=播放侧（output.start 扇出）/ 出=采集侧（capture.start 拉流）；`ref={id:hw_<slug>, name, uid?, virtual:true}`（sonicanvas 管理的卡带稳定 uid）；音量=系统输出侧；两侧独立电平条；managed 卡卡上可改通道数/删设备 |

**v3 关键变化**：
- 双向设备（BlackHole 等）拆为 **input + device 两个节点**（不同 ref，各自唯一）；`virtual` 处理节点与 `device.params.capture` 已移除。
  **v13 起：虚拟双向设备（transport=virtual 且双向）归一为单个 soundcard 节点**（Soundcards.swift 在设备表就绪/变化时合并拆分节点）。
- `params.origin: manual|auto`：auto 节点由 AutoLife 管理；用户在其上连线即「采纳」（engine.addEdge 置 `pinned`）。
- 同 ref（设备 id / 应用名）在 profile 内**唯一**——多客户端并发不会重复建节点。
- `edge.muted`：点击绿线静音；编译期跳过（等效音量归零），不参与环判定。
- **两种线（v14 定案：一切皆音频/MIDI）**：音频（绿，端口→端口）/ MIDI（青，`edge.midi`，
  MIDI 端口→MIDI 端口）。同一 edges 数组 + 标志位，连线交互/渲染/静音删除一条管线。
  （设计稿曾有第三种「调制线」，实测后按用户定案移除 —— 见 docs/design-v14-blocks.md。）

**不变量**：端口越界/自连/成环被 engine 拒绝；`inChannels` PATCH 自动 `pruneEdges`；mixer `channels` 恒 1（PATCH 被拒绝）。

### 3.3 核协议（`sc-audio core`，stdin/stdout JSON 行）

请求（带 `id`，响应 `{id, ok, result|error}`）：

| 方法 | 参数 | 说明 |
|---|---|---|
| `core.hello` | — | pid/version/rate/devices 全量/defaults |
| `core.processes` | — | HAL 客户端进程表（归因数据，核内查询零 spawn） |
| `core.devices` | — | 设备全量（占用/默认/音量/静音标志） |
| `core.perms` / `core.shutdown` | — | TCC 状态进程内查询（授权引导零子进程）/ 请求核优雅退出 |
| `tap.start` | key,pid,mute | 进程 tap（mute=静音原声；需 System Audio Recording 权限） |
| `capture.start` | key,hwId,channels | 设备输入采集 |
| `tone.start` / `source.stop` | | 测试音 / 停端点 |
| `output.start` / `output.stop` | key,hwId,channels | 播放端点 |
| `player.start` | key,file,loop? | 文件播放端点（player 节点；播完发 `player.ended` 事件） |
| `midi.devices` / `midi.list` | — | CoreMIDI 源/目的地表 |
| `midi.note` | key,note,on? | MIDI 音符注入（虚拟键盘 → seq/midi 图） |
| `plugin.gui.open` / `plugin.gui.close` / `plugin.param` | key,… | 第三方插件编辑器窗口开关；插件参数变化上报（核→GUI） |
| `mix.set` | nodes+edges | **原子替换**执行图（见 3.4） |
| `record.start` / `record.stop` | key,file,channels | 核内录音→WAV（**流式写盘**：启动即建文件+占位头，音频线程只入小缓冲、writer 队列异步转 Int16 落盘，停止回填 RIFF/data 长度；创建失败启动即报错；无时长上限） |
| `device.control` | hwId,scope,volume?,mute? | 系统设备音量/静音统一入口（scope=input 的 mute = 声卡输入静音） |
| `va.list` | — | SonicanvasVirtualAudio 驱动设备表（驱动不在 → error） |
| `va.create` | name,channels | 建卡（uid 核内生成；等 HAL 出现设备后返回 {uid,id,channels}；失败自动回收） |
| `va.update` | uid,channels?,name? | 改通道数/名字（通道变更等 HAL 重配置完成才返回） |
| `va.remove` | uid | 删卡（等设备消失） |

事件（`{event, data}` 主动推送）：

| 事件 | 触发 | data |
|---|---|---|
| `meters` | 每 ~100ms | `{sources:{key:{rms,ch[]}}, devices:{key:{device:{rms,ch}, output:{rms,ch}}}}`（ch=每通道 RMS） |
| `processes.changed` | 进程表签名变化（含 inputDevices） | `{processes:[…]}` |
| `devices.changed` | 设备列表/音量/静音签名变化 | `{devices:[…全量…]}` |
| `defaults.changed` | 系统默认输入/输出变化 | `{input, output}` |
| `source.ended` | tap 的进程退出 | `{key, pid, reason}` |
| `source.stalled` | 源端点长时间无数据 | `{key, pid, idleSec}` |
| `player.ended` | 播放器文件播完 | `{key}` |
| `log` | 端点起停 | `{msg}` |

### 3.4 执行图 `mix.set`（核内数据结构）

```
nodes: [{ key, kind: source|mixer|filter|plugin|seq|player|sink|recorder,
          channels, inChannels, gain, muted, mono?,
          inputGains?: [Float],   // mixer：每输入端口音量（求和时应用）
          source?,                // source 节点拉取的核端流 key
          target?,                // sink 节点推送的核端输出 key（"hw:<id>"）
          filter?{type,freq},
          seq?{bpm,division,gate,playing,steps: [[on,note]…]},  // v14 音序器（SeqState 引用采纳）
          seqTargets?: [nodeKey], seqOuts?: [id] }]   // SEQ 路由（parseGraph 解析为实例引用，驱动零查表）
edges: [{ from:{node,ch}, to:{node,ch} }]
```
Block 在 `compileGraph` 前经 `expandBlocks()` 纯数据展开（内部节点 `blockId/internalId`
命名空间化、外部线按端口映射改接）—— 核对 Block 完全无感知；Block 卡电平 = 内部
喂出口节点电平（编译记别名、`_pushLevels` 合并）。

核侧 `MixNode`（含预算的 RBJ 系数/每声道 biquad 状态/inputGains）、`MixGraph`（DFS 拓扑序）。
执行：主输出端点的 **IOProc 设备钟驱动** `driveMix(frames)`（无输出时 10ms 兜底线程）：
SEQ 步进（音频时钟；note-on/off 经乐器实例队列 + CoreMIDI 直发；停走/换图有 note-off
扫尾）→ 连线求和（多线进同口=混音；mixer 额外**全部输入声道求和**到输出总线，按
inputGains 加权）→ 节点处理（gain/biquad）→ 终端扇出（硬件 ring / 录音累加）→
meters 累计（含 `seq:{step,playing}` 播放位置）。
**应用输入连线（送音）已禁用**：macOS 无进程音频注入 API，喂录音应用只能经环回虚拟设备中转（与直连语义不符）——引擎拒绝指向应用节点的边并提示；遗留送音边在加载时清理。

### 3.5 REST 与 SSE（`ApiServer.swift`，统一 `{ok,data}` 信封）

| 路由 | 说明 |
|---|---|
| `GET/POST/PATCH/DELETE /api/profiles[/:id][/nodes|/edges]` | 图 CRUD（POST/PATCH profile 支持 `{active}` 生效切换——GUI 新建即传 active:true 切换到新配置；PATCH edge 支持 `{muted}`） |
| `POST /api/profiles/:id/activate` | 激活（等价 PATCH {active:true}） |
| `POST /api/profiles/import` | Profile JSON 导入（ID 全部重生成，不与现有冲突） |
| `GET /api/physical?refresh=1` | 设备表（refresh 走核内 `core.devices`；无核=空表） |
| `GET /api/plugins?refresh=1` | CLAP 插件目录（子进程扫描缓存：描述符/端口/参数/延迟；refresh 重扫） |
| `GET /api/apps` | 应用表（核缓存≤3s；无核=空表） |
| `POST /api/apps/pick` `{path?}` | 应用选择：无 path 弹原生文件对话框（默认 /Applications）；返回 {name=CFBundleExecutable, path} 或 {canceled} —— 未运行应用上画布 |
| `GET /api/apps/icon` | 应用图标（iconutil/qlmanage + 落盘缓存） |
| `POST /api/player/pick` `{path?}` | 播放器文件选择：无 path 弹文件对话框，返回所选音频文件（player 节点用） |
| `POST /api/devices/control` `{hwId,scope,volume?,mute?}` | 系统音量/静音统一入口（含声卡输入静音） |
| `POST /api/system/default` `{kind,id}` | 切换系统默认输入/输出（设备行「设为默认」，免开系统设置） |
| `GET/POST /api/blocks`、`DELETE /api/blocks/:id`、`GET /api/blocks/:id/export`、`POST /api/blocks/import`、`POST /api/profiles/:id/nodes/:nid/dissolve` | Block 库（v14）：POST=画布多选存块（`{profileId,nodeIds,name}`，端口自动推导）；实例化经 `POST …/nodes {kind:'block', blockId}`（内嵌定义副本）；export/import=`.scblock` JSON（导入端口重推导+重名加序号）；dissolve=解散回画布（⌘Z 可逆）。库随 config.json 持久化（顶层 `blocks`），快照随 profiles SSE 下发 |
| `GET /api/midi`、`POST /api/midi/keys` | MIDI 设备/目的地列表；键盘虚拟弹奏注入 |
| `POST /api/undo`、`POST /api/redo`、SSE `recordings`（record start/stop 广播——前端零轮询：perms/recordings 全事件化） | 画布撤销/重做（⌘Z/⇧⌘Z）：engine 快照式命令栈 —— 用户图变更（节点/连线增删改·移动·参数，REST 路由层 withUndo 捕获）可逆；600ms 同 profile 合并（批删=一步）；AutoLife/服务端编排不入栈；变更失败自动回退快照不消耗历史 |
| `GET/POST /api/vdevices`、`PATCH/DELETE /api/vdevices/:uid` | sonicanvas 虚拟声卡 CRUD：创建（name+channels）成功后**自动把 soundcard 节点加到生效（或唯一）Profile 画布**；PATCH 通道数同步节点端口；DELETE 连带移除全部 Profile 内同 uid 节点 |
| `POST /api/system-audio` `{action: on/off, profileId?}` | sysroute 编排（on+profileId 时自动激活该 Profile）；环回收敛：已有 sonicanvas 虚拟声卡优先 → 无卡但自研驱动在场自动创建「Sonicanvas System Audio」2ch 专用卡（无需 BlackHole）→ 回退传统环回设备 |
| `POST /api/record/start|stop`、`POST /api/audio/tone`、`GET /api/audio/tap/:id` | 录音/测试音/电平（tone·record 仅对生效 Profile；tone 仅 CLI 入口，GUI 按钮已移除） |
| `GET /api/record/status`、`GET /api/record/files`、`POST /api/record/reveal` `{file}` | 录音状态；最近录音：recordings 目录新→旧 20 条（名称/大小/mtime）；reveal 在 Finder 定位（仅目录内 .wav，防路径穿越）—— GUI 录音机节点「最近录音」弹层入口 |
| `GET /api/permissions` | TCC 状态（不弹窗）：`{available, mic, audioCapture}` |
| `POST /api/permissions/request` `{kind}` | 发起授权请求（触发系统弹窗，阻塞至应答，~200s 超时） |
| `POST /api/permissions/open-settings` `{kind}` | 打开系统设置对应隐私面板（白名单深链，供被拒后引导） |
| `GET/PUT /api/preferences` | 用户偏好（布尔白名单 `flowAnim/meters/selfNode/autoOnboard`，`meta.preferences` 随 config.json 持久化，多端同步；PUT 即广播 SSE） |
| `POST /api/log` `{level,message,stack?}`、`GET /api/events/log` | GUI 轻量日志上报（fire-and-forget → daemon stdout/daemon.log）；daemon 事件环形缓冲 |
| `GET /api/hardware`、`GET /api/health` | 核状态（captures 拆分 `pid`/`hwId` 字段）/健康 |

SSE `/api/events`：`hello` / `profiles`（快照含 meta.activeProfileId）/ `levels` / `apps` / `ambient` / `preferences` / `recordings` / `perms` / `event-log` / `source-error`（核侧源/输出端点启动失败 → GUI toast）/ `plugin-status`（插件加载失败降级直通/恢复 → toast + 节点「直通」徽标；`GET /api/hardware` 的 `pluginWarnings` 供晚启动页面补齐）。

### 3.6 GUI 状态（`web/app.js`）

```
state = { profiles, activeId, physical:{inputs,outputs}, apps, selectedId,
          connected, hardware, sysAudio, recordings, levels, addTab }
+ 会话级： flowEls / meterTargets / nodeHtmlCache   // 连线动画、电平目标、NodePool 卡片串缓存
```

自动节点生命周期**不在 GUI**（服务端 AutoLife 裁决，`profiles` SSE 带新图）；GUI 的 ambient 刷新统一为单一 `onAmbientChange()`（节流 500ms）。**撤销/重做是服务端命令栈**（engine 快照式：用户图变更经 withUndo 捕获，600ms 合并；`/api/undo` `/api/redo` → SSE profiles 事件回放，GUI 仅绑定 ⌘Z/⇧⌘Z）。

## 4. 关键数据流

**图编译**：GUI/CLI 改图 → engine 校验+持久化 → `profiles` 事件 → AudioCore.scheduleSync(150ms 去抖)
→ `_syncGraphInner`：`compileGraph()`（**仅生效 Profile**；muted 边跳过；mixer 附 inputGains）→
解析应用 PID → 对比 need/have **并发**增停端点 → `mix.set` 原子换图（`_manageDefaultInput(false)` 仅恢复历史遗留的默认输入占用）。

**自动节点生命周期**：核事件（processes/devices/defaults.changed）+ 5s 例行 → AutoLife.reconcile()（400ms 合并）：
对生效 Profile 计算期望集合（有音频流的节点全部上画布：播放/录音应用、录音来源声卡（含环回）、
播放应用的全部播放去向设备、有播放时的默认输出兜底），缺失则 `addNode({origin:'auto'})`。回收规则：
pinned（手动添加默认置位 / 点击 pin / 连线采纳）与有连线的节点永不回收；活动停止的 auto 节点立即回收；
**未 pin 且无连线的设备/应用节点 60s 宽限后回收并记 dismissed（同一活动期不再复活，活动停止清除记忆）**；
插件节点不参与（只能手动 × 删除）。用户删除的 ref 记入 `engine._userHidden`（60s TTL）。

**状态事件**：HAL 属性监听 → `ambientSweep` 差分 → 核事件 → AudioCore 翻译（devices/defaults/appList 缓存回填）→
SSE → GUI 节流 500ms 刷新。

**录音归因链**：`kAudioProcessPropertyIsRunningInput`('piri') + `Devices`(input scope,'pdv#')
→ `inputDeviceInfo[{id,name,channels,rate}]` → processes.changed → /api/apps → GUI 红色系统连线/端口数。

## 4.5 插件系统（多格式 DSP 节点：CLAP + AU + LV2）

### 选型演进

v11 落地 CLAP（MIT 头 vendor 于 `native/clap/`，纯 C ABI，dlopen 直载）；v12 在同一骨架上补齐
**AU（AUv2）与 LV2** 两种格式 —— 三格式共用 `kind=plugin` 节点、实例缓存与扫描隔离管线，差异收敛在
`GraphPluginInstance` 协议后面（每格式一个宿主文件）。

| 格式 | 状态 | 宿主要点 |
|---|---|---|
| **CLAP** | ✅ v11 | MIT 头 vendor；`clap_entry` → factory → create/init/activate；参数=事件制（音频线程 sample-accurate，无 set_value API）；端口数≠声道数（DPF 坑） |
| **AU (AUv2)** | ✅ v12 | 系统 AudioToolbox 零依赖；身份=组件三元组 `type:subtype:manuf`（4CC，重装稳定）；参数 `AudioUnitGet/SetParameter`（线程安全，最简）；渲染必须走 `SetRenderCallback` 供输入（直接塞 ioData 得 `kAudioUnitErr_NoConnection`，实测 Apple 效果器）；通道配置从 `SupportedNumChannels` 选最优（优先 2/2）；Apple 自带 20+ 效果器零成本可用 |
| **LV2** | ✅ v12 | 无 vendor 头 —— `LV2_Descriptor` 等 ABI 结构以 Swift 直定义（全指针布局与 C 一致）；发现走 manifest.ttl（自研 Turtle 子集解析器，不实例化即可列目录）；宿主 features：urid map/unmap + options（sampleRate/blockLength，**feature data 直接指向 option 数组**、option 为 6 字段 32 字节项 —— 与想当然的包装结构不同，DPF 实测校准）+ worker（schedule_work 入队→宿主线程 work()→回包下拍递送，Dragonfly 加载 IR 必需）；参数=控制端口槽（paramId=端口 index）；atom 端口接清零 8KB、带 designation 的标准端口不进参数表；**macOS 无 LV2 分发约定**（Dragonfly 官方 pkg 不含），测试用包从源码构建 |
| **VST3** | ✅ v12.1 | 无 SDK 链接 —— C++ COM 对象 ABI 上只是「vtable 指针 + 函数指针数组」，按 pluginterfaces 头文件声明顺序 Swift 直调 vtable 槽位（macOS IID 打包 = 4×uint32 各自大端，COM_COMPATIBLE=0 分支）；**macOS 模块必须先调 `bundleEntry()`**（DPF 在此初始化描述符，不调则 getClassInfo 空指针崩溃）；参数经 IEditController（plain↔normalized 换算 → GUI 显示真实值域）+ IParameterChanges 最小宿主实现（vtable 5 槽：count/getData/addData）；ParamID=uint32 与其余格式同键型；Dragonfly VST3 与其 LV2 版输出逐位一致（交叉验证） |
| AUv3 | 不做 | 扩展进程模型，CLI daemon 内不可宿主 |

### 结构（四层，崩溃隔离是主线）

```
GUI 插件 tab ──GET /api/plugins── PluginCatalog（Swift，TTL 缓存/并发去重/90s 看门狗）
                                        │ spawn 子进程（崩溃隔离）
                                        ▼
                   sc-audio plugin-scan（CLAP/LV2 目录文件 + AU 组件枚举）
                   （CLAP/LV2：~/Library/Audio/Plug-Ins/{CLAP,LV2} 等；AU：AudioComponentFindNext 系统枚举）
                                        │ 逐插件 spawn ──▶ plugin-probe（--au t,s,m / --lv2 bundle uri / path.clap）
                                        │ 描述符+端口+参数+延迟 JSON（format 字段区分；LV2 逐 URI 探测不连坐）
（图编译） mix.set kind=plugin ──▶ PluginInstanceCache ──▶ GraphPluginInstance 协议
                        ├─ ClapInstance（dlopen .clap → 事件制参数）
                        ├─ AuInstance（AudioComponentInstanceNew → SetRenderCallback + AudioUnitRender）
                        ├─ Lv2Instance（dlopen bundle 内 .dylib → lv2_descriptor 匹配 URI → 控制端口参数）
                        └─ Vst3Instance（bundleEntry → vtable 槽位直调 + IEditController 参数）
```

- **扫描与探测全部在子进程**：第三方插件初始化崩溃只损失该插件的扫描结果（记 error 字段，GUI 隐藏），
  常驻核与 daemon 不受影响（实测 carla.lv2 系列在第三方宿主内实例化 SIGSEGV——LV2 探测逐 URI spawn，
  一个崩不连坐同 bundle 其他插件）。单探测 20s 超时，整体扫描 90s 看门狗。
- **实例生命周期**（`PluginInstanceCache`）：mix.set 重编译时按**节点键**采纳复用（同格式身份实例不重建——
  滤波器状态/混响尾不中断），参数 diff 投递（CLAP 入队/AU SetParameter/LV2 写端口槽）；退役实例延迟 1s 拆除。
- **线程契约**：实例创建在控制线程；processBlock 只在 driveMix（driveLock 串行）内调用。
  CLAP：参数经 `clap_event_param_value` 事件递送（无 set_value）。AU：全局参数线程安全直设。
  LV2：控制端口 Float32 槽（对齐存储原子），音频线程只读。
- **缓冲布局**：图交错缓冲 ↔ 插件平面缓冲在 `processBlock` 内转换（后增益与 filter 节点同语义）。
  CLAP：`audio_inputs_count` 是**端口数**非声道数（DPF 坑）；AU/LV2：音频端口即单声道通道，按序对齐。
- **加载失败降级**：组件消失/路径不存在/实例化失败 → 节点降级直通（copy + gain）+ warnings；
  GUI 节点卡显示警示图标。
- **乐器插件**（0 音频输入端口）建节点被拒（无 MIDI 源）；GUI 列表隐藏并提示计数。

### 格式开关（偏好）

四个布尔偏好 `pluginClap / pluginAu / pluginLv2 / pluginVst3`（默认全开，PUT /api/preferences，
SSE 多端同步）：关格式 → /api/plugins 响应过滤该格式 + GUI 插件 tab 分组隐藏 + 设置弹层开关可视化。

### 数据面

```
Node { kind: 'plugin', ref: { format: 'clap'|'au'|'lv2'|'vst3', id: '<fmt>:<path>#<pluginId>' | 'au:<t>:<s>:<m>',
       path, pluginId, name, vendor, version },   // AU 无 path（身份=组件三元组）
       channels, inChannels, params: { ..., pluginParams: { '<paramId>': number } } }  // 缺省=工厂默认
mix.set node: { kind: 'plugin', plugin: {format, path, id}, pluginParams, channels, inChannels, gain, muted }
```

format 缺省 = clap（v11 存量图兼容，控制面与核内同规则）。同一插件可放多个节点；参数 PATCH 合并语义。

### GUI

- **插件 tab 五组**：内置（mixer/滤波器/录音机）+ 「AU 插件（系统）」+ 「CLAP 插件（第三方）」+ 「LV2 插件（第三方）」
  + 「VST3 插件（第三方）」（名称/厂商/端口/参数数，搜索过滤组级隐藏，重扫描按钮；乐器隐藏 + 计数提示；
  空态给安装指引；偏好关闭的格式整组隐藏）。
- **插件节点卡**：`kind-plugin` 紫色系；头部=插件名（可重命名），通道数看端口端点；参数按钮 + 音量行（后增益）；
  参数缺失警示角标（格式感知匹配：format+path+pluginId）。
- **参数面板**（popover）：每参数一条滑杆（min..max，STEPPED 取整），当前值 = pluginParams 覆盖 ?? 扫描默认；
  去抖 200ms PATCH。

### 测试

Swift 密闭套件（CoreTests/ApiTests）：模型（端口元数据/四格式身份/AU 免 path/乐器拒绝/参数过滤/⌘D 副本 pluginId 归一）、
引擎（多实例/参数合并校验）、PluginCatalog（假 helper 子进程扫描/缓存/find）、REST（/api/plugins + 建/改节点）。
GUI 回归（gui-test）注入假目录断言：AU/CLAP/LV2/VST3 分组头/添加上画布/参数滑杆 PATCH 落库/乐器隐藏。
真实 DSP：`graph-selftest` 带 plugin 节点跑 tone→插件→sink 的 RMS 验证 —— CLAP（Dragonfly 混响 dry/wet）、
AU（AULowpass 截止 200Hz 衰减过半，系统自带恒可跑）、LV2（Dragonfly 混响 dry_level 端口，未装则跳过）、
VST3（Dragonfly 混响 dry_level 经 IParameterChanges，未装则跳过）+ 偏好格式过滤用例。

## 5. UI 设计

### 5.1 原则（设置弹层 v12.2 重设计：分 tab + 权限引导独立）

- **设置弹层三分 tab**（通用 / 插件 / 关于，`.st-tabs` 分段控件复用 seg 视觉）：通用=主题+语言+行为开关；
  插件=四格式开关+目录提示；关于=版本/核/服务/日志。头部常驻**权限状态 chip**（缺失=警示可点，就绪=绿标）。
- **权限引导独立弹层**（`#perms-layer`，z 高于设置）：首用时 `permsMissing() && autoOnboard` 自动弹出
  —— 盾牌图标 + 一句话说明 + 授权行 + 「稍后再说」，全部就绪自动收起（轮询检测）；单一目的、少干扰。
  从设置 chip 进入则先关设置（不叠层）。焦点陷阱/Esc 链（权限→设置→画布）与遮罩点击关闭复用通用 `trapFocusIn`。
设置卡定高（min(560px, 视口−40)）—— 切 tab 尺寸不变，内容超出走滚动条。
mic 授权双通道：request-av（AVFoundation）秒拒未落拒时回退 request-permission（CoreAudio 直开输入设备）；
未授权行恒给「授权 + 系统设置」双按钮，秒拒场景 toast 引导直达系统设置。

### 5.1 原则

- **自由画布 + 三泳道**：播放应用/输入设备 x=36（左）、录音应用 x=390（中）、输出设备 x=780（右）；同泳道水平带内向下堆叠防重叠；坐标持久化在节点上（AutoLife 建节点时按泳道摆放）。
- **端口即声道**：每节点按真实通道数展开端口；连线=端口→端口。
- **连线统一显示规则（连线对象化 type + 行为表）**：颜色=类型（绿=用户/红=系统默认流）；虚实=有无音频数据（实线=有流，虚线=待命配置）；深浅=mute（`line-muted`：线 opacity 0.42 + 辉光/圆点压低——节点 params.muted、设备系统静音 inputMuted/outMuted、连线 muted 均触发，`isNodeMuted()`）。

| 连线 | 语义色 | 流判定 | 交互 |
|---|---|---|---|
| 用户音频流 | 绿 | 上游 live（边静音 = 灰） | **点击 = 静音/恢复**；悬停「断开」/选中 Delete 删除 |
| 应用默认输出（vsys） | 红 | 应用正在播放（默认输出关闭 = 灰；未播放 = 端口与连线隐藏） | 点击 = 切换默认输出；端口播放中自动连接，不支持手动 |
| 系统录音链路（live） | 红 | 录音进行中（声卡输入静音 = 灰） | 点击 = 静音/恢复**声卡输入** |

- **应用节点双层**：上层 = 默认输出（系统默认流，开关 + 2 个专属端口——播放中显示，开 = 红 / 关 = 灰，未播放时端口与连线隐藏；自动连线到输出设备不支持手动）；开关即 `ref.muteOriginal` → tap 的 mute 参数；虚线分隔；下层 = sonicanvas 连线（音量/静音/电平/连线端口——**静音只管 sonicanvas 路由副本，与应用正常发声互不关联**）。
- **混音器 = 混音台**：N 个输入端口各一条音量滑条，全部输入求和到唯一输出端口；只有输出侧一条能量条。
- **电平条策略**：按节点类型取测量位置（application/system/mixer/filter=输出总线；recorder/device/input=输入总线）。**输入设备节点也显示能量条**：sonicanvas 采集（图内流）时测采集流；设备被其他进程录音而未采集时，核开**被动 IOProc**（只读、不进图、不与核心采集重复占用）测 RMS，经 meters 事件 `ambient:{hwId:{rms,ch}}` → levels `__ambient` → GUI。**输出设备节点**：sonicanvas 自身驱动 + 正在播放到该设备的画布应用电平（outputDeviceInfo 归因，与红线同源）取最大。电平条与通道挂钩（核上报每通道 RMS，只连左通道时右通道条不动）。
- **应用静音语义（解耦）**：下层静音 = 仅 sonicanvas 路由副本 gain=0；默认输出开关（上层/红线点击）= tap 的 mute 参数（应用自身播放），二者互不关联。
- **自动 vs 手动节点**：auto 节点（服务端 AutoLife 管理）灰虚线边框；用户连线即采纳（实线化、永不移除）；手动添加打 `pinned`。
- 动画：**跟随真实音频流**（`computeLive`：应用在播放/采集端点常驻/上游 live 且未静音）——已激活的流即使数据全 0 也恒流动，应用未播放则其连线静止；电平只调制速度与辉度；同组声道 `syncKey` 共享相位。
- 输入设备节点不提供单声道开关（单声道仅系统音频源保留）。

- **画布占位与多选（v10）**：手动添加经 `placeFree/findFreeSpot` 找空位；拖放落点 `nudgeOverlaps` 沿推离主轴挤开被压节点（`.nudge` 动画 + 持久化）；选择模型 `{nodes,edges}` 集合 —— 点击 / Shift 加选 / 空白左键框选（`#marquee` + `marqueeHits`：节点矩形 + 用户连线 BBox 交叠），Delete 批删、多选整组拖拽。

### 5.2 UI Tree

```
body
└── #app
    ├── header#topbar
    │   ├── .brand（logo + sonicanvas）
    │   ├── .spacer
    │   ├── #profile-actions                // 「启用」开关（仅此一项；测试音按钮已移除）
    │   ├── nav#profile-capsule            // Profile 胶囊下拉（右侧）：当前配置（绿点=启用）+ chevron；
    │   │                                   //   下拉 = 列表（切换/重命名/删除）+ 模板新建；双击名称直接重命名
    │   └── button#settings-btn             // 设置（最右）：权限未齐时齿轮上叠加警示红点
    └── main#main
        └── #canvas-scroll
            └── #field                     // position:relative 画布
                ├── svg#flow-svg           // 两类连线（贝塞尔 + glow + 流动圆点 + hit 命中区）
                ├── .card.kind-input       // 输入设备源卡：出端口 / 头 / 音量行（「系统」徽标，
                │                          //   与系统设置同步）/（无电平条）
                ├── .card.kind-application  // 应用源卡：出端口 / 头(REC徽标) / 上层「默认输出」（喇叭按钮）
                │                          //   喇叭按钮（同音量行样式）+专属端口 / 下层音量行 / L/R 电平（增益前计量）
                ├── .card.kind-system      // 系统音频源卡
                ├── .pnode.kind-mixer|filter|recorder   // 处理节点：
                │                          //   mixer: 每输入端口音量行 + 唯一出端口 + 输出能量条
                │                          //   recorder: 录音按钮+计时
                ├── .card.kind-device      // 输出设备卡：入端口 / 头 / 音量行（「系统」徽标）/ 电平
                ├── .card.kind-soundcard   // 声卡合一卡（虚拟双向设备）：左入端口（播放）/
                │                          //   右出端口（采集）/ 头 /（managed: 通道数 select +
                │                          //   删除设备钮）/ 系统音量行 / 播放·采集双电平条
                ├── #minimap                 // 画布概览（SVG：节点矩形/连线/视口框，点击拖动跳转；
    │                          //   仅当有节点出视野才显示——显隐带死区防边界闪烁；
    │                          //   范围只含节点并集——导航时比例尺稳定）
    └── .canvas-empty          // 空画布引导（一键试听）
浮层：
├── #settings-layer > .settings-card       // 设置 modal：通用（主题 浅色/深色/自动 + 语言 中文/English
│                                          //   —— 分段控件即点即切；连线流动动画/电平条/显示
│                                          //   sonicanvas 自身节点 —— 默认隐藏，画布/添加弹层同步过滤/
│                                          //   启动自动弹引导，localStorage 持久化）+ 权限（逐项状态
│                                          //   徽标 + 授权/系统设置按钮，3s 轮询）+ 关于（版本/服务/日志）
├── #popover-layer > .popover              // 添加：搜索+页签(物理设备/虚拟声卡/应用/插件)——
│                                          //   虚拟声卡页 = 创建表单 + 全部卡行（managed 可行内删）、
│                                          //   设备页仅物理输入/输出；三类风格统一——
│                                          //   设备/应用画布唯一，右侧 固定/已固定（pin/unpin）；
│                                          //   双向设备输出/输入两行独立固定；插件右侧 + 可多个同类；
│                                          //   Profile 管理（列表/重命名/删除/新建）
├── #modal-layer > .modal                  // 危险操作确认（删除 Profile）
├── #toast-layer > .toast                  // 操作反馈（成功/错误,可关闭,最多3条）
└── #flow-tip                              // 连线 hover 浮动标签（用户连线附「断开」按钮；
                                           //   鼠标移入 tip 不隐藏，移出延迟隐藏）
```

### 5.3 主要交互

- **连线**：端口点击-点击（sticky）或拖拽；兼容端口高亮；Esc 取消。点击已有连线 = 静音/恢复 + 选中（绿线 PATCH edge.muted；红线按类型走 muteOriginal / 声卡输入静音）。
- **选中与删除**：点击节点（卡片/头部非交互区）或连线选中（描边高亮，跨 SSE 重渲染保持）；**Delete/Backspace 删除选中项**（节点连带连线；红线为系统默认流不可删，仅提示）；Esc/点击空白取消。输入框与弹层内按键不触发。
- **节点**：header 拖拽移动（PATCH 坐标）；双击标题重命名（应用除外）。**设备/应用节点 = pin 语义**（画布每 ref 唯一）：头部 pin 图标切换常驻——实心 = 已固定，空心 = 未固定（未固定且无连线 → AutoLife 约 60s 宽限后回收，同一活动期不复活；活动停止后清除记忆，下次活动可再现）；手动添加默认带 pin。**插件节点 = × 删除**（可多个同类）。用户删除的 ref 本会话不再自动重建。
- **设备控制**：设备卡音量条=系统音量（⌘ 图标、去抖写+乐观更新+事件回读校准），静音=系统静音。
- **生效**：顶部「生效」开关（全局唯一）；未生效 Profile 画布降饱和、测试音/录音停用。
- **meters**：`levels` SSE → meterTargets（按 METER_BUS 策略）→ rAF+interval 双驱动；-60..0 dBFS 刻度、峰值保持、静默 3s 自停。
- **⌘K 命令面板 / F 专注模式**：全部动作（切 Profile、加节点、系统音频、偏好……）一个面板模糊搜索 + 键盘导航直达；F 隐藏全部界面元素进入画布独占视图（F/Esc 退出）。

## 6. 权限模型（macOS TCC）

| 权限 | 用途 | 获取 |
|---|---|---|
| 麦克风 (`kTCCServiceMicrophone`) | 设备采集 | 授权引导「授权」按钮 → `sc-audio request-av`（daemon 宿主 = Sonicanvas.app / Terminal.app，权限归责宿主） |
| 屏幕与系统音频录制 (`kTCCServiceAudioCapture`) | Process Tap | 授权引导 → `sc-audio tap-permission`（系统设置 → 隐私与安全性 → 屏幕与系统音频录制） |
| 输入静音（设备级） | 红色录音连线点击 | 无需额外权限（`kAudioDevicePropertyMute`） |

- **授权引导（onboarding）**：GUI 启动即查 `GET /api/permissions`（常驻核在线走 `core.perms` 进程内查询零子进程；无核回退一次性 `sc-audio perm-status`：AVFoundation 查麦克风 + TCC SPI preflight 查系统音频录制），缺权限自动弹引导 + **自动授权链**（`autoRequestPerms`）：mic notDetermined → 自动发起标准弹窗，应答落定后 audioCapture 仍 notDetermined → 自动经壳桥/TCC 发起（此前 audioCapture 的弹窗只靠生效图的 tap.start 触发 —— 全新安装演示画布无应用节点时永远不弹）；请求互斥跨 kind 串行（`perms.request`：同 kind 合并，不同 kind 等在途落定，不再错拿他 kind 结果），GUI 侧另一请求在途时点击「授权」给 toast 提示而非无声吞掉。未决项「授权」→ `POST /api/permissions/request`（阻塞至用户应答）；已拒绝项「打开系统设置」→ 白名单深链。**变更推送**：tccd 授权落库会写 TCC.db —— fs.watch/vnode 事件源被 macOS 隐私保护拒绝（实测 EPERM），daemon 以 stat mtime 监视（每 2s 两个纯 syscall），真实变更时核内重查并经 SSE `perms` 事件直达 GUI（红点/chip 零轮询自愈）；设置/引导弹层打开期间另有 3s 轮询兜底。
- **系统音频录制弹窗的三个坑（实测 macOS 15，缺一不可）**：
  1. **Info.plist 必须有 `NSAudioCaptureUsageDescription`**（Xcode 下拉列表里没有的隐藏键，AudioCap README 记载）——缺它 TCC 无法构建弹窗，请求被静默吞掉；
  2. **请求进程必须是有效签名身份**：`kTCCServiceAudioCapture` 的弹窗策略校验请求者（tccd 对裸二进制 helper 记为 `InvalidCode`，直接拒绝弹窗、静默无回应；麦克风服务无此门槛，故 helper 可弹）。因此 .app 内的授权按钮经 **WKWebView 消息桥**（`sonicanvasShell` handler）转由壳进程（com.sonicanvas.app 本体）调用 `TCCAccessRequest`；终端开发模式下 helper 归责 Terminal（有效身份）可直接用 REST；
  3. **tap 必须被消费才活着**：创建后包进 `kAudioAggregateDeviceTapAutoStartKey: true` 私有聚合并启动 IOProc——无消费者的 tap 会被 coreaudiod 当空闲回收，随之触发的检查也不持续。
  壳侧 `shellRequestTapPermission()`：TCCAccessRequest（主路径）+ tap/聚合/IO 兜底触发（600s 轮询 preflight）；GUI 侧 `window.webkit.messageHandlers.sonicanvasShell` 探测，回调 `__shellPermResult`。
- **归责链**：从 .app 启动时 TCC 归责 Sonicanvas.app 本体（Info.plist 的 `NSMicrophoneUsageDescription` 即弹窗文案）；从终端启动时归责终端。壳、node、sc-audio 全部经由「责任进程」链继承，无需逐二进制授权。
- **ad-hoc 签名的代价**：每次重编译二进制 cdhash 变化，TCC 视为新应用、历史授权失效（重新弹窗）。正式分发需 Developer ID 签名保持身份稳定。
- 注意：无麦克风权限的进程拿到的输入流是**数字静音**而非报错（macOS 行为）——排查录音无声先查 TCC。

## 7. 打包分发（Sonicanvas.app / DMG）

`npm run build:dmg`（scripts/build-dmg.sh）：

1. `swiftc -O` 编译音频核 `sc-audio` 与壳 `Sonicanvas`（native/sonicanvas-app.swift，AppKit+WKWebView）。
2. SPM release 构建 `sonicanvasd` / `sonicanvas` CLI；.app 完全自包含纯原生（仓库零 npm 运行时依赖）。
3. 组装 `.app`：`MacOS/{Sonicanvas,sonicanvasd,sonicanvas-cli,sc-audio}`（壳/控制面/CLI/音频核全原生；CLI 必须命名 `sonicanvas-cli`——大小写不敏感的 APFS 上与壳同名会同路径覆盖，曾致"启动即挂"）+ `Resources/web`（GUI，daemon 同源伺服）+ `Resources/SonicanvasVirtualAudio.driver`（HAL 驱动随包分发：daemon 启动时 `Driver.swift` 与系统 HAL 目录比对主二进制 sha256，缺失/异版 → osascript 管理员授权安装 + 重启 coreaudiod；首启 seed 等安装落定再建声卡）+ `Info.plist`（麦克风与系统音频用途声明——后者是 TCC 弹窗必需的隐藏键 `NSAudioCaptureUsageDescription`、LSMinimumSystemVersion 13）+ 图标（scripts/make-icon.swift → iconset → icns）。
4. ad-hoc 签名（无开发者证书；对外分发需自签 Developer ID 并公证）。
5. DMG：显式大小稀疏镜像 → 挂载拷贝（app + /Applications 快捷方式）→ UDZO 压缩（约 2.5MB——全原生、零内嵌运行时）。

壳运行时：默认 17788 已有 sonicanvas daemon 则复用（开发场景），否则选空闲端口并拉起 `MacOS/sonicanvasd serve`；`SONICANVAS_HOME=~/Library/Application Support/sonicanvas`（首启自动迁移 `~/.sonicanvas`，此后两目录独立）+ `SONICANVAS_APP_VERSION`（取 Info.plist CFBundleShortVersionString，daemon /api/health 与设置页据此显示版本——bundle 内没有 package.json 可读）；daemon 日志 → 同目录 `daemon.log`；退出 = SIGTERM daemon（超时 SIGKILL）+ `SONICANVAS_SUPERVISED=1` 孤儿看门狗（壳被强杀时 daemon 检测 ppid=1 自退）。

## 8. 测试结构

`npm test` = `swift build`（debug）→ `native/control/.build/debug/sonicanvas-tests`（91 项密闭）→ `node --test test/i18n.test.js`（zh/en 键对称 + app.js 用键可解析）。Swift 密闭套件（`native/control/Tests`，自研断言运行器，CLT 无 XCTest 也能跑；按文件分 `CoreTests` / `UndoExchangeTests` / `DriverAutolifeSysrouteTests` / `HardwareTests` / `ApiTests` / `DspTests`）覆盖 —— `core`（模型/引擎/生效唯一/同 ref 唯一/连线静音/B2 环检测/损坏配置响亮报错/偏好/应用归并/落位几何/插件目录服务与模型校验）、`undo`（快照/600ms 合并/失败回退）、`exchange`（Profile 导入导出/Block 存块·端口推导·实例化·编译展开·解散·导入）、`driver`（指纹比对/安装状态机/启动编排播种——halDir 密闭注入）、`autolife`（自动出现/采纳/回收/删除记忆/running 输入/自身过滤）、`sysroute`（桩：收敛建卡/兜底恢复/warnings 差分/不支持判定）、`hardware`（node 假核 e2e：握手/tap 按名解析/未生效不编译/muted 边/tone 端到端/录音 WAV/vdevices/设备控制/默认切换/MIDI 路由/SEQ 负载/双端点/环回优先级）、`api`（REST 信封/SSE/Origin 403/穿越防护/vdevices/sysroute 端到端/录音列表+reveal/权限态/仅配置模式）、`dsp`（真实 sc-audio graph-selftest：直连/音量/求和/inputGains/声道路由/静音/低通/每通道 RMS）。
`npm run test:gui`：Playwright 无头浏览器跑完整 GUI 回归（gui-test.mjs 密闭起真 daemon，需先 `npm run build:control` 产出 `bin/sonicanvasd`）。
`test/fixtures/fake-audio-helper.mjs`（dev 工具链，node）完整模拟核协议（meters 传播、录音 WAV、设备控制状态），Swift 套件与 GUI 回归共用，保证无 CoreAudio 环境可测。
