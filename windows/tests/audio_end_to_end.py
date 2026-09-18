"""Real HTTP -> native graph protocol -> DSP -> disk WAV acceptance test.

The graph-lab binary runs production DSP and writer code. It cannot simulate a
Windows device or app session; this test proves neither WASAPI nor a driver.
"""
import argparse
import array
import http.client
import json
import math
import os
from pathlib import Path
import socket
import subprocess
import tempfile


class _RetryingTempDir:
    """TemporaryDirectory 的清理重试版：刚终结的核心进程释放录音 WAV
    句柄可能滞后几毫秒（Windows 内核/杀软扫描），立即 rmtree 会输掉竞态。"""

    def __enter__(self):
        self._path = tempfile.mkdtemp(prefix='sonicanvas-audio-')
        return self._path

    def __exit__(self, *exc):
        import shutil, time
        for _ in range(10):
            try:
                shutil.rmtree(self._path)
                break
            except PermissionError:
                time.sleep(0.5)
        return False

import time
import wave

p = argparse.ArgumentParser(description=__doc__)
p.add_argument('--dotnet', required=True)
p.add_argument('--control', required=True)
p.add_argument('--native', required=True)
p.add_argument('--web', required=True)
a = p.parse_args()
with socket.socket() as s:
    s.bind(('127.0.0.1', 0))
    port = s.getsockname()[1]


def api(method, path, body=None, expect=200, headers=None):
    c = http.client.HTTPConnection('127.0.0.1', port, timeout=40)
    try:
        c.request(method, '/api/' + path, json.dumps(body) if body is not None else None,
                  {'Content-Type': 'application/json', **(headers or {})})
        r = c.getresponse()
        raw = r.read()
        data = json.loads(raw) if raw else {}
        assert r.status in (expect, 201), (r.status, data)
        return data.get('data', data)
    finally:
        c.close()


def wait_for(predicate, seconds=10):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        try:
            if result := predicate():
                return result
        except (ConnectionError, OSError):
            pass
        time.sleep(.05)
    raise AssertionError('timed out')


with _RetryingTempDir() as home:
    with open(Path(home) / 'server.log', 'w+') as log:
        control = str(Path(a.control).resolve())
        argv = [control] if control.endswith('.exe') else [a.dotnet, control]  # Rust exe launches directly; .dll goes through dotnet
        proc = subprocess.Popen(argv + ['--home', home,
                                 '--web', str(Path(a.web).resolve()), '--native', str(Path(a.native).resolve()),
                                 '--port', str(port)], stdout=log, stderr=log, env={**os.environ, 'SONICANVAS_SHUTDOWN_TOKEN': 'isolated-audio-test'})
        try:
            wait_for(lambda: api('GET', 'hardware').get('ready'))
            profile = api('POST', 'profiles', {'name': '真实 DSP 验收'})['id']
            prefix = f'profiles/{profile}/'
            tone = api('POST', prefix + 'nodes', {'kind': 'tone', 'on': True, 'amp': .2, 'freq': 440})['id']
            filt = api('POST', prefix + 'nodes', {'kind': 'filter', 'filterType': 'gain', 'volume': .5})['id']
            rec = api('POST', prefix + 'nodes', {'kind': 'recorder', 'inChannels': 2})['id']
            for channel in range(2):
                for source, target in [(tone, filt), (filt, rec)]:
                    api('POST', prefix + 'edges', {'from': {'node': source, 'ch': channel}, 'to': {'node': target, 'ch': channel}})
            api('POST', prefix + 'activate')
            wait_for(lambda: api('GET', 'diagnostics')['native'].get('levels', {}).get(profile, {}).get('nodes', {}).get(filt, {}).get('out', 0) > .05)
            started = api('POST', 'record/start', {'nodeId': rec})
            time.sleep(.7)
            api('PATCH', prefix + 'nodes/' + filt, {'volume': .25})
            time.sleep(.5)
            # An invalid graph edit must not interrupt recording or mutate state.
            before = api('GET', 'profiles')
            api('POST', prefix + 'edges', {'from': {'node': filt, 'ch': 0}, 'to': {'node': tone, 'ch': 0}}, expect=400)
            assert api('GET', 'profiles') == before
            stopped = api('POST', 'record/stop', {'nodeId': rec})['wav']
            assert stopped['file'] == started['file'] and not stopped['error'], stopped
            with wave.open(stopped['file'], 'rb') as wav:
                assert (wav.getframerate(), wav.getnchannels(), wav.getsampwidth()) == (48000, 2, 2)
                frames = wav.getnframes()
                samples = array.array('h', wav.readframes(frames))
            assert 48000 <= frames <= 100000, frames
            left, right = samples[::2], samples[1::2]
            assert left == right, 'channel routing is not identical'
            rms = lambda segment: math.sqrt(sum((x/32768)**2 for x in segment) / len(segment))
            assert abs(rms(left[4800:19200]) - .1 / math.sqrt(2)) < .002
            assert abs(rms(left[-14400:]) - .05 / math.sqrt(2)) < .002
            assert max(abs(x) for x in left) < 4000
            assert api('GET', 'record/status') == []
            assert any(f['file'] == stopped['file'] for f in api('GET', 'record/files'))
            # Core failure is visible, then supervision restores the same graph.
            old_pid = api('GET', 'hardware')['processId']
            if __import__('os').name == 'nt':
                subprocess.run(['taskkill', '/PID', str(old_pid), '/F'], check=True, stdout=subprocess.DEVNULL)
            else:
                __import__('os').kill(old_pid, 9)
            wait_for(lambda: api('GET', 'hardware').get('ready') and api('GET', 'hardware').get('processId') != old_pid)
            wait_for(lambda: api('GET', 'diagnostics')['native'].get('levels', {}).get(profile, {}).get('nodes', {}).get(filt, {}).get('out', 0) > .02)
            # Removing an active recorder finalizes the WAV on the control thread.
            second = api('POST', 'record/start', {'nodeId': rec})
            time.sleep(.15)
            api('DELETE', prefix + 'nodes/' + rec)
            wait_for(lambda: api('GET', 'record/status') == [])
            with wave.open(second['file'], 'rb') as wav:
                assert wav.getnframes() > 0
            # Native-shell shutdown must flush an active WAV even while the
            # canvas holds an SSE connection open, then release the file lock.
            third_rec = api('POST', prefix + 'nodes', {'kind': 'recorder', 'inChannels': 2})['id']
            third = api('POST', 'record/start', {'nodeId': third_rec})
            events = http.client.HTTPConnection('127.0.0.1', port, timeout=5)
            events.request('GET', '/api/events')
            stream = events.getresponse()
            assert stream.readline().startswith(b'event: hello')
            api('POST', 'shell/shutdown', expect=403)
            time.sleep(.15)
            api('POST', 'shell/shutdown', headers={'X-Sonicanvas-Shell': 'isolated-audio-test'})
            assert proc.wait(timeout=6) == 0
            events.close()
            with wave.open(third['file'], 'rb') as wav:
                assert wav.getnframes() > 0
            print(f'PASS HTTP/native DSP: {frames} stereo frames, gain automation, WAV integrity, invalid-edit rollback, crash restart, recorder-removal finalization, graceful shutdown with SSE and active WAV')
        except BaseException:
            log.seek(0)
            print(log.read()[-12000:])
            raise
        finally:
            if proc.poll() is None:
                proc.terminate()
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
