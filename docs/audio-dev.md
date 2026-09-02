# macOS 音频路由开发实录 — sonicanvas 全程经验总结

> 项目：用 Web GUI + CLI 对标专业音频路由工具的全部能力（虚拟设备、多源混音、按应用捕获、监听、录音）。
> 形态演进：纯 Node 模拟引擎 → Swift CoreAudio 助手 + 逐流子进程 → **Node 控制面 + Swift 常驻实时核**。
> 每一条都是踩过坑、有实证的教训（附当时的判断错误，避免重蹈）。

---

## 1. 架构：增量演进优于推倒重写

**最终形态**（推荐给同类项目）：

```
浏览器 GUI / CLI ── REST + SSE ── Node 控制面（设备图·持久化·API）
                                       │ JSON 行协议（stdio）
                                       ▼
                       Swift 常驻核（数据面：tap/采集 IOProc →
                       环形缓冲 → 混音 → 播放 IOProc；核内 WAV 录音）
```

关键决策与理由：

| 决策 | 理由 |
|---|---|
| **音频数据不穿过 Node** | PCM 全留在核内（IOProc→ring→混音→IOProc），控制面只发路由图。管道往返和 100ms tick 是延迟/卡顿之源 |
| **保留逐流子进程模式作回退** | 无核/核失败时功能等价（慢一点），测试与容灾双保险 |
| **REST/CLI/GUI 合同在架构重构时零变化** | 50 个测试资产全程存活；重构只动实现层 |
| 拒绝过"全 Swift daemon" | 会丢掉 Node 的 HTTP/JSON/CLI/测试生态，成本 5 倍收益相同。正确的中间态就是"Swift 实时核 + JS 控制面" |

**教训**：当时若先 `git init` 再动手，多轮 python-patch 改 Swift 的回退成本会低得多。**项目第一天就上版本控制**。

---

## 2. TCC 权限：最大坑群，且失败全是"静默"的

### 2.1 两条独立权限，缺一表现不同

| 权限 | 系统设置路径 | 缺失时的表现 |
|---|---|---|
| 麦克风 | 隐私与安全性 → 麦克风 | 采集物理输入/环回设备 = **全零数据，不报错** |
| 系统音频录制 | 隐私与安全性 → **屏幕与系统音频录制** | Process Tap 创建失败或**静默零流** |

**黄金法则：零数据 ≠ 链路坏了，先查权限。** "数据形态正常但内容全零"是 macOS 权限静音的标准签名。

### 2.2 权限归责（responsible process）

- CLI 子进程的权限**归责于宿主**（Terminal → node → sc-audio 全记在 Terminal 名下）
- GUI app 无 `NSMicrophoneUsageDescription` → 子进程请求被**直接拒绝且不弹窗**；麦克风权限页**没有 "+"**（无法手动添加）
- `NSSystemAudioUsageDescription` 是系统音频录制的弹窗前提；bundle 化 helper（`open` 启动）可弹窗，但授权落在 bundle 上，**直接执行 bundle 内二进制不继承**（归责仍宿主）
- **实用解**：① daemon 固定从 Terminal 启动（一次性授权 Terminal 两条权限）；② AudioCap 移植的 TCC 私有 SPI（`dlopen TCC.framework` → `TCCAccessPreflight` / `TCCAccessRequest` + `kTCCServiceAudioCapture`）做检查与主动请求

### 2.3 -10851 (InvalidPropertyValue) 不一定是权限

**真实翻车**：内置麦克风 set device 报 -10851，一度判定为 TCC 拒绝。真凶是**采集时未禁用 output element 的 IO**——input-only 设备会拒绝这种配置：

```swift
// 打开 input-only 设备（如内置麦克风）前必须：
AudioUnitSetProperty(unit, kAudioOutputUnitProperty_EnableIO, .input,  1, &enable)  // 开输入
AudioUnitSetProperty(unit, kAudioOutputUnitProperty_EnableIO, .output, 0, &disable) // 关输出！
AudioUnitSetProperty(unit, kAudioOutputUnitProperty_CurrentDevice, ...)
```

