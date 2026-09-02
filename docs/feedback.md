# 代码反馈（v10 · 画布交互轮）

> **v15.1（kimi 清单闭环 + ⌘K 命令面板 + 精确频率 · 2026-08-31）**：同一走查轮的第二批。
> - **F 专注模式**（uiux-polish C 层另一规划项一并落地）：F 隐藏界面 chrome 画布独占，
>   右下胶囊/Esc/F 退出；⌘K 面板与快捷键面板同步登记。GUI 2 断言。
> - **安全（kimi 一1，高优先至今未修）**：CORS 通配移除 + 带 Origin 且 ≠ 本源一律 403 ——
>   恶意网页不可再读设备/Profile 表、不可驱动音量/录音/TCC 弹窗。curl/CLI（无 Origin）
>   与 GUI（同源）不受影响。api.test +4。
> - **⌘K 命令面板（uiux-polish C 层规划落地）**：全命令模糊过滤 + ↑↓/Enter/Esc 键盘导航。
>   命令注册表 = Profile 切换/四模板新建/撤销重做/添加节点/整理/适配/缩放/三主题/双语/
>   电平表与动画开关/设置/快捷键，标签复用既有 i18n 键（语言切换自动跟随）；undo/redo
>   随按钮禁用态过滤。快捷键面板 gCanvas 组登记 ⌘K。GUI 回归 4 断言。
> - **键入精确频率被对数刻度量化**（走查实测：键入 1000 落库 998）：fr-val 精确输入走
>   dataset.exactFreq 旁路直落精确 Hz（滑杆只取视觉最近步）；同步进同值判定不再吞派发。
>   实测 998 状态键入 1000 → 落库 1000、标签 1.0k。
> - **插件 bypass 可视化（kimi 五4）**：mix.set warnings → 差分 emit plugin-status → SSE →
>   toast + 节点「直通」徽标；makeInstance 失败原因落日志（**setLogSink 此前无调用方**，
>   插件实例日志全丢 —— A17 双重前缀真因即靠它定位）。
> - **A17 ⌘D 副本 pluginId 双重前缀**（au:au:… → 加载失败直通）：model 层归一化（带
>   pluginId 的 ref 用裸身份），复制/导入全路径修复。
> - **A14 sysroute 默认输出滞留环回卡兜底**（实机踩中：off 后全系统静音）：on/off 双侧
>   物理输出兜底 + restoredTo 语义修正；滞留态实机验证恢复耳机。
> - **kimi 三1 测试缺口补齐**：静态文件路径穿越 3 用例、i18n zh/en 键对称 + app.js 用键
>   可解析断言、UNDO_LIMIT 截断（假时钟）+ 600ms 合并窗口、perms 四用例（解析/核内
>   零子进程/白名单/请求互斥串行）。package.json test 列表 +2。
> - 连线流动回归（computeLive player/seq 分支）与默认节点名 i18n 详见首轮（v15）。
> - **新功能验证补记**：任务卡「Capture system audio」GUI 全流程（previous 记录/自动
>   接线/监控/off 恢复耳机）、键盘 MIDI 弹奏 → DLS 出声（tap 实证）、音量双向同步、
>   AutoLife 自动上下画布、双客户端 SSE 同步、30 分钟声源泡测（电平无漂移零重启）、
>   空 config 真首启（种子链即开即用）、19 节点大图整理/适配/52% 紧凑模式、打包 DMG
>   + 真壳菜单集成、端口被占时壳优雅附着既有 daemon。
> - **i18n 守卫**：键对称 + 用键可解析测试上线（本轮即抓到 cmdk 的 settings.lang 键名
>   错误）。zh/en 现 460 对。

> **v15（用户视角全功能走查修复轮 · 2026-08-31，分支 user-journey-iteration）**：
> 以真实用户路径把应用完整用了一遍（首启权限弹窗 → 任务启动页三卡 → 录音任务全链路 →
> 播放器/滤波器/混音器/信号发生器 → AU 插件参数面板 → MIDI 键盘/SEQ/DLS → Block 存用 →
> 系统音频 sysroute → 虚拟声卡 → Profile 导出导入 → 设置/中英文/明暗主题 → 快捷键/撤销/
> 搜索/整理布局 → CLI/doctor），每轮发现即修（5 个 commit，后端 169→172、GUI ALL PASS）：
>
> - **连线流动回归（可见性核心）**：computeLive 无 player/seq 分支 —— 源节点落「看上游」
>   else 永远 false，播放中连线仍是虚线待命（v13.4/v14 引入）。补播放开关分支。
> - **A14 sysroute 滞留环回卡（实机踩中）**：上个会话异常退出把默认输出留在虚拟声卡时，
>   on 的 previous 守卫跳过记录 → off「无先前输出可恢复」→ 全系统声音被困环回（静音）。
>   on/off 双侧物理输出兜底（名称启发式与 physical.js 同源），restoredTo 语义修正为
>   实际恢复到的设备。滞留态实机验证：off → 「系统输出已恢复: External Headphones」。
> - **A17 ⌘D 副本双重前缀**：复制整体传 spec.ref → pluginSpec.id 取到带前缀 ref.id →
>   pluginId 变 au:au:… → 核报「AU 身份非法」→ 副本永远直通。model 层归一（带 pluginId
>   的 ref 用裸身份），全格式全调用方一次修复。
> - **A16 降级直通可视化**：插件加载失败仅进日志 —— 用户加效果器却听不出效果零提示。
>   mix.set warnings → audiocore 差分 emit plugin-status → SSE → GUI toast + 节点「直通」
>   徽标（恢复即清）；status() 带 pluginWarnings 补页面晚启动盲区；makeInstance try? 吞错
>   改 do/catch 落日志；**PluginInstanceCache.setLogSink 此前无调用方**（实例日志全丢），
>   runCore 安装 sink 桥 stderr+事件流 —— A17 的真因即靠它定位。
> - **插件参数真实单位**：AU 扫描补 unit/unitName 元数据；GUI 按 AudioUnitParameterUnit
>   格式化（AUMatrixReverb 的 0.01474… → 「15 ms」、Dry/Wet 100 → 「100%」），其余格式
>   参数名后缀启发式兜底；拖动实时标签与 aria-valuetext 同步。
> - **修复轮 1（9 项用户可见小缺陷）**：HUD 完成态回退（步骤达成闩持久化）、HUD 完成面板
>   绕排、权限弹窗每次刷新重弹（Later 会话抑制）、节点落位被 toast/检查器遮挡（落位障碍
>   纳入浮层矩形）、保存 toast 长路径断行（只显文件名 title 全路径）、「录音中 ×N」歧义、
>   默认节点名中文落库英文界面显示中文（SERVER_DEFAULT_NAMES 归一 + 九处源卡标题绕过
>   nodeLabel 收敛）。
> - **核二进制陈旧坑（环境）**：仓库 bin/sc-audio 落后源码一个特性代（player.start 不存在），
>   GUI 对核侧失败又无提示 → 「按播放无声零反馈」。提示链路本轮已补（source-error toast）；
>   开发流程注意 rebuild 后再走查。
> - **顺带验证为设计而非缺陷**：混音器 mono 总线（4入/1出，backlog 记认知陷阱与立体声
>   总线评估）；edge 判重 edgeKey 完整四元组无缺陷；连线悬停操作条（tooltip 含静音/断开）；
>   AutoLife 播放应用自动上画布、活动停止回收；音量/静音与系统双向同步（感知曲线一致）；
>   键盘 MIDI 弹奏 → DLS 出声（tap 电平实证）；⌘F 定位选中、双击重命名、一键整理、
>   导出双次导入新 ID 无冲突。
> - **GUI 套件两处既有脆弱断言**（AutoLife 激活后铺假应用先于断言到达，慢机器必现，基线
>   stash 复跑同样失败归因）改为容忍自动节点；新增 [i18n] 断言锁默认名归一。
>
> 验证：后端 172/172、GUI ALL PASS；全程浏览器实操（Playwright + 截图取证）。

> **v14.3（驱动安装解锁首启门 · 2026-08-31）**：随包虚拟声卡驱动的安装曾被挂在
> 「首启种子」门里（`firstRunSeed && hardware && 零 Profile` 才检查）—— 只要有过任何
> Profile，驱动就永远不会装/更新：老用户升级新版驱动、或有旧数据但没装过驱动的场景
> 全部落空，且应用里没有第二安装入口（建虚拟声卡功能一直不可用）。与 driver.js 既有
> 设计（「缺失或版本不一致 → 安装；取消只跳过本次，下次启动仍会提示」）对齐：
> - **每次启动比对**：编排提取为 `setupBundledDriver`（server.js 导出，check/install/
>   seed 可注入密闭测试）。`needs-install`（未装 / 主二进制 sha256 与随包不一致 / 残缺）
>   → osascript 管理员授权安装/覆盖，异步不阻断 listen；`current`（已装同版）/
>   `absent`（开发模式无随包）→ 同步零开销 no-op。
> - **首启种子语义不变**：零 Profile + firstRunSeed 才播种；需装驱动时仍等安装落定
>   缓 2s 再播（coreaudiod 恢复期）；非全新安装不播种（老用户画布不动）。
> - 测试：driver.test 5→9（老用户启动即装不播种 / 全新装完缓拍播种 / current 直接
>   播种 / 失败不冒泡进事件日志 / 无硬件核整跳过），后端全量 168/169（唯一失败为
>   既有 SEQ 真核环境项）；重建 .app 实机验证：打包态 `current` 无弹窗、开发树
>   `absent` no-op，health 正常。

> **v14.2（干净启动页：新建不激活，首次动作生效 · 2026-08-30）**：全新 Profile 曾
> 创建即激活 —— 启动页还没看清就被 AutoLife 铺满播放中的应用/设备，还会立刻掐断
> 原配置的声音。改为**创建不激活、首次建图动作自动生效**：
> - **创建**：空白配置（hero 空白入口 / 配置弹层 prf-new / 壳菜单）不再带
>   `active:true`；app 模板改为建完录音机再激活（与 podcast「先建图后激活」一致，
>   消除 AutoLife 与模板落位的竞速）；sys 模板本就由 systemAudioOn 接线时激活，不动。
> - **激活时机**：新 `ensureActive(p)` 助手挂全部用户建图入口 —— 加节点（应用/设备/
>   声卡/插件/Block/MIDI）、端口连线（tryConnect）、复制、一键试听（静默，自带
>   toast 说明链路）。幂等；本地即时回写 activeId 不等 SSE。激活即音频路由切换
>   （可听），非静默场景 toast 说明「正在使用的应用与设备会自动上画布」。
> - **AutoLife 逃生门收敛**：`无生效 Profile 且仅剩一个`时铺节点的旧规则，限定为
>   「autolife 补建图（新增持久化 `profile.autolife` 标记）或有内容的图」—— 全新
>   空白图不再被铺系统节点；用户建好后手动停用的图照旧反映实时活动（生效开关只管
>   路由、不管监测显示的语义保留）。补建图节点回收殆尽后活动恢复仍能续铺（标记
>   跨回合存续，测试覆盖）。
> - 测试：autolife 用例重写（空图不铺/有内容图照常 + 补建图标记跨回合），后端全量
>   164/165（唯一失败为既有 SEQ 真核环境项）；GUI ALL PASS（新建块改断言：创建不
>   激活 + 试听后生效）；端到端脚本验证 hero→空白→6s 干净→试听→激活→AutoLife 接管
>   →停用保留 全链通过。

