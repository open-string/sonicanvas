; SPDX-License-Identifier: MIT
; Only build.ps1 -Channel Release may produce a distributable from this recipe.
#include "generated.iss"
[Setup]
AppId=SonicanvasWindows
AppName=Sonicanvas
AppVersion={#AppVersion}
AppPublisher=Sonicanvas
DefaultDirName={autopf}\Sonicanvas\Studio
DisableDirPage=yes
PrivilegesRequired=admin
ArchitecturesAllowed=x64os
ArchitecturesInstallIn64BitMode=x64os
MinVersion=10.0.19045
WizardStyle=modern
LicenseFile={#LicensePath}
OutputDir={#OutputPath}
OutputBaseFilename=Sonicanvas-Setup-x64
Compression=lzma2/fast
SolidCompression=yes
SetupLogging=yes
CloseApplications=yes
RestartApplications=no
UninstallDisplayIcon={app}\Sonicanvas.exe
SetupMutex=SonicanvasWindowsInstaller
[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"
Name: "chinesesimplified"; MessagesFile: "ChineseSimplified.isl"
[Files]
Source: "{#ReleasePayload}\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion
Source: "release-install.ps1"; DestDir: "{app}\installer"; Flags: ignoreversion
Source: "{#PrerequisitePath}\*"; DestDir: "{app}\installer\prerequisites"; Flags: ignoreversion
[Icons]
Name: "{commonprograms}\Sonicanvas"; Filename: "{app}\Sonicanvas.exe"
[Run]
Filename: "{app}\Sonicanvas.exe"; Description: "Launch Sonicanvas"; Flags: postinstall nowait skipifsilent runasoriginaluser; Check: AudioReady
[Code]
var
  DriverReady: Boolean;
  RebootNeeded: Boolean;
function AudioReady: Boolean;
begin Result := DriverReady and not RebootNeeded; end;
function NeedRestart: Boolean;
begin Result := RebootNeeded; end;
procedure CurStepChanged(CurStep: TSetupStep);
var Code: Integer; Args: String;
begin
  if CurStep = ssPostInstall then begin
    Args := '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File ' + AddQuotes(ExpandConstant('{app}\installer\release-install.ps1')) + ' -Source ' + AddQuotes(ExpandConstant('{app}'));
    if not Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'), Args, '', SW_HIDE, ewWaitUntilTerminated, Code) then
      RaiseException('Unable to start audio installation: ' + SysErrorMessage(Code));
    if (Code <> 0) and (Code <> 3010) then
      RaiseException('Audio installation failed. Retry setup to repair. Log: ' + ExpandConstant('{app}\installer\install.log'));
    DriverReady := True; RebootNeeded := Code = 3010;
  end;
end;
function InitializeUninstall: Boolean;
var Code: Integer; Args: String;
begin
  Args := '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File ' + AddQuotes(ExpandConstant('{app}\installer\Install-DeviceManager.ps1')) + ' -Action Remove';
  Result := Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'), Args, '', SW_HIDE, ewWaitUntilTerminated, Code);
  Result := Result and (Code = 0);
  if not Result then MsgBox('Close audio applications and retry uninstall. Device cleanup did not finish; application files were kept.', mbError, MB_OK);
end;