同环境下 BlackHole（in+out 设备）一直成功——同病不同象。**排查时用"同类不同型设备"交叉对照。**

### 2.4 权限环境自动化：term-agent

测试命令需要 Terminal 权限宿主 → 写了 FIFO 代理（`scripts/term-agent.sh`）：用户在 Terminal 启动一次，ZCode 通过 `echo "seq|cmd" > /tmp/sonicanvas-agent.in` 远程执行并取回结果。**把"请用户粘贴命令"变成 API 调用**，调试节奏提升一个量级。

---

## 3. CoreAudio API 层的坑（按伤害排序）

### 3.1 StreamFormat 作用域 — 本项目最深的 bug

**现象**：所有经播放器输出的声音慢速变调（440Hz 正弦实测 220Hz），RMS 却完美。
**定位**：诊断计数显示设备每秒只拉 ~25k 帧（应为 48000）；声明任何 client rate 都不影响结果。
**根因**：播放的 client 格式设在了 `kAudioUnitScope_Output`（设备侧）。正确写法：

```swift
// 播放：client 格式设在 INPUT 作用域（渲染回调这一侧）
AudioUnitSetProperty(unit, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Input, 0, &fmt)
// 采集：client 格式设在 OUTPUT 作用域 element 1（输入回调那一侧）
AudioUnitSetProperty(unit, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Output, 1, &fmt)
```

**教训**：HAL 单元的 scope 语义必须严格按"数据流经的端口"来；错误配置不报错，只在速率上暴露。

### 3.2 输入回调的 ioData.mData 是 NULL

HALOutput 输入回调里直接用 ioData 会拿到空 —— 必须**预分配 AudioBufferList**（容量 ≥ 8192 帧）再 `AudioUnitRender(unit, flags, ts, 1, frames, abl)`。修复前采集回调零字节。

### 3.3 聚合设备：先建空的，再设属性

Process Tap 的私有聚合设备，两种写法实测分化：
- **内联子设备字典**（AudioCap 的写法）：GUI 进程可用，**CLI 进程下产生"无流"聚合设备**（IOProc 永不回调）
- **空聚合 + property 设置**（weave 的写法）：CLI 稳定可用

```swift
AudioHardwareCreateAggregateDevice(["uid":…, "name":…, "is-private":true])   // 先空
setProperty(kAudioAggregateDevicePropertyFullSubDeviceList, [masterUID])      // master=默认输出（时钟）
setProperty(kAudioAggregateDevicePropertyTapList, [tapUID])                   // 挂 tap
// 轮询 kAudioDevicePropertyStreams(input) 直到出现（最多 5s）再建 IOProc
```

### 3.4 Process Tap（按应用捕获）要点

- **macOS 14.2+**，纯用户态，无需驱动/root —— per-app 捕获的正解
- 只能 tap **注册过进程对象的 app**（`kAudioHardwarePropertyProcessObjectList`）；`afplay` 等裸 CLI 不在列表、无法 tap
- `CATapDescription(stereoMixdownOfProcesses:)` + `uuid` + `isPrivate`；`kAudioTapPropertyFormat` 决定重采样需求
- **`mutedWhenTapped` 固定于 tap 创建时**——"原声静音"开关要生效必须**重启 tap**（syncGraph 检测 mute 变更 → stop+start）
- Apple 官方示例（CapturingSystemAudioWithCoreAudioTaps）在 CLT-only 机器上的编译路径：检出 2024 初始版 + 补 import + 去 `#Preview` 宏 + 去 `isProcessRestoreEnabled`（新 SDK 属性）+ `clang++ -isysroot $(xcrun --show-sdk-path)` 编译 .mm 再链接 `-lc++`

### 3.5 系统默认输出与音量副作用

- `kAudioHardwarePropertyDefaultOutputDevice` 可 get/set —— sysroute（系统音频捕获）的基础
- **陷阱**：设备成为默认输出时，系统输出音量会同步进去（BlackHole 被拉到 0.156 → 全链路音频只剩 15.6%）。**切默认输出后必须锁定环回设备音量**（`kAudioDevicePropertyVolumeScalar` set 1.0）

