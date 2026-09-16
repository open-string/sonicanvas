# SPDX-License-Identifier: MIT
[CmdletBinding()]
param(
    [ValidateSet('Install','Remove')][string]$Action='Install',
    [string]$Source,
    [switch]$AllowTestSignedDriver
)
$ErrorActionPreference='Stop'
$identity=[Security.Principal.WindowsIdentity]::GetCurrent()
if(!([Security.Principal.WindowsPrincipal]::new($identity)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {throw 'Device installation requires administrator authorization'}
$parent=Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Sonicanvas'
$root=Join-Path $parent 'DeviceManager'
$owner='org.sonicanvas.device-manager.v1'
$admins=[Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
$system=[Security.Principal.SecurityIdentifier]::new('S-1-5-18')
$users=[Security.Principal.SecurityIdentifier]::new('S-1-5-32-545')
# A device change must not silently interrupt another running Sonicanvas graph.
if(Get-Process -Name Sonicanvas,sonicanvasd,sc-audio-win -ErrorAction SilentlyContinue){throw 'Quit all Sonicanvas instances from the tray before installing or removing the shared driver'}
function Assert-Protected([string]$Path) {
    if((Get-Item -LiteralPath $Path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint){throw "Linked manager path: $Path"}
    $acl=Get-Acl -LiteralPath $Path
    if($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin @($admins.Value,$system.Value)){throw "Untrusted manager owner: $Path"}
    foreach($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
        if($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin @($admins.Value,$system.Value) -and ([int]$rule.FileSystemRights -band 0x000d0156)){throw "Writable manager path: $Path"}
    }
}
function New-Protected([string]$Path) {
    if(Test-Path -LiteralPath $Path){Assert-Protected $Path;return}
    $acl=[Security.AccessControl.DirectorySecurity]::new();$acl.SetAccessRuleProtection($true,$false);$acl.SetOwner($admins)
    foreach($sid in @($admins,$system)) {$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))}
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($users,'ReadAndExecute','ContainerInherit,ObjectInherit','None','Allow'))
    [IO.Directory]::CreateDirectory($Path,$acl) | Out-Null
    Assert-Protected $Path
}
function Invoke-Manager([string]$Executable,[string[]]$Arguments) {
    $output=& $Executable @Arguments
    if($LASTEXITCODE -ne 0){throw "Device manager operation failed: $($Arguments[0])"}
    return ($output | Out-String | ConvertFrom-Json)
}
function Assert-Owned([string]$Path) {
    Assert-Protected $Path
    if([IO.File]::ReadAllText((Join-Path $Path '.sonicanvas-manager')) -ne $owner){throw 'Unowned device manager directory'}
    foreach($entry in Get-ChildItem -LiteralPath $Path -Recurse -Force){Assert-Protected $entry.FullName}
}
if($Action -eq 'Remove') {
    if(!(Test-Path -LiteralPath $root)){return}
    Assert-Protected $parent;Assert-Owned $root
    $helper=Join-Path $root 'sc-driver-setup.exe'
    $state=Get-Content -LiteralPath (Join-Path $root 'installed.json') -Raw | ConvertFrom-Json
    $null=Invoke-Manager $helper @('service-remove')
    foreach($device in @(Invoke-Manager $helper @('list'))){$null=Invoke-Manager $helper @('remove','--instance',$device.instanceId)}
    $published=[IO.Path]::GetFileName($state.publishedInf)
    if($published -match '^oem[0-9]+\.inf$') {
        & "$env:SystemRoot\System32\pnputil.exe" /delete-driver $published
        if($LASTEXITCODE -notin @(0,3010)){throw 'Device package could not be removed; manager files were preserved for retry'}
    }
    Remove-Item -LiteralPath $root -Recurse -Force
    return
}
if(!$Source){throw 'Source application folder required'}
$Source=[IO.Path]::GetFullPath($Source)
$driver=Join-Path $Source 'driver';$helper=Join-Path $Source 'sc-driver-setup.exe'
$info=Get-Content -LiteralPath (Join-Path $driver 'DRIVER-BUILD-INFO.json') -Raw | ConvertFrom-Json
foreach($file in @($helper,(Join-Path $driver 'SonicanvasAudio.sys'),(Join-Path $driver 'SonicanvasAudio.cat'))) {
    if((Get-Item -LiteralPath $file).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Linked device package refused'}
    if(!$AllowTestSignedDriver) {
        $signature=Get-AuthenticodeSignature -LiteralPath $file
        if($signature.Status -ne 'Valid'){throw "Release signature required: $file"}
        if($file -ne $helper -and $signature.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation'){throw 'Microsoft-signed driver required for automatic installation'}
    }
}
if(!$AllowTestSignedDriver -and $info.signing -ne 'Microsoft WHCP'){throw 'Release driver approval required; test-signed packages cannot be automatically installed'}
if($AllowTestSignedDriver -and $info.signing -ne 'Self-signed TEST ONLY'){throw 'Explicit test mode requires a marked test driver package'}
New-Protected $parent
if(Test-Path -LiteralPath $root){Assert-Owned $root}
$stage=Join-Path $parent ('.manager-stage-'+[Guid]::NewGuid().ToString('N'))
$backup=Join-Path $parent ('.manager-backup-'+[Guid]::NewGuid().ToString('N'))
$replaced=$false;$started=$false
try {
    New-Protected $stage
    [IO.File]::WriteAllText((Join-Path $stage '.sonicanvas-manager'),$owner)
    Copy-Item -LiteralPath $helper -Destination $stage
    New-Protected (Join-Path $stage 'driver')
    # Never copy executable scripts, links, private keys or arbitrary adjacent files.
    foreach($name in @('SonicanvasAudio.sys','SonicanvasAudio.inf','SonicanvasAudio.cat','DRIVER-BUILD-INFO.json')) {
        $file=Join-Path $driver $name
        if((Get-Item -LiteralPath $file).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Linked driver package refused'}
        Copy-Item -LiteralPath $file -Destination (Join-Path $stage 'driver')
    }
    foreach($entry in Get-ChildItem -LiteralPath $stage -Recurse -Force) {$acl=Get-Acl -LiteralPath $entry.FullName;$acl.SetOwner($admins);Set-Acl -LiteralPath $entry.FullName -AclObject $acl}
    Assert-Owned $stage
    if(Test-Path -LiteralPath $root) {
        $null=Invoke-Manager (Join-Path $root 'sc-driver-setup.exe') @('service-remove')
        [IO.Directory]::Move($root,$backup);$replaced=$true
    }
    [IO.Directory]::Move($stage,$root)
    $installedHelper=Join-Path $root 'sc-driver-setup.exe'
    # Installation uses Windows signature validation; it never edits certificates
    # or boot/security policy, including in explicit developer test mode.
    $installed=Invoke-Manager $installedHelper @('install','--inf',(Join-Path $root 'driver\SonicanvasAudio.inf'))
    $installed | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $root 'installed.json') -Encoding UTF8
    $record=Join-Path $root 'installed.json';$acl=Get-Acl -LiteralPath $record;$acl.SetOwner($admins);Set-Acl -LiteralPath $record -AclObject $acl
    if(!$installed.rebootRequired -and @($installed.devices | Where-Object {!$_.started -or $_.problemCode -ne 0}).Count){throw 'Driver installed but devices did not start; check device diagnostics'}
    $manager=Invoke-Manager $installedHelper @('service-install');$started=$true
    if($replaced){Assert-Owned $backup;Remove-Item -LiteralPath $backup -Recurse -Force}
    @{installed=$true;rebootRequired=[bool]$installed.rebootRequired;service=$manager;testDriver=[bool]$AllowTestSignedDriver} | ConvertTo-Json -Depth 6
} catch {
    # Preserve a failed package for diagnosis and restore the previous manager.
    # Driver Store rollback is deliberately not guessed from an unrelated INF.
    if(Test-Path -LiteralPath (Join-Path $root 'sc-driver-setup.exe')) {
        try {$null=Invoke-Manager (Join-Path $root 'sc-driver-setup.exe') @('service-remove')} catch {Write-Warning $_}
    }
    if($replaced -and (Test-Path -LiteralPath $backup)) {
        if(Test-Path -LiteralPath $root){[IO.Directory]::Move($root,$stage)}
        [IO.Directory]::Move($backup,$root)
        try {$null=Invoke-Manager (Join-Path $root 'sc-driver-setup.exe') @('service-install')} catch {Write-Warning $_}
    }
    throw
} finally {
    if(Test-Path -LiteralPath $stage){Assert-Owned $stage;Remove-Item -LiteralPath $stage -Recurse -Force}
}
