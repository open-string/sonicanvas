# Builds every executable from this checkout; no fallback to old preview binaries.
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
Set-Location $root
$out = Join-Path $root 'build/windows-rust-installer'
$payload = Join-Path $out 'payload'
$target = 'x86_64-pc-windows-msvc'
New-Item -ItemType Directory -Force $out, "$out/evidence" | Out-Null
if (Test-Path $payload) { Remove-Item $payload -Recurse -Force }
New-Item -ItemType Directory -Force $payload | Out-Null

function Run([string]$program, [string[]]$arguments) {
    & $program @arguments
    if ($LASTEXITCODE -ne 0) { throw "$program failed ($LASTEXITCODE)" }
}

if (-not $env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR = Join-Path $root 'build/rust-installer-target' }
$env:RUSTFLAGS = '-C target-feature=+crt-static'
Run rustup @('toolchain', 'install', 'stable-x86_64-pc-windows-msvc', '--profile', 'minimal')
Run cmake @('-S', 'windows', '-B', 'build/windows-rust-native', '-A', 'x64', '-DBUILD_TESTING=ON')
Run cmake @('--build', 'build/windows-rust-native', '--config', 'Release', '--parallel', '4')
Run ctest @('--test-dir', 'build/windows-rust-native', '-C', 'Release', '--output-on-failure')
Run python @('windows/tests/native_protocol.py', 'build/windows-rust-native/Release/sc-audio-win.exe')
Run cargo @('+stable-x86_64-pc-windows-msvc', 'test', '--locked', '--release', '--target', $target, '--manifest-path', 'windows/control-rs/Cargo.toml')
Run cargo @('+stable-x86_64-pc-windows-msvc', 'build', '--locked', '--release', '--target', $target, '--manifest-path', 'windows/control-rs/Cargo.toml')
Run cargo @('+stable-x86_64-pc-windows-msvc', 'build', '--locked', '--release', '--target', $target, '--manifest-path', 'windows/shell-rs/Cargo.toml')
$release = Join-Path $env:CARGO_TARGET_DIR "$target/release"
Copy-Item "$release/Sonicanvas.exe", "$release/sonicanvasd-rs.exe" $payload
Copy-Item 'build/windows-rust-native/Release/sc-audio-win.exe' $payload
Get-ChildItem "$release/*.dll" -ErrorAction SilentlyContinue | Copy-Item -Destination $payload
Copy-Item web "$payload/web" -Recurse
Copy-Item LICENSE $payload
Copy-Item "$PSScriptRoot/README.txt" $payload
New-Item -ItemType Directory -Force "$payload/licenses" | Out-Null
Copy-Item 'windows/vendor/notices/*' "$payload/licenses"
Copy-Item 'windows/vendor/serd/COPYING' "$payload/licenses/serd-COPYING.txt"
Copy-Item 'windows/vendor/lv2/COPYING' "$payload/licenses/lv2-COPYING.txt"
Copy-Item 'windows/vendor/vst3/pluginterfaces/LICENSE.txt' "$payload/licenses/vst3-LICENSE.txt"
# 完整第三方声明（含 Rust 依赖），由 scripts/third-party-notices.mjs 生成
Copy-Item 'web/third-party-notices.html' "$payload/licenses/THIRD-PARTY-NOTICES.html"

$commit = (& git rev-parse HEAD).Trim()
$sourceRef = (& git symbolic-ref --short -q HEAD)
if (-not $sourceRef) { $sourceRef = (& git describe --tags --always).Trim() }
$version = (Get-Content package.json -Raw | ConvertFrom-Json).version
$base = "Sonicanvas_${version}_Windows_x64"
$info = [ordered]@{
    sourceRef = $sourceRef; commit = $commit; version = $version
    builtAt = [DateTime]::UtcNow.ToString('o'); target = $target
    signed = $false; hardwareAudioValidated = $false
    virtualAudioDriverBundled = $false
    workflowRun = "$env:GITHUB_SERVER_URL/$env:GITHUB_REPOSITORY/actions/runs/$env:GITHUB_RUN_ID"
}
$info | ConvertTo-Json | Set-Content "$payload/BUILD-INFO.json" -Encoding utf8

# Microsoft's bootstrapper installs the current Evergreen runtime only when absent.
$bootstrapper = Join-Path $out 'MicrosoftEdgeWebview2Setup.exe'
Invoke-WebRequest 'https://go.microsoft.com/fwlink/p/?LinkId=2124703' -OutFile $bootstrapper
$signature = Get-AuthenticodeSignature $bootstrapper
if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation') {
    throw 'WebView2 bootstrapper must have a valid Microsoft signature'
}
$iscc = "${env:ProgramFiles(x86)}/Inno Setup 6/ISCC.exe"
if (-not (Test-Path $iscc)) { throw "Inno Setup 6 is required: $iscc" }
Run $iscc @("/DSourceDir=$payload", "/DOutputDir=$out", "/DSetupName=$base-Setup", "/DAppVersion=$version", "/DBootstrapper=$bootstrapper", "$PSScriptRoot/setup.iss")
Remove-Item $bootstrapper
Compress-Archive -Path "$payload/*" -DestinationPath "$out/$base-Portable.zip" -Force
Get-ChildItem "$out/*.exe", "$out/*.zip" | ForEach-Object {
    $hash = (Get-FileHash $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    "$hash  $($_.Name)"
} | Set-Content "$out/SHA256SUMS.txt" -Encoding ascii