### 3.6 管道与进程生命周期

- `FileHandle.read(upToCount:)` 在管道暂无数据时返回空 → 被误判 EOF → 核刚启动即自杀。**用 POSIX `read(0,…)` 阻塞语义**（0 才是 EOF）
- stdout 断管：`FileHandle.write` 抛 NSException 崩进程 → 用原生 `write(1,…)` + 失败即退出（父进程负责重启）

---

## 4. 时序与速率：三条"看不见的失真"路径

### 4.1 定时线程的速率漂移（10% 级）

`Thread.sleep(0.01)` 实际周期 ~11.1ms（精度+调度）→ 固定 480 帧/tick 的供给率只有 ~43k/s：
- 播放欠载 → 周期性静音填补 → **咔哒/刺耳**
- 录音变短（4 秒只剩 3.59 秒）

**修复阶梯**（都做过，最终形态是最优）：
1. 绝对时间锚定：`due = elapsed × rate`，按差值产帧（追平长期速率，误差 0.3%）
2. **设备时钟驱动（event-driven，最终方案）**：混音逻辑放进**主输出端点的渲染 IOProc**——设备要多少帧就混多少帧，零 sleep、零漂移、零欠载；无输出端点时才用低频线程兜底（驱动录音/meters）

### 4.2 长文件播放截断（环形缓冲丢旧）

播放器 stdin 读取快于实时，ring 只 2 秒容量 → drop oldest → 20 秒文件"播完"于 ~2 秒。
**修复**：读循环按 ring 水位背压（`byteCount > capacity - 128KB` 就 sleep），让上游管道自然限速。

### 4.3 重采样的跨块连续性

tap 原生格式可能非 48k（44.1k 等）。**每块独立重采样会在块边界产生样本跳变**（每 ~10ms 一次咔哒）。重采样器必须保存**上一块末帧 + 小数读取位置**，块间无缝衔接。线性插值对 44.1↔48k 足够（实测 1kHz 保持 990Hz，误差 <1%）。

### 4.4 实时线程纪律

IOProc 内：无锁等待（可用锁但临界区微秒级）、**无堆分配**（scratch 数组复用、容量预检查）、无日志/JSON。meters/record 在回调内只做累加，上报/落盘交给普通线程。

---

## 5. 调试方法论（这次真正破案的部分）

### 5.1 保真度闭环：已知信号 → 全链路 → 数学分析

构造**数学上完全已知的信号**（0.6 幅度 440Hz 正弦，理论 RMS=0.4243），播放→采集→Python 分析器量化五个维度：

| 指标 | 揭示的问题类型 |
|---|---|
| 时长（帧数/48000） | 速率漂移、截断、断流 |
| RMS vs 理论值 | 增益/音量链路（0.4242 实测 → 音量修复确认） |
| 过零频率 | 采样率错配（220Hz = 慢一倍） |
| 相邻样本跳变计数 | 爆音/块边界断裂 |
| >3ms 静音段计数 | 欠载断缝 |

**一个闭环，三案齐破**（BH 音量 0.156、play 截断、scope 配错慢速）。分段 RMS/频率把"前 1.25s 完美后段全零"这类时空结构直接可视化。

### 5.2 分层对照实验（隔离变量）

- **afplay 对照**：系统播放器在同样链路完美 → 锁定我方播放器 bug
- **ffmpeg 对照采集**：独立实现同样零 → 排除实现层，指向权限/驱动
- **同型设备对照**：BlackHole(in+out) 成功 vs 内置麦(input-only) 失败 → -10851 非权限
- **声明不同 rate 实验**：结果不变 → 排除重采样层，指向 HAL 配置

### 5.3 诊断计数是一等公民

回调次数、渲染帧数、非零样本数、ring overrun/underrun、跳过 tick —— 全部进 status。**速率 bug 就是靠 `rendered 75264 frames / 3s` 一行日志定案的**。没有计数，只能靠猜。

