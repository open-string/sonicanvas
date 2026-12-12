#!/bin/bash
# build-dmg — 组装 Sonicanvas.app 并产出 DMG 安装包(全原生,无内嵌 Node)
#
# 用法：scripts/build-dmg.sh [版本号，默认取 package.json]
#   使用 SONICANVAS_SIGN_IDENTITY 指定 Developer ID Application 证书。
#   产物：dist/Sonicanvas_<ver>_<arch>.dmg 与 dist/Sonicanvas.app
#
# .app 结构（完全自包含，仓库零 npm 运行时依赖）：
#   Sonicanvas.app/
#   ├── Contents/Info.plist            # 麦克风/系统音频用途声明（TCC 归责 .app 本体）
#   ├── Contents/MacOS/
#   │   ├── Sonicanvas                 # Swift 壳（WKWebView + 拉起/管理 daemon）
#   │   ├── sonicanvasd                # 原生控制面 daemon（HTTP/SSE + RoutingEngine + AutoLife…）
#   │   ├── sonicanvas                 # CLI（与 daemon 同库，serve/doctor/graph…）
#   │   └── sc-audio                   # 音频核（实时 DSP 全在此进程）
#   └── Contents/Resources/
#       ├── Sonicanvas.icns
#       ├── web/                       # GUI（vanilla JS，由 daemon 同源伺服）
#       └── SonicanvasVirtualAudio.driver  # HAL 驱动（首启自动装到 /Library/Audio/Plug-Ins/HAL）

set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$(pwd)

VERSION="${1:-$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' package.json | head -1)}"
ARCH="${SONICANVAS_TARGET_ARCH:-$(uname -m)}"
case "$ARCH" in
  arm64|x86_64) ;;
  *) echo "Unsupported macOS architecture: $ARCH" >&2; exit 1 ;;
esac
MIN_MACOS=13.0
SWIFT_TARGET="$ARCH-apple-macosx$MIN_MACOS"
SIGN_IDENTITY="${SONICANVAS_SIGN_IDENTITY:--}"
DIST="$ROOT/dist"
APP="$DIST/Sonicanvas.app"
CACHE="$DIST/cache"
mkdir -p "$DIST" "$CACHE" # CACHE 需显式建：全新 checkout 无 dist/（gitignore），图标编译 -o 直写其下

