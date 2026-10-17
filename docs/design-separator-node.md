# separator 节点（音乐分离）设计 — feat/separator-node

## 概述

`separator` 是一个 processor 节点：立体声输入 → **4 路单声道 stem 输出**（端口顺序
drums / bass / other / vocals，每 stem 为模型输出的 L+R 下混）。推理引擎是
`music_separation/streaming` 仓库的 SCNet C++ 实现（`scnet_scratch.cpp`，零依赖、仅
Apple Accelerate + AVX2），vendor 为 `native/separator/scnet_worker.cpp` 并新增
`--stream` 常驻流式模式。**不依赖 Python**。

```
[上游节点] --edges--> [separator 核内节点 2入/4出] --4ch--> [下游]
  音频线程(driveMix) → SPSC in-ring → writer线程 → stdin pipe →
  bin/scnet-worker（C++）: 48k→44.1k 流式多相下采样 → C 样本滚动上下文
    → 5 级流水 Sechet hop-readout 前向（无跨窗状态）→ sink 逐趟发射
    → L+R 下混 4 mono → 44.1k→48k 上采样 → fwrite stdout
  → stdout pipe → reader线程 → SPSC out-ring → 音频线程读（未预热/欠载补零）
```

## 数据通路与协议

- 核内采样率恒 48k、交错 float32；模型域 44.1k。worker 内部一对**流式多相 FIR
  重采样器**（精确有理比 160:147，状态跨块保持）桥接两侧，复合流严格不漂移
  （`--check-resampler` 自检往返 SNR ≈ 57 dB）。
- worker 协议：stdin = raw 交错 f32 立体声 @48k（EOF = 排空尾趟后退出）；stdout =
  权重加载完成后一行 handshake JSON
  `{"ok":true,"latency_sec":…,"out_channels":4,"stems":[…],"sample_rate":48000}`，
  之后 raw 交错 f32 4ch @48k。日志全部走 stderr。
- 延迟：算法延迟 `nfft + (N-1)·hop`（Sechet readout，与上下文 T 无关）+ 一次前向的
  计算余量 margin + 重采样群延迟。默认 T=64/N=32/margin=0.9s ≈ **1.71s**，在 PDC
  2s 上限内；handshake 上报后计入 `totalLatency`（parseGraph 拓扑序累计），
  并行干路经 PDC 对齐不梳状滤波。

## 核侧（native/separator_host.swift）

- `SeparatorEngine`：spawn worker → 同步等 handshake（权重加载 1-3s，期间旧图继续
  驱动无咔哒；超时 15s）→ 双 SPSC ring + writer/reader 线程。音频线程入口
  `process()` 只做 ring 短临界区拷贝（零堆分配；锁先例 = recorder 分支）。
- **自适应 playpoint（NetEQ 式）**：基准门限 = handshake 延迟（水位一律按 4ch 帧数
  比较——初版曾错拿帧数比 ring 的 float 计数，门限实际只有设计值 1/4，已修）。
  欠载事件 → 目标额外延迟 +32ms（上限 +1.5s）并**暂停消费**直到水位回充：代价是
  插入一段静音间隙，换取此后整块不断流，暂停期不重复计欠载；连续 30s 干净回放 →
  在头部 16ms 窗口内四声道最大幅度最小的帧处丢弃 ≤8ms 缓慢回收（近似零交叉丢弃，
  咔哒最小化）。全部在音频线程内完成，零分配；状态经 `SeparatorCache.statuses()`
  随 graph-selftest 输出（targetExtraMs/holding/outUnderflow），供回归断言。
  worker 每趟整块产出（步进 743ms 音频/趟），ring 吸收集散；in-ring 满溢丢最旧计
  overflow。
- **线程 QoS**：worker 的 5 级流水/生产者/sink 线程与核侧 writer/reader 线程均设
  USER_INITIATED——满核时明确低于交互/音频带（核无输出端点的 10ms 兜底线程是普通
  优先级，default QoS 的 5 个满核线程会同带竞争饿死它）。
- **降级**：worker 缺失/权重坏/handshake 失败/中途退出 → 节点输出静音（照
  pluginError 模式不阻塞整图）；下一次 mix.set 重编译重新 acquire 即重试。
  SIGPIPE 进程级忽略，worker 死亡不会带崩核。
- `SeparatorCache`：按「节点键 + 配置身份」跨 mix.set 采纳（拖参数不清流），
  reconcile 退役 1s 宽限后 SIGTERM→SIGKILL 收尸（照 plugin-probe 模式）。

## 配置（核进程环境变量，全部可选）

