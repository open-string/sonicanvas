"""Production HTTP control service -> CLAP DLL -> WAV, state persistence and restart.
No physical audio endpoint or kernel driver is opened by this test.
"""
import argparse
import array
import ctypes
import http.client
import json
import math
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import time
import wave
p=argparse.ArgumentParser(description=__doc__)
for name in ['dotnet','control','native','fixtures','web']:p.add_argument('--'+name,required=True)
a=p.parse_args()
with socket.socket() as sock:sock.bind(('127.0.0.1',0));port=sock.getsockname()[1]
def api(method,path,body=None):
    connection=http.client.HTTPConnection('127.0.0.1',port,timeout=60)
    try:
        connection.request(method,'/api/'+path,json.dumps(body) if body is not None else None,{'Content-Type':'application/json','X-Sonicanvas-Shell':'plugin-http-test'})
        response=connection.getresponse();data=json.loads(response.read());assert response.status in (200,201),(response.status,data);return data.get('data',data)
    finally:connection.close()
def wait(predicate,timeout=15):
    deadline=time.monotonic()+timeout
    while time.monotonic()<deadline:
        try:
            result=predicate()
            if result:return result
        except (OSError,ConnectionError,KeyError):pass
        time.sleep(.1)
    raise AssertionError('HTTP plugin condition timed out')
def rms(file):
    with wave.open(file,'rb') as reader:
        assert (reader.getnchannels(),reader.getframerate(),reader.getsampwidth())==(2,48000,2)
        data=array.array('h',reader.readframes(reader.getnframes()))
    samples=data[4800::2];assert samples
    return math.sqrt(sum((v/32768)**2 for v in samples)/len(samples))
