"""Windows hardware acceptance of the installed VB-CABLE endpoints.

Two separate native processes capture the real microphone endpoint. A player
sends distinct per-channel tones to the real render endpoint. No simulated device,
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


def frequencies(channels):
    return [431, 997][:channels] + [1531+47*i for i in range(max(0,channels-2))]

def graph(card, source=False):
    channels=min(card["channels"],card.get("inChannels",card["channels"]))
    nodes = [
        {'id': 'input', 'kind': 'input', 'channels': channels, 'ref': {'id': card['captureEndpointId']}, 'params': {}},
        {'id': 'record', 'kind': 'recorder', 'channels': channels, 'inChannels': channels, 'params': {}}
    ]
    edges = [{'from': {'node': 'input', 'ch': c}, 'to': {'node': 'record', 'ch': c}} for c in range(channels)]
    if source:
        nodes.append({'id': 'send', 'kind': 'device', 'channels': channels, 'inChannels': channels, 'ref': {'id': card['renderEndpointId']}, 'params': {}})
        for channel,hz in enumerate(frequencies(channels)):
            node='tone-'+str(channel)
            nodes.append({'id':node,'kind':'tone','channels':1,'params':{'freq':hz,'amp':.1,'on':True}})
            edges.append({'from':{'node':node,'ch':0},'to':{'node':'send','ch':channel}})
    return {'id': 'cable-acceptance', 'nodes': nodes, 'edges': edges}


def rms(values):
    assert values, 'empty audio segment'
    return math.sqrt(sum(v*v for v in values)/len(values))


def component(values, hz):
    angle = 2*math.pi*hz/48000
    real = sum(v*math.cos(angle*i) for i, v in enumerate(values))
    imag = sum(v*math.sin(angle*i) for i, v in enumerate(values))
    return 2*math.hypot(real, imag)/len(values)


def inspect(file, marks, count):
    with wave.open(str(file), 'rb') as wav:
        assert (wav.getnchannels(), wav.getframerate(), wav.getsampwidth()) == (count, 48000, 2)
        samples = array.array('h', wav.readframes(wav.getnframes()))
    channels = [[v/32768 for v in samples[c::count]] for c in range(count)]
    result = {'frames': len(channels[0]), 'phases': {}}
    for phase in ('first', 'restart'):
        start = marks[phase] + 19200  # Allow 400 ms for graph/queue/driver settling.
        row = []
        for c, target in enumerate(frequencies(count)):
            values = channels[c][start:start+48000]
            assert len(values) == 48000, 'recording shorter than the acceptance interval'
            amplitude = max(component(values, target+offset) for offset in (-4,-2,-1,0,1,2,4))
            leakage = component(values, frequencies(count)[(c+1)%count]) if count>1 else 0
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
    parser.add_argument('--card-uid', help='Exact card uid from core.devices; required when more than one card exists')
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
        if args.card_uid:cards=[card for card in cards if card.get('uid')==args.card_uid]
        assert len(cards)==1, 'Select exactly one installed cable with --card-uid when multiple cards exist'
        card=cards[0];card=dict(card,channels=min(card['channels'],card.get('inChannels',card['channels'])));assert 1<=card['channels']<=64,card
        report['card']=card
        second = Core(native, out/'independent-reader.log'); cores.append(second)
        graphs = [graph(card, True), graph(card)]
        for i, core in enumerate(cores):
            applied = core.call('graph.set', {'profile': graphs[i]})
            assert not applied['sourceErrors'], applied
            core.call('record.start', {'nodeId': 'record', 'file': str(out/f'reader-{i+1}.wav')})
        marks = [{}, {}]
        time.sleep(.8)
        for phase, on, duration in [('first', True, 2), ('paused', False, 1.2), ('restart', True, 2)]:
            for i, core in enumerate(cores): marks[i][phase] = core.frames()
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
        report['readers'] = [inspect(out/f'reader-{i+1}.wav', marks[i], card['channels']) for i in range(2)]
        report['passed'] = True
        print(f"PASS real virtual cable: {card['channels']} channels, two capture processes, pause silence and restart")
    except Exception as error:
        report['error'] = str(error)
        raise
    finally:
        for core in reversed(cores): core.close()
        (out/'report.json').write_text(json.dumps(report, indent=2), encoding='utf-8')


if __name__ == '__main__':
    main()
