#!/bin/bash
# build-dmg — 组装 Wavway.app 并产出 DMG 安装包
#
# 用法：scripts/build-dmg.sh [版本号，默认取 package.json]
#   产物：dist/Wavway_<ver>_<arch>.dmg 与 dist/Wavway.app
#
# .app 结构（全部自包含，终端用户无需安装 Node）：
#   Wavway.app/
#   ├── Contents/Info.plist            # 麦克风用途声明（TCC 归责 .app 本体）
#   ├── Contents/MacOS/Wavway          # Swift 壳（WKWebView + 拉起/管理 daemon）
#   ├── Contents/Resources/
#   │   ├── Wavway.icns
#   │   ├── node                       # 内嵌 Node 运行时（官方二进制，构建时下载缓存）
#   │   └── app/                       # 控制面源码树（src/ web/ bin/，零 npm 依赖）
#   │       ├── bin/{wavway.js,ww-audio}
#   │       ├── WavwayVirtualAudio.driver  # HAL 驱动（首启自动装到 /Library/Audio/Plug-Ins/HAL）
#   │       ├── src/ web/ package.json
#
# 环境变量：
#   NODE_DIST_VERSION  内嵌 Node 版本（默认 v24.11.1）
#   SKIP_NODE_DOWNLOAD=1  复用 dist/cache 里的 node（离线构建）

set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$(pwd)

VERSION="${1:-$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' package.json | head -1)}"
ARCH=$(uname -m) # x86_64 / arm64
NODE_ARCH="$ARCH" # Node 官方 dist 命名：x64 / arm64
[[ "$NODE_ARCH" == "x86_64" ]] && NODE_ARCH="x64"
NODE_VER="${NODE_DIST_VERSION:-v24.11.1}"
NODE_DIST_BASE="https://nodejs.org/dist"
DIST="$ROOT/dist"
APP="$DIST/Wavway.app"
CACHE="$DIST/cache"
mkdir -p "$DIST"

echo "==> wavway $VERSION ($ARCH) — Node $NODE_VER"

# ---------- 1. 编译 ----------
echo "==> 编译 ww-audio（音频核）"
swiftc -swift-version 5 -O -I native/clap -o "$DIST/ww-audio" native/ww-audio.swift native/clap_host.swift native/plugin_host.swift native/au_host.swift native/lv2_host.swift native/vst3_host.swift
echo "==> 编译 Wavway 壳（native/wavway-app.swift）"
swiftc -swift-version 5 -O -o "$DIST/Wavway" native/wavway-app.swift
echo "==> 编译 WavwayVirtualAudio HAL 驱动（scripts/build-driver.sh）"
scripts/build-driver.sh   # → build/WavwayVirtualAudio.driver（首启由 daemon 自动装入系统 HAL 目录）

# ---------- 2. 内嵌 Node ----------
mkdir -p "$CACHE"
NODE_TGZ="$CACHE/node-$NODE_VER-darwin-$NODE_ARCH.tar.gz"
NODE_DIR="$CACHE/node-$NODE_VER-darwin-$NODE_ARCH"
if [[ ! -x "$CACHE/node" ]]; then
  if [[ "${SKIP_NODE_DOWNLOAD:-0}" != "1" ]]; then
    if [[ ! -f "$NODE_TGZ" ]]; then
      echo "==> 下载 Node $NODE_VER (darwin-$ARCH)…"
      curl -fL --retry 3 -o "$NODE_TGZ" "$NODE_DIST_BASE/$NODE_VER/node-$NODE_VER-darwin-$NODE_ARCH.tar.gz"
    fi
    rm -rf "$NODE_DIR"
    tar -xzf "$NODE_TGZ" -C "$CACHE"
    cp "$NODE_DIR/bin/node" "$CACHE/node"
    rm -rf "$NODE_DIR"   # 只留二进制，省磁盘
  else
    echo "错误：$CACHE/node 不存在且 SKIP_NODE_DOWNLOAD=1" >&2; exit 1
  fi
fi

# ---------- 3. 组装 .app ----------
echo "==> 组装 $APP"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources/app/bin"

cp "$DIST/Wavway"      "$APP/Contents/MacOS/Wavway"
cp "$CACHE/node"       "$APP/Contents/Resources/node"
cp "$DIST/ww-audio"    "$APP/Contents/Resources/app/bin/ww-audio"
cp bin/wavway.js       "$APP/Contents/Resources/app/bin/wavway.js"
cp -R src              "$APP/Contents/Resources/app/src"
cp -R web              "$APP/Contents/Resources/app/web"
cp -R build/WavwayVirtualAudio.driver "$APP/Contents/Resources/app/WavwayVirtualAudio.driver"
cp package.json        "$APP/Contents/Resources/app/package.json"
chmod +x "$APP/Contents/MacOS/Wavway" "$APP/Contents/Resources/node" "$APP/Contents/Resources/app/bin/"*

