# SPDX-License-Identifier: MIT
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Archive,[string]$Output='build/windows-installer',
    [string]$SourceFile,[ValidateSet('Preview','Release')][string]$Channel='Preview',
    [string]$SignTool,[string]$Evidence,[string]$PublisherThumbprint,
    [string]$TimestampUrl='http://timestamp.digicert.com')
$ErrorActionPreference='Stop'
$repo=Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
if(!$SourceFile){$SourceFile=Join-Path $PSScriptRoot 'source.json'}
$source=Get-Content -LiteralPath $SourceFile -Raw | ConvertFrom-Json
$Archive=[IO.Path]::GetFullPath($Archive)
if((Get-FileHash -LiteralPath $Archive).Hash -ne $source.sha256) {throw 'Application archive differs from the pinned source manifest'}
$Output=[IO.Path]::GetFullPath($Output)
$work=Join-Path $Output 'source';$dependencies=Join-Path $Output 'dependencies';$toolsDir=Join-Path $Output 'tools'
foreach($dir in @($Output,$work,$dependencies,$toolsDir)) {New-Item -ItemType Directory -Force -Path $dir | Out-Null}
$releasePayload=''
if($Channel -eq 'Release') {
    if(!$SignTool -or !$Evidence -or !$PublisherThumbprint){throw 'Release requires SignTool, exact-package acceptance evidence and publisher certificate identity'}
    $releaseRoot=Join-Path $Output ('release-payload-'+[Guid]::NewGuid().ToString('N'))
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory($Archive,$releaseRoot)
    $releasePayload=Join-Path $releaseRoot 'sonicanvas-windows-x64'
    & (Join-Path $PSScriptRoot 'assert-release.ps1') -Directory $releasePayload -SignTool $SignTool -Evidence $Evidence -PublisherThumbprint $PublisherThumbprint
    $candidate=Get-Content -LiteralPath (Join-Path $releasePayload 'BUILD-INFO.json') -Raw | ConvertFrom-Json
    if($candidate.sourceCommit -ne $source.appCommit -or $candidate.version -ne $source.version -or $candidate.version -notmatch '^[0-9]+\.[0-9]+\.[0-9]+$'){throw 'Release installer identity does not match its payload'}
}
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
foreach($name in @('setup.iss','release.iss','release-install.ps1','install.ps1','manage.ps1','ChineseSimplified.isl','Inno-Setup-LICENSE.txt')) {Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination $work -Force}
# PowerShell 5 and Inno Setup must both decode Chinese strings as UTF-8.
$utf8=[Text.UTF8Encoding]::new($true)
foreach($name in @('setup.iss','release.iss','release-install.ps1','install.ps1','manage.ps1','ChineseSimplified.isl')) {
    $file=Join-Path $work $name;[IO.File]::WriteAllText($file,[IO.File]::ReadAllText($file),$utf8)
}
$setupBaseName=if($Channel -eq 'Release'){'Sonicanvas-Setup-x64'}elseif($source.setupBaseName){$source.setupBaseName}else{'Sonicanvas-Windows-Preview-5-Setup-x64'}
if($setupBaseName -notmatch '^[A-Za-z0-9.-]+$'){throw 'Invalid installer filename'}
@"
#define AppVersion "$($source.version)"
#define InstallVersion "$($source.version)-$($source.appCommit.Substring(0,12))"
#define PayloadPath "$Archive"
#define PayloadSha256 "$($source.sha256)"
#define PrerequisitePath "$dependencies"
#define OutputPath "$Output"
#define LicensePath "$(Join-Path $repo 'LICENSE')"
#define SetupBaseName "$setupBaseName"
#define ReleasePayload "$releasePayload"
"@ | Set-Content -LiteralPath (Join-Path $work 'generated.iss') -Encoding UTF8
$recipe=if($Channel -eq 'Release'){'release.iss'}else{'setup.iss'}
& $compiler (Join-Path $work $recipe)
if($LASTEXITCODE -ne 0) {throw "Installer compilation failed: $LASTEXITCODE"}
$exe=Join-Path $Output ($setupBaseName+'.exe')
if($Channel -eq 'Release') {
    $pending=Join-Path $Output 'Sonicanvas-Setup-signing-pending.exe';Move-Item -LiteralPath $exe -Destination $pending -Force
    try {
        & $SignTool sign /fd SHA256 /s My /sha1 $PublisherThumbprint /tr $TimestampUrl /td SHA256 $pending
        if($LASTEXITCODE -ne 0){throw 'Release installer signing failed'}
        $sig=Get-AuthenticodeSignature -LiteralPath $pending
        if($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Thumbprint -ne $PublisherThumbprint -or !$sig.TimeStamperCertificate){throw 'Release installer signature verification failed'}
        Move-Item -LiteralPath $pending -Destination $exe
    } finally {if(Test-Path -LiteralPath $pending){Remove-Item -LiteralPath $pending -Force}}
}
$hash=(Get-FileHash $exe).Hash.ToLower()
($hash+'  '+[IO.Path]::GetFileName($exe)) | Set-Content ($exe+'.sha256') -Encoding ASCII
@{installer=[IO.Path]::GetFileName($exe);bytes=(Get-Item $exe).Length;sha256=$hash;installerSourceCommit=(& git -C $repo rev-parse HEAD);payload=$source;dependencies=$metadata;minimumBuild=19045;channel=$Channel;codeSigned=($Channel -eq 'Release');driverAutomaticallyInstalled=$false;officialVBCableInstallerOffered=$true} |
    ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $Output 'SETUP-BUILD-INFO.json') -Encoding UTF8
Get-Content -LiteralPath (Join-Path $Output 'SETUP-BUILD-INFO.json')
