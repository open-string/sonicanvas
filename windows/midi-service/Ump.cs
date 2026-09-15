// SPDX-License-Identifier: MIT
internal static class Ump
{
    public static IEnumerable<uint[]> Encode(byte[] bytes)
    {
        if(bytes.Length is <1 or >65536)throw new ArgumentException("MIDI packet must contain 1..65536 bytes");
        byte status=bytes[0];
        if(status==0xf0)
        {
            if(bytes.Length<2 || bytes[^1]!=0xf7 || bytes[1..^1].Any(b=>b>127))throw new ArgumentException("invalid SysEx7 framing");
            int total=bytes.Length-2,at=0;
            do
            {
                int count=Math.Min(6,total-at);uint form=total<=6 ? 0u : at==0 ? 1u : at+count==total ? 3u : 2u;
                uint a=0x30000000u|(form<<20)|((uint)count<<16),b=0;
                for(int i=0;i<count;i++) {if(i<2)a|=(uint)bytes[at+i+1]<<(8*(1-i));else b|=(uint)bytes[at+i+1]<<(8*(5-i));}
                yield return [a,b];at+=count;
            }while(at<total);
        }
        else
        {
            int length=status<0x80 || status is 0xf4 or 0xf5 or 0xf7 or 0xf9 or 0xfd ? 0 : status<0xc0 ? 3 : status<0xe0 ? 2 : status<0xf0 ? 3 : status is 0xf1 or 0xf3 ? 2 : status==0xf2 ? 3 : 1;
            if(bytes.Length!=length || bytes.Skip(1).Any(b=>b>127))throw new ArgumentException("invalid MIDI message");
            uint word=(status<0xf0 ? 0x20000000u : 0x10000000u)|((uint)status<<16);
            if(bytes.Length>1)word|=(uint)bytes[1]<<8;if(bytes.Length>2)word|=bytes[2];yield return [word];
        }
    }
    public static void Test()
    {
        if(Encode([0x90,60,100]).Single()[0]!=0x20903c64 || Encode([0xf8]).Single()[0]!=0x10f80000)throw new Exception("short UMP encoding");
        var bytes=new byte[]{0xf0,1,2,3,4,5,6,7,8,9,10,11,12,13,0xf7};var packets=Encode(bytes).ToArray();
        if(packets.Length!=3 || packets[0][0]!=0x30160102 || packets[0][1]!=0x03040506 || packets[1][0]!=0x30260708 || packets[2][0]!=0x30310d00)throw new Exception("SysEx7 packet boundaries");
        if(Encode([0xf0,0xf7]).Single()[0]!=0x30000000)throw new Exception("empty SysEx7");
    }
}
