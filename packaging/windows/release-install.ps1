# SPDX-License-Identifier: MIT
param([Parameter(Mandatory=$true)][string]$Source)
$env:PSModulePath=[IO.Path]::Combine($PSHOME,'Modules')
$ErrorActionPreference='Stop'
$logRoot=Join-Path $Source 'installer'
Start-Transcript -Path (Join-Path $logRoot 'install.log') -Append | Out-Null
function Has-WebView {
    foreach($view in @([Microsoft.Win32.RegistryView]::Registry32,[Microsoft.Win32.RegistryView]::Registry64)) {
        $base=[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine,$view)
        try {$key=$base.OpenSubKey('Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}');if($key){try {if([version]$key.GetValue('pv') -gt [version]'0.0.0.0'){return $true}} finally {$key.Dispose()}}} finally {$base.Dispose()}
    }
    return $false
}
function Has-VC([version]$Required) {
    foreach($name in @('msvcp140.dll','vcruntime140.dll','vcruntime140_1.dll')) {
        $path=Join-Path ([Environment]::GetFolderPath('System')) $name
        if(!(Test-Path -LiteralPath $path)){return $false}
        $v=(Get-Item -LiteralPath $path).VersionInfo
        if([version]::new($v.FileMajorPart,$v.FileMinorPart,$v.FileBuildPart,$v.FilePrivatePart) -lt $Required){return $false}
    }
    return $true
}
try {
    $prerequisites=Join-Path $Source 'installer\prerequisites'
    $metadata=Get-Content -LiteralPath (Join-Path $prerequisites 'prerequisites.json') -Raw | ConvertFrom-Json
    $reboot=$false
    foreach($name in @('vc_redist.x64.exe','webview-bootstrapper.exe')) {
        if($name -eq 'vc_redist.x64.exe' -and (Has-VC ([version]$metadata.$name.minimumDllVersion))){continue}
        if($name -eq 'webview-bootstrapper.exe' -and (Has-WebView)){continue}
        $file=Join-Path $prerequisites $name;$signature=Get-AuthenticodeSignature -LiteralPath $file
        if((Get-FileHash $file).Hash -ne $metadata.$name.sha256 -or $signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation'){throw 'Runtime package verification failed'}
        # Official installers detect an existing suitable runtime. Everything runs
        # under the single setup elevation; the desktop app launches unelevated.
        $arguments=if($name -eq 'vc_redist.x64.exe'){@('/install','/quiet','/norestart')}else{@('/silent','/install')}
        $process=Start-Process $file -ArgumentList $arguments -Wait -PassThru
        if($process.ExitCode -eq 3010){$reboot=$true}
        elseif($process.ExitCode -ne 0 -and !($name -eq 'vc_redist.x64.exe' -and $process.ExitCode -eq 1638)){throw "Runtime installation failed: $name ($($process.ExitCode))"}
    }
    if(!$reboot -and (!(Has-WebView) -or !(Has-VC ([version]$metadata.'vc_redist.x64.exe'.minimumDllVersion)))){throw 'Required runtime is still missing after installation'}
    $result=& (Join-Path $Source 'installer\Install-DeviceManager.ps1') -Source $Source | Out-String | ConvertFrom-Json
    if(!$result.installed -or !$result.service.running){throw 'Device manager did not start'}
    if($result.rebootRequired -or $reboot){exit 3010}
} catch {Write-Host ($_ | Out-String);exit 1} finally {Stop-Transcript | Out-Null}
