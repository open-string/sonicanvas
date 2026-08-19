#!/bin/bash
# Build the WavwayVirtualAudio HAL driver bundle (dynamic multi-device virtual audio).
#
# Output: build/WavwayVirtualAudio.driver  (install with scripts/priv-ctl.sh install-hal)
# Requires: clang (Xcode CLT). No code signing identity needed (ad-hoc).

set -euo pipefail
cd "$(dirname "$0")/.."

OUT="build/WavwayVirtualAudio.driver"
rm -rf "$OUT"
mkdir -p "$OUT/Contents/MacOS"

clang -O2 -Wall -Wextra -Wno-unused-parameter \
    -fvisibility=hidden \
    -dynamiclib \
    native/virtual-audio.c \
    -framework CoreAudio -framework CoreFoundation \
    -o "$OUT/Contents/MacOS/WavwayVirtualAudio"

cp native/virtual-audio.plist "$OUT/Contents/Info.plist"

codesign --force --sign - "$OUT" >/dev/null 2>&1 || true

echo "built $OUT"
