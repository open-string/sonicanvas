# Vulkan 分离实时优化 — 交接文档

目标：inkstone（Win11、Intel Gen11 核显、Vulkan）上以通用 Vulkan 算子优化覆盖 S′ 全部档位，使 `saver`（S′ 10/1/11，400ms 步长）在默认配置下稳定实时运行，同时保留 `eco` 原档（S′ 6/1/9）与质量门限（对 CPU 参照 worst-stem SNR ≥ 30dB）。

**状态（2026-12-19）：分支 `feat/sprime-vulkan-saver`（基于 `origin/feat/separator-saver-tier`，含 `saver` 10/1/11 与 `eco` 6/1/9），已将 `srf_attn` / `srf_nrrope` / `srf_add3` / `srf_swiglu` 四个融合 kernel、驱动 kick 补丁、`streaming_vulkan` 裁剪、`step_workspace`、`Cm=2C` 与 `dsp.cpp` AVX2 通用同步至全部 Vulkan 入口（`srf_stream_open` 及 `srf_stream_open_sprime_tier`），Vulkan 默认关闭 `SRF_STREAM_PIPELINE` 并启用 `SRF_STREAM_OVERLAP=1` 合成重叠与 300ms 调度余量（`SRF_STREAM_VK_RESERVE_MS`）：**
- **通用性**：`srf_stream_open` 在 Vulkan 后端下自动开启 `optimize_balanced = true`，所有档位（1/1/7、2/1/7、3/2/7、4/1/7、6/1/9、10/1/11 等）均自动享受全部 Vulkan 融合 kernel 与流式裁剪，仅因其他档步长预算小于本机 ~250–335ms 步时无法实时。
- **`saver`（10/1/11）45s 默认配置实测（`pace=1`，无自定义 `SRF_*` 环境变量，×3）**：
  - `delay 45936 samples`（957ms = 657ms 基础 + 300ms Vulkan 调度余量）；
  - `step p95` **329.2–339.1ms**（vs 400ms 步长预算，`busy` **80–81%**，graph 282–284ms，synthesis 27–41ms 独立线程重叠）；
  - **3/3 次 45s 全程 `starved samples 0`**！
- **数值与单测验收**：
  - `saver`（10/1/11）6s `pace=20` Vulkan 对零欠载 CPU 参照：worst-stem SNR **35.93dB**（vocals 35.93 / bass 73.20 / drums 67.44 / other 71.28，≥30dB 门限）；
  - `eco`（6/1/9）6s `pace=20` Vulkan 对 `cpu6.f32`：worst-stem SNR **35.87dB**（与基线逐位持平）；
  - 单测 `ctest` **3/3 通过**。

## 环境 / 命令

