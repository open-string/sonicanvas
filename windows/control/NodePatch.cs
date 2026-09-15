// SPDX-License-Identifier: MIT
using System.Text.Json.Nodes;

namespace Sonicanvas;

public static class NodePatch
{
    public static void Apply(JsonObject n, JsonObject patch)
    {
        var p=n["params"].Object(); string k=Model.Kind(n), type=n["type"].Text()!;
        if (patch["volume"].Number() is { } volume) p["volume"]=Math.Clamp(volume,0,1);
        if (patch.ContainsKey("muted")) p["muted"]=patch["muted"].Flag();
        foreach (var key in new[] { "pinned", "mono" })
            if ((key != "mono" || type == "source") && patch[key].Boolean() is { } b) p[key]=b;
        if (patch["name"].Text() is { } name)
        {
            name=name.Trim(); if (name.Length==0) throw new ModelException("node name cannot be empty");
            if (type=="processor") p["name"]=name; else if (n["ref"] is JsonObject r) r["name"]=name;
        }
        if (k=="application" && patch["muteOriginal"].Boolean() is { } mute) n["ref"]!["muteOriginal"]=mute;
        if (k=="filter" && patch["filterType"].Text() is { } filter)
        {
            if (!Model.Filters.Contains(filter)) throw new ModelException("filterType must be one of "+string.Join(", ",Model.Filters));
            p["filterType"]=filter;
        }
        if (k is "filter" or "tone" && patch["freq"].Number() is { } freq) p["freq"]=Math.Clamp(freq,20,20000);
        if (k=="tone" && patch["amp"].Number() is { } amp) p["amp"]=Math.Clamp(amp,0,1);
        if (k=="seq")
        {
            if (patch["step"] is JsonObject step)
            {
                int i=step["i"].Rounded() ?? -1;
                if (i<0 || i>=16) throw new ModelException("step.i out of range: "+(step["i"].Coerced() ?? "?"));
                if (step.ContainsKey("on")) p["steps"]![i]!["on"]=step["on"].Flag();
                if (step["note"].Rounded() is { } note) p["steps"]![i]!["note"]=Math.Clamp(note,0,127);
            }
            if (patch["steps"] is JsonArray steps) p["steps"]=Model.Steps(steps);
            if (patch["bpm"].Rounded() is { } bpm) p["bpm"]=Math.Clamp(bpm,30,300);
            if (patch["division"] is not null)
            {
                int d=patch["division"].Rounded() ?? 0;
                if (d is not (1 or 2 or 4)) throw new ModelException("division must be one of 1, 2, 4（每拍步数）");
                p["division"]=d;
            }
            if (patch["gate"].Number() is { } gate) p["gate"]=Math.Clamp(gate,.05,1);
            if (patch["playing"].Boolean() is { } playing) p["playing"]=playing;
        }
        if (k is "tone" or "player" && patch.ContainsKey("on")) p["on"]=patch["on"].Flag() && (k!="player" || p["file"] is not null);
        if (k=="player")
        {
            if (patch.ContainsKey("file"))
            {
                p["file"]=patch["file"].Text();
                if (p["file"] is null) p["on"]=false; else n["ref"]!["name"]=Model.FileName(p["file"].Text());
            }
            if (patch["loop"].Boolean() is { } loop) p["loop"]=loop;
        }
        if(k=="plugin" && patch["pluginState"].Text() is {} state) {if(state.Length>2*1024*1024)throw new ModelException("plugin state exceeds 2 MiB");p["pluginState"]=state;}
        if (k=="plugin" && patch.ContainsKey("pluginParams"))
        {
            if (patch["pluginParams"] is not JsonObject entries) throw new ModelException("pluginParams must be an object of {paramId: number}");
            foreach (var (key,value) in entries)
                p["pluginParams"]![key]=value.Number() ?? throw new ModelException($"pluginParams[{key}] must be a finite number");
        }
        foreach (var axis in new[] { "x", "y" }) if (patch[axis].Rounded() is { } value) n[axis]=value;
        if (k!="mixer" && patch["channels"] is not null)
        {
            int ch=Model.Channels(patch["channels"],2); n["channels"]=ch;
            if (k=="soundcard") n["inChannels"]=ch;
        }
        if (type=="processor" && patch["inChannels"] is not null)
        {
            int ch=Model.Channels(patch["inChannels"],2,"inChannels"); n["inChannels"]=ch;
            if (k=="mixer")
            {
                var old=p["inputGains"] as JsonArray;
                p["inputGains"]=new JsonArray(Enumerable.Range(0,ch).Select(i=>i<(old?.Count ?? 0) ? old![i].Copy() : JsonValue.Create(1.0)).ToArray());
            }
        }
        if (k=="mixer" && patch["inputGain"] is JsonObject gain)
        {
            int port=gain["port"].Rounded() ?? -1;
            if (port<0 || port>=n["inChannels"].Rounded()) throw new ModelException("inputGain.port out of range: "+(gain["port"].Coerced() ?? "?"));
            p["inputGains"]![port]=J.Clamp(gain["volume"],0,0,1);
        }
    }
}
