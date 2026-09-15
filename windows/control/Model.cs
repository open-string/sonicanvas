// SPDX-License-Identifier: MIT
// Product semantics are ported from native/control/Sources/SonicanvasKit/Model.swift.
using System.Text.Json.Nodes;

namespace Sonicanvas;

public static class Model
{
    public const int Version = 4;
    public static readonly string[] Sources = ["input", "application", "system", "tone", "midi", "player", "seq"];
    public static readonly string[] Processors = ["mixer", "filter", "recorder", "plugin", "block"];
    public static readonly string[] Outputs = ["device", "midiout"];
    public static readonly string[] Kinds = [..Sources, ..Processors, ..Outputs, "soundcard"];
    public static readonly string[] Formats = ["clap", "au", "lv2", "vst3"];
    public static readonly string[] Filters = ["gain", "lowpass", "highpass"];
    public static readonly string[] InnerKinds = ["mixer", "filter", "plugin", "tone", "player", "seq"];
    public static readonly Dictionary<string, string> Labels = new()
    {
        ["input"]="输入设备", ["application"]="应用程序", ["system"]="系统音频", ["tone"]="信号发生器",
        ["midi"]="MIDI 设备", ["player"]="播放器", ["seq"]="音序器", ["midiout"]="MIDI 输出",
        ["mixer"]="混音器", ["filter"]="滤波器", ["recorder"]="录音机", ["plugin"]="音频插件",
        ["block"]="Block", ["device"]="输出设备", ["soundcard"]="声卡"
    };
    public static string Kind(JsonObject n) => n["kind"].Text() ?? "";
    public static int Channels(JsonNode? value, int fallback, string field = "channels", int low = 1)
    {
        var count = value is null ? fallback : value.Rounded() ?? -1;
        if (count < low || count > 64) throw new ModelException($"{field} must be an integer between {low} and 64");
        return count;
    }
    public static JsonObject Profile(string? name, bool autolife = false)
    {
        name = name?.Trim();
        if (string.IsNullOrEmpty(name)) throw new ModelException("profile name is required");
        var p = new JsonObject { ["id"]=J.Id("prf"), ["name"]=name, ["nodes"]=new JsonArray(), ["edges"]=new JsonArray(), ["createdAt"]=J.Now(), ["updatedAt"]=J.Now() };
        if (autolife) p["autolife"] = true;
        return p;
    }
    public static JsonObject Node(JsonObject s)
    {
        string k = s["kind"].Text() ?? "";
        if (!Kinds.Contains(k)) throw new ModelException("node kind must be one of " + string.Join(", ", Kinds));
        string type = Sources.Contains(k) ? "source" : Processors.Contains(k) ? "processor" : Outputs.Contains(k) ? "output" : "soundcard";
        var plugin = (s["plugin"].Truthy() ? s["plugin"] : s["ref"]).Copy() as JsonObject;
        string? format = plugin?["format"].Text();
        if (k == "plugin")
        {
            if (format is null || !Formats.Contains(format)) throw new ModelException("plugin node requires format ∈ " + string.Join('/', Formats));
            if (plugin?["pluginId"].Text() is { } pid) plugin["id"] = pid;
            if (!plugin?["id"].Truthy() ?? true) throw new ModelException(format == "au" ? "plugin node requires plugin {id}" : "plugin node requires plugin {path, id}");
            if (format != "au" && !plugin!["path"].Truthy()) throw new ModelException("plugin node requires plugin {path, id}");
        }
        JsonObject? block = null;
        if (k == "block")
        {
            block = s["block"].Copy() as JsonObject;
            if (block?["nodes"] is not JsonArray || block["edges"] is not JsonArray || block["inputs"] is not JsonArray || block["outputs"] is not JsonArray)
                throw new ModelException("block node requires an embedded definition {name, nodes, edges, inputs, outputs}");
            foreach (var n in block["nodes"].Array())
                if (!InnerKinds.Contains(n?["kind"].Text())) throw new ModelException($"Block 内不允许 {n?["kind"].Text()} 节点（仅 {string.Join('/', InnerKinds)})");
        }
        int channels;
        if (k == "mixer")
        {
            if (s["channels"] is not null && s["channels"].Number() != 1) throw new ModelException("mixer 输出端口恒为 1（全部输入混到单输出）");
            channels = 1;
        }
        else if (k is "midi" or "midiout" or "seq") channels = 0;
        else if (k == "block") channels = Math.Min(8, block!["outputs"].Array().Count);
        else channels = Channels(s["channels"], plugin?["outChannels"].Rounded() ?? 2);
        int inputs = 0;
        if (type == "soundcard") inputs = channels;
        else if (k == "block") inputs = Math.Min(8, block!["inputs"].Array().Count);
        else if (k == "plugin" && (s["inChannels"] ?? plugin?["inChannels"]).Rounded() == 0) inputs = 0;
        else if (type == "processor") inputs = k == "filter" ? channels : Channels(s["inChannels"] ?? (k == "plugin" ? plugin?["inChannels"] : null), k == "mixer" ? 2 : channels, "inChannels");
        else if (k == "application") inputs = 2;

        JsonObject? reference = null;
        string? name = s["name"].Text();
        switch (k)
        {
            case "input": case "device": case "soundcard":
                var dev = s["device"] ?? s["ref"];
                string? id = dev.Text() ?? (dev as JsonObject)?["id"].Coerced();
                if (id is null) throw new ModelException($"{k} node requires a device (id or name)");
                reference = new() { ["id"]=id, ["name"]=dev is JsonObject ? dev["name"].Text() ?? id : name ?? id };
                // Opaque endpoint identity and platform metadata survive duplication/import.
                if (dev is JsonObject dobj)
                    foreach (string key in new[] { "uid", "platform", "endpointId", "renderEndpointId", "captureEndpointId", "direction" })
                        if (dobj[key] is not null) reference[key] = dobj[key].Copy();
                if (k == "soundcard") reference["virtual"] = true;
                break;
            case "application":
                string app = J.Required(s["app"] ?? s["ref"]?["name"] ?? s["name"], "application node requires an app name");
                reference = new() { ["id"]="app:"+app, ["name"]=app };
                if ((s["muteOriginal"] ?? s["ref"]?["muteOriginal"]).Boolean() is { } mute) reference["muteOriginal"] = mute;
                foreach (string key in new[] { "platform", "pid", "executablePath", "processCreatedAt", "packageFamilyName" })
                    if ((s[key] ?? s["ref"]?[key]) is { } value) reference[key] = value.Copy();
                break;
            case "system":
                reference = s["ref"] is JsonObject sys && sys["id"].Text() is not null ? (JsonObject)sys.DeepClone() : new() { ["id"]="system", ["name"]="系统音频" };
                break;
            case "tone": case "seq": case "player":
                reference = new() { ["id"]=k, ["name"]=name ?? (k == "player" ? FileName(s["file"].Text()) : null) ?? Labels[k] };
                break;
            case "midi": case "midiout":
                var md = s["device"] ?? s["ref"];
                string virtualId = k == "midi" ? "keyboard" : "virtual";
                if (s["virtual"].Flag() || md?["virtual"].Flag() == true || md?["id"].Text() == virtualId)
                    reference = new() { ["id"]=virtualId, ["name"]=name ?? md?["name"].Text() ?? (k == "midi" ? "键盘 MIDI" : "sonicanvas MIDI 输出"), ["virtual"]=true };
                else
                {
                    string mid = md?["id"].Coerced() ?? throw new ModelException($"{k} node requires a device {{id, name}} or virtual:true");
                    reference = new() { ["id"]=mid, ["name"]=md?["name"].Text() ?? mid };
                }
                break;
            case "plugin":
                string plugId = plugin!["id"].Text() ?? "", path = plugin["path"].Text() ?? "";
                reference = new() { ["id"]=format == "au" ? "au:"+plugId : $"{format}:{path}#{plugId}", ["name"]=name ?? plugin["name"].Text() ?? plugId,
                    ["format"]=format, ["path"]=path, ["pluginId"]=plugId, ["vendor"]=plugin["vendor"].Text() ?? "", ["version"]=plugin["version"].Text() ?? "" };
                if (plugin["notes"].Flag()) reference["notes"] = true;
                break;
        }
        bool automatic = s["origin"].Text() == "auto";
        JsonObject p = new() { ["volume"]=J.Clamp(s["volume"],1,0,1), ["muted"]=s["muted"].Flag(), ["origin"]=automatic ? "auto" : "manual" };
        if (s["pinned"].Boolean() is { } pinned) p["pinned"] = pinned; else if (!automatic) p["pinned"] = true;
        if (type == "source" && s["mono"].Boolean() is { } mono) p["mono"] = mono;
        if (k == "filter") { p["filterType"] = Filters.Contains(s["filterType"].Text()) ? s["filterType"].Text() : "gain"; p["freq"] = J.Clamp(s["freq"],1000,20,20000); }
        if (k == "tone") { p["freq"] = J.Clamp(s["freq"],440,20,20000); p["amp"] = J.Clamp(s["amp"],.85,0,1); p["on"] = s["on"].Flag(); }
        if (k == "player") { if (s["file"].Text() is { } file) p["file"]=file; p["loop"]=s["loop"].Flag(); p["on"]=s["on"].Flag() && p["file"] is not null; }
        if (k == "seq")
        {
            p["steps"] = Steps(s["steps"] as JsonArray); p["bpm"] = Math.Clamp(s["bpm"].Rounded() ?? 120,30,300);
            int division = s["division"].Rounded() ?? 0;
            p["division"] = division is 1 or 2 or 4 ? division : 4;
            p["gate"]=J.Clamp(s["gate"],.6,.05,1); p["playing"]=s["playing"].Flag();
        }
        if (type == "processor") p["name"] = (name ?? (k == "plugin" ? reference?["name"].Text() : k == "block" ? block?["name"].Text() : Labels[k]) ?? Labels[k]).Trim();
        if (k == "plugin")
        {
            JsonObject pp = new();
            if (s["pluginParams"] is JsonObject entries) foreach (var (key, value) in entries) if (value.Number() is { } d) pp[key]=d;
            p["pluginParams"]=pp;
            if(s["pluginState"].Text() is {} pluginState) { if(pluginState.Length>2*1024*1024)throw new ModelException("plugin state exceeds 2 MiB");p["pluginState"]=pluginState; }
        }
        if (k == "mixer")
        {
            var gains = s["inputGains"] as JsonArray;
            p["inputGains"] = new JsonArray(Enumerable.Range(0, inputs).Select(i => (JsonNode?)JsonValue.Create(gains is not null && i < gains.Count ? J.Clamp(gains[i],0,0,1) : 1)).ToArray());
        }
        JsonObject nout = new() { ["id"]=J.Id("nd"), ["type"]=type, ["kind"]=k, ["channels"]=channels, ["inChannels"]=inputs, ["params"]=p, ["createdAt"]=J.Now() };
        if (reference is not null) nout["ref"]=reference;
        if(k=="plugin" && s["replacementBackup"] is JsonObject backup) {
            if(backup.ToJsonString().Length>3*1024*1024)throw new ModelException("plugin replacement backup exceeds 3 MiB");
            nout["replacementBackup"]=backup.Copy();
        }
        if (block is not null) { nout["block"]=block; nout["ref"]=new JsonObject { ["id"]="block", ["name"]=p["name"].Text() ?? "Block" }; }
        foreach (var axis in new[] { "x", "y" }) if (s[axis].Rounded() is { } value) nout[axis]=value;
        return nout;
    }
    public static string? FileName(string? path) => path?.Replace('\\','/').Split('/').Last();
    public static JsonArray Steps(JsonArray? steps) => new(Enumerable.Range(0,16).Select(i =>
    {
        var s = steps is not null && i < steps.Count ? steps[i] as JsonObject : null;
        return (JsonNode)new JsonObject { ["on"]=s?["on"].Flag() ?? false, ["note"]=Math.Clamp(s?["note"].Rounded() ?? 60,0,127) };
    }).ToArray());
    public static int OutPorts(JsonObject n) => Kind(n) is "midi" or "seq" or "recorder" || n["type"].Text() == "output" ? 0 : n["channels"].Rounded() ?? 0;
    public static int InPorts(JsonObject n) => n["type"].Text() is "output" or "soundcard" ? n["channels"].Rounded() ?? 0 : n["type"].Text() == "processor" || Kind(n) == "application" ? n["inChannels"].Rounded() ?? 0 : 0;
    public static int MidiOut(JsonObject n) => Kind(n) is "midi" or "seq" ? 1 : 0;
    public static int MidiIn(JsonObject n) => Kind(n) == "midiout" || Kind(n) == "plugin" && n["ref"]?["notes"].Flag() == true || Kind(n) == "block" && (n["block"]?["midiIns"] as JsonArray)?.Count > 0 ? 1 : 0;
    public static string NodeKey(JsonObject n) => Kind(n) + "|" + (Kind(n) == "application" ? n["ref"]?["name"].Text() : n["ref"]?["id"].Text());
    public static string EdgeKey(JsonObject e) => $"{e["from"]?["node"].Text()}:{e["from"]?["ch"].Rounded()}->{e["to"]?["node"].Text()}:{e["to"]?["ch"].Rounded()}";
    public static JsonObject Edge(JsonObject s)
    {
        if (s["from"] is not JsonObject f || s["to"] is not JsonObject t || f["node"].Text() is not { } fn || t["node"].Text() is not { } tn)
            throw new ModelException("edge requires from:{node,ch} and to:{node,ch}");
        bool midi = s["midi"].Flag();
        int fc = midi ? 0 : f["ch"].Rounded() ?? -1, tc = midi ? 0 : t["ch"].Rounded() ?? -1;
        if (fc < 0 || fc >= 64 || tc < 0 || tc >= 64) throw new ModelException("edge channel must be a non-negative integer");
        if (fn == tn) throw new ModelException("cannot connect a node to itself");
        var e = new JsonObject { ["id"]=J.Id("ed"), ["from"]=new JsonObject { ["node"]=fn, ["ch"]=fc }, ["to"]=new JsonObject { ["node"]=tn, ["ch"]=tc } };
        if (midi) e["midi"]=true;
        if (s["muted"].Boolean() is { } m) e["muted"]=m;
        return e;
    }
    public static bool Reaches(JsonArray edges, string start, string target)
    {
        HashSet<string> seen = []; Stack<string> todo = new(); todo.Push(start);
        while (todo.TryPop(out var n))
        {
            if (n == target) return true;
            if (!seen.Add(n)) continue;
            foreach (var e in edges.OfType<JsonObject>()) if (!e["muted"].Flag() && e["from"]?["node"].Text() == n)
                todo.Push(e["to"]?["node"].Text() ?? "");
        }
        return false;
    }
    public static void ValidateEdge(JsonObject profile, JsonObject edge)
    {
        var nodes = profile["nodes"].Array().OfType<JsonObject>().ToArray(); var edges = profile["edges"].Array();
        string fid = edge["from"]!["node"].Text()!, tid = edge["to"]!["node"].Text()!;
        var f = nodes.FirstOrDefault(n=>n["id"].Text()==fid) ?? throw new ModelException("node not found: "+fid);
        var t = nodes.FirstOrDefault(n=>n["id"].Text()==tid) ?? throw new ModelException("node not found: "+tid);
        if (Kind(t) == "application") throw new ModelException($"无法直接向应用「{t["ref"]?["name"].Text() ?? tid}」的采集端送数据：系统不支持进程音频注入（经环回虚拟设备中转与直连语义不符）");
        if (edge["midi"].Flag() || MidiOut(f)>0)
        {
            if (MidiOut(f)==0) throw new ModelException("MIDI 连线的源必须是 MIDI 设备或音序器节点");
            if (MidiIn(t)==0) throw new ModelException($"「{t["params"]?["name"].Text() ?? t["ref"]?["name"].Text() ?? Kind(t)}」不接收 MIDI(只有乐器插件有 MIDI 输入端口)");
            edge["midi"]=true;
            if (edges.Any(e=>e?["midi"].Flag()==true && e?["from"]?["node"].Text()==fid && e?["to"]?["node"].Text()==tid)) throw new ModelException("连线已存在");
        }
        else
        {
            if (OutPorts(f)==0) throw new ModelException(Kind(f)+" 节点没有输出端口");
            if (InPorts(t)==0) throw new ModelException(Kind(t)+" 节点没有输入端口");
            if (edge["from"]!["ch"].Rounded() >= OutPorts(f)) throw new ModelException($"源端口越界：{edge["from"]!["ch"]}（共 {OutPorts(f)} 个输出端口）");
            if (edge["to"]!["ch"].Rounded() >= InPorts(t)) throw new ModelException($"目标端口越界：{edge["to"]!["ch"]}（共 {InPorts(t)} 个输入端口）");
            if (edges.OfType<JsonObject>().Any(e=>EdgeKey(e)==EdgeKey(edge))) throw new ModelException("连线已存在");
            if (Reaches(edges,tid,fid)) throw new ModelException("adding this edge would create a feedback loop");
        }
    }
    public static void Prune(JsonObject profile)
    {
        var nodes = profile["nodes"].Array().OfType<JsonObject>().ToDictionary(n=>n["id"].Text()!);
        var edges = profile["edges"].Array();
        for (int i=edges.Count-1;i>=0;i--)
        {
            var e=edges[i]!.Object();
            if (!nodes.TryGetValue(e["from"]!["node"].Text()!,out var f) || !nodes.TryGetValue(e["to"]!["node"].Text()!,out var t) ||
                (e["midi"].Flag() ? MidiOut(f)==0 || MidiIn(t)==0 : e["from"]!["ch"].Rounded()>=OutPorts(f) || e["to"]!["ch"].Rounded()>=InPorts(t))) edges.RemoveAt(i);
        }
    }
}
