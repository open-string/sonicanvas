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
    if(args[i]=="--help") { Console.WriteLine("sonicanvasd --home DIR --web DIR [--port 18439]\nWindows control plane; --contract reads model requests from stdin.");return; }
    if(args[i] is not ("--home" or "--web" or "--port") || i+1>=args.Length || !options.TryAdd(args[i],args[++i]))throw new ArgumentException("unknown, duplicate or incomplete option");
}
int port=options.TryGetValue("--port",out var portText) && int.TryParse(portText,out var parsed) ? parsed : 18439;
if(port<1024 || port>65535)throw new ArgumentException("port must be 1024..65535");
string home=Path.GetFullPath(options.GetValueOrDefault("--home") ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"Sonicanvas"));
string web=Path.GetFullPath(options.GetValueOrDefault("--web") ?? Path.Combine(AppContext.BaseDirectory,"web"));
if(!File.Exists(Path.Combine(web,"index.html")))throw new ArgumentException("web directory must contain index.html");
using var routing=new RoutingEngine(home);
var events=new EventHub();routing.Changed+=snapshot=>events.Publish("profiles",snapshot);
var builder=WebApplication.CreateBuilder();
builder.WebHost.ConfigureKestrel(k=> { k.Listen(IPAddress.Loopback,port);k.Limits.MaxRequestBodySize=4*1024*1024; });
var app=builder.Build();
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

app.MapGet("/api/health",()=>Ok(new JsonObject { ["ok"]=true,["app"]="sonicanvas",["version"]=3,["appVersion"]="1.1.0-windows-dev",["platform"]="windows",["hardware"]=false,["profiles"]=routing.Snapshot()["profiles"].Array().Count,["activeProfileId"]=routing.Snapshot()["meta"]?["activeProfileId"].Copy() }));
app.MapGet("/api/capabilities",()=>Ok(new JsonObject { ["platform"]="windows",["configVersion"]=4,["graphEditing"]=true,["profileExchange"]=true,["blockExchange"]=true,["audioGraph"]=false,["virtualDeviceCreate"]=false,["pluginFormats"]=new JsonArray() }));
app.MapGet("/api/profiles",()=>Ok(routing.Snapshot()));
app.MapPost("/api/profiles",async (HttpRequest r)=>Ok(routing.AddProfile(await Body(r)),201));
app.MapGet("/api/profiles/{id}",(string id)=>Ok(routing.GetProfile(id)));
app.MapPatch("/api/profiles/{id}",async (string id,HttpRequest r)=>Ok(routing.UpdateProfile(id,await Body(r))));
app.MapDelete("/api/profiles/{id}",(string id)=>Ok(routing.RemoveProfile(id)));
app.MapPost("/api/profiles/{id}/activate",(string id)=>Ok(routing.UpdateProfile(id,new JsonObject { ["active"]=true })));
app.MapGet("/api/profiles/{id}/export",(string id)=>
{
    var p=routing.GetProfile(id);return Results.Json(new JsonObject { ["app"]="sonicanvas",["exportedAt"]=DateTimeOffset.UtcNow.ToString("O"),["profile"]=J.Obj(("name",p["name"]),("nodes",p["nodes"]),("edges",p["edges"])) });
});
app.MapPost("/api/profiles/import",async (HttpRequest r)=> { var b=await Body(r);return Ok(routing.ImportProfile((b["profile"] ?? b).Object()),201); });
app.MapPost("/api/profiles/{id}/nodes",async (string id,HttpRequest r)=>Ok(routing.AddNode(id,await Body(r)),201));
app.MapPatch("/api/profiles/{id}/nodes/{node}",async (string id,string node,HttpRequest r)=>Ok(routing.UpdateNode(id,node,await Body(r))));
app.MapDelete("/api/profiles/{id}/nodes/{node}",(string id,string node)=>Ok(routing.RemoveNode(id,node)));
app.MapPost("/api/profiles/{id}/nodes/{node}/dissolve",(string id,string node)=>Ok(routing.DissolveBlock(id,node)));
app.MapPost("/api/profiles/{id}/edges",async (string id,HttpRequest r)=>Ok(routing.AddEdge(id,await Body(r)),201));
app.MapPatch("/api/profiles/{id}/edges/{edge}",async (string id,string edge,HttpRequest r)=>Ok(routing.UpdateEdge(id,edge,await Body(r))));
app.MapDelete("/api/profiles/{id}/edges/{edge}",(string id,string edge)=>Ok(routing.RemoveEdge(id,edge)));
app.MapPost("/api/undo",()=>Ok(routing.Undo()));app.MapPost("/api/redo",()=>Ok(routing.Undo(true)));
app.MapGet("/api/blocks",()=>Ok(routing.ListBlocks()));
app.MapPost("/api/blocks",async (HttpRequest r)=>
{
    var b=await Body(r);return Ok(routing.SaveBlock(J.Required(b["profileId"],"profileId is required"),(b["nodeIds"] as JsonArray ?? []).Select(x=>J.Required(x,"node id required")).ToArray(),b["name"].Text()),201);
});
app.MapGet("/api/blocks/{id}/export",(string id)=>
{
    var b=routing.GetBlock(id);return Results.Json(new JsonObject { ["app"]="sonicanvas",["kind"]="block",["exportedAt"]=DateTimeOffset.UtcNow.ToString("O"),["block"]=J.Obj(("name",b["name"]),("nodes",b["nodes"]),("edges",b["edges"])) });
});
app.MapPost("/api/blocks/import",async (HttpRequest r)=> { var b=await Body(r);return Ok(routing.ImportBlock((b["block"] ?? b).Object()),201); });
app.MapDelete("/api/blocks/{id}",(string id)=>Ok(routing.RemoveBlock(id)));
app.MapGet("/api/preferences",()=>Ok(routing.Preferences()));
app.MapPut("/api/preferences",async (HttpRequest r)=> { var p=routing.UpdatePreferences(await Body(r));events.Publish("preferences",p);return Ok(p); });
app.MapGet("/api/events",(HttpContext c)=>events.Connect(c,routing));
app.MapGet("/api/events/log",()=>Ok(new JsonObject { ["events"]=new JsonArray() }));
app.MapPost("/api/log",async (HttpRequest r)=> { var b=await Body(r);app.Logger.LogInformation("GUI: {Message}",b["message"].Text());return Ok(new JsonObject { ["logged"]=true }); });
// Explicit discovery state while the native graph protocol is being integrated.
app.MapGet("/api/physical",()=>Ok(new JsonObject { ["inputs"]=new JsonArray(),["outputs"]=new JsonArray(),["cards"]=new JsonArray() }));
app.MapGet("/api/apps",()=>Ok(new JsonArray()));
app.MapGet("/api/hardware",()=>Ok(new JsonObject { ["started"]=false,["ready"]=false,["error"]="Windows native graph integration pending" }));
app.MapGet("/api/system-audio",()=>Ok(new JsonObject { ["active"]=false }));
app.MapGet("/api/permissions",()=>Ok(new JsonObject { ["available"]=false,["platform"]="windows" }));
app.MapGet("/api/vdevices",()=>Ok(new JsonObject { ["driver"]=false,["devices"]=new JsonArray() }));
app.MapGet("/api/record/status",()=>Ok(new JsonArray()));
app.MapGet("/api/record/files",()=>Ok(new JsonArray()));
app.MapGet("/api/plugins",()=>Ok(new JsonObject { ["plugins"]=new JsonArray(),["available"]=false }));
app.MapGet("/api/midi",()=>Ok(new JsonObject { ["devices"]=new JsonArray(),["destinations"]=new JsonArray(),["available"]=false }));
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
