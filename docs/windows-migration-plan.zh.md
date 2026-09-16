# Sonicanvas Windows 迁移评估与实施方案

> 2026-09-16 方案更新：按用户决定，Windows 主应用改为集成 VB-CABLE，自研 WaveRT 驱动已拆到 [独立仓库](https://github.com/open-string/sonicanvas-windows-driver) 保留。当前使用与许可边界见 [VB-CABLE 集成指南](../windows/vbcable/README.zh.md)，交付见 [Preview 8](windows-preview-8-validation.zh.md)。下文保留原迁移分析；自研驱动作为默认产品后端的旧决策已由本次更新替代，动态系统声卡不再作为 VB-CABLE 基础版能力。

实施进度：当前 Preview 6 面向 Windows 10 22H2 与 Windows 11，工程范围见 [正式版推进说明](windows-release-readiness.zh.md)，下载及验证见 [Preview 6 交付记录](windows-preview-6-validation.zh.md)。下文保留初始架构评估和路线，早期 Windows 11 优先策略已由双系统目标取代。

> 评估日期：2026-09-15。代码基线：当前仓库 `main`，提交 `765fb9e`，产品版本 1.1.0。
>
> 本文是基于代码审阅和公开官方资料的迁移设计。Windows 迁移已在 `codex/windows-migration` 分支启动，具体实现状态见 [Windows 开发入口](../windows/README.md)；尚未完成 Windows 真机验收。工期、延迟和兼容范围均按下文标注的假设评估，不能视为已实现能力。开发前应固定 Windows SDK、WDK、编译器及参考样例的版本。

阅读建议：先看第 2 节理解取音与送音；第 5、6 节是两个重点的详细设计；第 11、12 节用于排期和验收。

## 1. 结论与已确定路线

**2026-09-15 用户决定：Windows 采用 Sonicanvas 自有虚拟音频驱动，不使用、捆绑或推荐 VB-CABLE，也不以第三方虚拟声卡作为验收兜底。** 自有驱动从第一阶段启动；内部采集原型可先运行，Windows 产品 MVP 的跨应用送音必须由自有驱动完成。

同一仓库、共用 Web UI 与协议，Mac 与 Windows 原生后端分别维护。本轮驱动直接使用 WDK 公开接口，实现代码采用项目 MIT 许可；SysVAD 仅作为固定版本设计参考，未链接进产品。参考文件与许可边界见 [驱动第三方说明](https://github.com/open-string/sonicanvas-windows-driver/blob/main/windows/driver/THIRD_PARTY_NOTICES.md)。

**值得迁移，核心使用场景可实现，但应当把它当作“共用产品与协议、重新实现 Windows 音频后端”的项目。**

最大的工作量不在画布，而在原生音频、设备生命周期、控制面的平台适配，以及驱动交付。当前控制面已经是 Swift，不能按照“保留 Node 后端，换一个 Windows 壳”来估算。

两个重点能力的结论如下：

| 用户需要 | Windows 实现 | 是否需要自研驱动 | 判断 |
|---|---|---|---|
| 取出某个应用正在播放的声音 | WASAPI Process/Application Loopback | 否 | 适合首个里程碑，主要难点是应用识别和稳定恢复 |
| 把处理后的声音作为其他软件的麦克风 | 向虚拟播放端点写入，由配对的虚拟录音端点提供给目标软件 | 需要 Sonicanvas 自有驱动 | 固定端点驱动为 MVP 必须项 |
| 在 GUI 中创建、删除任意虚拟声卡 | 自有驱动、设备枚举与管理组件 | 是 | 在固定端点版完成后独立排期 |
| 捕获应用，同时关掉它原本的扬声器声音 | 捕获和原播放路径分别处理 | 可靠的接管方案通常需要虚拟入口 | 没有可以直接替代 Mac `mutedWhenTapped` 的进程捕获参数 |

推荐顺序：

1. **Windows 11 x64 原型**：按应用捕获、麦克风、基础混音、WAV、耳机监听。
2. **自有驱动原型**：固定 `Sonicanvas Send` / `Sonicanvas Microphone` 端点，完成实际 Render→Capture 转送。
3. **可用 MVP**：复用画布、Profile/Block、自动重连，通过自有驱动实现 OBS/会议输入。
4. **产品完善**：Windows VST3/CLAP、原生编辑器、稳定性、完整安装与故障诊断。
5. **驱动扩展**：增加第二对入口端点，再扩展多总线和动态设备。

用户态采集原型与自有驱动可以独立开发和测试。自有驱动是 Windows 产品版的发布条件；驱动未通过时，只交付明确标注的开发原型，不切换到第三方驱动。

## 2. 先讲清楚：取声音与送声音是两回事

### 2.1 单应用捕获：从应用的播放路径复制一份声音

可以把它理解为在播放器输出后接一个分线器：播放器仍照常播放，Sonicanvas 额外拿到一份样本。

```mermaid
flowchart LR
    A[浏览器播放] --> W[Windows 音频系统]
    W --> H[原来的耳机或扬声器]
    W --> L[按进程捕获副本]
    L --> S[Sonicanvas 混音与处理]
    S --> R[录音文件]
```

这里的“捕获浏览器”针对进程或进程树。它既不把处理结果塞回浏览器，也不会自动让 Zoom、腾讯会议或 Discord 多出一个可选麦克风。微软提供的示例支持包含或排除一个进程树，并且不绑定单个物理输出设备。[微软 Application Loopback 示例](https://learn.microsoft.com/en-us/samples/microsoft/windows-classic-samples/applicationloopbackaudio-sample/)

### 2.2 虚拟声卡：给操作系统增加软件音频插口

把虚拟声卡理解为一根没有实体的线：一端可以接收其他程序“播放”的声音，另一端让程序把这些声音当作“录音输入”读取。

```mermaid
flowchart LR
    M[真实麦克风] --> S[Sonicanvas 效果与混音]
    S --> R[虚拟播放端点 Render]
    R --> V[驱动内的音频转送]
    V --> C[虚拟录音端点 Capture]
    C --> Z[会议软件选择它作为麦克风]
```

**Windows 的 Render/Capture 是从使用设备的应用看方向：**

| 操作系统里的端点 | 应用对它做什么 | 在本场景中的角色 |
|---|---|---|
| 播放设备，Render | 应用向它写入声音 | Sonicanvas 的输出目标 |
| 录音设备，Capture | 应用从它读取声音 | 会议软件的输入来源 |

本项目约定 `Sonicanvas Send` 为**播放设备**，`Sonicanvas Microphone` 为**录音设备**。Sonicanvas 向前者输出，会议软件从后者读取。名称、稳定设备身份、格式与数据通路均由本项目驱动实现。

### 2.3 两者组合后的实际价值

```text
浏览器的声音 ──进程捕获──┐
游戏的声音   ──进程捕获──┼─→ 混音 / 效果 ─→ WAV 或分轨录音
USB 麦克风   ──设备采集──┘              ├─→ 本地耳机
                                       └─→ 虚拟播放端点
                                             ↓ 驱动
                                          虚拟录音端点
                                             ↓
                                         OBS / 会议软件
```

因此：**单应用捕获解决“声音从哪里来”，虚拟声卡解决“其他软件如何接到声音”。** 两者可以独立存在，也可以组合。

## 3. 当前代码的迁移边界

### 3.1 已有架构提供了什么基础

当前结构是：Web UI → Swift 控制面 → JSON 行协议 → Swift 音频核。音频样本在原生核内流动，Web 只负责编辑和显示。这条边界适合保留，Windows 无需把实时音频搬到 JavaScript。

以下路径是本次审阅的直接依据，均相对仓库根目录：

| 模块 / 文件 | 当前实现 | Windows 工作 |
|---|---|---|
| `web/app.js`、`web/style.css`、`web/lib/net.js` | 原生 JS 画布、REST、SSE | 主要复用；修改端点 ID、能力判断、键盘行为、壳桥接 |
| `native/sonicanvas-app.swift` | AppKit、WKWebView、菜单、进程拉起、权限 | 新建 Windows 壳；平台窗口代码不能直接复用 |
| `native/control/Sources/SonicanvasKit/Model.swift` | v4 模型、节点类型、端口与图规则 | 复用语义；设备与应用引用需跨平台扩展 |
| `Engine.swift`、`Store.swift`、`Placement.swift` | 图 CRUD、撤销、持久化、布局规则 | 可移植逻辑，需要跨语言契约测试 |
| `HttpServer.swift`、`Daemon.swift`、`Util.swift` | POSIX socket、Darwin 调用、进程和路径处理 | 重做平台基础设施；并非 Windows 可直接编译 |
| `AudioCore.swift`、`Physical.swift`、`AutoLife.swift` | 核客户端、图编译、Mac 应用归因、自动节点 | 保留规则，重写发现、归因与设备身份适配 |
| `native/sc-audio.swift` | CoreAudio、Process Tap、AVFoundation、CoreMIDI、DSP | Windows C++ 音频后端；算法与测试可迁移 |
| `native/virtual-audio.c` | AudioServerPlugIn 动态多设备 HAL 插件 | 独立 Windows 驱动工程；C 语言不代表系统接口可移植 |
| `Driver.swift`、`scripts/build-driver.sh` | 拷贝 HAL bundle、管理员授权、重启 coreaudiod | Windows 驱动安装、设备枚举、更新、卸载、签名 |
| `native/*_host.swift` | AU/CLAP/LV2/VST3 宿主及 NSView 界面 | AU 不迁移；其他格式重做 Windows 加载和编辑器桥接 |
| `.github/workflows/test.yml` | macOS runner、Swift 核、GUI 测试 | 增加 Windows 构建和契约测试，另设音频真机与驱动测试 |

### 3.2 四个不能只改名字的地方

**1. Mac 的一个双向设备，不等于 Windows 的一个端点。**

`Soundcards.swift` 按“同一个设备同时有 inputs 和 outputs”识别声卡。Windows 需分别记录 Render 和 Capture 端点，再由逻辑 cable/bus 将两者关联。不能用显示名称相似来猜配对。

**2. 设备 ID 目前带有整数假设。**

`web/app.js` 存在 `Number(el.dataset.hwId)`，控制面也有 `hwId: Int`。Windows MMDevice endpoint ID 是不透明字符串，不能继续强转为数字。建议增加字符串 `endpointId`；过渡期保留 Mac `hwId`，由平台适配层解析。

**3. 应用身份现在带有 Mac bundle 假设。**

`Physical.swift` 校验 `.app`，`AudioCore.swift` 有 Safari/WebKit 归因。Windows 应分别处理 EXE 路径、包身份、窗口、音频会话、父子进程和进程创建时间。PID 仅为本次运行的定位信息，不能作为持久化应用身份。

**4. 当前静音原声是一项真实产品能力。**

`sc-audio.swift` 的 `startTap` 明确使用：

```swift
desc.muteBehavior = mute ? .mutedWhenTapped : .unmuted
```

Web 上也存在 `muteOriginal` 控件。Windows 首版若只有进程捕获，就必须隐藏或解释该控件，不能收到这个字段后忽略却仍返回“成功”。

### 3.3 不按代码行数给虚假的复用百分比

画布、产品结构、图规则、协议与测试资产具有较高复用价值；原生模块则普遍需要移植或重写。当前 `sc-audio.swift` 为 3,831 行，虚拟设备代码为 3,264 行，且复杂性集中在实时性和系统生命周期。不能据“UI 代码占比”得出“80% 工作已完成”。

## 4. 建议的 Windows 技术架构

### 4.1 技术选择

建议首版使用：

- **界面**：现有 Web UI + WebView2，薄壳采用 C#/.NET 与 WinForms；只承载窗口、菜单、托盘、对话框和 WebView。
- **控制面**：C#/.NET，移植现有图规则和 API；保持独立 daemon/CLI 入口，使用有维护的 HTTP 服务组件。
- **实时核**：C++20 + WASAPI/Windows Core Audio，独立 `sc-audio.exe`，保留 JSON 行协议。
- **插件宿主**：Windows C++ CLAP/VST3/LV2 实现。Preview 5 将每个实时实例放入独立工作进程，以共享内存传递音频/MIDI；扫描仍使用独立进程。状态快照、编辑器和显式故障重试保持在同一产品工作流中。
- **自有虚拟设备**：独立 WDK C++ 驱动工程和受控安装组件。

这是按 Windows 工具链与维护成本作出的建议，不是 Windows 唯一可行架构。若团队已经熟练掌握 Win32/C++，薄壳可直接用 Win32 + WebView2，控制面选择不必影响音频核接口。

保留 Swift 控制面也可以做限时验证，但当前代码中的 Darwin socket、CryptoKit、进程/路径处理和 Mac 应用归因都需要逐项处理；不能把“Swift 有 Windows 工具链”当作“本项目可以原样跨编译”。不建议为首个 Windows 音频原型同时重构全部 Mac 后端。

```mermaid
flowchart TB
    UI[共用 Web 画布] --> SHELL[Windows WebView2 薄壳]
    UI --> API[Windows 控制面 REST 与 SSE]
    CLI[Windows CLI] --> API
    API --> CORE[C++ 音频核 JSON 行协议]
    CORE --> CAP[进程捕获与麦克风]
    CORE --> DSP[混音 图执行 效果]
    CAP --> DSP
    DSP --> REC[异步录音线程]
    DSP --> OUT[WASAPI 输出]
    OUT --> PHYS[耳机或扬声器]
    OUT --> VR[虚拟 Render 端点]
    VR --> DRIVER[虚拟音频驱动]
    DRIVER --> VC[虚拟 Capture 端点]
    VC --> TARGET[目标应用]
    SETUP[受控安装组件] --> DRIVER
```

### 4.2 保留和新增的边界

保留已有 `mix.set`、`record.start/stop`、`capture.start`、`output.start`、`source.stop` 及设备/应用变更事件的产品语义。协议升级时增加明确的版本和能力协商；新增字段不应让现有 Mac 客户端失效。

**建议新增，当前尚不存在：**

```json
{
  "platform": "windows",
  "protocolVersion": 2,
  "capabilities": {
    "processLoopback": true,
    "processLoopbackMuteOriginal": false,
    "endpointLoopback": true,
    "virtualCableProvider": "sonicanvas",
    "virtualDeviceCreate": false,
    "virtualDeviceDynamicChannels": false,
    "setOtherAppOutput": false,
    "pluginFormats": ["clap", "vst3"]
  }
}
```

此 JSON 仅演示某个后期构建的能力形态；实际值须由当前构建、运行时探测和已实现功能共同产生。MVP 未支持插件时，数组必须为空。

其他必要设计：

- 音频核通过管道接收控制数据；PCM 不经 HTTP、SSE 或 JSON。
- 控制线程验证与编译新图，音频线程在块边界切换不可变执行快照。
- 启动/退出由控制面负责，Windows Job Object 或等价生命周期机制避免孤儿进程；若提供后台常驻，明确由谁持有进程。
- 实时核在当前交互用户会话内运行；安装驱动所需权限不扩散到整个音频进程和 WebView。
- WebView 限制导航与消息来源。REST/SSE 保留浏览器/CLI 支持，增加准确的回环 Host/Origin 校验和会话鉴权；浏览器原生 EventSource 的鉴权需采用同源 cookie 等可行机制，不能假定它能随意设置请求头。

### 4.3 目标目录与当前实现

```text
windows/
  shell/                  WebView2 窗口与系统集成
  control/                图模型、REST/SSE、CLI、持久化
  audio/                  WASAPI、DSP、进程发现、插件宿主
  driver/                 WDK 驱动、INF、驱动测试
  installer/              应用与驱动分别升级/回滚
  tests/                  端到端与真机测试工具
shared/
  contracts/              协议与 Profile schema
  fixtures/               跨平台请求、图与音频参考数据
web/                      继续共用
native/                   继续保留现有 Mac 实现
```

在同一仓库维护，Windows 实现已使用 `codex/windows-migration` 开发分支。上图是目标布局；`shell`、`control`、`audio`、`driver`、`tests` 已落地，正式安装器和共享目录抽取仍待完成。CI 包含 Mac 模型对照和多平台控制面测试；共享 UI 改动仍需保护现有 Mac 行为。

## 5. 重点一：获取单应用输出音频

### 5.1 选用哪种 Windows API

三种能力要分开：

| 能力 | 典型接口 | 实际范围 |
|---|---|---|
| 麦克风 / 录音设备采集 | MMDevice + WASAPI `IAudioCaptureClient` | 一个输入端点 |
| 输出设备环回 | WASAPI shared-mode loopback | 某个播放端点的混合声音 |
| 进程环回 | `ActivateAudioInterfaceAsync` + `AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS` | 指定进程树包含或排除的播放流 |

普通设备环回不会自动分离浏览器和游戏，而且只针对所选端点；“录默认扬声器”不等于“录所有设备上的所有声音”。进程捕获的参数包括 `TargetProcessId` 与进程树包含/排除模式。[进程捕获参数](https://learn.microsoft.com/en-us/windows/win32/api/audioclientactivationparams/ns-audioclientactivationparams-audioclient_process_loopback_params)；[普通 WASAPI 环回](https://learn.microsoft.com/en-us/windows/win32/coreaudio/loopback-recording)

### 5.2 系统版本：正式支持与兼容尝试分开

| 系统 | 迁移方案中的定位 |
|---|---|
| Windows 11 x64，先覆盖 24H2 / 25H2 测试镜像 | 首版支持目标；发布时以当时受维护的版本和实测矩阵为准 |
| Windows 10 22H2 等客户实际版本 | 可选兼容轨，逐补丁版本运行功能探测和回归，不默认承诺 |
| Windows ARM64 | 后续单独构建与测试；不能靠 x64 用户态模拟解决内核驱动架构问题 |
| Server / RDP / 多用户会话 | 专项验证，不自动继承桌面支持结论 |

这里有一项必须说明的资料差异：微软示例和参数页标注 `Windows 10 build 20348`，OBS 官方却将其应用捕获范围列为 Windows 10 2004 及以后与 Windows 11。因此，不宜只按一个 build 数字硬编码禁用所有 Win10，也不能以 OBS 能运行作为 Sonicanvas 已兼容的证明。[微软样例要求](https://learn.microsoft.com/en-us/samples/microsoft/windows-classic-samples/applicationloopbackaudio-sample/)；[OBS 官方应用捕获指南](https://obsproject.com/kb/application-audio-capture-guide)

建议产品策略：Windows 11 优先；可选 Win10 构建做实际 activation/录音探测，输出 `supported / unavailable / failed` 与原始 HRESULT。出现无声要同时检查目标是否真的有播放流，不能把合法静音当作 API 不支持。微软通用 activation 页还存在 `20438` 的不同写法，因此应以具体参数页、样例和真机结果共同核对版本约束。[ActivateAudioInterfaceAsync 文档](https://learn.microsoft.com/en-us/windows/win32/api/mmdeviceapi/nf-mmdeviceapi-activateaudiointerfaceasync)

### 5.3 实现流程

1. 枚举活跃 Render 端点及其音频会话，读取会话状态和 PID。
2. 结合进程路径、创建时间、父进程、包身份和窗口信息，构建“用户可识别的应用”。
3. 用户选择应用后解析到一个或多个捕获根，创建进程环回源。
4. 初始化 COM、异步 activation 与回调对象，完整管理异步操作的生命周期。
5. 激活 `VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK`，取得音频客户端并建立 shared-mode 捕获。
6. 在采集线程收到事件后，排空可读包并入预分配 ring buffer。
7. 格式转换/重采样到 48 kHz float32 的内部图，再按声道进入混音。
8. 捕获源提供电平、时间戳、包计数、错误和重连状态；应用停止播放时保持节点待命。

关键配置示意，省略资源管理，不能直接作为生产代码：

```cpp
AUDIOCLIENT_ACTIVATION_PARAMS params{};
params.ActivationType = AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK;
params.ProcessLoopbackParams.TargetProcessId = selectedPid;
params.ProcessLoopbackParams.ProcessLoopbackMode =
    PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE;

// 将 params 封装为 PROPVARIANT 的 VT_BLOB，保持相关对象有效，随后：
// ActivateAudioInterfaceAsync(VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
//                            IID_IAudioClient, ..., completionHandler, ...);
```

工程实现参照微软样例的 activation、事件采集和释放顺序。其样例使用 44.1 kHz、16-bit、立体声并启用格式转换；Sonicanvas 的 48 kHz float32 是内部设计，应在协商后转换，不应假定所有捕获客户端都原生返回这个格式。[微软 LoopbackCapture.cpp](https://raw.githubusercontent.com/microsoft/Windows-classic-samples/main/Samples/ApplicationLoopback/cpp/LoopbackCapture.cpp)

包处理应覆盖：静音标记补零、discontinuity 计数、无效时间戳回退、停止后的异步回调、无包等待的超时退出，以及 audio service 重启。诊断信息在控制线程聚合，实时线程不直接写日志。

### 5.4 “单应用”如何识别才可靠

用户选择的是“Chrome”，系统给的是会话和进程，这中间需要一层应用解析器。

**建议应用引用与运行态结构：**

```json
{
  "kind": "application",
  "selector": {
    "platform": "windows",
    "type": "executable",
    "path": "C:\\Program Files\\Example\\Example.exe",
    "captureScope": "process-tree"
  },
  "runtime": {
    "rootPid": 1234,
    "processCreatedAt": "runtime-only",
    "state": "capturing"
  }
}
```

这是新结构建议。`runtime` 不作为可移植 Profile 身份保存；包应用可改用包身份作为 selector。跨机器路径不能自动等同于同一个应用，应支持重新绑定。

必须处理的案例：

- **Chrome / Edge / Electron**：音频可能在子进程；不要只捕获窗口所属的一个 renderer PID。
- **多个独立实例**：相同 EXE 路径可能有多个根进程；UI 明确“全部实例”还是“选定实例”。
- **启动器与游戏分离**：父进程退出或游戏另启进程时，重新解析，不能盲目扩大捕获范围到所有后台进程。
- **应用重启 / PID 复用**：重新匹配进程创建时间和身份，防止录到后来占用同一 PID 的其他应用。
- **交叉进程会话**：音频 session 不是永远一对一对应进程；API 对跨进程 session 有专门返回状态。[GetProcessId 说明](https://learn.microsoft.com/en-us/windows/win32/api/audiopolicy/nf-audiopolicy-iaudiosessioncontrol2-getprocessid)
- **浏览器标签页**：通用进程环回不能稳定承诺按网页标签分离；标签可能共享音频进程。首版产品描述为“浏览器应用”，单标签功能另立项目。

核心内部以“捕获根 + 模式”为键管理共享源，再向多个图节点扇出。不要为了多个录音器反复打开相同捕获源；同时测试父树与子树重叠，防止相同声音叠加两次。与 OBS 同时捕获同一应用也必须列入兼容测试。

### 5.5 能捕获与不能承诺的范围

- 首版针对当前交互用户会话中普通应用经 Windows 音频栈播放的声音。
- 捕获的是播放流，不自动包含某应用从麦克风读取、但从未播放出来的输入。
- WASAPI 普通环回是共享模式；ASIO、独占输出、硬件卸载与其他特殊路径需要分别验证，不能宣传“任何应用任何声音”。
- 受保护内容可能无法采集；出现静音不通过绕过保护解决。[微软环回限制](https://learn.microsoft.com/en-us/windows/win32/coreaudio/loopback-recording)
- 游戏反作弊、提权应用、包应用、蓝牙和远程桌面按实测建立兼容记录，不以“无需注入”推导必然兼容。
- 没有播放流、应用暂停、捕获失败应显示不同状态。建议：`waiting-for-app → starting → capturing / silent → reconnecting / failed`。

### 5.6 捕获时关掉应用原声：这部分最容易低估

Mac 当前利用 `mutedWhenTapped`，可以“应用原播放静音，但 tap 仍给 Sonicanvas 音频”。Windows 的进程捕获结构没有等价开关；它负责挑选捕获范围，不负责移动或接管目标应用的播放端点。

**首版默认使用复制模式：**

- 应用继续从原耳机出声。
- Sonicanvas 的应用源默认只去录音/虚拟输出，不自动再去同一耳机。
- 用户显式增加监听时，提示原播放与监听可能叠加。

直接在 Windows 音量混合器里静音应用不能作为可靠替代方案：源应用自身静音、会话静音、端点静音是不同层，捕获点与音量行为需要实测。不能承诺把系统会话静音后永远还能拿到所需的完整声音，也不应把别的应用的音量永久改掉。

**需要完全接管播放时，采用虚拟入口：**

```text
目标应用
  └─ 由用户将输出选择为 Sonicanvas Ingress（虚拟播放端点）
       └─ 配对的虚拟录音端点
            └─ Sonicanvas 采集、加效果、再输出到真实耳机
```

这时原声音不再直接到物理扬声器，用户听到的是处理后的声音。也可以继续用进程环回读取该应用，但首选线缆 Capture 路径易于说明；同一个图不要同时采集这两份副本。

首版引导用户在目标应用或 Windows 音量混合器选择输出设备。自动设置其他应用输出、默认设备和通信角色属于独立平台集成功能；不要把未文档化的 `IPolicyConfig` 一类接口作为 MVP 唯一依赖。若后续采用此类适配，需要封装、按系统版本验证并保留手动回退。

如果用户只要求“原声正常播放，同时录下来”，完全不需要上述虚拟入口。

## 6. 重点二：Windows 虚拟声卡

### 6.1 Mac 现有虚拟声卡做了什么

`native/virtual-audio.c` 是 CoreAudio HAL 的 `AudioServerPlugIn`：

- 一个插件暴露最多 16 个设备；产品提供 2–64 声道配置。
- 每个设备有输入、输出和独立环形缓冲，实现播放到录音的环回。
- 多个设备共享虚拟时钟和名义采样率。
- 使用自定义 `wvcg` 属性创建、删除、更新设备。
- 通过宿主保存设备表，重启后恢复设备身份。
- 通道数等变化走 HAL 的配置变更流程，在合适时机提交。

这段代码依赖 CoreAudio、CoreFoundation 和 Mach 时间接口。它通常作为音频服务中的用户态插件工作；Windows 建议路线则进入 WDM/WaveRT 驱动体系，故障影响面和交付方式都不同。不能通过替换头文件把现有 `.driver` 变成 `.sys`。

### 6.2 已确定：自有驱动，不依赖外部虚拟声卡

第一版只做一对固定端点，48 kHz、立体声、PCM16。用户态音频图仍采用 float32，在设备边界转换。

1. 从第一阶段开发有界、按绝对帧编号寻址的转送缓冲，测试多读者、缺帧补零、环回覆盖和流重启。
2. 建立 WDK 工程与固定版本的 SysVAD 参考。已固定的微软驱动样例仓库采用 **MS-PL**，并非 MIT；保留来源、完整许可证与文件声明，后续派生框架源文件继续按其许可证分发。自有独立传输代码使用本项目 MIT 许可证。[固定版本许可证](https://github.com/microsoft/Windows-driver-samples/blob/97429c5623590d52f001249460daf43e6749d777/LICENSE)
3. 将实际 Render 包写入转送缓冲，Capture 客户端以独立时间位置读取；移除测试正弦作为音频输入的样例行为。
4. 完成自己的端点标识、安装包、升级/卸载和签名流程。
5. 用独立录音客户端、OBS 和会议软件验证；测试环境必须没有第三方虚拟声卡依赖。

“驱动缓冲测试通过”“WDK 静态库编译通过”“生成 `.sys`”“设备可枚举”“实际传音”“正式签名”是六个不同状态，开发记录分别报告。纯缓冲库不能标为可安装驱动，原版 SysVAD 也不能改名充当完成品。

### 6.3 自有虚拟音频驱动的实现

建议以微软 **SysVAD / WDM / WaveRT** 作为学习与原型基础。SysVAD 展示了虚拟音频设备、端点、流、格式和电源管理结构，但不是可以直接更名发布的音频线缆。[SysVAD 官方说明](https://raw.githubusercontent.com/microsoft/Windows-driver-samples/main/audio/sysvad/README.md)

本次核对到样例 `minwavertstream.cpp` 的采集路径使用测试正弦信号，Render 另有样例保存逻辑。要让 Sonicanvas 写入的 PCM 真正被会议软件读到，仍需实现 Render→Capture 数据通路、缓冲、格式与时钟行为。[SysVAD 流实现](https://raw.githubusercontent.com/microsoft/Windows-driver-samples/main/audio/sysvad/EndpointsCommon/minwavertstream.cpp)

**首个自有驱动建议只做一对端点：**

```text
播放设备：Sonicanvas Send
                  ↓
          驱动内的有界环形缓冲
                  ↓
录音设备：Sonicanvas Microphone
```

Sonicanvas 自身通过标准 WASAPI 向 `Send` 播放，无需先设计一个把每包 PCM 经私有 IOCTL 灌入内核的接口。对控制/状态确有需要时，再提供范围很小且经过验证的管理接口。

正式的接管播放可增加第二对独立端点：

| 逻辑用途 | Render 端点 | Capture 端点 | 数据方向 |
|---|---|---|---|
| 接收其他应用播放 | Sonicanvas Ingress | Sonicanvas Ingress Capture | 其他应用 → Sonicanvas |
| 送给其他应用录音 | Sonicanvas Send | Sonicanvas Microphone | Sonicanvas → 其他应用 |

**两对端点是两根单向线缆，不是把同一根线缆的两侧交叉连接。** 若 Sonicanvas 既采集某根线缆的 Capture，又把结果送回同一根线缆的 Render，就可能构成反馈。

### 6.4 驱动必须承担的工作

| 工作 | 具体要求 | 为什么重要 |
|---|---|---|
| 端点与格式 | 正确声明播放/录音能力；首版默认 48 kHz 立体声，验证常见 shared-mode 客户端格式转换 | 在设备列表里出现不代表能成功开流 |
| 数据传送 | 把 Render 数据写入已定义的缓冲，Capture 按时间线取对应数据 | 这是“虚拟线缆”真正的功能 |
| 多客户端 | 验证 Windows shared-mode 混合/分发后的行为；同时启动 OBS 与会议软件 | 一个读者不能消耗掉另一个读者的声音 |
| 时钟 / 位置 | 单调的流位置与统一采样时间基准，独立流启停时无非法跳变 | 应用依赖设备位置判断何时读写 |
| 缓冲 / 线程 | 有界、预分配；遵守 IRQL 和内核内存访问约束；明确并发读写顺序 | 错误可能影响整个系统 |
| 缺数据 | 输出零样本并保持时间推进；不重复播放历史内容 | Sonicanvas 崩溃后会议输入应安静 |
| 恢复 | 休眠/唤醒、音频服务重启、端点禁用/启用、应用异常退出 | 用户不会只在实验室中启动一次 |
| 生命周期 | 设备存在不依赖 GUI 窗口存活；应用退出与驱动卸载分离 | 避免会议中的输入设备突然消失 |
| 更新 / 卸载 | 释放流、更新 Driver Store 包、必要时提示重启、可回滚 | 不能留下冲突设备或失效默认路由 |
| 安全边界 | 管理操作校验调用者和参数；应用不持有任意内核读写能力 | 防止配置接口扩大为系统风险 |

对一根线缆采用统一 PCM 时间线、各 Capture 流独立读位置是设计候选；具体与 Windows audio engine 的多流分工在驱动原型中定稿。不要简单把 Mac 的 `FrameRing.pop()` 消费模型原样用于多个外部读者。

### 6.5 设备动态增删为什么难

画布创建一个节点只是改 JSON；Windows 增加一个实际音频端点还涉及设备树、音频端点构建、应用设备缓存、权限与持久身份。

建议分三层交付：

1. **固定端点**：驱动安装后固定暴露一至两对；GUI 只配置路由和逻辑别名。
2. **固定数量多总线**：如四对端点；验证不会造成设备列表混乱和资源浪费。
3. **动态实例**：每个逻辑 cable 对应稳定 UUID 和设备实例，由受控组件创建/删除；删除占用中的实例需要明确状态与恢复策略。

`SwDeviceCreate` 可以参与软件设备枚举，但它本身不会实现音频传输，也不免除驱动要求；该 API 的枚举操作要求管理员权限，设备生命周期也与句柄/持久化策略有关。[Software Device API](https://learn.microsoft.com/en-us/windows/win32/api/swdevice/nf-swdevice-swdevicecreate)

动态实现之前，`va.create` 应返回结构化的“当前平台不支持动态创建”或分配明确标示的已有槽位，不能仅画出一个假设备。应用中修改别名，也不要伪装成 Windows 系统端点名称已改变。

### 6.6 签名与分发是驱动功能的一部分

Mac 当前脚本采用 ad-hoc 签名并安装 HAL bundle；这不是 Windows 零售驱动的交付方案。

分开验证三个层次：

1. **开发调试**：独立测试机、WDK、内核调试和测试签名，用于验证行为。
2. **应用分发**：为 EXE/安装程序建立代码签名、版本、升级和回滚流程。
3. **驱动正式分发**：通过微软硬件开发者流程完成适用测试与签名，生产测试覆盖 Secure Boot 和内存完整性开启的机器。

当前微软资料要求相关硬件 Dashboard 账户关联有效 EV 证书，并区分提交签名证书和微软最终签名。普通 EXE 签名不能替代驱动签名。[驱动签名要求](https://learn.microsoft.com/en-us/windows-hardware/drivers/dashboard/code-signing-reqs)

微软目前将 attestation signing 描述为测试用途，并且不允许其面向零售用户发布到 Windows Update。因此正式驱动应按 **WHCP / HLK 测试与签名路线**预算，不能把“免 HLK attestation”当作已确认的生产捷径；在实际提交前再次核对当时的政策与该设备类别要求。[驱动签名选项](https://learn.microsoft.com/en-us/windows-hardware/drivers/dashboard/driver-signing-offerings)；[Attestation 说明](https://learn.microsoft.com/en-us/windows-hardware/drivers/dashboard/code-signing-attestation)

正式验收不应要求用户关闭 Secure Boot、关闭内存完整性或进入 Test Mode。驱动包进入 Driver Store 后，还需正确枚举实际设备实例；不能把 `pnputil /add-driver` 成功单独当作虚拟声卡创建成功。

### 6.7 范围与回退

本项目只推进自有驱动路线。首版限制为固定端点；动态创建、多总线、多声道扩展在固定版稳定后进行。驱动遇到兼容或签名阻碍时，继续修复并保留用户态开发原型，不以 VB-CABLE、OEM 或其他第三方驱动替换已确定的交付目标。

Web Audio、普通 DLL 或混音算法不能仅凭自身给会议软件增加系统麦克风；自有 WaveRT 端点、驱动数据通路与正式交付流程都必须完成。

## 7. 防重复声音、反馈与会议回声

### 7.1 重复声音

最常见错误：浏览器原声已经到耳机，Sonicanvas 又把捕获副本送到同一耳机。两路时间不同，用户听到重影或回声。

产品规则建议：

- 复制捕获默认不开本地监听。
- 应用源与“系统输出环回”同时进入同一个总线时，提醒可能重复采集。
- 把 Windows 真实播放关系显示为系统关系，不能画成可以由 Sonicanvas 自由删除的普通音频线。

### 7.2 系统环回采到自身

```text
系统环回 → Sonicanvas → 耳机
    ↑                    │
    └──── 被再次捕获 ─────┘
```

建议首版区分两种系统源：

- **某端点的完整环回**：明确可能包含本软件输出，阻止直接回送同一端点的危险默认模板。
- **排除 Sonicanvas 进程树的系统捕获**：利用进程环回排除模式，但须验证输出子进程都属于该树。

一个排除 PID 参数不等于可以任意排除多个无关应用。若需要排除 Sonicanvas、OBS、会议软件等多个独立进程树，可维护允许捕获的源集合，做去重后混音；不要用“系统混音减去几个流”的波形相减方法，因为时钟、处理和延迟可能不同。

### 7.3 会议要做 mix-minus

假设要给远端听到“麦克风 + 音乐”，同时自己监听远端：

```text
发给会议：麦克风 + 音乐 → Sonicanvas Microphone
本地监听：远端讲话 + 音乐 → 耳机
```

远端讲话不要再次送回同一个会议输入。这称为 **mix-minus（返送混音中扣除对方的声音）**。虚拟麦克风本身不会替用户完成这个选择。

提供独立的“会议发送总线”和“本地监听总线”模板，并标出被排除的会议应用。AEC 是声学回声消除，与消除软件路由循环不同；首版以耳机场景为基准，不把通用扬声器 AEC 作为已经解决的能力。

## 8. 实时音频、延迟与长期稳定性

### 8.1 音频图基本契约

- 内部 48 kHz、float32；首版主要用单声道/立体声，通道布局显式描述。
- 麦克风、应用捕获和输出设备可能属于不同的时钟；统一图时间线，并在边界重采样。
- 优先采用设备事件驱动与适当的 MMCSS 调度；不让 GUI、GC、HTTP 或文件写入控制音频节奏。
- 图运行时不分配堆内存、不加载插件、不做文件 I/O，不等待控制线程的长锁。
- 输出模式先 shared-mode；普通端点可探测 `IAudioClient3` 的周期能力，再决定是否缩小缓冲，不假定所有 process loopback 都支持同一套优化接口。[微软低延迟音频说明](https://learn.microsoft.com/en-us/windows-hardware/drivers/audio/low-latency-audio)

### 8.2 不能原样继承 Mac 的缓冲数值

现有 `sc-audio.swift` 使用约 250 ms ring 容量、100 ms 目标水位及 ±200 ppm 漂移调整。它是当前实现为稳定性作出的具体选择；ring 容量不是实际延迟，但目标水位会影响等待。

Windows 若把这些数值直接复制，可能在系统缓冲之外再增加显著监听延迟。建议提供稳定/低延迟两个配置，从真机测量决定水位；保留长期漂移校正的思路，重新调参数。

时钟优先级建议：有稳定主输出时由它驱动图；无物理输出、只录音或输出虚拟设备时，用已选主时基维持图运行。主设备拔出时明确重建时钟与短暂淡出/恢复，不让整个录音永久停住。

### 8.3 建议验收目标，不是当前性能承诺

| 指标 | 初始目标 | 测量方法 |
|---|---|---|
| 无插件、USB/有线设备的麦克风到监听延迟 | 稳定档 p95 ≤ 80 ms；低延迟档争取 ≤ 40 ms | 物理环回脉冲，多次采样；记录设备、驱动和缓冲设置 |
| Sonicanvas 生成的测试音到虚拟 Capture | p95 ≤ 50 ms | 原生发生器时间戳 + 独立 Capture 测试客户端互相关 |
| 稳态连续录音 | 参考配置下 8 小时无非预期丢块、文件可完整解码 | 包连续性、underrun/overrun、WAV 校验和人工抽听 |
| 长时间两路相对对齐 | 校正后 1 小时相对漂移目标 ≤ 20 ms | 周期脉冲/共同时间基准；报告初始偏移与漂移分别是多少 |
| 音频设备恢复 | 设备稳定重新出现后目标 5 秒内恢复或给出明确错误 | USB 插拔、默认设备切换、音频服务重启 |
| 实时开销 | 回调耗时 p99 < 所用周期的一半 | 每次构建固定同一硬件、4 路源、2 路输出与测试图 |

蓝牙、重型插件和会议网络传输不计入上述有线基准；分别公布结果。插件声明延迟应进入预算；若并行干/湿路由尚未实现延迟补偿，必须标明限制。

### 8.4 录音不能被界面或磁盘拖垮

保留现有“实时线程入队，writer 线程落盘，退出时修复文件头”的方向。增加磁盘写入失败、队列溢出和录音文件大小边界的明确策略。

Windows 首版优先 PCM WAV；长录音采用分段文件或 RF64/BWF 的明确格式方案。不要简单继承“无限时长 WAV”的宣传，因为传统 RIFF/WAV 有 32-bit 长度字段。异常退出后的恢复只能承诺已经写入的数据，不能承诺救回尚在内存中的部分。

## 9. 控制面、Profile 与功能迁移

### 9.1 Profile 迁移规则

当前 `CONFIG_VERSION = 4`，节点引用包含 Mac 的 UID、bundle、路径和 PID。建议引入明确版本迁移与平台绑定：

- 共用：节点 ID、布局、连线、增益、滤波器、Block、录音器配置。
- 平台绑定：`platform`、应用 selector、设备 endpoint ID、插件二进制路径。
- 设备引用：逻辑 `busId` 与 Windows `renderEndpointId/captureEndpointId` 分开。
- 插件引用：格式 + 稳定 plugin ID；路径和二进制架构单独解析。

**导入一个 Mac Profile 时：**

1. 复制为新 Profile，保留原文件和原始字段。
2. 导入布局、图结构和支持的参数。
3. Mac 应用、设备、文件路径显示“待绑定”，不删除节点和连线。
4. AU 节点显示不支持；默认使相关处理路径处于待解决状态。用户明确选择旁通或替换后才恢复该路径，避免处理效果悄悄变化。
5. 生成导入报告，列出可用、待绑定、不支持和用户选择的替换。

撤销栈、Block 展开、拓扑检查、声道裁剪、录音状态机等规则应由同一组 JSON fixtures 在 Mac/Windows 各自实现上验证。

### 9.2 功能范围表

| 能力 | MVP | 后续版本 |
|---|---|---|
| Web 画布、主题、中英语言、Profile/Block、撤销 | 保留主要工作流 | 补齐跨平台边角行为 |
| 应用/麦克风采集、混音、gain/高低通、测试音 | 必须 | 多声道与更多内置效果 |
| 输出设备、WAV、基础分轨 | 必须 | RF64/BWF、更多格式与恢复工具 |
| 自有虚拟声卡固定端点 | 必须；OBS/会议输入由自有驱动完成 | 第二对入口、多总线、动态实例 |
| GUI 创建/删除实际声卡 | 不提供虚假的创建按钮 | 自有驱动动态实例阶段 |
| 应用原声开关 | 复制模式不提供等价保证 | 虚拟入口接管及平台路由管理 |
| CLAP/VST3 | 可在 MVP 后的插件阶段加入 | 原生 GUI、状态恢复、延迟补偿 |
| AU 及 Apple 内置 20+ 效果 | Windows 不可用 | 用自有 DSP 或 Windows 插件替代，效果不能宣称完全相同 |
| LV2 | 延后 | Windows 二进制、目录、UI 和 worker 适配 |
| `player` 文件节点 | MVP 可先支持 WAV | 用 Windows 解码后端补齐格式 |
| `midi`、`midiout`、`seq`、乐器插件 | 保留配置并显示未支持 | 独立 MIDI 里程碑，选择 Windows API 后专项验证 |
| 系统默认设备切换与录音应用归因 | 先展示已知状态和提供设置入口 | 按能力扩展；不声称和 HAL 归因完全相同 |

当前 README 对 MIDI 的描述与源码中已有 `midi/seq/midiout` 节点、插件 note 接口并不完全一致。完整功能对齐应逐个验证节点行为，以实际验收范围为准，不仅按 README 的功能列表估时。

### 9.3 插件迁移中一个特殊风险

`native/vst3_host.swift` 目前手写调用 VST3 vtable，注释中明确区分了 Mac 与 Windows GUID 字节序。Windows 不应复制这套 Swift 槽位常量直接调用 DLL；建议使用上游正式 VST3 SDK 接口重新实现宿主，并在选定 SDK 版本时审阅许可证与通知要求。

CLAP 也需要 Windows `LoadLibrary`、库生命周期和 HWND 编辑器集成。Mac `.component`、`.dylib` 或 bundle 中的二进制不能作为 Windows 插件运行。扫描进程隔离不等于实时插件已经完全隔离；首版保留核重启/旁通机制，真正的进程外 DSP 另行评估延迟和共享缓冲。

## 10. Windows 安装与运行体验

建议应用包与驱动包分别版本化：

- 应用可按用户安装，使用 `%LOCALAPPDATA%\Sonicanvas` 等平台路径保存设置与日志。
- 录音目录由用户选定，验证中文用户名、空格、长路径、只读目录和磁盘满。
- WebView2 Runtime 启动前探测；在线安装使用官方 bootstrapper，离线包提供对应 runtime。Windows 11 通常带有 Runtime，但官方仍建议检测。[WebView2 分发文档](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/distribution)
- 固定 .NET/VC++ 运行库发布策略：自包含或随安装器检查安装，避免开发机能运行、用户机缺库。
- 驱动安装是单独的管理员步骤；取消后仍可使用按应用录音和监听。
- 首次使用麦克风时检测设备访问与 Windows 隐私设置，不搬用 Mac 的屏幕录制/TCC 引导。
- 将“关闭窗口后继续路由”做成明确设置；托盘中能停止全部音频和退出。
- 更新先停止录音并完成落盘，再换音频核；更新驱动时向用户说明端点中断或重启需求。
- 应用卸载不删除用户录音；驱动卸载与用户配置清理提供独立选择。

MVP 不自动改全局默认输入/输出。后续若增加接管功能，记录修改前状态和由本应用设置的值；恢复前重新比较，用户期间手动改过的配置不应被覆盖。通信默认设备与普通默认设备角色分别处理。

## 11. 实施阶段、工作量与交付门槛

### 11.1 估算假设

以下是工程估算，不是固定报价：2 名熟悉 Windows/C++ 或 C# 的开发者，兼职 QA；从第一阶段安排有经验的驱动工程师。已有可运行的 Mac 测试作为行为参考，有 Windows 11 x64 实机、USB 声卡和耳机。

不包含首次学习驱动开发的时间，不包含证书采购、组织验证、外部认证排队的确定时长。人员增加也不能线性压缩签名、真机回归和系统兼容问题。

### 11.2 主产品轨

| 阶段 | 日历时间 | 主要交付 | 通过条件 |
|---|---|---|---|
| M0 可行性原型 | 1–2 周 | C++ CLI：进程捕获、麦克风、WAV、指定端点播放；同步启动 D0 缓冲与 WDK 工程；兼容报告 | Chrome/播放器/一个目标会议应用的真实录音证据；未通过不开始大规模 UI 移植 |
| M1 产品骨架 | 4–6 周 | WebView2 壳、Windows 控制面、图协议、基础 DSP、设备发现、Profile、CLI | 用户可从空画布完成采集→混音→录音/监听；Mac 契约测试不退化 |
| M2 可用 MVP | 3–4 周 | 自动重连、分轨、导入报告、自有驱动安装引导、mix-minus 模板、安装包 | 干净 Windows 机器安装；会议通过自有驱动真正收到处理后声音；8 小时基准录音通过；产品公开发布还须 D2 |
| M3 插件与打磨 | 4–6 周 | Windows CLAP/VST3、编辑器、参数持久化、故障恢复、延迟优化 | 选定插件集与完整用户流程验收通过 |

**M0–M2 的用户态工作约 8–12 周**，约 16–24 人周，另加 QA；该时间不代表自带驱动的完整 MVP 已可发布。M2 依赖 D1 完成，公开分发依赖 D2。若只配 1 名开发者，不应沿用此日历时间。

### 11.3 自有驱动轨

| 阶段 | 估算 | 主要交付 | 门槛 |
|---|---|---|---|
| D0 驱动验证 | 1–2 周 | 自有转送缓冲与测试、WDK 工程、SysVAD 固定参考、签名路径确认 | 缓冲测试及 WDK 编译通过；明确尚未实现的端点部分 |
| D1 可传音驱动 | 6–10 周 | 一至两对固定端点、真实 PCM 转送、缓冲/时钟、状态、设备稳定身份 | 多应用读取、休眠、异常退出和长录音通过 |
| D2 正式交付 | 4–8 周及外部等待 | 安装/更新/卸载/回滚、HLK、签名、Secure Boot/HVCI 回归 | 普通用户机器无需测试模式即可安装并稳定使用 |
| D3 动态多声卡 | 另行估算 | 动态实例、通道变更、多总线与跨设备恢复 | 先完成固定端点版数据，再确定需求和成本 |

D0 与 M0 同时启动；M0 的用户态采集可独立验证。D1/D2 约再需 3–5 个月的专门工作窗口，外部流程可能延长；有独立驱动人员时可重叠主产品开发。

建议预算口径：**包含稳定自有固定端点的产品按 4–6 个月起步准备；接近 Mac 全能力、动态多声卡和广泛兼容按 6–9 个月以上项目评估。** 这些区间不是各表时间简单串行求和；必须按实际人员与并行安排重新排关键路径。

### 11.4 第一轮最值得做的六个实验

1. 捕获播放器 A 的 440 Hz 测试音，同时播放器 B 播放 997 Hz，录音中只出现 A。
2. 捕获 Chrome，重启浏览器、切换播放输出设备，再验证自动重新绑定。
3. 麦克风 + 应用混音送进自有 `Sonicanvas Send`，再从 `Sonicanvas Microphone` 由独立录音客户端及目标会议应用读取。
4. 同一应用原声与副本监听对比；虚拟入口接管后只剩处理后路径。
5. 同一个捕获源送两台录音器，另启动 OBS 捕获同一应用，检查互相影响和重复音量。
6. 两路独立设备持续录音，测延迟、水位、丢块和漂移，并注入 USB 拔插/休眠。

这一轮的交付是可解码音频、日志、测试配置和复现步骤，而不只是“调用 API 返回成功”。

## 12. 验收矩阵

| 类别 | 必测案例 | 必须保存的证据 |
|---|---|---|
| 应用隔离 | 双测试音、多个应用、多个窗口/实例、父子树重叠 | WAV + 频谱；A 存在，B 目标泄漏低于 A 60 dB，具体测试增益固定 |
| 应用生命周期 | 暂停/继续、关闭/重启、PID 复用、后台无窗口 | 状态事件、重新绑定身份；不会录错应用 |
| 输出切换 | 默认设备、应用自选设备、USB/HDMI/蓝牙 | 捕获连续性和恢复时间；不扩大/丢失选定应用范围 |
| 捕获层级 | WASAPI shared、独占、ASIO、提权应用 | 标明支持/不支持/待测；失败有具体原因 |
| 虚拟传音 | Sonicanvas→自有驱动→独立客户端→OBS/会议软件 | 接收端录音与实际选中端点截图 |
| 麦克风识别 | 单声道会议输入、立体声音乐输入、48/44.1 kHz 客户端 | 声道方向与电平正确，无丢右声道/错误合并 |
| 多应用 | OBS + 会议软件同时使用虚拟输入 | 两边都有连续样本；一边退出不影响另一边 |
| 反馈防护 | 捕获自身、回送同一 cable、会议远端返送 | 图检查、模板行为和真实录音 |
| 设备生命周期 | 拔插、禁用、睡眠、音频服务重启、用户退出 | 状态恢复记录；文件有效且无历史音频重放 |
| 长期稳定 | 8 小时基准、CPU 压力、磁盘慢/满 | 丢块计数、p99 回调时间、ring 水位、文件校验 |
| UI/壳 | Ctrl 快捷键、文件对话框、多显示器/DPI、托盘退出 | 原生窗口交互验证；不能只跑无头 Chromium |
| Profile | Mac 导入、待绑定、AU 不支持、撤销、导出再导入 | JSON 对照报告；不丢原始图和配置 |
| 安装 | 干净系统、无 runtime、中文路径、普通账户、升级/卸载 | 安装日志、版本、设备列表和重启结果 |
| 驱动正式版 | Secure Boot/HVCI、Driver Verifier/HLK、崩溃恢复、升级回滚 | 测试结果、签名验证和独立实机验收 |

Driver Verifier/内核调试放在专用测试环境执行。CI 分为三层：

1. 每次提交：构建、图规则、协议、DSP、文件格式、UI 自动化。
2. Windows 音频实机：真实声音、时钟、插件、设备和多应用。
3. 驱动发布实验室：安装、签名、系统安全设置、生命周期与认证。

云 CI 的无音频 runner 或 Mac 上的 Windows ARM 虚拟机不能替代 Windows x64 真实音频和驱动验收。

## 13. 风险、回退与立项条件

| 风险 | 概率 / 影响判断 | 应对与回退 |
|---|---|---|
| 自有驱动签名或稳定性延后 | 高影响 | 用户态保留为开发原型；修复自有驱动并延后产品发布，不替换为外部线缆 |
| 应用原声不能等价静音 | 已知能力差异 | 首版复制模式，后续虚拟入口；不伪装 Mac 开关语义 |
| Windows 10 版本差异 | 中高 | Win11 为主，可选 Win10 功能探测与兼容列表 |
| 进程树识别错误 | 中高 | 路径/包身份/创建时间，重叠去重，清楚显示实例范围 |
| 监听延迟过高 | 中高 | 先测音频闭环，重新设计 ring 水位；插件和蓝牙单列 |
| 第三方插件导致音频核退出 | 中高 | 扫描隔离、失败黑名单、实时核重启与显式旁通状态 |
| 控制面重写破坏行为一致性 | 中高 | 从现有测试提取共享 fixtures，按端点逐项移植 |
| 动态设备导致外部软件丢绑定 | 高影响 | 固定端点先交付，稳定设备 ID，变更采用事务流程 |
| 会议仍有回声/音量异常 | 中高 | mix-minus、耳机模板，检查目标软件 AEC/AGC/降噪设置 |
| 一次要求完全对齐所有节点 | 高 | 明确 MVP 与后续范围，未支持节点保留但不静默运行 |

**建议立项条件：**明确两个首发工作流——“单独录某个应用”和“处理后的麦克风 + 应用音乐送进会议/OBS”；提供 Windows x64 真机；安排可负责长期 Windows 音频维护的人。M0 完成后，再按录音证据、延迟和应用兼容情况决定后续投入。

首发要求已确定为“一次安装、自带虚拟麦克风、无需第三方驱动”。M0 同时启动 D0，最终公开发布时间以自有驱动 D2 和用户态验收共同完成为准。

## 14. 方案选择摘要

**推荐方案：共用 Web 画布与产品协议，C# 控制面 + C++ WASAPI 音频核；Windows 11 x64 优先；进程捕获与自有驱动同时启动，固定端点先交付，自有驱动为 MVP 必须项。**

评估时最需要记住的三句话：

1. Windows 可以按应用抓播放音频，通常无需为此安装自有虚拟声卡。
2. 要让任意会议软件把混音结果当作麦克风，需要可用的系统虚拟录音端点或该软件自己的专用输入集成。
3. Mac 的“静音原声”和“动态创建多声卡”都是额外的产品能力，Windows 首版不会因为接入 WASAPI 就自动获得它们。

## 15. 资料与复核入口

下列资料在本次评估中查阅；系统兼容、驱动签名与分发要求须在实际发布前再次核对。本文中的排期、UI 规则、协议扩展和验收目标属于工程设计建议，不是来源文档对 Sonicanvas 的承诺。

- [项目现有架构](../architecture.md)：控制面、音频核、协议与测试结构。
- [微软 Application Loopback 示例](https://learn.microsoft.com/en-us/samples/microsoft/windows-classic-samples/applicationloopbackaudio-sample/)：进程树捕获及排除。
- [进程捕获参数](https://learn.microsoft.com/en-us/windows/win32/api/audioclientactivationparams/ns-audioclientactivationparams-audioclient_process_loopback_params)：PID、模式和最低版本标注。
- [ActivateAudioInterfaceAsync](https://learn.microsoft.com/en-us/windows/win32/api/mmdeviceapi/nf-mmdeviceapi-activateaudiointerfaceasync)：异步 activation 与对象生命周期。
- [微软示例源码](https://raw.githubusercontent.com/microsoft/Windows-classic-samples/main/Samples/ApplicationLoopback/cpp/LoopbackCapture.cpp)：格式、事件循环与录音。
- [WASAPI Loopback Recording](https://learn.microsoft.com/en-us/windows/win32/coreaudio/loopback-recording)：端点环回、共享模式与受保护内容。
- [GetProcessId](https://learn.microsoft.com/en-us/windows/win32/api/audiopolicy/nf-audiopolicy-iaudiosessioncontrol2-getprocessid)：音频会话的进程归因。
- [OBS 官方应用捕获指南](https://obsproject.com/kb/application-audio-capture-guide)：Windows 兼容范围的产品实践参照。
- [SysVAD README](https://raw.githubusercontent.com/microsoft/Windows-driver-samples/main/audio/sysvad/README.md) 与 [流实现](https://raw.githubusercontent.com/microsoft/Windows-driver-samples/main/audio/sysvad/EndpointsCommon/minwavertstream.cpp)：驱动框架与示例行为。
- [SwDeviceCreate](https://learn.microsoft.com/en-us/windows/win32/api/swdevice/nf-swdevice-swdevicecreate)：软件设备枚举、权限和生命周期。
- [Driver signing requirements](https://learn.microsoft.com/en-us/windows-hardware/drivers/dashboard/code-signing-reqs)、[Signing options](https://learn.microsoft.com/en-us/windows-hardware/drivers/dashboard/driver-signing-offerings)、[Attestation](https://learn.microsoft.com/en-us/windows-hardware/drivers/dashboard/code-signing-attestation)：证书、测试与签名流程。
- [Low Latency Audio](https://learn.microsoft.com/en-us/windows-hardware/drivers/audio/low-latency-audio)：缓冲与低延迟接口。
- [WebView2 Runtime 分发](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/distribution)：安装探测、在线与离线部署。


## 2026-09-15 实现进度：Preview 3 与自有 WaveRT 驱动

同仓库分支 `codex/windows-migration` 已形成自包含 Windows x64 预览包：WinForms/WebView2 壳 → .NET 控制服务 → C++ 常驻原生图。数据通路包括 WASAPI 输入/应用/系统捕获、内置 DSP、监听接口、异步多声道 WAV；文件播放走 Media Foundation。应用按可执行文件路径和创建时间绑定，故障流约每 5 秒重试。已有 Mac 模型对照、DSP 信号、HTTP/SSE、WAV、崩溃恢复和浏览器交互证据。

自有虚拟声卡已推进为原始 MIT 许可的 PortCls/WaveRT 驱动：固定播放/录音端点、统一 QPC 时钟、30 ms 采集等待、真实 PCM 转送、MDL 缓冲、计时器通知、INF、安装工具和测试签名包。实现直接使用 WDK 接口，SysVAD 只保留作设计参考，不链接其源文件。**没有改回 VB-CABLE 路线。** Windows WDK 编译、静态分析、INF/catalog 校验与测试签名已通过；驱动实际装载、OBS 收音、多客户端、睡眠和 HVCI 尚待测试。

完整逐项状态与测试边界见 [功能对齐记录](../windows/parity.md)，试用步骤见 [Windows 测试说明](../windows/WINDOWS-TEST-GUIDE.md)。MIDI、插件、原声接管、动态虚拟声卡、设备时钟漂移与正式安装签名仍须完成；预览包交付不代表已达到 Mac 全功能对齐。


## 2026-09-15 第二轮实现：Preview 4

本轮按用户要求补 MIDI、第三方插件、动态声卡、原声接管和多设备时钟，沿用同仓库 `codex/windows-migration` 和自研驱动路线。前面首版/阶段表描述的是迁移起点，当前状态以本节及 [功能对齐记录](../windows/parity.md) 为准。

1. **MIDI**：WinMM 硬件端口、软件键盘、16 步音序器、采样偏移、CC/弯音/触后、断线扫尾。外部虚拟 MIDI 输出与 SysEx 尚未提供。
2. **插件**：CLAP/VST3/LV2 动态加载、独立扫描进程、参数与 MIDI、HWND 编辑器、状态持久化及并行路径延迟补偿。VST3 接口采用 MIT 版本；LV2 的 Turtle 元数据使用 Serd。状态保存与图交换检查当前参数，防止较旧快照覆盖新编辑。每种格式使用独立 ABI 测试 DLL 进行运行验证；厂商插件兼容仍需实际覆盖。
3. **自有声卡**：WaveRT 0.4 每实例独立缓冲，最多 16 张卡、每卡 1–64 声道；界面通过受控管理员工具创建/改名/改声道/删除真实 PnP 设备。重配置暂停图并重启实例；未把 UI 别名当作系统设备更新。
4. **原声接管**：专用自有 App Capture 入口，逐应用修改三个输出角色，仍用进程环回隔离不同应用。选择进程捕获是为了避免多个应用共享入口后混在一起；避免同图同时采集线缆副本。修改前持久化恢复日志，恢复时比较当前值，保留用户后来的路由选择；控制服务退出守护和启动恢复共用同一日志。私有 AudioPolicy ABI 通过接口探测封装，失败会反馈给节点；不把进程环回的复制能力描述成自动静音。
5. **独立时钟**：用户态每个输入/输出边界使用 32 tap 分数延迟重采样及缓冲反馈，校正持续速率漂移。目标边界缓冲约 30 ms，校正上限 ±2000 ppm；可见诊断包括校正量、缓冲深度和恢复次数。此实现没有跨设备起始时间测量，不提供硬件相位同步承诺。

详细测试流程、支持范围和实际证据见 [Preview 4 验证记录](windows-preview-4-validation.zh.md) 与 [测试指南](../windows/WINDOWS-TEST-GUIDE.md)。Windows 驱动装载、物理 MIDI、多设备长时运行及真实应用接管不能由交叉编译或模拟算法测试代替；仍是完整产品验收条件。
