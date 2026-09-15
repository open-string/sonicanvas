"""Download the pinned official Windows MIDI Services SDK (MIT) for builds only."""
import hashlib
from pathlib import Path
import urllib.request
root=Path(__file__).resolve().parents[2]
name='Windows.Devices.Midi2.0.99.75-devpreview.8.nupkg'
path=root/'build/midi-sdk'/name
url='https://github.com/microsoft/MIDI/releases/download/inbox-dev-preview-8/'+name
expected='3f1b872f850d6235dee94b7ad093a9747b324ecaa45dd1d49c810288e9953671'
path.parent.mkdir(parents=True,exist_ok=True)
if not path.is_file():
 with urllib.request.urlopen(url,timeout=120) as source,path.with_suffix('.download').open('wb') as target:
  while data:=source.read(1024*1024):target.write(data)
 path.with_suffix('.download').replace(path)
if hashlib.sha256(path.read_bytes()).hexdigest()!=expected:raise SystemExit('Windows MIDI SDK checksum mismatch')
print('Verified official MIDI SDK:',path)
