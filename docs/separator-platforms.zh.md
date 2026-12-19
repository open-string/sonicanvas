# 分离器引擎的平台差异（Apple Silicon / Intel Mac）

更新日期：2026-12-19。

分离器节点的引擎（`native/sprime/`）是 Separatit `engine/` 的逐字节副本。本文记录 Separatit
`intel-mac-support` 分支（`83916a9`、`5221dbb`，基于 0.5.0）及其后的 `a682bb8`（调度储备只给 Intel Mac
构建，分支 `intel-only-scheduling-reserve`）同步进 Sonicanvas 之后：引擎在各平台的走法、Intel Mac
（AMD 独显）上的实测，以及下次同步的步骤。按机器开放档位（Intel Mac 开放 eco 与 saver）是本仓自己的
改动，也记在这里。上游对应文档是 Separatit 的 `docs/platform-differences.md`。

2026-12-19 本仓新增 saver 档（S′ 10/1/11，比 eco 更省算力）并实测了 Intel 核显：结论是核显（UHD 630）
跑任何 S′ 档位都到不了实时，saver 的动机改为「Intel 独显上更大的调度余量」（见「Intel 核显」小节）。

## 同步内容

引擎侧 8 个文件逐字节拷贝，净增 184 行。`ggml-metal-device.cpp` / `ggml-metal-ops.cpp` 另带上游的
CRLF→LF 归一化，审阅时用 `git diff --ignore-cr-at-eol` 看净变化。

| 文件 | 改动 | 作用 |
| --- | --- | --- |
| `ggml_custom/src/ggml-metal/ggml-metal.metal` | 新增 `kernel_mul_mm_tiled` | 无 simdgroup matrix 的 GPU 上的分块 GEMM：128×64 输出块，K 按 32 宽分批进驻 threadgroup，f32 暂存与累加 |
| `…/ggml-metal-ops.cpp`、`ggml-metal-device.cpp`、`ggml-metal-device.h` | 管线与派发 | `has_simdgroup_mm == false` 且权重为 f16 / f32 时派发 tiled GEMM |
| `…/ggml-metal-context.m` | 1 行 | 多命令缓冲并发编码只在 Apple7 及以上的 GPU 启用 |
| `src/net.cpp` | 3 行 | 非 Apple7 的 Metal 设备改用标准算子组合 SRF 算子 |
| `src/srf_stream.cpp` | +10 / −2 | Intel Mac 构建的 auto delay 多 100ms 调度储备（编译期按 `__APPLE__` + `__x86_64__` 判定），其余平台仍是 150ms 余量 |
| `include/srf_stream.h` | 1 行 | 档位入口的延迟注释注明：数值含 150ms 余量，Intel Mac 构建另加 100ms |

App 侧移植 Separatit `app/SeparationEngine.swift` 的后端择优：`native/separator.swift` 的 balanced 档改走
`srf_stream_open_sprime_profiled`（见「后端择优」）。其余 S′ 档位与 B 档位上游走通用的 `srf_stream_open`，
没有校准入口，保持原样。

2026-12-19 本仓自有改动（下次同步时要带上上游或保留差异）：

| 文件 | 改动 | 作用 |
| --- | --- | --- |
| `ggml_custom/src/ggml-metal/ggml-metal-device.m` | `GGML_METAL_DEVICE` 环境变量 | `"low"` / `"high"` 按 isLowPower 选设备，其他值按设备名子串匹配；只触碰 `MTLCopyAllDevices`，选 low 不会像 `MTLCopySystemDefaultDevice` 那样唤醒独显。为核显实测加的，默认行为不变 |
| `tools/srf_compare.cpp` | tier 参数支持 `S,A,R` | 走 app 参考路径（`srf_stream_open`，62/16ms halves）测任意流式配置，如 `srf_compare run … 3 10,1,11` |


## 后端矩阵

