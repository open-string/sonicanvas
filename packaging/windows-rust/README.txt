Sonicanvas - Windows x64

INSTALL: Run the Setup.exe. Requires Windows 10 22H2 (19045) or Windows 11.
The installer adds a Start menu shortcut and an uninstaller.
Microsoft WebView2 is installed if missing; that step requires internet access.

PORTABLE: Extract the entire Portable.zip to a writable folder and run
Sonicanvas.exe. Keep web/, sc-audio-win.exe and the other files together.
The portable build requires the Microsoft WebView2 Evergreen Runtime.

Virtual audio devices require an independently installed virtual cable such
as VB-CABLE (https://vb-audio.com/Cable/). No kernel driver is bundled or
installed by this package. Physical inputs, outputs and the audio engine
are included in the application.

This application and installer are not code signed. Windows may show an unknown-publisher prompt.
Build and installer checks do not constitute real audio-hardware acceptance.
Source commit and build details are recorded in BUILD-INFO.json.

Settings are stored in %LOCALAPPDATA%\Sonicanvas and retained on uninstall.
Source: https://github.com/open-string/Sonicanvas/tree/main
