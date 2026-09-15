"""CLI addresses the correct live control instance and preserves API validation."""
import json,os,socket,subprocess,sys,tempfile,time
from pathlib import Path
root=Path(__file__).resolve().parents[2];dotnet=sys.argv[1]
with tempfile.TemporaryDirectory(prefix='sc-cli-') as home:
 with socket.socket() as s:s.bind(('127.0.0.1',0));port=s.getsockname()[1]
 with open(Path(home)/'test.log','w') as log:
  proc=subprocess.Popen([dotnet,str(root/'windows/control/bin/Debug/net10.0/sonicanvasd.dll'),'--home',home,'--web',str(root/'web'),'--port',str(port),'--native',str(Path(home)/'missing')],stdout=log,stderr=log)
  try:
   endpoint=Path(home)/'endpoint.json'
   for _ in range(150):
    if endpoint.is_file():break
    time.sleep(.1)
   assert endpoint.is_file()
   def cli(*args,good=True):
    result=subprocess.run([dotnet,str(root/'windows/cli/bin/Debug/net10.0/sonicanvas-cli.dll'),'--home',home,*args],capture_output=True,text=True,timeout=15)
    assert (result.returncode==0)==good,(result.stdout,result.stderr)
    return json.loads(result.stdout or result.stderr)
   assert cli('status')['data']['app']=='sonicanvas'
   profile=cli('request','POST','/api/profiles','--json','{"name":"CLI created"}')['data']['id']
   assert cli('activate',profile)['data']['id']==profile
   cli('request','POST','/api/profiles/'+profile+'/nodes','--json','{"kind":"missing"}',good=False)
   stale=json.loads(endpoint.read_text());stale['instanceId']='stale';endpoint.write_text(json.dumps(stale))
   assert 'identity changed' in cli('profiles',good=False)['error']
   print('PASS CLI: live endpoint discovery, create/activate, API failure, stale endpoint refusal')
  finally:proc.terminate();proc.wait(timeout=15)