| | Apple Silicon | Intel Mac（AMD 独显） |
| --- | --- | --- |
| 网络后端 | `metal`，融合 SRF 算子 | `metal`，标准算子 |
| mat-mat kernel | `kernel_mul_mm_*`（simdgroup matrix） | f16 / f32 权重走 `kernel_mul_mm_tiled`；q8_0 权重仍走逐列 mat-vec |
| 并发命令缓冲编码 | 启用 | 禁用 |
| 实时可用的档位 | 全部（档位表的 M6 独占 RTF 为 0.06–0.38） | eco 与 saver（S′ 6/1/9、10/1/11） |

档位下拉只列本机实时可用的档位，默认档也随之而变，见「开放哪些档位」。

Sonicanvas 的 Windows 交付不带分离器节点，不在此列。本机引擎默认选 AMD 独显（`MTLCreateSystemDefaultDevice`）；
Intel 核显可以经 `GGML_METAL_DEVICE=low` 选中进行实测（见「Intel 核显」），但到不了实时。

## Intel Mac 上修了什么

- **没有 simdgroup matrix。** `kernel_mul_mm_*` 依赖 `MTLGPUFamilyApple7` 的特性，在 AMD 上管线编译不出来，
  此前每个 mat-mat 都退回逐列 mat-vec（受显存带宽限制）。`kernel_mul_mm_tiled` 是普通的 threadgroup
  分块 GEMM。
- **融合 SRF 算子只在 Apple GPU 上验证过。** AMD 上会给出 NaN 或悄悄错值（band-attention 输出尤甚），
  所以 `net.cpp` 在任何没有 Apple7 的 Metal 设备上改用标准算子组合。结果正确，比融合路径略慢。
- **并发编码在非 Apple GPU 上有竞态。** `use_concurrency` 会在 AMD 上产生稀疏、非确定的输出污染，
  现在只对 Apple7 设备启用。
- **调度储备 +100ms，只给 Intel Mac 构建。** eco 档在这台笔记本上忙时步时 p95 到 225–245ms，原有的 150ms
  余量吃不下调度尖峰（实测见「延迟余量为什么要分平台」）。Apple Silicon 上步时只有 32–62ms，不加。

## Intel Mac 实测

机器：i7-9750H + Radeon Pro 5300M，macOS 15.0，Metal 后端，桌面非独占（负载约 4）。素材是 48kHz 立体声
音乐片段，按真实节奏喂入。

### 同步前后

| 档位 | 同步前（0.5.0 引擎） | 同步后 |
| --- | --- | --- |
| balanced（S′ 2/1/7，80ms 步） | 步时 p95 412–771ms，输出含 NaN | 步时 p95 130ms，最差 stem SNR 62.8 dB |
| eco（S′ 6/1/9，240ms 步） | 步时 p95 581–672ms，SNR −8.6 dB（垃圾） | 步时 p95 168ms，SNR 50.7 dB |
| b-balanced（B q8_0） | 打开即段错误（`kernel_mul_mv_q8_0_f16` 编译失败） | 正常打开，步时 p95 1.6–2.8 s |

步时取自 10 秒片段。同步前各档测了两次，旧引擎逐列 mat-vec 的耗时随负载波动很大，故给区间；SNR 是
Metal 输出对同一配置的 CPU 参照，用 2 秒片段。

### 各档步时（同步后）

| 档位 | 步长预算 | 步时 p95 | 步时 / 预算 | 实时 |
| --- | --- | --- | --- | --- |
| balanced（S′ 2/1/7） | 80ms | 130ms | 1.6 | 否：60 秒里约 99% 的采样被补零 |
| lowlat（S′ 1/1/7） | 40ms | 122ms | 3.1 | 否 |
| eco（S′ 6/1/9） | 240ms | 169ms | 0.70 | 是：60 秒零欠载（桌面更忙时步时升到 225–245ms，见「延迟余量为什么要分平台」） |
| saver（S′ 10/1/11） | 400ms | 220ms | 0.55 | 是：单步容差 677ms，p95 余量超过 3 倍，桌面负载再高也吃不满 |
| quality（S′ 3/2/7） | 120ms | 137ms | 1.1 | 否 |
| b-balanced（B 2/1/7） | 80ms | 1.6–2.8 s | 20–35 | 否 |
| b-quality（B 3/2/7） | 120ms | 2.5 s | 20 | 否 |
| b-hiq（B 6/2/8） | 240ms | 2.8 s | 12 | 否 |