for model in native/models/*.gguf; do
  [[ -f "$model" ]] || continue
  if [[ "$(head -c 4 "$model")" != GGUF ]]; then
    echo "Missing GGUF data for $model. Run git lfs pull before packaging." >&2
    exit 1
  fi
done

echo "==> sonicanvas $VERSION ($ARCH) — 原生控制面（Swift）"

# ---------- 1. 编译 ----------
echo "==> 编译 sc-audio（音频核）"
scripts/build-sprime.sh -DCMAKE_OSX_ARCHITECTURES="$ARCH" -DCMAKE_OSX_DEPLOYMENT_TARGET="$MIN_MACOS" -DGGML_NATIVE=OFF
swiftc -target "$SWIFT_TARGET" -swift-version 5 -O -I native/clap -I native/sprime -o "$DIST/sc-audio" native/sc-audio.swift native/clap_host.swift native/plugin_host.swift native/au_host.swift native/lv2_host.swift native/vst3_host.swift native/separator.swift -L native/sprime/lib -lsrf_stream -lsrf_net -lsrf_dsp -lsrf_scnet -lggml -lggml-base -lggml-blas -lggml-cpu -lggml-metal -framework Metal -framework CoreGraphics -framework Accelerate -lc++
echo "==> 编译控制面（sonicanvasd / sonicanvas CLI，SPM release）"
swift build --package-path native/control -c release --triple "$SWIFT_TARGET"
cp native/control/.build/release/sonicanvasd "$DIST/sonicanvasd"
cp native/control/.build/release/sonicanvas  "$DIST/sonicanvas-cli"
echo "==> 编译 Sonicanvas 壳（native/sonicanvas-app.swift）"
swiftc -target "$SWIFT_TARGET" -swift-version 5 -O -o "$DIST/Sonicanvas" native/sonicanvas-app.swift
echo "==> 编译 SonicanvasVirtualAudio HAL 驱动（scripts/build-driver.sh）"
MACOSX_DEPLOYMENT_TARGET="$MIN_MACOS" scripts/build-driver.sh "$ARCH"

# ---------- 2. 组装 .app ----------
echo "==> 组装 $APP"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"

cp "$DIST/Sonicanvas"  "$APP/Contents/MacOS/Sonicanvas"
cp "$DIST/sonicanvasd" "$APP/Contents/MacOS/sonicanvasd"
# CLI 不能命名为 sonicanvas:与主可执行 Sonicanvas 在大小写不敏感的 APFS 上同路径,会覆盖壳
# (CFBundleExecutable=Sonicanvas 启动的变成 CLI → 打印帮助即退,"启动挂掉"的根因之一)
cp "$DIST/sonicanvas-cli" "$APP/Contents/MacOS/sonicanvas-cli"
cp "$DIST/sc-audio"    "$APP/Contents/MacOS/sc-audio"
rm -rf "$APP/Contents/Resources/web"
cp -R web              "$APP/Contents/Resources/web"   # 目标不存在 → 单层拷入(预建目录会让 cp -R 嵌套成 web/web)
# 许可：本项目 MIT + 第三方声明（web/third-party-notices.html 由 scripts/third-party-notices.mjs 生成；应用内「关于」读 web 里那份）
cp LICENSE "$APP/Contents/Resources/LICENSE.txt"
cp web/third-party-notices.html "$APP/Contents/Resources/THIRD-PARTY-NOTICES.html"
cp -R build/SonicanvasVirtualAudio.driver "$APP/Contents/Resources/SonicanvasVirtualAudio.driver"
# 分离器权重（native/models/，gitignore；fetch-sprime-model.sh 取回）——在场才带入
if compgen -G "native/models/*.gguf" > /dev/null; then
  mkdir -p "$APP/Contents/Resources/models"
  cp native/models/*.gguf "$APP/Contents/Resources/models/"
fi
chmod +x "$APP/Contents/MacOS/"*

# 图标（复用缓存；make-icon.swift 输出 1024 PNG → iconset → icns）
if [[ ! -f "$CACHE/Sonicanvas.icns" ]]; then
  echo "==> 生成图标"
  swiftc -swift-version 5 -O -o "$CACHE/make-icon" scripts/make-icon.swift
  "$CACHE/make-icon" "$CACHE/icon-1024.png"
  ICONSET="$CACHE/Sonicanvas.iconset"; rm -rf "$ICONSET"; mkdir -p "$ICONSET"
  for s in 16 32 128 256 512; do
    sips -z $s $s "$CACHE/icon-1024.png" --out "$ICONSET/icon_${s}x${s}.png" >/dev/null
    sips -z $((s*2)) $((s*2)) "$CACHE/icon-1024.png" --out "$ICONSET/icon_${s}x${s}@2x.png" >/dev/null
  done
  iconutil -c icns "$ICONSET" -o "$CACHE/Sonicanvas.icns"
fi
cp "$CACHE/Sonicanvas.icns" "$APP/Contents/Resources/Sonicanvas.icns"

cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleName</key><string>Sonicanvas</string>
    <key>CFBundleDisplayName</key><string>Sonicanvas</string>
    <key>CFBundleIdentifier</key><string>com.sonicanvas.app</string>
    <key>CFBundleExecutable</key><string>Sonicanvas</string>
    <key>CFBundlePackageType</key><string>APPL</string>
    <key>CFBundleShortVersionString</key><string>$VERSION</string>
    <key>CFBundleVersion</key><string>$VERSION</string>
    <key>CFBundleIconFile</key><string>Sonicanvas</string>
    <key>CFBundleDevelopmentRegion</key><string>zh_CN</string>
    <key>LSMinimumSystemVersion</key><string>$MIN_MACOS</string>
    <key>LSApplicationCategoryType</key><string>public.app-category.audio</string>
    <key>NSHighResolutionCapable</key><true/>
    <!-- TCC 归责 .app 本体：子进程（sonicanvasd/sc-audio）请求麦克风时弹窗引用此描述 -->
    <key>NSMicrophoneUsageDescription</key>
    <string>sonicanvas 需要访问麦克风，以采集音频并在虚拟设备间路由。</string>
    <!-- 屏幕与系统音频录制（kTCCServiceAudioCapture，Process Tap 所需）。
         缺此键 TCC 无法构建弹窗 → 授权请求被静默吞掉（AudioCap README 记载的隐藏键）。 -->
    <key>NSAudioCaptureUsageDescription</key>
    <string>sonicanvas 需要屏幕与系统音频录制权限，以按应用捕获音频进行路由。</string>
    <key>NSAppTransportSecurity</key>
    <dict>
        <key>NSAllowsLocalNetworking</key><true/>
    </dict>
</dict>
</plist>
PLIST

# ---------- 3. 签名 ----------
if [[ "$SIGN_IDENTITY" == "-" ]]; then
  echo "==> ad-hoc 签名"
  codesign --force --deep --sign - "$APP"
else
  echo "==> Developer ID 签名"
  sign=(codesign --force --options runtime --timestamp --sign "$SIGN_IDENTITY")
  "${sign[@]}" "$APP/Contents/Resources/SonicanvasVirtualAudio.driver"
  "${sign[@]}" "$APP/Contents/MacOS/sonicanvasd"
  "${sign[@]}" "$APP/Contents/MacOS/sonicanvas-cli"
  "${sign[@]}" --entitlements scripts/signing/audio-engine.entitlements "$APP/Contents/MacOS/sc-audio"
  "${sign[@]}" --entitlements scripts/signing/app.entitlements "$APP"
fi
codesign --verify --deep --strict "$APP"

# ---------- 4. DMG ----------
DMG="$DIST/Sonicanvas_${VERSION}_${ARCH}.dmg"
echo "==> 制作 $DMG"
STAGING="$DIST/dmg-staging"
rm -rf "$STAGING"; mkdir -p "$STAGING"
cp -R "$APP" "$STAGING/Sonicanvas.app"

STAGE_MB=$(( $(du -sm "$STAGING" | cut -f1) * 2 + 64 ))
SPARSE="$DIST/sonicanvas-staging"
MNT="$(mktemp -d "${TMPDIR:-/tmp}/sonicanvas-dmg.XXXXXX")"
trap 'hdiutil detach "$MNT" -quiet 2>/dev/null || true; rmdir "$MNT" 2>/dev/null || true' EXIT
rm -f "$SPARSE.sparseimage"
hdiutil create -size "${STAGE_MB}m" -volname "sonicanvas $VERSION" -fs "HFS+" -type SPARSE -o "$SPARSE" -quiet
hdiutil attach "$SPARSE.sparseimage" -mountpoint "$MNT" -nobrowse -quiet
cp -R "$STAGING/Sonicanvas.app" "$MNT/"
ln -s /Applications "$MNT/Applications"
hdiutil detach "$MNT" -quiet
rm -f "$DMG"
hdiutil convert "$SPARSE.sparseimage" -format UDZO -o "$DMG" -quiet
rm -f "$SPARSE.sparseimage"; rm -rf "$STAGING"
rmdir "$MNT"
trap - EXIT

if [[ "$SIGN_IDENTITY" != "-" ]]; then
  codesign --force --timestamp --sign "$SIGN_IDENTITY" "$DMG"
  codesign --verify --strict "$DMG"
fi

echo "==> 完成：$DMG ($(du -h "$DMG" | cut -f1))"
