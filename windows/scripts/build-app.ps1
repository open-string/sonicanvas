# Sonicanvas Windows 一键编译 + 组装 + 运行（Tauri 桌面壳）
#
# 用法（任意终端，含 Git Bash）：
#   powershell -ExecutionPolicy Bypass -File windows\scripts\build-app.ps1
# 可选：
#   -Configuration Debug   调试构建（默认 Release）
#   -NoBuild               跳过 Rust 编译，只重组装 web/ 并重启（改 web/ 后快速刷新）
#   -NoLaunch              只编译组装，不启动
#
# 步骤：cargo build（shell-rs，内嵌控制面守护进程）→ 组装 build/tauri-dist 便携布局
# （exe + WebView2Loader.dll + web/ + 原生音频核）→ 退出旧实例 → 启动。
# 原生音频核 sc-audio-win.exe 是 C++/CMake 产物，不在本脚本重编 —— dist 里已有则沿用，
# 缺失时回退 build/windows-mingw/ 的副本，再缺失则告警（应用可跑但无音频引擎）。
param(
    [ValidateSet('Debug', 'Release')][string]$Configuration = 'Release',
    [switch]$NoLaunch,
    [switch]$NoBuild
)
$ErrorActionPreference = 'Stop'
$repoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$shellDir = Join-Path $repoRoot 'windows\shell-rs'
$distDir  = Join-Path $repoRoot 'build\tauri-dist'

# —— 工具链：rustup（cargo）+ w64devkit（tauri-winres 的 windres 资源编译需要）——
$cargoHome = Join-Path $env:USERPROFILE '.cargo\bin'
$w64devkit = Join-Path $env:USERPROFILE 'tools\w64devkit\bin'
if (-not (Test-Path (Join-Path $cargoHome 'cargo.exe'))) {
    throw "未找到 cargo（$cargoHome）—— 先安装 rustup（stable-x86_64-pc-windows-gnu）"
}
if (-not (Test-Path (Join-Path $w64devkit 'windres.exe'))) {
    Write-Warning "未找到 w64devkit（$w64devkit）—— tauri-winres 需要 windres，缺失时编译会失败"
}
$env:PATH = "$cargoHome;$w64devkit;$env:PATH"

if (-not $NoBuild) {
    Write-Host "== cargo build ($Configuration) =="
    Push-Location $shellDir
    try {
        $buildArgs = @('build')
        if ($Configuration -eq 'Release') { $buildArgs += '--release' } # Debug 是 cargo 默认 profile（无旗标）
        & cargo @buildArgs
        if ($LASTEXITCODE -ne 0) { throw "cargo build failed: $LASTEXITCODE" }
    } finally { Pop-Location }
}

# —— 组装便携布局（web/ 与 sc-audio-win.exe 与 exe 同目录，见 shell-rs/src/main.rs resolve_paths）——
$targetExe = Join-Path $shellDir "target\$Configuration\Sonicanvas.exe"
if (-not (Test-Path $targetExe)) { throw "未找到编译产物 $targetExe（先编译）" }

# 旧实例先退：exe 文件锁与数据目录 control.lock
$running = Get-Process Sonicanvas -ErrorAction SilentlyContinue
if ($running) {
    Write-Host '== 退出运行中的 Sonicanvas =='
    $running | Stop-Process -Force
    Start-Sleep -Milliseconds 800
}

Write-Host '== 组装 build\tauri-dist =='
New-Item -ItemType Directory -Force -Path $distDir | Out-Null
Copy-Item $targetExe $distDir -Force
$loader = Join-Path $shellDir "target\$Configuration\WebView2Loader.dll"
if (Test-Path $loader) { Copy-Item $loader $distDir -Force }
if (-not (Test-Path (Join-Path $distDir 'sc-audio-win.exe'))) {
    $fallback = Join-Path $repoRoot 'build\windows-mingw\sc-audio-win.exe'
    if (Test-Path $fallback) {
        Copy-Item $fallback $distDir -Force
        Write-Host 'sc-audio-win.exe ← build\windows-mingw（C++ 核不在此脚本重编）'
    } else {
        Write-Warning '缺 sc-audio-win.exe（原生音频核）：应用可运行但无音频引擎；CMake 构建 windows/ 后把产物放入 dist'
    }
}
$webDest = Join-Path $distDir 'web'
if (Test-Path $webDest) { Remove-Item $webDest -Recurse -Force }
Copy-Item (Join-Path $repoRoot 'web') $webDest -Recurse

if (-not $NoLaunch) {
    Write-Host '== 启动 Sonicanvas =='
    Start-Process (Join-Path $distDir 'Sonicanvas.exe') -WorkingDirectory $distDir
    Write-Host "完成（$Configuration）。"
}
