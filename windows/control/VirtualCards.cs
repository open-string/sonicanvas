// SPDX-License-Identifier: MIT
using System.Diagnostics;
using System.Text.Json.Nodes;
namespace Sonicanvas;
public sealed class VirtualCards(NativeAudio audio,RoutingEngine routing,string native)
{
    private readonly SemaphoreSlim changes=new(1,1);
    private readonly string installer=Path.Combine(Path.GetDirectoryName(Path.GetFullPath(native))!,"vbcable","Install-VBCable.ps1");
    public bool CanManage=>false;
    public JsonObject List()=>new() {
        ["provider"]="vb-cable",["driver"]=audio.Physical["cards"].Array().Any(c=>c?["provider"].Text()=="vb-cable"),
        ["canCreate"]=false,["canConfigure"]=false,["canRemove"]=false,["managementMode"]="vendor",
        ["packaged"]=OperatingSystem.IsWindows() && File.Exists(installer),
        ["homepage"]="https://vb-audio.com/Cable/",["licensing"]="https://vb-audio.com/Services/licensing.htm",
        ["takeoverCardUid"]=audio.TakeoverCardUid,["devices"]=audio.Physical["cards"].Copy()
    };
    public Task<JsonObject> Status()=>Task.FromResult(List());
    public async Task<JsonObject> Repair()
    {
        if(!await changes.WaitAsync(0))throw new ModelException("A VB-CABLE operation is already running");
        try {
            if(!OperatingSystem.IsWindows() || !File.Exists(installer))throw new ModelException("Install VB-CABLE from https://vb-audio.com/Cable/ and restart Windows, then reopen Sonicanvas.");
            JsonObject? result=null;
            await audio.WithGraphSuspended(async ()=> {
                var info=new ProcessStartInfo(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System),"WindowsPowerShell","v1.0","powershell.exe")) {UseShellExecute=false,CreateNoWindow=true,RedirectStandardOutput=true,RedirectStandardError=true};
                foreach(var arg in new[]{"-NoProfile","-NonInteractive","-ExecutionPolicy","Bypass","-File",installer,"-Action","Maintain"})info.ArgumentList.Add(arg);
                using var child=Process.Start(info) ?? throw new IOException("Cannot open the VB-Audio installer");
                var stdout=child.StandardOutput.ReadToEndAsync();var stderr=child.StandardError.ReadToEndAsync();
                await child.WaitForExitAsync();string output=await stdout,error=await stderr;
                if(child.ExitCode!=0)throw new ModelException("VB-CABLE setup did not finish: "+error.Trim());
                result=JsonNode.Parse(output).Object();
            });
            return result ?? new JsonObject();
        } finally {changes.Release();}
    }
    public async Task EnsureIngress()
    {
        await changes.WaitAsync();
        try {
            _=await audio.Command("app.route.supported");
            var physical=audio.Physical;
            var profiles=routing.Snapshot()["profiles"].Array().OfType<JsonObject>().ToArray();
            var cards=physical["cards"].Array().OfType<JsonObject>().Where(c=>c["provider"].Text()=="vb-cable" && !CablePolicy.Conflict(c,profiles,physical));
            var card=cards.OrderBy(c=>c["uid"].Text()==audio.TakeoverCardUid ? 0 : 1).ThenBy(c=>c["uid"].Text(),StringComparer.Ordinal).FirstOrDefault();
            if(card is null)throw new ModelException("Original-sound takeover needs an unused VB-CABLE. Install VB-CABLE and restart Windows. Keep this cable out of canvas inputs/outputs and Windows defaults. To also send processed audio to another app, install a separately licensed cable from VB-Audio.");
            await audio.SetTakeoverCard(card["uid"].Text());
        } finally {changes.Release();}
    }
    public Task<JsonObject> Change(string action,string? uid,JsonObject body,bool addToCanvas=true)
        =>throw new ModelException("VB-CABLE devices are managed by VB-Audio. Sonicanvas cannot create, delete, rename or change their channel count. Use Windows Sound settings or the official VB-Audio control panel; additional cables are licensed separately.");
}
public static class CablePolicy
{
    public static bool Conflict(JsonObject card,IEnumerable<JsonObject> profiles,JsonObject physical)
    {
        string? uid=card["uid"].Text();
        var ids=(card["endpointIds"] as JsonArray ?? []).Select(x=>x.Text()).Where(x=>x is not null).ToHashSet();
        foreach(var key in new[]{"renderEndpointId","captureEndpointId"})if(card[key].Text() is {} id)ids.Add(id);
        if(card["default"].Flag() || card["defaultInput"].Flag())return true;
        if(new[]{"inputs","outputs"}.SelectMany(g=>(physical[g] as JsonArray ?? [])).OfType<JsonObject>().Any(d=>d["cardUid"].Text()==uid && (d["default"].Flag() || d["defaultForAnyRole"].Flag())))return true;
        return profiles.SelectMany(p=>p["nodes"].Array()).OfType<JsonObject>().Any(n=>
            n["kind"].Text()=="soundcard" && (n["ref"]?["uid"].Text()==uid || n["ref"]?["id"].Text()==uid) ||
            n["kind"].Text() is "device" or "input" && ids.Contains(n["ref"]?["id"].Text()));
    }
}
