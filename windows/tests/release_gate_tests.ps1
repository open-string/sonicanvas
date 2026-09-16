# SPDX-License-Identifier: MIT
param([Parameter(Mandatory=$true)][string]$Helper)
$ErrorActionPreference='Stop'
$gate=Join-Path $PSScriptRoot '..\..\packaging\windows\assert-release.ps1'
$root=Join-Path ([IO.Path]::GetTempPath()) ('sonicanvas-release-gate-'+[Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path (Join-Path $root 'driver') -Force | Out-Null
function Reject([string]$Expected) {
    $message=''
    try {& $gate -Directory $root -SignTool 'not-invoked.exe' -Evidence 'not-invoked.json' -PublisherThumbprint ('A'*40)} catch {$message=$_.Exception.Message}
    if($message -notlike "*$Expected*"){throw "Expected rejection '$Expected', received '$message'"}
}
function Manifest {
    $hashes=@{}
    Get-ChildItem $root -Recurse -File | Where-Object Name -ne 'SHA256SUMS.json' | ForEach-Object {$hashes[$_.FullName.Substring($root.Length+1).Replace('\','/')]=(Get-FileHash $_.FullName).Hash}
    $hashes | ConvertTo-Json | Set-Content (Join-Path $root 'SHA256SUMS.json')
}
try {
    @{sourceCommit=('a'*40);sourceDirty=$false;architecture='x64'} | ConvertTo-Json | Set-Content (Join-Path $root 'BUILD-INFO.json')
    @{sourceCommit=('a'*40);signing='Self-signed TEST ONLY'} | ConvertTo-Json | Set-Content (Join-Path $root 'driver\DRIVER-BUILD-INFO.json')
    Reject 'Matching Microsoft WHCP driver required'
    @{sourceCommit=('a'*40);signing='Microsoft WHCP';submissionId='fixture-not-a-real-submission'} | ConvertTo-Json | Set-Content (Join-Path $root 'driver\DRIVER-BUILD-INFO.json')
    Copy-Item -LiteralPath $Helper -Destination (Join-Path $root 'Sonicanvas.exe')
    Manifest
    Set-Content (Join-Path $root 'unmanifested.txt') 'not in manifest';Reject 'Unmanifested release file';Remove-Item (Join-Path $root 'unmanifested.txt')
    Set-Content (Join-Path $root 'test.cer') 'test';Reject 'development trust certificates';Remove-Item (Join-Path $root 'test.cer')
    Add-Content (Join-Path $root 'Sonicanvas.exe') 'tampered';Reject 'Release checksum mismatch'
    Copy-Item -LiteralPath $Helper -Destination (Join-Path $root 'Sonicanvas.exe') -Force;Manifest
    Reject 'Timestamped publisher signature required'
    'PASS release gate: test driver, extra files, development certificate, changed bytes and unsigned app all rejected'
} finally {Remove-Item -LiteralPath $root -Recurse -Force}
