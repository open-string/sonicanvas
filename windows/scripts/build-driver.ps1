param(
    [ValidateSet('Debug', 'Release')][string]$Configuration = 'Debug',
    [string]$KitVersion = '10.0.26100.0',
    [switch]$TransportOnly,
    [switch]$RestorePackages
)
$ErrorActionPreference = 'Stop'
$driverRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\driver'))
if ($RestorePackages) {
    & nuget.exe restore (Join-Path $driverRoot 'packages.config') -PackagesDirectory (Join-Path $driverRoot 'packages') -NonInteractive -Source https://api.nuget.org/v3/index.json
    if ($LASTEXITCODE -ne 0) { throw "WDK NuGet restore failed: $LASTEXITCODE" }
}
$wdk = Join-Path $driverRoot 'packages\Microsoft.Windows.WDK.x64.10.0.26100.6584\c'
if (Test-Path $wdk) {
    # NuGet kits do not install tools globally. StampInf/InfVerif tasks invoke
    # their executable names, so expose the pinned kit only to this process.
    $env:PATH = "$wdk\bin\$KitVersion\x64;$wdk\bin\$KitVersion\x86;$wdk\tools\$KitVersion\x64;$env:PATH"
}
$projectName = if ($TransportOnly) { 'SonicanvasTransport.vcxproj' } else { 'SonicanvasAudio.vcxproj' }
$project = Join-Path $driverRoot "wdk\$projectName"
$builder = Get-Command msbuild.exe -ErrorAction SilentlyContinue
if (-not $builder) {
    throw 'Run from a Visual Studio Developer PowerShell with matching Windows SDK and WDK installed.'
}
& $builder.Source $project /m /t:Build /warnAsError "/p:Configuration=$Configuration" /p:Platform=x64 /p:PreferredToolArchitecture=x64 "/p:WindowsTargetPlatformVersion=$KitVersion"
if ($LASTEXITCODE -ne 0) { throw "WDK build failed: $LASTEXITCODE" }
if ($TransportOnly) { Write-Host 'Built transport static library.' }
else { Write-Host 'Built SonicanvasAudio.sys. This unsigned build is not a verified or production-signed driver.' }
