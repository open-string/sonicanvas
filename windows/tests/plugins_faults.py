"""A crashing/hanging real DLL must leave the audio core and another recorder alive."""
import array,json,math,queue,subprocess,sys,tempfile,threading,time,wave
from pathlib import Path
exe,fixture=map(lambda p:Path(p).resolve(),sys.argv[1:])
p=subprocess.Popen([str(exe),'core'],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True,encoding='utf-8')
responses=queue.Queue()
def read():
 for line in p.stdout:responses.put(json.loads(line))
threading.Thread(target=read,daemon=True).start()
serial=0
def call(method,params=None):
 global serial
 serial+=1;p.stdin.write(json.dumps({'id':serial,'method':method,'params':params or {}})+'\n');p.stdin.flush()
 reply=responses.get(timeout=25);assert reply['id']==serial and 'error' not in reply,reply
 return reply['result']
def state():return call('core.status')['streams']['fx']['capture']
try:
 with tempfile.TemporaryDirectory() as folder:
  graph={'id':'faults','nodes':[
   {'id':'keys','kind':'midi','channels':0,'ref':{'virtual':True}},
   {'id':'fx','kind':'plugin','channels':2,'inChannels':2,'ref':{'format':'clap','notes':True,'pluginId':'org.sonicanvas.test.clap','path':str(fixture)},'params':{}},
   {'id':'tone','kind':'tone','channels':2,'params':{'on':True}},
   {'id':'rec','kind':'recorder','channels':2,'inChannels':2}],
   'edges':[{'midi':True,'from':{'node':'keys','ch':0},'to':{'node':'fx','ch':0}}]+[{'from':{'node':'tone','ch':c},'to':{'node':'rec','ch':c}} for c in range(2)]}
  assert not call('graph.set',{'profile':graph})['sourceErrors'];first=state();assert first['isolated'] and first['workerPid']!=p.pid
  for mode in (1,2):
   target=Path(folder)/f'{mode}.wav';call('record.start',{'nodeId':'rec','file':str(target)})
   call('midi.send',{'nodeId':'keys','bytes':[240,125,126,mode,247]});time.sleep(.3)
   failed=state();assert failed['quarantined'] and not failed['running'],failed
   assert p.poll() is None
   # Ordinary model reapplication must not relaunch a quarantined DLL.
   call('graph.set',{'profile':graph});assert state()['quarantined']
   time.sleep(.3);call('record.stop',{'nodeId':'rec'})
   with wave.open(str(target),'rb') as r:
    data=array.array('h',r.readframes(r.getnframes()));assert len(data)>24000
   level=math.sqrt(sum((x/32768)**2 for x in data)/len(data));assert .58<level<.62,level
   retried=call('plugin.retry',{'nodeId':'fx','parameters':{}});assert retried['running'] and retried['workerPid']!=first['workerPid'],retried
  call('core.shutdown');assert p.wait(timeout=5)==0
 print('PASS isolated real DLL crash and hang: quarantine, unchanged core, continued WAV, explicit retry')
finally:
 if p.poll() is None:p.kill();p.wait()
