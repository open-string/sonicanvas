// SPDX-License-Identifier: MIT
using System.Text.Json.Nodes;
namespace Sonicanvas;
// The journal is durable BEFORE any route write. Recovery compares each role
// against our endpoint, so a later choice made in Windows Settings wins.
public sealed class AppTakeover : IDisposable
{
    private readonly string file;
    private readonly FileStream journalLock;
    public string JournalPath=>file;
    public void Dispose()=>journalLock.Dispose();
    private readonly Func<string,JsonObject?,Task<JsonNode>> call;
    private JsonObject journal;
    private string? publishedCard;
    private string publishedStatus="{}";
    public string? CardUid=>Volatile.Read(ref publishedCard);
    private void Publish(){Volatile.Write(ref publishedCard,journal["cardUid"].Text());Volatile.Write(ref publishedStatus,new JsonObject { ["cardUid"]=journal["cardUid"].Copy(),["leases"]=journal["leases"].Copy() }.ToJsonString());}
    public AppTakeover(string home,Func<string,JsonObject?,Task<JsonNode>> command)
    {
        Directory.CreateDirectory(home);file=Path.Combine(home,"app-route-journal.json");call=command;
        journalLock=new FileStream(Path.Combine(home,"app-route-journal.lock"),FileMode.OpenOrCreate,FileAccess.ReadWrite,FileShare.None);
        try { journal=File.Exists(file) ? JsonNode.Parse(File.ReadAllText(file)).Object() : new JsonObject { ["version"]=1,["leases"]=new JsonArray() };
        if(journal["version"].Rounded()!=1 || journal["leases"] is not JsonArray)throw new ModelException("unsupported app routing recovery journal");Publish(); } catch {journalLock.Dispose();throw;}
    }
    private void Save()
    {
        string temporary=file+".pending";using(var stream=new FileStream(temporary,FileMode.Create,FileAccess.Write,FileShare.None)) {using var writer=new StreamWriter(stream,leaveOpen:true);writer.Write(journal.ToJsonString());writer.Flush();stream.Flush(true);}File.Move(temporary,file,true);Publish();
    }
    public void SetCard(string? uid){journal["cardUid"]=uid;Save();}
    private async Task<bool> Restore(JsonObject lease)
    {
        try
        {
            var current=(await call("app.route.get",new() { ["identity"]=lease["identity"].Copy() })).Object();
            var desired=(JsonArray)current["endpoints"]!.DeepClone();string ours=lease["ownedEndpoint"].Text()!;
            for(int role=0;role<3;role++)if(desired[role].Text()==ours)desired[role]=lease["previous"]![role].Copy();
            if(!JsonNode.DeepEquals(desired,current["endpoints"]))await call("app.route.set",new() { ["identity"]=current["identity"].Copy(),["expected"]=current["endpoints"].Copy(),["endpoints"]=desired });
            return true;
        }
        catch(ModelException e){lease["recoveryError"]=e.Message;return false;}
    }
    public async Task RestoreAll()
    {
        foreach(var lease in journal["leases"].Array().OfType<JsonObject>().ToArray())if(await Restore(lease))journal["leases"].Array().Remove(lease);
        Save();
    }
    public async Task Prepare(JsonObject? profile,JsonObject physical)
    {
        var desired=profile?["nodes"].Array().OfType<JsonObject>().Where(n=>n["kind"].Text()=="application" && n["ref"]?["muteOriginal"].Flag()==true).ToArray() ?? [];
        var card=physical["cards"].Array().OfType<JsonObject>().FirstOrDefault(c=>c["uid"].Text()==CardUid);
        bool conflict=card is not null && CablePolicy.Conflict(card,profile is null ? [] : [profile],physical);
        string? owned=card?["renderEndpointId"].Text() is {} endpoint ? @"\\?\SWD#MMDEVAPI#"+endpoint+"#{e6327cad-dcec-4949-ae8a-991e976a79d2}" : null;
        foreach(var lease in journal["leases"].Array().OfType<JsonObject>().ToArray())
        {
            bool keep=!conflict && lease["profileId"].Text()==profile?["id"].Text() && desired.Any(n=>n["id"].Text()==lease["nodeId"].Text() && n["ref"]?["executablePath"].Text()==lease["identity"]?["executablePath"].Text()) && lease["ownedEndpoint"].Text()==owned;
            if(!keep && await Restore(lease)){journal["leases"].Array().Remove(lease);Save();}
        }
        foreach(var node in desired)
        {
            var reference=node["ref"].Object();reference["takeoverReady"]=false;
            if(owned is null){reference["takeoverError"]="Install VB-CABLE, restart Windows, then switch original sound off to reserve an unused cable";continue;}
            if(conflict){reference["takeoverError"]="The takeover cable is now used by the canvas or Windows defaults. Original routes were restored. Use a separate cable, then switch original sound on and off.";continue;}
            reference.Remove("takeoverError");
            try
            {
                var current=(await call("app.route.get",new() { ["identity"]=reference.Copy() })).Object();
                var lease=journal["leases"].Array().OfType<JsonObject>().FirstOrDefault(x=>x["profileId"].Text()==profile!["id"].Text() && x["nodeId"].Text()==node["id"].Text());
                if(lease is null)
                {
                    lease=new() { ["profileId"]=profile!["id"].Copy(),["nodeId"]=node["id"].Copy(),["identity"]=current["identity"].Copy(),["ownedEndpoint"]=owned,["previous"]=current["endpoints"].Copy() };
                    journal["leases"].Array().Add(lease);Save();
                    await call("app.route.set",new() { ["identity"]=current["identity"].Copy(),["expected"]=current["endpoints"].Copy(),["endpoints"]=new JsonArray(owned,owned,owned) });
                }
                else if(current["endpoints"].Array().Any(x=>x.Text()!=owned))throw new ModelException("Application routing changed in Windows; switch original sound on, then off to take over again");
                reference["takeoverReady"]=true;reference["takeoverCardUid"]=CardUid;
            }
            catch(ModelException e){reference["takeoverError"]=e.Message;}
        }
        Publish();
    }
    public JsonObject Status=>JsonNode.Parse(Volatile.Read(ref publishedStatus)).Object();
}
