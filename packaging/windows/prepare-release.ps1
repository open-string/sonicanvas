# SPDX-License-Identifier: MIT
# Assemble and sign a release candidate after Microsoft returns the driver.
# This does not declare hardware acceptance; assert-release.ps1 gates shipping.
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$Application,
    [Parameter(Mandatory=$true)][string]$MicrosoftDriver,
    [Parameter(Mandatory=$true)][string]$SubmissionId,
    [Parameter(Mandatory=$true)][string]$SignTool,
    [Parameter(Mandatory=$true)][string]$PublisherThumbprint,
    [Parameter(Mandatory=$true)][string]$Output,
    [string]$Version='1.1.0',
    [string]$TimestampUrl='http://timestamp.digicert.com'
)
$ErrorActionPreference='Stop'
if($Version -notmatch '^[0-9]+\.[0-9]+\.[0-9]+$' -or $PublisherThumbprint -notmatch '^[a-fA-F0-9]{40}$'){throw 'Release version and publisher thumbprint required'}
$Application=[IO.Path]::GetFullPath($Application);$MicrosoftDriver=[IO.Path]::GetFullPath($MicrosoftDriver);$Output=[IO.Path]::GetFullPath($Output)
$repo=Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
$null=& (Join-Path $repo 'windows\installer\Install-Sonicanvas.ps1') -Action Verify -Source $Application
function Image-Identity([string]$Path) {
    $bytes=[IO.File]::ReadAllBytes($Path)
    if($bytes.Length -lt 512 -or [BitConverter]::ToUInt16($bytes,0) -ne 0x5a4d){throw 'Invalid driver image'}
    $pe=[BitConverter]::ToInt32($bytes,60);$optional=$pe+24
    if($pe -lt 64 -or $optional+152 -gt $bytes.Length -or [BitConverter]::ToUInt32($bytes,$pe) -ne 0x4550 -or [BitConverter]::ToUInt16($bytes,$optional) -ne 0x20b){throw 'Expected PE32+ driver image'}
    $security=$optional+112+32;$certificate=[BitConverter]::ToUInt32($bytes,$security);$size=[BitConverter]::ToUInt32($bytes,$security+4)
    if($certificate -lt $optional+152 -or [uint64]$certificate+$size -ne $bytes.Length){throw 'Unexpected driver certificate table/overlay layout'}
    # Signing may replace only the checksum and certificate table. Bind all
    # executable/header/overlay bytes before that table to the original build.
    [Array]::Clear($bytes,$optional+64,4);[Array]::Clear($bytes,$security,8)
    $hash=[Security.Cryptography.SHA256]::Create()
    try {return [BitConverter]::ToString($hash.ComputeHash($bytes,0,[int]$certificate)).Replace('-','')} finally {$hash.Dispose()}
}
$originalDriver=Join-Path $Application 'driver'
if((Get-FileHash (Join-Path $originalDriver 'SonicanvasAudio.inf')).Hash -ne (Get-FileHash (Join-Path $MicrosoftDriver 'SonicanvasAudio.inf')).Hash){throw 'Microsoft-returned INF differs from the tested source package'}
if((Image-Identity (Join-Path $originalDriver 'SonicanvasAudio.sys')) -ne (Image-Identity (Join-Path $MicrosoftDriver 'SonicanvasAudio.sys'))){throw 'Microsoft-returned driver code differs from the source build'}
foreach($name in @('SonicanvasAudio.sys','SonicanvasAudio.cat')) {
    $signature=Get-AuthenticodeSignature -LiteralPath (Join-Path $MicrosoftDriver $name)
    if($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation'){throw "Microsoft driver signature required: $name"}
}
foreach($name in @('SonicanvasAudio.sys','SonicanvasAudio.inf')) {
    & $SignTool verify /kp /c (Join-Path $MicrosoftDriver 'SonicanvasAudio.cat') (Join-Path $MicrosoftDriver $name)
    if($LASTEXITCODE -ne 0){throw 'Microsoft package catalog verification failed'}
}
$folder=Join-Path $Output 'sonicanvas-windows-x64'
if(Test-Path -LiteralPath $folder){throw 'Use a new release candidate output directory'}
New-Item -ItemType Directory -Path $Output -Force | Out-Null
Copy-Item -LiteralPath $Application -Destination $folder -Recurse
$driver=Join-Path $folder 'driver'
foreach($name in @('SonicanvasAudio.sys','SonicanvasAudio.inf','SonicanvasAudio.cat')){Copy-Item -LiteralPath (Join-Path $MicrosoftDriver $name) -Destination $driver -Force}
Get-ChildItem -LiteralPath $driver -Filter '*.cer' | Remove-Item
Remove-Item -LiteralPath (Join-Path $driver '.sonicanvas-driver-package') -ErrorAction SilentlyContinue
$driverInfo=Get-Content -LiteralPath (Join-Path $driver 'DRIVER-BUILD-INFO.json') -Raw | ConvertFrom-Json
$driverInfo.signing='Microsoft WHCP'
$driverInfo | Add-Member -NotePropertyName submissionId -NotePropertyValue $SubmissionId -Force
$driverInfo.PSObject.Properties.Remove('certificateThumbprint');$driverInfo.PSObject.Properties.Remove('certificateExpires')
$driverInfo | ConvertTo-Json -Depth 8 | Set-Content (Join-Path $driver 'DRIVER-BUILD-INFO.json') -Encoding UTF8
foreach($name in @('Sonicanvas.exe','Sonicanvas.dll','sonicanvasd.exe','sonicanvasd.dll','sonicanvas-cli.exe','sonicanvas-cli.dll','sc-audio-win.exe','sc-driver-setup.exe','midi-service/sc-midi-service.exe','midi-service/sc-midi-service.dll')) {
    & $SignTool sign /fd SHA256 /s My /sha1 $PublisherThumbprint /tr $TimestampUrl /td SHA256 (Join-Path $folder $name)
    if($LASTEXITCODE -ne 0){throw "Application signing failed: $name"}
}
$info=Get-Content -LiteralPath (Join-Path $folder 'BUILD-INFO.json') -Raw | ConvertFrom-Json
$info.version=$Version;$info.driverSigning='Microsoft WHCP';$info.driverAutomaticallyInstalled=$true
$info | Add-Member -NotePropertyName channel -NotePropertyValue 'release-candidate' -Force
$info | ConvertTo-Json -Depth 8 | Set-Content (Join-Path $folder 'BUILD-INFO.json') -Encoding UTF8
function Manifest([string]$Path) {
    $manifest=@{}
    Get-ChildItem -LiteralPath $Path -Recurse -File | Where-Object {$_.FullName -ne (Join-Path $Path 'SHA256SUMS.json')} | ForEach-Object {$manifest[$_.FullName.Substring($Path.Length+1).Replace('\','/')]=(Get-FileHash $_.FullName).Hash.ToLowerInvariant()}
    $manifest | ConvertTo-Json -Depth 5 | Set-Content (Join-Path $Path 'SHA256SUMS.json') -Encoding UTF8
}
Manifest $driver;Manifest $folder
Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive=Join-Path $Output ('sonicanvas-windows-'+$Version+'-x64.zip')
[IO.Compression.ZipFile]::CreateFromDirectory($folder,$archive,[IO.Compression.CompressionLevel]::Optimal,$true)
$source=Get-Content (Join-Path $PSScriptRoot 'source.json') -Raw | ConvertFrom-Json
$source.version=$Version;$source.appCommit=$info.sourceCommit;$source.archive=[IO.Path]::GetFileName($archive);$source.sha256=(Get-FileHash $archive).Hash.ToLowerInvariant()
$source.PSObject.Properties.Remove('previewRun');$source.PSObject.Properties.Remove('previewArtifact')
$source | ConvertTo-Json -Depth 5 | Set-Content (Join-Path $Output 'source.json') -Encoding UTF8
@{candidate=$folder;archive=$archive;source=(Join-Path $Output 'source.json');manifestSha256=(Get-FileHash (Join-Path $folder 'SHA256SUMS.json')).Hash;hardwareAcceptanceRequired=$true} | ConvertTo-Json
