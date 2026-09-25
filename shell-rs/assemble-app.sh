#!/bin/bash
# assemble-app — 把 Tauri 壳（spike）组装成可做 TCC 归责验证的 .app。
#
# 产物 build/tauri-shell/SonicanvasTauri.app：
#   Contents/MacOS/sonicanvas-shell   # Tauri 壳（本 crate 构建）
#   Contents/MacOS/sonicanvasd        # Swift daemon（bin/ 现成二进制）
#   Contents/MacOS/sc-audio           # 音频核
#   Contents/Resources/web/           # GUI
#   Contents/Info.plist               # 含 TCC 两键 —— 弹窗归责 .app 本体
#
# 用法：shell-rs/assemble-app.sh   （在仓库根执行；需先 cargo build + bin/ 有二进制）
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$(pwd)

APP="$ROOT/build/tauri-shell/SonicanvasTauri.app"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"

cp shell-rs/target/debug/sonicanvas-shell "$APP/Contents/MacOS/sonicanvas-shell"
cp bin/sonicanvasd bin/sc-audio "$APP/Contents/MacOS/"
cp -R web "$APP/Contents/Resources/web"

cat > "$APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleName</key><string>SonicanvasTauri</string>
    <key>CFBundleDisplayName</key><string>SonicanvasTauri</string>
    <key>CFBundleIdentifier</key><string>com.sonicanvas.app</string>
    <key>CFBundleExecutable</key><string>sonicanvas-shell</string>
    <key>CFBundlePackageType</key><string>APPL</string>
    <key>CFBundleShortVersionString</key><string>1.1.0</string>
    <key>CFBundleVersion</key><string>1.1.0</string>
    <key>LSMinimumSystemVersion</key><string>13.0</string>
    <key>NSHighResolutionCapable</key><true/>
    <key>NSMicrophoneUsageDescription</key>
    <string>sonicanvas 需要访问麦克风，以采集音频并在虚拟设备间路由。</string>
    <key>NSAudioCaptureUsageDescription</key>
    <string>sonicanvas 需要屏幕与系统音频录制权限，以按应用捕获音频进行路由。</string>
    <key>NSAppTransportSecurity</key>
    <dict><key>NSAllowsLocalNetworking</key><true/></dict>
</dict>
</plist>
PLIST

codesign --force --deep --sign - "$APP"
codesign --verify "$APP"
echo "==> $APP"
