# wavway

Profile 型 macOS 音频路由工作室：**源 → 处理（自由画布）→ 输出** 的声道级连线图、按应用捕获（Core Audio Process Tap）、系统音频（BlackHole）、混音/滤波/录音 —— Web GUI + CLI；全部 DSP 在 Swift 常驻核内执行。

```
浏览器 GUI / wavway CLI ── REST + SSE ── Node 控制面（profile 图·校验·持久化·API）
                                            │ JSON 行协议 (stdio)
                                            ▼
                            ┌──────────────────────────────────┐
                            │  ww-audio core（Swift 常驻核）      │
                            │  Process Tap / 麦克风采集           │
                            │  节点图混音（拓扑序·连线求和）         │
                            │  biquad 滤波 · 播放 · WAV 录音      │
                            │  meters / 设备变化事件              │
                            └──────────────────────────────────┘
音频数据全程不离开核进程；Node 只管理路由图（JS 无任何 DSP）。
```

📖 深入阅读：[architecture.md](architecture.md)（模块划分·数据结构·核协议·UI 树）｜
[feedback.md](feedback.md)（待改进·可简化·设计不统一）｜[audio-dev.md](audio-dev.md)（开发实录）

## 概念（v3）

| 概念 | 含义 |
|---|---|
| **Profile** | 配置集合：一张节点 + 声道级连线的路由图（**配置文件版本 v4**：旧版本拒绝加载——历史兼容代码已彻底移除，升级前用旧版导出 Profile JSON 再导入）。胶囊下拉支持**导出/导入**（JSON 文件分享，导入重建为新配置、id 全部重生成、重名自动加序号）。**全局同一时刻只有一个 Profile 生效**（「生效」开关 / `profile on`），其余仅可编辑不参与路由 |
| **节点分类** | 添加节点分三类：**设备**（输入 / 输出；虚拟双向设备（BlackHole 等）为**声卡合一节点**——左入右出双侧端口）、**应用**（按进程捕获）、**插件**（内置混音器/滤波器/录音机/**信号发生器** + **四种格式的第三方效果器：AU（系统自带 CoreAudio 组件）/ CLAP / LV2 / VST3**——Apple 混响均衡延迟、Dragonfly 混响、Airwindows 等直接上画布，节点上开参数面板调节） |
| **端口** | 每个声道一个端口（>8 通道自动切 4 列紧凑圆点网格，通道号悬停提示，多通道声卡不撑高卡片）。连线 = 输出端口 → 输入端口；**多条连线进入同一输入端口即混音（求和）**；成环被拒绝 |
| **连线（统一显示规则）** | 三维正交：**颜色 = 类型**（绿 = 用户流 / 红 = 系统默认流）；**虚实 = 有无音频数据**（实线 = 有流，虚线 = 仅连接配置待命）；**深浅 = mute**（节点或连线静音 → 同色变浅，动画照常）。绿线可删（悬停「断开」/选中 Delete）、点击 = 静音；红线不可删、默认输出端口播放中自动连接（不支持手动），未播放时端口与连线隐藏 |
| **混音器** | **唯一输出端口**，全部输入端口求和输出；每个输入端口一条独立音量；只有输出侧有能量条 |
| **应用路由（双层节点）** | 应用只记应用名（不记 PID），重启自动重新挂载 tap；未运行的应用可从文件系统（/Applications 扫描）先行添加，启动后按名自动关联。**WebKit 宿主（Safari 等）的音频 IO 在 `com.apple.WebKit.GPU` 进程而非浏览器主进程**——daemon 自动把 GPU 进程归并到宿主应用行（检测与 tap 捕获都用 GPU 进程 pid，tap 主进程将一无所获）；**上层 = 默认输出**：喇叭按钮（与音量行样式一致）+ 2 个专属端口，开启时红色连线接到实际播放去向设备，关闭后端口变灰（应用自身静音）；**下层 = wavway 连线**：音量/静音/端口（**静音只管 wavway 路由副本，不影响应用正常发声**）；上下层以分隔线隔开 |
| **录音检测** | 核按进程上报 playing/recording；录音中的应用显示 REC 徽标与红色「系统录音链路」连线（其真实录音来源）。**不支持向应用送音**：macOS 无进程音频注入 API，喂录音应用只能经环回虚拟设备中转（与直连语义不符）——此类连线会被拒绝并提示 |
| **录音来源归因** | **输入设备 ⇢ 录音应用**为红线（点击 = 静音/恢复该声卡输入，对该设备全部录音生效），录音应用显示实际通道数的输入端口作为红线锚点，端口与连线数和实际通道一致 |
| **事件驱动** | 核监听音频系统属性（进程列表/设备列表/默认设备/音量·静音）+ 500ms 差分捕捉应用播放/录音翻转，SSE 即时推送 GUI 刷新 |
| **系统设备控制** | 设备节点音量/静音与系统设置**双向同步**（「系统」文字徽标标记系统侧）；不支持的音量条自动隐藏 |
| **节点生命周期** | 自动节点由**服务端 AutoLife** 裁决（GUI 重启/多客户端一致）：**自动节点存在 ⇔ 活动存在**（活动应用、录音来源声卡、播放去向设备、默认输出、使用中的输入设备）：活动在即保留（含停用配置），活动停止立即移除；用户在其上连线 = 采纳（永不移除）；手动与自动来源同一规则：**未 pin 且无连线 → 活动决定去留**（取消 pin 即回归自动管理）；删除的节点 60s 内不复活、之后活动仍在则自动恢复 |
| **选中与删除** | 点击选中（Shift/⌘ 加选减选），**空白处左键拖动框选**多个节点与连线（红线系统流不可选删），**Delete 批删**（节点连带连线）；Esc 取消；多选节点可整组拖拽；**⌘Z/⇧⌘Z 撤销/重做**（服务端命令栈：节点/连线增删改·移动·参数全可逆，级联删边随撤销一并恢复，批删 600ms 合并为一步；自动生命周期不入栈——撤销的永远是用户自己的操作）；**方向键微移**选中节点（1px/Shift=10px）、**⌘D 复制**处理器节点、**⌘F 搜索定位**（过滤名称 → 居中并选中） |
| **虚拟声卡** | 自研 HAL 驱动 `WavwayVirtualAudio`（`native/virtual-audio.c`，BlackHole 方案 A 重构：单 bundle 运行时多设备、每设备 1–64 通道动态配置）：添加弹层「设备」页可直接**创建/删除虚拟声卡并选通道数**（2/4/6/8/16/32/64），创建成功自动上画布；节点上随时改通道数（设备即时重配置，端口跟随）；配置持久化在 coreaudiod storage，重启不丢；存量拆分形态的虚拟声卡节点自动合并为合一节点 |
| **电平条策略** | 只有存在测量位置的节点显示能量条（应用/系统/处理/输出/录音机）；麦克风等纯输入源不显示；**电平条与通道挂钩**（核上报每通道 RMS，只连左通道时右通道条不动）；输入设备节点无单声道开关 |

## 快速开始

```bash
npm test                          # 134 个测试（v4 起旧版配置不兼容——升级前请先用旧版经 Profile 导出/导入迁移；图语义/DSP/API/CLI/核协议/sysroute/自动节点/插件系统/画布撤销/导入导出/信号发生器）
npm run test:gui                  # GUI 回归（密闭 fake-helper daemon + Playwright 无头，需 playwright）
node bin/wavway.js serve          # daemon + GUI: http://127.0.0.1:7788
wavway plugins                    # 列出已安装的插件（AU 系统组件 + CLAP/LV2/VST3 目录）
wavway dsp-test                   # Swift 核进程内 DSP 自检（混音/滤波/静音/输入增益，无需 CoreAudio）
npm run build:dmg                 # 打包 Wavway.app → dist/Wavway_<ver>_<arch>.dmg（自包含，免装 Node）
```

**第三方插件（AU / CLAP / LV2 三格式）**：AU 由系统组件管理器枚举（Apple 自带 20+ 效果器零安装可用）；CLAP 放入 `~/Library/Audio/Plug-Ins/CLAP`、LV2 放入 `~/Library/Audio/Plug-Ins/LV2`VST3 放入 `~/Library/Audio/Plug-Ins/VST3`（或统一 `~/.wavway/plugins`），GUI「添加节点 → 插件」按格式分组展示，点击上画布（`wavway plugins` 查看）；参数在节点卡「参数」面板调节，实例在图重编译时复用（混响尾不中断）。扫描在隔离子进程执行——崩溃插件不影响 daemon；乐器插件（无音频输入）暂不支持。实测可用：Apple AU（AUMatrixReverb/AUGraphicEQ/AUDelay…）、[Dragonfly Reverb](https://github.com/michaelwillis/dragonfly-reverb)（CLAP/LV2/VST3）、[Airwindows Consolidated](https://github.com/baconpaul/airwin2rack)、carla.lv2（audiogain 等）等。设置弹层可按格式开关（默认全开）。

**两种使用方式：**

- **Wavway.app（DMG 安装包）**：`npm run build:dmg` 产出安装包（约 42MB）——Swift 壳（WKWebView）+ 内嵌 Node 运行时 + 全部源码，终端用户拖入 /Applications 即用，无需安装任何依赖。后台 daemon 意外退出时壳会**静默退避重启**（1–5 秒递增，连续 5 次失败才弹窗）；数据目录 `~/Library/Application Support/wavway`（首次启动自动迁移旧 `~/.wavway` 配置）。
- **终端开发模式**：从 Terminal.app 启动 daemon（权限归责宿主）。`./bin/ww-audio request-av` 请求麦克风权限；`./bin/ww-audio tap-permission` 请求按应用捕获权限（系统设置 → 隐私与安全性 → 屏幕与系统音频录制 → 终端）。

GUI 打开后若检测到权限未授权（麦克风 / 屏幕与系统音频录制），会自动弹出**授权引导界面**：逐项「授权」触发系统弹窗、被拒项跳转系统设置、引导期间 3s 轮询自动感知授权完成；之后也可从 header 的「授权引导」入口重新进入。

## GUI（v8）

Profile 为顶栏**胶囊下拉**（当前配置 + 绿点启用标记；点击展开列表切换 / 重命名 / 删除 / 从模板新建），画布为**统一自由画布**（所有节点同类呈现、可拖拽、统一节点头=图标+名称+固定/关闭）：

- **标题栏与菜单栏（Wavway.app）**：Chrome 式统一工具栏（52px 网页工具栏即窗口标题栏，红绿灯浮其上，空白处拖动移窗/双击缩放）；**Profile 移入原生「配置」菜单**（动态列表打勾切换 ⌘N 新建 ⇧⌘A 启停），「显示」菜单带偏好开关（能量条/流动动画/自显节点）与缩放命令——工具栏只留居中标题 + 启用开关 + 设置
- **主题与语言**：设置 → 通用里切换**浅色 / 深色 / 自动**（跟随系统）主题与**中文 / English** 界面语言，即时生效并按浏览器记忆；默认按系统外观与系统语言初始化
- **画布缩放与概览**：右下角 **minimap 画布概览**（节点类型色矩形 + 连线 + 视口框，点击/拖动跳转；仅当有节点在视野外时显示——全部可见时自动隐藏让位画布）；⌘/Ctrl + 滚轮以指针为锚缩放（0.5–1.6），⌘+/⌘−/⌘0 快捷键，左下角 −/百分比/＋ 控件；拖拽/框选/连线/落位全 zoom 感知
- **偏好多端同步**：连线动画 / 电平条 / 显示 wavway 自身节点 / 权限引导开关存放在 daemon（`/api/preferences`），多个浏览器窗口即时同步（主题 / 语言为各端本地观感）；「显示 wavway 自身节点」由服务端 AutoLife 一并过滤
- **削波指示**：节点电平峰值逼近满幅（≈ -0.1 dBFS）时该通道电平条红框提示 ~1 秒
- **统一音量行**：所有节点（应用 / 系统 / 滤波 / 输入·输出设备）的音量控件为同一布局——一行 = 滑杆 + 百分比 + 静音图标按钮；设备节点带「系统」徽标（与系统设置双向同步）；应用节点的「默认输出」开关同为喇叭图标样式
- **统一 mute 语义**：静音 = 0 数据流而非断流——连线变灰但保持实线与动画；节点不变灰；电平条按增益前计量继续反映源信号（静音应用仍可看到播放电平）
- **用户视角文案**：「原输出」→「默认输出」，去除 taps / 0 数据流 / pid 等工程词；双语词典集中在 `web/i18n.js`
- **添加节点（右下角 +）**：分类「设备 / 应用 / 插件」，带搜索；设备/应用画布唯一，右侧 固定/已固定（pin/unpin），插件 + 可加多个同类；双向设备（BlackHole）的 输出（播放）与 输入（采集）为**两个独立节点**分行固定；应用 tab 提供「应用未运行？+ 添加」——弹出原生文件选择对话框（默认 /Applications），按可执行名添加，应用启动后自动关联
- **AU/CLAP/LV2 第三方插件**：插件 tab 内按格式分组（AU 系统组件 / CLAP 第三方 / LV2 第三方；名称/厂商/端口/参数数 + 重扫描按钮）；点击上画布，节点卡「参数」按钮打开面板——每参数一条滑杆（步进参数取整、只读参数隐藏），去抖写回；乐器插件隐藏并提示
- **端口连线**：按声道展开，拖拽或点击-点击连线；点击线缆 = **静音/恢复该音频流**（灰实线 = 已静音），悬停出「断开」按钮删除绿线
- **插件**：混音器（N 路输入混至单一输出，每路独立音量）、滤波器（低通/高通/增益，RBJ biquad）、录音机（REC 在节点上；节点上「最近录音」弹层可列全部录音文件并在 Finder 中定位）、信号发生器（常驻测试音源：频率对数滑杆/幅度/播放开关，播放中调频即换频；替代 CLI debug tone 的画布入口）
- **画布占位**：新增节点优先落在**当前可视区**的空位（放不下回退泳道规则）、不覆盖既有节点；自动节点同理；拖拽放到其它节点上会把它**挤开**（带动画）到最近空位；**拖拽到画布边缘自动滚动**（指针停住也持续），节点可拖出当前可视区、画布随之扩展
- **停用配置**：节点不变灰；连线沿用统一规则 —— 未编译进核的用户连线为正常颜色虚线（待命），红线按实际播放/录音绘制。**动态监测不依赖生效**：无生效 Profile 时，唯一 Profile（用户删光后 AutoLife 自动补建、不激活）仍动态上下画布承载实时活动（生效状态由顶栏开关与胶囊绿点标识）
- **动态加载与即时刷新**：发声/录音中的应用、录音来源声卡、默认输出由服务端自动上下画布（虚线边框 = 自动节点，连线即采纳）；音频系统事件 SSE 即时推送，UI 半秒内跟上
- **连线显示**：颜色=类型（绿=用户 / 红=系统默认流）、虚实=有无数据（实线=有流，虚线=待命配置）、深浅=mute（静音同色变浅，含设备系统静音）
- **实时电平**：按节点类型显示电平表（混音器仅输出侧单条，麦克风不显示）；连线随电平发光流动
- 无音频核时为**仅编辑模式**（图编辑可用，电平静默，设备/应用表为空并明示）

## CLI 速查

```
wavway serve [--port 7788] [--no-hardware]     启动 daemon + GUI
wavway profile list|create|info|rename|on|off|rm     on/off = 激活/停止生效（全局唯一）
wavway node add <profile> (--input <hw>|--app <name>|--mixer|--filter|--recorder|--tone [--freq --amp --on]|--to <hw>)
                       [--volume] [--channels N] [--in N] [--type gain|lowpass|highpass] [--freq Hz]
wavway node set <profile> <node> [--volume|--mute|--mono|--type|--freq|--x|--y|--ingain PORT,0..1]
wavway connect <profile> <fromNode[:ch]> <toNode[:ch]>     省略 :ch 时按声道自动对齐（mixer 扇出）
wavway disconnect <profile> <fromNode[:ch]> <toNode[:ch]>
wavway sysroute <profile> [--off]   捕获系统音频（环回优先自研驱动卡——无卡时自动创建专用卡，BlackHole 回退；切环回 + 自动接线 + 激活该 Profile）
wavway debug tone|tap|record …   测试音注入 / 每节点电平 / 录制排障（原三个顶层命令归并；需生效中）
wavway graph [profile] [--json]   当前音频流拓扑图（节点/连线 + 录音来源/播放去向归因）
wavway physical | apps | hardware | dsp-test | doctor
```

`<profile>` 支持 id/前缀/名称模糊匹配；`<node>` 支持 id/前缀/序号/名称；`:ch` 为 1 起始声道号；全部命令支持 `--json`（REST 统一 `{ok,data}` 信封）。

## 架构（Node 控制面 + Swift 实时核）

```
native/ww-audio.swift   Swift/CoreAudio 常驻核：mix.set 节点图（nodes+edges 拓扑执行）、
                        连线求和、mixer 输入增益（inputGains）与全输入求和、RBJ biquad、
                        tap/采集、播放、核内 WAV 录音、逐节点 meters、
                        进程 playing/recording 检测（'piro'/'piri'）、音频系统属性监听 + 差分上报、
                        graph-selftest 自检模式（无 CoreAudio 的 DSP 验证）
src/core/model.js       图模型 v3：Profile/Node/Edge（edge.muted、node.origin）、端口派生、
                        v1/v2 → v3 迁移（双向设备拆分、virtual→device、mixer 单输出）
src/core/engine.js      纯控制面：CRUD、端口/成环/重复校验、同 ref 节点唯一、
                        单一生效 Profile（meta.activeProfileId）、持久化、事件（无 DSP）
src/core/audiocore.js   核客户端：compileGraph 单一编译器（仅生效 Profile、muted 边跳过、
                        mixer inputGains、tone 临时注入）、端点并发同步、应用 PID 事件调和
                        （ww-audio 自身模块按名称过滤，不作为应用显示）、
                        meters→levels、录音/tone 转发、设备控制转发
src/core/autolife.js    自动节点生命周期（服务端裁决）：活动应用/录音来源/默认输出自动增删
src/core/physical.js    设备/应用表：核内查询优先，无核 = 空表（仅配置模式，无假设备回退）
src/api/server.js       REST（统一 {ok,data} 信封）+ SSE + 静态 GUI
src/cli/                wavway CLI          web/   GUI v5（vanilla JS 无构建）
```

- `npm run build:native` 重新编译 Swift 核（需 swiftc，macOS 14.2+）
- 测试用 `test/fixtures/fake-audio-helper.mjs` 模拟核协议（密闭回归）；DSP 正确性由 `dsp.test.js` 经 `graph-selftest` 用**真实 Swift 二进制**验证

## 已知边界

- Process Tap 只能捕获**应用进程**（CoreAudio 注册的进程对象）；`afplay` 等裸 CLI 工具不可 tap
- 按应用捕获需 macOS 14.2+；旧系统用 sysroute（BlackHole）
- 真正"系统可见的虚拟声卡"（供 OBS 等直接选择）需 AudioServerPlugIn 驱动；wavway 以设备拆分节点 + BlackHole 提供等价能力
- v1/v2 配置在启动时自动迁移为 v3 图（virtual 节点 → 输出设备节点；双向 capture 设备拆分为两个节点；首个 enabled Profile 成为生效 Profile）