### 5.4 RMS 理论值速查

幅度 A 的正弦 RMS = A/√2。0.6→0.4243、0.8→0.5657。采集值与理论吻合到小数点后三位 = 链路净；偏差可反推衰减比（0.424×0.156 ≈ 0.066 → 音量被拉低的量化证据）。

---

## 6. 工程实践

### 6.1 零依赖 Node 控制面

HTTP/SSE/JSON/CLI/child_process/测试（node:test）全部标准库覆盖，`npm install` 都不需要。50 个测试跑 <90s。**选型时先数一数标准库能不能全包。**

### 6.2 Hermetic 硬件测试：把 helper 协议整体模拟

`fake-audio-helper.mjs` 以**进程级替换**模拟全部 helper 子命令（正弦流、播放字节统计、默认输出文件化、常驻 core 的 JSON 行协议 + meters + 真 WAV 写出）。硬件/权限/驱动全不在测试路径上，CI 可跑，而真实路径靠端到端验证。**进程边界是最廉价的 mock 接缝。**

### 6.3 内容序列号（serial）去重

混音每 tick 重算，但输入未变时下游（播放/录音）不应重复消费。给每次混音打"内容序列号"（任一输入 buffer 对象变更才 +1），播放端按 `serial + offsetFrames` 推进、录音同语义 —— 消灭"tick 间断流时整块重播"的颤音。

### 6.4 双端点扇出语义

多虚拟设备 → 同一物理输出：每物理输出一个端点（`hw:<id>`），混音后按各路由的增益分别**累积再单次写入**该端点的 ring —— 避免同设备多路写入的交错撕裂。

---

## 7. 一页速查（给别人也是给未来的自己）

```
□ 零数据但流正常        → 查 TCC（麦克风/系统音频录制），看宿主归责链
□ input-only 设备 -10851 → EnableIO(output,0)=0 后再 set CurrentDevice
□ 输入回调拿不到数据     → 预分配 AudioBufferList + AudioUnitRender
□ CLI 建聚合无流        → 空聚合 + property 设置（勿内联子设备字典）
□ 播放变速/变调         → StreamFormat 的 scope（播放=Input0 / 采集=Output1）
□ 周期性咔哒           → 三选一：tick 漂移（改时钟锚定/IOProc 驱动）、
                          重采样块边界（保相位连续）、ring 欠载（水位+容量）
□ 录音变短             → 产帧率 < 消费率，加诊断计数验证
□ 长文件播一半停       → ring 容量丢旧，stdin 按水位背压
□ 原声静音开关无效      → mutedWhenTapped 创建时固定，需重启 tap
□ 切默认输出后音量低    → 系统音量同步副作用，锁定设备音量 1.0
□ 子进程秒退           → FileHandle.read 管道语义，换 POSIX read
□ 只想测链路不想猜     → 已知正弦 + 分段 RMS/过零/跳变分析
```

---

## 附：本项目验证过的关键数据

| 项 | 实测 |
|---|---|
| 正弦保真（play→BH→capture） | 440.0Hz / 0.01% 误差，RMS 0.4242（理论 0.4243），0 跳变 0 断缝 |
| 核内录音时长精度 | 5.013–5.016s / 目标 5.000s（0.3%） |
| sleep 线程漂移 | tick 11.1ms（名义 10ms）→ 供给率 90% |
| scope 配错后设备拉取率 | 25,088 帧/s（名义 48,000） |
| 权限静音签名 | 数据流帧数正常、内容全零（RMS=0.0000） |
| 测试 | 50/50（core 16 / api 10 / cli 9 / hardware 11 / sysroute 4） |

---

## 8. v3 重构：Profile 图模型 + DSP 全下沉 Swift（2026-08）

> 需求演进：配置单元从「虚拟设备」改为 **Profile**（一个路由配置集合）；主界面改为
> 源 → 处理（自由画布）→ 输出；节点引入**按声道展开的端口**，连线是声道级的；
> **JS 不再做任何 DSP**，混音/滤波全部在 Swift 核内执行。

