param(
    [ValidateSet('Debug','Release')][string]$Configuration='Release'
)
$ErrorActionPreference='Stop'
$root=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$build=Join-Path $root "build\wdk\x64\$Configuration"
$package=Join-Path $root 'build\windows-driver-test\driver'
$kit=Join-Path $root 'windows\driver\packages\Microsoft.Windows.WDK.x64.10.0.26100.6584\c'
$sdk=Join-Path $root 'windows\driver\packages\Microsoft.Windows.SDK.CPP.10.0.26100.6584\c'
$signTool=Join-Path $sdk 'bin\10.0.26100.0\x64\signtool.exe'
$inf2cat=Join-Path $kit 'bin\10.0.26100.0\x86\Inf2Cat.exe'
foreach($file in @("$build\SonicanvasAudio.sys","$build\audio-obj\SonicanvasAudio.inf",$signTool,$inf2cat)) {
    if(!(Test-Path $file -PathType Leaf)) { throw "Required build/tool file missing: $file" }
}
if(Test-Path $package) {
    if(!(Test-Path "$package\.sonicanvas-driver-package")) { throw "Refusing unmarked output: $package" }
    Remove-Item $package -Recurse -Force
}
New-Item -ItemType Directory -Path $package -Force | Out-Null
Set-Content "$package\.sonicanvas-driver-package" 'Generated test package'
Copy-Item "$build\SonicanvasAudio.sys" $package
Copy-Item "$build\audio-obj\SonicanvasAudio.inf" $package
# This certificate signs ONLY a test package. Its private key never leaves the
# build machine and is deleted after signing. It is not a Microsoft signature.
$cert=New-SelfSignedCertificate -Type CodeSigningCert -Subject 'CN=Sonicanvas Driver TEST ONLY' -CertStoreLocation Cert:\CurrentUser\My -KeyAlgorithm RSA -KeyLength 2048 -HashAlgorithm SHA256 -NotAfter (Get-Date).AddMonths(2)
try {
    & $signTool sign /fd SHA256 /s My /sha1 $cert.Thumbprint "$package\SonicanvasAudio.sys"
    if($LASTEXITCODE -ne 0) { throw 'Driver image test signing failed' }
    & $inf2cat "/driver:$package" /os:10_VB_X64,10_CO_X64,10_NI_X64,10_GE_X64 /uselocaltime
    if($LASTEXITCODE -ne 0) { throw 'INF/catalog validation failed' }
    & $signTool sign /fd SHA256 /s My /sha1 $cert.Thumbprint "$package\SonicanvasAudio.cat"
    if($LASTEXITCODE -ne 0) { throw 'Catalog test signing failed' }
    Export-Certificate -Cert $cert -FilePath "$package\SonicanvasDriverTest.cer" | Out-Null
    $info=[ordered]@{
        sourceCommit=(& git -C $root rev-parse HEAD)
        version='0.5.0.0';minimumBuild=19045;minChannels=1;maxChannels=64;maxCards=16;signing='Self-signed TEST ONLY';certificateThumbprint=$cert.Thumbprint
        certificateExpires=$cert.NotAfter.ToUniversalTime().ToString('o')
        wdk='10.0.26100.6584';sdk='10.0.26100.6584'
        hardwareValidated=$false;driverVerifierValidated=$false;hvciValidated=$false
        bootPolicyChanged=$false;externalCableDependency=$false
    }
    $info | ConvertTo-Json | Set-Content "$package\DRIVER-BUILD-INFO.json" -Encoding UTF8
    Copy-Item (Join-Path $root 'windows\driver\WINDOWS-DRIVER-TEST.md') "$package\WINDOWS-DRIVER-TEST.txt"
    Copy-Item (Join-Path $root 'LICENSE') "$package\LICENSE.txt"
    $hashes=[ordered]@{}
    Get-ChildItem $package -File | Sort-Object Name | ForEach-Object { $hashes[$_.Name]=(Get-FileHash $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant() }
    $hashes | ConvertTo-Json | Set-Content "$package\SHA256SUMS.json" -Encoding UTF8
    Write-Host "Created TEST-SIGNED driver package: $package"
} finally {
    Remove-Item "Cert:\CurrentUser\My\$($cert.Thumbprint)" -DeleteKey
}