> **v14.1（空态引导收敛 · 2026-08-30）**：应用里曾同时存在两层内容重复的任务引导 ——
> 无配置态的「任务启动页」（hero + 三任务卡）与空画布态的 `.canvas-empty` 迷你版
> （说明文字 + 同样三个任务胶囊 + 一键试听 + 图例）。新开空白配置的用户会看到几乎
> 一样的任务入口连出两次。收敛为**一层**：以任务启动页为唯一任务入口，
> `emptyStateHtml({ canvas: true })` 生成画布变体（同一 hero + 三任务卡，追加一键
> 试听与迷你图例；空白入口仅无配置态需要 —— 空画布本来就在），`canvasEmptyHtml`
> 与 `.ce-task` 胶囊样式整体删除；居中复用闲置的 `#field.empty-hint` 网格规则。
> i18n 移除 `canvas.emptyTitle/emptyBody`（教学长文案在 ？ 帮助面板本就有完整版）。
> GUI 断言改为画布态三任务卡 + 旧胶囊应为 0；polish-shot 截图脚本同步。

> **v14（画布即乐器：SEQ / 自定义 Block · 2026-08-30）**：按 `docs/design-v14-blocks.md`
> 三步实施后，**用户实测定案：删除第三种「调制线」（LFO/包络跟随/橙色 mod 端口与
> per-参数连线整体移除）—— 一切皆音频/MIDI**。画布世界观回到两种线。被移除的调制系统
> 曾完整打通并通过真核 DSP 验证（LFO 颤音包络 14× 开关分层、EnvFollow ducking、自
> ducking 环收敛不振荡）—— 若 v2 重启该方向，设计与实现要点在 design-v14-blocks.md
> 第 0/1 节仍完整可循。最终落地两块：
> - **SEQ**：16 步 ×{on,note}、BPM 30–300、1/4·1/8·1/16、门长 5–100%。时钟 = 音频时钟
>   （driveMix 采样计数，不飘）；事件落块边界（≤10ms 抖动）。走带状态 `SeqState`
>   **类引用**跨 mix.set 采纳（与 BiquadState 同款 —— 可变数组绝不跨线程拷贝）；
>   mix.set 换图后 driveLock 屏障 + flushOrphanSeqs（删节点不留长音），停走/静音的
>   note-off 扫尾在 driveMix 分支内。路由复用既有 MIDI 管线：targets（乐器实例引用）
>   在 parseGraph 解析，驱动期零查表零锁；outs 直发 CoreMIDI（栈上 EventList）。
>   播放位置随 meters 事件（`seq:{key:{step,playing}}`）→ GUI 步进高亮。
>   GUI：Elektron 手感（单击开关步 / 按住上下拖改音高，⌥ 微调）。
> - **Block**：多选右键「存为 Block…」（BLOCK_INNER_KINDS 白名单：mixer/filter/plugin/
>   tone/player/seq；设备/应用/MIDI 设备全局资源禁入，v1 不嵌套）。端口
>   `deriveBlockPorts` 两线推导（音频入=未被内部喂、音频出=未被内部消费、MIDI 入=
>   内部乐器无内部喂线合并 1 口扇出）。实例**内嵌定义副本**（删库不坏图，导出 profile
>   自带）；`expandBlocks` 编译前纯数据展开（`blockId/internalId` 命名空间）—— 核完全
>   无感知，插件采纳/PDC/MIDI 免费复用；静音 Block 不展开。电平：编译记别名 →
>   `_pushLevels` 按总线合并到 Block 卡。编辑 v1 = 解散回画布（新 id + 外部线按端口
>   映射改接，⌘Z 可逆）；`.scblock` 导入导出（端口重推导不信任外来端口表、重名加序号）。
> - **存量缺陷顺手修**：node-head 上 Shift 加选永远失效 —— pointerdown 的 preventDefault
>   并不吞 click（Chromium 实测照发），pointerup 与 click 各 toggle 一次双翻转抵消；
>   置一次性 headClickConsumed 标记让合成 click 跳过卡片选中分支。
> - 测试：dsp 12→13（SEQ→Apple DLS 真核出声/停走静音）、后端全量 156 绿（新增 SEQ
>   参数/路由、Block 存/展开/解散/导入导出；LV2/VST3 未装的 3 项既有跳过）、GUI ALL
>   PASS（SEQ 卡/Block 全流程断言）；真核冒烟：SEQ→DLS 录音有声、meters 中位 99ms
>   （p95 101ms）无扰动、参数 PATCH RTT ≤5ms、干净关闭。

> **v13.4（能力补全轮：播放器 / MIDI 补全 / 延迟补偿 / VST3 修活 · 2026-08-30）**：
> 按「先打通技术能力」路线一次落四块：
> - **VST3 枚举崩溃根因**（backlog 既有项）：macOS 契约是 `bundleEntry(CFBundleRef)`，
>   旧实现传 char* 路径 —— DPF 忽略参数侥幸能跑，JUCE 系把它当 CFBundle 解引用整批
>   SIGTRAP。修传真 CFBundle（bundle 生命周期随模块持有）。Surge/Vital/Krotos 三款
>   VST3 枚举+实例化探测全通，VST3 效果器可用（乐器仍限 CLAP/AU）。
> - **延迟补偿（PDC）**：parseGraph 拓扑序累计每节点延迟（插件上报 + 测试钩子
>   testLatency），汇合点给「快」边挂延迟环对齐（状态跨 mix.set 按边身份采纳）；
>   渲染循环读穿零分配。dsp 密闭测试：100Hz + 240 采样（π 相位）双路汇合 ——
>   无补偿反相对消 rms≈0，补偿后同相叠加 ratio≈2×（实测 1.9+，12/12 绿）。
> - **播放器节点**（kind player，源类）：AVAudioFile 喂饲线程 → ingest 复用 tap 的
>   重采样/声道适配尾段 → ring。wav/mp3/m4a/flac 全支持；loop/播完 ended 事件回写
>   on=false；原生文件选择对话框（/api/player/pick，public.audio）。
>   **实测坑（macOS 26）**：AVAudioFile 恰好 EOF 处 read 直接抛 _GenericObjCError
>   而非返回 0 帧；且 framePosition 回卷后再读、跨文件对象复用 buffer 都抛同错 ——
>   EOF 判定按 framePosition>=length 从 catch 里识别，循环改重开文件+重建缓冲。
>   冒烟：44.1k 单声道文件全链 rms=0.354 精确命中 amp/√2（重采样+声道复制在链上）。
> - **MIDI 补全**：①CC/弯音/触后透传 —— CLAP 非音符消息转 CLAP_EVENT_MIDI 原始
>   事件（延音踏板/mod wheel 可用；AU 本就全透传）；②MIDI 输出节点（kind midiout）——
>   sonicanvas **虚拟 MIDI 源**（MIDISourceCreateWithProtocol，其他 App/DAW 的输入列表
>   看到「sonicanvas」）+ 硬件 destination 发送（MIDISendEventList，UMP MIDI-1.0）；
>   路由表 outs 与乐器 targets 并行，键盘/硬件源都可直通输出；自身虚拟源从输入
>   列表滤掉防自环。冒烟：第二个核进程的 midi.list 看到「sonicanvas」源。
> - 测试：后端 149→152（播放器全链路 / midiout 虚拟端点 / 目的地列表）、dsp 11→12
>   （PDC）、GUI ALL PASS；真核冒烟 9 项全过。

