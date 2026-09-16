// SPDX-License-Identifier: MIT
using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;
using Sonicanvas;

if(args.Length==1 && args[0]=="--contract")
{
    using var engine=new RoutingEngine();
    string? line;
    while((line=Console.ReadLine()) is not null)
    {
        try
        {
            var request=JsonNode.Parse(line).Object();string op=request["op"].Text() ?? "";var spec=request["spec"] as JsonObject ?? new();
            JsonNode result=op switch
            {
                "node"=>Model.Node(spec),
                "edge"=>Model.Edge(spec),
                "ports"=>new JsonObject { ["in"]=Model.InPorts(spec),["out"]=Model.OutPorts(spec),["midiIn"]=Model.MidiIn(spec),["midiOut"]=Model.MidiOut(spec) },
                "profile.add"=>engine.AddProfile(spec),
                "profile.import"=>engine.ImportProfile(spec),
                "snapshot"=>engine.Snapshot(),
                _=>throw new ModelException("unknown contract operation")
            };
            Console.WriteLine(new JsonObject { ["ok"]=true,["data"]=result }.ToJsonString());
        }
        catch(Exception e) { Console.WriteLine(new JsonObject { ["ok"]=false,["error"]=e.Message }.ToJsonString()); }
    }
    return;
}

var options=new Dictionary<string,string>();
for(int i=0;i<args.Length;i++)
{
    if(args[i]=="--help") { Console.WriteLine("sonicanvasd --home DIR --web DIR [--port 18439] [--native EXE]\nWindows control plane; --contract reads model requests from stdin.");return; }
    if(args[i] is not ("--home" or "--web" or "--port" or "--native") || i+1>=args.Length || !options.TryAdd(args[i],args[++i]))throw new ArgumentException("unknown, duplicate or incomplete option");
}
int port=options.TryGetValue("--port",out var portText) && int.TryParse(portText,out var parsed) ? parsed : 18439;
if(port<1024 || port>65535)throw new ArgumentException("port must be 1024..65535");
string home=Path.GetFullPath(options.GetValueOrDefault("--home") ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"Sonicanvas"));
string web=Path.GetFullPath(options.GetValueOrDefault("--web") ?? Path.Combine(AppContext.BaseDirectory,"web"));
if(!File.Exists(Path.Combine(web,"index.html")))throw new ArgumentException("web directory must contain index.html");
using var routing=new RoutingEngine(home);
var events=new EventHub();routing.Changed+=snapshot=>events.Publish("profiles",snapshot);
string native=options.GetValueOrDefault("--native") ?? Path.Combine(AppContext.BaseDirectory,"sc-audio-win.exe");
await using var audio=new NativeAudio(routing,events,home,native);
audio.Start();
var pluginCatalog=new PluginCatalog(native);
var virtualCards=new VirtualCards(audio,routing,native);
var builder=WebApplication.CreateBuilder();
builder.Logging.AddFilter("Microsoft.AspNetCore",LogLevel.Warning);
builder.WebHost.ConfigureKestrel(k=> { k.Listen(IPAddress.Loopback,port);k.Limits.MaxRequestBodySize=16*1024*1024; });
var app=builder.Build();
string appVersion="1.1.0-windows-preview.8";
try {
    string buildInfo=Path.Combine(AppContext.BaseDirectory,"BUILD-INFO.json");
    if(File.Exists(buildInfo) && JsonNode.Parse(File.ReadAllText(buildInfo))?["version"].Text() is {Length:>0} packagedVersion)appVersion=packagedVersion;
} catch(Exception e) when(e is IOException or JsonException) {app.Logger.LogWarning("Build metadata could not be read: {Message}",e.Message);}
string instanceId=Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(Environment.GetEnvironmentVariable("SONICANVAS_SHUTDOWN_TOKEN") ?? Guid.NewGuid().ToString())));
string endpointFile=Path.Combine(home,"endpoint.json");
app.Lifetime.ApplicationStarted.Register(()=> {
    string temp=endpointFile+"."+Guid.NewGuid()+".tmp";
    File.WriteAllText(temp,JsonSerializer.Serialize(new { port,instanceId,processId=Environment.ProcessId }));File.Move(temp,endpointFile,true);
});
app.Lifetime.ApplicationStopped.Register(()=> {try {if(JsonNode.Parse(File.ReadAllText(endpointFile))?["instanceId"]?.ToString()==instanceId)File.Delete(endpointFile);}catch(IOException){} });
app.Use(async (context,next)=>
{
    try
    {
        var host=context.Request.Host;
        if(host.Port!=port || host.Host is not ("127.0.0.1" or "localhost"))
        { context.Response.StatusCode=403;await context.Response.WriteAsJsonAsync(new { ok=false,error="invalid Host" });return; }
        if(context.Request.Headers.TryGetValue("Origin",out var origin) &&
            (!Uri.TryCreate(origin.ToString(),UriKind.Absolute,out var uri) || uri.Scheme!="http" || uri.Authority!=host.Value))
        { context.Response.StatusCode=403;await context.Response.WriteAsJsonAsync(new { ok=false,error="invalid Origin" });return; }
        context.Response.Headers["X-Content-Type-Options"]="nosniff";
        context.Response.Headers.CacheControl="no-store";
        context.Response.Headers["X-Frame-Options"]="DENY";
        await next(context);
    }
    catch(Exception e) when(e is ModelException or JsonException or IOException or UnauthorizedAccessException or InvalidOperationException)
    {
        if(context.Response.HasStarted) { context.Abort();return; }
        context.Response.StatusCode=e is ModelException && e.Message.Contains("not found",StringComparison.Ordinal) ? 404 : 400;
        await context.Response.WriteAsJsonAsync(new { ok=false,error=e.Message });
    }
});
static IResult Ok(JsonNode? data,int status=200)=>Results.Json(new JsonObject { ["ok"]=true,["data"]=data.Copy() },statusCode:status);
static async Task<JsonObject> Body(HttpRequest request)=>request.ContentLength==0 ? new() : (await JsonNode.ParseAsync(request.Body,cancellationToken:request.HttpContext.RequestAborted)).Object();
static IResult Unavailable(string capability)=>Results.Json(new { ok=false,error=$"Windows {capability} is not implemented in this build",code="CAPABILITY_UNAVAILABLE" },statusCode:501);

