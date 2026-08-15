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

## 概念（v2）

| 概念 | 含义 |
|---|---|
| **Profile** | 配置集合：一张「源 → 处理 → 输出」的路由图（节点 + 声道级连线）。新建 Profile 不改变系统现有路由 |
| **虚拟设备** | 硬件层概念（BlackHole 等环回驱动），只出现在设备列表中；「虚拟声卡」是画布上的转发节点 |
| **节点** | 源（只有输出端口）：输入设备 / 应用程序 / 系统音频；处理（输入+输出端口）：混音器 / 滤波器 / 虚拟声卡 / 录音机；输出（只有输入端口）：物理设备，**监听也是一种输出** |
| **端口** | 每个声道一个端口。连线 = 输出端口 → 输入端口；**多条连线进入同一输入端口即混音（求和）**；成环被拒绝 |
| **应用路由** | 应用源只记应用名（不记 PID）；核每 3 秒调和进程表，应用重启换 PID 自动重新挂载 tap；默认不静音原应用 |

## 快速开始

```bash
npm test                          # 49 个测试（图语义/DSP/Swift 自检/API/CLI/核协议/sysroute）
node bin/wavway.js serve          # daemon + GUI: http://127.0.0.1:7788
wavway dsp-test                   # Swift 核进程内 DSP 自检（混音/滤波/静音，无需 CoreAudio）
```

> **必须在 Terminal.app 中启动 daemon**（权限归责宿主）。
> `./bin/ww-audio request-av` 请求麦克风权限；`./bin/ww-audio tap-permission` 请求按应用捕获权限（系统设置 → 隐私与安全性 → 屏幕与系统音频录制 → 终端）。

## GUI（v3）

源（左列）→ **处理（中间自由画布，节点可拖拽、可互相连接）** → 输出（右列，含监听）：

- **端口连线**：每个节点按声道展开端口（L/R…），从输出端口拖到输入端口，或点击-点击两段式连线；点击线缆即断开
- **处理节点**：混音器（多源进同端口求和）、滤波器（低通/高通/增益，RBJ biquad）、虚拟声卡（转发到 BlackHole 等环回）、录音机（录制输入总线为 WAV，REC 就在节点上）
- **实时电平**：每节点 L/R 电平表（峰值保持），连线随电平发光流动（SSE）
- **模板**：空白 / 播客混录 / 录制应用音频 / 系统音频，一键接线；新节点在唯一可配对时自动接线
- 无音频核时为**仅配置模式**（图编辑可用，电平静默）

## CLI 速查

```
wavway serve [--port 7788] [--no-hardware]     启动 daemon + GUI
wavway profile list|create|info|rename|on|off|rm
wavway node add <profile> (--input <hw>|--app <name>|--mixer|--filter|--virtual|--recorder|--to <hw>)
                       [--volume] [--channels N] [--type gain|lowpass|highpass] [--freq Hz]
wavway node set <profile> <node> [--volume|--mute|--mono|--type|--freq|--x|--y]
wavway connect <profile> <fromNode[:ch]> <toNode[:ch]>     省略 :ch 时按声道自动对齐
wavway disconnect <profile> <fromNode[:ch]> <toNode[:ch]>
wavway sysroute <profile> [--off]   捕获系统音频（切环回并自动接线，原输出保留）
wavway tone <profile> | tap <profile> | record <profile> <recorderNode> [-o out.wav]
wavway physical | apps | hardware | dsp-test | doctor
```

`<profile>` 支持 id/前缀/名称模糊匹配；`<node>` 支持 id/前缀/序号/名称；`:ch` 为 1 起始声道号；全部命令支持 `--json`。

## 架构（Node 控制面 + Swift 实时核）

```
native/ww-audio.swift   Swift/CoreAudio 常驻核：mix.set v2 节点图（nodes+edges 拓扑执行）、
                        连线求和、RBJ biquad、tap/采集、播放、核内 WAV 录音、逐节点 meters、
                        graph-selftest 自检模式（无 CoreAudio 的进程内 DSP 验证）
src/core/model.js       图模型：Profile/Node/Edge、端口派生、v1(devices)→v2 迁移
src/core/engine.js      纯控制面：CRUD、端口/成环/重复校验、持久化、事件（无 DSP）
src/core/audiocore.js   核客户端：图编译(mix.set v2)、源/输出端点同步、应用 PID 周期调和、
                        meters→levels、录音/tone 转发、sysroute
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
