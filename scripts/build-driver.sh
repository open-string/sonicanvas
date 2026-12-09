#!/bin/bash
# Build the SonicanvasVirtualAudio HAL driver bundle (dynamic multi-device virtual audio).
#
# Output: build/SonicanvasVirtualAudio.driver  (install: sudo cp -R into /Library/Audio/Plug-Ins/HAL + killall coreaudiod)
# Requires: clang (Xcode CLT). No code signing identity needed (ad-hoc).

set -euo pipefail
cd "$(dirname "$0")/.."

OUT="build/SonicanvasVirtualAudio.driver"
rm -rf "$OUT"
mkdir -p "$OUT/Contents/MacOS"

clang -arch "${1:-$(uname -m)}" -O2 -Wall -Wextra -Wno-unused-parameter \
    -fvisibility=hidden \
    -dynamiclib \
    native/virtual-audio.c \
    -framework CoreAudio -framework CoreFoundation \
    -o "$OUT/Contents/MacOS/SonicanvasVirtualAudio"

cp native/virtual-audio.plist "$OUT/Contents/Info.plist"

codesign --force --sign - "$OUT" >/dev/null 2>&1 || true

echo "built $OUT"
