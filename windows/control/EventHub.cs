// SPDX-License-Identifier: MIT
using System.Collections.Concurrent;
using System.Text.Json.Nodes;
using System.Threading.Channels;

namespace Sonicanvas;

public sealed class EventHub
{
    private record Frame(string Text,long? Revision);
    private readonly ConcurrentDictionary<Guid,Channel<Frame>> clients=new();
    private static string Encode(string name,JsonNode? value)=>$"event: {name}\ndata: {value?.ToJsonString() ?? "null"}\n\n";
    public void Publish(string name,JsonNode? value)
    {
        var frame=new Frame(Encode(name,value),name=="profiles" ? (long?)value?["revision"].Number() : null);
        foreach(var ch in clients.Values)ch.Writer.TryWrite(frame);
    }
    public async Task Connect(HttpContext context,RoutingEngine engine,CancellationToken shutdown=default)
    {
        using var abort=CancellationTokenSource.CreateLinkedTokenSource(context.RequestAborted,shutdown);
        var id=Guid.NewGuid();var channel=Channel.CreateBounded<Frame>(new BoundedChannelOptions(128) { FullMode=BoundedChannelFullMode.DropOldest,SingleReader=true });
        clients[id]=channel;
        context.Response.ContentType="text/event-stream";context.Response.Headers.CacheControl="no-store";
        try
        {
            await context.Response.WriteAsync(Encode("hello",new JsonObject { ["platform"]="windows" }),abort.Token);
            var initial=engine.Snapshot();long seen=(long)(initial["revision"].Number() ?? 0);
            await context.Response.WriteAsync(Encode("profiles",initial),abort.Token);
            await context.Response.Body.FlushAsync(abort.Token);
            while(!abort.Token.IsCancellationRequested)
            {
                using var timeout=CancellationTokenSource.CreateLinkedTokenSource(abort.Token);timeout.CancelAfter(TimeSpan.FromSeconds(15));
                try { if(!await channel.Reader.WaitToReadAsync(timeout.Token))break; }
                catch(OperationCanceledException) when(!abort.Token.IsCancellationRequested) { await context.Response.WriteAsync(": keepalive\n\n",abort.Token); }
                while(channel.Reader.TryRead(out var frame))
                {
                    if(frame.Revision is {} revision) { if(revision<=seen)continue;seen=revision; }
                    await context.Response.WriteAsync(frame.Text,abort.Token);
                }
                await context.Response.Body.FlushAsync(abort.Token);
            }
        }
        catch(OperationCanceledException) when(abort.Token.IsCancellationRequested) { }
        finally { clients.TryRemove(id,out _);channel.Writer.TryComplete(); }
    }
}