> **v13.3（MIDI 支持 · 2026-08-30）**：MIDI 设备节点连乐器插件 + 电脑键盘虚拟 MIDI
>（用户要求「midi 设备连接到支持的合成器乐器；没有设备时把键盘虚拟为 midi 设备」）：
> - **图模型**：新 kind `midi`（source，无音频端口，1 个 MIDI 出端口）；连线带 `midi:true`
>   标记（独立端口编号空间，from/to ch 恒 0）；乐器插件（扫描元数据 `notes`）放行
>   inChannels=0 并落 `ref.notes` → 卡片出 ♪ 输入端口。校验：midi 线只能 midi→乐器，
>   音频线不能从 midi 节点拉出；prune/导入导出/成环检测全部照顾 midi 语义。
> - **核（CoreMIDI）**：MidiManager —— mix.set 附带 `graph.midi` 路由表（midi 节点 →
>   乐器实例），硬件源按 uniqueID 连 MIDIInputPortCreateWithProtocol(MIDI 1.0)，UMP
>   channel-voice 词在接收线程解析后按源分发；键盘虚拟源走 RPC `midi.note` 查同一张表。
>   热插拔（msgObjectAdded/Removed）→ `midi.devices` 事件 → 重同步 + GUI 刷新；
>   离线设备保留路由，插上自动接通。新 RPC：`midi.list` / `midi.note`。
> - **音符递送**：CLAP —— 事件列表改 64B 通用槽（param 40B / note 32B 同列），
>   note-ports 有输入端口的实例 `acceptsNotes`，pendingNotes 双缓冲 swap 在音频线程
>   转 CLAP_EVENT_NOTE_ON/OFF（port 0，vel/127）；AU —— aumu（乐器，进扫描新增
>   MusicDevice 类）/aumf 经 MusicDeviceMIDIEvent 在渲染线程块首递送；乐器（aumu）
>   inCh=0：跳过 input scope 格式/回调（部分 AU 报 InvalidElement）。VST3/LV2 暂不递送。
> - **GUI**：添加弹层第五页签「MIDI」（键盘虚拟设备恒可用 + 硬件源懒加载）；midi 卡片
>   （青色，菱形 ♪ 端口）；乐器插件卡输入侧顶部 ♪ 端口；MIDI 连线青色（用户线语义：
>   双击静音/右键/删除照常）；连线方向归一（从输入端口起拖也成立）。**键盘弹奏模式**：
>   键盘 MIDI 卡「弹奏」开关 → Ableton 音乐打字布局（A 排白键 W 排黑键，e.code 物理键位
>   不受输入法影响，Z/X 八度，Esc 退出），捕获阶段拦截无修饰键（Delete/M 不误触画布），
>   keyup/失焦/退出模式悬留音符全关；octave 徽标 + 快捷键提示行。插件弹层放行乐器
>   （♪ 徽标 + 青色图标）。
> - 验证：真核端到端双格式 —— 键盘 MIDI 注入和弦 → **Surge XT（CLAP 合成器）真实出声**
>   （meters 0→0.017→0，note off 正常衰减）、Apple DLSMusicDevice（aumu）同链路出声；
>   未知路由键 delivered:false。后端 148→149（midi 列表/建线校验/graph.midi 路由/静音空
>   路由/键盘注入全链路，假核 midi.list/midi.note）；GUI +2（MIDI 页签与键盘设备上画布）
>   ALL PASS；plugin.test 乐器用例改断言放行语义。
> - 已知边界：MIDI 只递送音符开/关（CC/pitch bend 后续）；VST3 乐器暂不支持（本机 VST3
>   枚举本就全崩，见 backlog）；LV2 无音符递送。
> - **实测修复（用户反馈「键盘 midi 用不了」）**：链路逐段排查 —— API 注入 delivered:true
>   但 Vital 电平恒 0；同 daemon 建「无 pluginParams」对照节点即出声 → 根因是 add-3p
>   把扫描元数据的全部参数默认值（Vital 903 个）灌回实例，而 Vital 的 CLAP default
>   元数据与真实 init 音色不符（部分标 0），整表下发把琴拍成静音。修：添加插件不再播种
>   默认值（实例化即出厂状态，与 DAW 一致；卡片滑杆显示回退扫描默认，动过的才落库）。
>   存量坏节点需删除重加（已为用户原位重建：保位置保连线，验证 C4 电平 0.144 出声）。
> - **实测修复 2（用户换 Surge XT 后仍无声）**：抓栈发现用户加的是 **AU 版** Surge（弹层 AU
>   分组在前）——干净节点、delivered:true、AuInstance.processBlock 在跑，仍恒静音；
>   独立复现（aumu:SgXT:VmbA）成立。根因：AU StreamFormat 的 ASBD 缺
>   **kAudioFormatFlagIsNonInterleaved**（2 声道 + bytesPerFrame=4 只在非交错下自洽）——
>   Apple 系 AU（AUBase）宽容按平面处理所以一直没暴露，JUCE 封装的第三方 AU 拒绝矛盾
>   格式后保持自身缺省，AudioUnitRender 与平面 ABL 对不上 → 渲染恒静音（乐器无声、
>   效果器等效直通）。修：补该标志（+失败时 WW_PLUGIN_DEBUG 日志）。验证：Surge XT AU
>   乐器冒烟 0→0.0174→0 出声；Apple DLS 电平改前后一致（0.0066/0.0067）无回归；
>   全套 149 + GUI 绿。附带修复所有 JUCE 系第三方 AU 效果器。

> **v13.2（插件原生界面 + 触控板缩放 · 2026-08-30）**：
> - **插件原生编辑器**（用户要求「点击进去展示插件原生设计的界面，可选卡片或原生，卡片功能保留」）：
>   插件卡片新增「原生界面」按钮（+右键菜单项）→ `POST /nodes/:id/plugin-gui` →
>   核 `plugin.gui.open/close` → 核进程独立 NSWindow 嵌插件自带视图。两种界面并存 ——
>   卡片滑杆照常可用。格式覆盖：CLAP（clap.gui 扩展嵌入 + 宿主侧 request_resize）、
>   AU（CocoaUI 自定义视图，无则 AUGenericView 通用面板 —— 所有 AU 都有原生界面）、
>   VST3（createView + IPlugView attach + **IComponentHandler**：performEdit 回流
>   processor 参数队列否则 GUI 拧了听不见，并经 plugin.param 事件 150ms 合并持久化到
>   pluginParams —— 卡片滑杆同步）；LV2 无 Cocoa UI 生态，明确报「无原生界面」。
> - **核进程架构**：runCore 的 stdin 命令循环挪后台线程，主线程跑 NSApp(.accessory)
>   （无 Dock 图标）；无图形会话（SSH/CI）保持旧行为、open 明确报错。
>   **实测坑：JUCE 系插件（Surge/Vital，CLAP/VST3 生态大头）把「消息线程」锁定为首次
>   实例化线程** —— 实例建在控制线程时 guiCreate 的 MessageManagerLock 与控制线程的
>   main.sync 互等死锁（sample 抓栈实锤）。修：有图形会话时实例创建/最终释放全部路由
>   AppKit 主线程（与 DAW 宿主一致）。窗口关闭/节点删除/换插件联动（reconcile → 主线程
>   sync 收敛窗口 + plugin.gui 事件 → SSE ambient → 按钮复位）。
> - **触控板缩放降灵敏**：bindZoomWheel 旧实现每个 wheel 事件固定 ±10%（捏合每秒几十个
>   小 delta 事件 → 一捏冲顶）；改 exp(-ΔY·0.0035) 比例步长（捏合平滑微步、单齿滚轮仍
>   ±10%），setZoom 舍入 1%→0.1%（低倍率端 1% 舍入会整段吞掉乘法微步）。
> - 验证：真核冒烟双格式（Apple AU AUBandpass + Surge XT Effects CLAP）：开窗/幂等重开/
>   关窗事件回流/未加载报错/删节点自动关窗全过；后端 147→148（plugin-gui 全链路 +
>   非插件节点/未知节点拒绝，假核 plugin.gui.open/close + 事件）；GUI ALL PASS。
>   已知：本机三款 VST3 枚举 SIGTRAP 为既有问题（HEAD 复现，见 backlog）。

> **v13.1（应用真实图标 · 2026-08-29）**：应用节点卡片左上角与添加弹层应用行显示真实 .app 图标
>（用户要求「每个卡片左上角加应用图标」）：
> - **数据链路**：核 `collectAudioProcesses` 补发 `bundle`（NSRunningApplication.bundleURL.path，
>   isApp 判定顺手复用同一查询）→ applyApps 透传 → 新端点 `GET /api/apps/icon?name=…`。
> - **解析**（src/core/appicons.js）：进程表 bundle（最可靠）→ 应用目录按名直查
>   `<dir>/<name>.app` → 浅扫描按包名匹配（60s 缓存；不逐包读 plist —— 可执行名≠包名的
>   未运行应用暂不解析，运行后由进程表兜住）；name 含 `/`/`..` 一律拒绝（防穿越）。
> - **提取**：CFBundleIconFile 的 .icns 经 `iconutil` 转 iconset 取 ~256px（确定性、无
>   QuickLook 依赖，CI/无头可跑）→ `qlmanage -t` 兜底（Assets.car-only 应用）。
>   **实测坑：qlmanage 在无头环境会挂死** —— 必须 SIGKILL 超时（5s），失败即放弃。
>   结果落盘 `<home>/icon-cache/`（键 = bundle 路径+mtime 哈希），同键请求单飞；
>   404 也带 max-age=60（抑制卡片重建的重复请求）。
> - **GUI**：`appIconImg()` 叠在通用类型图形上（load 成功才显示 `.app-icon-loaded`，
>   error 自移除 + `appIconFailed` 记名 → 重渲染不再发请求、回退通用图形）；load/error
>   不冒泡 —— 捕获阶段委托（NodePool 增删卡片，逐元素绑定会漏）。
>   **实测坑：`loading="lazy"` + `display:none` = 永不加载**（无布局盒不进视口，懒加载
>   永不触发）—— 图标必须 eager。
> - 测试：后端 146→147（icon 端点：Calculator 真提取 PNG 魔数/缓存命中/未知 404/穿越拒绝/
>   缺参 400，Assets.car-only 环境按设计跳过）；GUI 142→145（画布卡片真图标 naturalWidth=256、
>   IdleApp 回退 img 自移除、弹层应用行真图标）；fake helper 的 FakeMusic bundle 指向
>   Calculator.app —— 提取链路密闭可测。真伪核截图目检：卡片/弹层双位置、回退路径。

> **v13.0（顶级商业 App 交互对标轮 · 2026-08-29）**：按「高影响 + 中影响」清单一次落地八项，
> 全部前端（web/），服务端零改动：
> - **连线交互重构（高）**：单击 = 选中（与节点一致，Shift 加选），**双击 = 静音/恢复** ——
>   旧「单击即静音」把选中和改音频状态撞在同一手势上，直播场景误触即事故；悬停浮层升级为
>   操作条（三类连线都有「静音/恢复」，用户线另有「断开」，点按后浮层原地刷新可连续操作）；
>   静音唯一入口收敛为 `toggleFlowMute()`（双击 / 浮层 / 右键菜单共用）。
> - **系统流改琥珀色（高）**：`--flow-sys`（暗 #f0a13e / 亮 #d97706）取代红色 —— 音频工具里
>   红=削波/错误，正常系统流满屏「报警」；且红绿是色弱最难区分的一对。红色只留给录音与削波。
>   连带 orig/rec 端口、文案（红线→琥珀色线）与 canvas.emptyBody 教学更新；既有「系统流恒粗
>   1px + 圆头」的色弱冗余编码保留。
> - **右键菜单（高）**：通用 `openContextMenu`（role=menu、↑/↓ 循环、Esc/外点/失焦关闭、
>   danger 态、kbd 提示）。节点菜单 = 静音（设备类走系统静音）/重命名/复制/插件参数/最近录音/
>   固定/删除（多选时 = 批量复制/删除）；连线菜单 = 静音+断开；画布菜单 = 在这里添加节点
>   （落点=右键点，`state.addAt` 一次性消费）/整理布局/适配窗口/实际大小/全选/快捷键。
>   一次性解决 backlog「连线 tooltip 键盘可达性」（键盘路径：聚焦线 Enter 选中 → Delete 断开 /
>   M 静音，tooltip 不再是唯一入口）。
> - **一键整理 + 适配窗口（高）**：`autoArrange()` 拓扑最长路径分层 + 两轮 barycenter 往复减少
>   交叉 + 列内垂直居中，`.nudge` 过渡逐帧跟绘连线，批量 PATCH（服务端 600ms 合并 = 一步 ⌘Z）；
>   `zoomToFit()`（⌘1 / 控件钮 / 右键）取节点并集 bbox 缩放居中（上限 100%）。ZOOM_MIN 0.5→0.25。
> - **快捷键速查（高）**：`?` / `⌘/` / 设置·关于 / 画布右键打开，四组（画布/选择编辑/连线端口/
>   参数）×21 行；补 **⌘A 全选** 与 **M 批量静音**（`toggleSelectionMute`，任一未静音→全静音）。
> - **滑杆精度三件套（中）**：①点击数值 → 原位输入框（Enter/失焦提交、Esc 取消、`renaming`
>   抑制重渲染；频率段支持 1.2k 简写）；②双击滑杆 → 恢复默认（`data-default`，经 input 事件走
>   原 PATCH 路径）；③⌥ 拖动 = 0.1 步进微调。**频率滑杆改真对数刻度**（20Hz–20k 映射 0–1000）——
>   此前拇指按线性、fill 按对数两者错位，低频段挤在最左不可调；补 aria-valuetext。
> - **电平悬停 dBFS（中）**：悬停任一电平条 → 浮层实时读数（各声道瞬时 + 峰值保持，150ms 节流，
>   挂 meterFrame 零新增循环）；meter 容器 title→aria-label（防原生 tooltip 打架）。
> - **语义缩放（中）**：≤65% 卡片自动紧凑（隐藏滑杆/控件行，保留标题/端口/电平；应用节点上层
>   保留端口锚点只藏文字按钮）—— `applyZoomDom` 切 `#field.zoom-compact`，纯 CSS 零重渲染。
> - 悬停连线新增**聚焦模式**：其余连线整组压暗 0.22（`#flow-svg.flow-focus`）—— 交叉密集时
>   看清当前这条。
> - 测试：GUI 断言 123→**142 全绿**（+19：点选不静音/双击静音落库/浮层双按钮/琥珀色实测/
>   节点与画布右键菜单/整理改布局且无重叠/适配后节点全入视口/速查开关/数值 37→0.37 落库/
>   双击复位 100%/dBFS 浮层/compact 进出）；后端 146 不动全绿。真伪核截图逐面目检
>   （暗/亮双主题 × 右键菜单/速查/整理后布局/浮层/读数/紧凑态）。用户逐项指出卡片冗余文案，统一「可编辑通道数 = 下拉框 + 通道后缀，固定信息不显示」：
> - 录音机：去掉「2 路输入」副标与「2 声道输入」静态文字（录音中状态文字保留）
> - 混音器：去掉「4 路输入 → 1 路输出」副标与「输入路数」前置标签；默认输入路数 4 → 2
>   （model.js 默认值 + api.test 断言同步）；下拉框后加「通道」后缀
> - 滤波器：去掉「2 路输入 · 2 路输出」副标
> - 虚拟声卡：去掉「通道数」前置标签，下拉框后加「通道」后缀（新增 i18n sc.chSuffix，中英）
> - pnode-sub 空时不再渲染；清理弃用 i18n 键 mixer.sub / proc.sub / proc.subIn / rec.chIn
> - 全局复查：插件卡保留「厂商 · 2 进 2 出」（插件辨识所需）；设备/应用/信号发生器卡无同类冗余
> - 验证：后端 144/144；GUI 回归 ALL PASS；实机截图确认四类卡片

