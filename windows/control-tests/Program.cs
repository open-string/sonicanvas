// SPDX-License-Identifier: MIT
using System.Text.Json.Nodes;
using Sonicanvas;

int checks=0;
void Check(bool value,string message) { checks++;if(!value)throw new Exception(message); }
void Reject(Action action,string contains)
{
    try { action(); } catch(Exception e) { Check(e.Message.Contains(contains,StringComparison.OrdinalIgnoreCase),$"expected {contains}, got {e.Message}");return; }
    throw new Exception("expected failure: "+contains);
}
JsonObject Obj(string json)=>JsonNode.Parse(json)!.AsObject();
string Id(JsonNode n)=>n["id"]!.GetValue<string>();
JsonObject Edge(string f,string t,int fc=0,int tc=0)=>new() { ["from"]=new JsonObject { ["node"]=f,["ch"]=fc },["to"]=new JsonObject { ["node"]=t,["ch"]=tc } };
using(var e=new RoutingEngine())
{
    string a=Id(e.AddProfile(Obj("{\"name\":\"Meeting 递归\",\"active\":true}")));
    string b=Id(e.AddProfile(Obj("{\"name\":\"Music\"}")));
    Check(Id(e.GetProfile("meeting 递归"))==a,"name resolution");Check(Id(e.GetProfile(a[..8]))==a,"prefix resolution");
    e.UpdateProfile(b,Obj("{\"active\":true}"));Check(Id(e.ActiveProfile()!)==b,"single active profile");
    string tone=Id(e.AddNode(a,Obj("{\"kind\":\"tone\",\"on\":true,\"channels\":2}")));
    string mix=Id(e.AddNode(a,Obj("{\"kind\":\"mixer\",\"inChannels\":4}")));
    string rec=Id(e.AddNode(a,Obj("{\"kind\":\"recorder\",\"inChannels\":2}")));
    e.AddEdge(a,Edge(tone,mix));e.AddEdge(a,Edge(tone,mix,1,1));e.AddEdge(a,Edge(mix,rec));
    Check(e.GetProfile(a)["edges"].Array().Count==3,"channel-level routing");
    var before=e.Snapshot();Reject(()=>e.AddEdge(a,Edge(tone,mix)),"连线已存在");Check(JsonNode.DeepEquals(before,e.Snapshot()),"failed mutation preserves snapshot/history");
    Reject(()=>e.AddEdge(a,Edge(tone,mix,3)),"源端口越界");
    e.UpdateNode(a,mix,Obj("{\"inputGain\":{\"port\":1,\"volume\":0.25}}"));
    var mixer=e.GetProfile(a)["nodes"].Array().First(n=>n!["id"].Text()==mix)!;
    Check(mixer["params"]!["inputGains"]![1].Number()==.25,"mixer per-port gain");
    e.UpdateNode(a,tone,Obj("{\"channels\":1}"));Check(e.GetProfile(a)["edges"].Array().Count==2,"prune removed channel");
    string first=Id(e.AddNode(a,Obj("{\"kind\":\"filter\"}"))),second=Id(e.AddNode(a,Obj("{\"kind\":\"filter\"}")));
    var link=e.AddEdge(a,Edge(first,second));Reject(()=>e.AddEdge(a,Edge(second,first)),"feedback");
    e.UpdateEdge(a,Id(link),Obj("{\"muted\":true}"));e.AddEdge(a,Edge(second,first));
    Reject(()=>e.UpdateEdge(a,Id(link),Obj("{\"muted\":false}")),"feedback");
    Thread.Sleep(650);
    e.RemoveNode(a,rec);Check(e.GetProfile(a)["edges"].Array().All(x=>x?["to"]?["node"].Text()!=rec),"delete cascades");
    e.Undo();Check(e.GetProfile(a)["nodes"].Array().Any(x=>x?["id"].Text()==rec),"undo restores node and routes");
    var withRedo=e.Snapshot();Reject(()=>e.AddNode(a,Obj("{\"kind\":\"invalid\"}")),"kind");Check(JsonNode.DeepEquals(withRedo,e.Snapshot()),"failed request preserves redo");
    e.Undo(true);Check(!e.GetProfile(a)["nodes"].Array().Any(x=>x?["id"].Text()==rec),"redo deletion");
    var clone=e.Snapshot();clone["profiles"].Array().Clear();Check(e.Snapshot()["profiles"].Array().Count==2,"snapshot cannot mutate engine");
    e.RemoveProfile(b);Check(e.ActiveProfile() is null,"deleting active profile stops it");
    string app=Id(e.AddNode(a,Obj("{\"kind\":\"application\",\"app\":\"Player\",\"pid\":123,\"platform\":\"windows\"}")));
    Reject(()=>e.AddEdge(a,Edge(tone,app)),"无法直接向应用");
    Reject(()=>e.AddNode(a,Obj("{\"kind\":\"application\",\"app\":\"Player\"}")),"已存在");
    var imported=e.ImportProfile(e.GetProfile(a));Check(imported["nodes"].Array().Count==e.GetProfile(a)["nodes"].Array().Count,"profile import retains all valid nodes");
    var importedApp=imported["nodes"].Array().First(n=>n!["kind"].Text()=="application")!;
    Check(importedApp["ref"]!["pid"].Rounded()==123,"Windows application identity survives import");
}
using(var e=new RoutingEngine())
{
    string p=Id(e.AddProfile(Obj("{\"name\":\"Block\"}")));
    string source=Id(e.AddNode(p,Obj("{\"kind\":\"tone\",\"x\":30,\"y\":40}")));
    string filter=Id(e.AddNode(p,Obj("{\"kind\":\"filter\",\"x\":320,\"y\":40}")));
    string outNode=Id(e.AddNode(p,Obj("{\"kind\":\"recorder\"}")));
    e.AddEdge(p,Edge(source,filter));e.AddEdge(p,Edge(source,filter,1,1));
    var block=e.SaveBlock(p,[source,filter],"Tone filter");
    Check(block["inputs"].Array().Count==0 && block["outputs"].Array().Count==2,"derive exposed Block ports");
    string inst=Id(e.AddNode(p,new JsonObject { ["kind"]="block",["blockId"]=Id(block),["x"]=500,["y"]=300 }));
    e.AddEdge(p,Edge(inst,outNode,1,1));e.RemoveBlock(Id(block));
    Check(e.GetProfile(p)["nodes"].Array().First(n=>n!["id"].Text()==inst)!["block"] is not null,"library deletion preserves embedded instance");
    var result=e.DissolveBlock(p,inst);Check(result["nodes"].Array().Count==2,"dissolve creates fresh node identities");
    Check(e.GetProfile(p)["edges"].Array().Any(x=>x?["to"]?["node"].Text()==outNode && x?["to"]?["ch"].Rounded()==1),"dissolve preserves external channel mapping");
    Check(e.ImportBlock(block.Object())["outputs"].Array().Count==2,"Block roundtrip");
}
string home=Path.Combine(Path.GetTempPath(),"sonicanvas-control-test-"+Guid.NewGuid().ToString("N"));
Directory.CreateDirectory(home);
try
{
    JsonObject saved;
    using(var e=new RoutingEngine(home))
    {
        string p=Id(e.AddProfile(Obj("{\"name\":\"持久化\"}")));e.AddNode(p,Obj("{\"kind\":\"player\",\"file\":\"C:\\\\Music\\\\track.wav\",\"loop\":true}"));
        saved=e.GetProfile(p);Reject(()=> { using var other=new RoutingEngine(home); },"file");
    }
    using(var e=new RoutingEngine(home))Check(JsonNode.DeepEquals(e.GetProfile("持久化"),saved),"config roundtrip");
    File.WriteAllText(Path.Combine(home,"config.json"),"corrupt");Reject(()=> { using var e=new RoutingEngine(home); },"损坏");
    Check(File.ReadAllText(Path.Combine(home,"config.json"))=="corrupt" && Directory.GetFiles(home,"*.corrupt.*").Length==1,"corrupt file retained and copied before rejecting");
    File.Delete(Path.Combine(home,"config.json"));Directory.CreateDirectory(Path.Combine(home,"config.json"));
    using(var e=new RoutingEngine(home))
    {
        var before=e.Snapshot();try { e.AddProfile(Obj("{\"name\":\"cannot-save\"}"));throw new Exception("write should fail"); }catch(Exception failure) when(failure is IOException or UnauthorizedAccessException) { }
        Check(JsonNode.DeepEquals(before,e.Snapshot()),"disk failure does not commit memory state");
    }
}
finally { Directory.Delete(home,true); }
Console.WriteLine($"PASS control: {checks} behavioral assertions (routing, history, Block, import, persistence failure)");
string recoveryHome=Path.Combine(Path.GetTempPath(),"sonicanvas-route-test-"+Guid.NewGuid().ToString("N"));
Directory.CreateDirectory(recoveryHome);
try
{
    JsonArray routes=new("speaker-console","speaker-media","headset-chat");
    Task<JsonNode> Route(string method,JsonObject? args)
    {
        var identity=Obj("{\"pid\":42,\"processCreatedAt\":\"123\",\"executablePath\":\"C:\\\\test.exe\"}");
        if(method=="app.route.get")return Task.FromResult<JsonNode>(new JsonObject { ["identity"]=identity,["endpoints"]=routes.Copy() });
        Check(JsonNode.DeepEquals(routes,args!["expected"]),"route write compares expected values");routes=(JsonArray)args["endpoints"]!.DeepClone();return Task.FromResult<JsonNode>(new JsonObject());
    }
    var profile=Obj("{\"id\":\"p\",\"nodes\":[{\"id\":\"app\",\"kind\":\"application\",\"ref\":{\"muteOriginal\":true,\"executablePath\":\"C:\\\\test.exe\"}}]}");
    var physical=Obj("{\"cards\":[{\"uid\":\"owned-card\",\"renderEndpointId\":\"endpoint-1\"}]}");
    using(var takeover=new AppTakeover(recoveryHome,Route))
    {
        takeover.SetCard("owned-card");await takeover.Prepare(profile,physical);
        Check(profile["nodes"]![0]!["ref"]!["takeoverReady"].Flag(),"app route takeover ready");Check(routes.All(x=>x.Text()!.Contains("endpoint-1")),"all three roles routed to ingress");
        routes[1]="user-new-speaker";await takeover.RestoreAll();Check(routes[0].Text()=="speaker-console" && routes[1].Text()=="user-new-speaker" && routes[2].Text()=="headset-chat","recovery preserves external per-role changes");
        await takeover.Prepare(profile,physical);
        var cable=physical["cards"]![0]!.Object();cable["provider"]="vb-cable";cable["captureEndpointId"]="capture-1";cable["endpointIds"]=new JsonArray("endpoint-1","render-16","capture-1");
        profile["nodes"].Array().Add(Obj("{\"id\":\"conflict\",\"kind\":\"device\",\"ref\":{\"id\":\"render-16\"}}"));
        await takeover.Prepare(profile,physical);
        Check(!profile["nodes"]![0]!["ref"]!["takeoverReady"].Flag(),"secondary cable render endpoint cannot be reused for takeover");
        Check(routes[0].Text()=="speaker-console" && takeover.Status["leases"].Array().Count==0,"a new cable conflict restores original routes immediately");
        profile["nodes"].Array().RemoveAt(1);
        profile["nodes"].Array().Add(Obj("{\"id\":\"imported\",\"kind\":\"soundcard\",\"ref\":{\"id\":\"owned-card\"}}"));
        Check(CablePolicy.Conflict(cable,[profile],physical),"imported soundcard identity without uid cannot bypass reservation");profile["nodes"].Array().RemoveAt(1);
        cable["default"]=true;Check(CablePolicy.Conflict(cable,[profile],physical),"system default cable is never reserved");cable["default"]=false;
        profile["nodes"].Array().Add(Obj("{\"id\":\"conflict\",\"kind\":\"input\",\"ref\":{\"id\":\"capture-1\"}}"));
        Check(CablePolicy.Conflict(cable,[profile],physical),"capture input conflicts with reserved cable");profile["nodes"].Array().RemoveAt(1);
        await takeover.Prepare(profile,physical); // Simulate process loss before restoration.
    }
    using(var recovered=new AppTakeover(recoveryHome,Route))
    {
        await recovered.RestoreAll();Check(routes[0].Text()=="speaker-console" && routes[1].Text()=="user-new-speaker" && routes[2].Text()=="headset-chat","durable journal restores after process restart");Check(recovered.Status["leases"].Array().Count==0,"successful recovery removes leases");
    }
    Console.WriteLine("PASS app takeover: three-role transaction, preserving user changes, durable restart recovery");
}
finally {Directory.Delete(recoveryHome,true);}

