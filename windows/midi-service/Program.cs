// SPDX-License-Identifier: MIT
using System.Runtime.CompilerServices;
using System.Text.Json;
using Windows.Devices.Midi2;
using Windows.Devices.Midi2.Enumeration;
using Windows.Devices.Midi2.Transports.Virtual;
internal static class Program
{
    static int Main(string[] args)
    {
        try
        {
            if(args.SequenceEqual(new[]{"--ump-self-test"})) {Ump.Test();Console.WriteLine("PASS MIDI 1 channel/system and SysEx7 UMP framing");return 0;}
            if(args.SequenceEqual(new[]{"--probe"})) {Reply(new{available=Available()});return 0;}
            if(args.Length!=2 || args[0]!="--name" || args[1].Length>128)throw new ArgumentException("expected --probe or --name NAME");
            return Run(args[1]);
        }
        catch(Exception e) {Reply(new {available=false,error=e.Message});return args.SequenceEqual(new[]{"--probe"}) ? 0 : 1;}
    }
    static void Reply(object value){Console.WriteLine("SONICANVAS_MIDI_RESULT "+JsonSerializer.Serialize(value));Console.Out.Flush();}
    [MethodImpl(MethodImplOptions.NoInlining)]
    static bool Available()=>OperatingSystem.IsWindowsVersionAtLeast(10,0,26100) && ServiceAvailable();
    // Keep WinRT activation/JIT outside the Win10 path. WinMM MIDI remains available.
    [MethodImpl(MethodImplOptions.NoInlining)]
    static bool ServiceAvailable()=>MidiApi.EnsureServiceAvailable() && MidiVirtualDeviceManager.IsTransportAvailable;
    [MethodImpl(MethodImplOptions.NoInlining)]
    static int Run(string name)
    {
        if(!Available())throw new InvalidOperationException("Windows MIDI Services virtual-device transport is unavailable on this Windows installation");
        var declared=new MidiDeclaredEndpointInfo{Name=name,ProductInstanceId=name,SpecificationVersionMajor=1,SpecificationVersionMinor=1,SupportsMidi10Protocol=true,SupportsMidi20Protocol=false,HasStaticFunctionBlocks=true};
        var config=new MidiVirtualDeviceCreationConfig(name,"Sonicanvas MIDI output","Sonicanvas",declared){CreateOnlyUmpEndpoints=false};
        config.FunctionBlocks.Add(new MidiFunctionBlock{Number=0,Name=name,IsActive=true,FirstGroup=new MidiGroup(0),GroupCount=1,Direction=MidiFunctionBlockDirection.BlockOutput,UIHint=MidiFunctionBlockUIHint.Sender});
        using var session=MidiSession.Create(name) ?? throw new IOException("MIDI session creation failed");
        var device=MidiVirtualDeviceManager.CreateVirtualDevice(config) ?? throw new IOException("virtual MIDI device creation failed");
        var connection=session.CreateEndpointConnection(device.DeviceEndpointDeviceId) ?? throw new IOException("virtual MIDI connection failed");
        if(connection.AddMessageProcessingPlugin(device)!=MidiMessageProcessingPluginAddResult.Succeeded || !connection.Open())throw new IOException("virtual MIDI connection could not be opened");
        try
        {
            Reply(new{available=true,name,endpointId=device.DeviceEndpointDeviceId});
            string? line;
            while((line=Console.ReadLine()) is not null)
            {
                if(line.Length>400000)throw new IOException("MIDI request exceeds limit");
                byte[] bytes=JsonSerializer.Deserialize<List<byte>>(line)?.ToArray() ?? throw new IOException("missing MIDI bytes");
                foreach(var packet in Ump.Encode(bytes))
                {
                    var result=packet.Length==1 ? connection.SendSingleMessageWords(0,packet[0]) : connection.SendSingleMessageWords(0,packet[0],packet[1]);
                    if(!MidiEndpointConnection.SendMessageSucceeded(result))throw new IOException("Windows MIDI Services rejected the MIDI message");
                }
            }
        }
        finally {session.DisconnectEndpointConnection(connection.ConnectionId);}
        return 0;
    }
}
