// SPDX-License-Identifier: MIT
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Sonicanvas;

public sealed class ConfigStore : IDisposable
{
    private readonly string file;
    private readonly FileStream ownership;
    public ConfigStore(string home)
    {
        Directory.CreateDirectory(home);
        file=Path.Combine(home,"config.json");
        ownership=new FileStream(Path.Combine(home,"control.lock"),FileMode.OpenOrCreate,FileAccess.ReadWrite,FileShare.None);
    }
    public JsonObject? Load()
    {
        if (!File.Exists(file)) return null;
        try
        {
            return JsonNode.Parse(File.ReadAllText(file)) as JsonObject ?? throw new JsonException("expected an object");
        }
        catch (JsonException e)
        {
            string backup=file+".corrupt."+DateTimeOffset.UtcNow.ToString("yyyyMMddTHHmmssfff")+"."+Guid.NewGuid().ToString("N");
            File.Copy(file,backup,false);
            throw new ModelException($"配置文件损坏：{file}；原文件保留，备份：{backup}；{e.Message}");
        }
    }
    public void Save(JsonObject state)
    {
        string temp=file+"."+Guid.NewGuid().ToString("N")+".tmp";
        try
        {
            using (var stream=new FileStream(temp,FileMode.CreateNew,FileAccess.Write,FileShare.None))
            {
                var bytes=Encoding.UTF8.GetBytes(state.ToJsonString(new JsonSerializerOptions { WriteIndented=true }));
                stream.Write(bytes); stream.Flush(flushToDisk:true);
            }
            File.Move(temp,file,overwrite:true);
        }
        finally { if (File.Exists(temp)) File.Delete(temp); }
    }
    public void Dispose() => ownership.Dispose();
}
