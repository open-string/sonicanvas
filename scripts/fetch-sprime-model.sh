#!/bin/bash
# 取回分离器权重到 native/models/（*.gguf 走 git-lfs 入库，见 .gitattributes；本脚本用于
# 免 LFS 的本地自举或换权重源）。
#   S' 学生 v1 58MB：sprime_k13000ema_f16.gguf（research/ggml_subroformer/export_sprime_gguf.py 导出）——A/B 对照用
#   S' 学生 v2 58MB：sprime_v2_f16.gguf（paper-recipe 微调 paper_seg2_ema 的 FP16 导出；全档位 SDR +0.26~0.30）——四个 S 档
#   B 教师 117MB：subroformer-perceptual-q8_0.gguf（q8_0 与 f16 同速同质）
#   plain SCNet 42MB：scnet_plain_t80_f32.gguf（Lightweight CPU 档，scnet_port 张量清单转换）
# 顺序：$SPRIME_GGUF / $SPRIME_V2_GGUF / $SUBROB_GGUF / $SCNET_GGUF → 本机研究/Seperatit 目录 → 提示。
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p native/models
fetch() { # fetch <dest-name> <env-var> <src...>
    local dest="native/models/$1" envvar="$2"; shift 2
    if [ -f "$dest" ]; then echo "已有 $dest"; return 0; fi
    if [ -n "${!envvar:-}" ] && [ -f "${!envvar}" ]; then cp "${!envvar}" "$dest"; echo "已复制 ${!envvar} -> $dest"; return 0; fi
    for src in "$@"; do
        if [ -f "$src" ]; then cp "$src" "$dest"; echo "已复制 $src -> $dest"; return 0; fi
    done
    echo "未找到 $1：请设置 $envvar 指向该文件" >&2
    return 1
}
rc=0
fetch sprime_k13000ema_f16.gguf SPRIME_GGUF \
    /Users/i/lab/music-separation/research/streaming_sprime/weights/sprime_k13000ema_f16.gguf || rc=1
fetch sprime_v2_f16.gguf SPRIME_V2_GGUF \
    /Users/i/lab/Seperatit/models/sprime_v2_f16.gguf \
    /Users/i/lab/music-separation/research/streaming_sprime/weights/sprime_paperseg2_f16.gguf || rc=1
fetch subroformer-perceptual-q8_0.gguf SUBROB_GGUF \
    /Users/i/lab/music-separation/subroformer/gguf/subroformer-perceptual-q8_0.gguf || rc=1
fetch scnet_plain_t80_f32.gguf SCNET_GGUF \
    /Users/i/lab/Seperatit/models/scnet_plain_t80_f32.gguf || rc=1
exit $rc
