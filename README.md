# wavway

macOS 音频路由工作室：虚拟设备、多源混音、**按应用捕获（Core Audio Process Tap）**、系统音频捕获（BlackHole）、实时监听与录音 —— Web GUI + CLI，全部真实硬件输入输出。

```
浏览器 GUI / wavway CLI ── REST + SSE ── Node 控制面（设备图·持久化·API）
                                            │ JSON 行协议 (stdio)
                                            ▼
                            ┌─────────────────────────────┐
                            │  ww-audio core（Swift 常驻） │
                            │  Process Tap / 麦克风采集     │
                            │  10ms 实时混音线程（时间锚定） │
                            │  播放 · WAV 录音 · meters     │
                            └─────────────────────────────┘
音频数据全程不离开 core 进程（零管道往返）；Node 仅管理路由图。
（无 core 时自动回退到逐流子进程模式，功能等价、延迟略高）
```

## 快速开始

```bash
npm test                          # 49 个测试（核心/API/CLI/硬件/系统路由）
node bin/wavway.js serve          # daemon + GUI: http://127.0.0.1:7788
open http://127.0.0.1:7788        # GUI
```

> **必须在 Terminal.app 中启动 daemon**（权限归责宿主，见下文权限章节）。
> `bash /tmp/wavway-terminal-setup.sh` 一键请求权限并启动。

## 权限（macOS TCC，一次配置）

| 权限 | 用途 | 授予方式 |
|---|---|---|
| 麦克风 | 采集物理输入设备、虚拟设备环回 | Terminal 里 `./bin/ww-audio request-av` → 弹窗点允许 |
| 系统音频录制 (Screen & System Audio Recording) | Process Tap 按应用捕获 | Terminal 里 `./bin/ww-audio tap-permission`；若无弹窗 → 系统设置 → 隐私与安全性 → 屏幕与系统音频录制 → 打开"终端"开关（该页有 +） |

- 权限归属于**运行 daemon 的终端**；无权限时 macOS 会**静默返回零数据**（不会报错）
- `./bin/ww-audio check` 自检设备访问；`processes` 查看进程权限状态

## 三种音频捕获方式

| 方式 | 命令/GUI | 说明 |
|---|---|---|
| **按应用捕获**（推荐） | GUI 应用列表点击（🔊=正在发声）· `wavway source add <dev> --app QQMusic` | Core Audio Process Tap（macOS 14.2+），只捕获该应用，无需改系统输出 |
| 物理设备采集 | `--input "MacBook Pro Microphone (Input)"` | HAL 采集，支持 1-64 声道 |
| 系统音频（全部应用） | `wavway sysroute <dev>` | 自动把系统输出切到 BlackHole 并接线（`--off` 恢复），需安装 BlackHole |

## CLI 速查

```
wavway serve [--port 7788] [--no-hardware]     启动 daemon + GUI
wavway status | device create/list/info/rename/on/off/rm
wavway source add <dev> (--input <hw>|--app <name>|--virtual <dev>) [--volume] [--mono] [--map 0,1]
wavway source set <dev> <src> [--volume] [--mute|--unmute] [--mono|--stereo] [--passthru|--no-passthru] [--map]
wavway output add <dev> --to <hw> | monitor <dev> (--to <hw>|--off)
wavway hardware | apps | physical | sysroute <dev> [--off]
wavway tone <dev> [--freq] [--ms] | tap <dev> | record <dev> [--ms 3000] [-o out.wav]
wavway doctor                                  端到端自检
```

`<dev>` 支持 id/前缀/名称模糊匹配；所有命令支持 `--json`。

## GUI

现代暗色路由画布（`web/`，vanilla JS 无构建步骤）：

- **三列信号流画布**：源卡（左）—贝塞尔连线→ 混音枢纽（中）—连线→ 输出/监听（右），连线随实时电平发光流动（Audio Hijack 式"连线即电平表"）
- **模板化空状态**：播客混录 / 应用录音 / 系统音频 / 空白设备，一键接好线
- **弹出式添加面板**：源（应用🔊发声标识/输入设备/虚拟设备）与输出均带搜索、支持连续添加；应用页内嵌系统音频开关
- **实时反馈**：每源电平表（峰值保持）、主电平 dBFS 读数、SSE 推送、录音计时
- **渐进披露**：声道映射折叠在"高级"抽屉；hover 源卡高亮其枢纽声道
- 模态确认删除、toast 反馈、键盘可达（Esc/Enter）、`prefers-reduced-motion` 降级

## 架构（Node 控制面 + Swift 实时核）

```
bin/ww-audio            Swift/CoreAudio 常驻核（`core` 模式：JSON 行协议、tap/采集、
                        10ms 混音线程（绝对时间锚定 48k）、播放、核内 WAV 录音、
                        meters/设备变化事件；另含单发模式 tap/capture/play/check/…）
src/core/audiocore.js   核客户端：路由图编译(mix.set)、源/输出端点同步、
                        meters→levels、录音/tone 转发、sysroute
src/core/engine.js      设备图事实源: CRUD、DSP 语义、嵌套防环、模拟混音(回退/测试)
src/core/hardware.js    回退实现（无核时逐流子进程管理）
src/api/server.js       REST + SSE + 静态 GUI（core/回退双模式适配）
src/cli/                wavway CLI          web/   GUI (vanilla JS)
```

- `scripts/build:native`（package.json）重新编译 Swift 助手（需 swiftc，macOS 14.2+ SDK）
- 测试使用 `test/fixtures/fake-audio-helper.mjs` 模拟硬件（无需麦克风/扬声器即可全量回归）

## 已知边界

- Process Tap 只能捕获**应用进程**（CoreAudio 注册的进程对象）；`afplay` 等裸 CLI 工具不可 tap
- 按应用捕获需要 macOS 14.2+；旧系统请用 sysroute（BlackHole）方案
- 真正"系统可见的虚拟声卡"（供 OBS 等直接选择）需要 AudioServerPlugIn 驱动，wavway 当前以应用内路由 + BlackHole 的方式提供等价能力
