# Sonicanvas Windows 控制面守护进程 — HTTP API 契约（Rust 重写规格）

本文件是 Rust 守护进程必须兼容的行为契约，来源：web/app.js 实际调用 + windows/control/*.cs 现行为。
配套阅读：`windows/control/Program.cs`（路由全表）、`RoutingEngine.cs`、`Model.cs`、`NodePatch.cs`、`NativeAudio.cs`、`ConfigStore.cs`、`EventHub.cs`。

## 0. 传输层与全局约定

- 监听 127.0.0.1，`--port`（默认 18439，1024..65535）。CLI：`--home DIR --web DIR [--port N] [--native EXE]`。
- 启动向 stdout 打一行 `SONICANVAS_READY http://127.0.0.1:{port}`；启动后原子写 `{home}/endpoint.json` `{port, instanceId, processId}`，退出时删除（instanceId 匹配才删）。
- `instanceId`：环境变量 `SONICANVAS_SHUTDOWN_TOKEN` 存在时 = SHA256-hex(token)；否则随机生成。
- **Host 校验**：Host 头 host 部分必须 `127.0.0.1|localhost` 且端口=监听端口，否则 403 `{"ok":false,"error":"invalid Host"}`。
- **Origin 校验**（有 Origin 头才查）：必须同源 `http://{host}:{port}`，否则 403 `invalid Origin`。EventSource 会带 Origin，同源放行。
- 所有响应加 `X-Content-Type-Options: nosniff`、`Cache-Control: no-store`、`X-Frame-Options: DENY`。
- 成功信封：200（创建类 POST 201），`{"ok":true,"data":<payload>}`。GUI 拆包：取 `data`，`ok===false` 抛 error。
- 错误信封：`{"ok":false,"error":"<msg>"}`。错误映射：消息含 `not found`（区分大小写）→404，否则 400。未知 `/api/**` 路径 → 501 `{"ok":false,"error":"Windows {path} is not implemented in this build","code":"CAPABILITY_UNAVAILABLE"}`。
- 静态文件：`GET /{path}` 服务 `--web` 目录（空→index.html），防目录穿越，不存在 404。MIME：.html text/html、.js text/javascript、.css text/css、.svg image/svg+xml、.png image/png、.json application/json、.ico image/x-icon、其余 application/octet-stream。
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
| GET /api/apps/icon?name= | | 核 app.icon→裸 image/png 二进制 |
| GET /api/apps | 是 | 核 core.processes 数组 |
| GET /api/hardware | 是 | {available,version,started,ready,platform,active,error,sourceErrors,processId,rate:48,lateQuanta} |
| GET /api/diagnostics | | {hardware,native,hello,stderr,appTakeover:{cardUid,leases:[]}} |
| POST /api/compatibility/probe | | 核 core.compatibility |
| GET /api/system-audio | 是 | {"active":bool}（激活 profile 含 kind=system 节点） |
| POST /api/system-audio | | {action:on|off,profileId?}；on→自动建 system+recorder(2ch)+2 边并激活；data {active:true,mode:"process-loopback-exclude-self"} |
| GET /api/permissions | 是 | 恒 {"available":false,"platform":"windows","mic":"unknown","audioCapture":"notRequired"} |
| POST /api/permissions/open-settings | | ShellExecute ms-settings:privacy-microphone → {"opened":true} |
| GET /api/vdevices | 是 | **外部线材模式 §3.35** |
| POST/PATCH/DELETE /api/vdevices | | 外部模式 → 400，错误消息含指引用户用 VB-CABLE 自带安装器 |
| GET /api/record/status | 是 | 核 status.recordings 数组 [{nodeId,file,ms,error?}] |
| POST /api/record/start | | {nodeId}→同步图→核 record.start{nodeId,file:<home>/recordings/sonicanvas-<ts>-<rand>.wav} |
| POST /api/record/stop | | {nodeId}→核 record.stop→data {"wav":<核结果>}（GUI 读 wav.error/wav.file） |
| GET /api/record/files | | [{file,name,size,mtime}] 新→旧≤100 |
| POST /api/record/reveal | | {file}→校验目录/.wav/存在→explorer /select |
| GET /api/plugins | 是(后台) | §3.44；扫描经 sc-audio-win plugin-probe |
| POST .../plugin-retry | | 核 plugin.retry{nodeId,parameters} |
| POST .../plugin-gui | | 激活 profile 才可用(400 "plugin editor requires the active profile")；核 plugin.gui{nodeId,open}→SSE ambient {kind:"plugin-gui",nodeId,open} |
| POST .../plugin-replace/preview 与 /plugin-replace | | 语义见 C# PluginReplacement.cs（替换保留 id/x/y/volume 等，原身份存 replacementBackup；replace 校验 expected 与当前 DeepEquals） |
| GET /api/midi | | 核 midi.list {devices,virtualOutput,destinations} |
| POST /api/midi/keys | | {nodeId,note,on,velocity}→核 midi.note；错误不上抛 GUI（热路径，data 可为核结果或 {ok:true}） |
| GET /api/capabilities | | {platform:"windows",configVersion:4,graphEditing:true,profileExchange:true,blockExchange:true,audioGraph:<核ready>,virtualDeviceCreate:false,pluginFormats:["clap","vst3","lv2"]} |
| POST /api/shell/shutdown | | 头 X-Sonicanvas-Shell:<token> 校验（无 env 或不匹配→403）；优雅退出，data {"stopping":true} |
| 其余 /api/** | | 501 CAPABILITY_UNAVAILABLE |

（/api/shell/power、driver/status、driver/repair：无壳场景可直接 501；compatibility/probe 保留。）

## 3. 关键数据形状（字段大小写逐字保留）

### 3.1 health data
{"ok":true,"app":"sonicanvas","instanceId","processId","version":3,"appVersion":"1.1.0-windows-preview.6","platform":"windows","dataDirectory","logDirectory","hardware":<bool>,"profiles":<count>,"activeProfileId":<id|null>}

### 3.2 快照（GET /api/profiles 与 SSE profiles 事件）
{"version":4,"profiles":[Profile],"blocks":[BlockDef],"meta":{"activeProfileId","preferences":{...},"autoHidden":{...}},"undoDepth":n,"redoDepth":n,"revision":<单调递增 int>}

Profile：{"id":"prf_<10hex>","name","nodes":[Node],"edges":[Edge],"createdAt":ms,"updatedAt":ms,"autolife"?:bool,"importWarnings"?:[{nodeId,reason}]}
Node：{"id":"nd_<10hex>","type":"source|processor|output|soundcard","kind":"input|application|system|tone|midi|player|seq|mixer|filter|recorder|plugin|block|device|soundcard|midiout","channels":n,"inChannels":n,"createdAt":ms,
 "params":{volume,muted,origin:"auto|manual",pinned,mono?,name,filterType?("gain|lowpass|highpass"),freq?,amp?,on?,file?,loop?,steps?[{on,note}x16],bpm?,division?,gate?,playing?,pluginParams?{id:num},pluginState?,inputGains?[num]},
 "ref":{id,name,...随 kind},"x":n,"y":n,"block"?:定义,"replacementBackup"?:obj}
  - ref 形状：input/device {id,name,uid?,platform?,endpointId?...}；soundcard 同+virtual:true；application {id:"app:<name>",name,muteOriginal?,platform?,pid?,executablePath?,processCreatedAt?}；system {id:"system",name:"系统声音"}；tone/seq/player {id:"tone|seq|player",name}；midi {id:"keyboard"|hwId,name,virtual?}；plugin {id:"<format>:<path>#<pluginId>",name,format,path,pluginId,vendor,version,notes?}；block {id:"block",name}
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

### 3.21 preferences 十键（只含这些）
{flowAnim,meters,selfNode,autoOnboard,goalGuide,allowDeleteActive,pluginClap,pluginAu,pluginLv2,pluginVst3} 全 bool；GET 返回缺省回退默认（true 居多，selfNode/allowDeleteActive 默认 false）。

### 3.35 vdevices — 外部线材模式（本次改造核心）
GET data：
{"driver":false,"canCreate":false,"external":true,"managementMode":"external",
 "devices":[<外部线材卡对象>],"externalCables":[{"name":"CABLE Output (VB-Audio Virtual Cable)","channels":2,"renderEndpointId":...,"captureEndpointId":...}],
 "note":"Virtual cables are provided by external drivers such as VB-CABLE; install/update them with their own setup."}
- 外部线材识别：core.devices 的 inputs/outputs/cards 中名称匹配（不区分大小写）`vb-cable|virtual cable|voicemeeter|virtual audio|virtualsound`。VB-CABLE 的 CABLE Input(render)+CABLE Output(capture) 合成一张卡对象 {uid:"ext:"+endpointId, name:"CABLE (VB-Audio Virtual Cable)", channels:2, virtual:true, external:true, renderEndpointId, captureEndpointId, platform:"windows"} 并注入 physical.cards（GUI soundcard 节点、卡列表直接可用）。
- physical 的注入：GET /api/physical 在核结果上做同一增补（cards 数组加外部卡），inputs/outputs 保持核原样。
- POST/PATCH/DELETE /api/vdevices → 400 {"ok":false,"error":"外部线材模式：虚拟声卡由 VB-CABLE/Voicemeeter 等外部驱动提供，请使用其自带安装器管理"}。

### 3.44 plugins
{"available":true,"plugins":[{format:"clap|vst3|lv2",id,path,name,vendor,version,latency,notes,inChannels,outChannels,params:[{id,name,module?,unit?,unitName?,min,max,default,flags}]}],"errors":[{path,error}],"searchedPaths":[...],"formats":["clap","vst3","lv2"]}
扫描根：CommonProgramFiles 与 LocalAppData\Programs\Common 下 CLAP/VST3/LV2 + 环境变量 SONICANVAS_PLUGIN_PATH；逐 bundle 跑 `<native> plugin-probe <path>`（20s 超时），解析 stdout 行 `SONICANVAS_PLUGIN_RESULT <json数组>`；缓存，?refresh=1 重扫；候选上限 512。扫不到也返回 available:true+空数组。

## 4. SSE（GET /api/events）

- 头：Content-Type: text/event-stream + Cache-Control: no-store（nosniff 等通用头照加）。
- 帧格式：`event: <name>\ndata: <json 单行>\n\n`。
- 连接建立即发：`hello` {"platform":"windows"}，随后 `profiles`（全量快照，带 revision）。
- 每 15s 空闲发 `: keepalive\n\n`。
- 每通道缓冲上限 128 帧（DropOldest）；快照 revision 单调递增。

事件名与负载（GUI 监听集）：
| event | data |
|---|---|
| hello | {"platform":"windows"} |
| profiles | 快照（同 GET） |
| hardware | 同 GET /api/hardware |
| levels | {"<profileId>":{"nodes":{"<nodeId>":{"in":f,"out":f,"inCh":[f],"outCh":[f]}}},"__ambient":{"<hwId>":{"rms":f,"ch":[f]}},"__seq":{"<nodeId>":{"playing":b,"step":n}}} |
| apps | 进程数组 |
| ambient | {"kind":"devices"} 或 {"kind":"plugin-gui","nodeId","open"} |
| preferences | 偏好对象 |
| event-log | {time,at,level,message,msg} |
| source-error | {"nodeId","message"} |
| recordings | [{nodeId,file,ms,error?}] |

发布时机：profiles=任何 routing 变更（含 undo/redo/preferences PUT）；hardware=poll 变化/故障；levels=每次 poll(≈1s)；apps/ambient{devices}=发现变化；event-log=Log()；recordings=录音集合变化。

## 5. 内部语义

- 持久化 `{home}/config.json`：缩进 JSON，tmp+rename 原子写；schema version:4；损坏→备份 .corrupt.* 并报错；`{home}/control.lock` 独占锁单实例。
- undo：以 Profile 快照为条目，同 profile 600ms 合并，栈 50，redo 独立；任何 Mutate→save+revision++。
- id 解析：精确→前缀唯一→名称等值唯一→名称包含唯一（RoutingEngine.Resolve）；edge 用前缀匹配。
- id 生成：prf_/nd_/ed_/blk_ + 10 位小写 hex；时间戳 Unix ms；exportedAt ISO-8601 带 7 位小数 Z。
- 录音目录 `{home}/recordings`，文件名 `sonicanvas-yyyyMMdd-HHmmss-<8hex>.wav`。
- AutoLife（ReconcileActivity，发现后）：激活（或唯一）profile 上 origin:auto 且未连线未 pinned 且不在 autoHidden 60s 窗的 input/device/soundcard/application 节点移除；正在发声应用/占用端点加入（selfNode 偏好控制自身进程）。**Rust 版可降级**：先实现"设备变化→增删 auto 节点"最小集，应用节点可选。
- 核协议：`<native exe> core` 子进程，stdin/stdout 各一行 JSON `{id,method,params}`→`{id,result|error}`；请求 30s 超时→杀进程重启；协议版本 1（core.hello 校验）。用到：core.hello/core.devices/core.processes/core.status/core.ambient/graph.set/app.icon/device.control/system.setDefault/record.start/record.stop/plugin.gui/plugin.retry/midi.list/midi.note/core.compatibility/core.shutdown。
- **graph.set**：profile→核图 JSON 的编译看 C# NativeAudio.cs（BindGraph/CompileGraph 语义：节点含 kind/channels/params/ref/file/on/loop，recorder 带 inChannels，源节点带 product 信息）。启动/激活/每次节点或边变更后同步（应用全量图）。
- 日志：`{home}/logs/daemon-*.log` 追加；POST /api/log 落 message。

## 6. 壳交互（保留兼容，不实现 WinForms 壳）

- `window.__shellCommand(cmd)` 已由 app.js 定义；Rust 场景无壳调用，无需处理。
- macOS webkit 桥（pushUiState）：Windows 不触发，忽略。
- WebView2 pick 桥：无壳时 GUI 走 HTTP /api/apps/pick、/api/player/pick（会落 501 catch-all，GUI 有回退路径）——可接受；如实现更好：弹 PowerShell 文件对话框会引入复杂度，v1 不做。
