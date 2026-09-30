# SPDX-License-Identifier: MIT
# Exercises the real SCM service and pipe, without loading a kernel driver.
param([Parameter(Mandatory=$true)][string]$Helper)
$ErrorActionPreference='Stop'
$parent=Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Sonicanvas'
$root=Join-Path $parent 'DeviceManager'
if(Test-Path -LiteralPath $parent){throw 'Isolated device manager test requires an unused Program Files\Sonicanvas directory'}
$admins=[Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
$testUser=$null;$clientDir=$null
function Secure-Directory([string]$path) {
    $acl=[Security.AccessControl.DirectorySecurity]::new();$acl.SetAccessRuleProtection($true,$false);$acl.SetOwner($admins)
    foreach($sid in @('S-1-5-18','S-1-5-32-544')){$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($sid),'FullControl','ContainerInherit,ObjectInherit','None','Allow'))}
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-5-32-545'),'ReadAndExecute','ContainerInherit,ObjectInherit','None','Allow'))
    [IO.Directory]::CreateDirectory($path,$acl) | Out-Null
}
try {
    python -c "import subprocess,sys; r=subprocess.run([sys.argv[1],'service-install'],capture_output=True); assert r.returncode != 0 and b'Program Files' in r.stderr, (r.stdout,r.stderr)" $Helper
    if($LASTEXITCODE -ne 0){throw 'Unprotected service installation was accepted or failed unexpectedly'}
    Secure-Directory $parent;Secure-Directory $root;Secure-Directory (Join-Path $root 'driver')
    Copy-Item -LiteralPath $Helper -Destination $root
    # Empty files are only path/ACL fixtures. No install/create/repair command is
    # issued: a service-control test is not evidence of kernel driver acceptance.
    foreach($name in @('SonicanvasAudio.sys','SonicanvasAudio.cat','SonicanvasAudio.inf')){Set-Content -LiteralPath (Join-Path $root ('driver\'+$name)) 'not a driver; never installed'}
    foreach($file in Get-ChildItem -LiteralPath $root -Recurse -File){$acl=Get-Acl $file.FullName;$acl.SetOwner($admins);Set-Acl $file.FullName $acl}
    $installed=Join-Path $root 'sc-driver-setup.exe'
    $service=& $installed service-install | ConvertFrom-Json
    if($LASTEXITCODE -ne 0 -or !$service.running){throw 'Service startup failed'}
    python (Join-Path $PSScriptRoot 'device_manager_pipe.py') $installed
    if($LASTEXITCODE -ne 0){throw 'Pipe protocol test failed'}
    # A real non-administrator logon can use the installed device service, but
    # cannot change SCM registration. Credentials stay in memory on this CI host.
    $testUser='sc'+[Guid]::NewGuid().ToString('N').Substring(0,12)
    $password=ConvertTo-SecureString ('Sc!'+[Guid]::NewGuid().ToString('N')) -AsPlainText -Force
    New-LocalUser -Name $testUser -Password $password -AccountNeverExpires | Out-Null
    Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $testUser
    $clientDir=Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) ('SonicanvasClientTest-'+[Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $clientDir | Out-Null
    $acl=Get-Acl $clientDir;$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-5-32-545'),'Modify','ContainerInherit,ObjectInherit','None','Allow'));Set-Acl $clientDir $acl
    function Invoke-StandardUser([string]$Arguments,[string]$InputText='') {
        # Keep the Process handle through exit. Start-Process -Credential can
        # return a detached Process whose ExitCode is null on PowerShell 5.
        $start=[Diagnostics.ProcessStartInfo]::new($installed,$Arguments)
        $start.UseShellExecute=$false;$start.WorkingDirectory=$clientDir
        $start.UserName=$testUser;$start.Domain=$env:COMPUTERNAME;$start.Password=$password
        $start.RedirectStandardInput=$true;$start.RedirectStandardOutput=$true;$start.RedirectStandardError=$true
        $process=[Diagnostics.Process]::new();$process.StartInfo=$start
        try {
            if(!$process.Start()){throw 'Standard-user process did not start'}
            $null=$process.Handle
            $output=$process.StandardOutput.ReadToEndAsync();$errorOutput=$process.StandardError.ReadToEndAsync()
            $process.StandardInput.Write($InputText);$process.StandardInput.Close()
            if(!$process.WaitForExit(15000)){$process.Kill();throw 'Standard-user operation timed out'}
            return @{exitCode=$process.ExitCode;stdout=$output.Result;stderr=$errorOutput.Result}
        } finally {$process.Dispose()}
    }
    $client=Invoke-StandardUser 'broker' '{"action":"list"}'
    if($client.exitCode -ne 0){throw ('Standard-user RPC failed: '+($client | ConvertTo-Json -Compress))}
    $null=$client.stdout | ConvertFrom-Json
    $denied=Invoke-StandardUser 'service-remove'
    if($denied.exitCode -eq 0){throw 'Standard user removed the privileged service'}
    'PASS standard user can list devices but cannot remove the system service'
    $null=& $installed service-remove
    if($LASTEXITCODE -ne 0){throw 'Service cleanup failed'}
    $absent=& $installed service-status | ConvertFrom-Json
    if($absent.installed){throw 'Service registration survived removal'}
    # Release installation must reject this unsigned payload before any staging.
    @{signing='Self-signed TEST ONLY'} | ConvertTo-Json | Set-Content (Join-Path $root 'driver\DRIVER-BUILD-INFO.json')
    $rejected=$false
    try {& (Join-Path $PSScriptRoot '..\installer\Install-DeviceManager.ps1') -Source $root} catch {$rejected=$true}
    if(!$rejected){throw 'Automatic release driver install accepted unsigned test payload'}
    'PASS SCM service lifecycle, RPC boundary, client identity, recovery and unsigned release rejection; no kernel driver installed'
} finally {
    if(Test-Path (Join-Path $root 'sc-driver-setup.exe')){& (Join-Path $root 'sc-driver-setup.exe') service-remove | Out-Null}
    if(Test-Path -LiteralPath $parent){Remove-Item -LiteralPath $parent -Recurse -Force}
    if($testUser){Remove-LocalUser -Name $testUser -ErrorAction SilentlyContinue}
    if($clientDir -and (Test-Path -LiteralPath $clientDir)){Remove-Item -LiteralPath $clientDir -Recurse -Force}
}