### 8.1 概念统一（先统一语言再写代码）

| v2 | v3 | 动机 |
|---|---|---|
| device（虚拟设备）= 配置单元 | **Profile** = 节点+连线的图 | 「虚拟设备」回归硬件语义（BlackHole 等），不再既是驱动又是配置 |
| sources[].channelMap + hub 总线 | **Edge {from:{node,ch}, to:{node,ch}}** | 声道映射与混音统一为一种原语：多线进同一输入端口 = 求和 |
| monitor 特殊通道 | 输出节点（无差别） | 监听就是又一个输出设备 |
| passThru 开关 | 图连线（连或不连） | 显式路由，无双隐含总线 |
| virtual-device 源（嵌套） | 虚拟声卡**转发节点**（处理面板） | 概念归位：转发是处理，不是源 |

**教训**：channelMap/passthru/monitor 三套机制其实都是同一件事（声道 X 去哪儿）。
端口连线模型一个原语覆盖全部，且校验（越界/重复/成环）集中在一处。

### 8.2 DSP 下沉：JS 控制面 + Swift 数据面

- engine.js 从「模拟混音引擎」瘦身为**纯控制面**（CRUD/校验/持久化/事件），
  删除 JS tick、混音、滤波、tap 缓冲 —— 曾经的"模拟路径"是测试债（两套 DSP 语义要同步维护）
- Swift 核 mix.set 升级 v2：`{nodes:[{key,kind,channels,inChannels,gain,filter...}], edges:[{from,to}]}`
  拓扑序执行：源拉流 → 连线求和 → 节点处理（RBJ biquad）→ 终端扇出（硬件/录音）
- **graph-selftest 模式**：核内消费 stdin 的图 JSON，跑 N 拍输出各节点 RMS ——
  让 CI 用**真实二进制**密闭验证 DSP（混音≈2×、低通/高通频响、静音、声道路由），零 CoreAudio 依赖
- 回退的逐流子进程模式（hardware.js）删除：JS 混音违背"JS 只做 UI"的分工，维护两套数据面不值

### 8.3 应用路由的 PID 无关恢复

应用源配置只存**应用名**；AudioCore 每 3s `listApps()` 刷新 名字→PID 表，
每次图编译时按当前表解析（tap.start 参数 pid），PID 变化自动重启端点。
应用重启 → 新 PID → 下一拍图编译自动重挂 → 路由不断。
默认 `muteOriginal=false`（新建 Profile 不改变系统现有路由）。

### 8.4 GUI v3 的坑（浏览器实测）

- **端口 sticky 连线的完成事件**：pointerdown 对兼容端口提前 return → pointerup 因
  connectDrag 为空也 return → 完成分支永远不可达。完成逻辑放 **click** 事件才稳定；
  且 pointerup 设置 sticky 后紧随的同一次 click 不能把 sticky 取消掉（自己吃自己）
- **连线层 z-index**：自由画布容器（z2）盖住了 SVG 连线层（z1）→ 点击线缆永远命中画布背景。
  连线层必须置顶（z3，pointer-events 只开在 .flow-hit 上）
- meters 的 in/out 要**各自计数**：共用样本数会把 RMS 稀释 √2 倍（devices.device 与 output 同帧数但分母翻倍）
- fs/promises **没有 copyFileSync**（只有 `cp`）；同步版在 node:fs —— import 混用直接模块级崩
- `mkdir(dirname)` 忘 await → 目录未建好就 copyFileSync → 偶发 ENOENT（时序 bug，老代码里
  `await import('node:fs')` 的微任务间隙恰好掩盖了它）
- execFile + input 选项在部分沙箱环境连 `/bin/cat` 都挂起（spawn+write+end 与 spawnSync 正常）
  —— doctor 的自检改用 spawnSync 后痊愈；遇到"child_process 玄学"先换 API 再怀疑人生

### 8.5 v1→v2 迁移

