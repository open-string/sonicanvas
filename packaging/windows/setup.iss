; SPDX-License-Identifier: MIT
#include "generated.iss"

[Setup]
AppId=SonicanvasWindowsPreviewBootstrap
AppName=Sonicanvas Windows Preview
AppVersion={#AppVersion}
AppPublisher=Sonicanvas
DefaultDirName={code:GetInstallRoot}
PrivilegesRequired=lowest
ArchitecturesAllowed=x64os
ArchitecturesInstallIn64BitMode=x64os
MinVersion=10.0.19045
WizardStyle=modern
DisableWelcomePage=no
DisableProgramGroupPage=yes
DisableDirPage=no
Uninstallable=no
; Keep {app} bound to the selected destination. With no, Inno maps it to {win}.
; PrepareToInstall runs before Inno creates the directory; our script owns it.
CreateAppDir=yes
LicenseFile={#LicensePath}
OutputDir={#OutputPath}
OutputBaseFilename={#SetupBaseName}
Compression=lzma2/fast
SolidCompression=no
SetupLogging=yes
ExtraDiskSpaceRequired=1100000000
SetupMutex=SonicanvasWindowsPreviewInstaller

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"
Name: "chinesesimplified"; MessagesFile: "ChineseSimplified.isl"

[CustomMessages]
english.Details=Install Sonicanvas, its .NET runtime, and Start menu shortcuts.%nMissing WebView2 downloads from Microsoft and needs internet access. Missing Visual C++ runtime may request administrator approval.%nVB-CABLE by VB-Audio, from www.vb-cable.com. VB-CABLE is a donationware, all participations are welcome. The final page offers its official installer; administrator access and a restart are required. Existing VB-CABLE is reused. Configurations and recordings are kept during updates and uninstall.
chinesesimplified.Details=安装 Sonicanvas、.NET 运行时和开始菜单入口。%n缺少 WebView2 时会从微软联网安装；缺少 Visual C++ 运行库时可能请求管理员权限。%nVB-CABLE 由 VB-Audio 提供，来源：www.vb-cable.com。VB-CABLE is a donationware, all participations are welcome.%n完成页可打开官方安装器，需要管理员权限并在安装后重启。已有 VB-CABLE 将复用。升级与卸载保留配置和录音。
english.Working=Checking dependencies and installing Sonicanvas. This can take several minutes...
chinesesimplified.Working=正在检查依赖并安装 Sonicanvas，首次安装运行库可能需要几分钟…
english.Failed=Installation did not finish. Details:
chinesesimplified.Failed=安装未完成，详情：
english.VBCable=Open the official VB-CABLE installer (VB-Audio donationware; restart after installation)
chinesesimplified.VBCable=打开 VB-CABLE 官方安装器（VB-Audio 捐赠软件；安装后请重启 Windows）
english.Launch=Launch Sonicanvas
chinesesimplified.Launch=启动 Sonicanvas

[Files]
Source: "{#PayloadPath}"; DestName: "payload.zip"; Flags: dontcopy nocompression
Source: "install.ps1"; Flags: dontcopy
Source: "manage.ps1"; Flags: dontcopy
Source: "{#PrerequisitePath}\*"; Flags: dontcopy nocompression

[Icons]
Name: "{userprograms}\Sonicanvas Windows Preview"; Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File ""{app}\Start-Sonicanvas.ps1"""; WorkingDir: "{app}"; IconFilename: "{app}\versions\{#InstallVersion}\Sonicanvas.exe"

[Run]
Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\versions\{#InstallVersion}\vbcable\Install-VBCable.ps1"" -Action Install"; Description: "{cm:VBCable}"; Flags: postinstall skipifsilent runhidden
Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File ""{app}\Start-Sonicanvas.ps1"""; Description: "{cm:Launch}"; Flags: postinstall nowait skipifsilent

[Code]
var
  Installed: Boolean;
  RebootNeeded: Boolean;

function GetInstallRoot(Param: String): String;
var
  Candidate: String;
  Marker: AnsiString;
begin
  Result := ExpandConstant('{localappdata}\Programs\SonicanvasPreview');
  if RegQueryStringValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Uninstall\SonicanvasWindowsPreview', 'InstallLocation', Candidate) then
    if LoadStringFromFile(AddBackslash(Candidate) + '.sonicanvas-install', Marker) then
      if Marker = 'org.sonicanvas.windows-preview.install.v1' then
        Result := Candidate;
end;

procedure InitializeWizard;
begin
  WizardForm.WelcomeLabel2.AutoSize := False;
  WizardForm.WelcomeLabel2.WordWrap := True;
  WizardForm.WelcomeLabel2.Width := WizardForm.WelcomeLabel1.Width;
  WizardForm.WelcomeLabel2.Height := ScaleY(220);
  WizardForm.WelcomeLabel2.Caption := CustomMessage('Details');
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Code: Integer;
  Detail: AnsiString;
  Args: String;
begin
  Result := '';
  if Installed then exit;
  WizardForm.PreparingLabel.Caption := CustomMessage('Working');
  ExtractTemporaryFile('install.ps1');
  ExtractTemporaryFile('manage.ps1');
  ExtractTemporaryFile('payload.zip');
  ExtractTemporaryFile('webview-bootstrapper.exe');
  ExtractTemporaryFile('vc_redist.x64.exe');
  ExtractTemporaryFile('prerequisites.json');
  Args := '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File ' + AddQuotes(ExpandConstant('{tmp}\install.ps1')) +
    ' -Archive ' + AddQuotes(ExpandConstant('{tmp}\payload.zip')) + ' -Root ' + AddQuotes(RemoveBackslashUnlessRoot(ExpandConstant('{app}'))) +
    ' -ExpectedHash {#PayloadSha256} -Prerequisites ' + AddQuotes(ExpandConstant('{tmp}'));
  if not Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'), Args, '', SW_HIDE, ewWaitUntilTerminated, Code) then
    Result := SysErrorMessage(Code)
  else if (Code <> 0) and (Code <> 3010) then begin
    if LoadStringFromFile(ExpandConstant('{tmp}\install-error.txt'), Detail) then
      Result := CustomMessage('Failed') + #13#10 + Utf8Decode(Detail)
    else Result := CustomMessage('Failed') + ' ' + IntToStr(Code);
  end else begin
    Installed := True;
    RebootNeeded := Code = 3010;
  end;
end;

function NeedRestart: Boolean;
begin
  Result := RebootNeeded;
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  Link: String;
begin
  if CurStep = ssPostInstall then begin
    Link := ExpandConstant('{userprograms}\Sonicanvas Windows Preview.lnk');
    RegWriteStringValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Uninstall\SonicanvasWindowsPreview', 'ShortcutSha256', GetSHA256OfFile(Link));
  end;
end;
