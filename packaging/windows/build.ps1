# SPDX-License-Identifier: MIT
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Archive,[string]$Output='build/windows-installer')
$ErrorActionPreference='Stop'
$repo=Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
$source=Get-Content (Join-Path $PSScriptRoot 'source.json') -Raw | ConvertFrom-Json
$Archive=[IO.Path]::GetFullPath($Archive)
if((Get-FileHash -LiteralPath $Archive).Hash -ne $source.sha256) {throw 'Input must be the verified Preview 5 archive'}
$Output=[IO.Path]::GetFullPath($Output)
$work=Join-Path $Output 'source';$dependencies=Join-Path $Output 'dependencies';$toolsDir=Join-Path $Output 'tools'
foreach($dir in @($Output,$work,$dependencies,$toolsDir)) {New-Item -ItemType Directory -Force -Path $dir | Out-Null}
function Download([string]$Url,[string]$Path) {
    if(!(Test-Path -LiteralPath $Path)) {
        Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile ($Path+'.download') -TimeoutSec 240
        Move-Item -LiteralPath ($Path+'.download') -Destination $Path
    }
}
$innoInstaller=Join-Path $toolsDir 'innosetup-6.7.3.exe'
Download 'https://github.com/jrsoftware/issrc/releases/download/is-6_7_3/innosetup-6.7.3.exe' $innoInstaller
if((Get-FileHash $innoInstaller).Hash -ne $source.innoSha256) {throw 'Inno Setup checksum mismatch'}
$inno=Join-Path $toolsDir 'inno';$compiler=Join-Path $inno 'ISCC.exe'
if(!(Test-Path -LiteralPath $compiler)) {
    $p=Start-Process $innoInstaller -ArgumentList @('/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART','/CURRENTUSER',('/DIR="'+$inno+'"')) -PassThru -Wait
    if($p.ExitCode -ne 0) {throw "Inno Setup installation failed: $($p.ExitCode)"}
}
$urls=@{
    'webview-bootstrapper.exe'='https://go.microsoft.com/fwlink/p/?LinkId=2124703'
    'vc_redist.x64.exe'='https://aka.ms/vc14/vc_redist.x64.exe'
}
$metadata=@{}
foreach($name in $urls.Keys) {
    $file=Join-Path $dependencies $name;Download $urls[$name] $file
    $sig=Get-AuthenticodeSignature -LiteralPath $file
    if($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation') {throw "Untrusted Microsoft dependency: $name"}
    $v=(Get-Item $file).VersionInfo
    $metadata[$name]=@{url=$urls[$name];sha256=(Get-FileHash $file).Hash.ToLower();signer=$sig.SignerCertificate.Subject;fileVersion=$v.FileVersion}
    if($name -eq 'vc_redist.x64.exe') {$metadata[$name].minimumDllVersion=('{0}.{1}.{2}.{3}' -f $v.FileMajorPart,$v.FileMinorPart,$v.FileBuildPart,$v.FilePrivatePart)}
}
$metadata | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $dependencies 'prerequisites.json') -Encoding UTF8
foreach($name in @('setup.iss','install.ps1','manage.ps1','ChineseSimplified.isl','Inno-Setup-LICENSE.txt')) {Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination $work -Force}
# PowerShell 5 and Inno Setup must both decode Chinese strings as UTF-8.
$utf8=[Text.UTF8Encoding]::new($true)
foreach($name in @('setup.iss','install.ps1','manage.ps1','ChineseSimplified.isl')) {
    $file=Join-Path $work $name;[IO.File]::WriteAllText($file,[IO.File]::ReadAllText($file),$utf8)
}
@"
#define AppVersion "$($source.version)"
#define InstallVersion "$($source.version)-$($source.appCommit.Substring(0,12))"
#define PayloadPath "$Archive"
#define PayloadSha256 "$($source.sha256)"
#define PrerequisitePath "$dependencies"
#define OutputPath "$Output"
#define LicensePath "$(Join-Path $repo 'LICENSE')"
"@ | Set-Content -LiteralPath (Join-Path $work 'generated.iss') -Encoding UTF8
& $compiler (Join-Path $work 'setup.iss')
if($LASTEXITCODE -ne 0) {throw "Installer compilation failed: $LASTEXITCODE"}
$exe=Join-Path $Output 'Sonicanvas-Windows-Preview-5-Setup-x64.exe'
$hash=(Get-FileHash $exe).Hash.ToLower()
($hash+'  '+[IO.Path]::GetFileName($exe)) | Set-Content ($exe+'.sha256') -Encoding ASCII
@{installer=[IO.Path]::GetFileName($exe);bytes=(Get-Item $exe).Length;sha256=$hash;installerSourceCommit=(& git -C $repo rev-parse HEAD);payload=$source;dependencies=$metadata;codeSigned=$false;driverAutomaticallyInstalled=$false} |
    ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $Output 'SETUP-BUILD-INFO.json') -Encoding UTF8
Get-Content -LiteralPath (Join-Path $Output 'SETUP-BUILD-INFO.json')
