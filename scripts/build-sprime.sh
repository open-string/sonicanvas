#!/bin/bash
# Builds the vendored SubRoFormer S' streaming separation runtime into
# native/sprime/lib/*.a and prints nothing but the final line on success.
# Run by npm run build:native (and scripts/build-dmg.sh); safe to re-run.
set -euo pipefail
cd "$(dirname "$0")/.."

cmake -S native/sprime -B native/sprime/build "$@" >/dev/null
cmake --build native/sprime/build --target srf_stream -j"$(sysctl -n hw.ncpu)" >/dev/null

mkdir -p native/sprime/lib
# stage every static archive the final link needs (srf_* + the ggml set with the SRF ops)
for a in native/sprime/build/libsrf_stream.a native/sprime/build/libsrf_dsp.a native/sprime/build/libsrf_net.a \
         native/sprime/build/libsrf_scnet.a \
         native/sprime/build/ggml/src/libggml.a native/sprime/build/ggml/src/libggml-base.a \
         native/sprime/build/ggml/src/ggml-blas/libggml-blas.a native/sprime/build/ggml/src/libggml-cpu.a \
         native/sprime/build/ggml/src/ggml-metal/libggml-metal.a; do
    [ -f "$a" ] && cp "$a" native/sprime/lib/
done
echo "sprime: $(ls native/sprime/lib | tr '\n' ' ')"
