"""Launch packaged apphosts and prove they use the package's shared CoreCLR."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess

p = argparse.ArgumentParser(description=__doc__)
p.add_argument('directory');p.add_argument('evidence')
a = p.parse_args();folder = Path(a.directory).resolve();evidence = Path(a.evidence).resolve()
evidence.mkdir(parents=True, exist_ok=False)
layout = json.loads((folder/'PACKAGING-REPORT.json').read_text())
assert layout['layout'] == 'shared-self-contained-runtime'
assert layout['sharedFileCount'] > 0 and not (folder/'midi-service').exists()
for item in layout['sharedFiles']:
    data = (folder/item['path']).read_bytes()
    assert len(data) == item['bytes'] and hashlib.sha256(data).hexdigest() == item['sha256']
for name in ('Sonicanvas', 'sonicanvasd', 'sonicanvas-cli', 'sc-midi-service'):
    options = json.loads((folder/(name+'.runtimeconfig.json')).read_text())['runtimeOptions']
    assert options.get('includedFrameworks') and 'frameworks' not in options

result = {'passed': False, 'sharedFileCount': layout['sharedFileCount'], 'bytesSaved': layout['bytesSaved'], 'launches': []}
try:
    for index, (binary, argument, expected) in enumerate((
        ('sonicanvas-cli.exe', '--help', 'All results are JSON'),
        ('sc-midi-service.exe', '--ump-self-test', 'PASS MIDI'),
        ('sc-midi-service.exe', '--probe', 'SONICANVAS_MIDI_RESULT '))):
        trace = evidence/(str(index)+'-host.log')
        env = os.environ.copy()
        env.update(DOTNET_ROOT=str(evidence/'no-global-runtime'), DOTNET_ROOT_X64=str(evidence/'no-global-runtime'),
                   DOTNET_HOST_TRACE='1', DOTNET_HOST_TRACEFILE=str(trace), DOTNET_HOST_TRACE_VERBOSITY='4')
        process = subprocess.run([str(folder/binary), argument], cwd=evidence, env=env,
                                 capture_output=True, text=True, encoding='utf-8', timeout=30)
        assert process.returncode == 0, (binary, argument, process.returncode, process.stdout, process.stderr)
        assert expected in process.stdout, process.stdout
        log = trace.read_text(encoding='utf-8-sig')
        # Apostrophes are valid in installation paths; use the next trace
        # field as the boundary rather than the first closing quote.
        selected = re.search(r"^CoreCLR path = '(.+)', CoreCLR dir = '", log, re.MULTILINE)
        assert selected, 'Host trace did not identify the selected CoreCLR'
        assert Path(selected[1]).resolve() == folder/'coreclr.dll', selected[1]
        result['launches'].append({'binary': binary, 'argument': argument, 'coreclr': selected[1], 'output': process.stdout.strip()})
    result['passed'] = True
finally:
    (evidence/'result.json').write_text(json.dumps(result, indent=2)+'\n')
print(json.dumps(result, indent=2))
