// SPDX-License-Identifier: MIT
using System.Text.Json.Nodes;
namespace Sonicanvas;
public sealed partial class RoutingEngine
{
    private static JsonObject Replacement(JsonObject old,JsonObject plugin)
    {
        if(Model.Kind(old)!="plugin")throw new ModelException("select a plugin node to replace");
        if(plugin["format"].Text() is not ("clap" or "vst3" or "lv2"))throw new ModelException("replacement must be a Windows CLAP, VST3 or LV2 plugin");
        var replacement=Model.Node(new() {["kind"]="plugin",["plugin"]=plugin.Copy()});
        foreach(string key in new[] {"id","x","y","createdAt"})if(old[key] is not null)replacement[key]=old[key].Copy();
        foreach(string key in new[] {"volume","muted","pinned","origin"})if(old["params"]?[key] is not null)replacement["params"]![key]=old["params"]![key].Copy();
        // Binary state and parameter IDs do not transfer across plugin ABIs.
        // Retain the original settings for export and undo, never apply them to
        // an unrelated DLL or guess a parameter mapping.
        replacement["replacementBackup"]=new JsonObject {["ref"]=old["ref"].Copy(),["params"]=old["params"].Copy(),["channels"]=old["channels"].Copy(),["inChannels"]=old["inChannels"].Copy()};
        return replacement;
    }
    private static JsonObject ReplaceIn(JsonObject p,string node,JsonObject plugin)
    {
        var n=NodeIn(p,node);var oldEdges=(JsonArray)p["edges"]!.DeepClone();
        var replacement=Replacement(n,plugin);p["nodes"].Array()[p["nodes"].Array().IndexOf(n)]=replacement;
        Model.Prune(p);
        var retained=p["edges"].Array().Select(e=>e!["id"].Text()).ToHashSet();
        return new JsonObject {["node"]=replacement.Copy(),["removedEdges"]=J.Items(oldEdges.Where(e=>!retained.Contains(e!["id"].Text()))),["retainedEdges"]=retained.Count};
    }
    public JsonObject PreviewPluginReplacement(string profile,string node,JsonObject plugin)
    {
        lock(sync) {var p=(JsonObject)ProfileIn(state,profile).DeepClone();var expected=NodeIn(p,node).DeepClone();var result=ReplaceIn(p,node,plugin);result["expected"]=expected;return result;}
    }
    public JsonNode ReplacePlugin(string profile,string node,JsonObject plugin,JsonObject expected)=>Mutate(s=>
    {
        var p=ProfileIn(s,profile);if(!JsonNode.DeepEquals(NodeIn(p,node),expected))throw new ModelException("plugin changed since replacement preview; preview again");
        var result=ReplaceIn(p,node,plugin);p["updatedAt"]=J.Now();return result;
    },profile);
}