saver（2026-12-19 加）取 30 秒片段、放慢 3 倍喂入、`srf_compare` 参考路径测得：一步 = GPU 图 127ms +
分析 21ms + 合成 48ms + 掩码 15ms。GPU 图耗时对 S 基本平坦（balanced 9 个 token-pass 与 eco 15 个都是
107–110ms），所以省算力的来源是把这块平坦开销摊到 400ms 音频上，加上 R=S+A 的最小重算。引擎的硬约束
（`R ≥ S+A`、`R ≤ W=12`、pf ring `4(S+1) ≤ 47`）把 A=1 时的 S 上限卡在 10，saver 就是顶格配置。

步时取自 10 秒片段的 p95。balanced 以真实节奏测；其余跟不上的档位放慢喂入速度，数字才不被欠载干扰。
eco 的一步里 GPU 图约 109ms，分析与合成两段 DSP 合计约 45ms，接近三成。这部分跑在 CPU 上，桌面负载
会直接挤占它。

要点：

- eco 与 saver 跟得上实时，所以 Intel Mac 上开放这两档（见「开放哪些档位」）；saver 的单步容差
  （677ms）是步时 p95 的 3 倍多，桌面重负载下比 eco 稳得多。
- RTF > 1 的档位输出基本是静音，而不是断断续续：引擎晚于播放时限产出的块会被整段丢弃，延迟线补零。
- B（q8_0）慢在权重类型：tiled GEMM 只覆盖 f16 / f32，q8_0 的 mat-mat 仍走逐列 mat-vec。
- 打开耗时按二进制算：每个新二进制的第一次打开约 40 秒，要现场编译全部 Metal 管线；之后 S′ 3–7 秒、
  B 10–17 秒。shader 源不变、只换个新构建，这 40 秒照样重来——Intel 上每更新一次，第一次启用分离器
  都会卡这么久。

## 延迟线

auto delay = 算法延迟 + 150ms 调度余量；只有 Intel Mac 构建再加 100ms 调度储备：

| 档位 | Apple Silicon（同步前后不变） | Intel Mac（同步前 → 同步后） |
| --- | --- | --- |
| balanced / b-balanced | 337ms | 337ms → 437ms |
| lowlat（显式指定，不走 auto） | 207ms | 207ms → 207ms |
| eco | 497ms | 497ms → 597ms |
| saver | 657ms | 757ms |
| quality / b-quality | 457ms | 457ms → 557ms |
| b-hiq | 577ms | 577ms → 677ms |
| scnet（独立的余量计算） | 1157ms | 1157ms → 1157ms |

PDC 从引擎读 `srf_stream_delay_samples()`，自动跟随。`native/separator.swift` 的档位注释与 `web/app.js`
的 `SEP_PRESET_META`（Apple Silicon 的值）/ `SEP_PRESET_META_INTEL` 是手写数字，引擎延迟一变要同步改。

### 延迟余量为什么要分平台

一步的耗时超过「余量 + 26.75ms」就会错过播放时限，延迟线补零。这只取决于余量：150ms 余量下单步尖峰的
容差是 177ms，250ms 下是 277ms。

Intel Mac 上必须有这 100ms。i7-9750H + 5300M，eco 档，60 秒片段按真实节奏跑，桌面在用（负载约 4）；两种
余量只差引擎里一个常量，交替各跑两遍：

| 余量 | 单步容差 | 欠载采样（60 秒 ≈ 288 万） | 占比 | 步时 p95 |
| --- | --- | --- | --- | --- |
| 150ms | 177ms | 488,520；525,000 | 17.0%；18.2% | 245ms；237ms |
| 250ms | 277ms | 6,624；16,620 | 0.23%；0.58% | 225ms；223ms |

