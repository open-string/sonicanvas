# SPDX-License-Identifier: MIT
$ErrorActionPreference='Stop'
if([IO.File]::ReadAllText((Join-Path $PSScriptRoot '.sonicanvas-install')) -ne 'org.sonicanvas.windows-preview.install.v1') { throw 'Invalid installation marker' }
$current=Get-Content -LiteralPath (Join-Path $PSScriptRoot 'current.json') -Raw | ConvertFrom-Json
if($current.version -notmatch '^[A-Za-z0-9._-]+$') {throw 'Invalid installed version'}
$directory=Join-Path $PSScriptRoot ('versions\'+$current.version)
Start-Process -FilePath (Join-Path $directory 'Sonicanvas.exe') -WorkingDirectory $directory