| 变量 | 默认 | 说明 |
|---|---|---|
| `SONICANVAS_SEPARATOR_BIN` | 核同目录 `scnet-worker` | worker 可执行文件 |
| `SONICANVAS_SEPARATOR_WEIGHTS` | lab 下 `pretrained/scnet_scratch_t64` | 权重束目录（weights.bin + manifest.txt） |
| `SONICANVAS_SEPARATOR_CTX_FRAMES` | 64 | 上下文 STFT 帧数 T，**必须与权重束匹配**（worker 启动时校验 manifest，错配直接失败） |
| `SONICANVAS_SEPARATOR_EMIT_FRAMES` | 32 | 每趟发射 hop 数 N（算力/延迟权衡：N=1 → 93ms 但需 GPU；N=32 → 813ms+margin） |
| `SONICANVAS_SEPARATOR_MARGIN_SEC` | 0.9 | 延迟余量（覆盖单趟计算波动；另有自适应 playpoint 兜底，见上） |
| `SONICANVAS_SEPARATOR_SELFTEST` | — | 测试钩子：worker 以 `--self-test <秒>` 回环模式运行（不加载权重；ch0=L、ch1=R、ch2=(L+R)/2、ch3=静音） |
| `SONICANVAS_SEPARATOR_SELFTEST_STALL` | — | 测试钩子：`"N,M"` = 每 N 块注入 M 毫秒停顿，验证自适应 playpoint |

权重束后缀语义（export_weights.py）：`t64/t80/t96` = 上下文帧数档（1.46s/1.83s/2.21s，
质量随窗长升、t80 为离线甜点）；`w2/w3` = 窗秒档（OLA 用）。

**默认档 = t64**：t80 在本机级 CPU 上 RTF≈0.98 临界（热节流即欠载）；t64 换约
1.8× 吞吐裕量，分离质量差零点几 dB。要切回 t80：`WEIGHTS=…t80` + `CTX_FRAMES=80`。
两档延迟相同（算法延迟只依赖 N，与 T 无关，默认 ≈1.71s）。

## 性能特征（本机级 CPU，i7-9750H 实测口径）

- t80/N=32：流水化吞吐 = 最慢级 ≈ 725ms / 743ms 音频步进 → RTF ≈ 0.98（**偏紧**）。
- t64/N=32（默认档）：实测全速 10s/8.6s → RTF ≈ 0.86（含启动开销；干净环境下
  文档口径 ~0.56），配合自适应 playpoint 可吸收趟级波动。
- 5 级流水（enc / dp0-1 / dp2-3 / dp4-5 / dec+iSTFT 各一线程）是单流实时的前提
  （单线程全趟 ≈ 1.94s > 步进预算）。

## 已知取舍

- **空闲不空转**：全零上下文的趟直接旁路（`Job::silent`，流水线各级直通、sink 照常
  发射零），空闲分离节点 CPU 从 ~400% 降到 <5%。静音→信号的边界与逐窗归一化开关
  边界同性质（趟间独立重算，无跨窗状态可破坏）。
- 每 stem 单声道（L+R 下混）是**有损**选择（失立体声像）；换取 4 端口的简洁契约。
  模型内部仍是立体声推理，如需立体声 stem 可改 worker 的 sink 发射（8 平面直出）。
- 48k↔44.1k 双重重采样对**白噪声类瞬态**波形解相关（对正弦 57dB）；分离质量影响
  远小于流式逐窗归一化本身（~1dB 口径）。真实使用无法避开（核恒 48k、模型恒 44.1k）。
- 逐上下文归一化无跨窗平滑 → 相邻趟边界有轻微电平不连续（上游方案固有）。
- worker 为 x86_64 专用（AVX2 内核）；Apple Silicon 上 build:worker 跳过、节点报
  worker 不可用并静音。

## 验证记录（feat/separator-node 开发期）

- `--check-resampler`：48k↔44.1k 往返 SNR 56.9 dB @lag -25（预热样本数符合设计）。
- `--self-test`：handshake/延迟回环/4ch 映射逐字节验证。
- **stream ≡ file 模式**：同一输入（44.1k 原始 vs 48k 往返）下，stream 输出与原版
  `--pipeline 80 32` file 模式逐 stem 对比：bass 波形 57.6 dB、各 stem 包络相关性
  ≥ 0.998（瞬态时序精确保持）。
- 核内链路：`sc-audio graph-selftest`（tone → separator，worker self-test 0.1s，
  tickMs=10 实时节奏）4 通道映射与幅值符合预期。
- **daemon 端到端（真实权重）**：`player(8s 谐波混合) → separator → recorder(4ch)`
  录音分段 RMS 与 worker 直连一致；频谱确认 stem 路由正确（bass→80Hz、other→3kHz、
  vocals→颤音谐波族、drums 近静音）。首次 E2E 曾出现时间线异常，根因是上一个 worker
  在后台满核分离静音抢占 CPU（RTF>1 欠载）——由此加入静音旁路（空闲 CPU 416%→2.3%）。
- **自适应 playpoint**：self-test 回环每 20 块注入 700ms 停顿 ×2 → 欠载事件 2 次、
  targetExtraMs=64、hold 吸收间隙其余部分（outUnderflow 仅首拍）、停顿后恢复播放
  （RMS 0.339 ≈ 全信号×间歇占比）；DspTest 常驻回归。
- 回归：`npm test` 94/94（含 separator API/DSP/自适应三测试）、`npm run test:gui`
  全过、conformance swift/rust/cross 全过。
- **口径修正**：初版 priming 门限错拿「帧数」比 ring 的「float 计数」，实际门限仅
  设计值 1/4（欠载裕量虚小）；随自适应重构统一为帧数比较修复。
