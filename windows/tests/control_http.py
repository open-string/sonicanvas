"""Exercise the real Windows control HTTP/SSE server on any .NET-supported host."""
import argparse
import http.client
import json
from pathlib import Path
import socket
import subprocess
import tempfile
import time

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--dotnet', required=True)
parser.add_argument('--control', required=True)
parser.add_argument('--web', required=True)
args = parser.parse_args()
with socket.socket() as probe:
    probe.bind(('127.0.0.1', 0))
    port = probe.getsockname()[1]


def request(method, path, body=None, headers=None):
    c = http.client.HTTPConnection('127.0.0.1', port, timeout=10)
    try:
        h = {'Content-Type': 'application/json', **(headers or {})}
        c.request(method, path, body=None if body is None else json.dumps(body), headers=h)
        r = c.getresponse()
        data = r.read()
        return r.status, json.loads(data) if r.getheader('Content-Type', '').startswith('application/json') else data
    finally:
        c.close()


def ok(method, path, body=None):
    status, result = request(method, path, body)
    assert status in (200, 201) and result.get('ok', True), (status, result)
    return result.get('data', result)


with tempfile.TemporaryDirectory(prefix='sonicanvas-http-') as folder:
    with open(Path(folder) / 'server.log', 'w+') as log:
        process = subprocess.Popen([args.dotnet, str(Path(args.control).resolve()), '--home', folder,
                                    '--web', str(Path(args.web).resolve()), '--port', str(port)], stdout=log, stderr=log)
        try:
            for _ in range(100):
                if process.poll() is not None:
                    log.seek(0)
                    raise AssertionError(log.read())
                try:
                    ok('GET', '/api/health')
                    break
                except (ConnectionError, OSError):
                    time.sleep(.05)
            else:
                raise AssertionError('server did not become ready')
            health=ok('GET', '/api/health')
            assert Path(health['dataDirectory']).samefile(folder), health
            assert Path(health['logDirectory']).parent.samefile(folder) and Path(health['logDirectory']).name == 'logs', health
            assert isinstance(ok('GET', '/api/hardware')['available'], bool)
            assert b'<html' in request('GET', '/')[1]
            for endpoint in ['physical', 'apps', 'hardware', 'permissions', 'plugins', 'vdevices', 'preferences', 'record/status']:
                ok('GET', '/api/' + endpoint)
            cable = ok('GET', '/api/vdevices')
            assert cable['provider'] == 'vb-cable' and cable['canCreate'] is False
            assert cable['canRemove'] is False and cable['canConfigure'] is False
            assert request('POST', '/api/vdevices', {'name': 'Unsafe', 'channels': 2})[0] == 400
            assert request('DELETE', '/api/vdevices/vendor-device')[0] == 400
            assert request('POST', '/api/profiles', {'name': 'attacker'}, {'Origin': 'https://evil.example'})[0] == 403
            assert request('GET', '/api/profiles', headers={'Host': f'evil.example:{port}'})[0] == 403
            assert request('GET', '/%2e%2e/.git/config')[0] == 404
            pid = ok('POST', '/api/profiles', {'name': 'HTTP graph'})['id']
            tone = ok('POST', f'/api/profiles/{pid}/nodes', {'kind': 'tone'})['id']
            rec = ok('POST', f'/api/profiles/{pid}/nodes', {'kind': 'recorder'})['id']
            edge = {'from': {'node': tone, 'ch': 0}, 'to': {'node': rec, 'ch': 0}}
            ok('POST', f'/api/profiles/{pid}/edges', edge)
            before = ok('GET', '/api/profiles')
            assert request('POST', f'/api/profiles/{pid}/edges', edge)[0] == 400
            assert ok('GET', '/api/profiles') == before
            exported = ok('GET', f'/api/profiles/{pid}/export')
            imported = ok('POST', '/api/profiles/import', exported)
            assert imported['id'] != pid and len(imported['nodes']) == 2 and len(imported['edges']) == 1
            stream = http.client.HTTPConnection('127.0.0.1', port, timeout=10)
            stream.request('GET', '/api/events')
            response = stream.getresponse()
            assert response.status == 200 and response.getheader('Content-Type') == 'text/event-stream'

            def next_event():
                name, data = None, None
                for _ in range(20):
                    line = response.readline().decode().strip()
                    if line.startswith('event: '):
                        name = line[7:]
                    elif line.startswith('data: '):
                        data = json.loads(line[6:])
                    elif not line and name is not None:
                        return name, data
                raise AssertionError('missing SSE event')

            assert next_event()[0] == 'hello'
            initial = next_event()
            assert initial[0] == 'profiles'
            ok('PATCH', f'/api/profiles/{pid}/nodes/{tone}', {'amp': .25})
            changed = next_event()
            assert changed[0] == 'profiles' and changed[1]['revision'] > initial[1]['revision']
            stream.close()
            config = json.loads((Path(folder) / 'config.json').read_text())
            assert len(config['profiles']) == 2 and 'revision' not in config
            print('PASS real HTTP/SSE: UI assets, startup APIs, graph CRUD, failed-edit rollback, exchange, persistence, Host/Origin and traversal')
        finally:
            process.terminate()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=5)
