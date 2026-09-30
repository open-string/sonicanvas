"""Windows 10/11 real application-loopback acceptance. Requires an audio output.

Opt-in: emits quiet 440 Hz and 880 Hz tones for up to 12 seconds. It captures only
the first tone's process and verifies that the unrelated process is excluded.
No drivers, default devices, certificates, or boot settings are changed.
"""
import argparse
import array
import hashlib
import json
import math
from pathlib import Path
import subprocess
import time
import wave

p=argparse.ArgumentParser(description=__doc__)
p.add_argument('--native',required=True);p.add_argument('--endpoint',required=True)
p.add_argument('--out',required=True);p.add_argument('--allow-test-tones',action='store_true',required=True)
a=p.parse_args();native=Path(a.native).resolve();out=Path(a.out).resolve();out.mkdir(parents=True,exist_ok=False)
def run(*args,timeout=30):
    result=subprocess.run([str(native),*args],capture_output=True,text=True,encoding='utf-8',timeout=timeout)
    if result.returncode: raise RuntimeError(result.stderr)
    return json.loads(result.stdout)
report={'passed':False,'nativeSha256':hashlib.sha256(native.read_bytes()).hexdigest(),'driverInstalledByTest':False}
processes=[]
try:
    report['probe']=run('diagnose');assert report['probe']['state']=='supported',report['probe']
    for frequency in (440,880):
        processes.append(subprocess.Popen([str(native),'tone','--endpoint',a.endpoint,'--frequency',str(frequency),'--gain','0.03','--seconds','12'],stdout=subprocess.PIPE,stderr=subprocess.PIPE))
    time.sleep(1)
    assert all(x.poll() is None for x in processes),'Tone output failed to start'
    report['capture']=run('capture-process','--pid',str(processes[0].pid),'--out',str(out/'application.wav'),'--seconds','5')
    with wave.open(str(out/'application.wav'),'rb') as wav:
        assert (wav.getframerate(),wav.getnchannels(),wav.getsampwidth())==(48000,2,2)
        pcm=array.array('h',wav.readframes(wav.getnframes()))[::2]
    pcm=pcm[4800:-4800];assert len(pcm)>48000
    # Integer-second windows prevent leakage from one test tone into the other.
    pcm=pcm[:len(pcm)//48000*48000]
    def amplitude(frequency):
        angle=2*math.pi*frequency/48000
        real=sum(sample*math.cos(angle*i) for i,sample in enumerate(pcm))
        imag=sum(sample*math.sin(angle*i) for i,sample in enumerate(pcm))
        return 2*math.hypot(real,imag)/len(pcm)/32768
    wanted,unrelated=amplitude(440),amplitude(880)
    report.update(wantedAmplitude=wanted,unrelatedAmplitude=unrelated,frames=len(pcm))
    assert wanted>0.001,'Selected application is silent'
    assert unrelated<wanted*.05,'Unrelated application leaked into process capture'
    report['passed']=True
finally:
    for process in processes:
        if process.poll() is None:process.terminate()
        process.communicate(timeout=5)
    (out/'result.json').write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf-8')
print(json.dumps(report,ensure_ascii=False,indent=2))