- 源码：`native/sprime`（git 未跟踪；原始副本 `~/lab/separatit/engine`，**不含**近期改动）
- 构建：`cd /c/Users/Yihui/tools/sprime-vk-build && PATH=/c/Users/Yihui/tools/msys64/mingw64/bin:$PATH VULKAN_SDK='C:\Users\Yihui\tools\msys64\mingw64' cmake --build . --target srf_compare`
- 运行：`PATH=... /c/Users/Yihui/tools/sprime-vk-build/srf_compare.exe run 'C:\Users\Yihui\lab\separatit\models\sprime_v2_f16.gguf' <input.f32> dev:Vulkan0 <out.f32> <pace> 0`
- 对拍：`srf_compare.exe diff <ref.f32> <out.f32> --limits 30 0.05`；参照：6s=`sprime-vk-test/cpu6.f32`（有效，与重跑互差 35.96dB = 机器噪声本底）
- ⚠️ **45s 参照 `out_cpu.f32` 是全零坏文件**（2026-12-16 发现，之前用它做的 45s 对拍全部无效）；新参照 `out_cpu_45s.f32` 由 `run ... cpu out_cpu_45s.f32 20 0` 生成（CPU pace=20 45s ≈ 7 分钟）
- 逐算子 GPU 计时：`GGML_VK_PERF_LOGGER=1`（注意：会强制每图同步，绝对值偏大 ~1.5x，仅看相对构成）
- A/B 开关：`SRF_NET_VK_ATTN=0` 只关 srf_attn 融合（回落 FA）；`SRF_NET_STD_FA=0` 让 attn 走 mul_mat 组合
- 资产都在 `C:\Users\Yihui\tools\sprime-vk-test\`（input.f32=45s，input6.f32=6s）

## ⚠️ 踩过的坑（必读）

1. **pace=1 的输出文件不能用于 SNR 对拍**：引擎欠载时 publish 丢帧产生空洞，SNR 会假性归零。
   SNR 验证用 pace≥20；pace=1 只看 p95/starved。
2. **UMA 争抢**：CPU 分析/合成与 GPU 并发会把 GPU 拉慢 ~35%。pipeline 模式（SRF_STREAM_PIPELINE=1）
   在本机 p95 76ms 但 starved 96%+（不可用）；单线程串行仍是本机最优形态。
3. **exp(s) 不减 max 的 softmax 在 f32 下会精度崩坏**（SNR -18dB）：exp 值域跨 26 个数量级后求和
   丢有效位。必须减 running/tile max 再 exp（CPU 参照在 double 里也是这么做的）。
   同理 `clamp(s, -80, 70)` 会把掩码的 -inf 提升成 -80（全遮罩行输出变 v 均值而非零）——
   只能用 `min`（-inf 原样过）或直接靠 IEEE 传播。
4. **`out` 是 GLSL 保留字**，数组不能叫 out。
5. **ACC4 类宏体是表达式语句时末尾必须带 `;`**，否则宏调用处两个语句粘连报
   "function call ... expected"。
6. **dispatch 与 shader 的网格布局必须成对修改**：曾把 dispatch 改成 workgroup-per-(h,b)
   而 shader 还是扁平 `gl_GlobalInvocationID.x`，99% 输出行从未写出（SNR -59dB）。改回
   `{pc.Q * pc.H * pc.B, 1, 1}` 才恢复。
7. **私有数组 `float a[32]` 用循环变量索引会溢出到 scratch**（Gen11），内层循环慢 ~2x。
   解法：8 个 vec4 独立变量 + 字面量索引展开。
8. f16 行按 uint 词索引是 `byte/4` 再 `unpackHalf2x16(w)[d & 1]`——字节步长直接 ÷4 当元素
   步长用是错的（÷2）。

## srf_attn kernel（已完成，验证正确）

`ggml_custom/src/ggml-vulkan/vulkan-shaders/srf_attn.comp`。设计：

- **扁平 dispatch** `{Q*H*B, 1, 1}`，每线程一个输出行 (query, head, batch)；Q 邻居共享 (h,b) 的 K/V 行。
- **无 shared memory、无 16-bit 存储扩展**：K/V 直接从 buffer 读——f32 行用 uvec4 一次读 4 元素，
  f16 行（KV ring）用 uvec2 + `unpackHalf2x16`（`VDIV` 8/16 字节一块）。q 按 uvec4 读。
- **行 = 8 个 vec4 块，所有索引都是字面量**（q/o 常驻寄存器）。
- **branchless one-pass online softmax**：`m_new = max(mx, s); corr = exp(mx - m_new); w = exp(s - m_new)`。
  每 key 2 exp，无分支。掩码 -inf 靠 IEEE：`exp(-inf)=0` 权重归零、`max()` 忽略；全遮罩行输出零。
- `supports_op` 要求 head dim==32、f32 行 16 字节对齐（f16 行 8 字节），不符的回退 std_attn。

实测（45s pace=1 serial）：

| 配置 | graph | p95 |
|---|---|---|
| FA（SRF_NET_VK_ATTN=0） | 214.4ms | 271.7ms |
| std_attn（再关 FA） | 207.2ms | 272.9ms |
| ablate attn（纯拷贝） | 189.1ms | 242.6ms |
| **srf_attn** | **197–198ms** | **257–268ms** |

graph 差值 198−189 = ~8ms 即 srf_attn 的 attention 成本（FA 是 25ms）。

注意 p95 与 graph 的关系：机器噪声大（prepare/upload 偶发 500ms、synthesis 16–40ms 波动），
**p95 至少跑 3 次取最优**，单次不可信。

## 已否决 / 已试的 kernel 变体

- R=8（重算窗口，输出语义错误）、Np=50 去 padding（无收益）、f16 累加 GEMM（SNR 0dB）——沿用前次结论。
- workgroup-per-(h,b) + shared K/V staging（f32 16KB）：**更慢**（graph 227ms）——time attention
  Q=9 时 119/128 线程闲置，省的 load 不抵利用率损失。
- 两遍 softmax（先 max 再 exp 累加）：**更慢**（graph 227ms）——重算全部 dot 的代价大于 corr 链。
- 16-key tile + corr 每 tile 一次 / 树形归约：**持平**（graph 218ms）——瓶颈不在 corr 链。
- 去掉 exp（诊断）：graph 221ms ≈ 不变 → exp/SFU 不是瓶颈，是访存/occupancy。
- q 每 key 从 buffer 重读（省寄存器）：**更慢**（graph 246ms）——q 必须常驻寄存器。
- exp(s) 不减 max + clamp：SNR 崩（见坑 3）。

## 进行中（下一步 Agent 从这里接手）

**距离 p95 235ms 还差 ~25ms，attention 已榨干（8ms ≈ ablation+8），剩余杠杆在逐元素族**：

1. **RMS_NORM_MUL 族 ~19ms**（perf logger 口径；`RMS_NORM(384,...)` 384 宽行 shader 利用率差）。
   候选：384 行按 4×96 或 8×48 拆分提高占用率，或与下游 mul 融合成一个 kernel。
2. **GRN 链 ~5ms**（SQR+SUM_ROWS+SQRT+L2_NORM 链）、**SWIGLU ~8ms**、**残余 ADD ~4ms**。
3. masks 3–12ms 波动、synthesis 16–40ms 波动（CPU 侧）——p95 的方差主要来自这里；
   若 p95 仍差一点，查 synthesis 抖动是否可固定（线程优先级/亲和）。

## 验证清单（改完逐元素族后按序执行）

1. 构建 → pace=20 6s 跑 SNR 对拍（≥30dB 才算数值正确；35.5 为持平）
2. pace=1 45s 跑 × 3 次取最优：serial（SRF_STREAM_PIPELINE=0 SRF_STREAM_OVERLAP=0）p95 目标 <235ms
3. 对比 serial vs pipeline（pipeline 本机 starved 96%+，预期保持 serial 默认）
4. 单测：`cmake --build . --target srf_fifo_test srf_connection_cue_test` + ctest（3/3 当前通过）
5. 45s 全量验收（pace20 SNR 对 `out_cpu_45s.f32` + pace1 p95/starved）——2026-12-16 已过：SNR 35.81dB

## 环境变量一览

`SRF_NET_GEMM_F32ACC`(默认1，勿关) `SRF_NET_VK_FUSED`(默认1) `SRF_NET_VK_ATTN`(默认1，只切 attn 融合)
`SRF_NET_STD_FA`(默认1) `SRF_STREAM_PIPELINE`(vk默认0，opt-in；UMA 核显开 pipeline 会严重欠载) `SRF_STREAM_OVERLAP`(默认1，pipeline 开时被压制)
`SRF_STREAM_VK_RESERVE_MS`(vk auto delay 调度余量，默认300；pipeline=1 时默认100) `SRF_TIER_ECO_{S,A,R,N,W,MARGIN}`(仅测量用，默认 6/1/9/50/12)
`SRF_NET_ABLATE_ATTN`/`SRF_NET_ABLATE_GEMM`(诊断)

## 备注

- vendored ggml 的改动（kick、四个 srf kernel）未回写 `scripts_net/patch_ggml_custom*.py` 补丁脚本，发货前需同步。
- 本分支基于 `origin/feat/separator-saver-tier`：`eco` 保持原 6/1/9 档，`saver` 为 10/1/11；Vulkan 优化对全部档位通用生效，只是本机 Gen11 核显算力仅 `saver`（400ms 步长）具备稳定实时余量。
- `net.cpp` 新增 `SRF_NET_VK_ATTN` 开关（attn lambda 一行），其余接线沿用前次。