with tempfile.TemporaryDirectory(prefix='sonicanvas-plugin-http-') as home:
    with open(Path(home)/'test.log','w+',encoding='utf-8') as log:
        proc=None
        def launch():
            control=str(Path(a.control).resolve())
            argv=[control] if control.endswith('.exe') else [a.dotnet,control]  # Rust exe launches directly; .dll goes through dotnet
            child=subprocess.Popen(argv+['--home',home,'--port',str(port),'--web',str(Path(a.web).resolve()),'--native',str(Path(a.native).resolve())],stdout=log,stderr=log,env={**os.environ,'SONICANVAS_SHUTDOWN_TOKEN':'plugin-http-test','SONICANVAS_PLUGIN_PATH':str(Path(a.fixtures).resolve())})
            wait(lambda:api('GET','hardware')['ready']);return child
        try:
            proc=launch()
            catalog=api('GET','plugins?refresh=1')
            fixture=next(x for x in catalog['plugins'] if x['format']=='clap' and x['id']=='org.sonicanvas.test.clap')
            assert not [e for e in catalog['errors'] if 'sc_fixture' in e['path']],catalog
            profile=api('POST','profiles',{'name':'Plugin HTTP acceptance'})['id'];prefix=f'profiles/{profile}/'
            keys=api('POST',prefix+'nodes',{'kind':'midi','virtual':True})['id']
            plugin=api('POST',prefix+'nodes',{'kind':'plugin','plugin':fixture,'pluginParams':{'7':.5}})['id']
            recorder=api('POST',prefix+'nodes',{'kind':'recorder'})['id']
            def node():return next(n for n in api('GET','profiles/'+profile)['nodes'] if n['id']==plugin)
            api('POST',prefix+'edges',{'midi':True,'from':{'node':keys,'ch':0},'to':{'node':plugin,'ch':0}})
            for channel in range(2):api('POST',prefix+'edges',{'from':{'node':plugin,'ch':channel},'to':{'node':recorder,'ch':channel}})
            api('POST',prefix+'activate');wait(lambda:api('GET','diagnostics')['native']['streams'].get(plugin))
            api('POST',prefix+'nodes/'+plugin+'/plugin-gui',{'open':True})
            user=ctypes.windll.user32;user.FindWindowW.restype=ctypes.c_void_p;user.FindWindowExW.restype=ctypes.c_void_p
            user.FindWindowExW.argtypes=[ctypes.c_void_p,ctypes.c_void_p,ctypes.c_wchar_p,ctypes.c_wchar_p];user.SendMessageW.argtypes=[ctypes.c_void_p,ctypes.c_uint,ctypes.c_size_t,ctypes.c_ssize_t]
            parent=user.FindWindowW('SonicanvasClapEditor',None);child=user.FindWindowExW(parent,None,'SonicanvasFixture',None);assert child
            user.SendMessageW(child,0x201,1,0)
            wait(lambda:node()['params']['pluginParams'].get('7')==.75)
            exported=api('GET',prefix+'export')['profile']
            saved_plugin=next(n for n in exported['nodes'] if n['id']==plugin)
            assert saved_plugin['params'].get('pluginState'),saved_plugin
            assert saved_plugin['params']['pluginParams']['7']==.75,saved_plugin
            api('POST','midi/keys',{'nodeId':keys,'note':69,'on':True,'velocity':100})
            api('POST','record/start',{'nodeId':recorder});time.sleep(.4);recorded=api('POST','record/stop',{'nodeId':recorder})['wav'];level=rms(recorded['file']);assert .10<level<.113,level
            api('POST','midi/send',{'nodeId':keys,'bytes':[240,125,1,0,247]});time.sleep(.1)
            api('POST','record/start',{'nodeId':recorder});time.sleep(.3);assert rms(api('POST','record/stop',{'nodeId':recorder})['wav']['file'])<.001
            api('POST','midi/send',{'nodeId':keys,'bytes':[240,125,1,1,247]})
            api('POST','record/start',{'nodeId':recorder});time.sleep(.3);assert .10<rms(api('POST','record/stop',{'nodeId':recorder})['wav']['file'])<.113
            api('PATCH',prefix+'nodes/'+plugin,{'pluginParams':{'7':.25}})
            wait(lambda:api('GET','diagnostics')['native']['streams'][plugin]['capture']['pluginParams']['7']==.25)
            api('POST','shell/shutdown');assert proc.wait(timeout=10)==0
            proc=launch();assert node()['params']['pluginParams']['7']==.25
            wait(lambda:api('GET','diagnostics')['native']['streams'][plugin]['capture']['pluginParams']['7']==.25)
            api('POST','midi/keys',{'nodeId':keys,'note':69,'on':True,'velocity':100})
            api('POST','record/start',{'nodeId':recorder});time.sleep(.4);recorded=api('POST','record/stop',{'nodeId':recorder})['wav'];level=rms(recorded['file']);assert .032<level<.039,level
            # Sleep handling closes current WAV, releases the graph, then rebinds
            # current endpoints and continues active recorders in a fresh file.
            api('POST','record/start',{'nodeId':recorder});time.sleep(.2)
            api('POST','shell/power',{'action':'suspend'});assert api('GET','record/status')==[]
            assert api('GET','hardware')['suspended']
            api('POST','shell/power',{'action':'resume'})
            wait(lambda:len(api('GET','record/status'))==1)
            api('POST','midi/keys',{'nodeId':keys,'note':69,'on':True,'velocity':100})
            time.sleep(.4);resumed=api('POST','record/stop',{'nodeId':recorder})['wav']
            assert '-resumed-' in resumed['file'] and .032<rms(resumed['file'])<.039,resumed
            preview=api('POST',prefix+'nodes/'+plugin+'/plugin-replace/preview',{'plugin':fixture})
            assert not preview['removedEdges']
            api('POST',prefix+'nodes/'+plugin+'/plugin-replace',{'plugin':fixture,'expected':preview['expected']})
            assert node()['replacementBackup']['params']['pluginParams']['7']==.25
            api('POST','shell/shutdown');assert proc.wait(timeout=10)==0
            print('PASS HTTP plugin: isolated scan, GUI edit autosave, MIDI->DLL->WAV, API parameter change, graceful state save, full control/core restart and restored sound')
        except BaseException:
            log.flush();log.seek(0);print(log.read()[-16000:]);raise
        finally:
            if proc and proc.poll() is None:proc.kill();proc.wait()