> **v12.5（全功能走查改进轮 · 2026-08-23）**：Playwright 连真机 daemon 逐功能走查（添加四类节点/录音+文件面板/AU 参数/Profile 菜单/设置三页签/搜索/复制/撤销/错误路径），按反馈清单逐项落地：
> - **设为系统默认输入/输出设备**（新特性）：Swift 核新增 `system.setDefault` 命令（`AudioObjectSetPropertyData` 写 `kAudioHardwarePropertyDefault{Input,Output}Device`）→ `AudioCore.setDefaultDevice` → `POST /api/system/default`（scope/hwId 校验）→ 添加弹层物理设备行悬停星标「设为默认」。真机端到端验证：默认输出切到耳机再切回，弹层徽标与画布红线实时跟随。
> - **应用 tab 降噪**：`collectAudioProcesses` 标注 `isApp`（NSRunningApplication bundleURL 非空），应用 tab 默认只列真实 .app（守护进程 arkaudiod/assistantd 等被收起，23→11 项），「显示系统进程」开关可展开（本地偏好，不多端同步）。
> - **新增节点落在视野中央**：placeVisible 列扫描从「左上起」改为「按距视口中心距离排序」，新节点不再贴右边缘/压 toast 区。
> - **Profile 行操作可发现性**：导出/重命名/删除从 hover 才显示（display:none）改为常显 35% 透明度、悬停全亮（opacity 切换无布局跳动）。
> - **toast 与弹层互撞**：弹层/设置/权限/确认框打开时 toast 层左移 420px 避让（纯 CSS `~` 兄弟选择器，依赖各 layer 的 aria-hidden 状态）。
> - **小项**：虚拟声卡行 meta 去掉冗余「sonicanvas」段（名称不再被挤成「Sonicanvas 虚…」，弃用 i18n 键 sc.managed 已清理）；⌘F 搜索占位文本精简（原完整提示被截断）。
> - **测试**：fake helper 支持 `system.setDefault` + `isApp`；+2 后端用例（路由校验/默认徽标全链路/isApp 透传）→ 144 全绿；gui-test 三处既有抖动加固（Shift 点线命中重试、拖拽源避开头部按钮、minimap 相对断言）→ 连跑 3 次 ALL PASS。
> - 验证：build:native 编译通过；真机截图逐轮比对；改动未提交。

> **v12.4（UX/架构迭代轮 · 2026-08-23）**：分支 `improve/ux-arch-iteration`，以用户+产品经理视角实机走查（Playwright 连真 daemon 截图评估），逐轮修复：
> - **toast 移至画布右上**（用户反馈）：原右下角与「添加」FAB、小地图同角互挡（截图实测 toast 直接盖住 FAB）；改顶栏下方右上角（top:56px），符合 macOS 通知惯例；层叠方向反转（column-reverse，最新在最上），入场/退场动画改为自上而下。
> - **首屏 3.5s 空白**：boot 的 loadAll 把 `/api/plugins`（子进程逐 bundle 探测，实测 3.5s）与首屏关键数据一起 await —— 全部渲染被最慢请求阻塞。改为插件目录后台懒加载（到达后局部重渲染；添加弹层/参数面板本就容忍 plugins=null），首屏 4.4s → 0.2s。
> - **插件目录 SWR**：`PluginCatalog.list` 缓存过期即阻塞重扫（TTL 120s，每个 GUI 冷启动/CLI 调用都可能命中）。改 stale-while-revalidate：有缓存先返回，后台重扫；仅无缓存或 refresh=1 阻塞。
> - **「空白配置」名不副实**：模板点击后 `seed:true` 会在系统里**额外创建一块虚拟声卡**并塞入演示节点 —— 与描述「从零开始」直接矛盾，且每次点击都泄漏一块声卡设备。改为真正空白（空画布自带「一键试听」引导）；连带修复空 Profile 无二次广播导致胶囊/画布不切到新配置的时序 bug（selectedId 赋值后补 render()）。
> - **添加弹层名称被长说明挤没**：`.pi-name` flex-basis:0 只分剩余空间，长 meta（如信号发生器行）把名称挤成「新…/信号…」。两处修复：name/meta 都改 basis:auto 按比例收缩（皆可省略、长者先让），meta 须 display:block（flex 容器内裸文本无法 ellipsis）；并精简两条过长文案（信号发生器描述、虚拟声卡快捷入口 meta）。
> - **车道布局公式漂移**：节点纵向堆叠步长 168（nodePos）与 172（add-card/add-device）并存，同栏节点越加越错位。统一 LANE_X/LANE_H 常量。
> - **过期文案**：模板「捕获系统声音」仍写「需要 BlackHole」—— 自研驱动早已自动建卡，改为「自动创建虚拟声卡」（中英）。
> - **空画布引导说明左偏**：.ce-hint max-width 限宽后未 margin:auto，说明文字跑到画布左侧。
> - **架构（web/app.js 评审 P1）**：① ~550 行点击处理 if 链（53 个 data-action）重构为 ACTIONS 分发表 + EARLY_ACTIONS 保序，handler 收至 ~12 行；② 五处滑杆防抖复制粘贴收敛为 debouncedPatch(el, ms, build)（保留各自原间隔）；③ 修正真实正确性 bug —— 防抖回调在触发时重新 selectedProfile()，用户在防抖窗口内切换配置会把参数 PATCH 到错误的 Profile，改为输入时捕获 profile id。
> - **CLI `graph` 端口数与 GUI 模型不一致**：录音机显示「2入/2出」，但录音机是纯终点无输出端口 —— chOf 增 recorder 分支只显示输入。
> - 验证：后端 142/142；GUI 回归 ALL PASS ×3（每轮改动后各一次）；实机截图逐轮比对；`sonicanvas doctor` 真核端到端自检 ALL CHECKS PASSED。


