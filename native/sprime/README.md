# native/sprime — SubRoFormer S' 实时音乐分离运行时

Sonicanvas「分离器」节点的引擎本体：`src/`（dsp/net/S' 流式网络 + `srf_stream` C ABI 封装），
`ggml_custom/` 为带 SRF 自定义 Metal 算子的 ggml 副本（research/ggml_subroformer 移植）。

- 构建：`scripts/build-sprime.sh` → `lib/*.a`（`npm run build:native` 自动调用）
- 权重：`native/models/sprime_k13000ema_f16.gguf`（58MB，gitignore；
  `scripts/fetch-sprime-model.sh` 从研究目录取回；DMG 打包在场则带入 Resources/models）
- 运行时定位：`SONICANVAS_SPRIME_GGUF`（S'）/ `SONICANVAS_SUBROB_GGUF`（B）→ .app `Resources/models/` → 源码树 `native/models/`
- 档位 = 模型 × 流式配置（20 首 SDR / 延迟线深度 / M6 独占 RTF）：
  S'（29M 学生，f16 58MB）balanced=2/1/7@62ms 7.72/337ms/0.16（默认）；lowlat=1/1/7@62ms 7.61/207ms/0.38
  （触发图级低延迟：源 ring 水位 100→50ms）；eco=6/1/9@62ms 7.90/497ms/0.064；quality=3/2/7@93ms 7.92/457ms/0.115。
  B（97M 教师，q8_0 117MB，与 f16 同速同质 8.937≈8.936）b-balanced=2/1/7@62ms 8.66/337ms/~0.36；
  b-quality=3/2/7@93ms 8.94/457ms/0.28；b-hiq=6/2/8@93ms 9.01/577ms/0.164。
- 语义：一个节点 = 一个 48kHz 立体声流；节点输出 4 个单声道 stem 端口（vocals/bass/drums/other，
  引擎内部每 stem 立体声，Swift 层 0.5·(L+R) 下混；C ABI 仍输出 8 声道）。
  引擎在内部 worker 线程跑（Metal），音频线程仅 FIFO 进出；欠载补零不偏移流。
- 验证：C 封装与 CLI 逐位一致（tests/test_srf_stream.c，max|diff|=0、实时节奏零饥饿）；
  `npm test` 含 DSP 分离器用例（220Hz 纯音进 bass）。
- 注意：块流式引擎对 token 网格相位敏感——同一内容不同起始相位会得到幅度差 ~5-10%
  的不同（同等正确的）分离结果；与冷启动参考做逐样本比对时须对齐相位。