这台机器上 eco 的步时 p95 高于 177ms 的容差，桌面稍有负载就有 17–18% 的音频被补零。

Apple Silicon 上不需要。M6 上各档步时 p95 是 balanced 32ms、eco 62ms、B 54ms，只占 177ms 容差的 18–35%。
余量回到 150ms 之后实测（60 秒，真实节奏）：

| 条件 | eco（240ms 步） | balanced（80ms 步） |
| --- | --- | --- |
| 桌面负载（负载约 1.3） | 步时 p95 61.3–61.6ms，零欠载 | p95 32.0ms，零欠载 |
| 12 核里 10 个线程忙 | p95 30.2–30.5ms，零欠载 | p95 20.1ms，零欠载 |

压力阶段步时反而更低，推测是 CPU 被顶到了更高的频率（未单独验证）。

## Intel 核显

「用延迟换算力，让核显（UHD 630）实时」经实测不可行，saver 的动机因此改为「Intel 独显上更大的调度余量」。
2026-12-19 实测：`GGML_METAL_DEVICE=low` 选中核显（`ggml-metal-device.m` 的本仓改动，见「同步内容」），
`srf_compare` 参考路径，30 秒片段：

| 配置 | 步长预算 | 步时 p95 | 其中 GPU 图 | RTF |
| --- | --- | --- | --- | --- |
| eco（S′ 6/1/9） | 240ms | 1041ms | 972ms | 4.3 |
| balanced（S′ 2/1/7） | 80ms | 962ms | 907ms | 12 |
| saver（S′ 10/1/11） | 400ms | 1264ms | 1180ms | 3.2 |

数字与 GEMM 微基准一致：核显的 tiled GEMM 只有 5300M 的 1/9 左右。要命的是 GPU 图耗时在核显上同样对 S
平坦（9 个与 15 个 token-pass 都是 907–972ms，拟合约 810ms 固定 + 10.8ms/token-pass），于是即使把 S 拉到
引擎允许的上限（A=1 时 S=10），每 40ms 音频仍要摊 2 个 token-pass × 10.8ms 加上 CPU 侧分析/合成
（约 0.28ms/ms 音频）：渐近 RTF ≈ 0.84，实测 saver 3.2。要让核显 RTF 到 1 需要 S≥150（延迟 6 秒级），
而引擎的 `R ≤ W=12` 约束（TimeMix GRN 窗口）本来就把 S 卡死在 10。结论：S′ v2 + 标准 Metal 算子在
这个级别的核显上没有实时路径；电池场景想要不唤醒独显，需要的不是档位而是量级更小的模型。

## 开放哪些档位

核在 `core.hello` 里上报 `separator:{presets, default}`：presets 是本机实时可用的档位，default 是默认档。
控制面把它放进 `GET /api/hardware` 与 SSE `hardware` 的 `separator`，Web UI 的档位下拉只列 presets。

| | Apple Silicon | Intel Mac |
| --- | --- | --- |
| presets | 全部 9 个 | eco 与 saver |
| default | balanced | eco |

- 判定在 `native/separator.swift` 的 `SprimePreset.realtime`，条件与引擎选算子的是同一个：Metal 设备是否
  支持 `MTLGPUFamily.apple7`（引擎里是 `ggml_backend_metal_supports_family(backend, 7)`）。设备探测走
  `MTLCopyAllDevices`（只枚举，不像 `MTLCreateSystemDefaultDevice` 会把独显叫醒）；引擎侧打开节点时仍用
  默认设备（独显）。
- 节点请求的档位不在 presets 里时，核把它落到 default（`SprimePreset.resolve`），未指定、别的档位、无法
  识别的值一视同仁。Intel 上六种请求（未指定 / eco / balanced / lowlat / b-hiq / 不存在的名字）都跑 eco，
  延迟 597ms，输出相同；eco 与 saver 之外不开放的原因见「Intel Mac 实测」。
