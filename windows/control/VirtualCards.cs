// SPDX-License-Identifier: MIT
using System.Diagnostics;
using System.Text.Json.Nodes;
namespace Sonicanvas;
public sealed class VirtualCards(NativeAudio audio,RoutingEngine routing,string native)
{
    private readonly SemaphoreSlim changes=new(1,1);
    private readonly string helper=Path.Combine(Path.GetDirectoryName(Path.GetFullPath(native))!,"sc-driver-setup.exe");
    private readonly string inf=Path.Combine(Path.GetDirectoryName(Path.GetFullPath(native))!,"driver","SonicanvasAudio.inf");
    public bool CanManage=>OperatingSystem.IsWindows() && File.Exists(helper) && File.Exists(inf);
    public JsonObject List()=>new() { ["driver"]=audio.Physical["cards"].Array().Count>0,["canCreate"]=CanManage,["minChannels"]=1,["maxChannels"]=64,["devices"]=audio.Physical["cards"].Copy() };
    private async Task<JsonNode> Run(string command,JsonObject? request=null)
    {
        var info=new ProcessStartInfo(helper) {UseShellExecute=false,CreateNoWindow=true,RedirectStandardOutput=true,RedirectStandardError=true,RedirectStandardInput=true};info.ArgumentList.Add(command);
        using var child=Process.Start(info) ?? throw new IOException("cannot start device manager client");
        using var timeout=new CancellationTokenSource(TimeSpan.FromSeconds(command=="broker" ? 70 : 10));
        try {
            var stdout=child.StandardOutput.ReadToEndAsync(timeout.Token);var stderr=child.StandardError.ReadToEndAsync(timeout.Token);
            if(request is not null)await child.StandardInput.WriteLineAsync(request.ToJsonString().AsMemory(),timeout.Token);
            child.StandardInput.Close();await child.WaitForExitAsync(timeout.Token);
            string output=await stdout,error=await stderr;
            if(child.ExitCode!=0)throw new ModelException(error.Trim().Length>0 ? error.Trim() : $"device manager failed (exit {child.ExitCode})");
            return JsonNode.Parse(output) ?? throw new IOException("empty device manager response");
        } catch(OperationCanceledException) {try {child.Kill(entireProcessTree:true);}catch(InvalidOperationException){}throw new ModelException("Device operation timed out; check device status before retrying because Windows may still complete the change.");}
    }
    public async Task<JsonObject> Status()
    {
        var result=List();result["packaged"]=CanManage;
        if(!CanManage){result["managementMode"]="unavailable";return result;}
        try {
            result["service"]=await Run("service-status");result["pnpDevices"]=await Run("list");
            result["managementMode"]=result["service"]?["running"].Flag()==true ? "service" : "administrator";
        } catch(Exception e) when(e is IOException or ModelException or System.ComponentModel.Win32Exception or System.Text.Json.JsonException) {
            result["managementMode"]="unavailable";result["canCreate"]=false;result["managementError"]=e.Message;
        }
        return result;
    }
    public async Task<JsonObject> Repair()
    {
        await changes.WaitAsync();
        try {
            if(!CanManage)throw new ModelException("Reinstall Sonicanvas to restore the packaged driver tools");
            var manager=await Run("service-status");
            if(!manager["running"].Flag())throw new ModelException("Run the Sonicanvas installer to repair the device management service. Preview drivers require the documented test environment.");
            JsonNode? result=null;await audio.WithGraphSuspended(async ()=>result=await Run("broker",new() {["action"]="repair"}));
            return result.Object();
        } finally {changes.Release();}
    }
    public async Task EnsureIngress()
    {
        await changes.WaitAsync();
        try {
        if(audio.Physical["cards"].Array().Any(c=>c?["uid"].Text()==audio.TakeoverCardUid))return;
        _=await audio.Command("app.route.supported");
        var card=await ChangeCore("create",null,new() { ["name"]="Sonicanvas App Capture",["channels"]=2 },false);await audio.SetTakeoverCard(card["uid"].Text());
        } finally {changes.Release();}
    }
    public async Task<JsonObject> Change(string action,string? uid,JsonObject body,bool addToCanvas=true)
    {
        await changes.WaitAsync();try {return await ChangeCore(action,uid,body,addToCanvas);}finally {changes.Release();}
    }
    private async Task<JsonObject> ChangeCore(string action,string? uid,JsonObject body,bool addToCanvas=true)
    {
        if(!CanManage)throw new ModelException("The packaged Sonicanvas driver helper and INF are required");
        var before=uid is null ? null : audio.Physical["cards"].Array().OfType<JsonObject>().FirstOrDefault(x=>x["uid"].Text()==uid);
        if(uid is not null && before is null)throw new ModelException("owned virtual card not found");
        string name=(body["name"].Text() ?? before?["name"].Text() ?? "Sonicanvas Virtual Audio").Trim();int channels=body["channels"].Rounded() ?? before?["channels"].Rounded() ?? 2;
        if(channels<1 || channels>64 || name.Length<1 || name.Length>96 || name.IndexOfAny(['\r','\n'])>=0)throw new ModelException("name must be 1..96 characters; channels must be 1..64");
        var previous=audio.Physical["cards"].Array().Select(x=>x?["uid"].Text()).ToHashSet();
        await audio.WithGraphSuspended(async ()=>
        {
            var manager=await Run("service-status");
            if(manager["installed"].Flag()) {
                if(!manager["running"].Flag())throw new ModelException("Sonicanvas device management service is stopped; repair the installation before changing cards");
                var request=new JsonObject {["action"]=action};
                if(action!="create")request["instance"]=uid;
                if(action!="remove"){request["name"]=name;request["channels"]=channels;}
                var reply=await Run("broker",request);
                if(reply["rebootRequired"].Flag())throw new ModelException("Windows requires a restart to finish the device change. Restart before retrying; the device may already exist.");
                return;
            }
            string token=Guid.NewGuid().ToString("N"),resultPath=Path.Combine(Path.GetTempPath(),$"sonicanvas-driver-{token}.json");
            var info=new ProcessStartInfo(helper) {UseShellExecute=true,Verb="runas",WindowStyle=ProcessWindowStyle.Hidden};
            info.ArgumentList.Add(action);if(action=="create"){info.ArgumentList.Add("--inf");info.ArgumentList.Add(inf);}else{info.ArgumentList.Add("--instance");info.ArgumentList.Add(uid!);}
            if(action!="remove"){info.ArgumentList.Add("--name");info.ArgumentList.Add(name);info.ArgumentList.Add("--channels");info.ArgumentList.Add(channels.ToString(System.Globalization.CultureInfo.InvariantCulture));}
            info.ArgumentList.Add("--result-token");info.ArgumentList.Add(token);
            try
            {
                using var child=Process.Start(info) ?? throw new IOException("cannot start driver manager");await child.WaitForExitAsync();
                JsonObject? result=File.Exists(resultPath) && new FileInfo(resultPath).Length<1024*1024 ? JsonNode.Parse(await File.ReadAllTextAsync(resultPath)) as JsonObject : null;
                if(child.ExitCode!=0)throw new ModelException(result?["error"].Text() ?? $"Windows driver operation failed (exit {child.ExitCode})");
            }
            catch(System.ComponentModel.Win32Exception e) {throw new ModelException(e.NativeErrorCode==1223 ? "Windows administrator authorization was cancelled" : e.Message);}
            finally {if(File.Exists(resultPath))File.Delete(resultPath);}
        });
        if(action=="remove")
        {
            foreach(var profile in routing.Snapshot()["profiles"].Array().OfType<JsonObject>())foreach(var node in profile["nodes"].Array().OfType<JsonObject>().Where(n=>n["kind"].Text()=="soundcard" && n["ref"]?["uid"].Text()==uid).ToArray())routing.RemoveNode(profile["id"].Text()!,node["id"].Text()!);
            if(uid==audio.TakeoverCardUid)await audio.SetTakeoverCard(null);
            return new() {["removed"]=uid};
        }
        var card=audio.Physical["cards"].Array().OfType<JsonObject>().FirstOrDefault(c=>action=="create" ? !previous.Contains(c["uid"].Text()) : c["uid"].Text()==uid);
        if(card is null)throw new ModelException("Windows accepted the device change, but audio endpoints are not active yet. Check driver diagnostics and refresh after any required restart.");
        if(card["channels"].Rounded()!=channels)throw new ModelException("The loaded driver still exposes a different channel count. Install this build's matching driver and restart the card.");
        if(action=="create" && addToCanvas)
        {
            var profile=routing.ActiveProfile() ?? routing.Snapshot()["profiles"].Array().OfType<JsonObject>().SingleOrDefaultIfOnly();
            profile ??=routing.AddProfile(new JsonObject { ["name"]="Profile 1" }).Object();
            var node=routing.AddNode(profile["id"].Text()!,new() { ["kind"]="soundcard",["device"]=card.Copy(),["channels"]=channels,["x"]=780,["y"]=36+172*profile["nodes"].Array().Count }).Object();
            card["profileId"]=profile["id"].Copy();card["nodeId"]=node["id"].Copy();
        }
        else if(action=="configure") foreach(var profile in routing.Snapshot()["profiles"].Array().OfType<JsonObject>())foreach(var node in profile["nodes"].Array().OfType<JsonObject>().Where(n=>n["kind"].Text()=="soundcard" && n["ref"]?["uid"].Text()==uid))routing.UpdateNode(profile["id"].Text()!,node["id"].Text()!,new() { ["name"]=name,["channels"]=channels });
        return (JsonObject)card.DeepClone();
    }
}
internal static class OnlyItem { public static T? SingleOrDefaultIfOnly<T>(this IEnumerable<T> source) where T:class {var items=source.Take(2).ToArray();return items.Length==1 ? items[0] : null;} }
