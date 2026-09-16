# SPDX-License-Identifier: MIT
# Public release gate: signatures and evidence must describe these exact bytes.
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$Directory,
    [Parameter(Mandatory=$true)][string]$SignTool,
    [Parameter(Mandatory=$true)][string]$Evidence,
    [Parameter(Mandatory=$true)][string]$PublisherThumbprint
)
$ErrorActionPreference='Stop'
$Directory=[IO.Path]::GetFullPath($Directory)
if($PublisherThumbprint -notmatch '^[a-fA-F0-9]{40}$'){throw 'Expected application publisher certificate thumbprint required'}
$info=Get-Content -LiteralPath (Join-Path $Directory 'BUILD-INFO.json') -Raw | ConvertFrom-Json
if($info.sourceDirty -or $info.sourceCommit -notmatch '^[a-f0-9]{40}$' -or $info.architecture -ne 'x64'){throw 'Clean x64 build provenance required'}
if($info.virtualAudioProvider -ne 'vb-cable' -or $info.vbCablePackage.sha256 -ne 'b950e39f01af1d04ea623c8f6d8eb9b6ea5c477c637295fabf20631c85116bfb'){throw 'Pinned official VB-CABLE distribution required'}
if(Test-Path -LiteralPath (Join-Path $Directory 'sc-driver-setup.exe')){throw 'Custom driver manager must not ship with the VB-CABLE application'}
if(Get-ChildItem -LiteralPath $Directory -Recurse -File | Where-Object {$_.Extension -in @('.pfx','.p12','.key','.cer')}){throw 'Private keys and development trust certificates cannot enter a release'}
$manifestPath=Join-Path $Directory 'SHA256SUMS.json'
$manifest=Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
foreach($item in $manifest.PSObject.Properties) {
    $name=$item.Name
    if($name.Contains('\') -or $name.Contains(':') -or $name.StartsWith('/') -or ($name.Split('/') | Where-Object {$_ -in @('','..','.')})){throw 'Unsafe release manifest path'}
    $path=Join-Path $Directory $name
    $cursor=$path
    while($cursor -ne $Directory){if((Get-Item -LiteralPath $cursor -Force).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Linked release member'};$cursor=Split-Path $cursor -Parent}
    if((Get-FileHash -LiteralPath $path).Hash -ne $item.Value){throw "Release checksum mismatch: $name"}
}
foreach($file in Get-ChildItem -LiteralPath $Directory -Recurse -File) {
    $name=$file.FullName.Substring($Directory.Length+1).Replace('\','/')
    if($name -ne 'SHA256SUMS.json' -and !$manifest.PSObject.Properties[$name]){throw "Unmanifested release file: $name"}
}
foreach($name in @('Sonicanvas.exe','Sonicanvas.dll','sonicanvasd.exe','sonicanvasd.dll','sonicanvas-cli.exe','sonicanvas-cli.dll','sc-audio-win.exe','sc-midi-service.exe','sc-midi-service.dll')) {
    $signature=Get-AuthenticodeSignature -LiteralPath (Join-Path $Directory $name)
    if($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Thumbprint -ne $PublisherThumbprint -or !$signature.TimeStamperCertificate){throw "Timestamped publisher signature required: $name"}
}
& (Join-Path $Directory 'vbcable\Install-VBCable.ps1') -Action Verify
$evidenceData=Get-Content -LiteralPath $Evidence -Raw | ConvertFrom-Json
if($evidenceData.sourceCommit -ne $info.sourceCommit -or $evidenceData.manifestSha256 -ne (Get-FileHash -LiteralPath $manifestPath).Hash){throw 'Acceptance evidence belongs to different package bytes'}
foreach($test in @('windows10_22h2_install','windows10_application_capture','windows10_driver_audio','windows11_install','windows11_application_capture','windows11_secureboot_hvci_driver_audio','multi_client_audio','sleep_resume','upgrade_preserves_endpoints','uninstall_restores_audio','existing_vbcable_reuse','vbcable_cancel_and_reboot','takeover_cable_conflict')) {
    $record=$evidenceData.tests.$test
    if($record.passed -ne $true -or !$record.evidenceUrl -or $record.evidenceSha256 -notmatch '^[a-fA-F0-9]{64}$'){throw "Missing release acceptance evidence: $test"}
}
@{passed=$true;sourceCommit=$info.sourceCommit;manifestSha256=(Get-FileHash $manifestPath).Hash;virtualAudioProvider='vb-cable'} | ConvertTo-Json
