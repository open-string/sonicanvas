// SPDX-License-Identifier: MIT
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
try
{
    if(args.Length==0 || args.Contains("--help"))
    {
        Console.WriteLine("""
        sonicanvas-cli [--home DIR | --port PORT] status|profiles|devices|apps|midi|plugins|diagnostics|events
        sonicanvas-cli [options] request METHOD /api/PATH [--json JSON | --file FILE | --stdin] [--out FILE]
        sonicanvas-cli [options] record start|stop NODE_ID
        sonicanvas-cli [options] activate PROFILE_ID | undo | redo
        All results are JSON. API paths expose all graph, MIDI, plugin, card and exchange operations.
        Default: connect to the running desktop app using its per-user endpoint file.
        --home selects an isolated control instance. --port explicitly selects a localhost instance.
        Input bodies are limited to 16 MiB. Non-success HTTP responses return exit code 1.
        """);return 0;
    }
    var positional=new List<string>();var options=new Dictionary<string,string>();bool stdin=false;
    for(int i=0;i<args.Length;i++)
    {
        string a=args[i];
        if(a=="--stdin") {if(stdin)throw new ArgumentException("duplicate --stdin");stdin=true;}
        else if(a.StartsWith("--")) {if(a is not ("--home" or "--port" or "--json" or "--file" or "--out") || i+1==args.Length || !options.TryAdd(a,args[++i]))throw new ArgumentException("unknown, duplicate or incomplete option");}
        else positional.Add(a);
    }
    if(positional.Count==0)throw new ArgumentException("command is required");
    if(options.ContainsKey("--port") && options.ContainsKey("--home"))throw new ArgumentException("choose --port or --home");
    JsonNode? endpoint=null;int port;
    if(options.TryGetValue("--port",out var text)) {if(!int.TryParse(text,out port)||port<1024||port>65535)throw new ArgumentException("port must be 1024..65535");}
    else
    {
        string home=options.GetValueOrDefault("--home") ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"Sonicanvas.WindowsPreview");
        endpoint=JsonNode.Parse(await File.ReadAllTextAsync(Path.Combine(home,"endpoint.json"))) ?? throw new IOException("missing endpoint");
        port=endpoint["port"]!.GetValue<int>();if(port<1024||port>65535)throw new IOException("invalid endpoint port");
    }
    string method="GET",path;
    if(positional[0]=="request" && positional.Count==3) {method=positional[1].ToUpperInvariant();path=positional[2];}
    else if(positional.Count==1 && new[]{"status","profiles","devices","apps","midi","plugins","diagnostics","events"}.Contains(positional[0]))path="/api/"+(positional[0] switch {"status"=>"health","devices"=>"physical",_=>positional[0]});
    else if(positional.Count==1 && positional[0] is "undo" or "redo") {method="POST";path="/api/"+positional[0];}
    else if(positional.Count==2 && positional[0]=="activate") {method="POST";path="/api/profiles/"+Uri.EscapeDataString(positional[1])+"/activate";}
    else if(positional.Count==3 && positional[0]=="record" && positional[1] is "start" or "stop") {method="POST";path="/api/record/"+positional[1];options.Add("--json",JsonSerializer.Serialize(new{nodeId=positional[2]}));}
    else throw new ArgumentException("invalid command; use --help");
    if(method is not ("GET" or "POST" or "PATCH" or "DELETE") || !path.StartsWith("/api/",StringComparison.Ordinal) || path.Contains('\\') || path.Contains('#') || Uri.UnescapeDataString(path).Split('/').Any(s=>s is "." or ".."))throw new ArgumentException("request requires an API path and GET/POST/PATCH/DELETE");
    if((stdin?1:0)+(options.ContainsKey("--json")?1:0)+(options.ContainsKey("--file")?1:0)>1)throw new ArgumentException("choose one body source");
    string? body=options.GetValueOrDefault("--json");
    if(options.TryGetValue("--file",out var file)) {if(new FileInfo(file).Length>16*1024*1024)throw new ArgumentException("body exceeds 16 MiB");body=await File.ReadAllTextAsync(file);}
    if(stdin) {var buffer=new char[8192];var result=new StringBuilder();int n;while((n=await Console.In.ReadAsync(buffer))>0) {result.Append(buffer,0,n);if(result.Length>16*1024*1024)throw new ArgumentException("body exceeds 16 MiB");}body=result.ToString();}
    if(body is not null) {if(Encoding.UTF8.GetByteCount(body)>16*1024*1024)throw new ArgumentException("body exceeds 16 MiB");using var parsed=JsonDocument.Parse(body);}
    if(options.ContainsKey("--out") && method!="GET")throw new ArgumentException("--out requires GET");
    using var http=new HttpClient(new HttpClientHandler{UseProxy=false,AllowAutoRedirect=false}){BaseAddress=new Uri($"http://127.0.0.1:{port}"),Timeout=TimeSpan.FromSeconds(60)};
    var health=JsonNode.Parse(await http.GetStringAsync("/api/health"))?["data"];
    if(health?["app"]?.GetValue<string>()!="sonicanvas" || (endpoint is not null && (health["instanceId"]?.ToString()!=endpoint["instanceId"]?.ToString() || health["processId"]?.ToString()!=endpoint["processId"]?.ToString())))throw new IOException("endpoint identity changed; reopen the application before retrying");
    using var request=new HttpRequestMessage(new HttpMethod(method),path);
    if(body is not null)request.Content=new StringContent(body,Encoding.UTF8,"application/json");
    using var cancel=new CancellationTokenSource();Console.CancelKeyPress+=(_,e)=> {e.Cancel=true;cancel.Cancel();};
    using var response=await http.SendAsync(request,HttpCompletionOption.ResponseHeadersRead,cancel.Token);
    if(path=="/api/events" && response.IsSuccessStatusCode)
    {
        await using var stream=await response.Content.ReadAsStreamAsync(cancel.Token);using var reader=new StreamReader(stream);string? line;
        try {while((line=await reader.ReadLineAsync(cancel.Token)) is not null)Console.WriteLine(line);}catch(OperationCanceledException) when(cancel.IsCancellationRequested){}
        return 0;
    }
    if(options.TryGetValue("--out",out var destination) && response.IsSuccessStatusCode)
    {
        await using var outputFile= new FileStream(destination,FileMode.CreateNew,FileAccess.Write,FileShare.None);
        await response.Content.CopyToAsync(outputFile,cancel.Token);Console.WriteLine(JsonSerializer.Serialize(new{ok=true,file=Path.GetFullPath(destination),bytes=outputFile.Length}));return 0;
    }
    var output=await response.Content.ReadAsStringAsync(cancel.Token);
    using var json=JsonDocument.Parse(output);Console.WriteLine(output);return response.IsSuccessStatusCode ? 0 : 1;
}
catch(Exception e) {Console.Error.WriteLine(JsonSerializer.Serialize(new {ok=false,error=e.Message}));return 1;}
