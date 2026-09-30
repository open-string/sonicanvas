"""Windows-only acceptance of the actual native protocol and file decoder.
No audio device or virtual driver is simulated; this exercises Media Foundation
and production graph recording on the Windows host, even without speakers.
"""
import argparse
import array
import json
import math
from pathlib import Path
import subprocess
import tempfile
import time
import wave

p = argparse.ArgumentParser(description=__doc__)
p.add_argument('native')
a = p.parse_args()
proc = subprocess.Popen([str(Path(a.native).resolve()), 'core'], stdin=subprocess.PIPE,
                        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding='utf-8')
seq = 0


def call(method, params=None):
    global seq
    seq += 1
    proc.stdin.write(json.dumps({'id': seq, 'method': method, 'params': params or {}}) + '\n')
    proc.stdin.flush()
    reply = json.loads(proc.stdout.readline())
    assert reply['id'] == seq and 'error' not in reply, reply
    return reply['result']


try:
    assert call('core.hello')['platform'] == 'windows'
    with tempfile.TemporaryDirectory(prefix='sonicanvas-native-') as folder:
        source = Path(folder) / '输入 44k.wav'
        target = Path(folder) / '输出 48k.wav'
        data = array.array('h', (int(.2*32767*math.sin(2*math.pi*440*f/44100)) for f in range(44100)))
        with wave.open(str(source), 'wb') as w:
            w.setparams((1, 2, 44100, 0, 'NONE', 'not compressed'))
            w.writeframes(data.tobytes())
        graph = {'id': 'native-test', 'nodes': [
            {'id': 'player', 'kind': 'player', 'channels': 2, 'inChannels': 0,
             'params': {'file': str(source), 'on': True, 'loop': True, 'volume': .5}},
            {'id': 'rec', 'kind': 'recorder', 'channels': 2, 'inChannels': 2, 'params': {}}
        ], 'edges': [{'from': {'node': 'player', 'ch': c}, 'to': {'node': 'rec', 'ch': c}} for c in range(2)]}
        started = call('graph.set', {'profile': graph})
        assert not started['sourceErrors'], started
        call('record.start', {'nodeId': 'rec', 'file': str(target)})
        time.sleep(.7)
        result = call('record.stop', {'nodeId': 'rec'})
        assert not result['error'], result
        with wave.open(str(target), 'rb') as w:
            assert (w.getnchannels(), w.getframerate(), w.getsampwidth()) == (2, 48000, 2)
            samples = array.array('h', w.readframes(w.getnframes()))
        left, right = samples[::2], samples[1::2]
        assert left == right, 'mono file was not mapped to both stereo channels'
        rms = math.sqrt(sum((v/32768)**2 for v in left[4800:]) / len(left[4800:]))
        assert .06 < rms < .08, rms
        status = call('core.status')
        assert not status['sourceErrors']
        level = status['levels']['native-test']['nodes']['player']
        assert len(level['inCh']) == len(level['outCh']) == 2, level
        assert .12 < level['in'] < .16 and abs(level['in'] / level['out'] - 2) < .01, level
        graph['nodes'][0]['params']['muted'] = True
        call('graph.set', {'profile': graph})
        time.sleep(.1)
        level = call('core.status')['levels']['native-test']['nodes']['player']
        assert .12 < level['in'] < .16 and level['out'] == 0, level
        call('graph.set', {'profile': None})
        print(f'PASS native Windows file playback: Media Foundation 44.1 kHz mono -> 48 kHz stereo, graph gain, pre-mute source meters, {len(left)} recorded frames')
    call('core.shutdown')
    assert proc.wait(timeout=10) == 0
finally:
    if proc.poll() is None:
        proc.kill()
        proc.wait()
