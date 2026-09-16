# SPDX-License-Identifier: MIT
# Assemble and sign the application; keep the official VB-CABLE archive unchanged.
# This does not declare hardware acceptance; assert-release.ps1 gates shipping.
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$Application,
    [Parameter(Mandatory=$true)][string]$SignTool,
    [Parameter(Mandatory=$true)][string]$PublisherThumbprint,
    [Parameter(Mandatory=$true)][string]$Output,
    [string]$Version='1.1.0',
    [string]$TimestampUrl='http://timestamp.digicert.com'
)
$ErrorActionPreference='Stop'
if($Version -notmatch '^[0-9]+\.[0-9]+\.[0-9]+$' -or $PublisherThumbprint -notmatch '^[a-fA-F0-9]{40}$'){throw 'Release version and publisher thumbprint required'}
$Application=[IO.Path]::GetFullPath($Application);$Output=[IO.Path]::GetFullPath($Output)
$repo=Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
$null=& (Join-Path $repo 'windows\installer\Install-Sonicanvas.ps1') -Action Verify -Source $Application
& (Join-Path $Application 'vbcable\Install-VBCable.ps1') -Action Verify
$folder=Join-Path $Output 'sonicanvas-windows-x64'
if(Test-Path -LiteralPath $folder){throw 'Use a new release candidate output directory'}
New-Item -ItemType Directory -Path $Output -Force | Out-Null
Copy-Item -LiteralPath $Application -Destination $folder -Recurse
foreach($name in @('Sonicanvas.exe','Sonicanvas.dll','sonicanvasd.exe','sonicanvasd.dll','sonicanvas-cli.exe','sonicanvas-cli.dll','sc-audio-win.exe','sc-midi-service.exe','sc-midi-service.dll')) {
    & $SignTool sign /fd SHA256 /s My /sha1 $PublisherThumbprint /tr $TimestampUrl /td SHA256 (Join-Path $folder $name)
    if($LASTEXITCODE -ne 0){throw "Application signing failed: $name"}
}
$info=Get-Content -LiteralPath (Join-Path $folder 'BUILD-INFO.json') -Raw | ConvertFrom-Json
$info.version=$Version;$info.driverAutomaticallyInstalled=$false
$info | Add-Member -NotePropertyName channel -NotePropertyValue 'release-candidate' -Force
$info | ConvertTo-Json -Depth 8 | Set-Content (Join-Path $folder 'BUILD-INFO.json') -Encoding UTF8
function Manifest([string]$Path) {
    $manifest=@{}
    Get-ChildItem -LiteralPath $Path -Recurse -File | Where-Object {$_.FullName -ne (Join-Path $Path 'SHA256SUMS.json')} | ForEach-Object {$manifest[$_.FullName.Substring($Path.Length+1).Replace('\','/')]=(Get-FileHash $_.FullName).Hash.ToLowerInvariant()}
    $manifest | ConvertTo-Json -Depth 5 | Set-Content (Join-Path $Path 'SHA256SUMS.json') -Encoding UTF8
}
Manifest $folder
Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive=Join-Path $Output ('sonicanvas-windows-'+$Version+'-x64.zip')
[IO.Compression.ZipFile]::CreateFromDirectory($folder,$archive,[IO.Compression.CompressionLevel]::Optimal,$true)
$source=Get-Content (Join-Path $PSScriptRoot 'source.json') -Raw | ConvertFrom-Json
$source.version=$Version;$source.appCommit=$info.sourceCommit;$source.archive=[IO.Path]::GetFileName($archive);$source.sha256=(Get-FileHash $archive).Hash.ToLowerInvariant()
$source.PSObject.Properties.Remove('previewRun');$source.PSObject.Properties.Remove('previewArtifact')
$source | ConvertTo-Json -Depth 5 | Set-Content (Join-Path $Output 'source.json') -Encoding UTF8
@{candidate=$folder;archive=$archive;source=(Join-Path $Output 'source.json');manifestSha256=(Get-FileHash (Join-Path $folder 'SHA256SUMS.json')).Hash;hardwareAcceptanceRequired=$true} | ConvertTo-Json
