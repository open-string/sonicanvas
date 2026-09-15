"""Load an actual Windows CLAP DLL through the production host, with no audio hardware.
The generated fixture is identified explicitly; it is not a third-party compatibility certification.
"""
import array
import ctypes
import json
import math
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import wave
import queue
import threading
exe=Path(sys.argv[1]).resolve()
fixture=Path(sys.argv[2]).resolve()
probe=subprocess.run([str(exe),'plugin-probe',str(fixture)],capture_output=True,text=True,encoding='utf-8',timeout=30)
assert probe.returncode==0,(hex(probe.returncode & 0xffffffff),probe.stdout,probe.stderr)
metadata=json.loads(next(line[len('SONICANVAS_PLUGIN_RESULT '):] for line in probe.stdout.splitlines() if line.startswith('SONICANVAS_PLUGIN_RESULT ')))[0]
kind=metadata['format']
assert metadata['notes'] and any(p['id']==7 for p in metadata['params']),metadata
if kind!='lv2':assert metadata['latency']==37,metadata
proc=subprocess.Popen([str(exe),'core'],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True,encoding='utf-8')
stderr=[]
def read_errors():
    for line in proc.stderr:
        stderr.append(line)
        if len(stderr)>100:del stderr[0]
threading.Thread(target=read_errors,daemon=True).start()
serial=0
replies=queue.Queue()
def read_replies():
    for line in proc.stdout: replies.put(line)
    replies.put('')
threading.Thread(target=read_replies,daemon=True).start()

def call(method,params=None):
    global serial
    serial+=1
    proc.stdin.write(json.dumps({'id':serial,'method':method,'params':params or {}})+'\n');proc.stdin.flush()
    print("CALL",method,flush=True)
    reply=json.loads(replies.get(timeout=15))
    assert reply['id']==serial and 'error' not in reply,reply
    return reply['result']

def state():return call('core.status')['streams']['plugin']['capture']

def record(path,seconds=.25):
    call('record.start',{'nodeId':'rec','file':str(path)});time.sleep(seconds);result=call('record.stop',{'nodeId':'rec'});assert not result['error'],result
    with wave.open(str(path),'rb') as wav:
        assert wav.getnchannels()==2
        data=array.array('h',wav.readframes(wav.getnframes()))
    assert data[::2]==data[1::2]
    samples=data[4800::2]
    return math.sqrt(sum((v/32768)**2 for v in samples)/len(samples))

try:
    plugin={'id':'plugin','kind':'plugin','channels':2,'inChannels':2,'ref':{'format':kind,'path':str(fixture),'pluginId':metadata['id'],'notes':True},'params':{'pluginParams':{'7':.5}}}
    keys={'id':'keys','kind':'midi','channels':0,'inChannels':0,'ref':{'virtual':True}}
    recorder={'id':'rec','kind':'recorder','channels':2,'inChannels':2,'params':{}}
    graph={'id':'plugins','nodes':[keys,plugin,recorder],'edges':[{'midi':True,'from':{'node':'keys','ch':0},'to':{'node':'plugin','ch':0}},*[{'from':{'node':'plugin','ch':c},'to':{'node':'rec','ch':c}} for c in range(2)]]}
    assert not call('graph.set',{'profile':graph})['sourceErrors']
    call('midi.note',{'nodeId':'keys','note':69,'on':True,'velocity':100})
    with tempfile.TemporaryDirectory(prefix='sonicanvas-plugin-') as directory:
        rms=record(Path(directory)/'note.wav');assert .065<rms<.076,rms
        # Parameters are delivered at a processing block boundary to the same instance.
        plugin['params']['pluginParams']['7']=.25
        call('graph.set',{'profile':graph})
        rms=record(Path(directory)/'gain.wav');assert .032<rms<.039,rms
        assert state()['pluginParams']['7']==.25
        saved=call('plugin.state',{'nodeId':'plugin'})['state'];assert saved
        call('midi.note',{'nodeId':'keys','note':69,'on':False,'velocity':0})
        rms=record(Path(directory)/'off.wav');assert rms==0,rms
        call('plugin.gui',{'nodeId':'plugin','open':True});assert state()['guiOpen']
        user=ctypes.windll.user32
        user.FindWindowW.restype=ctypes.c_void_p
        user.FindWindowExW.restype=ctypes.c_void_p
        user.FindWindowExW.argtypes=[ctypes.c_void_p,ctypes.c_void_p,ctypes.c_wchar_p,ctypes.c_wchar_p]
        user.SendMessageW.argtypes=[ctypes.c_void_p,ctypes.c_uint,ctypes.c_size_t,ctypes.c_ssize_t]
        parent=user.FindWindowW({'clap':'SonicanvasClapEditor','vst3':'SonicanvasVst3Editor','lv2':'SonicanvasLv2Editor'}[kind],None);assert parent,'native editor window missing'
        child=user.FindWindowExW(parent,None,'SonicanvasFixture',None);assert child
        user.SendMessageW(child,0x201,1,0) # Fixture's documented gain-edit action.
        time.sleep(.1);assert state()['pluginParams']['7']==.75 and state()['parameterRevision']>0,state()
        user.SendMessageW(parent,0x10,0,0);time.sleep(.05);assert not state()['guiOpen'],'native close was not reported'
        plugin['params']={'pluginParams':{},'pluginState':saved}
        call('graph.set',{'profile':graph})
        time.sleep(.05);assert state()['pluginParams']['7']==.25,state()
        call('graph.set',{'profile':None})
        assert not call('graph.set',{'profile':graph})['sourceErrors']
        call('midi.note',{'nodeId':'keys','note':69,'on':True,'velocity':100})
        rms=record(Path(directory)/'restored.wav');assert .032<rms<.039,rms
        graph['edges']=graph['edges'][1:] # Disconnect a held MIDI note: panic must stop it.
        call('graph.set',{'profile':graph});rms=record(Path(directory)/'disconnect.wav');assert rms==0,rms
    call('core.shutdown');assert proc.wait(timeout=10)==0
    print('PASS Windows '+kind+' DLL: scan, thread contracts, MIDI synthesis/off/panic, gain, 37-frame latency metadata, state restore, native HWND editor and GUI parameter edits')
finally:
    if stderr: print("".join(stderr),flush=True)
    if proc.poll() is None:proc.kill();proc.wait()
