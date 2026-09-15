# SPDX-License-Identifier: MIT
[CmdletBinding()]
param(
    [ValidateSet('Install','Rollback','Uninstall','Verify')][string]$Action='Install',
    [string]$Source=(Split-Path $PSScriptRoot -Parent),
    [string]$Root=(Join-Path $env:LOCALAPPDATA 'Programs\SonicanvasPreview'),
    [switch]$NoShortcuts
)
$ErrorActionPreference='Stop'
$Root=[IO.Path]::GetFullPath($Root)
$owner='org.sonicanvas.windows-preview.install.v1'
$marker=Join-Path $Root '.sonicanvas-install'
$current=Join-Path $Root 'current.json'
function Assert-Owned {
    if (!(Test-Path -LiteralPath $marker) -or [IO.File]::ReadAllText($marker) -ne $owner) { throw "Refusing an unowned installation: $Root" }
    if ((Get-Item -LiteralPath $Root).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Installation root cannot be a junction or symlink' }
}
function Assert-Package([string]$Directory) {
    $manifest=Get-Content -LiteralPath (Join-Path $Directory 'SHA256SUMS.json') -Raw | ConvertFrom-Json
    foreach($item in $manifest.PSObject.Properties) {
        $relative=$item.Name
        if($relative.Contains('\') -or $relative.Contains(':') -or $relative.StartsWith('/') -or ($relative.Split('/') | Where-Object { $_ -in @('','..','.') })) { throw "Invalid manifest path: $relative" }
        $path=Join-Path $Directory $relative
        $cursor=$path
        while($cursor -ne $Directory) {
            if(!(Test-Path -LiteralPath $cursor) -or ((Get-Item -LiteralPath $cursor).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "Missing or linked package path: $relative" }
            $cursor=Split-Path $cursor -Parent
        }
        if((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $item.Value) { throw "Package checksum mismatch: $relative" }
    }
    $info=Get-Content -LiteralPath (Join-Path $Directory 'BUILD-INFO.json') -Raw | ConvertFrom-Json
    if($info.architecture -ne 'x64' -or $info.sourceCommit -notmatch '^[a-f0-9]{40}$' -or $info.version -notmatch '^[A-Za-z0-9._-]+$' -or $info.sourceDirty) { throw 'Invalid or uncommitted package provenance' }
    foreach($file in @('Sonicanvas.exe','sonicanvasd.exe','sc-audio-win.exe','sonicanvas-cli.exe')) {
        if(!$manifest.PSObject.Properties[$file]) { throw "Required binary not covered by manifest: $file" }
    }
    return $info
}
function Write-Current($value) {
    $temp=$current+'.'+[Guid]::NewGuid().ToString('N')+'.tmp'
    [IO.File]::WriteAllText($temp,($value | ConvertTo-Json))
    if(Test-Path -LiteralPath $current) {
        $backup=$temp+'.backup'
        try { [IO.File]::Replace($temp,$current,$backup) } finally { if(Test-Path -LiteralPath $backup) {Remove-Item -LiteralPath $backup -Force} }
    } else { [IO.File]::Move($temp,$current) }
}
if($Action -eq 'Verify') { $info=Assert-Package ([IO.Path]::GetFullPath($Source)); @{ok=$true;version=$info.version} | ConvertTo-Json;return }
# Updating an active version is safe because each version has its own directory.
# User configuration, recordings and drivers have separate lifetimes.
if($Action -eq 'Install') {
    $Source=[IO.Path]::GetFullPath($Source)
    $info=Assert-Package $Source
    if(Test-Path -LiteralPath $Root) { Assert-Owned } else { New-Item -ItemType Directory -Path $Root | Out-Null;[IO.File]::WriteAllText($marker,$owner) }
    $versions=Join-Path $Root 'versions';New-Item -ItemType Directory -Force -Path $versions | Out-Null
    $version=$info.version+'-'+$info.sourceCommit.Substring(0,12)
    $destination=Join-Path $versions $version
    if(!(Test-Path -LiteralPath $destination)) {
        $stage=Join-Path $versions ('.staging-'+[Guid]::NewGuid().ToString('N'))
        try {
            New-Item -ItemType Directory -Path $stage | Out-Null
            # Copy only manifest-covered files, never adjacent user data.
            $manifest=Get-Content -LiteralPath (Join-Path $Source 'SHA256SUMS.json') -Raw | ConvertFrom-Json
            foreach($name in @($manifest.PSObject.Properties.Name)+@('SHA256SUMS.json')) {
                $target=Join-Path $stage $name;New-Item -ItemType Directory -Force -Path (Split-Path $target -Parent) | Out-Null
                Copy-Item -LiteralPath (Join-Path $Source $name) -Destination $target
            }
            $null=Assert-Package $stage
            [IO.Directory]::Move($stage,$destination)
        } finally { if(Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force } }
    } else { $null=Assert-Package $destination }
    $previous=$null
    if(Test-Path -LiteralPath $current) { $previous=(Get-Content -LiteralPath $current -Raw | ConvertFrom-Json).version }
    Copy-Item -LiteralPath (Join-Path $Source 'installer\Start-Sonicanvas.ps1') -Destination (Join-Path $Root 'Start-Sonicanvas.ps1') -Force
    Copy-Item -LiteralPath (Join-Path $Source 'installer\Install-Sonicanvas.ps1') -Destination (Join-Path $Root 'Install-Sonicanvas.ps1') -Force
    if($previous -ne $version) { Write-Current @{version=$version;previous=$previous} }
    if(!$NoShortcuts) {
        $link=Join-Path ([Environment]::GetFolderPath('Programs')) 'Sonicanvas Windows Preview.lnk'
        $shell=New-Object -ComObject WScript.Shell;$shortcut=$shell.CreateShortcut($link)
        $shortcut.TargetPath=Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
        $shortcut.Arguments='-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "'+(Join-Path $Root 'Start-Sonicanvas.ps1')+'"'
        $shortcut.IconLocation=(Join-Path $destination 'Sonicanvas.exe');$shortcut.Save()
        $reg='HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\SonicanvasWindowsPreview'
        New-Item -Path $reg -Force | Out-Null
        $properties=@{DisplayName='Sonicanvas Windows Preview';DisplayVersion=$info.version;Publisher='Sonicanvas';InstallLocation=$Root;UninstallString='powershell.exe -NoProfile -ExecutionPolicy Bypass -File "'+(Join-Path $Root 'Install-Sonicanvas.ps1')+'" -Action Uninstall -Root "'+$Root+'"'}
        foreach($key in $properties.Keys) { New-ItemProperty -Path $reg -Name $key -Value $properties[$key] -Force | Out-Null }
    }
    @{ok=$true;version=$version;previous=$previous;root=$Root;driverInstalled=$false} | ConvertTo-Json;return
}
Assert-Owned
if($Action -eq 'Rollback') {
    $state=Get-Content -LiteralPath $current -Raw | ConvertFrom-Json
    if(!$state.previous -or $state.previous -notmatch '^[A-Za-z0-9._-]+$') { throw 'No previous installed version is available' }
    $null=Assert-Package (Join-Path $Root ('versions\'+$state.previous))
    Write-Current @{version=$state.previous;previous=$state.version}
    @{ok=$true;version=$state.previous;appliesOnNextStart=$true} | ConvertTo-Json;return
}
# Refuse removal while one of this installation's executables is running.
foreach($process in Get-Process -ErrorAction SilentlyContinue) {
    try { $path=$process.Path } catch {continue}
    if($path -and $path.StartsWith($Root+[IO.Path]::DirectorySeparatorChar,[StringComparison]::OrdinalIgnoreCase)) { throw 'Quit Sonicanvas from its tray menu before uninstalling' }
}
foreach($entry in Get-ChildItem -LiteralPath $Root -Recurse -Force) {
    if($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Refusing to uninstall an installation containing a link or junction' }
}
if(!$NoShortcuts) {
    $link=Join-Path ([Environment]::GetFolderPath('Programs')) 'Sonicanvas Windows Preview.lnk'
    if(Test-Path -LiteralPath $link) {
        $shell=New-Object -ComObject WScript.Shell
        if($shell.CreateShortcut($link).Arguments.Contains((Join-Path $Root 'Start-Sonicanvas.ps1'))) { Remove-Item -LiteralPath $link }
    }
    $reg='HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\SonicanvasWindowsPreview'
    if((Get-ItemProperty -Path $reg -ErrorAction SilentlyContinue).InstallLocation -eq $Root) { Remove-Item -LiteralPath $reg -Recurse }
}
# Remove only package-owned files. Preserve any user-added file in the install tree.
foreach($versionDir in Get-ChildItem -LiteralPath (Join-Path $Root 'versions') -Directory) {
    $null=Assert-Package $versionDir.FullName
    $manifest=Get-Content -LiteralPath (Join-Path $versionDir.FullName 'SHA256SUMS.json') -Raw | ConvertFrom-Json
    foreach($name in @($manifest.PSObject.Properties.Name)+@('SHA256SUMS.json')) {Remove-Item -LiteralPath (Join-Path $versionDir.FullName $name) -Force}
}
foreach($name in @('current.json','Start-Sonicanvas.ps1','Install-Sonicanvas.ps1','.sonicanvas-install')) {Remove-Item -LiteralPath (Join-Path $Root $name) -Force -ErrorAction SilentlyContinue}
Get-ChildItem -LiteralPath $Root -Directory -Recurse | Sort-Object {$_.FullName.Length} -Descending | ForEach-Object {if(!(Get-ChildItem -LiteralPath $_.FullName -Force)) {Remove-Item -LiteralPath $_.FullName}}
if(!(Get-ChildItem -LiteralPath $Root -Force)) {Remove-Item -LiteralPath $Root}
@{ok=$true;userDataPreserved=$true;driverUnchanged=$true} | ConvertTo-Json