- 存量图不改存储值。Intel 上升级前建的 balanced 节点仍然存着 `balanced`，下发给核时回退成 eco，UI 上显示
  eco。一个节点实际在跑哪个档位，看 meters 的 `devices._seps.<节点>.preset`。
- 控制面对 API 客户端同样处理：`POST` / `PATCH` 写入的 `sepPreset` 只要是合法档位名就原样保存，下发给核
  时不在 presets 里的回退成 default（`AudioCore.resolvedSepPreset`）。核不上报 `separator` 时（Windows）
  不限制，默认 balanced。

## 后端择优

balanced 档打开时，`SprimeSeparator.openSprimeTierBestBackend` 对平台默认后端（Metal）与 `dev:Vulkan0`
各打开一次，走引擎自带的校准运行：预热后计时 12 步，并要求四个 stem 的能量均为有限正数——NaN 或静音
直接判打开失败。保留步时 p95 更小的一个；全部失败时保留首个候选的失败原因。选中的后端名经 meters 的
`devices._seps.<节点>.backend` 上报。

- 官方构建只带 Metal（与 Separatit 的 `scripts/build.sh` 相同），`dev:Vulkan0` 打开即失败、自动跳过，
  择优退化为「Metal + 校准」。Intel Mac 上 balanced 不开放，App 里走不到这条择优。
- 在同时带两个后端的构建里，本机实测校准步时 p95：Metal 128.5ms，`dev:Vulkan0`（5300M 经 MoltenVK）
  144.2ms，探针选 Metal。tiled GEMM 之前这个对比是反过来的，所以两个候选都留着。
- 要在开发机上对比 Vulkan，需要 Vulkan SDK（`brew install vulkan-loader vulkan-headers shaderc molten-vk`），
  以 `-DSRF_USE_VULKAN=ON -DCMAKE_PREFIX_PATH=/usr/local` 配置，链接时加 `libggml-vulkan.a` 与
  `-lvulkan`。ggml-vulkan 在编译期硬链接 loader（二进制启动即依赖
  `/usr/local/opt/vulkan-loader/lib/libvulkan.1.dylib`），这样的构建不要带进发行包。
- `gpu` 这个后端名会先解析到 Metal 设备，要用 Vulkan 须写 `dev:Vulkan0`。（此条来自上游文档，本次未复测。）

## 数值核对记录

Metal 输出对同一配置的 CPU 参照（2 秒音乐片段），取最差 stem 的 SNR：

| 配置 | Intel Mac（同步后） | Apple Silicon M6（同步后） | M6 上同步前后对比 |
| --- | --- | --- | --- |
| balanced（S′ 2/1/7@62ms） | 62.8 dB | 50.5 dB | 逐字节一致 |
| eco（S′ 6/1/9@62ms） | 50.7 dB | 45.0 dB | 逐字节一致 |
| b-balanced（B q8_0） | 20.0 dB | 19.3 dB | 逐字节一致 |

- SNR 的底噪来自 CPU 参照侧：ggml CPU 后端的点积按权重类型量化激活（f16 权重对 f16 激活，q8_0 权重对
  q8_0 激活），所以 B 的差距天然比 S′ 大。它不是 Metal 输出的误差，同步前后也一致。
- Intel 上同一输入跑两遍，eco 与 b-balanced 的输出均逐字节相同。
- Apple Silicon M6 上同步后的引擎 CTest 4/4（含跑融合 TimeMix kernel 的 `srf_metal_time_mix_test`），
  步时 p95 与同步前持平（tier 0 55.2 → 55.8ms，tier 2 32.0 → 32.0ms，eco 61.6 → 61.4ms）。
- 调度储备改成只给 Intel Mac 构建之后，M6 上复测：延迟回到 337 / 207 / 497 / 457 / 577 / 1157ms，与同步前
  一致；balanced 与 eco 的 Metal 输出对同步前引擎 `--exact` 逐字节相同；CTest 4/4。
