[Setup]
AppId=Sonicanvas.Rust.Desktop
AppName=Sonicanvas
AppVersion={#AppVersion}
AppPublisher=Sonicanvas contributors
AppPublisherURL=https://github.com/open-string/Sonicanvas
DefaultDirName={localappdata}\Programs\Sonicanvas
DefaultGroupName=Sonicanvas
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.19045
OutputDir={#OutputDir}
OutputBaseFilename={#SetupName}
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
UninstallDisplayIcon={app}\Sonicanvas.exe
SetupIconFile=..\..\windows\shell-rs\icons\icon.ico
CloseApplications=yes
RestartApplications=no
LicenseFile={#SourceDir}\LICENSE

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Bootstrapper}"; DestName: "MicrosoftEdgeWebview2Setup.exe"; Flags: dontcopy

[Icons]
Name: "{autoprograms}\Sonicanvas"; Filename: "{app}\Sonicanvas.exe"
Name: "{autodesktop}\Sonicanvas"; Filename: "{app}\Sonicanvas.exe"; Tasks: desktopicon

[Tasks]
Name: desktopicon; Description: "Create a desktop shortcut"; Flags: unchecked

[Run]
Filename: "{app}\Sonicanvas.exe"; Description: "Launch Sonicanvas"; Flags: nowait postinstall skipifsilent

[Code]
function HasWebView2: Boolean;
var
  Version: String;
  Key: String;
begin
  Key := 'SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';
  Result := (RegQueryStringValue(HKLM32, Key, 'pv', Version) and (Version <> '') and (Version <> '0.0.0.0'))
    or (RegQueryStringValue(HKCU32, Key, 'pv', Version) and (Version <> '') and (Version <> '0.0.0.0'));
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  ExitCode: Integer;
begin
  Result := '';
  if not HasWebView2 then begin
    ExtractTemporaryFile('MicrosoftEdgeWebview2Setup.exe');
    if not Exec(ExpandConstant('{tmp}\MicrosoftEdgeWebview2Setup.exe'), '/silent /install', '', SW_HIDE, ewWaitUntilTerminated, ExitCode) then
      Result := 'Could not start Microsoft WebView2 setup. Please install WebView2 and try again.'
    else if not HasWebView2 then
      Result := 'Microsoft WebView2 is required. Connect to the internet, install the WebView2 Evergreen Runtime, and try again.';
  end;
end;
