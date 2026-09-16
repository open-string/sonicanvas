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
    $catalog=Join-Path $stage 'vbaudio_cable64_win10.cat'
    $sig=Get-AuthenticodeSignature -LiteralPath $catalog
    if($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation(?:,|$)'){throw 'Microsoft driver catalog signature is not trusted'}
    $image=Get-AuthenticodeSignature -LiteralPath (Join-Path $stage 'vbaudio_cable64_win10.sys')
    # This official SYS has a VB-Audio embedded signature. Microsoft's approval
    # covers it through the signed CAT, not necessarily its first PE signature.
    if($image.Status -ne 'Valid' -or $image.SignerCertificate.Subject -notmatch '(CN=BUREL VINCENT Entrepreneur individuel|O=Microsoft Corporation)(?:,|$)'){throw 'VB-CABLE driver image signature is not trusted'}
    if($Action -eq 'Verify') {
        $kit=Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin'
        $tool=Get-ChildItem -Path (Join-Path $kit '*\x64\signtool.exe') | Sort-Object FullName -Descending | Select-Object -First 1
        if(!$tool){throw 'Build verification requires the Windows SDK SignTool'}
        foreach($name in @('vbaudio_cable64_win10.sys','vbMmeCable64_win10.inf')) {
            & $tool.FullName verify /kp /c $catalog (Join-Path $stage $name) | Out-Host
            if($LASTEXITCODE -ne 0){throw "Microsoft kernel catalog membership verification failed: $name"}
        }
        @{verified=$true;sha256=$expected;publisher=$signature.SignerCertificate.Subject;driverImagePublisher=$image.SignerCertificate.Subject;catalogPublisher=$sig.SignerCertificate.Subject;kernelCatalogMembership=$true} | ConvertTo-Json
        return
    }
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