> **v12.3.1（设置切 tab 不重建卡片 · 2026-08-18）**：
> - 用户反馈「切 tab 像弹出一个新弹窗」—— 根因：renderSettings 每次 innerHTML 整卡重建，
>   pop-in 入场动画重播。改为添加弹层同款模式：卡片壳（head/页签/主体三区域）只在打开时构建，
>   切 tab/切主题/切语言/偏好同步/权限变化一律走 updateSettingsDom 局部刷新（动画不重播、
>   弹窗主体不变，焦点留在当前页签）。回归：卡片壳同节点断言（打标记法）+ 82 断言 ALL PASS。
>
> **v12.3（麦克风授权修复 + 设置定高 · 2026-08-18）**：
> - **用户报告「麦克风授权貌似有问题」定位**：三因叠加 ——
>   1) AVFoundation 的 mic 状态按**归责进程链**解析：Terminal 子进程下 authorized、孤儿化 daemon
>      下 notDetermined（agent-run 里 nohup 的 daemon 随 bash 退出被 reparent 到 launchd 即失锚）；
>   2) 归责宿主无弹窗资格时 request-av **秒拒且不弹 TCC 窗**（用户点「授权」毫无反应）；
>   3) helper 退出码≠0 被 runHelper 直接 reject —— 服务端回退分支从未执行，GUI 弹裸错误。
> - **修复**：① perms.request 双通道 —— request-av 未授予且未落拒绝记录时回退 request-permission
>   （CoreAudio 直开输入设备，另一条 TCC 归责路径，实测在 Terminal 上下文能弹窗并获授权）；
>   ② helper 非零退出不再抛错（返回 granted:false + 最新状态，GUI 走引导分支）；
>   ③ GUI 检测「秒拒未弹窗」（请求失败但状态仍 notDetermined）→ 专属 toast 引导系统设置；
>   ④ 权限行未授权态恒给双按钮（授权 + 系统设置 —— 被拒前也有逃生口）。
> - **设置 modal 定高**（用户要求「切 tab 大小不变，超出用滚动条」）：height: min(560px, 视口-40)
>   + .st-body flex:1/min-height:0 —— 三 tab 高度全等（回归断言 560/560/560）。
> - 回归：后端 115/115；GUI 78→81 断言 ALL PASS；真核 REST 实测 mic 请求优雅返回
>   granted:true（已有授权 0.15s 短路；弹窗/引导两分支另证）。
>
> **v12.2（设置弹层重设计 · 2026-08-18）**：
> - **分 tab**：设置弹层从「三 section 纵向长滚」改为 通用/插件/关于 三页签（复用 seg 分段控件视觉）；
>   权限不再占主体 —— 头部常驻状态 chip（缺失=警示可点开引导，就绪=绿标）。
> - **权限引导独立弹层**（用户要求「初次使用清晰提示、减少干扰、权限独立」）：首用自动弹
>   盾牌引导（标题+一句话价值说明+授权行+稍后再说），全部就绪轮询检测后自动收起；
>   从设置进入先关设置不叠层；Esc 链 权限→设置→画布；焦点陷阱抽公共 `trapFocusIn` 供两弹层共用。
> - 测试：fake helper 补 `perm-status` 模式（notDetermined → 授权按钮可见，此前密闭环境权限态
>   拿不到导致 chip 断言失真）；GUI 回归 70→78 断言 ALL PASS ×2（tab 切换/四格式开关/关于行/
>   chip 开引导/稍后再说关闭）；后端 115/115；真核浏览器评估：三 tab ARIA 正确、chip 反映真实
>   「就绪」态、引导弹层文案完整、Esc 链两级关闭验证。
> - 评估备注：IAB 自动化对该页 modal 的 ref 点击会失配（重渲染换元素），坐标试探可能误触
>   chip —— 交互语义以无头 Playwright（真点击、自动重解析）为准。
>
> **v12.1（VST3 + 格式开关 · 2026-08-18）**：
> - **VST3 落地**（用户目标「增加 VST3 插件的支持，并且在配置中可以选择启用某一类型插件，默认都启用」）：
>   `native/vst3_host.swift` —— 不链接 SDK：C++ COM 对象 ABI 上就是「对象指针→vtable 指针→函数指针数组」，
>   按 pluginterfaces 头文件的声明顺序用 Swift 直调 vtable 槽位（此前判断「Swift 无法 import C++ 接口」
>   只对「import SDK 头」成立，vtable 直调绕开了整个问题）。
> - **格式开关**：pluginClap/pluginAu/pluginLv2/pluginVst3 四布尔偏好（默认全开；PUT /api/preferences
>   多端同步）—— 关格式 → /api/plugins 过滤 + GUI 分组隐藏 + 设置弹层开关（与 meters 等开关同 handler）。
> - **实测要点（VST3 的坑，全部真机校准）**：
>   1. **macOS 模块生命周期**：必须先 `bundleEntry()` 再 GetPluginFactory —— DPF 在 bundleEntry 里建
>      插件描述符（sPlugin）并生成类 TUID，不调则 getClassInfo 内空指针 SIGSEGV（首崩根因；Windows=InitDll/
>      Linux=ModuleEntry）。
>   2. **IID 字节序**：macOS 分支 COM_COMPATIBLE=0，FUID 打包 = 4×uint32 **各自大端**（与 Windows GUID 不同）。
>   3. **结构体字段顺序按官方头逐一核对**（想当然必错）：PClassInfo 的 name@52（不是 24）；
>      BusInfo 的 name 在 busType **前**（name@12 占 256B、busType@268）；**ProcessData 有
>      inputEvents/outputEvents 两个字段**（80 字节、ctx@72 —— 漏掉会越界读崩溃）；
>      **IParameterChanges 有三个方法**（count/getData/addData，不是两个）。
>   4. dlsym 函数符号与 LV2 同规则：返回值即函数地址，unsafeBitCast 直调。
>   5. 参数换算：IEditController 的 normalizedParamToPlain/plainParamToNormalized 让 GUI 滑杆显示
>      真实值域（0-100% 而非 0-1）；ParamID=uint32 与其余三格式同键型，零转换。
> - **交叉验证**：Dragonfly Hall VST3 与其 LV2 版输出 RMS 逐位一致（0.2266/0.1325）—— 两套宿主互证。
>   后端 113→115（+VST3 模型/偏好过滤密闭 + 真实 VST3 DSP）；GUI 回归 ALL PASS（+VST3 分组/行断言）；
>   真核目录 56 插件（5 CLAP + 25 LV2 + 4 VST3 + 22 AU）；偏好关 AU+VST3 → 目录/分组即时收窄、恢复全开。
> - **环境坑**：GitHub 直连 clone（expected packfile）/codeload tarball 被截断（14 条目）—— 经
>   ghproxy 镜像取 tarball + vst3sdk 的 pluginterfaces 是独立子仓库（vst3_pluginterfaces）。
>   IAB 浏览器点击 label 转发 checkbox 不触发（自动化限制，语义链密闭测试覆盖）。
>
> **v12.0（多格式插件系统 · 2026-08-18）**：
> - **AU + LV2 双格式落地**（用户目标「再考虑添加 lv2、AU 插件的支持」→ 全做）：v11 的 CLAP 骨架上
>   抽出 `GraphPluginInstance` 协议（`native/plugin_host.swift`：统一交错进出签名 + 格式身份实例缓存 +
>   扫描聚合），三格式差异收敛在各自宿主文件（clap_host / au_host / lv2_host）。
>   AU：系统 AudioToolbox 零 vendor；身份=组件三元组 4CC；参数 Get/SetParameter（最简）。
>   LV2：**无 vendor 头** —— LV2_Descriptor 等 ABI 结构 Swift 直定义（全指针布局）+ 自研 Turtle
>   子集解析器读 manifest（不实例化即可列目录）+ urid/options/worker 三 features + 控制端口参数。
> - **实测要点（三格式的坑）**：
>   1. AU `AudioUnitRender` 直接往 ioData 塞输入 → `-10876 kAudioUnitErr_NoConnection`：
>   Apple 效果器要求有输入供给——`kAudioUnitProperty_SetRenderCallback`（注意是 SetRender**Callback**
>   非 SetInputCallback，后者是 AUNode 图 API）在 input scope element 0 回调喂数，ioData 只承载输出。
>   2. LV2 `lv2_descriptor` 是**函数**：dlsym 返回值即函数地址，必须 `unsafeBitCast` 到
>   `@convention(c)` 类型直接调用——不能像 clap_entry（结构体变量）那样 assumingMemoryBound 解引用
>   （把指令字节当指针跳转 = SIGSEGV，本次 LV2 首崩根因）。
>   3. LV2 options feature：**data 直接指向 option 数组**（非包装结构），option 是 6 字段
>   （ctx/subject/key/size/type/value）32 字节/项——与"想当然"的 {context, options*} 包装完全不同，
>   按 DPF vendored options.h 手工写字节布局后 DPF 才认（key 是经宿主 urid map 的 ID）。
>   4. DPF 系（Dragonfly）必需 features：urid map + **options（sampleRate/blockLength）+ worker
>   schedule**（混响 IR 异步加载）——worker 要宿主线程跑 work()、回包下拍 run 后递送 work_response。
>   5. carla.lv2 在第三方宿主内实例化 SIGSEGV（audiofile 等）—— LV2 探测**逐 URI spawn 子进程**
>   实例化验证，崩溃只损失该插件条目不连坐；乐器/超限插件带 error 被 GUI 隐藏。
>   6. macOS 无 LV2 分发约定（Dragonfly 官方 pkg 只装 AU/VST3/CLAP）—— 测试用 LV2 从源码构建
>   （git clone --recursive + make，DPF 出全套 .lv2）装入 ~/Library/Audio/Plug-Ins/LV2。
> - **真实 DSP 三格式验证**（plugin.test.js）：CLAP Dragonfly dry/wet、AU AULowpass 截止 200Hz
>   衰减过半（Apple 系统自带恒可跑）、LV2 Dragonfly dry_level 端口。后端 110→113；GUI 回归 66/67→
>   **70 断言 ALL PASS（两次复跑稳定）**；模拟用户评估（真核 daemon + 浏览器黑盒）：三格式分组
>   （22 AU + 5 CLAP + 13 LV2）/添加 AUDelay 上画布（ref.format=au 落库）/参数面板 4 滑杆/
>   滑杆 PATCH 落库（50→60）全过，真核日志无插件报错。
> - **遗留 zoom 拖拽用例修复**：根因 = 长流程把首卡推到内容 y≈1413（视口外），测试「回滚顶部即
>   目标在顶端」的假设失效（elementFromPoint=null，拖拽从未启动）—— 改 `scrollIntoViewIfNeeded` +
>   有界重试（防 renderMain 重建清滚动的竞态）。功能本体自始无回归。
> - **评估环境备注**：IAB 浏览器自动化对高频 SSE 重渲染页面 Playwright 点击会卡 actionability
>   （元素 churn），走 dom_cua 节点路径/坐标点击稳定 —— 真实用户不受影响（gui-test 无头全绿）。
>
> **v11.0（CLAP 插件系统 · 2026-08-18）**：
> - **通用音频插件落地（CLAP）**：Swift 核内宿主（`native/clap_host.swift`，vendor MIT 头于 `native/clap/`）
>   —— dlopen(.clap 内层二进制) → factory → create/init/activate → 图内 `process()`（平面缓冲 +
>   参数事件）；实例按节点键跨 mix.set 采纳复用（重编译不打断混响尾），退役延迟 1s 拆除。
>   控制面 `kind=plugin` 节点 + `/api/plugins` 目录（子进程扫描，崩溃隔离）+ GUI 插件 tab 第三方分组、
>   节点卡参数面板。测试 96→110（插件密闭 9 + 真实 Dragonfly DSP 集成 1）；模拟用户评估 9/9（真核）。
> - **实测要点（选型+宿主契约的坑）**：
>   1. `clap_plugin_params` **没有 set_value** —— 参数只能以 `clap_event_param_value` 事件经
>      process() in_events 递送（控制线程入队、音频线程排空）；CLAP 1.2 头文件里翻不到 set_value 是对的。
>   2. `clap_process.audio_inputs_count` 是**端口数**不是声道数（DPF 按端口索引 buffer 数组，
>      误传声道数 = 越界读栈 = SIGSEGV，本次唯一真实崩溃根因；参照 minihost 写 `1` 才对上）。
>   3. `start_processing/reset` 是 [audio-thread] 语义，控制线程直调会被 JUCE thread-check 记
>      host-misbehaving（实测 Airwindows）—— start_processing 已改首次 processBlock 懒调用。
>   4. 选型：CLAP（纯 C ABI/MIT/事件制参数）> AUv2（二期可选）>> LV2（mac 无分发约定+宿主负担重）、
>      VST3（C++ COM 接口 Swift 无法 import）。
> - **环境坑重演（v10.10 同族，本次连环触发）**：swiftc 原地覆盖 /tmp 测试二进制 → syspolicyd 校验
>   楔死全部**新派生进程**（dlopen/chromium.launch/sample 均 U 态挂死，SIGKILL 无效）——
>   **恢复 = `codesign -f -s - <binary>`**。本次教训：/tmp 反复编译同一文件名即触发（不止 bin/ 原地覆盖）；
>   chromium 一旦楔死**重签也救不回**（机器需重启）—— 但实际本次会话末系统自行恢复，chromium 复活，
>   GUI 回归补跑完成：**66/67**（插件断言 9/9 全过：分组/添加上画布/参数面板/PATCH 落库/乐器隐藏）；
>   唯一 FAIL 为既有「缩放拖拽跟手」用例 —— 长流程状态污染（最小复现 delta=100/50 功能正常，
>   与插件功能无关，待后续轮定位污染源）。
>   排障思路沉淀：进程 U 态 + 无 crash report + curl daemon 不响应 → 先查签名校验楔死，别急着怪代码。
>
> **v10.11（收尾轮 · 2026-08-17）**：
> - 测试补齐：`/api/record/files`（排序/非 wav 排除/穿越拒绝）与 `userHidden TTL` 直测 —— 后端
>   88→96 项；修正 autolife 头注释与实现/README 一致（60s TTL，非「本会话」）。
>   （测试坑实录：`fs.utimesSync` 数字参数单位是**秒**，传毫秒值会溢出为 2^63 钳制 —— 须传 Date。）
> - CLI：`node set` 回显节点位置 `@(x,y)`（脚本化摆位/批量恢复无需另查 API）。
> - 长跑复测：emit 泄漏修复 + 流式录音双生效 —— 核 43 分钟 RSS 11.2MB 平稳
>   （对照会话初期 33 分钟 39MB、静置 +11MB/5min）。
> - architecture.md 同步 record 流式写盘与最近录音端点；README 计数 96。
>
> **v10.10（环境坑实录 · 2026-08-17）**：
> - **重编译后二进制派生楔死（syspolicyd 校验陷阱，与已知「ad-hoc 签名 TCC 失效」同族）**：
>   `swiftc` 原地覆盖 bin/sc-audio 后，新派生进程（graph-selftest/list）全部卡 U 态
>   （uninterruptible，SIGKILL 无效），连带 chromium/python3 等多进程派生一并楔死；
>   已在跑的进程不受影响。**恢复手段：`codesign -f -s - bin/sc-audio` 重签名即解**（刷新
>   校验记录）。建议 build:native 后统一补一步重签名；派生楔死时先怀疑签名校验而非代码回归
>   （本次一度误判为测试/代码挂起）。
>
> **v10.9 落地（流式录音 + 可访问性轮 · 2026-08-17）**：
> - **RecordState 流式写盘（#5 落地）**：占位 WAV 头 + 音频线程只入小缓冲（ioLock，阈值 8192 帧）
>   + writer 串行队列异步转 Int16 落盘 + 停止回填 RIFF/data 长度。取代全量驻内存 + 600s 截断：
>   实测 29s 录音核 RSS 增量 0MB（旧 ~11MB）、WAV 头/时长/rms 完整（0.288 = tone 0.4×0.707）、
>   时长上限消除；创建失败改为启动即报错（旧实现停止时才写盘、失败全丢）。
> - **可访问性（Tab 走查 14 停留点审计）**：滑杆/复选/下拉 focus-visible 焦点环；连线聚焦 =
>   可见线条 3px 加粗（保持 v9.1「不给 14px 命中区着色」约定）；设置弹层 Tab 焦点陷阱
>   （此前 24 次 Tab 全部逃出到背景画布）+ 打开即移入焦点 + Esc/关闭焦点回开启按钮。
> - 多 Profile 边界：10 行下拉滚动/当前高亮/末行可达 ✓；**重名 Profile 允许**（下拉以
>   「N 节点 - M 连线」消歧，保持不改语义）；删除生效中 Profile 引擎/GUI 优雅回退（此前已验）。
> - SIGILL 复现尝试（时间盒）：core dump 开启 + 26 轮 doctor/Profile 切换 churn —— 当前二进制
>   零崩溃（emit autoreleasepool 修复后稳定性显著改善；此前崩溃均发生在旧二进制）。残留竞态
>   未再复现，观察继续。
>
> **v10.8（长跑巡检轮续）**：
> - **尝试修复换图拆除期核崩溃（SIGILL/SIGBUS，v9.2 已知残留）→ 失败回退**。崩溃报告定位：
>   IOThread → render callback 内 EXC_BAD_ACCESS（IOProc 对 CoreOutput/CoreSource 为 passUnretained
>   非持有引用，对象随 stop 即释放）。两次方案均回归：① 延迟销毁硬件 —— coreaudiod 复用 ID，
>   旧闭包销毁新对象（doctor 3/4 失败）；② 仅延长对象生命周期 —— 反而使 SIGILL 变确定性。
>   均已回退；拆除竞态根因（可能在 coreaudiod 代理层）未解，看门狗 1s 自愈兜底。
>   doctor 电平检查加「图稳定重试」容忍自愈窗口（连跑 6 次 4-6 过 → 3/3 稳定）。
>
> **v10.7 落地（长跑巡检轮 · 2026-08-17）**：
> - **修复：音频核稳态内存泄漏（~130MB/h，长时间运行必 OOM）**。静置 5 分钟 RSS +11MB 复现；
>   \`leaks\` 0 泄漏但 \`heap\` 实证 16196×4KB 存活 NSConcreteData + 同数 _NSJSONWriter —— 与
>   emit() 事件数精确吻合。根因：emit() 从音频 IOProc / mixLoop 线程调 JSONSerialization，
>   这些线程无 autorelease pool，Foundation 临时对象永久滞留。修复：emit 内包 autoreleasepool；
>   重编译后 4 分钟 +52KB（原 +11MB/5min，~200 倍改善）。
> - **修复：\`sonicanvas dsp-test\` 双重失效**。命令表键 dspTest(驼峰) 与调度查找 'dsp-test'(kebab)
>   不匹配 —— 命令从未可达（README/帮助均写它）；修好后暴露断言读错计量总线（device=处理前，
>   应读 output=处理后），滤波抑制/静音归零两条检查自始未真正生效。现 5/5 过（3kHz 经 300Hz
>   低通 -40dB、静音输出=0 首次被验证）。
> - 巡检基线：daemon 0.3% CPU / 66MB 稳定；核修复后 12MB 平稳。WebKit(WKWebView 壳内核)
>   全功能走查通过（缩放/拖拽/连线）；25 节点压力画布真实拖拽 60fps 零掉帧（EdgePool 收益）。
> - a11y：Profile 行操作（重命名/删除）按钮 focus-within 也显示，键盘可达。
>
> **v10.6 落地（第二轮体验迭代 · 2026-08-17）**：
> - **画布缩放**：⌘/Ctrl+滚轮以指针为锚缩放（0.5–1.6，锚点内容不动），⌘+/⌘−/⌘0 快捷键 +
>   左下角控件（−/百分比/＋）；拖拽/框选/端口连线/可视区落位全部 zoom 感知
>   （内容位移 = 视口位移 / zoom，黑盒实测精确）；renderMain 重建 #field 后 transform 重应用。
> - **doctor 录音检查升级为内容断言**：tone 播放期间录音，读回 WAV 算峰值（近静音即失败——
>   原来只查帧数，帧数只能证明 driveMix 在跑、不能证明音频到达）。
> - **GUI 模块化第一步**：抽出 `web/lib/`（dom / icons / net / zoom 四模块，约 110 行）；
>   zoom 模块用 ES module live-binding（`export let canvasZoom`）+ 重绘回调注入
>   （`setZoomRedraw`），app.js 全部调用点零改动 —— 为后续按此结构继续拆分（settings/flows/meters）铺路。
> - 回归：后端 88/88、GUI 55 断言 ALL PASS（新增缩放 4 项）；长时间运行巡检
>   （daemon 0.2% CPU / 64MB 稳定；核 4.7% / 39MB，增量来自录音缓冲驻留 = 已知 #5）。
>
> **v10.5 落地（体验迭代轮 · 2026-08-17，全程黑盒体验驱动）**：
> - **修复：tone 测试音注入无声（严重）**。根因：`audiocore.tone()` 压入图的临时节点缺 `source` 键 ——
>   核内 `driveMix` 靠 `node.source` 找源，拉不到即输出全零（实测录音机录出的 WAV rms=0 复现）。
>   fake-helper 不校验该字段，既有测试全绿 —— 补回归用例直测图构造（core.test）。
> - **修复：doctor 自检破坏现场**。doctor-main 以 active:true 抢占生效 Profile，清理删除后
>   `activeProfileId` 留 None —— 用户路由静默停止。现在记住原生效 Profile 并在结束时恢复；
>   电平检查改 tone 驱动链路（读表须在 tone 播放窗口内，且不再依赖麦克风权限）。
> - **修复：录音文件名时间戳用 UTC**（本地 0 点后文件名显示"昨天"）→ 改本地时间。
> - **修复：滤波器频率滑杆交互后 `--fill` 被设成线性值当百分比**（如 6060%）→ 对数刻度公式与模板渲染统一。
> - **修复：设置「关于」版本显示 v—**。`/api/health` 暴露 `appVersion`（package.json）、
>   核 `status()` 透传 hello.version；版本行显示应用版本，核状态行附「协议 v3」。
> - **改进：节点标题两行显示**（原单行省略号截断 "MacBook Pro Spe…"），端口 50% 定位天然适配高度变化。
> - **改进：最近录音入口**。录音机节点新增文件夹按钮 → 弹层列 recordings 目录（新→旧 20 条，
>   名称/时间/大小），点击行 Finder 定位；服务端 `GET /api/record/files` + `POST /api/record/reveal`
>   （路径穿越防护）。此前录音保存后只有 toast 一闪、文件深藏 `~/.sonicanvas/recordings` 无法找回。
> - **改进：节点拖拽边缘自动滚动**。指针停住在边缘也按帧持续滚动（rAF 循环），节点可拖出
>   当前可视区、画布随之扩展（虚拟上限 12000×9000）—— 此前节点被钳制在视口内放不下。
> - **重构：连线渲染改 retained-mode EdgePool**（不一样的内设计）。按 key 复用 `<g>` 只更新
>   差异（d/class/label/dot），替代每次 render 全量重建 SVG：悬停态跨渲染保留、动画相位与
>   平滑电平连续（SSE 高频刷新不闪烁归零）；svg 被 renderMain 重建时池整体失效自愈。
>   连线层行为不变（45 项 GUI 回归全过 + 实机黑盒走查）。
> - 回归：后端 88/88（+1 tone 图构造用例）、GUI ALL PASS；实机验证 QQMusic→混音器→录音机
>   全链路真实音频（录音 rms 0.29）、多窗口 SSE 同步、AutoLife 删除后自动恢复。
>
> **v10.4 落地（手动/自动生命周期统一）**：未 pin 且无连线的设备/应用节点，**手动与自动来源同一规则** ——
> 活动在 → 保留，活动不在 → 立即移除（回收循环不再区分 origin；此前“手动节点永不自动移除”作废）。
> 插件节点仍手动管理；pinned/有连线 = 采纳永不移除。
>
> **v10.3 落地（生命周期简化 + 选中强化 + 可视区落位）**：
> - **生命周期规则简化为「自动节点存在 ⇔ 活动存在」**：删除 60s 宽限回收、dismissed 记忆、
>   红线锚点豁免三套叠加机制（约 -50 行）—— 活动在 → 保留（含停用配置）；活动停 → 立即移除；
>   pinned/有连线/手动/插件节点永不自动移除（删除是用户的事）。
> - **修复虚拟声卡驱动节点反复出现/不消失**（BlackHole/WeMeet/Teams 一类）：`_runningInputs` 排除
>   双向设备（虚拟驱动形态）+ 扩展虚拟名判定 —— 驱动常驻 running 不再被当作“使用中的麦克风”。
> - 连线选中强化：加粗 4px + 解除 mute 变浅 + 辉光拉满（覆盖 mute 规则）。
> - 新增节点优先落在**当前可视区**（左上角扫描空位，放不下回退泳道）。
>
> **v10.2 落地**：
> - **停用配置后正在使用的节点不消失**：AutoLife 回收判定改为“活动是否仍在”（desired 对全部 Profile 生效，
>   添加仍限生效 Profile）—— 录音来源/播放去向/默认输出/running 输入设备在停用后保留，活动真正停止才回收。
> - `_runningInputs()`：正在被外部进程使用的物理输入设备（running、非本核采集、非环回/自建聚合）并入
>   desired 与红线锚点 —— 无录音归因的“使用中”麦克风也不再因未采纳/停用而消失。
>
> **v10.1 落地**：
> - **AutoLife 自动节点也不覆盖既有节点**：服务端落位 `freeSpot`（与 GUI placeFree 同一算法 —— 泳道位置被占
>   （手动拖动过/高度不一的节点挡路）时向下/换列扫描空位；修复 External Microphone 叠在 BlackHole 输入之上一类问题）。
> - **停用配置显示统一**：去掉整体变灰与强制虚线 —— 节点正常显示；连线沿用三维规则：未生效配置不编译进核，
>   用户连线一律无流 = 正常颜色虚线待命；红线（系统默认流）与配置生效无关，按实际播放/录音绘制。
>
> **v10 落地（画布占位与多选）**：
> - **新增节点不重叠**：所有手动添加路径（设备/应用/插件/文件选择/模板）经 `placeFree` → `findFreeSpot`
>   （先向下逐行、再左右换列扫描空位，障碍含全部节点矩形 + 14px 间距）。
> - **拖放挤开**：拖拽落点压住其它节点时，被压节点沿推离主轴方向挤到空位（`.nudge` 220ms 动画），
>   障碍集合含全部静止节点 + 拖拽组 + 已挤开节点（防连锁叠压），位置持久化。
> - **多选**：选择模型改为 `{nodes:Set, edges:Set}`——点击选中，Shift/⌘ 加选减选（节点头/卡片/用户连线），
>   空白处左键拖动框选（`#marquee` 实时预览，交叠判定节点矩形 + 用户连线 BBox；红线系统流不可选删），
>   Delete 批删（含节点连带边，容错竞态）；多选节点可整组拖拽（保持相对位置）。
> - 回归：后端 85/85、GUI ALL PASS（新增占位/挤开/框选/批删 6 项断言）。
>
> # 代码反馈（v9 · feedback 落地轮）