using(var engine=new RoutingEngine())
{
    string profile=Id(engine.AddProfile(new() {["name"]="Plugin snapshot"}));
    var plugin=engine.AddNode(profile,new() { ["kind"]="plugin",["plugin"]=new JsonObject { ["format"]="clap",["id"]="fixture",["path"]="fixture.clap",["inChannels"]=2,["outChannels"]=2 },["pluginParams"]=new JsonObject { ["7"]=0.5 } }).Object();
    string node=Id(plugin);var expected=(JsonObject)plugin.DeepClone();
    Check(engine.StorePluginSnapshot(profile,node,new() {["7"]=0.75},"c3RhdGU=",expected),"plugin GUI state stored against matching model");
    Check(!engine.StorePluginSnapshot(profile,node,new() {["7"]=0.25},"b2xk",expected),"stale plugin snapshot cannot overwrite newer controls/state");
    var current=engine.GetProfile(profile)["nodes"].Array().OfType<JsonObject>().Single();
    Check(current["params"]!["pluginParams"]!["7"].Number()==0.75 && current["params"]!["pluginState"].Text()=="c3RhdGU=","new plugin state retained");
    Console.WriteLine("PASS plugin snapshots: persist GUI edits and reject stale saves");
}

using(var engine=new RoutingEngine())
{
    var devices=Obj("""{"inputs":[{"id":"mic","channels":1}],"outputs":[{"id":"speaker","channels":2,"default":true}],"cards":[]}""");
    var apps=JsonNode.Parse("""[{"name":"Recorder","recording":true,"audioActive":true,"inputDevices":["mic"]},{"name":"Player","playing":true,"audioActive":true,"outputDevices":["speaker"]}]""").Array();
    engine.ReconcileActivity(devices,apps);
    var p=engine.Snapshot()["profiles"].Array().Single()!.Object();string id=Id(p);
    Check(engine.ActiveProfile() is null && p["nodes"].Array().Count==4,"autolife creates inactive carrier and real application input/output paths");
    var app=p["nodes"].Array().OfType<JsonObject>().Single(n=>n["ref"]?["name"].Text()=="Player");
    engine.RemoveNode(id,Id(app));engine.ReconcileActivity(devices,apps);
    Check(engine.GetProfile(id)["nodes"].Array().Count==3,"manual deletion suppresses autolife for 60 seconds");
    engine.ReconcileActivity(devices,apps,J.Now()+61000);
    Check(engine.GetProfile(id)["nodes"].Array().Count==4,"autolife tombstone expires");
    var mic=engine.GetProfile(id)["nodes"].Array().OfType<JsonObject>().Single(n=>n["kind"].Text()=="input");
    string rec=Id(engine.AddNode(id,new() {["kind"]="recorder"}));engine.AddEdge(id,Edge(Id(mic),rec));
    engine.ReconcileActivity(devices,[]);
    Check(engine.GetProfile(id)["nodes"].Array().Count==2,"inactive unpinned nodes reclaimed; wired and processor nodes retained");
    long rev=engine.Snapshot()["revision"].Rounded()!.Value;engine.ReconcileActivity(devices,[]);
    Check(engine.Snapshot()["revision"].Rounded()==rev,"unchanged discovery does not write config or publish graph changes");
    Console.WriteLine("PASS automatic lifecycle: activity, input/output attribution, manual suppression, pins, wiring and idempotence");
}

