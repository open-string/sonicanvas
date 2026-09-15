// SPDX-License-Identifier: MIT
using Microsoft.Win32;
using System.Text;
using System.Text.Json.Nodes;
namespace Sonicanvas.Shell;
internal sealed partial class StudioWindow
{
    private NotifyIcon? tray;
    private bool quitRequested,hideHintShown;
    private readonly SemaphoreSlim powerGate=new(1,1);
    private void InitializeDesktopLifecycle()
    {
        var menu=new ContextMenuStrip();
        menu.Items.Add("打开 Sonicanvas",null,(_,_)=>ShowStudio());
        menu.Items.Add("保存诊断报告…",null,async(_,_)=> {ShowStudio();await SaveDiagnostics();});
        menu.Items.Add(new ToolStripSeparator());menu.Items.Add("退出",null,(_,_)=>Quit());
        tray=new NotifyIcon {Icon=Icon ?? SystemIcons.Application,Text="Sonicanvas",ContextMenuStrip=menu,Visible=true};
        tray.DoubleClick+=(_,_)=>ShowStudio();
        SystemEvents.PowerModeChanged+=OnPowerModeChanged;
    }
    private void ShowStudio() {if(closing)return;Show();WindowState=FormWindowState.Normal;Activate();browser.Focus();}
    private void HideToTray()
    {
        if(closing)return;Hide();
        if(!hideHintShown && smokeOutput is null) {hideHintShown=true;tray?.ShowBalloonTip(2500,"Sonicanvas","音频继续运行。双击托盘图标打开窗口，或从托盘菜单退出。",ToolTipIcon.Info);}
    }
    private void Quit() {quitRequested=true;Close();}
    private void OnPowerModeChanged(object sender,PowerModeChangedEventArgs e)
    {
        if(e.Mode is not (PowerModes.Suspend or PowerModes.Resume) || closing || !IsHandleCreated)return;
        try {BeginInvoke(async()=>await SendPower(e.Mode==PowerModes.Suspend));}catch(InvalidOperationException) {}
    }
    private async Task SendPower(bool suspend)
    {
        await powerGate.WaitAsync();
        try
        {
            if(origin is null || closing)return;
            using var client=new HttpClient {Timeout=TimeSpan.FromSeconds(40)};
            using var request=new HttpRequestMessage(HttpMethod.Post,new Uri(origin,"/api/shell/power"));
            request.Headers.Add("X-Sonicanvas-Shell",token);
            request.Content=new StringContent(new JsonObject {["action"]=suspend ? "suspend" : "resume"}.ToJsonString(),Encoding.UTF8,"application/json");
            using var response=await client.SendAsync(request);response.EnsureSuccessStatusCode();
        }
        catch(Exception e) when(e is HttpRequestException or TaskCanceledException)
        {
            await logGate.WaitAsync();try {if(log is not null)await log.WriteLineAsync("Power transition failed: "+e.Message);}finally {logGate.Release();}
            tray?.ShowBalloonTip(3000,"Sonicanvas","音频恢复失败，请打开窗口检查设备和诊断。",ToolTipIcon.Warning);
        }
        finally {powerGate.Release();}
    }
    private void DisposeDesktopLifecycle()
    {
        SystemEvents.PowerModeChanged-=OnPowerModeChanged;
        if(tray is not null) {tray.Visible=false;tray.ContextMenuStrip?.Dispose();tray.Dispose();tray=null;}
    }
}
