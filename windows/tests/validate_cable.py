"""Windows hardware acceptance of the installed Sonicanvas WaveRT cable.

Two separate native processes capture the real microphone endpoint. A player
sends distinct stereo tones to the real render endpoint. No simulated device,
installation, default-device change, or boot-policy change is involved.
"""
import argparse
import array
import json
import math
import os
from pathlib import Path
import platform
import queue
import subprocess
import threading
import time
import wave


class Core:
    def __init__(self, executable, log):
        self.log = open(log, 'w', encoding='utf-8')
        self.process = subprocess.Popen([str(executable), 'core'], stdin=subprocess.PIPE,
                                        stdout=subprocess.PIPE, stderr=self.log, text=True, encoding='utf-8')
        self.lines = queue.Queue()
        self.sequence = 0
        def receive():
            for line in self.process.stdout:
                self.lines.put(line)
            self.lines.put(None)
        threading.Thread(target=receive, daemon=True).start()

    def call(self, method, params=None):
        self.sequence += 1
        self.process.stdin.write(json.dumps({'id': self.sequence, 'method': method, 'params': params or {}}) + '\n')
        self.process.stdin.flush()
        line = self.lines.get(timeout=35)
        if line is None:
            raise RuntimeError('native core exited; inspect stderr log')
        reply = json.loads(line)
        assert reply['id'] == self.sequence and 'error' not in reply, reply
        return reply['result']

    def frames(self):
        return self.call('core.status')['recordings'][0]['frames']

    def close(self):
        if self.process.poll() is None:
            try:
                self.call('core.shutdown')
                self.process.wait(timeout=10)
            except Exception:
                self.process.kill()
                self.process.wait()
        self.log.close()


def graph(card, source=None):
    nodes = [
        {'id': 'input', 'kind': 'input', 'channels': 2, 'ref': {'id': card['captureEndpointId']}, 'params': {}},
        {'id': 'record', 'kind': 'recorder', 'channels': 2, 'inChannels': 2, 'params': {}}
    ]
    edges = [{'from': {'node': 'input', 'ch': c}, 'to': {'node': 'record', 'ch': c}} for c in range(2)]
    if source:
        nodes += [
            {'id': 'player', 'kind': 'player', 'channels': 2, 'params': {'file': str(source), 'on': False, 'loop': True}},
            {'id': 'send', 'kind': 'device', 'channels': 2, 'inChannels': 2, 'ref': {'id': card['renderEndpointId']}, 'params': {}}
        ]
        edges += [{'from': {'node': 'player', 'ch': c}, 'to': {'node': 'send', 'ch': c}} for c in range(2)]
    return {'id': 'cable-acceptance', 'nodes': nodes, 'edges': edges}


def rms(values):
    assert values, 'empty audio segment'
    return math.sqrt(sum(v*v for v in values)/len(values))


def component(values, hz):
    angle = 2*math.pi*hz/48000
    real = sum(v*math.cos(angle*i) for i, v in enumerate(values))
    imag = sum(v*math.sin(angle*i) for i, v in enumerate(values))
    return 2*math.hypot(real, imag)/len(values)


def inspect(file, marks):
    with wave.open(str(file), 'rb') as wav:
        assert (wav.getnchannels(), wav.getframerate(), wav.getsampwidth()) == (2, 48000, 2)
        samples = array.array('h', wav.readframes(wav.getnframes()))
    channels = [[v/32768 for v in samples[c::2]] for c in range(2)]
    result = {'frames': len(channels[0]), 'phases': {}}
    for phase in ('first', 'restart'):
        start = marks[phase] + 19200  # Allow 400 ms for graph/queue/driver settling.
        row = []
        for c, target in enumerate((431, 997)):
            values = channels[c][start:start+48000]
            assert len(values) == 48000, 'recording shorter than the acceptance interval'
            amplitude = component(values, target)
            leakage = component(values, 997 if c == 0 else 431)
            level = rms(values)
            assert .025 < amplitude < .13, (phase, c, 'missing/wrong signal', amplitude)
            assert leakage < amplitude*.1, (phase, c, 'channel cross-talk', leakage)
            assert amplitude > level*1.1, (phase, c, 'dropout/noise/distortion', amplitude, level)
            row.append({'rms': level, 'toneAmplitude': amplitude, 'otherChannelTone': leakage})
        result['phases'][phase] = row
    quiet_start = marks['paused'] + 19200
    quiet = [rms(ch[quiet_start:quiet_start+24000]) for ch in channels]
    assert max(quiet) < .0005, ('stale sound after stopping producer', quiet)
    result['pausedRms'] = quiet
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--native', required=True)
    parser.add_argument('--out', required=True)
    args = parser.parse_args()
    if os.name != 'nt':
        raise SystemExit('This test requires actual Windows endpoints; it cannot run on macOS/Linux.')
    out = Path(args.out).resolve()
    out.mkdir(parents=True, exist_ok=False)  # Never overwrite previous evidence.
    cores = []
    report = {'windows': platform.platform(), 'passed': False, 'simulatedDevices': False}
    try:
        native = Path(args.native).resolve()
        first = Core(native, out/'producer-reader.log'); cores.append(first)
        cards = first.call('core.devices')['cards']
        assert len(cards) == 1, 'Expected one installed Sonicanvas cable; inspect core.devices before testing multiple instances'
        card = cards[0]; report['card'] = card
        second = Core(native, out/'independent-reader.log'); cores.append(second)
        source = out/'stereo-source.wav'
        data = array.array('h', (int(.1*32767*math.sin(2*math.pi*hz*f/48000))
                               for f in range(48000) for hz in (431, 997)))
        with wave.open(str(source), 'wb') as wav:
            wav.setparams((2, 2, 48000, 0, 'NONE', 'not compressed')); wav.writeframes(data.tobytes())
        graphs = [graph(card, source), graph(card)]
        for i, core in enumerate(cores):
            applied = core.call('graph.set', {'profile': graphs[i]})
            assert not applied['sourceErrors'], applied
            core.call('record.start', {'nodeId': 'record', 'file': str(out/f'reader-{i+1}.wav')})
        marks = [{}, {}]
        time.sleep(.8)
        for phase, on, duration in [('first', True, 2), ('paused', False, 1.2), ('restart', True, 2)]:
            for i, core in enumerate(cores): marks[i][phase] = core.frames()
            graphs[0]['nodes'][2]['params']['on'] = on
            # Remove the render endpoint to exercise actual WaveRT STOP/free,
            # while both capture streams stay alive. Restart opens a new stream.
            applied = first.call('graph.set', {'profile': graphs[0] if on else graph(card)})
            assert not applied['sourceErrors'], applied
            time.sleep(duration)
        report['nativeStatus'] = [c.call('core.status') for c in cores]
        for core in cores:
            stopped = core.call('record.stop', {'nodeId': 'record'})
            assert not stopped['error'], stopped
            core.call('graph.set', {'profile': None})
        report['readers'] = [inspect(out/f'reader-{i+1}.wav', marks[i]) for i in range(2)]
        report['passed'] = True
        print('PASS real Sonicanvas cable: stereo transfer, two capture processes, pause silence and restart')
    except Exception as error:
        report['error'] = str(error)
        raise
    finally:
        for core in reversed(cores): core.close()
        (out/'report.json').write_text(json.dumps(report, indent=2), encoding='utf-8')


if __name__ == '__main__':
    main()
