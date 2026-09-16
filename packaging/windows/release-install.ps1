# SPDX-License-Identifier: MIT
param([Parameter(Mandatory=$true)][string]$Source)
$env:PSModulePath=[IO.Path]::Combine($PSHOME,'Modules')
$ErrorActionPreference='Stop'
$logRoot=Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) 'Sonicanvas'
New-Item -ItemType Directory -Force -Path $logRoot | Out-Null
Start-Transcript -Path (Join-Path $logRoot 'install.log') -Append | Out-Null
try {
    $prerequisites=Join-Path $Source 'installer\prerequisites'
    $metadata=Get-Content -LiteralPath (Join-Path $prerequisites 'prerequisites.json') -Raw | ConvertFrom-Json
    $reboot=$false
    foreach($name in @('vc_redist.x64.exe','webview-bootstrapper.exe')) {
        $file=Join-Path $prerequisites $name;$signature=Get-AuthenticodeSignature -LiteralPath $file
        if((Get-FileHash $file).Hash -ne $metadata.$name.sha256 -or $signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation'){throw 'Runtime package verification failed'}
        # Official installers detect an existing suitable runtime. Everything runs
        # under the single setup elevation; the desktop app launches unelevated.
        $arguments=if($name -eq 'vc_redist.x64.exe'){@('/install','/quiet','/norestart')}else{@('/silent','/install')}
        $process=Start-Process $file -ArgumentList $arguments -Wait -PassThru
        if($process.ExitCode -eq 3010){$reboot=$true}
        elseif($process.ExitCode -ne 0 -and !($name -eq 'vc_redist.x64.exe' -and $process.ExitCode -eq 1638)){throw "Runtime installation failed: $name ($($process.ExitCode))"}
    }
    $result=& (Join-Path $Source 'installer\Install-DeviceManager.ps1') -Source $Source | Out-String | ConvertFrom-Json
    if(!$result.installed -or !$result.service.running){throw 'Device manager did not start'}
    if($result.rebootRequired -or $reboot){exit 3010}
} catch {Write-Host ($_ | Out-String);exit 1} finally {Stop-Transcript | Out-Null}