- Intel 上 CTest 3 项通过，`srf_metal_time_mix_test` 按设计跳过（返回 77）；`npm test` 95/95 加 i18n 2/2，
  含两条档位开放用例。
- Intel 上 `npm test` 的 DSP 分离器用例，图里写的是 balanced，经回退跑的是 eco：1.4 秒下 stem 能量比 0.53
  （下限 0.20）、零欠载，同一张图跑 3 秒是 0.74、15 秒是 0.89，均零欠载。回退之前它跑的是 balanced，靠引擎
  初始的余量才过（1.4 秒 0.41，3 秒 0.15）。

### 2026-12-19 saver 档验证

- **20 首 MUSDB 同口径 SDR（M6，`sep_eval` + `eval_native.py`，62ms halves）**：eco（6/1/9）复测 8.159
  （档位表 8.16，管线校验过）；saver（10/1/11）**8.224**——比 eco 还略优（drums 9.67 / bass 7.30 /
  other 5.82 / vocals 10.10），符合「块内靠前 token 拿到更多右侧上下文」的解释；备选 S8/R9 弃用
  （S10 计算更省且 SDR 更高，S8 只省 107ms 延迟）。
- **saver 与 eco 的输出不是同一结果**：同一 30 秒输入、零欠载两遍，最差 stem SNR 18.2 dB（vocals 21.2 /
  bass 57.6 / drums 27.9 / other 18.2）。这是协议差异不是错误——大步进下块内靠前的 token 拿到更多右侧
  上下文（每 token 的 K/V 环右缘 = c1 = hi−A+1，老 token 离右缘更远），token 网格相位也不同（见
  sprime README 末条）。质量以 20 首 SDR 为准。
- Intel（5300M）`srf_compare` 参考路径、30 秒、pace 3：saver 步时 p95 220ms（GPU 图 127 / DSP 69 / 掩码
  15），eco 同条件 169ms；核显数字见「Intel 核显」。M6 上同负载（load≈1.3）30 秒同输入复测：saver p95
  80.5ms、eco 62.1ms（与旧「桌面负载」口径吻合），每音频毫秒之比 0.78——与 Intel 的算力比一致；档位表的
  M6 独占 RTF 0.05 由 eco 的 0.064 × 0.78 换算。saver 延迟 657ms 实测确认（Apple Silicon 构建）。
- `npm test` 97/97 加 i18n 2/2（档位开放用例随 presets 变化自动覆盖 saver）。

## 再次同步

1. `diff -rq <Separatit>/engine native/sprime` 找出差异。预期只剩 `CMakeLists.txt`、`README.md`、
   `module.modulemap`（项目名与头注释），各自独有的文件（本仓 `tools/sep_eval.cpp`；上游
   `plugins/`、`virtual-audio/`、`include/stem_plugins.h`），以及 2026-12-19 的两处本仓引擎改动
   （`ggml-metal-device.m` 的 `GGML_METAL_DEVICE`、`tools/srf_compare.cpp` 的 `S,A,R` 语法——见
   「同步内容」末表；建议推给上游而不是长期分叉）。
2. 把差异文件逐字节拷过来（连同换行符），不要手工合并——逐字节一致才能让这一步保持是一次 `diff -rq`。
3. 引擎的延迟或档位行为变了，就核对 `native/separator.swift` 的档位注释、`web/app.js` 的 `SEP_PRESET_META`
   （Apple Silicon）与 `SEP_PRESET_META_INTEL`，以及 `SprimePreset.realtime` 的开放条件。
4. 验证：`-DSRF_BUILD_TOOLS=ON` 后 `ctest`；`tools/srf_compare` 对拍 Metal 与 CPU；`npm test`。
5. 上游动了 Metal shader 源，就在 Apple Silicon 上确认整库能编译：新增的 kernel 即使不被派发也要编译，
   编译失败会让所有档位打不开。
