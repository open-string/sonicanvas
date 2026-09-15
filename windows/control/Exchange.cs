// SPDX-License-Identifier: MIT
using System.Text.Json.Nodes;

namespace Sonicanvas;

public sealed partial class RoutingEngine
{
    private static JsonObject BlockIn(JsonObject s,string id)=>s["blocks"].Array().OfType<JsonObject>().FirstOrDefault(b=>b["id"].Text()==id) ?? throw new ModelException("block not found: "+id);
    public JsonObject GetBlock(string id) { lock(sync)return (JsonObject)BlockIn(state,id).DeepClone(); }
    public JsonArray ListBlocks()
    {
        lock(sync)return new JsonArray(state["blocks"].Array().OfType<JsonObject>().Select(b=>(JsonNode)new JsonObject {
            ["id"]=b["id"].Copy(),["name"]=b["name"].Copy(),["createdAt"]=b["createdAt"].Copy(),["nodes"]=b["nodes"].Array().Count,
            ["inputs"]=b["inputs"].Array().Count,["outputs"]=b["outputs"].Array().Count,["midiIns"]=(b["midiIns"] as JsonArray)?.Count ?? 0 }).ToArray());
    }
    private static string UniqueName(JsonArray list,string name)
    {
        string candidate=name;int i=2;while(list.Any(x=>x?["name"].Text()==candidate))candidate=name+" "+i++;return candidate;
    }
    private static JsonObject RestoreNode(JsonObject raw)
    {
        var spec=raw["params"].Copy() as JsonObject ?? new();
        foreach(string key in new[] { "kind","channels","inChannels","ref","block","x","y","replacementBackup" })if(raw[key] is not null)spec[key]=raw[key].Copy();
        spec["name"]=raw["params"]?["name"].Copy() ?? raw["ref"]?["name"].Copy();
        if(raw["ref"]?["virtual"].Flag()==true)spec["virtual"]=true;
        return Model.Node(spec);
    }
    public JsonNode ImportProfile(JsonObject spec)=>Mutate(s=>
    {
        if(spec["nodes"] is not JsonArray rawNodes || spec["edges"] is not JsonArray rawEdges)throw new ModelException("invalid profile payload: expect {name?, nodes[], edges[]}");
        if(rawNodes.Count>200 || rawEdges.Count>2000)throw new ModelException("profile too large: max 200 nodes / 2000 edges");
        string name=spec["name"].Text()?.Trim() ?? "Imported";if(name.Length==0)name="Imported";
        var p=Model.Profile(UniqueName(s["profiles"].Array(),name));Dictionary<string,string> ids=[];JsonArray warnings=[];
        foreach(var raw in rawNodes)
        {
            try
            {
                var r=raw.Object();string old=J.Required(r["id"],"node requires id");
                if(ids.ContainsKey(old))throw new ModelException("duplicate imported node id: "+old);
                var n=RestoreNode(r);ids[old]=n["id"].Text()!;p["nodes"].Array().Add(n);
                if(Model.Kind(n)=="plugin" && n["ref"]?["format"].Text()=="au")warnings.Add(new JsonObject { ["nodeId"]=n["id"].Copy(),["reason"]="AU is macOS-only; select a Windows plugin before activation" });
                if(Model.Kind(n) is "input" or "device" or "soundcard" or "application" && n["ref"]?["platform"].Text()!="windows")
                    warnings.Add(new JsonObject { ["nodeId"]=n["id"].Copy(),["reason"]="Confirm the Windows device/application binding before activation" });
            }
            catch(ModelException e) { warnings.Add(new JsonObject { ["sourceNodeId"]=raw?["id"].Copy(),["reason"]=e.Message }); }
        }
        if(rawNodes.Count>0 && ids.Count==0)throw new ModelException("no valid nodes in profile payload");
        foreach(var raw in rawEdges)
        {
            try
            {
                var input=(JsonObject)raw!.DeepClone();
                string f=raw["from"]?["node"].Text() ?? "",t=raw["to"]?["node"].Text() ?? "";
                if(!ids.TryGetValue(f,out var fi) || !ids.TryGetValue(t,out var ti))throw new ModelException("edge references skipped node");
                input["from"]!["node"]=fi;input["to"]!["node"]=ti;
                var e=Model.Edge(input);Model.ValidateEdge(p,e);p["edges"].Array().Add(e);
            }
            catch(Exception e) when(e is ModelException or InvalidOperationException)
            { warnings.Add(new JsonObject { ["sourceEdgeId"]=raw?["id"].Copy(),["reason"]=e.Message }); }
        }
        if(warnings.Count>0)p["importWarnings"]=warnings;
        s["profiles"].Array().Add(p);return p;
    });
    public static void DerivePorts(JsonObject block)
    {
        var edges=block["edges"].Array().OfType<JsonObject>().ToArray();
        var nodes=block["nodes"].Array().OfType<JsonObject>().OrderBy(n=>n["y"].Rounded() ?? 0).ThenBy(n=>n["x"].Rounded() ?? 0);
        JsonArray inputs=[],outputs=[],midi=[];
        foreach(var n in nodes)
        {
            string id=n["id"].Text()!;
            for(int ch=0;ch<Model.InPorts(n);ch++)
                if(inputs.Count<8 && !edges.Any(e=>!e["midi"].Flag() && e["to"]?["node"].Text()==id && e["to"]?["ch"].Rounded()==ch))inputs.Add(new JsonObject { ["node"]=id,["ch"]=ch });
            for(int ch=0;ch<Model.OutPorts(n);ch++)
                if(outputs.Count<8 && !edges.Any(e=>!e["midi"].Flag() && e["from"]?["node"].Text()==id && e["from"]?["ch"].Rounded()==ch))outputs.Add(new JsonObject { ["node"]=id,["ch"]=ch });
            if(Model.MidiIn(n)>0 && !edges.Any(e=>e["midi"].Flag() && e["to"]?["node"].Text()==id))midi.Add(new JsonObject { ["node"]=id });
        }
        block["inputs"]=inputs;block["outputs"]=outputs;block["midiIns"]=midi;
    }
    public JsonNode SaveBlock(string profile,IReadOnlyList<string> ids,string? name)=>Mutate(s=>
    {
        name=name?.Trim();if(string.IsNullOrEmpty(name))throw new ModelException("Block 名称不能为空");
        if(ids.Count==0)throw new ModelException("至少选择一个节点");
        var p=ProfileIn(s,profile);HashSet<string> selected=ids.ToHashSet();JsonArray nodes=[];
        foreach(var id in ids.Distinct())
        {
            var n=NodeIn(p,id);
            if(!Model.InnerKinds.Contains(Model.Kind(n)))throw new ModelException($"「{n["params"]?["name"].Text() ?? n["ref"]?["name"].Text() ?? Model.Kind(n)}」不能进入 Block（仅 {string.Join('/',Model.InnerKinds)});设备/应用/MIDI 设备是全局资源，Block v1 不嵌套）");
            nodes.Add(n.DeepClone());
        }
        int minX=nodes.Min(n=>n!["x"].Rounded() ?? 0), minY=nodes.Min(n=>n!["y"].Rounded() ?? 0);
        foreach(var n in nodes)
        { n!["x"]=(n["x"].Rounded() ?? 0)-minX;n["y"]=(n["y"].Rounded() ?? 0)-minY;n["params"].Object().Remove("origin");n["params"].Object().Remove("pinned"); }
        var edges=J.Items(p["edges"].Array().Where(e=>selected.Contains(e!["from"]!["node"].Text()!) && selected.Contains(e["to"]!["node"].Text()!)));
        foreach(var e in edges)e!["muted"] ??=false;
        var b=new JsonObject { ["id"]=J.Id("blk"),["name"]=name,["nodes"]=nodes,["edges"]=edges,["createdAt"]=J.Now() };
        DerivePorts(b);s["blocks"].Array().Add(b);return b;
    });
    public JsonNode ImportBlock(JsonObject spec)=>Mutate(s=>
    {
        if(spec["nodes"] is not JsonArray nodes || spec["edges"] is not JsonArray edges)throw new ModelException("invalid block payload: expect {name, nodes[], edges[]}");
        if(nodes.Count>50 || edges.Count>500)throw new ModelException("block too large: max 50 nodes / 500 edges");
        string name=spec["name"].Text()?.Trim() ?? "Block";if(name.Length==0)name="Block";
        var b=new JsonObject { ["id"]=J.Id("blk"),["name"]=UniqueName(s["blocks"].Array(),name),["nodes"]=new JsonArray(),["edges"]=new JsonArray(),["createdAt"]=J.Now() };
        HashSet<string> ids=[];
        foreach(var raw in nodes)
        {
            var n=raw.Object();if(!Model.InnerKinds.Contains(Model.Kind(n)))throw new ModelException("Block 内不允许 "+Model.Kind(n)+" 节点");
            string id=J.Required(n["id"],"Block node requires id");if(!ids.Add(id))throw new ModelException("duplicate Block node id");
            // Validate through the factory, then retain original IDs/coordinates for port references.
            _=RestoreNode(n);b["nodes"].Array().Add(n.DeepClone());
        }
        foreach(var raw in edges)
        {
            if(!ids.Contains(raw?["from"]?["node"].Text() ?? "") || !ids.Contains(raw?["to"]?["node"].Text() ?? ""))continue;
            var e=Model.Edge(raw.Object());Model.ValidateEdge(b,e);b["edges"].Array().Add(e);
        }
        DerivePorts(b);s["blocks"].Array().Add(b);return b;
    });
    public JsonNode RemoveBlock(string id)=>Mutate(s=> { var b=BlockIn(s,id);s["blocks"].Array().Remove(b);return new JsonObject { ["removed"]=id }; });
    public JsonNode DissolveBlock(string profile,string key)=>Mutate(s=>
    {
        var p=ProfileIn(s,profile);var n=NodeIn(p,key);string id=n["id"].Text()!;
        if(Model.Kind(n)!="block")throw new ModelException("只有 Block 节点可以解散");
        var def=n["block"].Object();Dictionary<string,string> ids=[];JsonArray placed=[],added=[];
        foreach(var raw in def["nodes"].Array())
        {
            var inner=(JsonObject)raw!.DeepClone();string next=J.Id("nd");ids[inner["id"].Text()!]=next;inner["id"]=next;
            inner["params"]!["origin"]="manual";inner["params"]!["pinned"]=true;
            inner["x"]=(n["x"].Rounded() ?? 0)+(inner["x"].Rounded() ?? 0);inner["y"]=(n["y"].Rounded() ?? 0)+(inner["y"].Rounded() ?? 0);placed.Add(inner);
        }
        foreach(var raw in def["edges"].Array())
        {
            var e=(JsonObject)raw!.DeepClone();e["id"]=J.Id("ed");e["from"]!["node"]=ids[e["from"]!["node"].Text()!];e["to"]!["node"]=ids[e["to"]!["node"].Text()!];added.Add(e);
        }
        JsonObject? Port(string field,int ch)
        {
            if(ch<0 || def[field] is not JsonArray ports || ch>=ports.Count)return null;
            var port=ports[ch]!;return ids.TryGetValue(port["node"].Text()!,out var mapped) ? new JsonObject { ["node"]=mapped,["ch"]=port["ch"].Rounded() ?? 0 } : null;
        }
        var retained=new JsonArray();
        foreach(var raw in p["edges"].Array())
        {
            var e=(JsonObject)raw!.DeepClone();bool from=e["from"]?["node"].Text()==id,to=e["to"]?["node"].Text()==id;
            if(!from && !to) { retained.Add(e);continue; }
            e["id"]=J.Id("ed");
            if(from) { if(e["midi"].Flag() || Port("outputs",e["from"]!["ch"].Rounded() ?? -1) is not {} port)continue;e["from"]=port; }
            if(to && e["midi"].Flag())
            {
                foreach(var mi in def["midiIns"] as JsonArray ?? [])
                {
                    var fan=(JsonObject)e.DeepClone();fan["id"]=J.Id("ed");fan["to"]=new JsonObject { ["node"]=ids[mi!["node"].Text()!],["ch"]=0 };added.Add(fan);
                }
                continue;
            }
            if(to) { if(Port("inputs",e["to"]!["ch"].Rounded() ?? -1) is not {} port)continue;e["to"]=port; }
            added.Add(e);
        }
        p["nodes"].Array().Remove(n);foreach(var inner in placed)p["nodes"].Array().Add(inner.Copy());
        foreach(var e in added)retained.Add(e.Copy());p["edges"]=retained;p["updatedAt"]=J.Now();
        return new JsonObject { ["removed"]=id,["nodes"]=J.Items(placed.Select(x=>x!["id"])) };
    },profile);
}