# 图标（复用缓存；make-icon.swift 输出 1024 PNG → iconset → icns）
if [[ ! -f "$CACHE/Wavway.icns" ]]; then
  echo "==> 生成图标"
  swiftc -swift-version 5 -O -o "$CACHE/make-icon" scripts/make-icon.swift
  "$CACHE/make-icon" "$CACHE/icon-1024.png"
  ICONSET="$CACHE/Wavway.iconset"; rm -rf "$ICONSET"; mkdir -p "$ICONSET"
  for s in 16 32 128 256 512; do
    sips -z $s $s "$CACHE/icon-1024.png" --out "$ICONSET/icon_${s}x${s}.png" >/dev/null
    sips -z $((s*2)) $((s*2)) "$CACHE/icon-1024.png" --out "$ICONSET/icon_${s}x${s}@2x.png" >/dev/null
  done
  iconutil -c icns "$ICONSET" -o "$CACHE/Wavway.icns"
fi
cp "$CACHE/Wavway.icns" "$APP/Contents/Resources/Wavway.icns"

cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleName</key><string>wavway</string>
    <key>CFBundleDisplayName</key><string>wavway</string>
    <key>CFBundleIdentifier</key><string>com.wavway.app</string>
    <key>CFBundleExecutable</key><string>Wavway</string>
    <key>CFBundlePackageType</key><string>APPL</string>
    <key>CFBundleShortVersionString</key><string>$VERSION</string>
    <key>CFBundleVersion</key><string>$VERSION</string>
    <key>CFBundleIconFile</key><string>Wavway</string>
    <key>CFBundleDevelopmentRegion</key><string>zh_CN</string>
    <key>LSMinimumSystemVersion</key><string>13.0</string>
    <key>LSApplicationCategoryType</key><string>public.app-category.audio</string>
    <key>NSHighResolutionCapable</key><true/>
    <!-- TCC 归责 .app 本体：子进程（node/ww-audio）请求麦克风时弹窗引用此描述 -->
    <key>NSMicrophoneUsageDescription</key>
    <string>wavway 需要访问麦克风，以采集音频并在虚拟设备间路由。</string>
    <!-- 屏幕与系统音频录制（kTCCServiceAudioCapture，Process Tap 所需）。
         缺此键 TCC 无法构建弹窗 → 授权请求被静默吞掉（AudioCap README 记载的隐藏键）。 -->
    <key>NSAudioCaptureUsageDescription</key>
    <string>wavway 需要屏幕与系统音频录制权限，以按应用捕获音频进行路由。</string>
    <key>NSAppTransportSecurity</key>
    <dict>
        <key>NSAllowsLocalNetworking</key><true/>
    </dict>
</dict>
</plist>
PLIST

# ---------- 4. 签名（ad-hoc：无开发者证书；分发给他人需自签 Developer ID） ----------
echo "==> ad-hoc 签名"
codesign --force --deep --sign - "$APP"
codesign --verify "$APP"

# ---------- 5. DMG ----------
# 不用 `hdiutil create -srcfolder`（对含大文件（node）的源会误算容量报 ENOSPC），
# 改为显式大小稀疏镜像 → 挂载拷贝 → 卸载 → UDZO 压缩转换。
DMG="$DIST/Wavway_${VERSION}_${ARCH}.dmg"
echo "==> 制作 $DMG"
STAGING="$DIST/dmg-staging"
rm -rf "$STAGING"; mkdir -p "$STAGING"
cp -R "$APP" "$STAGING/Wavway.app"

STAGE_MB=$(( $(du -sm "$STAGING" | cut -f1) * 2 + 64 ))
SPARSE="$DIST/wavway-staging"
MNT="/tmp/wavway-dmg-mount"
rm -f "$SPARSE.sparseimage"; rm -rf "$MNT"; mkdir -p "$MNT"
hdiutil create -size "${STAGE_MB}m" -volname "wavway $VERSION" -fs "HFS+" -type SPARSE -o "$SPARSE" -quiet
hdiutil attach "$SPARSE.sparseimage" -mountpoint "$MNT" -nobrowse -quiet
cp -R "$STAGING/Wavway.app" "$MNT/"
ln -s /Applications "$MNT/Applications"
hdiutil detach "$MNT" -quiet
rm -f "$DMG"
hdiutil convert "$SPARSE.sparseimage" -format UDZO -o "$DMG" -quiet
rm -f "$SPARSE.sparseimage"; rm -rf "$STAGING" "$MNT"

echo "==> 完成：$DMG ($(du -h "$DMG" | cut -f1))"
