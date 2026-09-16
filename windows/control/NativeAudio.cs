// SPDX-License-Identifier: MIT
using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Sonicanvas;

// One supervisor serializes the native protocol, coalesces graph revisions,
// publishes meters, and restarts a crashed core. Configuration remains durable
// even when hardware is absent; desired and applied audio state are separate.
public sealed class NativeAudio : IAsyncDisposable
{
    private readonly RoutingEngine routing;
    private readonly EventHub events;
    private readonly AppTakeover takeover;
    public string? TakeoverCardUid=>takeover.CardUid;
    public async Task SetTakeoverCard(string? uid) {await operations.WaitAsync(stop.Token);try {takeover.SetCard(uid);}finally {operations.Release();}}
    private readonly string? executable;
    private readonly string recordingsDirectory;
    private readonly SemaphoreSlim operations=new(1,1);
    private readonly CancellationTokenSource stop=new();
    private readonly object stateLock=new();
    private Process? process,routeGuardian;
    private Task? worker,stderrReader;
    private int requestId;
    private string? appliedGraph;
    private JsonObject? appliedProfile;
    private string? graphError;
    private bool suspended;
    private readonly HashSet<string> resumeRecorders=[];
    private string stderr="";
    private JsonObject hello=new(),physical=new() { ["inputs"]=new JsonArray(),["outputs"]=new JsonArray(),["cards"]=new JsonArray() },nativeState=new();
    private JsonArray apps=new();
    private JsonObject hardware=new() { ["started"]=false,["ready"]=false,["error"]="native audio executable is unavailable" };
    private readonly Queue<JsonObject> log=new();
    private readonly Dictionary<string,string> pluginEdits=new(),pluginWindows=new();
    private DateTimeOffset nextPluginSave=DateTimeOffset.MinValue;
    private DateTimeOffset nextAmbient=DateTimeOffset.MinValue;
    private JsonObject ambient=new();
    private string lastErrors="",lastRecordings="",lastPhysical="",lastApps="",lastHardware="";
    public NativeAudio(RoutingEngine engine,EventHub hub,string home,string? native)
    {
        routing=engine;events=hub;takeover=new AppTakeover(home,Call);recordingsDirectory=Path.Combine(home,"recordings");Directory.CreateDirectory(recordingsDirectory);
        executable=native is not null && File.Exists(native) ? Path.GetFullPath(native) : null;
    }
    public void Start()
    {
        if(OperatingSystem.IsWindows() && executable is not null)
        {
            // Recovery can outlive this service. Give it private standard handles
            // so it cannot hold the shell's log file or terminal pipes open.
            var info=new ProcessStartInfo(executable) {UseShellExecute=false,CreateNoWindow=true,RedirectStandardInput=true,RedirectStandardOutput=true,RedirectStandardError=true};info.ArgumentList.Add("route-guardian");info.ArgumentList.Add(Environment.ProcessId.ToString(System.Globalization.CultureInfo.InvariantCulture));info.ArgumentList.Add(takeover.JournalPath);
            routeGuardian=Process.Start(info);
            routeGuardian?.BeginOutputReadLine();routeGuardian?.BeginErrorReadLine();
        }
        worker=Task.Run(Run);
    }
    public JsonObject Hardware { get { lock(stateLock) {var result=(JsonObject)hardware.DeepClone();result["available"]=executable is not null;result["version"]=hello["protocol"].Copy();return result;} } }
    public JsonObject Physical { get { lock(stateLock)return (JsonObject)physical.DeepClone(); } }
    public JsonArray Apps { get { lock(stateLock)return (JsonArray)apps.DeepClone(); } }
    public JsonArray Recordings { get { lock(stateLock)return nativeState["recordings"]?.DeepClone() as JsonArray ?? []; } }
    public JsonObject Diagnostics { get { lock(stateLock)return new() { ["hardware"]=hardware.DeepClone(),["native"]=nativeState.DeepClone(),["hello"]=hello.DeepClone(),["stderr"]=stderr,["appTakeover"]=takeover.Status }; } }
    public JsonArray Logs { get { lock(stateLock)return new JsonArray(log.Select(x=>x.DeepClone()).ToArray()); } }
    private void Log(string message)
    {
        long now=J.Now();
        var item=new JsonObject { ["time"]=now,["at"]=now,["level"]="info",["message"]=message,["msg"]=message };
        lock(stateLock) { log.Enqueue(item);while(log.Count>80)log.Dequeue(); }
        events.Publish("event-log",item);
    }
    private async Task<JsonNode> Call(string method,JsonObject? parameters=null)
    {
        var child=process;
        if(child is null || child.HasExited)throw new IOException("Windows audio core is offline");
        int id=++requestId;
        using var timeout=CancellationTokenSource.CreateLinkedTokenSource(stop.Token);timeout.CancelAfter(TimeSpan.FromSeconds(30));
        try
        {
            string request=new JsonObject { ["id"]=id,["method"]=method,["params"]=parameters ?? new() }.ToJsonString();
            await child.StandardInput.WriteLineAsync(request.AsMemory(),timeout.Token);await child.StandardInput.FlushAsync(timeout.Token);
            string line=await child.StandardOutput.ReadLineAsync(timeout.Token) ?? throw new IOException("audio core closed its output");
            if(line.Length>16*1024*1024)throw new IOException("audio core response is too large");
            var reply=JsonNode.Parse(line).Object();
            if(reply["id"].Rounded()!=id)throw new IOException("audio core response id mismatch");
            if(reply["error"] is {} error)throw new ModelException(error["message"].Text() ?? "native audio command failed");
            return reply["result"]?.DeepClone() ?? new JsonObject();
        }
        catch(OperationCanceledException) when(!stop.IsCancellationRequested)
        { Kill();throw new IOException("audio core command timed out; core was restarted to avoid stale replies"); }
    }
    public async Task FlushPluginState() {await operations.WaitAsync(stop.Token);try {if(process is not null && !process.HasExited)await SavePluginChanges((await Call("core.status")).Object(),true);}finally {operations.Release();}}
    public async Task<JsonNode> DeviceControl(string method,JsonObject parameters)
    {
        await operations.WaitAsync(stop.Token);
        try {if(suspended)throw new ModelException("audio is suspended");var result=await Call(method,parameters);await Discover();return result;}
        finally {operations.Release();}
    }
    public async Task WithGraphSuspended(Func<Task> action)
    {
        await operations.WaitAsync(stop.Token);
        try
        {
            await SavePluginChanges((await Call("core.status")).Object(),true);
            _=await Call("graph.set",new() { ["profile"]=null });await takeover.RestoreAll();appliedGraph=null;appliedProfile=null;
            try {if(takeover.Status["leases"].Array().Count>0)throw new ModelException("Application output restoration is incomplete; reopen the affected app and restore original sound before changing virtual cards");await action();}
            finally {for(int i=0;i<5;i++) {await Task.Delay(300,stop.Token);await Discover();}await Synchronize();}
        }
        finally {operations.Release();}
    }
    public async Task<JsonNode> Command(string method,JsonObject? parameters=null)
    {
        await operations.WaitAsync(stop.Token);
        try { if(suspended)throw new ModelException("audio is suspended; wait for system resume");await Synchronize();return await Call(method,parameters); }
        finally { operations.Release(); }
    }
    private void Kill()
    {
        var child=process;process=null;
        if(child is null)return;
        try { if(!child.HasExited)child.Kill(entireProcessTree:true);child.WaitForExit(5000); } catch(InvalidOperationException) { }
        child.Dispose();appliedGraph=null;appliedProfile=null;
    }
    private async Task Launch()
    {
        Kill();pluginEdits.Clear();pluginWindows.Clear();
        var info=new ProcessStartInfo(executable!) { UseShellExecute=false,CreateNoWindow=true,RedirectStandardInput=true,RedirectStandardOutput=true,RedirectStandardError=true,StandardInputEncoding=new UTF8Encoding(false),StandardOutputEncoding=Encoding.UTF8,StandardErrorEncoding=Encoding.UTF8 };
        info.ArgumentList.Add("core");process=Process.Start(info) ?? throw new IOException("could not start Windows audio core");
        var child=process;
        stderrReader=Task.Run(async ()=>
        {
            try { while(await child.StandardError.ReadLineAsync(stop.Token) is {} line) { lock(stateLock)stderr=(stderr+line+"\n")[Math.Max(0,stderr.Length+line.Length+1-8192)..]; } }
            catch(Exception e) when(e is OperationCanceledException or ObjectDisposedException or IOException or InvalidOperationException) { }
        });
        var greeting=(await Call("core.hello")).Object();
        if(greeting["protocol"].Rounded()!=1)throw new IOException("unsupported native protocol version");
        lock(stateLock)hello=greeting;
        await takeover.RestoreAll();
        Log("Native audio core started: "+greeting["name"].Text());
    }
    private JsonObject? BoundGraph()
    {
        var profile=routing.ActiveProfile();if(profile is null)return null;
        // The UI resolves its known endpoints to actual channel counts. Mirror
        // that in the compiled graph instead of truncating a mono/multi-channel
        // endpoint to the model's historical default of two channels.
        var devices=Physical;
        foreach(var n in profile["nodes"].Array().OfType<JsonObject>())
        {
            n.Remove("replacementBackup");
            string? kind=n["kind"].Text();
            if(kind=="soundcard")
            {
                var card=devices["cards"].Array().OfType<JsonObject>().FirstOrDefault(d=>d["uid"].Text()==n["ref"]?["uid"].Text() || d["id"].Text()==n["ref"]?["id"].Text());
                if(card is not null)
                {
                    n["channels"]=card["channels"].Copy();n["inChannels"]=(card["inChannels"] ?? card["channels"]).Copy();
                    var reference=n["ref"].Object();
                    foreach(string key in new[] { "renderEndpointId","captureEndpointId","platform" })reference[key]=card[key].Copy();
                }
            }
            if(kind is "input" or "device")
            {
                var match=devices[kind=="input" ? "inputs" : "outputs"].Array().OfType<JsonObject>().FirstOrDefault(d=>d["id"].Text()==n["ref"]?["id"].Text());
                if(match is not null) { n["channels"]=match["channels"].Copy();if(kind=="device")n["inChannels"]=match["channels"].Copy(); }
            }
        }
        return profile;
    }
    private async Task Synchronize(bool retry=false)
    {
        if(suspended)return;
        var desired=BoundGraph();await takeover.Prepare(desired,Physical);string key=desired?.ToJsonString() ?? "null";
        if(key==appliedGraph && !retry)return;
        if(appliedProfile is not null) {
            await SavePluginChanges((await Call("core.status")).Object(),true);
            desired=BoundGraph();await takeover.Prepare(desired,Physical);key=desired?.ToJsonString() ?? "null";
        }
        try { _=await Call("graph.set",new() { ["profile"]=desired });graphError=null;appliedProfile=desired?.DeepClone() as JsonObject; }
        catch(ModelException e)
        {
            await takeover.RestoreAll();
            // An unsupported graph must never leave an older profile audible.
            _=await Call("graph.set",new() { ["profile"]=null });appliedProfile=null;graphError=e.Message;Log("Audio graph stopped: "+e.Message);
        }
        appliedGraph=key;
    }
    private async Task Discover()
    {
        var devices=(await Call("core.devices")).Object();var processes=(await Call("core.processes")).Array();
        string deviceKey=devices.ToJsonString(),appKey=processes.ToJsonString();
        lock(stateLock) { physical=devices;apps=processes; }
        routing.ReconcileActivity(devices,processes,reservedCardUid:takeover.CardUid);
        if(deviceKey!=lastPhysical) { lastPhysical=deviceKey;events.Publish("ambient",new JsonObject { ["kind"]="devices" }); }
        if(appKey!=lastApps) { lastApps=appKey;events.Publish("apps",processes); }
    }
    private async Task SavePluginChanges(JsonObject status,bool force=false)
    {
        var profile=appliedProfile;if(profile is null)return;
        bool saveState=force || DateTimeOffset.UtcNow>=nextPluginSave;
        if(saveState)nextPluginSave=DateTimeOffset.UtcNow.AddSeconds(2);
        foreach(var (node,binding) in status["streams"] as JsonObject ?? new())
        {
            if(binding?["capture"] is not JsonObject plugin || plugin["parameterRevision"] is null)continue;
            string key=profile["id"].Text()+":"+node;
            string revision=plugin["parameterRevision"]!.ToJsonString();bool edited=pluginEdits.GetValueOrDefault(key)!=revision && revision!="0";
            string opened=plugin["guiOpen"]!.ToJsonString();if(pluginWindows.GetValueOrDefault(key)!=opened) {pluginWindows[key]=opened;events.Publish("ambient",new JsonObject { ["kind"]="plugin-gui",["nodeId"]=node,["open"]=plugin["guiOpen"].Copy() });}
            string? state=null;
            try
            {
                if(saveState && plugin["stateDirty"].Flag())state=(await Call("plugin.state",new() { ["nodeId"]=node }))["state"].Text();
                var parts=node.Split('/',2);var expected=profile["nodes"].Array().OfType<JsonObject>().FirstOrDefault(n=>n["id"].Text()==parts[0]);
                if(parts.Length==2)expected=expected?["block"]?["nodes"].Array().OfType<JsonObject>().FirstOrDefault(n=>n["id"].Text()==parts[1]);
                if((edited || state is not null) && expected is not null && routing.StorePluginSnapshot(profile["id"].Text()!,node,edited ? plugin["pluginParams"] as JsonObject : null,state,expected)) {
                    if(edited)expected["params"]!["pluginParams"]=plugin["pluginParams"].Copy();
                    if(state is not null)expected["params"]!["pluginState"]=state;
                }
                pluginEdits[key]=revision;
            }
            catch(ModelException e) {Log("Plugin state: "+e.Message);}
        }
    }
    private async Task Poll()
    {
        var status=(await Call("core.status")).Object();
        var errors=status["sourceErrors"] as JsonObject ?? new();
        if(status["streams"] is JsonObject streams && routing.ActiveProfile() is {} active)
            foreach(var (id,stream) in streams)
                if(stream?["capture"]?["finished"].Boolean()==true && active["nodes"].Array().OfType<JsonObject>().Any(n=>n["id"].Text()==id && n["kind"].Text()=="player" && n["params"]?["on"].Flag()==true))
                    routing.UpdateNode(active["id"].Text()!,id,new JsonObject { ["on"]=false });
        var hw=new JsonObject { ["available"]=true,["version"]=hello["protocol"].Copy(),["started"]=true,["ready"]=true,["platform"]=hello["platform"].Copy(),["active"]=status["active"].Copy(),["error"]=graphError,["sourceErrors"]=errors.DeepClone(),["processId"]=process?.Id,["rate"]=48,["lateQuanta"]=status["lateQuanta"].Copy() };
        lock(stateLock) { nativeState=status;hardware=hw; }
        if(hello["platform"].Text()=="windows" && DateTimeOffset.UtcNow>=nextAmbient) {
            nextAmbient=DateTimeOffset.UtcNow.AddMilliseconds(250);
            try {ambient=(await Call("core.ambient")).Object();}catch(ModelException) {ambient=new();}
        }
        var levels=status["levels"]?.DeepClone() as JsonObject ?? new();levels["__ambient"]=ambient.Copy();
        foreach(var profile in routing.Snapshot()["profiles"].Array())levels[profile!["id"].Text()!] ??=new JsonObject {["nodes"]=new JsonObject()};
        events.Publish("levels",levels);
        string hwKey=hw.ToJsonString();if(hwKey!=lastHardware) { lastHardware=hwKey;events.Publish("hardware",hw); }
        string encodedErrors=errors.ToJsonString();
        if(encodedErrors!=lastErrors)
        {
            lastErrors=encodedErrors;
            foreach(var (nodeId,error) in errors) { events.Publish("source-error",new JsonObject { ["nodeId"]=nodeId,["message"]=error.Copy() });Log($"{nodeId}: {error.Text()}"); }
        }
        await SavePluginChanges(status);
        // Publish recording membership/error changes only. The UI advances its
        // own elapsed-time labels without rebuilding focused controls.
        string recordsKey=string.Join('|',status["recordings"].Array().Select(r=>$"{r?["nodeId"].Text()}:{r?["file"].Text()}:{r?["error"].Text()}"));
        if(recordsKey!=lastRecordings) { lastRecordings=recordsKey;events.Publish("recordings",status["recordings"]); }
    }
    private async Task Run()
    {
        if(executable is null)return;
        var nextDiscovery=DateTimeOffset.MinValue;
        while(!stop.IsCancellationRequested)
        {
            try
            {
                await operations.WaitAsync(stop.Token);
                try
                {
                    if(suspended) {await Task.Delay(100,stop.Token);continue;}
                    if(process is null || process.HasExited) { await Launch();nextDiscovery=DateTimeOffset.MinValue; }
                    bool discover=DateTimeOffset.UtcNow>=nextDiscovery;
                    if(discover) { await Discover();nextDiscovery=DateTimeOffset.UtcNow.AddSeconds(5); }
                    var streams=nativeState["streams"] as JsonObject ?? new();
                    bool retry=discover && graphError is null && ((nativeState["sourceErrors"] as JsonObject)?.Any(e=>streams[e.Key]?["capture"]?["quarantined"].Boolean()!=true)==true || streams.Any(x=>x.Value?.AsObject().Any(y=>y.Value?["running"].Boolean()==false && y.Value?["quarantined"].Boolean()!=true)==true));
                    await Synchronize(retry);await Poll();
                }
                catch { Kill();throw; }
                finally { operations.Release(); }
                await Task.Delay(50,stop.Token);
            }
            catch(OperationCanceledException) when(stop.IsCancellationRequested) { break; }
            catch(Exception e) when(e is IOException or InvalidOperationException or JsonException or ModelException or System.ComponentModel.Win32Exception)
            {
                Log("Audio core unavailable: "+e.Message);
                lock(stateLock) { hardware=new() { ["started"]=false,["ready"]=false,["error"]=e.Message };nativeState=new(); }
                events.Publish("hardware",Hardware);events.Publish("recordings",new JsonArray());
                try { await Task.Delay(2000,stop.Token); } catch(OperationCanceledException) { break; }
            }
        }
    }
    public JsonObject BindNode(JsonObject spec)
    {
        if((spec["kind"] ?? spec["type"]).Text()=="soundcard" && (spec["device"] ?? spec["ref"]) is JsonObject selected)
        {
            var card=Physical["cards"].Array().OfType<JsonObject>().FirstOrDefault(d=>d["id"].Text()==selected["id"].Text() || (selected["uid"].Text() is {} uid && d["uid"].Text()==uid));
            if(card is not null)spec["device"]=card.DeepClone();
        }
        if((spec["kind"] ?? spec["type"]).Text()=="application" && spec["pid"] is null)
        {
            string? name=(spec["app"] ?? spec["name"] ?? spec["ref"]?["name"]).Text();
            string? path=(spec["executablePath"] ?? spec["ref"]?["executablePath"]).Text();
            var matches=Apps.OfType<JsonObject>().Where(a=>path is not null ? string.Equals(a["executablePath"].Text(),path,StringComparison.OrdinalIgnoreCase) : a["name"].Text()==name).ToArray();
            if(matches.Length>1)throw new ModelException("同名应用有多个进程，请先关闭多余实例后重新选择");
            if(matches.Length==1)foreach(var key in new[] { "platform","pid","executablePath","processCreatedAt" })spec[key]=matches[0][key].Copy();
        }
        return spec;
    }
    public async Task<JsonNode> StartRecording(string nodeId)
    {
        await operations.WaitAsync();
        try
        {
            if(suspended)throw new ModelException("audio is suspended");
            await Synchronize();
            if(graphError is not null)throw new ModelException(graphError);
            string file=Path.Combine(recordingsDirectory,$"sonicanvas-{DateTime.Now:yyyy-MM-dd-HH-mm-ss}-{Guid.NewGuid().ToString("N")[..8]}.wav");
            var result=await Call("record.start",new() { ["nodeId"]=nodeId,["file"]=file });await Poll();return result;
        }
        finally { operations.Release(); }
    }
    public async Task<JsonNode> StopRecording(string nodeId)
    {
        await operations.WaitAsync();
        try { var result=await Call("record.stop",new() { ["nodeId"]=nodeId });await Poll();return new JsonObject { ["wav"]=result }; }
        finally { operations.Release(); }
    }
    public JsonArray Files()=>new(Directory.EnumerateFiles(recordingsDirectory,"*.wav").Select(p=>new FileInfo(p)).OrderByDescending(f=>f.LastWriteTimeUtc).Take(100).Select(f=>(JsonNode)new JsonObject { ["file"]=f.FullName,["name"]=f.Name,["size"]=f.Length,["mtime"]=new DateTimeOffset(f.LastWriteTimeUtc).ToUnixTimeMilliseconds() }).ToArray());
    public async Task<JsonNode> Power(bool suspend)
    {
        await operations.WaitAsync(stop.Token);
        try
        {
            if(suspend==suspended)return new JsonObject {["suspended"]=suspended};
            if(suspend)
            {
                suspended=true;resumeRecorders.Clear();
                if(process is not null && !process.HasExited)
                {
                    var status=(await Call("core.status")).Object();
                    foreach(var record in status["recordings"] as JsonArray ?? [])if(record?["nodeId"].Text() is {} id)resumeRecorders.Add(id);
                    await SavePluginChanges(status,true);await Call("graph.set",new() {["profile"]=null});await takeover.RestoreAll();
                }
                appliedProfile=null;appliedGraph=null;
                lock(stateLock) {nativeState=new();hardware=new() {["started"]=true,["ready"]=true,["suspended"]=true};}
                events.Publish("hardware",Hardware);events.Publish("recordings",new JsonArray());
                Log("System suspend: audio released; recordings finalized. Resume continues in new WAV files.");
            }
            else
            {
                suspended=false;await Launch();await Discover();await Synchronize();
                var profile=routing.ActiveProfile();
                foreach(string id in resumeRecorders)
                    if(profile?["nodes"].Array().Any(n=>n?["id"].Text()==id && n?["kind"].Text()=="recorder")==true)
                    {
                        string file=Path.Combine(recordingsDirectory,$"sonicanvas-{DateTime.Now:yyyy-MM-dd-HH-mm-ss}-resumed-{Guid.NewGuid().ToString("N")[..8]}.wav");
                        try {await Call("record.start",new() {["nodeId"]=id,["file"]=file});}catch(ModelException e) {Log("Resume recording: "+e.Message);}
                    }
                resumeRecorders.Clear();await Poll();Log("System resume: endpoints rediscovered and active profile restored.");
            }
            return new JsonObject {["suspended"]=suspended};
        }
        catch {Kill();throw;}
        finally {operations.Release();}
    }
    public string OwnRecording(string file)
    {
        var full=Path.GetFullPath(file);
        if(!string.Equals(Path.GetDirectoryName(full),recordingsDirectory,OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal) || Path.GetExtension(full)!=".wav" || !File.Exists(full))throw new ModelException("recording file not found");
        if(new FileInfo(full).LinkTarget is not null)throw new ModelException("recording symlinks are not allowed");return full;
    }
    private async Task<JsonNode> ShutdownCore() {await SavePluginChanges((await Call("core.status")).Object(),true);await takeover.RestoreAll();return await Call("core.shutdown");}
    public async ValueTask DisposeAsync()
    {
        // Let the worker finish its current request before sending shutdown;
        // stopping the token first would cancel the protocol's graceful flush.
        if(executable is not null)
        {
            await operations.WaitAsync();
            try { if(process is not null && !process.HasExited)await ShutdownCore(); }
            catch(Exception e) when(e is IOException or OperationCanceledException or InvalidOperationException or ModelException) { }
            finally { stop.Cancel();operations.Release(); }
        }
        else stop.Cancel();
        if(worker is not null)await worker;
        Kill();if(stderrReader is not null)await stderrReader;
        // Nothing remains to recover after a clean restore. Join the guardian
        // before releasing the journal lock; retain it when recovery is pending.
        if(routeGuardian is not null && takeover.Status["leases"].Array().Count==0)
            try {if(!routeGuardian.HasExited)routeGuardian.Kill();await routeGuardian.WaitForExitAsync();}catch(InvalidOperationException) {}
        operations.Dispose();stop.Dispose();takeover.Dispose();routeGuardian?.Dispose();
    }
}
