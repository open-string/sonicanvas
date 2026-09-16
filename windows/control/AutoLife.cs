// SPDX-License-Identifier: MIT
using System.Text.Json.Nodes;
namespace Sonicanvas;

public sealed partial class RoutingEngine
{
    // Reconcile one discovery snapshot as a single durable mutation. Never
    // auto-connect streams; pins, wiring and recent manual deletion win.
    public JsonNode ReconcileActivity(JsonObject physical,JsonArray apps,long? timestamp=null,string? reservedCardUid=null)=>Mutate(s=>
    {
        long now=timestamp ?? J.Now();
        var desired=new Dictionary<string,JsonObject>();
        var cards=physical["cards"].Array().OfType<JsonObject>().ToArray();
        bool showSelf=PreferencesIn(s)["selfNode"].Flag();
        void Offer(JsonObject spec) {var node=Model.Node(spec);desired.TryAdd(Model.NodeKey(node),spec);}
        void Endpoint(string id,bool input)
        {
            if(reservedCardUid is not null && physical[input ? "inputs" : "outputs"].Array().OfType<JsonObject>().Any(d=>d["id"].Text()==id && d["cardUid"].Text()==reservedCardUid))return;
            var card=cards.FirstOrDefault(c=>c[input ? "captureEndpointId" : "renderEndpointId"].Text()==id);
            if(card is not null) {Offer(new() { ["kind"]="soundcard",["device"]=card.Copy(),["channels"]=card["channels"].Copy(),["x"]=780 });return;}
            var device=physical[input ? "inputs" : "outputs"].Array().OfType<JsonObject>().FirstOrDefault(d=>d["id"].Text()==id);
            if(device is not null)Offer(new() { ["kind"]=input ? "input" : "device",["device"]=device.Copy(),["channels"]=device["channels"].Copy(),["x"]=input ? 36 : 780 });
        }
        bool playing=false;
        foreach(var app in apps.OfType<JsonObject>())
        {
            string name=app["name"].Text() ?? "";
            if(!showSelf && (name.Equals("sonicanvas",StringComparison.OrdinalIgnoreCase)||name.Equals("sonicanvasd",StringComparison.OrdinalIgnoreCase)||name.Equals("sc-audio-win",StringComparison.OrdinalIgnoreCase)))continue;
            if(!app["audioActive"].Flag() && !app["recording"].Flag())continue;
            var spec=new JsonObject { ["kind"]="application",["app"]=name,["x"]=app["recording"].Flag() ? 390 : 36 };
            foreach(string key in new[] {"platform","pid","executablePath","processCreatedAt"})spec[key]=app[key].Copy();
            Offer(spec);playing|=app["playing"].Flag();
            foreach(var endpoint in app["inputDevices"] as JsonArray ?? [])if(endpoint.Text() is {} id)Endpoint(id,true);
            foreach(var endpoint in app["outputDevices"] as JsonArray ?? [])if(endpoint.Text() is {} id)Endpoint(id,false);
        }
        if(playing)foreach(var endpoint in physical["outputs"].Array().OfType<JsonObject>().Where(d=>d["default"].Flag()))Endpoint(endpoint["id"].Text()!,false);
        var profiles=s["profiles"].Array();
        if(profiles.Count==0 && desired.Count>0)profiles.Add(Model.Profile("Profile 1",true));
        string? active=s["meta"]?["activeProfileId"].Text();
        var hidden=s["meta"]?["autoHidden"] as JsonObject ?? new();
        foreach(string key in hidden.Where(p=>(p.Value.Number() ?? 0)<=now).Select(p=>p.Key).ToArray())hidden.Remove(key);
        int added=0,removed=0;
        foreach(var profile in profiles.OfType<JsonObject>())
        {
            string pid=profile["id"].Text()!;var nodes=profile["nodes"].Array();var edges=profile["edges"].Array();
            bool Wired(JsonObject n)=>edges.Any(e=>e?["from"]?["node"].Text()==n["id"].Text() || e?["to"]?["node"].Text()==n["id"].Text());
            bool Hidden(string key)=>(hidden[pid+"|"+key].Number() ?? 0)>now;
            if(pid==active || (active is null && profiles.Count==1 && (profile["autolife"].Flag() || nodes.Count>0)))
                foreach(var (key,raw) in desired)
                {
                    var existing=nodes.OfType<JsonObject>().FirstOrDefault(n=>Model.NodeKey(n)==key);
                    if(existing is not null)
                    {
                        if(raw["kind"].Text() is "input" or "soundcard" && !Wired(existing) && raw["channels"].Rounded()!=existing["channels"].Rounded())NodePatch.Apply(existing,new() {["channels"]=raw["channels"].Copy()});
                        continue;
                    }
                    if(Hidden(key))continue;
                    var spec=(JsonObject)raw.DeepClone();int x=spec["x"].Rounded() ?? 36;
                    int y=36;
                    while(nodes.Any(n=>Math.Abs((n?["x"].Rounded() ?? 0)-x)<260 && Math.Abs((n?["y"].Rounded() ?? 0)-y)<210))y+=220;
                    spec["y"]=y;spec["origin"]="auto";nodes.Add(Model.Node(spec));added++;
                }
            foreach(var node in nodes.OfType<JsonObject>().ToArray())
                if(Model.Kind(node) is "input" or "device" or "application" or "soundcard" && node["params"]?["pinned"].Flag()!=true && !Wired(node) && !desired.ContainsKey(Model.NodeKey(node)) && !Hidden(Model.NodeKey(node)))
                {nodes.Remove(node);removed++;}
        }
        return new JsonObject { ["added"]=added,["removed"]=removed };
    });
}
