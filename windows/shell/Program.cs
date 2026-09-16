// SPDX-License-Identifier: MIT
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace Sonicanvas.Shell;
internal static class Program
{
    [STAThread]
    static int Main(string[] args)
    {
        string? smoke=args.Length==2 && args[0]=="--smoke-test" ? Path.GetFullPath(args[1]) : null;
        if(args.Length!=0 && smoke is null)return 2;
        ApplicationConfiguration.Initialize();
        using var singleton=new Mutex(true,smoke is null ? "Local\\Sonicanvas.WindowsPreview" : "Local\\Sonicanvas.Smoke."+Guid.NewGuid(),out bool created);
        if(!created) { MessageBox.Show("Sonicanvas Windows Preview 已在运行。","Sonicanvas");return 1; }
        Application.Run(new StudioWindow(smoke));
        return Environment.ExitCode;
    }
}
internal sealed partial class StudioWindow : Form
{
    private readonly WebView2 browser=new() { Dock=DockStyle.Fill };
    private readonly Label loading=new() { Dock=DockStyle.Fill,Text="正在启动 Sonicanvas…",TextAlign=ContentAlignment.MiddleCenter };
    private readonly HttpClient http=new() { Timeout=TimeSpan.FromSeconds(30) };
    private readonly string home=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"Sonicanvas.WindowsPreview");
    private readonly string? smokeOutput;
    private readonly string token=Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
    private Process? daemon;
    private Uri? origin;
    private bool closing,finished,driverRepairing;
    private StreamWriter? log;
    private readonly SemaphoreSlim logGate=new(1);
    public StudioWindow(string? smoke=null)
    {
        smokeOutput=smoke;
        if(smoke is not null)home=Path.Combine(smoke,"isolated-state");
        Text="Sonicanvas · Windows Preview";ClientSize=new Size(1280,800);MinimumSize=new Size(860,560);StartPosition=FormStartPosition.CenterScreen;
        Controls.Add(browser);Controls.Add(loading);
        var menu=new MenuStrip();
        var file=new ToolStripMenuItem("文件(&F)");
        Add(file,"新建配置","new-profile",Keys.Control|Keys.N);Add(file,"导入配置","import-profile");Add(file,"导出配置","export-profile");
        file.DropDownItems.Add(new ToolStripSeparator());file.DropDownItems.Add("隐藏到托盘",null,(_,_)=>HideToTray());file.DropDownItems.Add("退出",null,(_,_)=>Quit());
        var edit=new ToolStripMenuItem("编辑(&E)");Add(edit,"撤销","undo",Keys.Control|Keys.Z);Add(edit,"重做","redo",Keys.Control|Keys.Shift|Keys.Z);
        var view=new ToolStripMenuItem("视图(&V)");Add(view,"适配窗口","zoom-fit",Keys.Control|Keys.D1);Add(view,"快捷键","shortcuts");Add(view,"设置","settings");
        var help=new ToolStripMenuItem("帮助(&H)");help.DropDownItems.Add("保存诊断报告…",null,async(_,_)=>await SaveDiagnostics());
        help.DropDownItems.Add("检查 Windows 音频兼容性…",null,async(_,_)=>await CheckCompatibility());
        help.DropDownItems.Add("VB-CABLE 安装与维护…",null,async(_,_)=>await RepairDriver());
        help.DropDownItems.Add("测试说明",null,(_,_)=>OpenLocal(Path.Combine(AppContext.BaseDirectory,"WINDOWS-TEST-GUIDE.txt")));
        help.DropDownItems.Add("VB-CABLE 来源与许可",null,(_,_)=>OpenLocal(Path.Combine(AppContext.BaseDirectory,"vbcable","NOTICE.txt")));
        menu.Items.AddRange([file,edit,view,help]);MainMenuStrip=menu;Controls.Add(menu);
        InitializeDesktopLifecycle();
        Shown+=async(_,_)=>await Start();
        FormClosing+=async(_,e)=> {
            if(finished)return;e.Cancel=true;
            if(!quitRequested && smokeOutput is null && e.CloseReason==CloseReason.UserClosing && browser.CoreWebView2 is not null) {HideToTray();return;}
            if(closing)return;closing=true;DisposeDesktopLifecycle();await Stop();finished=true;Close();
        };
    }
    private void Add(ToolStripMenuItem parent,string label,string command,Keys shortcut=Keys.None)
    {
        var item=new ToolStripMenuItem(label) { ShortcutKeys=shortcut };
        item.Click+=async(_,_)=> { if(browser.CoreWebView2 is not null)await browser.ExecuteScriptAsync($"window.__shellCommand?.({JsonSerializer.Serialize(command)})"); };parent.DropDownItems.Add(item);
    }
    private async Task Start()
    {
        try
        {
            Directory.CreateDirectory(home);Directory.CreateDirectory(Path.Combine(home,"logs"));
            log=new StreamWriter(Path.Combine(home,"logs",$"shell-{DateTime.Now:yyyyMMdd-HHmmss}.log"),append:false,Encoding.UTF8) { AutoFlush=true };
            var listener=new TcpListener(IPAddress.Loopback,0);listener.Start();int port=((IPEndPoint)listener.LocalEndpoint).Port;listener.Stop();
            origin=new Uri($"http://127.0.0.1:{port}");
            var start=new ProcessStartInfo(Path.Combine(AppContext.BaseDirectory,"sonicanvasd.exe")) { UseShellExecute=false,CreateNoWindow=true,RedirectStandardOutput=true,RedirectStandardError=true,StandardOutputEncoding=Encoding.UTF8,StandardErrorEncoding=Encoding.UTF8,WorkingDirectory=AppContext.BaseDirectory };
            foreach(string value in new[] { "--home",home,"--web",Path.Combine(AppContext.BaseDirectory,"web"),"--native",Path.Combine(AppContext.BaseDirectory,"sc-audio-win.exe"),"--port",port.ToString() })start.ArgumentList.Add(value);
            start.Environment["SONICANVAS_SHUTDOWN_TOKEN"]=token;
            daemon=Process.Start(start) ?? throw new IOException("控制服务未能启动");
            _=Pump(daemon.StandardOutput);_=Pump(daemon.StandardError);
            bool ready=false;
            for(int i=0;i<150 && !closing;++i)
            {
                if(daemon.HasExited)throw new IOException("控制服务退出，请查看本地 logs 目录");
                try
                {
                    var health=JsonNode.Parse(await http.GetStringAsync(new Uri(origin,"/api/health")));
                    if(health?["data"]?["instanceId"]?.GetValue<string>()!=Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(token))))throw new InvalidOperationException("端口被其他服务占用");
                    ready=true;break;
                }
                catch(HttpRequestException) { await Task.Delay(100); }
            }
            if(closing)return;
            if(!ready)throw new IOException("等待控制服务超时");
            var environment=await CoreWebView2Environment.CreateAsync(null,Path.Combine(home,"WebView2"));
            await browser.EnsureCoreWebView2Async(environment);
            browser.CoreWebView2.Settings.AreDefaultContextMenusEnabled=false;
            browser.CoreWebView2.Settings.AreBrowserAcceleratorKeysEnabled=false;
            browser.CoreWebView2.NavigationStarting+=(_,e)=> { if(!Trusted(e.Uri))e.Cancel=true; };
            browser.CoreWebView2.NewWindowRequested+=(_,e)=> { e.Handled=true; if(e.Uri is "https://vb-audio.com/Cable/" or "https://vb-audio.com/Services/licensing.htm")Process.Start(new ProcessStartInfo(e.Uri){UseShellExecute=true})?.Dispose(); };
            browser.CoreWebView2.WebMessageReceived+=(_,e)=>Receive(e);
            browser.CoreWebView2.DownloadStarting+=(_,e)=>
            {
                // Blob profile exports use the native Save dialog supplied by WebView2.
                if(!Trusted(browser.Source?.AbsoluteUri))e.Cancel=true;
            };
            browser.CoreWebView2.Navigate(origin.AbsoluteUri);loading.Visible=false;
            if(smokeOutput is not null)await SmokeTest();
        }
        catch(Exception e)
        {
            loading.Text=e is WebView2RuntimeNotFoundException ? "需要 Microsoft Edge WebView2 Runtime。请通过微软官方下载并安装后重启。\nhttps://developer.microsoft.com/microsoft-edge/webview2/" : "启动失败："+e.Message;
            if(log is not null)await log.WriteLineAsync(e.ToString());
            if(smokeOutput is not null)
            {
                Directory.CreateDirectory(smokeOutput);
                await File.WriteAllTextAsync(Path.Combine(smokeOutput,"result.json"),new JsonObject { ["passed"]=false,["error"]=e.ToString() }.ToJsonString());
                Environment.ExitCode=1;Close();
            }
        }
    }
    private bool Trusted(string? url)=>Uri.TryCreate(url,UriKind.Absolute,out var parsed) && origin is not null && parsed.Scheme==origin.Scheme && parsed.Authority==origin.Authority;
    private async Task SmokeTest()
    {
        // The CI-only mode creates a real WinForms window and WebView2, runs
        // the shipped daemon/core, and exercises the native menu bridge. State
        // is isolated from the normal application and no driver is installed.
        Directory.CreateDirectory(smokeOutput!);
        bool ready=false;
        for(int i=0;i<150 && !closing;++i)
        {
            string result=await browser.ExecuteScriptAsync("Boolean(document.querySelector('#main')?.children.length && document.querySelector('#status-bar')?.textContent && typeof window.__shellCommand === 'function')");
            if(result=="true") { ready=true;break; }
            await Task.Delay(200);
        }
        if(!ready || Handle==IntPtr.Zero)throw new IOException("Windows canvas did not become ready");
        await using(var picture=File.Create(Path.Combine(smokeOutput!,"canvas.png")))
            await browser.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png,picture);
        var view=(ToolStripMenuItem)MainMenuStrip!.Items[2];
        view.DropDownItems.OfType<ToolStripMenuItem>().Single(x=>x.Text=="设置").PerformClick();
        bool menuWorked=false;
        for(int i=0;i<30;++i)
        {
            if(await browser.ExecuteScriptAsync("document.querySelector('#settings-layer')?.getAttribute('aria-hidden') === 'false'")=="true") { menuWorked=true;break; }
            await Task.Delay(100);
        }
        if(!menuWorked)throw new IOException("Native Settings menu did not open the canvas settings");
        await using(var picture=File.Create(Path.Combine(smokeOutput!,"settings.png")))
            await browser.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png,picture);
        var recording=await SmokeRecording();
        await SmokeNewCapabilities();
        smokeResult=new JsonObject {
            ["passed"]=true,["nativeWindowCreated"]=true,["canvasRendered"]=true,["nativeSettingsMenu"]=true,
            ["nativeNewProfileMenu"]=true,["canvasAddNodes"]=true,["canvasStereoAutoWire"]=true,
            ["canvasPlayRecordStop"]=true,["nativeAudioFileDialog"]=smokeAudioFileAccepted,["nativeApplicationFileDialog"]=smokeApplicationFileAccepted,["canvasMidiKeyboard"]=true,["canvasKeyboardEvents"]=true,["canvasPluginReplacement"]=true,["canvasPluginRetry"]=true,["trayHideRestore"]=true,["canvasSequencerStartStop"]=true,["vbCablePanel"]=true,["vbCableLicenseLinks"]=true,["virtualDeviceCreate"]=false,["recording"]=recording,
            ["webView2"]=browser.CoreWebView2.Environment.BrowserVersionString,["driverInstalledByTest"]=false,
            ["hardwareAudioValidated"]=false,["operatingSystem"]=Environment.OSVersion.VersionString
        };
        Close();
    }
    private void Receive(CoreWebView2WebMessageReceivedEventArgs e)
    {
        if(!Trusted(e.Source))return;
        try
        {
            var request=JsonNode.Parse(e.WebMessageAsJson);string? id=request?["id"]?.GetValue<string>();
            string? command=request?["command"]?.GetValue<string>();
            if(id is null || id.Length>100 || command is not ("pick-audio" or "pick-application"))return;
            // Modal dialogs must run after WebView2's event callback returns.
            BeginInvoke(()=>PickLocalFile(id,command=="pick-application"));
        }
        catch(JsonException) { }
        catch(InvalidOperationException) { }
    }
    private void PickLocalFile(string id,bool application)
    {
        if(closing)return;
        using var dialog=new OpenFileDialog { Title=application ? "选择应用程序" : "选择音频文件",Filter=application ? "Windows 应用程序|*.exe" : "音频文件|*.wav;*.mp3;*.flac;*.m4a;*.aac;*.wma|所有文件|*.*",CheckFileExists=true,Multiselect=false };
        using var smokeDriver=DriveSmokeFileDialog(dialog,application);
        JsonObject? result=null;
        if(dialog.ShowDialog(this)==DialogResult.OK)
            result=application ? new() { ["executablePath"]=dialog.FileName,["name"]=Path.GetFileNameWithoutExtension(dialog.FileName),["platform"]="windows" }
                               : new() { ["path"]=dialog.FileName,["name"]=Path.GetFileName(dialog.FileName) };
        if(!closing)browser.CoreWebView2.PostWebMessageAsJson(new JsonObject { ["id"]=id,["result"]=result }.ToJsonString());
    }
    private async Task Pump(StreamReader reader)
    {
        try
        {
            while(await reader.ReadLineAsync() is {} line)
            {
                await logGate.WaitAsync();try { if(log is not null)await log.WriteLineAsync(line); }finally { logGate.Release(); }
            }
        }
        catch(Exception e) when(e is IOException or ObjectDisposedException or InvalidOperationException) { }
    }
    private async Task SaveDiagnostics()
    {
        if(origin is null)return;
        using var dialog=new SaveFileDialog { FileName=$"sonicanvas-diagnostics-{DateTime.Now:yyyyMMdd-HHmmss}.json",Filter="JSON|*.json" };
        if(dialog.ShowDialog(this)!=DialogResult.OK)return;
        try {
            var report=JsonNode.Parse(await http.GetStringAsync(new Uri(origin,"/api/diagnostics")))!.AsObject();
            report["driverStatus"]=JsonNode.Parse(await http.GetStringAsync(new Uri(origin,"/api/driver/status")));
            using var probe=await http.PostAsync(new Uri(origin,"/api/compatibility/probe"),new StringContent("{}",Encoding.UTF8,"application/json"));
            report["compatibilityProbe"]=JsonNode.Parse(await probe.Content.ReadAsStringAsync());
            await File.WriteAllTextAsync(dialog.FileName,report.ToJsonString(new JsonSerializerOptions {WriteIndented=true}),new UTF8Encoding(false));
        }
        catch(Exception e) when(e is IOException or HttpRequestException or TaskCanceledException) { MessageBox.Show(this,e.Message,"无法保存诊断报告"); }
    }
    private async Task CheckCompatibility()
    {
        if(origin is null)return;
        try {
            using var response=await http.PostAsync(new Uri(origin,"/api/compatibility/probe"),new StringContent("{}",Encoding.UTF8,"application/json"));
            var body=JsonNode.Parse(await response.Content.ReadAsStringAsync());var data=body?["data"] ?? body;
            string state=data?["state"]?.ToString() switch {"supported"=>"可用","unavailable"=>"此系统缺少所需接口",_=>"检查未通过，可保存诊断报告进一步排查"};
            MessageBox.Show(this,$"系统 build：{data?["build"]}\n单应用取音：{state}\n{data?["error"]}\n\n此检查验证接口启动，不会录音。实际取音还需播放声音后检查电平。", "Windows 音频兼容性");
        } catch(Exception e) when(e is HttpRequestException or TaskCanceledException or JsonException) {MessageBox.Show(this,e.Message,"检查失败");}
    }
    private async Task RepairDriver()
    {
        if(driverRepairing || origin is null || MessageBox.Show(this,"将暂停音频路由并打开 VB-Audio 官方安装器，需要管理员权限。VB-CABLE 是捐赠软件，来源与许可见帮助菜单。请先停止录音；安装或卸载后重启 Windows。继续？","修复虚拟声卡",MessageBoxButtons.OKCancel)!=DialogResult.OK)return;
        driverRepairing=true;
        try {
            // Driver setup and graph restoration may exceed ordinary API calls.
            using var repairHttp=new HttpClient {Timeout=TimeSpan.FromMinutes(20)};
            using var content=new StringContent("{}",Encoding.UTF8,"application/json");
            using var response=await repairHttp.PostAsync(new Uri(origin,"/api/driver/repair"),content);
            var reply=JsonNode.Parse(await response.Content.ReadAsStringAsync());
            string message=response.IsSuccessStatusCode ? (reply?["data"]?["rebootRequired"]?.GetValue<bool>()==true ? "请重启 Windows 以完成声卡修复。" : "官方安装器已关闭，请根据其结果确认设备状态；安装或卸载后请重启。") : reply?["error"]?.ToString() ?? "修复失败，请保存诊断报告。";
            MessageBox.Show(this,message,"虚拟声卡修复");
        } catch(TaskCanceledException) {MessageBox.Show(this,"修复请求超时。Windows 可能仍在完成设备更改，请检查设备状态后再重试。","虚拟声卡修复");}
        catch(Exception e) when(e is HttpRequestException or JsonException) {MessageBox.Show(this,e.Message,"修复失败");}
        finally {driverRepairing=false;}
    }
    private static void OpenLocal(string path) { if(File.Exists(path))Process.Start(new ProcessStartInfo(path) { UseShellExecute=true })?.Dispose(); }
    private async Task Stop()
    {
        bool graceful=false;
        loading.Text="正在停止音频并保存录音…";loading.Visible=true;loading.BringToFront();
        if(daemon is not null && !daemon.HasExited)
        {
            try
            {
                using var request=new HttpRequestMessage(HttpMethod.Post,new Uri(origin!,"/api/shell/shutdown"));request.Headers.Add("X-Sonicanvas-Shell",token);
                using var response=await http.SendAsync(request);
                response.EnsureSuccessStatusCode();
                await daemon.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(15));
                graceful=daemon.ExitCode==0;
            }
            catch(Exception e) when(e is HttpRequestException or TaskCanceledException or TimeoutException or InvalidOperationException)
            { try { if(!daemon.HasExited)daemon.Kill(entireProcessTree:true); }catch(InvalidOperationException) {} }
        }
        browser.Dispose();daemon?.Dispose();http.Dispose();
        await logGate.WaitAsync();try { if(log is not null)await log.DisposeAsync();log=null; }finally { logGate.Release(); }
        if(smokeResult is not null)
        {
            smokeResult["gracefulDaemonExit"]=graceful;
            smokeResult["passed"]=graceful;
            await File.WriteAllTextAsync(Path.Combine(smokeOutput!,"result.json"),smokeResult.ToJsonString(new JsonSerializerOptions { WriteIndented=true }));
            if(!graceful)Environment.ExitCode=1;
        }
    }
}
