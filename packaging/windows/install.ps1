# SPDX-License-Identifier: MIT
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$Archive,
    [Parameter(Mandatory=$true)][string]$Root,
    [Parameter(Mandatory=$true)][string]$ExpectedHash,
    [Parameter(Mandatory=$true)][string]$Prerequisites
)
# This is a dedicated Windows PowerShell 5 process. A launcher such as pwsh 7
# can pass its own module directories, which hide the Windows Get-FileHash.
# Use this host's system modules for installation, without changing user settings.
$env:PSModulePath=[IO.Path]::Combine($PSHOME,'Modules')
$ErrorActionPreference='Stop'
$reboot=$false
$stage=$null
$logDir=Join-Path $env:LOCALAPPDATA 'Sonicanvas.WindowsPreview\logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$logFile=Join-Path $logDir ('install-'+[Guid]::NewGuid().ToString('N')+'.log')
Start-Transcript -Path $logFile | Out-Null
function Has-WebView {
    foreach($hive in @([Microsoft.Win32.RegistryHive]::LocalMachine,[Microsoft.Win32.RegistryHive]::CurrentUser)) {
        foreach($view in @([Microsoft.Win32.RegistryView]::Registry32,[Microsoft.Win32.RegistryView]::Registry64)) {
            $base=[Microsoft.Win32.RegistryKey]::OpenBaseKey($hive,$view)
            try {
                $key=$base.OpenSubKey('Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}')
                if($key) {try {$version=[version]$key.GetValue('pv');if($version -gt [version]'0.0.0.0') {return $true}} finally {$key.Dispose()}}
            } finally {$base.Dispose()}
        }
    }
    return $false
}
function Has-VC([version]$Required) {
    # Check the actual x64 DLLs. A stale registry entry alone is insufficient.
    foreach($name in @('msvcp140.dll','vcruntime140.dll','vcruntime140_1.dll')) {
        $file=Join-Path ([Environment]::GetFolderPath('System')) $name
        if(!(Test-Path -LiteralPath $file)) {return $false}
        $v=(Get-Item -LiteralPath $file).VersionInfo
        $actual=[version]::new($v.FileMajorPart,$v.FileMinorPart,$v.FileBuildPart,$v.FilePrivatePart)
        if($actual -lt $Required) {return $false}
    }
    return $true
}
function Microsoft-Installer([string]$Name,[string[]]$Arguments,[bool]$Elevate) {
    $file=Join-Path $Prerequisites $Name
    $item=$metadata.$Name
    if(!$item -or (Get-FileHash -LiteralPath $file).Hash -ne $item.sha256) {throw "Dependency checksum mismatch: $Name"}
    $signature=Get-AuthenticodeSignature -LiteralPath $file
    if($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation') {throw "Microsoft signature verification failed: $Name"}
    $options=@{FilePath=$file;ArgumentList=$Arguments;PassThru=$true;Wait=$true}
    if($Elevate) {$options.Verb='RunAs'}
    $process=Start-Process @options
    if($process.ExitCode -eq 3010) {$script:reboot=$true}
    elseif($process.ExitCode -ne 0) {throw "$Name returned $($process.ExitCode). See $logFile"}
}
try {
    $Root=[IO.Path]::GetFullPath($Root).TrimEnd('\')
    if(!(Split-Path $Root -Parent)) {throw 'Choose an application directory, not a drive root'}
    if(Test-Path -LiteralPath $Root) {
        $marker=Join-Path $Root '.sonicanvas-install'
        if(!(Test-Path -LiteralPath $marker) -or [IO.File]::ReadAllText($marker) -ne 'org.sonicanvas.windows-preview.install.v1') {throw "Refusing an unowned installation directory: $Root"}
        if((Get-Item -LiteralPath $Root).Attributes -band [IO.FileAttributes]::ReparsePoint) {throw 'Installation root cannot be a junction'}
    }
    if((Get-FileHash -LiteralPath $Archive).Hash -ne $ExpectedHash) {throw 'Application archive checksum mismatch'}
    $metadata=Get-Content -LiteralPath (Join-Path $Prerequisites 'prerequisites.json') -Raw | ConvertFrom-Json
    if(!(Has-WebView)) {
        Write-Host 'Installing Microsoft WebView2 Runtime...'
        Microsoft-Installer 'webview-bootstrapper.exe' @('/silent','/install') $false
        if(!(Has-WebView)) {throw 'WebView2 is still unavailable after installation. Check the internet connection and retry.'}
    }
    $vcVersion=[version]$metadata.'vc_redist.x64.exe'.minimumDllVersion
    if(!(Has-VC $vcVersion)) {
        Write-Host "Installing Microsoft Visual C++ x64 runtime $vcVersion..."
        Microsoft-Installer 'vc_redist.x64.exe' @('/install','/quiet','/norestart') $true
        if(!(Has-VC $vcVersion) -and !$reboot) {throw 'Visual C++ runtime is still unavailable after installation'}
    }
    $stage=Join-Path ([IO.Path]::GetTempPath()) ('sonicanvas-setup-'+[Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $stage | Out-Null
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory($Archive,$stage)
    $source=Join-Path $stage 'sonicanvas-windows-x64'
    & (Join-Path $source 'installer\Install-Sonicanvas.ps1') -Source $source -Root $Root
    # The versioned engine stays byte-for-byte intact. This root-level adapter
    # supplies its required arguments for Windows PowerShell 5 and custom paths.
    Copy-Item -LiteralPath (Join-Path $Prerequisites 'manage.ps1') -Destination (Join-Path $Root 'Install-Sonicanvas.ps1') -Force
    $result=@{installed=$true;root=$Root;webView2=(Has-WebView);visualCpp=(Has-VC $vcVersion);rebootRequired=$reboot;driverInstalled=$false;archiveSha256=$ExpectedHash} | ConvertTo-Json
    $result | Set-Content -LiteralPath (Join-Path $Prerequisites 'install-result.json')
    Write-Host $result
} catch {
    ($_ | Out-String) | Write-Host
    [IO.File]::WriteAllText((Join-Path $Prerequisites 'install-error.txt'),($_.Exception.Message+"`r`nLog: "+$logFile))
    exit 1
} finally {
    if($stage -and (Test-Path -LiteralPath $stage)) {Remove-Item -LiteralPath $stage -Recurse -Force}
    Stop-Transcript | Out-Null
}
if($reboot) {exit 3010}
