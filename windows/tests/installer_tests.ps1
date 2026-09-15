$ErrorActionPreference='Stop'
$script=Join-Path $PSScriptRoot '..\installer\Install-Sonicanvas.ps1'
$test=Join-Path ([IO.Path]::GetTempPath()) ('sonicanvas-install-test-'+[Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $test | Out-Null
try {
    $source=Join-Path $test 'package';$target=Join-Path $test 'installed'
    New-Item -ItemType Directory -Path $source | Out-Null
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot '..\installer') -Destination (Join-Path $source 'installer') -Recurse
    foreach($name in @('Sonicanvas.exe','sonicanvasd.exe','sc-audio-win.exe','sonicanvas-cli.exe')) {[IO.File]::WriteAllText((Join-Path $source $name),'fixture; never executed')}
    function Package([string]$version) {
        @{version=$version;architecture='x64';sourceCommit=('a'*40);sourceDirty=$false} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $source 'BUILD-INFO.json')
        $hashes=@{}
        Get-ChildItem -LiteralPath $source -Recurse -File | Where-Object Name -ne 'SHA256SUMS.json' | ForEach-Object {$hashes[$_.FullName.Substring($source.Length+1).Replace('\','/')]=(Get-FileHash -LiteralPath $_.FullName).Hash}
        $hashes | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $source 'SHA256SUMS.json')
    }
    Package 'test.1'
    $null=& $script -Source $source -Root $target -NoShortcuts
    Package 'test.2'
    $null=& $script -Source $source -Root $target -NoShortcuts
    $state=Get-Content -LiteralPath (Join-Path $target 'current.json') -Raw | ConvertFrom-Json
    if(!$state.version.StartsWith('test.2') -or !$state.previous.StartsWith('test.1')) {throw 'upgrade pointer mismatch'}
    $null=& $script -Action Rollback -Root $target -NoShortcuts
    if(!(Get-Content -LiteralPath (Join-Path $target 'current.json') -Raw | ConvertFrom-Json).version.StartsWith('test.1')) {throw 'rollback failed'}
    [IO.File]::WriteAllText((Join-Path $source 'Sonicanvas.exe'),'tampered')
    $rejected=$false;try {$null=& $script -Source $source -Root $target -NoShortcuts} catch {$rejected=$true}
    if(!$rejected) {throw 'tampered package accepted'}
    [IO.File]::WriteAllText((Join-Path $target 'user-added.txt'),'keep me')
    $null=& $script -Action Uninstall -Root $target -NoShortcuts
    if([IO.File]::ReadAllText((Join-Path $target 'user-added.txt')) -ne 'keep me') {throw 'uninstall lost user file'}
    $rejected=$false;try {$null=& $script -Action Uninstall -Root $test -NoShortcuts} catch {$rejected=$true}
    if(!$rejected) {throw 'unowned directory accepted'}
    'PASS installer: verified copy, update, rollback, tamper refusal, owned uninstall and user file preservation'
} finally {Remove-Item -LiteralPath $test -Recurse -Force}