using(var engine=new RoutingEngine())
{
    var physical=Obj("""{"inputs":[],"outputs":[{"id":"reserved-render","channels":2,"cardUid":"reserved"}],"cards":[{"uid":"reserved","id":"reserved","name":"VB-CABLE","channels":2,"renderEndpointId":"reserved-render"}]}""");
    var apps=JsonNode.Parse("""[{"name":"Player","playing":true,"audioActive":true,"outputDevices":["reserved-render"]}]""").Array();
    engine.ReconcileActivity(physical,apps,reservedCardUid:"reserved");
    var nodes=engine.Snapshot()["profiles"]![0]!["nodes"].Array();
    Check(nodes.Count==1 && nodes[0]!["kind"].Text()=="application","discovery does not auto-add the reserved cable and cancel takeover");
    Console.WriteLine("PASS reserved VB-CABLE stays out of automatic canvas lifecycle");
}

using(var engine=new RoutingEngine())
{
    string p=Id(engine.AddProfile(new() {["name"]="AU migration"}));
    var original=engine.AddNode(p,new() {["kind"]="plugin",["plugin"]=Obj("""{"format":"au","id":"aumu:TEST:USER","inChannels":2,"outChannels":2,"notes":true}"""),["pluginParams"]=new JsonObject {["old-param"]=.8}}).Object();
    string id=Id(original),tone=Id(engine.AddNode(p,new() {["kind"]="tone"})),rec=Id(engine.AddNode(p,new() {["kind"]="recorder"}));
    engine.AddEdge(p,Edge(tone,id));engine.AddEdge(p,Edge(tone,id,1,1));engine.AddEdge(p,Edge(id,rec));
    var target=Obj("""{"format":"clap","id":"mono","path":"mono.clap","inChannels":1,"outChannels":1}""");
    var preview=engine.PreviewPluginReplacement(p,id,target);
    Check(preview["removedEdges"].Array().Count==1 && engine.GetNode(p,id)["ref"]!["format"].Text()=="au","replacement preview reports channel loss without editing");
    engine.UpdateNode(p,id,new() {["volume"]=.4});Reject(()=>engine.ReplacePlugin(p,id,target,preview["expected"].Object()),"changed since");
    preview=engine.PreviewPluginReplacement(p,id,target);engine.ReplacePlugin(p,id,target,preview["expected"].Object());
    var replaced=engine.GetNode(p,id);
    Check(replaced["ref"]!["format"].Text()=="clap" && replaced["params"]!["pluginParams"].Object().Count==0,"replacement uses new ABI and fresh parameters");
    Check(replaced["replacementBackup"]!["params"]!["pluginParams"]!["old-param"].Number()==.8 && replaced["params"]!["volume"].Number()==.4,"original parameters retained; graph gain survives");
    var imported=engine.ImportProfile(engine.GetProfile(p)).Object();
    Check(imported["nodes"].Array().Any(n=>n?["replacementBackup"] is not null),"replacement backup survives profile export and import");
    Console.WriteLine("PASS plugin replacement: preview, incompatible ports, stale-edit refusal, original backup, profile exchange");
}