> **v9.6 落地（文件选择 + 录音端口轮）**：
> - 「应用未运行？+ 添加」改为**原生文件选择对话框**（POST /api/apps/pick：osascript choose file，
>   默认目录 /Applications，UTI com.apple.application-bundle，单飞守卫，取消返回 {canceled}；
>   body.path 直解析供测试/CLI）—— 替代上一轮的已安装列表扫描（/api/apps/installed 已移除）。
> - **修复：录音应用看不到输入端口**。录音中的应用节点现在渲染输入端口（数量 = 实际录音声道，
>   data-recport），系统录音链路红线锚定到端口（缺失时回退卡片左缘）——此前只有 REC 徽标、
>   红线悬空锚在卡片边缘。实机验证：Audacity 录音中 2 端口 + 2 红线。
>
> **v9.5 落地（应用 tab 改造轮）**：
> - 移除添加弹层应用 tab 的「想要捕获全部系统声音？启用系统声音捕获」入口及 pop-sys 相关代码
>   （sysroute 能力保留在 CLI 与「捕获系统声音」模板，不由此入口触达）。
> - 新增「应用未运行？+ 添加」：`GET /api/apps/installed` 扫描 /Applications 与 ~/Applications
>   （plutil 读 CFBundleExecutable 作为路由名，回退 bundle 文件名；60s 缓存）—— 未运行应用
>   可先上画布，节点按可执行名绑定，应用启动播放后 tap 自动挂载（与既有按名路由语义一致）。
>
> **v9.4 落地（连线显示规则统一轮）**：
> - 新规则三维正交：**颜色 = 类型**（绿=用户 / 红=系统默认流，与状态无关）；**虚实 = 有无音频数据**
>   （实线=有流，虚线=仅连接配置待命）；**深浅 = mute**（节点或连线静音 → 同色变浅：线 0.42 透明度 +
>   辉光/圆点由 JS 压低，不再变灰、不再由静音决定颜色）。
> - 修复：设备节点的系统静音（如麦克风 inputMuted / 输出 outMuted）此前不淡化其连线 ——
>   `isNodeMuted()` 统一纳入 params.muted 与设备系统静音（实机验证：mic 静音后绿实线 1.0 → 0.42）。
> - 未播放应用的连线：正常颜色虚线；mute 后同色变浅（gui-test 用例 IdleApp）。
>
> **v9.3 落地（mute 语义统一轮）**：
> - 应用节点「默认输出」开关改为喇叭图标按钮（与音量行 mute 同一样式：开 = speaker，关 = speakerOff + 高亮）。
> - **mute 统一语义**：节点/连线静音 = 0 数据流而非断流 —— 连线保持灰实线（动画照常，`computeLive`
>   不再被 mute 门控；源节点静音的连线并入 line-muted 视觉）；节点静音不再降低卡片透明度。
> - 核内源 meters 改为**增益前计量**（driveMix 用 pull 缓冲）：节点静音只哑化输出，电平条仍反映源信号
>   （DSP 用例：静音源下游 0、源 meters >0.1；GUI 不再按 muted 置零）。
> - **修复：`listPhysical` 非刷新路径不看常驻核**（起一次性真 helper，失败/与核不一致会导致 GUI 节点
>   解析失败、连线误判无流全虚线）—— 现核内设备表优先，一次性 helper 仅兜底。
>
> **v9.2 落地（graph 分析轮，三个根因修复）**：
> - **修复：红（默认输出）连线凭空消失**。根因：红线的落点是 AutoLife 自动加的"播放去向/默认输出
>   设备节点"，该节点未 pin 无连线，60s 宽限后被回收且记入 dismissed（活动期内不复活）——锚点没了
>   红线跟着消失。修复：`autolife.reconcile` 引入红线锚点集合（播放归因输出 + 有播放时的默认输出 +
>   录音归因输入），锚点不参与宽限回收、dismissed 不适用（回归用例见 autolife.test）。
> - **修复：sysroute 链路音量骤降 ~24 倍**。根因：BlackHole 环路的输出侧 + 输入侧各有一次设备音量
>   （感知曲线，0.62×0.62 ≈ -27dB 实测标定）。修复：sysroute on 时强制环回设备双 scope 音量 1.0
>   （记录原值，off 恢复；真实聆听设备不受影响）；环路标定方法：0.8 正弦 play→capture 对拍。
> - **修复：切图偶发音频核死锁（命令全超时）**。现象：切 Profile 后 mix.set/capture.start/tap.start
>   全部 3s 超时、图瘫痪。修复：`syncGraph` 连续 3 轮全量同步失败 → SIGKILL 核走既有退避重启。
>   （死锁的 Swift 侧根因未深挖——看门狗先保可用性。）
> - 排查工具修正：仓库根 `test.wav` 原是全零静音文件（误导校准），已重写为 0.5 幅度 440Hz 16bit PCM。
> - 已知残留：应用在系统默认输出反复切换后，其输出流可能变"僵尸"（进程表显示在播但流无数据）——
>   需暂停/恢复播放或重启应用重新拉流（QQMusic 本轮即如此）。
>
> **v9.1 落地（用户反馈轮）**：
> - **修复：应用节点电平条不动（严重）**。根因在 b0c90cc 引入的被动电平巡检 `managePassiveMeters`：
>   tap 聚合设备（sonicanvas 自建、正在 IO）被当成"被外部使用的输入设备"，巡检在同一聚合上再开只读
>   IOProc，把 tap 的数据回调顶掉 —— tap 建立后 ~0.3s 起 IOProc 不再被调用（应用照常发声、电平恒 0、
>   一次性 tap 命令正常，极具迷惑性）。修复：被动电平跳过本核 capture/tap 已占用设备与 `sonicanvas*`
>   私有聚合（`sc-audio.swift managePassiveMeters`）。诊断手段：IOProc 回调计数 + ring 水位临时日志。
> - tap 因 mute/pid 变化重建时，停止后留 250ms 拆除缓冲再重建（coreaudiod 异步拆除的竞态余量）。
> - 偏好默认值对齐：服务端空值不再反向覆盖客户端（flowAnim/meters/autoOnboard 默认 true）——
>   此前 `/api/preferences` 默认全 false，会把 GUI 的电平条/动画关掉（"电平看不到变化"的另一成因）。
> - **删除保护**：新增偏好 `allowDeleteActive`（默认关）——正在播放/录音的应用、使用中的设备节点
>   不可删（服务端 400 + 提示"正在播放/录音，不能删除"），开启后放行（`assertNodeDeletable`）。
> - **点击连线不再出现大矩形框**：`.flow-hit` 命中区 focus 不着色（选中反馈只加粗可见线条）。
> - 文案：权限提示简化为「权限授予给 Sonicanvas」「按应用捕获声音所需」；「连线流动动画」→「流动动画」；
>   添加弹层应用 tab 去掉整段说明文本，只留轻量"想要捕获全部系统声音？"入口行（`.pop-sys`）。
>
> **v9 落地（本文档驱动）**：
> - ✅ 偏好下沉 daemon：`GET/PUT /api/preferences`（布尔白名单，随 config.json 持久化）+ SSE `preferences` 广播；
>   GUI 开关双写（本地 + 服务端），多端即时同步；AutoLife 感知 selfNode，服务端过滤 sonicanvas 自身进程（#一2）
> - ✅ GUI 自动化回归固化：`scripts/gui-test.mjs`（密闭 fake-helper daemon + Playwright 无头）+ `npm run test:gui`，
>   33 项断言（主题/语言/音量行/连线/设置交互/偏好同步/无 JS 错误）+ 截图产出；debug-ui.mjs 标注为弹层冒烟（#一1/#二4）
> - ✅ UI 错误上报：`POST /api/log`，doAction 捕获的异常 fire-and-forget 落 daemon.log（#一8）
> - ✅ 削波指示：电平峰值 ≥0.985（≈ -0.13 dBFS）→ 通道条红框 1.2s（#9）
> - ✅ 壳崩溃自愈：daemon 意外退出 → 静默退避重启（1s..5s 共 5 次，就绪后清零），连续失败才弹窗（#12）
> - ✅ 删除 `add-device` 的 `cap:'both'` 死代码（#二2）；popover 抽公共底座 `openPopoverBase`（#二3）
> - ✅ 进程表 `devices` 冗余字段在 `audiocore.applyApps` 标 deprecated（#二5）
>
> **v9 明确不做**：RecordState 环形缓冲（#5，Swift 大改独立轮次）、ambientSweep 差分（#6，收益小）、
> Developer ID 签名公证（#7，需开发者账号）、设备控制批量接口（#10，v7 拆分节点后 UI 已无两连发场景，obsolete）。
>
> v8 落地：dark/light/auto 三态主题（CSS token 整组覆盖，`html[data-theme]`）、zh/en 双语（`web/i18n.js` 词典 + `t()`，设置里即时切换）、
> 节点音量行统一为单行（滑杆 + 百分比 + 静音图标；设备节点带「系统」文字徽标，替代旧 ⌘ 图标）、
> 文案全面用户视角化（「原输出」→「默认输出」，去除 taps/0 数据流/pid 等工程词；「生效」→「启用」）。
> 以下为 v7 时期工程观察快照，多数仍有效。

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
| daemon 无宿主管理 | ✅（部分）Sonicanvas.app 壳拉起/SIGTERM 收割 + 孤儿看门狗（`sonicanvas-app.swift` / `main.js`）；v9 补静默退避重启 |
| GUI 状态位冗余（daemon/实时核） | ✅ v7 header 只剩 生效/Profile 胶囊/设置，状态信息进「设置 → 关于」 |
| GUI 无自动化测试（一1） | ✅ v9 `npm run test:gui`（密闭 daemon + Playwright，见文首） |
| 设置仅 localStorage（一2） | ✅ v9 `/api/preferences` + SSE + AutoLife selfNode（见文首） |
| doAction 错误不可见（一8） | ✅ v9 `POST /api/log` 落 daemon.log |
| 电平无削波（9） | ✅（部分）v9 峰值红框削波指示 |
| daemon 崩溃自愈（12） | ✅ v9 壳静默退避重启 |
| add-device both 死代码（二2） | ✅ v9 删除（服务端 API 保留兼容） |
| 两套 popover（二3） | ✅（部分）v9 `openPopoverBase` 公共底座 |
| debug-ui stub 半成品（二4） | ✅ v9 标注「仅弹层冒烟」，回归走 gui-test.mjs |
| devices 冗余字段（二5） | ✅ v9 标 deprecated |
| 「静音」三语义文案（三1） | ✅ v8 「系统」文字徽标 + 双语用户视角文案 |

