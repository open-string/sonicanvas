# SPDX-License-Identifier: MIT
[CmdletBinding()]
param([ValidateSet('Install','Maintain','Verify')][string]$Action='Install')
$env:PSModulePath=[IO.Path]::Combine($PSHOME,'Modules')
$ErrorActionPreference='Stop'
# Hash is deliberately compiled into this verifier, not trusted from an adjacent manifest.
$expected='b950e39f01af1d04ea623c8f6d8eb9b6ea5c477c637295fabf20631c85116bfb'
$archive=Join-Path $PSScriptRoot 'VBCABLE_Driver_Pack45.zip'
if((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $expected){throw 'VB-CABLE official package checksum mismatch'}
$stage=Join-Path ([IO.Path]::GetTempPath()) ('sonicanvas-vbcable-'+[Guid]::NewGuid().ToString('N'))
try {
    New-Item -ItemType Directory -Path $stage | Out-Null
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory($archive,$stage)
    $setup=Join-Path $stage 'VBCABLE_Setup_x64.exe'
    $signature=Get-AuthenticodeSignature -LiteralPath $setup
    if($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'CN=BUREL VINCENT Entrepreneur individuel(?:,|$)'){throw 'VB-Audio installer signature is not trusted'}
    foreach($name in @('vbaudio_cable64_win10.cat','vbaudio_cable64_win10.sys')) {
        $sig=Get-AuthenticodeSignature -LiteralPath (Join-Path $stage $name)
        if($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation(?:,|$)'){throw "Microsoft driver signature is not trusted: $name"}
    }
    if($Action -eq 'Verify'){@{verified=$true;sha256=$expected;publisher=$signature.SignerCertificate.Subject} | ConvertTo-Json;return}
    $present=@(Get-CimInstance Win32_PnPEntity -Filter "Service='VBAudioVACMME'" -ErrorAction Stop)
    if($Action -eq 'Install' -and $present.Count -gt 0){@{reused=$true;installerOpened=$false;rebootRequired=$false} | ConvertTo-Json;return}
    # Use the vendor's visible, signed installer; never guess undocumented silent
    # flags, replace its branding, import certificates, or modify boot policy.
    $process=Start-Process -FilePath $setup -WorkingDirectory $stage -Verb RunAs -PassThru -Wait
    # A vendor UI can be cancelled. Opening it is NOT evidence of installation.
    $present=@(Get-CimInstance Win32_PnPEntity -Filter "Service='VBAudioVACMME'" -ErrorAction Stop)
    @{installerOpened=$true;devicePresent=($present.Count -gt 0);vendorExitCode=$process.ExitCode;rebootRequired=($present.Count -gt 0);message='Follow the VB-Audio installer result. Restart Windows after installing or removing VB-CABLE.'} | ConvertTo-Json
} finally {
    if(Test-Path -LiteralPath $stage){Remove-Item -LiteralPath $stage -Recurse -Force}
}