app.MapPost("/api/shell/shutdown",(HttpContext context)=>
{
    string? token=Environment.GetEnvironmentVariable("SONICANVAS_SHUTDOWN_TOKEN");
    if(string.IsNullOrEmpty(token) || context.Request.Headers["X-Sonicanvas-Shell"].ToString()!=token)return Results.StatusCode(403);
    context.Response.OnCompleted(()=> { app.Lifetime.StopApplication();return Task.CompletedTask; });
    return Ok(new JsonObject { ["stopping"]=true });
});
app.MapPost("/api/shell/power",async (HttpContext c)=>
{
    string? token=Environment.GetEnvironmentVariable("SONICANVAS_SHUTDOWN_TOKEN");
    if(string.IsNullOrEmpty(token) || c.Request.Headers["X-Sonicanvas-Shell"].ToString()!=token)return Results.StatusCode(403);
    var b=await Body(c.Request);string? action=b["action"].Text();
    if(action is not ("suspend" or "resume"))throw new ModelException("power action must be suspend or resume");
    return Ok(await audio.Power(action=="suspend"));
});
app.MapGet("/api/health",()=>Ok(new JsonObject { ["ok"]=true,["app"]="sonicanvas",["instanceId"]=instanceId,["processId"]=Environment.ProcessId,["version"]=3,["appVersion"]=appVersion,["platform"]="windows",["dataDirectory"]=home,["logDirectory"]=Path.Combine(home,"logs"),["hardware"]=audio.Hardware["ready"].Flag(),["profiles"]=routing.Snapshot()["profiles"].Array().Count,["activeProfileId"]=routing.Snapshot()["meta"]?["activeProfileId"].Copy() }));
app.MapGet("/api/capabilities",()=>Ok(new JsonObject { ["platform"]="windows",["configVersion"]=4,["graphEditing"]=true,["profileExchange"]=true,["blockExchange"]=true,["audioGraph"]=audio.Hardware["ready"].Flag(),["virtualDeviceCreate"]=virtualCards.CanManage,["pluginFormats"]=new JsonArray("clap","vst3","lv2") }));
app.MapGet("/api/profiles",()=>Ok(routing.Snapshot()));
app.MapPost("/api/profiles",async (HttpRequest r)=>Ok(routing.AddProfile(await Body(r)),201));
app.MapGet("/api/profiles/{id}",(string id)=>Ok(routing.GetProfile(id)));
app.MapPatch("/api/profiles/{id}",async (string id,HttpRequest r)=>Ok(routing.UpdateProfile(id,await Body(r))));
app.MapDelete("/api/profiles/{id}",(string id)=>Ok(routing.RemoveProfile(id)));
app.MapPost("/api/profiles/{id}/activate",(string id)=>Ok(routing.UpdateProfile(id,new JsonObject { ["active"]=true })));
app.MapGet("/api/profiles/{id}/export",async (string id)=>
{
    await audio.FlushPluginState();var p=routing.GetProfile(id);return Results.Json(new JsonObject { ["app"]="sonicanvas",["exportedAt"]=DateTimeOffset.UtcNow.ToString("O"),["profile"]=J.Obj(("name",p["name"]),("nodes",p["nodes"]),("edges",p["edges"])) });
});
app.MapPost("/api/profiles/import",async (HttpRequest r)=> { var b=await Body(r);return Ok(routing.ImportProfile((b["profile"] ?? b).Object()),201); });
app.MapPost("/api/profiles/{id}/nodes",async (string id,HttpRequest r)=>Ok(routing.AddNode(id,audio.BindNode(await Body(r))),201));
app.MapPatch("/api/profiles/{id}/nodes/{node}",async (string id,string node,HttpRequest r)=> {
    var body=await Body(r);var current=routing.GetNode(id,node);NodePatch.Apply((JsonObject)current.DeepClone(),body);
    if(current["kind"].Text()=="application" && body["muteOriginal"].Flag())await virtualCards.EnsureIngress();
    if(current["kind"].Text()=="soundcard" && current["ref"]?["uid"].Text() is {} uid && (body.ContainsKey("name") || body.ContainsKey("channels")) && audio.Physical["cards"].Array().Any(c=>c?["uid"].Text()==uid && c?["managed"].Flag()==true))await virtualCards.Change("configure",uid,body);
    return Ok(routing.UpdateNode(id,node,body));
});
app.MapDelete("/api/profiles/{id}/nodes/{node}",(string id,string node)=>Ok(routing.RemoveNode(id,node)));
app.MapPost("/api/profiles/{id}/nodes/{node}/dissolve",(string id,string node)=>Ok(routing.DissolveBlock(id,node)));
app.MapPost("/api/profiles/{id}/edges",async (string id,HttpRequest r)=>Ok(routing.AddEdge(id,await Body(r)),201));
app.MapPatch("/api/profiles/{id}/edges/{edge}",async (string id,string edge,HttpRequest r)=>Ok(routing.UpdateEdge(id,edge,await Body(r))));
app.MapDelete("/api/profiles/{id}/edges/{edge}",(string id,string edge)=>Ok(routing.RemoveEdge(id,edge)));
app.MapPost("/api/undo",()=>Ok(routing.Undo()));app.MapPost("/api/redo",()=>Ok(routing.Undo(true)));
app.MapGet("/api/blocks",()=>Ok(routing.ListBlocks()));
app.MapPost("/api/blocks",async (HttpRequest r)=>
{
    var b=await Body(r);await audio.FlushPluginState();return Ok(routing.SaveBlock(J.Required(b["profileId"],"profileId is required"),(b["nodeIds"] as JsonArray ?? []).Select(x=>J.Required(x,"node id required")).ToArray(),b["name"].Text()),201);
});
app.MapGet("/api/blocks/{id}/export",(string id)=>
{
    var b=routing.GetBlock(id);return Results.Json(new JsonObject { ["app"]="sonicanvas",["kind"]="block",["exportedAt"]=DateTimeOffset.UtcNow.ToString("O"),["block"]=J.Obj(("name",b["name"]),("nodes",b["nodes"]),("edges",b["edges"])) });
});
app.MapPost("/api/blocks/import",async (HttpRequest r)=> { var b=await Body(r);return Ok(routing.ImportBlock((b["block"] ?? b).Object()),201); });
app.MapDelete("/api/blocks/{id}",(string id)=>Ok(routing.RemoveBlock(id)));
app.MapGet("/api/preferences",()=>Ok(routing.Preferences()));
app.MapPut("/api/preferences",async (HttpRequest r)=> { var p=routing.UpdatePreferences(await Body(r));events.Publish("preferences",p);return Ok(p); });
app.MapGet("/api/events",(HttpContext c)=>events.Connect(c,routing,app.Lifetime.ApplicationStopping));
app.MapGet("/api/events/log",()=>Ok(new JsonObject { ["events"]=audio.Logs }));
app.MapPost("/api/log",async (HttpRequest r)=> { var b=await Body(r);app.Logger.LogInformation("GUI: {Message}",b["message"].Text());return Ok(new JsonObject { ["logged"]=true }); });
app.MapGet("/api/physical",()=>Ok(audio.Physical));
app.MapPost("/api/devices/control",async (HttpRequest r)=>Ok(await audio.DeviceControl("device.control",await Body(r))));
app.MapPost("/api/system/default",async (HttpRequest r)=>Ok(await audio.DeviceControl("system.setDefault",await Body(r))));
app.MapGet("/api/apps/icon",async (HttpRequest r)=> { var image=await audio.Command("app.icon",new JsonObject { ["name"]=r.Query["name"].ToString() });return Results.File(Convert.FromBase64String(image["png"]!.GetValue<string>()),"image/png"); });
app.MapGet("/api/apps",()=>Ok(audio.Apps));
app.MapGet("/api/hardware",()=>Ok(audio.Hardware));
app.MapGet("/api/diagnostics",()=>Ok(audio.Diagnostics));
app.MapPost("/api/compatibility/probe",async ()=>Ok(await audio.Command("core.compatibility")));
app.MapGet("/api/driver/status",async ()=>Ok(await virtualCards.Status()));
app.MapPost("/api/driver/repair",async ()=>Ok(await virtualCards.Repair()));
app.MapGet("/api/system-audio",()=>Ok(new JsonObject { ["active"]=routing.ActiveProfile()?["nodes"].Array().Any(n=>n?["kind"].Text()=="system") ?? false }));
app.MapPost("/api/system-audio",async (HttpRequest request)=>
{
    var body=await Body(request);string id=J.Required(body["profileId"] ?? routing.ActiveProfile()?["id"],"profileId is required");
    if(body["action"].Text()=="off")return Ok(routing.UpdateProfile(id,new JsonObject { ["active"]=false }));
    if(body["action"].Text()!="on")throw new ModelException("action must be on or off");
    var profile=routing.GetProfile(id);
    var source=profile["nodes"].Array().OfType<JsonObject>().FirstOrDefault(n=>n["kind"].Text()=="system");
    if(source is null)
    {
        source=routing.AddNode(id,new JsonObject { ["kind"]="system",["name"]="系统声音",["pinned"]=true,["x"]=36,["y"]=36 }).Object();
        var recorder=routing.AddNode(id,new JsonObject { ["kind"]="recorder",["name"]="系统录音",["inChannels"]=2,["pinned"]=true,["x"]=390,["y"]=36 }).Object();
        for(int channel=0;channel<2;channel++)routing.AddEdge(id,new JsonObject { ["from"]=new JsonObject { ["node"]=source["id"].Copy(),["ch"]=channel },["to"]=new JsonObject { ["node"]=recorder["id"].Copy(),["ch"]=channel } });
    }
    routing.UpdateProfile(id,new JsonObject { ["active"]=true });return Ok(new JsonObject { ["active"]=true,["mode"]="process-loopback-exclude-self" });
});
app.MapPost("/api/permissions/open-settings",()=>
{
    if(!OperatingSystem.IsWindows())return Unavailable("Windows privacy settings");
    System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo("ms-settings:privacy-microphone") { UseShellExecute=true })?.Dispose();
    return Ok(new JsonObject { ["opened"]=true });
});
app.MapGet("/api/permissions",()=>Ok(new JsonObject { ["available"]=false,["platform"]="windows",["mic"]="unknown",["audioCapture"]="notRequired" }));
app.MapGet("/api/vdevices",async ()=>Ok(await virtualCards.Status()));
app.MapPost("/api/vdevices",async (HttpRequest r)=>Ok(await virtualCards.Change("create",null,await Body(r)),201));
app.MapPatch("/api/vdevices/{uid}",async (string uid,HttpRequest r)=>Ok(await virtualCards.Change("configure",uid,await Body(r))));
app.MapDelete("/api/vdevices/{uid}",async (string uid)=>Ok(await virtualCards.Change("remove",uid,new())));
app.MapGet("/api/record/status",()=>Ok(audio.Recordings));
app.MapPost("/api/record/start",async (HttpRequest r)=>Ok(await audio.StartRecording(J.Required((await Body(r))["nodeId"],"nodeId is required"))));
app.MapPost("/api/record/stop",async (HttpRequest r)=>Ok(await audio.StopRecording(J.Required((await Body(r))["nodeId"],"nodeId is required"))));
app.MapGet("/api/record/files",()=>Ok(audio.Files()));
app.MapGet("/api/record/download",(string file)=>Results.File(audio.OwnRecording(file),"audio/wav",Path.GetFileName(file),enableRangeProcessing:true));
app.MapPost("/api/record/reveal",async (HttpRequest r)=>
{
    string file=audio.OwnRecording(J.Required((await Body(r))["file"],"file is required"));
    if(!OperatingSystem.IsWindows())return Unavailable("Explorer reveal");
    var info=new System.Diagnostics.ProcessStartInfo("explorer.exe") { UseShellExecute=false };
    info.ArgumentList.Add("/select,"+file);System.Diagnostics.Process.Start(info)?.Dispose();return Ok(new JsonObject { ["file"]=file });
});
app.MapGet("/api/plugins",async (HttpRequest r)=>Ok(await pluginCatalog.Scan(r.Query["refresh"]=="1")));
app.MapPost("/api/profiles/{id}/nodes/{node}/plugin-replace/preview",async (string id,string node,HttpRequest r)=> {
    var b=await Body(r);await audio.FlushPluginState();return Ok(routing.PreviewPluginReplacement(id,node,await pluginCatalog.Resolve(b["plugin"].Object())));
});
app.MapPost("/api/profiles/{id}/nodes/{node}/plugin-replace",async (string id,string node,HttpRequest r)=> {
    var b=await Body(r);return Ok(routing.ReplacePlugin(id,node,await pluginCatalog.Resolve(b["plugin"].Object()),b["expected"].Object()));
});
app.MapPost("/api/profiles/{id}/nodes/{node}/plugin-gui",async (string id,string node,HttpRequest r)=>
{
    if(routing.ActiveProfile()?["id"].Text()!=id)throw new ModelException("plugin editor requires the active profile");
    var body=await Body(r);body["nodeId"]=node;var result=await audio.Command("plugin.gui",body);events.Publish("ambient",new JsonObject { ["kind"]="plugin-gui",["nodeId"]=node,["open"]=result["open"].Copy() });return Ok(result);
});
app.MapPost("/api/profiles/{id}/nodes/{node}/plugin-retry",async (string id,string node)=> {
    var n=routing.GetProfile(id)["nodes"].Array().OfType<JsonObject>().FirstOrDefault(n=>n["id"].Text()==node && n["kind"].Text()=="plugin") ?? throw new ModelException("plugin not found");
    return Ok(await audio.Command("plugin.retry",new JsonObject { ["nodeId"]=node,["parameters"]=n["params"].Copy() }));
});
app.MapPost("/api/profiles/{id}/nodes/{node}/plugin-state",async (string id,string node)=>
{
    if(routing.ActiveProfile()?["id"].Text()!=id)throw new ModelException("plugin state requires the active profile");
    return Ok(await audio.Command("plugin.state",new JsonObject { ["nodeId"]=node }));
});
app.MapGet("/api/midi",async ()=>Ok(await audio.Command("midi.list")));
app.MapPost("/api/midi/send",async (HttpRequest r)=>Ok(await audio.Command("midi.send",await Body(r))));
app.MapPost("/api/midi/keys",async (HttpRequest r)=>Ok(await audio.Command("midi.note",await Body(r))));
app.Map("/api/{**rest}",(HttpRequest r)=>Unavailable(r.Path));
app.MapGet("/{**path}",(string? path)=>
{
    string candidate=Path.GetFullPath(Path.Combine(web,string.IsNullOrEmpty(path) ? "index.html" : path));
    if(!candidate.StartsWith(web+Path.DirectorySeparatorChar,StringComparison.Ordinal) || !File.Exists(candidate))return Results.NotFound();
    string mime=Path.GetExtension(candidate).ToLowerInvariant() switch { ".html"=>"text/html", ".js"=>"text/javascript", ".css"=>"text/css", ".svg"=>"image/svg+xml", ".png"=>"image/png", ".json"=>"application/json", ".ico"=>"image/x-icon", _=>"application/octet-stream" };
    return Results.File(candidate,mime);
});
app.Lifetime.ApplicationStarted.Register(()=>Console.WriteLine($"SONICANVAS_READY http://127.0.0.1:{port}"));
await app.RunAsync();