## 一、建议改进

### 架构

1. ~~**GUI 无自动化测试**~~ ✅ v9：`scripts/gui-test.mjs` + `npm run test:gui`（密闭 fake-helper daemon
   + Playwright 无头；33 项断言：主题/语言四组合、音量行单行、连线渲染、设置交互、偏好服务端同步、无 JS 错误；
   截图产出 `gui-test-screenshots/latest/`）。`debug-ui.mjs` 保留为弹层路径冒烟（定位见其头注释）。
2. ~~**设置项仅客户端 localStorage**~~ ✅ v9：偏好下沉 daemon —— `GET/PUT /api/preferences`
   （布尔白名单 `flowAnim/meters/selfNode/autoOnboard`，随 config.json 持久化）+ SSE `preferences` 广播；
   GUI 双写（本地缓存 + 服务端），多端即时同步；AutoLife 感知 selfNode，服务端过滤 sonicanvas 自身进程
   （`autolife.js` SELF_APP_RE，与 GUI 同源）。主题/语言仍为客户端观感（本地）。
3. **被动输入电平的盲区**（`sc-audio.swift` passiveAccum）：无麦克风权限时输入是数字静音
   （rms=0），UI 无法区分「静音」与「没权限」；多 buffer 非交错输入只测首 buffer（罕见，可接受）。
   （设置 → 权限分区已展示麦克风授权状态，可作旁证；核内无法进一步区分 —— 平台限制。）
