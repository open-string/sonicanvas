# SPDX-License-Identifier: MIT
[CmdletBinding()]
param(
    [ValidateSet('Install','Rollback','Uninstall','Verify')][string]$Action='Install',
    [string]$Source,
    [string]$Root,
    [switch]$NoShortcuts
)
$env:PSModulePath=[IO.Path]::Combine($PSHOME,'Modules')
$ErrorActionPreference='Stop'
# Resolve script-relative defaults in the body. Windows PowerShell 5 can expose
# an empty PSScriptRoot while evaluating parameter defaults under -File.
if(!$Root) {$Root=$PSScriptRoot}
$Root=[IO.Path]::GetFullPath($Root)
if([IO.File]::ReadAllText((Join-Path $Root '.sonicanvas-install')) -ne 'org.sonicanvas.windows-preview.install.v1') {throw 'Invalid installation marker'}
if(!$Source) {
    $state=Get-Content -LiteralPath (Join-Path $Root 'current.json') -Raw | ConvertFrom-Json
    if($state.version -notmatch '^[A-Za-z0-9._-]+$') {throw 'Invalid installed version'}
    $Source=Join-Path $Root ('versions\'+$state.version)
}
$engine=Join-Path $Source 'installer\Install-Sonicanvas.ps1'
& $engine -Action $Action -Source $Source -Root $Root -NoShortcuts:$NoShortcuts
