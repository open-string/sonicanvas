// SPDX-License-Identifier: MIT
using System.Diagnostics;
using System.Text;
using System.Text.Json.Nodes;
namespace Sonicanvas;
public sealed class PluginCatalog(string executable)
{
    private readonly SemaphoreSlim gate=new(1,1);
    private JsonObject? cached;
    public async Task<JsonObject> Resolve(JsonObject reference)
    {
        var catalog=await Scan();return catalog["plugins"].Array().OfType<JsonObject>().SingleOrDefault(p=>p["format"].Text()==reference["format"].Text() && p["id"].Text()==reference["id"].Text() && p["path"].Text()==reference["path"].Text())?.DeepClone() as JsonObject ?? throw new ModelException("plugin not found in the current scan; refresh plugins");
    }
    public async Task<JsonObject> Scan(bool refresh=false)
    {
        await gate.WaitAsync();
        try
        {
            if(cached is not null && !refresh)return (JsonObject)cached.DeepClone();
            var plugins=new JsonArray();var errors=new JsonArray();var searched=new JsonArray();
            var roots=new List<string>();
            foreach(string parent in new[] {Environment.GetFolderPath(Environment.SpecialFolder.CommonProgramFiles),Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"Programs","Common")})
                if(!string.IsNullOrEmpty(parent))foreach(string format in new[] {"CLAP","VST3","LV2"})roots.Add(Path.Combine(parent,format));
            foreach(string root in (Environment.GetEnvironmentVariable("SONICANVAS_PLUGIN_PATH") ?? "").Split(Path.PathSeparator,StringSplitOptions.RemoveEmptyEntries))roots.Add(Path.GetFullPath(root));
            var candidates=new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach(string root in roots.Distinct(StringComparer.OrdinalIgnoreCase))
            {
                searched.Add(root);if(!Directory.Exists(root))continue;
                try { Walk(root,0,candidates); }catch(Exception e) when(e is IOException or UnauthorizedAccessException) {errors.Add(new JsonObject { ["path"]=root,["error"]=e.Message });}
            }
            foreach(string path in candidates.Order(StringComparer.OrdinalIgnoreCase))
            {
                try
                {
                    var info=new ProcessStartInfo(executable) {UseShellExecute=false,CreateNoWindow=true,RedirectStandardOutput=true,RedirectStandardError=true,StandardOutputEncoding=Encoding.UTF8};info.ArgumentList.Add("plugin-probe");info.ArgumentList.Add(path);
                    using var child=Process.Start(info) ?? throw new IOException("cannot start plugin probe");
                    using var timeout=new CancellationTokenSource(TimeSpan.FromSeconds(20));
                    try
                    {
                        var output=ReadBounded(child.StandardOutput,timeout.Token);var error=ReadBounded(child.StandardError,timeout.Token);
                        await child.WaitForExitAsync(timeout.Token);string text=await output;_ = await error;
                        string? line=text.Split('\n').LastOrDefault(x=>x.StartsWith("SONICANVAS_PLUGIN_RESULT ",StringComparison.Ordinal));
                        if(child.ExitCode!=0 || line is null)throw new IOException($"plugin probe failed (exit {child.ExitCode})");
                        var result=JsonNode.Parse(line["SONICANVAS_PLUGIN_RESULT ".Length..]).Array();foreach(var plugin in result)plugins.Add(plugin.Copy());
                    }
                    catch {try {if(!child.HasExited)child.Kill(true);}catch(InvalidOperationException){}throw;}
                }
                catch(Exception e) when(e is IOException or InvalidOperationException or System.Text.Json.JsonException or OperationCanceledException or System.ComponentModel.Win32Exception)
                { errors.Add(new JsonObject { ["path"]=path,["error"]=e is OperationCanceledException ? "plugin scan timed out after 20 seconds" : e.Message }); }
            }
            cached=new JsonObject { ["available"]=OperatingSystem.IsWindows() && File.Exists(executable),["plugins"]=plugins,["errors"]=errors,["searchedPaths"]=searched,["formats"]=new JsonArray("clap","vst3","lv2") };return (JsonObject)cached.DeepClone();
        }
        finally {gate.Release();}
    }
    private static void Walk(string directory,int depth,HashSet<string> result)
    {
        if(depth>6 || result.Count>=512)return;
        foreach(string path in Directory.EnumerateFileSystemEntries(directory))
        {
            if(result.Count>=512)break;var attributes=File.GetAttributes(path);if((attributes&FileAttributes.ReparsePoint)!=0)continue;
            string extension=Path.GetExtension(path);if(extension.Equals(".lv2",StringComparison.OrdinalIgnoreCase)||extension.Equals(".clap",StringComparison.OrdinalIgnoreCase)||extension.Equals(".vst3",StringComparison.OrdinalIgnoreCase))result.Add(Path.GetFullPath(path));
            else if((attributes&FileAttributes.Directory)!=0)Walk(path,depth+1,result);
        }
    }
    private static async Task<string> ReadBounded(StreamReader reader,CancellationToken token)
    {
        var result=new StringBuilder();var buffer=new char[4096];int count;
        while((count=await reader.ReadAsync(buffer.AsMemory(),token))>0) {if(result.Length+count>4*1024*1024)throw new IOException("plugin probe output exceeds 4 MiB");result.Append(buffer,0,count);}return result.ToString();
    }
}
