// SPDX-License-Identifier: MIT
using System.Text.Json.Nodes;

namespace Sonicanvas;

public sealed partial class RoutingEngine : IDisposable
{
    private readonly object sync=new();
    private JsonObject state;
    private readonly ConfigStore? store;
    private long revision;
    private record UndoEntry(string ProfileId, JsonObject Profile, long At);
    private readonly List<UndoEntry> undo=[], redo=[];
    public event Action<JsonObject>? Changed;
    public static readonly Dictionary<string,bool> PreferenceDefaults=new()
    {
        ["flowAnim"]=true,["meters"]=true,["selfNode"]=false,["autoOnboard"]=true,["goalGuide"]=true,["allowDeleteActive"]=false,
        ["pluginClap"]=true,["pluginAu"]=true,["pluginLv2"]=true,["pluginVst3"]=true
    };
    public RoutingEngine(string? home=null)
    {
        store=home is null ? null : new ConfigStore(home);
        try
        {
            state=store?.Load() ?? new JsonObject { ["version"]=Model.Version,["profiles"]=new JsonArray(),["blocks"]=new JsonArray(),["meta"]=new JsonObject() };
            if (state["version"] is not null && state["version"].Rounded()!=Model.Version) throw new ModelException("配置文件版本不兼容，需要 v4");
            state["version"]=Model.Version;
            state["profiles"] ??=new JsonArray(); state["blocks"] ??=new JsonArray(); state["meta"] ??=new JsonObject();
            _=state["profiles"].Array(); _=state["blocks"].Array(); _=state["meta"].Object();
            // A malformed persisted profile must not be silently discarded and overwritten.
            foreach (var p in state["profiles"].Array())
            {
                _=J.Required(p?["id"],"persisted profile has no id");
                _=p?["nodes"].Array() ?? throw new ModelException("persisted profile has no nodes");
                _=p["edges"].Array();
                if (p["nodes"].Array().OfType<JsonObject>().Select(n=>n["id"].Text()).Distinct().Count()!=p["nodes"].Array().Count)
                    throw new ModelException("persisted profile contains duplicate node ids");
            }
        }
        catch { store?.Dispose(); throw; }
    }
    public JsonObject Snapshot()
    {
        lock(sync) { var s=(JsonObject)state.DeepClone(); s["undoDepth"]=undo.Count; s["redoDepth"]=redo.Count; s["revision"]=revision; return s; }
    }
    public JsonObject? ActiveProfile()
    {
        lock(sync) return Resolve(state["profiles"].Array(),state["meta"]?["activeProfileId"].Text())?.DeepClone() as JsonObject;
    }
    public JsonObject GetProfile(string key)
    { lock(sync) return (JsonObject)ProfileIn(state,key).DeepClone(); }
    public JsonObject GetNode(string profile,string node) {lock(sync)return (JsonObject)NodeIn(ProfileIn(state,profile),node).DeepClone();}
    private static JsonObject? Resolve(JsonArray items,string? key)
    {
        if (string.IsNullOrEmpty(key)) return null;
        var list=items.OfType<JsonObject>().ToArray();
        var exact=list.FirstOrDefault(p=>p["id"].Text()==key); if (exact is not null) return exact;
        foreach (var predicate in new Func<JsonObject,bool>[] {
            p=>p["id"].Text()?.StartsWith(key,StringComparison.Ordinal)==true,
            p=>string.Equals(p["name"].Text() ?? p["params"]?["name"].Text() ?? p["ref"]?["name"].Text(),key,StringComparison.OrdinalIgnoreCase),
            p=>(p["name"].Text() ?? p["params"]?["name"].Text() ?? p["ref"]?["name"].Text())?.Contains(key,StringComparison.OrdinalIgnoreCase)==true })
        { var found=list.Where(predicate).ToArray(); if(found.Length==1)return found[0]; }
        return null;
    }
    private static JsonObject ProfileIn(JsonObject s,string key)=>Resolve(s["profiles"].Array(),key) ?? throw new ModelException("profile not found: "+key);
    private static JsonObject NodeIn(JsonObject p,string key)=>Resolve(p["nodes"].Array(),key) ?? throw new ModelException("node not found: "+key);
    private JsonNode Mutate(Func<JsonObject,JsonNode> operation,string? historyProfile=null)
    {
        JsonObject changed; JsonNode result;
        lock(sync)
        {
            var draft=(JsonObject)state.DeepClone();
            JsonObject? before=historyProfile is null ? null : (JsonObject)ProfileIn(state,historyProfile).DeepClone();
            result=operation(draft).DeepClone();
            if(JsonNode.DeepEquals(state,draft))return result;
            store?.Save(draft); // Failed persistence leaves state and undo/redo untouched.
            state=draft;
            revision++;
            if(before is not null)
            {
                string pid=before["id"].Text()!; long now=J.Now();
                if(undo.Count>0 && undo[^1].ProfileId==pid && now-undo[^1].At<600) undo[^1]=undo[^1] with { At=now };
                else { undo.Add(new(pid,before,now)); if(undo.Count>50)undo.RemoveAt(0); }
                redo.Clear();
            }
            changed=Snapshot();
        }
        Changed?.Invoke(changed);
        return result;
    }
    public JsonNode AddProfile(JsonObject spec)=>Mutate(s=>
    {
        var p=Model.Profile(spec["name"].Text(),spec["autolife"].Flag()); s["profiles"].Array().Add(p);
        if(spec["active"].Flag())s["meta"]!["activeProfileId"]=p["id"].Copy(); return p;
    });
    public JsonNode UpdateProfile(string key,JsonObject patch)=>Mutate(s=>
    {
        var p=ProfileIn(s,key);
        if(patch["name"].Text() is {} name) { name=name.Trim(); if(name.Length==0)throw new ModelException("profile name cannot be empty"); p["name"]=name; }
        if(patch["autolife"].Boolean() is {} a)p["autolife"]=a;
        if(patch["active"].Boolean() is {} active)
        {
            if(active)s["meta"]!["activeProfileId"]=p["id"].Copy();
            else if(s["meta"]?["activeProfileId"].Text()==p["id"].Text())s["meta"].Object().Remove("activeProfileId");
        }
        p["updatedAt"]=J.Now(); return p;
    });
    public JsonNode RemoveProfile(string key)=>Mutate(s=>
    {
        var p=ProfileIn(s,key);string id=p["id"].Text()!;s["profiles"].Array().Remove(p);
        if(s["meta"]?["activeProfileId"].Text()==id)s["meta"].Object().Remove("activeProfileId");
        return new JsonObject { ["removed"]=id };
    });
    public JsonNode Deactivate()=>Mutate(s=> { s["meta"].Object().Remove("activeProfileId"); return new JsonObject { ["activeProfileId"]=null }; });
    public JsonNode AddNode(string profile,JsonObject spec)=>Mutate(s=>
    {
        var p=ProfileIn(s,profile); var input=(JsonObject)spec.DeepClone();
        if(input["kind"].Text()=="block" && input["block"] is null && input["blockId"].Text() is {} bid) input["block"]=BlockIn(s,bid).DeepClone();
        var n=Model.Node(input);
        if(Model.Kind(n) is "input" or "device" or "application" or "soundcard" && p["nodes"].Array().OfType<JsonObject>().Any(other=>Model.NodeKey(n)==Model.NodeKey(other)))
            throw new ModelException($"节点已存在：{n["ref"]?["name"].Text() ?? Model.Kind(n)}（同设备/应用的节点不能重复添加）");
        p["nodes"].Array().Add(n); p["updatedAt"]=J.Now();return n;
    },profile);
    public JsonNode UpdateNode(string profile,string node,JsonObject patch)=>Mutate(s=>
    {
        var p=ProfileIn(s,profile);var n=NodeIn(p,node);NodePatch.Apply(n,patch);
        if(patch.ContainsKey("channels") || patch.ContainsKey("inChannels"))Model.Prune(p);
        p["updatedAt"]=J.Now();return n;
    },profile);
    public bool StorePluginSnapshot(string profile,string node,JsonObject? parameters,string? pluginState,JsonObject? expected=null)
    {
        bool stored=false;
        Mutate(s=>
        {
            var p=ProfileIn(s,profile);var parts=node.Split('/',2);var n=NodeIn(p,parts[0]);
            if(parts.Length==2)n=n["block"]?["nodes"].Array().OfType<JsonObject>().FirstOrDefault(x=>x["id"].Text()==parts[1]) ?? throw new ModelException("inner plugin not found");
            if(n["kind"].Text()!="plugin")throw new ModelException("plugin not found");
            if(expected is not null && (!JsonNode.DeepEquals(n["params"],expected["params"]) || !JsonNode.DeepEquals(n["ref"],expected["ref"])))return n;
            if(parameters is not null)n["params"]!["pluginParams"]=parameters.Copy();
            if(pluginState is not null)n["params"]!["pluginState"]=pluginState;
            stored=true;return n;
        });
        return stored;
    }
    public JsonNode RemoveNode(string profile,string node)=>Mutate(s=>
    {
        var p=ProfileIn(s,profile);var n=NodeIn(p,node);string id=n["id"].Text()!;
        s["meta"]!["autoHidden"] ??=new JsonObject();
        s["meta"]!["autoHidden"]![p["id"].Text()+"|"+Model.NodeKey(n)]=J.Now()+60000;
        p["nodes"].Array().Remove(n);Model.Prune(p);p["updatedAt"]=J.Now();return new JsonObject { ["removed"]=id };
    },profile);
    public JsonNode AddEdge(string profile,JsonObject spec)=>Mutate(s=>
    {
        var p=ProfileIn(s,profile);var e=Model.Edge(spec);Model.ValidateEdge(p,e);p["edges"].Array().Add(e);
        foreach(var n in p["nodes"].Array().OfType<JsonObject>())
            if((n["id"].Text()==e["from"]?["node"].Text() || n["id"].Text()==e["to"]?["node"].Text()) && n["params"]?["origin"].Text()=="auto")n["params"]!["pinned"]=true;
        p["updatedAt"]=J.Now();return e;
    },profile);
    public JsonNode UpdateEdge(string profile,string edge,JsonObject patch)=>Mutate(s=>
    {
        var p=ProfileIn(s,profile);var e=FindEdge(p,edge);
        if(patch.ContainsKey("muted"))
        {
            if(e["muted"].Flag() && !patch["muted"].Flag())
            {
                var others=J.Items(p["edges"].Array().Where(x=>x?["id"].Text()!=e["id"].Text()));
                if(Model.Reaches(others,e["to"]!["node"].Text()!,e["from"]!["node"].Text()!))throw new ModelException("unmuting this edge would create a feedback loop");
            }
            e["muted"]=patch["muted"].Boolean();
        }
        p["updatedAt"]=J.Now();return e;
    },profile);
    public JsonNode RemoveEdge(string profile,string edge)=>Mutate(s=>
    {
        var p=ProfileIn(s,profile);var e=FindEdge(p,edge);string id=e["id"].Text()!;p["edges"].Array().Remove(e);p["updatedAt"]=J.Now();return new JsonObject { ["removed"]=id };
    },profile);
    private static JsonObject FindEdge(JsonObject p,string key)=>p["edges"].Array().OfType<JsonObject>().FirstOrDefault(e=>e["id"].Text()?.StartsWith(key,StringComparison.Ordinal)==true) ?? throw new ModelException("edge not found: "+key);
    public JsonObject Preferences()
    { lock(sync) return PreferencesIn(state); }
    private static JsonObject PreferencesIn(JsonObject s)
    {
        JsonObject p=new();foreach(var (key,fallback) in PreferenceDefaults)p[key]=s["meta"]?["preferences"]?[key].Boolean() ?? fallback;return p;
    }
    public JsonNode UpdatePreferences(JsonObject patch)=>Mutate(s=>
    {
        var p=PreferencesIn(s);foreach(var key in PreferenceDefaults.Keys)if(patch.ContainsKey(key))p[key]=patch[key].Flag();s["meta"]!["preferences"]=p;return p;
    });
    public JsonNode Undo(bool forward=false)
    {
        JsonObject changed;JsonObject result;
        lock(sync)
        {
            var source=forward ? redo : undo;var dest=forward ? undo : redo;
            var index=source.FindLastIndex(e=>state["profiles"].Array().Any(p=>p?["id"].Text()==e.ProfileId));
            if(index<0)return new JsonObject { [forward ? "redone" : "undone"]=false,["undoDepth"]=undo.Count,["redoDepth"]=redo.Count };
            var entry=source[index];var draft=(JsonObject)state.DeepClone();var p=ProfileIn(draft,entry.ProfileId);
            var inverse=new UndoEntry(entry.ProfileId,(JsonObject)p.DeepClone(),0);
            draft["profiles"].Array()[draft["profiles"].Array().IndexOf(p)]=entry.Profile.DeepClone();
            store?.Save(draft);state=draft;revision++;source.RemoveRange(index,source.Count-index);dest.Add(inverse);
            result=new JsonObject { [forward ? "redone" : "undone"]=true,["profileId"]=entry.ProfileId,["undoDepth"]=undo.Count,["redoDepth"]=redo.Count };changed=Snapshot();
        }
        Changed?.Invoke(changed);return result;
    }
    public void Dispose()=>store?.Dispose();
}