4. **输出设备「被外部播放」电平是归因近似**（`web/app.js` computeTargets）：取画布应用 tap 电平
   与 sonicanvas 驱动电平的最大值——硬件输出流本身不可读（macOS 无输出侧旁路采集），不在画布的
   播放应用不计入。 tooltip 已注明，属平台限制。
5. **RecordState 全量驻内存**（v5 遗留，`sc-audio.swift`）：环形缓冲流式写 WAV 仍值得做。（v9 未动）
6. **ambientSweep 全量粒度**（v5 遗留）：被动电平管理挂在 sweep 里（每 500ms 全设备
   `DeviceIsRunningSomewhere` 查询），设备多时可按 devices.changed 差分驱动。（v9 未动）
7. **分发身份**：ad-hoc 签名每次重编译 cdhash 变化 → TCC 授权全部失效需重弹（v7 反复踩）。
   对外分发必须 Developer ID 签名 + 公证，`build-dmg.sh` 已留注释位。（需开发者账号，暂缓）
8. ~~**`doAction` 错误只 toast 一句话**~~ ✅ v9：`POST /api/log`（fire-and-forget）——
   GUI 捕获的异常（message + 栈前 4 行）落 daemon stdout / daemon.log。

### 功能

9. ~~电平只有 RMS：无峰值/削波~~ ✅（部分）v9：GUI 削波指示——峰值 ≥0.985（≈ -0.13 dBFS）
   时该通道电平条红框保持 ~1.2s（`meterFrame` clipUntil + CSS `.clipped`）；核内真样本峰值/削波计数仍未做。
10. ~~设备控制无批量接口~~ obsolete：v7 已把双向设备拆成输入/输出两个独立节点，各自一行控件，
    UI 不再有「一次拖动两连发」场景。
11. `devices.changed` 全量事件（v5 遗留；被动电平使设备表消费方又多一个）。
12. ~~daemon 崩溃自愈~~ ✅ v9：壳静默退避重启（`sonicanvas-app.swift daemonExited`）——
    意外退出后 1s..5s 逐次重启共 5 次，daemon 就绪即清零计数；连续 5 次失败才弹窗交用户决定。
    GUI 侧 SSE 断线重连（hello → loadAll）自动恢复界面，无需状态点。

## 二、可简化的代码

1. **`sc-audio` 一次性 CLI 模式仍多**（v5 遗留）：`capture/play/loop/tap/vol/fmt/default*`
   与核协议重叠；`tap-permission` 是新常驻成员（权限专用）。（v9 未动）
2. ~~**`add-device` 的 `cap:'both'` 路径成死代码**~~ ✅ v9 已删除（`web/app.js`），
   连带 `toast.addBoth` 词典键；服务端 POST nodes API 保持兼容不受影响。
3. ~~**两套 popover**~~ ✅（部分）v9：抽 `openPopoverBase`（layer/aria/opener 焦点/Tab 循环/
   上下键导航共用），`openAddPopover` / `openProfilePopover` 只剩各自的渲染函数。
4. ~~**`scripts/debug-ui.mjs` 的 DOM stub 半成品**~~ ✅ v9：头注释标注「仅弹层路径冒烟，
   完整回归走 gui-test.mjs」，不再计划补齐 stub。
5. ~~**进程表 `devices` 冗余字段**~~ ✅ v9：`audiocore.applyApps` 注释标 deprecated
   （归因统一走 inputDeviceInfo/outputDeviceInfo，`devices` 勿在新代码使用）。

## 三、设计不统一处

1. ~~**「静音」三语义并存**~~ ✅ v8：设备控件加「系统」文字徽标；文案双语用户视角化
   （默认输出/发往连线的音频/系统音量同步），三语义在 UI 上可区分。
2. **端口数「配置值 vs 实时值」双轨**（v5 遗留）：v7 电平条已改用物理表实时通道数渲染，
   但端口数仍取 `node.channels` 存量值——两者来源不一致的窗口仍在。
3. **核内 `inputMute` 与 `device.control` 并存**（v5 遗留）。

## 四、已知风险与平台坑（v7 新增为主）

1. **TCC 系统音频录制三坑**（实测 macOS 15，已全部绕过并写入 architecture.md §6）：
   - Info.plist 必须有隐藏键 `NSAudioCaptureUsageDescription`（Xcode 下拉没有）；
   - 请求进程需有效签名身份——裸 helper（InvalidCode）的 TCCAccessRequest 被 tccd 静默吞掉，
     .app 内走壳进程消息桥（WKWebView `sonicanvasShell`）；
   - 无消费者的 tap 会被 coreaudiod 回收，弹窗随之消失——须聚合 auto-start + IOProc 激活。
2. **ad-hoc 签名的 TCC 失效**：重编译即换 cdhash，麦克风/系统音频录制授权全部重来
   （v7 调试期间反复发生）；终端开发模式归责 Terminal 不受影响。
3. **`hdiutil create -srcfolder` 对含大二进制（node ~120MB）的目录会误算容量报 ENOSPC**：
   `build-dmg.sh` 已改显式大小稀疏镜像 → 挂载拷贝 → UDZO 转换，勿改回。
4. **视觉模型核验截图会「脑补」不存在的系统弹窗**：v7 权限排查中被误导多轮——
   截图结论只能作线索，弹窗有无以用户证词/tccd 统一日志为准。
5. **WKWebView 环境**：SSE/EventSource 正常；`window.webkit.messageHandlers` 探测是
   壳桥唯一入口（浏览器无此对象自动落回 REST）。
6. **多客户端并发**（v5 遗留收敛）：引擎同 ref 唯一后已安全；v9 起 `flowAnim/meters/selfNode/
   autoOnboard` 四项偏好多端同步（服务端 + SSE），主题/语言仍按客户端本地。
7. **安全**：daemon 127.0.0.1 无鉴权（v5 遗留）——`/api/devices/control`、
   `/api/permissions/request`（可弹 TCC 窗）都属本机敏感面，开放 LAN 前必须加鉴权。
8. **`test.wav`、`gui-test-screenshots/` 仍在仓库根目录**（v5 遗留）。
