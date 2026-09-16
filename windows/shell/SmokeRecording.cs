// SPDX-License-Identifier: MIT
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Web.WebView2.Core;

namespace Sonicanvas.Shell;
internal sealed partial class StudioWindow
{
    private JsonObject? smokeResult;

    private async Task SmokeWait(Func<Task<bool>> predicate,string failure)
    {
        for(int i=0;i<100;++i)
        {
            if(await predicate())return;
            await Task.Delay(100);
        }
        throw new IOException(failure);
    }
    private async Task SmokeClick(string selector)
    {
        string encoded=JsonSerializer.Serialize(selector);
        await SmokeWait(async()=>await browser.ExecuteScriptAsync($"Boolean(document.querySelector({encoded}))")=="true","Missing canvas control: "+selector);
        await browser.ExecuteScriptAsync($"document.querySelector({encoded}).click()");
    }
    private async Task<JsonNode?> SmokeData(string path)
        =>JsonNode.Parse(await http.GetStringAsync(new Uri(origin!,"/api/"+path)))?["data"];
    private async Task SmokeAdd(string kind)
    {
        await SmokeClick("[data-action='open-add']");
        await SmokeClick("[data-action='add-tab'][data-tab='plugin']");
        await SmokeClick($"[data-action='add-plugin'][data-kind='{kind}']");
        await SmokeWait(async()=>await browser.ExecuteScriptAsync($"Boolean(document.querySelector('[data-action=\"{(kind=="tone" ? "tone-play" : "rec")}\"]'))")=="true","Added node did not render: "+kind);
    }
    private async Task<JsonObject> SmokeRecording()
    {
        // Exercise the shipped canvas actions, HTTP service and actual Windows
        // audio executable without requiring a runner's physical audio device.
        // Only reads use the API directly; graph mutations use the visible UI.
        await SmokeClick("[data-action='close-settings']");
        var file=(ToolStripMenuItem)MainMenuStrip!.Items[0];
        file.DropDownItems.OfType<ToolStripMenuItem>().Single(x=>x.Text=="新建配置").PerformClick();
        await SmokeWait(async()=> (await SmokeData("profiles"))?["profiles"]?.AsArray().Count==1,"Native New Profile menu failed");
        await SmokeAdd("tone");
        await SmokeAdd("recorder");
        await SmokeWait(async()=> (await SmokeData("profiles"))?["profiles"]?[0]?["edges"]?.AsArray().Count==2,"Canvas stereo auto-wiring failed");
        await SmokeClick("[data-action='tone-play']");
        await SmokeWait(async()=>await browser.ExecuteScriptAsync("document.querySelector('[data-action=\"tone-play\"]')?.classList.contains('toggled')")=="true","Tone did not start");
        await SmokeClick("[data-action='rec']");
        await SmokeWait(async()=> (await SmokeData("record/status"))?.AsArray().Count==1,"Canvas recording did not start");
        await Task.Delay(1000);
        await using(var picture=File.Create(Path.Combine(smokeOutput!,"recording.png")))
            await browser.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png,picture);
        await SmokeClick("[data-action='rec']");
        await SmokeWait(async()=> (await SmokeData("record/status"))?.AsArray().Count==0,"Canvas recording did not stop");
        await SmokeWait(async()=> (await SmokeData("record/files"))?.AsArray().Count==1,"Recorded file not listed");
        var files=(await SmokeData("record/files"))!.AsArray();
        string source=files[0]!["file"]!.GetValue<string>();
        string copy=Path.Combine(smokeOutput!,"recorded.wav");
        File.Copy(source,copy,overwrite:false);
        var proof=InspectSmokeWave(copy);
        await SmokeClick("[data-action='rec-files']");
        await SmokeWait(async()=>await browser.ExecuteScriptAsync($"document.body.textContent.includes({JsonSerializer.Serialize(Path.GetFileName(source))})")=="true","Canvas recent recording list did not show WAV");
        await using(var picture=File.Create(Path.Combine(smokeOutput!,"recording-files.png")))
            await browser.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png,picture);
        return proof;
    }
    private async Task SmokeNewCapabilities()
    {
        await SmokeFileDialogs();
        await SmokeClick("[data-action='open-add']");
        await SmokeClick("[data-action='add-tab'][data-tab='midi']");
        await SmokeClick("[data-action='add-midi'][data-virtual='1']");
        await SmokeWait(async()=>await browser.ExecuteScriptAsync("Boolean(document.querySelector('[data-action=\"midi-play\"]'))")=="true","MIDI keyboard card missing");
        await SmokeClick("[data-action='midi-play']");
        await SmokeWait(async()=>await browser.ExecuteScriptAsync("Boolean(document.querySelector('[data-action=\"midi-play\"]')?.classList.contains('toggled'))")=="true","MIDI keyboard play mode failed");
        await browser.ExecuteScriptAsync("document.dispatchEvent(new KeyboardEvent('keydown',{key:'a',code:'KeyA',bubbles:true}));document.dispatchEvent(new KeyboardEvent('keyup',{key:'a',code:'KeyA',bubbles:true}));document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',code:'Escape',bubbles:true}));");
        await SmokeWait(async()=>await browser.ExecuteScriptAsync("!document.querySelector('[data-action=\"midi-play\"]')?.classList.contains('toggled')")=="true","MIDI keyboard Escape failed");
        await SmokeClick("[data-action='open-add']");
        await SmokeClick("[data-action='add-tab'][data-tab='midi']");
        await SmokeClick("[data-action='add-plugin'][data-kind='seq']");
        await SmokeClick("[data-action='seq-play']");
        await SmokeWait(async()=>await browser.ExecuteScriptAsync("Boolean(document.querySelector('[data-action=\"seq-play\"]')?.classList.contains('toggled'))")=="true","Sequencer start failed");
        await using(var picture=File.Create(Path.Combine(smokeOutput!,"midi-sequencer.png")))
            await browser.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png,picture);
        await SmokeClick("[data-action='seq-play']");
        await SmokeWait(async()=>await browser.ExecuteScriptAsync("!document.querySelector('[data-action=\"seq-play\"]')?.classList.contains('toggled')")=="true","Sequencer stop failed");
        await SmokeClick("[data-action='open-add']");
        await SmokeClick("[data-action='add-tab'][data-tab='vcard']");
        await SmokeWait(async()=>await browser.ExecuteScriptAsync("Boolean(document.querySelector('.vd-vbcable')) && !document.querySelector('.vd-create') && document.querySelectorAll('.vd-vbcable a').length === 2")=="true","VB-CABLE provider panel or licensing links missing; dynamic device controls must be absent");
        await using(var picture=File.Create(Path.Combine(smokeOutput!,"virtual-card-create.png")))
            await browser.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png,picture);
        // Inspect the creation form only. The CI never presses Create or installs a driver.
        await browser.ExecuteScriptAsync("document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',code:'Escape',bubbles:true}));");
        await SmokeClick("[data-action='open-add']");
        await SmokeClick("[data-action='add-tab'][data-tab='plugin']");
        await SmokeClick("[data-action='add-3p'][data-format='clap'][data-id='org.sonicanvas.test.clap']");
        await SmokeClick("[data-action='plug-params']");
        await SmokeClick("[data-action='plugin-replace']");
        await SmokeClick("[data-action='plugin-replace-choice']");
        await SmokeWait(async()=>await browser.ExecuteScriptAsync("Boolean(document.querySelector('[data-m=ok]'))")=="true","Plugin replacement confirmation missing");
        await using(var picture=File.Create(Path.Combine(smokeOutput!,"plugin-replacement.png")))
            await browser.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png,picture);
        await SmokeClick("[data-m='ok']");
        await SmokeWait(async()=> (await SmokeData("profiles"))?["profiles"]?[0]?["nodes"]?.AsArray().Any(n=>n?["replacementBackup"] is not null)==true,"Plugin replacement backup was not persisted");
        await SmokeClick("[data-action='plug-params']");
        await SmokeClick("[data-action='plugin-retry']");
        await SmokeWait(async()=>await browser.ExecuteScriptAsync("!document.querySelector('[data-action=\"plugin-retry\"]')")=="true","Plugin retry did not complete");
        HideToTray();if(Visible || tray?.Visible!=true)throw new IOException("Tray hide failed");
        ShowStudio();if(!Visible)throw new IOException("Tray restore failed");
    }
    private static JsonObject InspectSmokeWave(string path)
    {
        using var reader=new BinaryReader(File.OpenRead(path));
        string Four()=>Encoding.ASCII.GetString(reader.ReadBytes(4));
        if(Four()!="RIFF" || reader.ReadUInt32()!=reader.BaseStream.Length-8 || Four()!="WAVE")throw new IOException("Invalid final WAV header");
        ushort format=0,channels=0,bits=0;uint rate=0;byte[]? pcm=null;
        while(reader.BaseStream.Position+8<=reader.BaseStream.Length)
        {
            string id=Four();uint size=reader.ReadUInt32();long end=reader.BaseStream.Position+size;
            if(end>reader.BaseStream.Length)throw new IOException("Truncated WAV chunk");
            if(id=="fmt " && size>=16)
            {
                format=reader.ReadUInt16();channels=reader.ReadUInt16();rate=reader.ReadUInt32();
                reader.ReadUInt32();reader.ReadUInt16();bits=reader.ReadUInt16();
            }
            else if(id=="data")pcm=reader.ReadBytes(checked((int)size));
            reader.BaseStream.Position=end+(size&1);
        }
        if(format!=1 || channels!=2 || bits!=16 || rate!=48000 || pcm is null || pcm.Length%4!=0)throw new IOException("Unexpected recorded format");
        int frames=pcm.Length/4;
        if(frames<24000 || frames>240000)throw new IOException("Unexpected recorded duration");
        double sum=0,peak=0;
        for(int f=0;f<frames;++f)
        {
            short left=BitConverter.ToInt16(pcm,f*4),right=BitConverter.ToInt16(pcm,f*4+2);
            if(left!=right)throw new IOException("Stereo canvas routing mismatch");
            double sample=left/32768.0;sum+=sample*sample;peak=Math.Max(peak,Math.Abs(sample));
        }
        double rms=Math.Sqrt(sum/frames);
        if(rms<.58 || rms>.62 || peak<.84 || peak>.86)throw new IOException("Recorded tone level is incorrect");
        return new JsonObject { ["file"]="recorded.wav",["rate"]=rate,["channels"]=channels,["frames"]=frames,["rms"]=rms,["peak"]=peak,["stereoEqual"]=true };
    }
}
