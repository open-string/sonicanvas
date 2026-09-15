param(
    [ValidateSet('Debug', 'Release')][string]$Configuration = 'Debug',
    [string]$KitVersion = '10.0.26100.0'
)
$ErrorActionPreference = 'Stop'
$project = Join-Path $PSScriptRoot '..\driver\wdk\SonicanvasTransport.vcxproj'
$builder = Get-Command msbuild.exe -ErrorAction SilentlyContinue
if (-not $builder) {
    throw 'Run from a Visual Studio Developer PowerShell with matching Windows SDK and WDK installed.'
}
& $builder.Source $project /m /t:Build "/p:Configuration=$Configuration" /p:Platform=x64 "/p:WindowsTargetPlatformVersion=$KitVersion"
if ($LASTEXITCODE -ne 0) { throw "WDK transport build failed: $LASTEXITCODE" }
Write-Host 'Built SonicanvasTransport.lib only. WaveRT endpoints, INF, .sys and signing are not implemented yet.'
