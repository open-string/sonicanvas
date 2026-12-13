# Sonicanvas 控制面守护进程 — HTTP API 契约（跨平台真源）

状态日期：2026-09-24。本文件是控制面守护进程 HTTP API 的**唯一行为规格**，自
`windows/control-rs/API-CONTRACT.md` 升格而来（背景见 `docs/arch-unify.zh.md` C2）；原路径保留为指针页。
各平台实现 —— macOS Swift（`native/control`）与 Windows Rust（`windows/control-rs`）—— 都以本文件为准，
实现分歧以本文件裁决；本文件自身未覆盖的平台专属能力以「平台扩展」显式标注。

内容来源：web/app.js 实际调用 + 两平台 daemon 现行为（原始骨架来自 Windows 侧 C# 实现的历史验证）。
配套阅读：macOS `native/control/Sources/SonicanvasKit/`（`ApiServer.swift`、`Daemon.swift`、`HttpServer.swift`），
Windows `windows/control-rs/src/`（`lib.rs`、`native.rs`、`main.rs`）。

标注约定：**平台扩展：仅 Windows** / **平台扩展：仅 macOS** 表示该端点、事件或语义当前只有单侧实现，
是平台专属能力而非跨平台契约面；跨平台 GUI 依赖它时必须带平台降级路径。

## 0. 传输层与全局约定

- 监听 127.0.0.1，端口默认 18439（可配，1024..65535）。CLI 形状随实现：Windows `--home DIR --web DIR [--port N] [--native EXE]`；macOS `serve [--port N] [--host H] [--home DIR] [--no-open]`。
- 启动向 stdout 打一行 `SONICANVAS_READY http://127.0.0.1:{port}`；启动后原子写 `{home}/endpoint.json` `{port, instanceId, processId}`，退出时删除（instanceId 匹配才删）。
- `instanceId`：环境变量 `SONICANVAS_SHUTDOWN_TOKEN` 存在时 = SHA256-hex(token)；否则随机生成。
- **Host 校验**：Host 头 host 部分必须 `127.0.0.1|localhost` 且端口=监听端口，否则 403 `{"ok":false,"error":"invalid Host"}`。
- **Origin 校验**（有 Origin 头才查）：必须同源 `http://{host}:{port}`，否则 403 `invalid Origin`。EventSource 会带 Origin，同源放行。
- 所有响应加 `X-Content-Type-Options: nosniff`、`Cache-Control: no-store`、`X-Frame-Options: DENY`。
- 成功信封：200（创建类 POST 201），`{"ok":true,"data":<payload>}`。GUI 拆包：取 `data`，`ok===false` 抛 error。
- **差异分类学（arch-unify D 系列）**：实现差异只允许两类存在——R1 平台语义（TCC/驱动/壳/音频栈，契约以「平台扩展」标注）与 R2 单侧能力（另一侧无此概念，经 capabilities 声明、GUI 按能力降级，**不复制实现**）；其余（R3）必须收敛，收敛方向是删分支/统一常数，禁止兼容垫片与别名；每项收敛（R4）须落入 tests/conformance 断言。
- 错误信封：`{"ok":false,"error":"<msg>"}`。错误映射：消息含 `not found`（区分大小写）→404，否则 400。未知 `/api/**` 路径 → 501 `{"ok":false,"error":"<平台名> {path} is not implemented in this build","code":"CAPABILITY_UNAVAILABLE"}`（错误文案含平台标识，如 `Windows {path} is not implemented in this build`）。
- 静态文件：`GET /{path}` 服务 web 根目录（空→index.html），防目录穿越，不存在 404。MIME：.html text/html、.js text/javascript、.css text/css、.svg image/svg+xml、.png image/png、.json application/json、.ico image/x-icon、其余 application/octet-stream。
- JSON 字段名区分大小写，全部按本文拼写（camelCase）。
- 请求体上限 16MiB。

## 1. 端点总表（BS=GUI 页面加载必调）

