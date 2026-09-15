// SPDX-License-Identifier: MIT
using System.Runtime.InteropServices;
using System.Text;

namespace Sonicanvas.Shell;
internal sealed partial class StudioWindow
{
    private bool smokeAudioFileAccepted,smokeApplicationFileAccepted;
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] private static extern int GetWindowTextW(IntPtr window,StringBuilder text,int capacity);
    private System.Windows.Forms.Timer? DriveSmokeFileDialog(OpenFileDialog dialog,bool application)
    {
        if(smokeOutput is null)return null;
        // The real production dialog validates an existing file and raises FileOk.
        // Only the test supplies its filename and presses the native Enter key.
        dialog.FileName=application ? Path.Combine(AppContext.BaseDirectory,"sc-audio-win.exe") : Path.Combine(smokeOutput,"recorded.wav");
        dialog.FileOk+=(_,_)=> {if(application)smokeApplicationFileAccepted=true;else smokeAudioFileAccepted=true;};
        var timer=new System.Windows.Forms.Timer {Interval=300};int ticks=0;
        timer.Tick+=(_,_)=> {
            var title=new StringBuilder(256);GetWindowTextW(GetForegroundWindow(),title,title.Capacity);
            if(++ticks>30) {timer.Stop();if(title.ToString()==dialog.Title)SendKeys.SendWait("{ESC}");return;}
            if(title.ToString()==dialog.Title)SendKeys.SendWait("{ENTER}");
        };
        timer.Start();return timer;
    }
    private async Task SmokeFileDialogs()
    {
        await SmokeClick("[data-action='open-add']");
        await SmokeClick("[data-action='add-tab'][data-tab='plugin']");
        await SmokeClick("[data-action='add-plugin'][data-kind='player']");
        await SmokeClick("[data-action='player-file']");
        string expectedAudio=Path.Combine(smokeOutput!,"recorded.wav");
        await SmokeWait(async()=>smokeAudioFileAccepted && (await SmokeData("profiles"))?["profiles"]?[0]?["nodes"]?.AsArray().Any(n=>n?["kind"]?.GetValue<string>()=="player" && n["params"]?["file"]?.GetValue<string>()==expectedAudio)==true,"Native audio file dialog did not set the player path");
        await SmokeClick("[data-action='open-add']");
        await SmokeClick("[data-action='add-tab'][data-tab='app']");
        await SmokeClick("[data-action='app-pick']");
        string expectedApplication=Path.Combine(AppContext.BaseDirectory,"sc-audio-win.exe");
        await SmokeWait(async()=>smokeApplicationFileAccepted && (await SmokeData("profiles"))?["profiles"]?[0]?["nodes"]?.AsArray().Any(n=>n?["kind"]?.GetValue<string>()=="application" && n["ref"]?["executablePath"]?.GetValue<string>()==expectedApplication)==true,"Native application file dialog did not persist the executable identity");
    }
}
