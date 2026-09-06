# sonicanvas

![platform](https://img.shields.io/badge/platform-macOS%2013%2B-000000?logo=apple&logoColor=white)
![license](https://img.shields.io/badge/license-MIT-green)
[![tests](https://github.com/xiongyihui/sonicanvas/actions/workflows/test.yml/badge.svg)](https://github.com/xiongyihui/sonicanvas/actions/workflows/test.yml)
![ui](https://img.shields.io/badge/UI-%E4%B8%AD%E6%96%87%20%7C%20English-blue)

**macOS 音频路由工作室**（开源版 Loopback）：设备、应用、混音器、效果器、录音机都是一张自由画布上的节点，连线就是声道级的音频通路——单独录某个应用的声音、给一条流加混响、给 OBS 一块虚拟声卡、把系统音频引去任何地方，拖几根线就完成。

[English README →](README.md)

![画布](docs/canvas-zh-dark.png)
*画布一览（深色主题）：绿色实线 = 正在流动的音频；节点自带音量与实时电平*

## 它能做什么

**路由与捕获**

- **按应用捕获**：单独抓取某个应用的音频（会议软件、浏览器、音乐播放器……），应用照常出声，其他应用不受影响；应用重启后自动重新挂接
- **系统音频捕获**：一键把系统输出切到 sonicanvas 虚拟声卡（自动创建专用卡，无需安装 BlackHole；已有 BlackHole 等环回设备也可作回退）
- **虚拟声卡**：自研 HAL 驱动，在 GUI 里直接创建/删除，每块 2–64 声道、最多 16 块，OBS、DAW、会议软件都能直接选它做输入/输出
- **声道级连线**：每个声道一个端口，多条连线进同一输入端口即自动混音；成环会被拒绝
- **系统默认设备一键切换**：物理设备行的「设为默认」直接切换 macOS 默认输入/输出，不用去系统设置
- **效果器**：Apple 自带的 20+ 个 AU 效果器（混响、EQ、延迟……）零安装即用；另支持 CLAP / LV2 / VST3 三种第三方格式
- **内置处理器**：混音器（每路独立音量）、滤波器（低通/高通/增益）、录音机（WAV）、信号发生器（20 Hz–20 kHz 测试音）
- **录音感知**：正在录音的应用显示 REC 徽标，并画出它真实的系统录音来源

**画布与工作流**

- **自动上下画布**：正在发声/录音的应用、涉及的声卡、默认输出自动出现，活动停止自动让位；拉一根线 = 采纳固定
- **多 Profile**：不同场景各存一套路由图，一键切换（全局同时只有一套生效）；可导出 JSON 分享、导入重建
- **全程可撤销**：⌘Z / ⇧⌘Z，增删节点、连线、移动、参数全可逆
- **高效操作**：空白处框选多选、⌘D 复制节点、⌘F 搜索定位、⌘+滚轮缩放、右下角小地图导航
- **⌘K 命令面板与 F 专注模式**：全部动作一个面板模糊搜索直达；F 一键隐藏全部界面元素，画布独占
- **实时可视化**：电平条带削波提示，连线随真实音频流动，静音一眼可辨
- **中文 / English 界面，浅色 / 深色 / 跟随系统主题**

**两种入口**

- **Sonicanvas.app**：原生窗口（Chrome 式统一工具栏，菜单栏切换 Profile、偏好与缩放）；DMG 安装包自包含、零依赖
- **浏览器 / CLI**：daemon 伺服 `http://127.0.0.1:7788`，任意浏览器可开；全部功能均有命令行对应

## 同类对照

|  | sonicanvas | [Loopback](https://rogueamoeba.com/loopback/) | [Audio Hijack](https://rogueamoeba.com/audiohijack/) | [BlackHole](https://github.com/ExistentialAudio/BlackHole) | [eqMac](https://eqmac.app) |
|---|---|---|---|---|---|
| 价格 | **免费，MIT** | $99 | $64 | 免费 | 免费（Pro 收费） |
| 开源 | **是** | 否 | 否 | 是（仅驱动） | 部分 |
| 路由界面 | 节点画布 | 节点界面 | 会话块 | 无（纯驱动） | 无 |
| 按应用捕获 | 是（macOS 14.2+） | 是 | 是 | 否 | 否 |
| GUI 建虚拟声卡 | 是（2–64 声道 × 16） | 是 | 否 | 安装时固定 | 否 |
| 效果器 | AU / CLAP / LV2 / VST3 | 无 | AU + 内置 | 无 | 内置 EQ |
| 录音 | 每节点 WAV | 无 | 是（多格式） | 无 | 无 |
| 已公证 | **暂未**（ad-hoc 签名） | 是 | 是 | 是 | 是 |

诚实的差距：sonicanvas 还年轻——暂未公证（安装说明见下）、不支持乐器/MIDI 插件、不支持向应用送音（macOS 没有这个 API；经虚拟声卡中转是标准解法，sonicanvas 已把这条路自动化）。

## 系统要求

- macOS 13+（**按应用捕获**需 macOS 14.2+）
- 两项系统权限，首次启动会自动弹窗引导：**麦克风**（采集输入设备）、**屏幕与系统音频录制**（按应用/系统捕获）

## 安装

### Sonicanvas.app（推荐）

从 [GitHub Releases](https://github.com/xiongyihui/sonicanvas/releases/latest) 下载 DMG（约 42MB），按机型选：

| 安装包 | 机型 |
|---|---|
| [`Sonicanvas_1.0.0_arm64.dmg`](https://github.com/xiongyihui/sonicanvas/releases/latest/download/Sonicanvas_1.0.0_arm64.dmg) | Apple 芯片（M1 及以后） |
| [`Sonicanvas_1.0.0_x86_64.dmg`](https://github.com/xiongyihui/sonicanvas/releases/latest/download/Sonicanvas_1.0.0_x86_64.dmg) | Intel 芯片 |

> 不确定机型：苹果菜单 →「关于本机」——显示「芯片」为 Apple 芯片，显示「处理器」为 Intel。版本升级后文件名会带新版本号，从 [Releases 页面](https://github.com/xiongyihui/sonicanvas/releases/latest) 取最新即可。

打开 DMG，把 Sonicanvas.app 拖入 Applications：安装包为纯原生（Swift 控制面 + 音频核 + WebKit 壳）且完全自包含，不依赖任何已安装软件；数据存放在 `~/Library/Application Support/sonicanvas`。

> **Gatekeeper 提示**——安装包为 ad-hoc 签名（暂未公证），首次打开会被拦截：
> - **macOS 15（Sequoia）及以后**：先双击打开一次（会被拦下）→ 系统设置 → 隐私与安全性 → 下拉到「已阻止使用 Sonicanvas.app…」→ 点**仍要打开** → 确认。macOS 15 起右键 →「打开」已不再绕过 Gatekeeper。
> - **macOS 13–14**：右键 App →「打开」→「打开」。

<details>
<summary>自行构建 DMG</summary>

```bash
npm run build:dmg        # → dist/Sonicanvas_<版本>_<架构>.dmg（约 42MB）
```
</details>

### 终端运行

```bash
git clone https://github.com/xiongyihui/sonicanvas.git
cd sonicanvas
npm run build:native     # 编译 Swift 音频核（需 Xcode Command Line Tools）
npm run build:control    # 编译 Swift 控制面（sonicanvasd + CLI）
npm run serve            # daemon + GUI → http://127.0.0.1:7788
```

终端模式下权限归责终端：`./bin/sc-audio request-av` 请求麦克风、`./bin/sc-audio tap-permission` 请求系统音频录制。

### 虚拟声卡驱动（App 内置，自动安装）

DMG 内置自研 HAL 驱动：**首次启动 Sonicanvas.app 时自动安装**——弹一次系统管理员密码框，确认后驱动装入 `/Library/Audio/Plug-Ins/HAL` 并重启 coreaudiod，随后虚拟声卡即可用；升级 App 后版本不一致会自动重装。

终端开发模式（源码运行）没有随包驱动，如需虚拟声卡可手动安装：

```bash
scripts/build-driver.sh
sudo cp -R build/SonicanvasVirtualAudio.driver /Library/Audio/Plug-Ins/HAL/
sudo killall coreaudiod
```

未装驱动时系统音频捕获自动回退 BlackHole 等环回设备，其余功能不受影响。

## 快速上手

首次启动会发生三件事：

1. **驱动安装**：弹一次系统管理员密码框，自动安装内置的虚拟声卡驱动（取消也可继续用，虚拟声卡功能下次启动再装）
2. **权限**：麦克风、系统音频录制的授权弹窗依次自动弹出，逐项允许即可（被拒项会给出系统设置直达链接）
3. **演示画布**：全新安装自动生成「Profile 1」——虚拟声卡 + 信号发生器 + 录音机 + 演示连线（未装驱动时为信号发生器 + 录音机）。点信号发生器的 ▶，其他 App 选择 sonicanvas 声卡作输入即可录到测试音；声卡采集侧连着录音机，随时点 REC 试录

三个典型玩法：

| 想要 | 操作 |
|---|---|
| 只录某个应用的声音 | 播放中的 App 自动出现在画布 → 从它的端口拉线到录音机 → 点 REC |
| 给一条流加效果 | 应用 → 添加节点 · 插件 · AU 混响 → 输出设备；在节点卡「参数」面板调干湿比 |
| 给 OBS 一块虚拟声卡 | 添加节点 → 设备 → 新建虚拟声卡（选声道数）→ 把流连到声卡「播放」侧 → OBS 里选它作输入源 |

## 核心概念

### Profile（配置）

一套完整的路由图。全局同时只有一套**生效**（顶栏开关 / 菜单「配置」），未生效的可正常编辑，随时切换。Profile 可导出为 JSON 分享，导入时自动重建、ID 全部重生成，不会与现有配置冲突。

### 节点

| 类别 | 例子 | 要点 |
|---|---|---|
| 设备 | 麦克风、扬声器、虚拟声卡 | 音量/静音与系统设置**双向同步**（带「系统」徽标）；虚拟声卡为双向节点：左侧入 = 播放侧，右侧出 = 采集侧，两侧独立电平 |
| 应用 | Safari、音乐、Zoom | 只记应用名不记进程号，重启自动重挂；「默认输出」开关 = 应用是否照常出声（关掉即应用静音） |
| 处理 / 插件 | 混音器、滤波器、录音机、信号发生器、AU/CLAP/LV2/VST3 效果器 | 同类可加多个；插件实例在改图/调参时复用，混响尾不中断 |

### 连线：一眼读懂音频状态

| 视觉 | 含义 |
|---|---|
| 绿 / 红 | **绿** = 你连的线；**红** = 系统真实通路（应用的默认输出、系统录音链路），不可删，点击即切换 |
| 实线 / 虚线 | 实 = 有音频正在流；虚 = 已连接待命 |
| 变浅 | 该流已静音（点击连线恢复） |

多条线进入同一输入端口 = 混音（求和）。点击绿线 = 静音/恢复；悬停出现「断开」按钮删除。

### 自动画布

正在播放/录音的应用、被使用的声卡、默认输出会**自动出现**（虚线边框 = 自动节点）；活动停止自动消失。在自动节点上拉一根线即「采纳」，它从此固定。手动删除的节点有 60 秒冷静期，不会反复弹出打扰。

## 画布速查

| 操作 | 方式 |
|---|---|
| 连线 | 端口拖拽，或点击-点击两个端口 |
| 静音一条流 | 点击连线（再点恢复） |
| 删除连线 | 悬停 → 「断开」；或选中后 Delete |
| 选中 / 多选 | 点击；Shift/⌘ 加选；空白处拖动框选；Delete 批删 |
| 移动节点 | 拖节点头；方向键微移 1px（Shift = 10px）；多选可整组拖动 |
| 复制 | ⌘D（处理器/插件连同参数一起复制） |
| 搜索定位 | ⌘F（过滤名称 → 居中选中） |
| 命令面板 | ⌘K（全部动作模糊过滤直达） |
| 专注模式 | F（隐藏全部界面元素；F/Esc 退出） |
| 撤销 / 重做 | ⌘Z / ⇧⌘Z |
| 缩放 | ⌘+滚轮（以指针为锚）/ ⌘+ ⌘− ⌘0 |
| 导航 | 右下角小地图，点击/拖动跳转（节点出视野时才出现） |
| 重命名 | 双击节点标题 |

## 效果器插件（AU / CLAP / LV2 / VST3）

- **AU**：系统组件自动枚举，Apple 自带效果器零安装
- **CLAP** → `~/Library/Audio/Plug-Ins/CLAP`
- **LV2** → `~/Library/Audio/Plug-Ins/LV2`
- **VST3** → `~/Library/Audio/Plug-Ins/VST3`
- 或统一放 `~/.sonicanvas/plugins`

添加节点 → 插件页按格式分组浏览（带搜索与重扫描），点击上画布；节点卡「参数」面板为每个参数提供滑杆，调节实时生效。插件扫描在隔离子进程进行，第三方插件崩溃不影响主程序；乐器类（MIDI 合成器）暂不支持。设置中可按格式整体开关。

实测可用：Apple AU 全系（AUMatrixReverb、AUGraphicEQ、AUDelay……）、[Dragonfly Reverb](https://github.com/michaelwillis/dragonfly-reverb)（CLAP/LV2/VST3）、[Airwindows Consolidated](https://github.com/baconpaul/airwin2rack) 等。

## CLI 速查

```
sonicanvas serve [--port 7788] [--no-open]      启动 daemon + GUI
sonicanvas status                               daemon 健康 + Profile 概览
sonicanvas profile list|create|rename|on|off|rm Profile 管理（on/off = 生效切换）
sonicanvas node add|set|rm|list                 节点操作（--app/--mixer/--filter/--recorder/--tone/--to …）
sonicanvas connect|disconnect <p> <a[:ch]> <b[:ch]>   声道级连线（省略 :ch 自动对齐）
sonicanvas sysroute <profile> [--off]           捕获系统音频（自动建卡 + 接线 + 激活）
sonicanvas graph [profile]                      当前音频拓扑（含录音来源/播放去向归因）
sonicanvas physical | apps | plugins | hardware 设备 / 应用 / 插件 / 核状态
sonicanvas debug tone|tap|record …              测试音 / 每节点电平 / 录音排障
sonicanvas doctor                               端到端自检
```

`<profile>` 支持 id/前缀/名称模糊匹配；`:ch` 为 1 起始声道号；全部命令支持 `--json`。默认连接 `http://127.0.0.1:7788`（环境变量 `SONICANVAS_URL` 覆盖）。

## 隐私与架构

全本地运行，无遥测。音频样本全程不离开本机的 Swift 音频核进程：

```
Sonicanvas.app / 浏览器 GUI / CLI ──REST + SSE── 原生 Swift 控制面 sonicanvasd（配置 · 校验 · 持久化）
                                              │ JSON 行协议
                                              ▼
                              sc-audio 音频核（Swift 常驻进程）
                              采集 · 混音 · 滤波 · 播放 · 录音 · 电平
```

深入阅读：[architecture.md](architecture.md)（模块 · 协议 · 数据结构）｜[audio-dev.md](docs/audio-dev.md)（开发实录）｜[feedback.md](docs/feedback.md)（演进记录）

## 已知限制

- 按应用捕获只覆盖**应用进程**：`afplay` 等裸命令行工具无法捕获
- 不支持**向应用送音**（macOS 无进程音频注入 API）：给录音应用喂音请经虚拟声卡中转，sonicanvas 会拒绝此类直连并提示
- 乐器插件（无音频输入的 MIDI 合成器）暂不支持
- ad-hoc 签名的代价：每次重新编译系统都会视为新应用、需重新授权；正式分发需 Developer ID 签名 + 公证
- 旧版本的配置文件不再兼容：升级前请先用旧版导出 Profile JSON，再在新版导入

## 参与开发

见 [CONTRIBUTING.md](CONTRIBUTING.md)。速览：

```bash
npm test              # 控制面测试（Swift 密闭套件 + i18n 检查，无音频硬件也能全量运行）
npm run build:native  # 重新编译 Swift 音频核（解锁 DSP 密闭用例）
npm run test:gui      # Playwright GUI 回归（无头浏览器；先 npm i -D playwright）
npm run build:dmg     # 打包 Sonicanvas.app → DMG（含虚拟声卡驱动）
```

仓库零 npm 运行时依赖；GUI 为无构建步骤的 vanilla JavaScript。

## 许可证

[MIT](LICENSE)
