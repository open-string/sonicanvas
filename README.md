# wavway

Profile 型 macOS 音频路由工作室：**源 → 处理（自由画布）→ 输出** 的声道级连线图、按应用捕获（Core Audio Process Tap）、系统音频（BlackHole）、滤波/混音/录音 —— Web GUI + CLI；全部 DSP 在 Swift 常驻核内执行。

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

## 概念（v2）

| 概念 | 含义 |
|---|---|
| **Profile** | 配置集合：一张节点 + 声道级连线的路由图。新建 Profile 不改变系统现有路由 |
| **节点分类** | 添加节点分三类：**设备**（输入/输出/双向，BlackHole 等环回是双向设备——既有输入端口又有输出端口）、**应用**（按进程捕获/送音）、**插件**（混音器 / 滤波器 / 录音机） |
| **端口** | 每个声道一个端口。连线 = 输出端口 → 输入端口；**多条连线进入同一输入端口即混音（求和）**；成环被拒绝 |
| **应用路由** | 应用只记应用名（不记 PID），重启自动重新挂载 tap。**应用原声 → 系统默认输出**以红色实线呈现（点击连线静音/恢复） |
| **录音检测与送音** | 核按进程上报 playing/recording（'piro'/'piri'）；录音中的应用显示 REC 徽标并获得输入端口——连线进入即送音（经环回 + 系统默认输入切换，断开自动恢复）。录音来源只认进程设备列表，**拿不到就不自动连线** |
| **事件驱动** | 核监听音频系统属性（进程列表/设备列表/默认设备/音量·静音）+ 500ms 差分捕捉应用播放/录音翻转，SSE 即时推送 GUI 刷新 |
| **录音来源归因** | 核按进程上报录音真实来源声卡（'pdv#' input scope + 通道/采样率）；GUI 红色"系统录音链路"连线（点击=静音/恢复该声卡输入），端口与连线数和实际通道一致 |
| **系统设备控制** | 设备节点音量/静音与系统设置**双向同步**（核属性监听回推）；双向设备分输出/采集两行；不支持的音量条自动隐藏 |
| **节点生命周期** | 自动显示的节点活动停止立即移除；手动添加打 `pinned` 永不移除；自动节点虚线边框区分 |

## 快速开始

```bash
npm test                          # 57 个测试（图语义/DSP/Swift 自检/API/CLI/核协议/sysroute）
node bin/wavway.js serve          # daemon + GUI: http://127.0.0.1:7788
wavway dsp-test                   # Swift 核进程内 DSP 自检（混音/滤波/静音，无需 CoreAudio）
```

> **必须在 Terminal.app 中启动 daemon**（权限归责宿主）。
> `./bin/ww-audio request-av` 请求麦克风权限；`./bin/ww-audio tap-permission` 请求按应用捕获权限（系统设置 → 隐私与安全性 → 屏幕与系统音频录制 → 终端）。

## GUI（v3）

Profile 页签集成在顶部栏，画布为**统一自由画布**（所有节点同类呈现、可拖拽、统一节点头=图标+名称+关闭）：

- **添加节点（右下角 +）**：分类「设备 / 应用 / 插件」，带搜索与已添加标记；双向设备（BlackHole）一个节点同时提供播放输入端口与采集输出端口
- **端口连线**：按声道展开，拖拽或点击-点击连线；点击线缆断开；应用原声红色实线点击=静音/恢复
- **插件**：混音器（多源进同端口求和）、滤波器（低通/高通/增益，RBJ biquad）、录音机（REC 在节点上）
- **动态加载与即时刷新**：发声/录音中的应用与使用中的设备自动出现在画布（活动停止立即移除，手动添加的节点常驻并实线边框区分）；音频系统事件（应用起停、设备增减、默认设备、音量变化）SSE 即时推送，UI 半秒内跟上
- **三类连线**：蓝色配置边（点击断开）；红色原声线=播放中应用→系统默认输出（点击静音原声，节点静音联动变灰）；红色系统录音链路=输入设备⇢录音应用（按来源通道逐声道，点击静音声卡输入）
- **系统设备控制**：设备节点音量/静音条与系统设置双向同步（双向设备输出+采集两行）
- **实时电平**：每节点 L/R 电平表（峰值保持），连线随电平发光流动（同组声道动画同步）
- 无音频核时为**仅配置模式**（图编辑可用，电平静默）

## CLI 速查

```
wavway serve [--port 7788] [--no-hardware]     启动 daemon + GUI
wavway profile list|create|info|rename|on|off|rm
wavway node add <profile> (--input <hw>|--app <name>|--mixer|--filter|--virtual|--recorder|--to <hw>)
                       [--capture] [--volume] [--channels N] [--type gain|lowpass|highpass] [--freq Hz]
wavway node set <profile> <node> [--volume|--mute|--mono|--type|--freq|--x|--y]
wavway connect <profile> <fromNode[:ch]> <toNode[:ch]>     省略 :ch 时按声道自动对齐
wavway disconnect <profile> <fromNode[:ch]> <toNode[:ch]>
wavway sysroute <profile> [--off]   捕获系统音频（切环回并自动接线，原输出保留）
wavway tone <profile> | tap <profile> | record <profile> <recorderNode> [-o out.wav]
wavway graph [profile] [--json]   当前音频流拓扑图（节点/连线 + 录音来源/播放去向归因）
wavway physical | apps | hardware | dsp-test | doctor
```

`<profile>` 支持 id/前缀/名称模糊匹配；`<node>` 支持 id/前缀/序号/名称；`:ch` 为 1 起始声道号；全部命令支持 `--json`。

## 架构（Node 控制面 + Swift 实时核）

```
native/ww-audio.swift   Swift/CoreAudio 常驻核：mix.set v2 节点图（nodes+edges 拓扑执行）、
                        连线求和、RBJ biquad、tap/采集、播放、核内 WAV 录音、逐节点 meters、
                        进程 playing/recording 检测（'piro'/'piri'）、音频系统属性监听 + 差分上报、
                        default-input 切换（送音）、graph-selftest 自检模式（无 CoreAudio 的 DSP 验证）
src/core/model.js       图模型：Profile/Node/Edge、端口派生、v1(devices)→v2 迁移
src/core/engine.js      纯控制面：CRUD、端口/成环/重复校验、持久化、事件（无 DSP）
src/core/audiocore.js   核客户端：图编译(mix.set v2)、源/输出端点同步、应用 PID 事件调和、
                        meters→levels、录音/tone 转发、sysroute、送音默认输入编排、设备控制转发
src/api/server.js       REST v2（profiles/nodes/edges）+ SSE + 静态 GUI
src/cli/                wavway CLI          web/   GUI v3（vanilla JS 无构建）
```

- `npm run build:native` 重新编译 Swift 核（需 swiftc，macOS 14.2+）
- 测试用 `test/fixtures/fake-audio-helper.mjs` 模拟核协议（密闭回归）；DSP 正确性由 `dsp.test.js` 经 `graph-selftest` 用**真实 Swift 二进制**验证

## 已知边界

- Process Tap 只能捕获**应用进程**（CoreAudio 注册的进程对象）；`afplay` 等裸 CLI 工具不可 tap
- 按应用捕获需 macOS 14.2+；旧系统用 sysroute（BlackHole）
- 真正"系统可见的虚拟声卡"（供 OBS 等直接选择）需 AudioServerPlugIn 驱动；wavway 以「虚拟声卡」转发节点 + BlackHole 提供等价能力
- v1 配置（devices）在启动时自动迁移为 profile 图（virtual-device 源除外，改用虚拟声卡节点）