| 方法+路径 | BS | 说明 |
|---|---|---|
| GET /api/health | 是 | 见 §3.1 |
| GET /api/profiles | 是 | 全量快照 §3.2 |
| POST /api/profiles | | 201，新 Profile；body {name, autolife?, active?} |
| PATCH /api/profiles/{id} | | {name?,autolife?,active?}；{id} 支持前缀/名称唯一/包含唯一 |
| DELETE /api/profiles/{id} | | {"removed":id} |
| GET /api/profiles/{id}/export | | 裸 JSON：{app,exportedAt(ISO-O),profile:{name,nodes,edges}} |
| POST /api/profiles/import | | 201；body.profile 或裸 profile；限 200 节点/2000 边；id 重映射；产生 importWarnings |
| POST /api/profiles/{id}/nodes | | 201；详见 §3.8 |
| PATCH /api/profiles/{id}/nodes/{node} | | NodePatch 全字段 §3.9 |
| DELETE /api/profiles/{id}/nodes/{node} | | {"removed":id}；记 autoHidden 60s；Prune 连带边 |
| POST /api/profiles/{id}/nodes/{node}/dissolve | | block 解散：{"removed":id,"nodes":[新id...]} |
| POST /api/profiles/{id}/edges | | 201；校验自连/目标application/端口/重复/环 |
| PATCH /api/profiles/{id}/edges/{edge} | | 仅 {muted}；解静音成环→400 |
| DELETE /api/profiles/{id}/edges/{edge} | | {"removed":id}；{edge} 前缀匹配 |
| POST /api/undo / /api/redo | | {"undone":bool,"profileId"?,undoDepth,redoDepth} |
| GET /api/blocks | | 计数版数组 |
| POST /api/blocks | | 201 {profileId,nodeIds,name}；仅 InnerKinds |
| GET /api/blocks/{id}/export | | 裸 {app,kind:"block",exportedAt,block:{name,nodes,edges}} |
| POST /api/blocks/import | | 201；限 50 节点/500 边 |
| DELETE /api/blocks/{id} | | {"removed":id} |
| GET/PUT /api/preferences | 是 | 十布尔键 §3.21；PUT 触发 SSE preferences |
| GET /api/events (SSE) | 是 | §4 |
| GET /api/events/log | 是 | {"events":[{time,at,level:"info",message,msg}...]} 环形80 |
| POST /api/log | | {level,message,stack?}→{"logged":true}（落日志文件） |
| GET /api/physical | 是 | 缓存的核 core.devices：{inputs,outputs,cards} |
| POST /api/devices/control | | {hwId,scope,mute?|volume?}→核 device.control→刷新发现 |
| POST /api/system/default | | {hwId,scope}→核 system.setDefault |
| GET /api/apps/icon?name= | | 核 app.icon→裸 image/png 二进制；**平台扩展：仅 macOS** 以 `{home}/icon-cache` 缓存图标位图 |
| GET /api/apps | 是 | 核 core.processes 数组 |
| GET /api/hardware | 是 | {available,version,started,ready,platform,active,error,sourceErrors,processId,rate:48,lateQuanta}；**平台扩展：仅 macOS**，核上报时另有 `separator:{presets:[string],default:string}`——presets 为本机实时可用的分离器档位（Intel Mac 只有 `eco`，Apple Silicon 为全部），default 为默认档 |
| GET /api/diagnostics | | **平台扩展：仅 Windows** {hardware,native,hello,stderr,appTakeover:{cardUid,leases:[]}} |
| POST /api/compatibility/probe | | **平台扩展：仅 Windows** 核 core.compatibility |
| GET /api/system-audio | 是 | {"active":bool}（激活 profile 含 kind=system 节点） |
| POST /api/system-audio | | {action:on|off,profileId?}；on→自动建 system+recorder(2ch)+2 边并激活；data {active:true,mode:"process-loopback-exclude-self"}（mode 值为 Windows 进程环回语义；macOS 侧为原声接管/tap，措辞见实现） |
| GET /api/permissions | 是 | 返回**平台可用的权限状态**（R1）：macOS 为真实 TCC 状态（perms.status()）；Windows 无 TCC 概念，恒 {"available":false,"platform":…,"mic":"unknown","audioCapture":"notRequired"} 占位（GUI 据此显示隐私设置指引而非状态） |
| POST /api/permissions/request | | **平台扩展：仅 macOS** {kind}→发起 TCC 权限请求（mic/audioCapture）；Windows 无对应（无 TCC） |
| POST /api/permissions/open-settings | | 打开系统麦克风隐私设置页→{"opened":true}（Windows：ShellExecute ms-settings:privacy-microphone；macOS：系统设置对应面板，支持 {kind}） |
| GET /api/vdevices | 是 | **平台扩展：仅 Windows** 外部线材模式 §3.35 |
| POST/PATCH/DELETE /api/vdevices | | **平台扩展：仅 Windows** 外部模式 → 400，错误消息含指引用户用 VB-CABLE 自带安装器 |
| GET /api/record/status | 是 | 核 status.recordings 数组 [{nodeId,file,ms,error?}] |
| POST /api/record/start | | {nodeId}→同步图→核 record.start{nodeId,file:<home>/recordings/sonicanvas-<ts>-<rand>.wav} |
| POST /api/record/stop | | {nodeId}→核 record.stop→data {"wav":<核结果>}（GUI 读 wav.error/wav.file） |
| GET /api/record/files | | [{file,name,size,mtime}] 新→旧≤100（D2 收敛：macOS 原截 20） |
| POST /api/record/reveal | | {file}→校验目录/.wav/存在→在系统文件管理器定位（Windows：explorer /select；macOS：`open -R`）；非法路径或不存在的文件一律 **400**（参数错误，两侧同语义，D3 收敛） |
| GET /api/plugins | 是(后台) | §3.44；扫描经各平台核/宿主（Windows：sc-audio-win plugin-probe） |
| POST .../plugin-retry | | 核 plugin.retry{nodeId,parameters} |
| POST .../plugin-gui | | 激活 profile 才可用(400 "plugin editor requires the active profile")；核 plugin.gui{nodeId,open}→SSE ambient {kind:"plugin-gui",nodeId,open} |
| POST .../plugin-replace/preview 与 /plugin-replace | | 语义：替换保留 id/x/y/volume 等，原身份存 replacementBackup；replace 校验 expected 与当前 DeepEquals（历史真源 C# PluginReplacement.cs，现以两侧实现为准） |
| GET /api/midi | | 核 midi.list {devices,virtualOutput,destinations} |
| POST /api/midi/keys | | {nodeId,note,on,velocity}→核 midi.note；错误不上抛 GUI（热路径，data 可为核结果或 {ok:true}） |
| GET /api/capabilities | 是(后台) | 平台能力上报 §3.46（arch-unify C4 起双平台） |
| POST /api/player/pick | | 双平台同路径：弹原生音频文件选择；见 §6.3 |
| POST /api/apps/pick | | 双平台同路径：弹原生应用选择；见 §6.3 |
| POST /api/shell/window | | 窗口控制统一通道 §6.1 {action} |
| POST /api/shell/shutdown | | 头 X-Sonicanvas-Shell:<token> 校验（无 env 或不匹配→403）；优雅退出，data {"stopping":true} |
| 其余 /api/** | | 未知路由一律 404 `{"ok":false,"error":"no route: <METHOD> <path>"}`（D1 收敛，两侧同形）；**已注册但该平台未实现**的能力桩保留 501 CAPABILITY_UNAVAILABLE（如 Windows 的 plugin-replace） |

（/api/shell/power、driver/status、driver/repair：无壳场景可直接 501；compatibility/probe 保留。）

## 3. 关键数据形状（字段大小写逐字保留）

### 3.1 health data
{"ok":true,"app":"sonicanvas","instanceId","processId","version":3,"appVersion":"<平台版本串，如 1.1.0-windows-preview.6>","platform":"<windows|macos>","dataDirectory","logDirectory","hardware":<bool>,"profiles":<count>,"activeProfileId":<id|null>,"desktopShell":<bool>}

- `"platform"` 按实际运行 OS 上报（arch-unify C4 已收敛：实现用编译目标判定，非硬编码）。
- `"desktopShell"` 恒输出布尔（两侧一致）：`true` 表示桌面壳在场（Windows = 壳注册了
  WindowController 回调；macOS = spawn 时注入了 `SONICANVAS_SHELL_URL`，见 §6.1）。
- `instanceId` 语义见 §0；macOS `dataDirectory` = home（`SONICANVAS_HOME` 或默认），
  `logDirectory` = `{home}/logs`。

### 3.2 快照（GET /api/profiles 与 SSE profiles 事件）
{"version":4,"profiles":[Profile],"blocks":[BlockDef],"meta":{"activeProfileId","preferences":{...},"autoHidden":{...}},"undoDepth":n,"redoDepth":n,"revision":<单调递增 int>}

Profile：{"id":"prf_<10hex>","name","nodes":[Node],"edges":[Edge],"createdAt":ms,"updatedAt":ms,"autolife"?:bool,"importWarnings"?:[{nodeId,reason}]}
Node：{"id":"nd_<10hex>","type":"source|processor|output|soundcard","kind":"input|application|system|tone|midi|player|seq|mixer|filter|recorder|plugin|block|device|soundcard|midiout","channels":n,"inChannels":n,"createdAt":ms,
 "params":{volume,muted,origin:"auto|manual",pinned,mono?,name,filterType?("gain|lowpass|highpass"),freq?,amp?,on?,file?,loop?,steps?[{on,note}x16],bpm?,division?,gate?,playing?,pluginParams?{id:num},pluginState?,inputGains?[num]},
 "ref":{id,name,...随 kind},"x":n,"y":n,"block"?:定义,"replacementBackup"?:obj}
 - ref 形状：input/device {id,name,uid?,platform?,endpointId?...}；soundcard 同+virtual:true；application {id:"app:<name>",name,muteOriginal?,platform?,pid?,executablePath?,processCreatedAt?}；system {id:"system",name:"系统声音"}；tone/seq/player {id:"tone|seq|player",name}；midi {id:"keyboard"|hwId,name,virtual?}；plugin {id:"<format>:<path>#<pluginId>",name,format,path,pluginId,vendor,version,notes?}；block {id:"block",name}
 - 分离器（**平台扩展：仅 macOS**）：kind="separator"，inChannels=2，channels=8，`params.sepPreset` 取 `hardware.separator.presets` 之一。新建节点未指定时取 `hardware.separator.default`；节点上存着不在 presets 里的值时（存量图，或 API 直接写入），下发给核之前回退为 default，节点上存的值不改。
 - GUI 端口计算：source outPorts=物理通道||channels；soundcard 同(cardCh)；processor out=channels(recorder=0)；output out=0；inPorts：output/soundcard=物理||channels；processor=inChannels；source=0
Edge：{"id":"ed_<10hex>","from":{"node","ch"},"to":{"node","ch"},"midi"?:bool,"muted"?:bool}
BlockDef：{"id":"blk_<10hex>","name","nodes":[Node],"edges":[Edge],"createdAt":ms,"inputs":[{node,ch}],"outputs":[{node,ch}],"midiIns":[{node}]}

### 3.8 节点创建 spec（BindNode 语义）
- input/device：{kind,device:{id,name},pinned?,x?,y?}
- soundcard：{kind,device:{id,name,uid?},channels?}（BindNode 用 physical.cards 匹配覆写 device 为整卡对象）
- application：{kind,app:"chrome",executablePath?}；按 executablePath(忽略大小写)或 name 匹配 core.processes，多匹配 400、唯一匹配补 pid/platform/executablePath/processCreatedAt
- plugin：{kind,plugin:{format,id,path,name?,vendor?,version?,inChannels?,outChannels?,notes?},pluginParams?}（也接受顶层 ref）
- mixer/recorder：{kind,inChannels?}（mixer 出恒 1ch）；filter：{kind,filterType?}；tone：{kind,on?,freq?,amp?}；player：{kind,file?,loop?,on?}；seq：{kind,steps?,bpm?,division?,gate?,playing?}；midi/midiout：{kind,virtual:true} 或 {kind,device:{id,name}}；block：{kind,blockId} 或 {kind,block:<完整定义>}
- 重复设备/应用节点（同 NodeKey=kind+ref.id）→400 "节点已存在：…"
- 建节点副作用：auto 节点（origin:auto）被连线后置 pinned:true

### 3.9 NodePatch 字段（PATCH node）
volume(0..1) muted pinned mono(source) name muteOriginal(application→ref) filterType freq(20..20000) amp(0..1) step:{i,on?,note?} steps bpm(30..300) division(1|2|4) gate(0.05..1) playing on(tone/player；player 无 file 强 false) file(player；null→on=false 且 ref.name=文件名) loop pluginState(≤2MiB) pluginParams:{id:num}(合并) inputGain:{port,volume} x y channels(soundcard 同步 inChannels) inChannels(processor；mixer 重建 inputGains)；channels/inChannels 变更后 Prune 越界边。

### 3.21 preferences 布尔键
{flowAnim,meters,selfNode,autoOnboard,goalGuide,quickTourSeen,allowDeleteActive,pluginClap,pluginAu,pluginLv2,pluginVst3} 全 bool；GET 返回缺省回退默认（selfNode、quickTourSeen、allowDeleteActive 默认 false，其余默认 true）。`quickTourSeen` 记录首次快速引导是否已经完成或跳过。

### 3.35 vdevices — 外部线材模式（**平台扩展：仅 Windows**）
GET data：
{"driver":false,"canCreate":false,"external":true,"managementMode":"external",
 "devices":[<外部线材卡对象>],"externalCables":[{"name":"CABLE Output (VB-Audio Virtual Cable)","channels":2,"renderEndpointId":...,"captureEndpointId":...}],
 "note":"Virtual cables are provided by external drivers such as VB-CABLE; install/update them with their own setup."}
- 外部线材识别：core.devices 的 inputs/outputs/cards 中名称匹配（不区分大小写）`vb-cable|virtual cable|voicemeeter|virtual audio|virtualsound`。VB-CABLE 的 CABLE Input(render)+CABLE Output(capture) 合成一张卡对象 {uid:"ext:"+endpointId, name:"CABLE (VB-Audio Virtual Cable)", channels:2, virtual:true, external:true, renderEndpointId, captureEndpointId, platform:"windows"} 并注入 physical.cards（GUI soundcard 节点、卡列表直接可用）。
- physical 的注入：GET /api/physical 在核结果上做同一增补（cards 数组加外部卡），inputs/outputs 保持核原样。
- POST/PATCH/DELETE /api/vdevices → 400 {"ok":false,"error":"外部线材模式：虚拟声卡由 VB-CABLE/Voicemeeter 等外部驱动提供，请使用其自带安装器管理"}。
- macOS 不走本节：虚拟声卡由自有 HAL 驱动承担（见 `windows/parity.md` 对应行），无外部线材识别注入逻辑。

### 3.44 plugins
{"available":true,"plugins":[{format:"clap|vst3|lv2",id,path,name,vendor,version,latency,notes,inChannels,outChannels,params:[{id,name,module?,unit?,unitName?,min,max,default,flags}]}],"errors":[{path,error}],"searchedPaths":[...],"formats":["clap","vst3","lv2"]}
扫描根与探测方式为平台实现细节：Windows 取 CommonProgramFiles 与 LocalAppData\Programs\Common 下 CLAP/VST3/LV2 + 环境变量 SONICANVAS_PLUGIN_PATH，逐 bundle 跑 `<native> plugin-probe <path>`（20s 超时），解析 stdout 行 `SONICANVAS_PLUGIN_RESULT <json数组>`，缓存，?refresh=1 重扫，候选上限 512；macOS 由 Swift 侧插件宿主扫描（独立扫描进程，另按 preferences 的 plugin* 格式开关过滤，含 AU）。扫不到也返回 available:true+空数组。

### 3.46 capabilities — 平台能力上报（双平台，arch-unify C4）
GET data 公共形状（键集两侧一致，值按平台真实能力）：
{"platform":"<windows|macos>","configVersion":4,"graphEditing":true,"profileExchange":true,"blockExchange":true,"audioGraph":<音频核 ready>,"virtualDeviceCreate":<bool>,"pluginFormats":[...]}

- `audioGraph`：音频核是否就绪（Windows = native.ready；macOS = sc-audio started+ready）。
- `virtualDeviceCreate`：Windows `false`（外部线材模式，见 §3.35）；macOS `true`（自有 HAL 驱动可现场建虚拟声卡）。
- `pluginFormats`：Windows `["clap","vst3","lv2"]`；macOS `["clap","vst3","lv2","au"]`。
- **平台扩展：仅 macOS** 附加键 `systemAudio:true`（CoreAudio 原声接管/tap 可用）、
  `midiVirtual:true`（CoreMIDI 虚拟端口可用）。跨平台 GUI 消费这些键时须容忍缺失。

## 4. SSE（GET /api/events）

- 头：Content-Type: text/event-stream + Cache-Control: no-store（nosniff 等通用头照加）。
- 帧格式：`event: <name>\ndata: <json 单行>\n\n`。
- 连接建立即发：`hello`（带 platform），随后 `profiles`（全量快照，带 revision）。
- 每 15s 空闲发 `: keepalive\n\n`（注释帧，客户端按 SSE 注释语义忽略）。
- 每通道缓冲上限 128 帧（DropOldest）；快照 revision 单调递增。

事件名与负载（GUI 监听集；arch-unify C6 已收敛，跨平台词表一致，仅标注项除外）：
| event | data |
|---|---|
| hello | {"platform":"<windows|macos>"}（macOS 实现额外携带 `"ok":true`——超集，GUI 只读 `platform`，不视为分叉） |
| profiles | 快照（同 GET，含 revision） |
| hardware | 同 GET /api/hardware（poll 变化时发布；负载为各平台 hardware 形状，GUI 取所需键） |
| levels | {"<profileId>":{"nodes":{"<nodeId>":{"in":f,"out":f,"inCh":[f],"outCh":[f]}}},"__ambient":{"<hwId>":{"rms":f,"ch":[f]}},"__seq":{"<nodeId>":{"playing":b,"step":n}}} |
| apps | 进程数组 |
| ambient | {"kind":"devices"} 或 {"kind":"plugin-gui","nodeId","open"} |
| preferences | 偏好对象 |
| event-log | {time,at,level,message,msg} |
| source-error | {"nodeId","message"} |
| recordings | [{nodeId,file,ms,error?}] |
| perms | TCC 权限状态（**平台扩展：仅 macOS**；Windows 无 TCC，GUI 监听器空等——有帧才消费，无帧无害） |
| plugin-status | 插件状态（**平台扩展：仅 macOS**；同上，Windows 不发布） |

发布时机：profiles=任何 routing 变更（含 undo/redo/preferences PUT）；hardware=poll 变化/故障（两侧同语义：比对到变化才发；macOS 比对键剔除单调递增的运行时计数 players.samplesWritten）；levels=每次 poll(≈1s)；apps/ambient{devices}=发现变化；event-log=Log()；recordings=录音集合变化。

**平台差异**（arch-unify C6 收敛后仅剩标注项）：
- 仅 macOS 发布：`perms`、`plugin-status`（GUI 监听器跨平台注册，空等无害）。
- `hello` 负载：契约基线 `{"platform":…}`；macOS 实现为 `{"ok":true,"platform":"macos"}`
  超集（保留历史 ok 键，GUI 只读 platform，不构成行为分叉）。

## 5. 内部语义

- 持久化 `{home}/config.json`：缩进 JSON，tmp+rename 原子写；schema version:4；损坏→备份 .corrupt.* 并报错；`{home}/control.lock` 独占锁单实例。
- undo：以 Profile 快照为条目，同 profile 600ms 合并，栈 50，redo 独立；任何 Mutate→save+revision++。
- id 解析：精确→前缀唯一→名称等值唯一→名称包含唯一（RoutingEngine.Resolve）；edge 用前缀匹配。
- id 生成：prf_/nd_/ed_/blk_ + 10 位小写 hex；时间戳 Unix ms；exportedAt ISO-8601 带 7 位小数 Z。
- 录音目录 `{home}/recordings`，文件名 `sonicanvas-yyyyMMdd-HHmmss-<8hex>.wav`。
- AutoLife（ReconcileActivity，发现后）：激活（或唯一）profile 上 origin:auto 且未连线未 pinned 且不在 autoHidden 60s 窗的 input/device/soundcard/application 节点移除；正在发声应用/占用端点加入（selfNode 偏好控制自身进程）。**平台实现可降级**：Windows Rust 先实现"设备变化→增删 auto 节点"最小集，应用节点可选。
- 核协议：音频核子进程（macOS `sc-audio`、Windows `sc-audio-win.exe`）`core` 子命令，stdin/stdout 各一行 JSON `{id,method,params}`→`{id,result|error}`；请求 30s 超时→杀进程重启；协议版本 1（core.hello 校验）；macOS 核的 core.hello 结果另带 `separator:{presets,default}`（透传为 hardware.separator）。用到：core.hello/core.devices/core.processes/core.status/core.ambient/graph.set/app.icon/device.control/system.setDefault/record.start/record.stop/plugin.gui/plugin.retry/midi.list/midi.note/core.compatibility/core.shutdown。
- **graph.set**：profile→核图 JSON 的编译语义（BindGraph/CompileGraph：节点含 kind/channels/params/ref/file/on/loop，recorder 带 inChannels，源节点带 product 信息；历史真源为 C# NativeAudio.cs，现以各平台实现为准——Windows `windows/control-rs/src/native.rs`、macOS Swift 侧）。启动/激活/每次节点或边变更后同步（应用全量图）。
- 日志：`{home}/logs/daemon-*.log` 追加；POST /api/log 落 message。

## 6. 壳交互通道

控制面与桌面壳（macOS `native/sonicanvas-app.swift`、Windows `windows/shell-rs`）之间已定的两条通道，加上文件选择中转与历史兼容项：

### 6.1 窗口控制统一通道：POST /api/shell/window（双平台）

- 请求：`POST /api/shell/window`，body `{"action":"minimize|maximize|restore|maximize-toggle|close|drag"}`；成功 data `{"handled":true,"action":"<action>"}`；无壳 → 400 `no desktop shell window attached`；缺 action → 400 `action is required`。
- `drag` 依赖调用瞬间鼠标键仍按下（本地回环延迟 ~1ms）。
- 壳在场判定：`GET /api/health` 的 `"desktopShell":true`（§3.1）；GUI 据此决定窗口按钮显隐与拖拽/双击缩放是否走本通道。
- **Windows 实现**：壳（Tauri 2）与 daemon 同进程内嵌，daemon 启动时注册 WindowController 回调（`windows/control-rs/src/lib.rs`：`window_controller`），收到 action 直接调壳的原生窗口操作。
- **macOS 实现**（arch-unify C3，已交付）：壳起本地 HTTP 监听（自由端口，`native/sonicanvas-app.swift` 的 `ShellBridge`），spawn daemon 时经环境变量 `SONICANVAS_SHELL_URL` 注入自己的地址；daemon 据此置 `health.desktopShell=true` 并把 action 同步转发（~5s 超时）到壳、透传壳的响应状态与 JSON；壳侧动作映射为原生窗口操作（zoom 语义 = 标准窗口缩放），drag 用 `ShellWebView` 已缓存的 mouseDown 做 `performDrag`。壳 attach 到已存在的 daemon（复用模式）时不注入 env → 该 daemon `desktopShell:false`，窗口控制走原生红绿灯。
- GUI（web/app.js）：窗口拖拽、双击缩放、窗口按钮统一走本通道（判定 `state.desktopShell`）；webkit 桥的 `windowDrag`/`windowZoom` 历史路径已删除（双侧 case 均已移除）；`#win-controls` 仅 `desktopShell && platform==="windows"` 显示，mac 壳用原生红绿灯。

### 6.2 mac 壳菜单/权限通道：WKWebView 消息桥 `sonicanvasShell`（**平台扩展：仅 macOS**）

- `uiState`：GUI 向壳推送菜单数据源（profiles/selected/prefs），壳据此构建原生菜单栏。
- `requestTapPermission`：原声接管的 TCC 权限请求由**壳进程**（有效签名身份）代为发起——权限归责壳进程，daemon 不直接触发 TCC 弹窗。
- 标注：mac 壳菜单/权限通道，Windows 无对应（无菜单栏/TCC）。

### 6.3 文件选择（pick）通道

- `POST /api/player/pick` / `POST /api/apps/pick`：双平台同路径。网页端结果契约：`{path}`（播放器）/ `{name, executablePath}`（应用）/ `{canceled:true}`（取消）。
- macOS：daemon 经 AppleScript（osascript `choose file` / `choose application`）弹原生对话框，取消→ `{"canceled":true}`。
- Windows：daemon 生成 pick id，经壳的 WindowController 回调 `"{command}:{id}"` 请求对话框，长等结果（上限 10 分钟）；壳回传 `POST /api/shell/pick-result` `{id, value}`（value 为 null 表示取消）→ `{"delivered":bool}`（**平台扩展：仅 Windows** 的壳中转端点）。无壳 → 400 `no desktop shell window attached`，GUI 有回退路径（浏览器模式回落到 501 catch-all 亦历史可接受）。

### 6.4 历史兼容

- `window.__shellCommand(cmd)` 已由 app.js 定义；浏览器/无壳场景无调用方，daemon 无需处理。
- macOS webkit 桥的 `uiState` 保留为 §6.2 菜单数据源；`windowDrag`/`windowZoom` 两个 case 已在
  arch-unify C3 中从壳与网页双侧删除（窗口控制唯一入口是 §6.1）。

## 附录：合法实现差异清单（D 系列收敛后，均带存在理由标签）

以下差异经 arch-unify D 系列（docs/arch-unify.zh.md §五）裁决为**允许存在**，标签即存在理由：

- 【R1】`GET /api/permissions` 形状：Windows 无 TCC 概念，恒占位（§1 行内说明）。
- 【R1】mac 独有端点：`POST /api/audio/tone`、`POST /api/audio/tap/:id`（Process Tap）、`{home}/icon-cache`、`POST /api/permissions/request`（TCC 请求）。
- 【R1】Windows 独有：`POST /api/shell/pick-result`（壳中转文件对话框，§6.3）。
- 【R2】`GET /api/diagnostics`、`POST /api/compatibility/probe`：仅 Windows（原生帮助菜单专用，GUI 零调用；macOS 无驱动诊断需求）。
- 【R1】SSE 词表残余：perms/plugin-status 仅 macOS 发布（Windows 无对应概念，GUI 空等无害）；hello 载荷 macOS 为带 `ok:true` 的超集（§4 注）。

已收敛销账：未知路由 404（D1）、record/files ≤100（D2）；「reveal 复数路径」为勘误——两侧实现与 GUI 调用本就同为 `/api/record/reveal`（D3）。