启动时 devices → profiles 一次性迁移：device 变 profile + mixer 节点（承担原总线），
channelMap 变连线，outputs/monitor 变输出节点，virtual-device 源丢弃（语义由虚拟声卡节点接管），
profile.id 沿用 device.id 保持稳定。迁移后立即以 v2 落盘。

| 项 | v3 实测 |
|---|---|
| 测试 | 49/49（core 11 / dsp 7 / api 9 / cli 10 / hardware 8 / sysroute 4） |
| graph-selftest 双源求和 | ratio 2.00（±0.25 容差内） |
| 低通 300Hz @4kHz | < 35% 原电平；高通 12kHz @4kHz < 50% |
| GUI 浏览器验证 | 模板接线/autoWire/端口 sticky+拖拽连线/线缆点击删除/节点拖拽/录音机 REC→WAV 全通过 |

---

## 9. v4：录音检测、送音、事件驱动与双向设备（2026-08-15 续）

> 应用录音检测（送音给录音应用）、音频系统事件即时响应、设备/应用/插件三分类与双向设备节点。

### 9.1 检测应用是否在录音：选择器考古

- 进程级播放/录音标志：`kAudioProcessPropertyIsRunningOutput/IsRunningInput`（'piro'/'piri'，macOS 15 SDK 才有常量）
  —— **CLT SDK 不导出时手工声明四字符码**（`AudioObjectPropertySelector(bitPattern: 0x7069726f)`），老 SDK 照样编译
- **`kAudioProcessPropertyDevices`（'pdv#'）在 macOS 15 对其他进程恒返回空**（size=0）——
  想拿"录音应用真实使用的设备"此路不通。实测验证后再选策略：**拿不到来源就不自动连线**（诚实降级），
  不要用"默认输入"猜测兜底——Audacity 显式选了 BlackHole 时猜测必错
- 事件层面没有 per-app 运行标志通知 → 属性监听（进程列表/设备列表/默认设备）兜即时，
  **500ms 差分巡检**兜状态翻转；两者都在核里做（数据面统一出口）

### 9.2 送音给录音应用 = 环回 + 默认输入切换

- 应用节点常驻输入端口；连线进入编译为隐藏 `<id>/in` sink 播放到环回设备，同时**系统默认输入切到环回**，
  使用默认输入录音的应用随之录到送入音频；全部断开自动恢复
- **默认输入的原值要持久化**（meta.inputFeedPrev）：OS 级默认输入在 daemon 死后会留在环回，
  重启时 getSystemDefaultInput 拿到的是环回自己——必须读上次保存的原值
- 只录音不播放的应用（如 Audacity 空闲录音）**没有输出流可 tap**——tap.start 必然超时（等 aggregate 流 5s），
  串行同步里一个 8s 超时拖垮整轮。按 playing/recording 跳过 + 端点启动超时降到 3s

### 9.3 事件驱动的坑

- `syncGraph` **必须互斥**：防抖只管排队不管执行——两次同步并发跑，默认输入切两次、端点启停互相stop，
  日志特征是连续两条 `default input -> loopback`。互斥 + 尾随重跑排队
- 核被信号杀死时 Node 的 `proc.exitCode === null`（signal 死亡 exitCode 为 null！）——
  存活检查漏判 → `stdin.write` 抛 **EPIPE** 未处理 → **daemon 整体崩溃**。
  检查加 `signalCode !== null` + try/catch + `proc.stdin.on('error', () => {})`
- `/in` sink 的 meters 合并：主节点与 /in 的 device 值按**枚举顺序**后写覆盖先写——
  /in 先入数组时被主节点的 0 覆盖。两轮处理（先普通后 /in）解决

### 9.4 双向设备节点

- 一个设备节点同时有：输入端口（接收播放 → 该设备出声，其他应用可录）+ 输出端口（采集该设备输入流 → 供给图）
- 编译模式复用应用节点的 `/in` sink；`params.capture` 标记，`captureRef` 指向输入侧 slug
- 应用节点**无录音时不渲染输入端口**（有入边则保留，避免连线悬空）——纯 UI 层判断，模型层恒 2
