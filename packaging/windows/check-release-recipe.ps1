# SPDX-License-Identifier: MIT
# Syntax/build check only. This unsigned fixture is deleted and never uploaded.
param([Parameter(Mandatory=$true)][string]$Archive,[string]$Output='build/windows-installer')
$ErrorActionPreference='Stop'
$Output=[IO.Path]::GetFullPath($Output)
$work=Join-Path $Output ('release-recipe-check-'+[Guid]::NewGuid().ToString('N'))
try {
    New-Item -ItemType Directory -Path $work | Out-Null
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory([IO.Path]::GetFullPath($Archive),(Join-Path $work 'payload'))
    Copy-Item -Path (Join-Path $Output 'source\*') -Destination $work
    $include=Join-Path $work 'generated.iss'
    $text=[IO.File]::ReadAllText($include)
    $payload=Join-Path $work 'payload\sonicanvas-windows-x64'
    $text=$text.Replace('#define ReleasePayload ""',('#define ReleasePayload "'+$payload+'"'))
    [IO.File]::WriteAllText($include,$text,[Text.UTF8Encoding]::new($true))
    & (Join-Path $Output 'tools\inno\ISCC.exe') ("/O"+$work) '/FRECIPE-TEST-NOT-FOR-DISTRIBUTION' (Join-Path $work 'release.iss')
    if($LASTEXITCODE -ne 0){throw 'Release installer recipe compilation failed'}
    'PASS release installer recipe compiles; not a signature or real-driver acceptance test'
} finally {if(Test-Path -LiteralPath $work){Remove-Item -LiteralPath $work -Recurse -Force}}
