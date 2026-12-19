# native/sprime — SubRoFormer S' 实时音乐分离运行时

Sonicanvas「分离器」节点的引擎本体：`src/`（dsp/net/S' 流式网络 + `srf_stream` C ABI 封装），
`ggml_custom/` 为带 SRF 自定义 Metal 算子的 ggml 副本（research/ggml_subroformer 移植）。

- 来源：Separatit `engine/` 的逐字节副本，当前对齐其 `intel-only-scheduling-reserve` 分支：
  `83916a9`/`5221dbb`（intel-mac-support）、`a682bb8`（调度储备仅 Intel Mac 构建生效）、`0e36709`
  （静音门控）、`88e9b22`（ggml-metal-device.m 行尾规范化）与 `5c3f076`（Metal NoCopy 失败回退）。
  `diff -rq`
  下仅 `CMakeLists.txt` / `README.md` / `module.modulemap`（项目名与头注释）不同；`tools/sep_eval.cpp`
  为本仓独有，`plugins/` / `virtual-audio/` / `include/stem_plugins.h` 为 Separatit 独有。
- 构建：`scripts/build-sprime.sh` → `lib/*.a`（`npm run build:native` 自动调用）
- 权重：`native/models/*.gguf`（git-lfs 入库，见 `.gitattributes`；`scripts/fetch-sprime-model.sh` 供
  免 LFS 自举或换权重源；DMG 打包在场则带入 Resources/models）
- 运行时定位：`SONICANVAS_SPRIME_GGUF`（S'）/ `SONICANVAS_SUBROB_GGUF`（B）/ `SONICANVAS_SCNET_GGUF`（SCNet）
  → .app `Resources/models/` → 源码树 `native/models/`
- 档位 = 模型 × 流式配置（20 首 SDR / 延迟线 / M6 独占 RTF）。延迟线 = 引擎 auto delay（算法延迟 +
  150ms 调度余量，Intel Mac 构建另加 100ms；lowlat 显式指定 207ms）。下面的延迟是 Apple Silicon 上的值：
  S'（29M 学生，v2 f16 58MB）balanced=2/1/7@62ms 8.01/337ms/0.16（默认）；lowlat=1/1/7@62ms 7.89/207ms/0.38
  （触发图级低延迟：源 ring 水位 100→50ms）；eco=6/1/9@62ms 8.16/497ms/0.064；saver=10/1/11@62ms
  8.22/657ms/0.05（S 顶格 R=S+A 最小重算，Intel 独显上的余量档，20 首 SDR 比 eco 略优）；
  quality=3/2/7@93ms 8.21/457ms/0.115。
  B（97M 教师，q8_0 117MB，与 f16 同速同质 8.937≈8.936）b-balanced=2/1/7@62ms 8.66/337ms/~0.36；
  b-quality=3/2/7@93ms 8.94/457ms/0.28；b-hiq=6/2/8@93ms 9.01/577ms/0.164。
  scnet=plain SCNet CPU（80/32/4，f32 42MB）7.86/1157ms/0.2。
- 开放哪些档位按机器定：Apple Silicon 上全部档位实时可用；Intel Mac 的 AMD / Intel GPU 只有 eco 与 saver
  跟得上（核显实测两者都到不了实时，见平台文档「Intel 核显」），开放 eco 与 saver、默认仍是 eco（存量图里
  的其他档位回退到 eco）。判定在 `native/separator.swift` 的 `SprimePreset.realtime`，经 `core.hello` 的
  `separator` 上报给控制面与 Web UI。
- 语义：一个节点 = 一个 48kHz 立体声流；节点输出 4 个单声道 stem 端口（vocals/bass/drums/other，
  引擎内部每 stem 立体声，Swift 层 0.5·(L+R) 下混；C ABI 仍输出 8 声道）。
  引擎在内部 worker 线程跑（Metal；Intel Mac 的 AMD 独显上为标准算子 + tiled GEMM），音频线程仅 FIFO
  进出；欠载补零不偏移流。
- 静音门控（S'/B，SCNet 不走）：输入静音时先全速排空 ~2.6s（把 K/V 环冲成静音、释放上一段音频的尾）
  再进入空闲——空闲期跳过推理、按输入时钟补零，仅每 ~2.4s 跑一步保温。保温是必需的：GPU 长时间空闲后
  第一步会付出秒级唤醒代价（Intel AMD 独显实测 1.2s，产出整段错过播放时限被丢弃；Apple Silicon 无此
  惩罚，且门控输出与不门控逐位一致；Intel 上跳步改变 token 相位，差异即末条所记的相位敏感特性）。
  占空比约 4%（对比不门控的持续推理 ~43%）。短于排空期的间隙不门控，行为与从前一致。
  `SRF_STREAM_SILENCE_GATE=0` 关闭；`SRF_STREAM_SILENCE_KEEPWARM` 覆盖保温间隔秒数（0 = 空闲期完全不跑）。
  诊断计数 `srf_stream_idle_blocks` = 被跳过的块数。
- 验证：`cmake -DSRF_BUILD_TOOLS=ON` 后 `ctest`（srf_fifo / srf_connection_cue / synth_drums /
  srf_metal_time_mix）；`tools/srf_compare` 对拍 Metal 与 CPU 输出（逐 stem SNR）；
  `npm test` 含 DSP 分离器用例（220Hz 纯音进 bass）。
- 平台差异（Apple Silicon / Intel Mac）、各档实测与同步步骤见
  [`docs/separator-platforms.zh.md`](../../docs/separator-platforms.zh.md)。
- 注意：块流式引擎对 token 网格相位敏感——同一内容不同起始相位会得到幅度差 ~5-10%
  的不同（同等正确的）分离结果；与冷启动参考做逐样本比对时须对齐相位。
