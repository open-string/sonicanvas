"""Exercise the actual installer, installed Tauri window and uninstall on Windows."""
import hashlib
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import time
import urllib.request

from playwright.sync_api import sync_playwright

root = Path(sys.argv[1]).resolve()
evidence = root / 'evidence'
evidence.mkdir(exist_ok=True)
install = evidence / 'Installed App 测试'
home = evidence / 'isolated-home'
home.mkdir(exist_ok=True)
sentinel = home / 'preserve-user-data.txt'
sentinel.write_text('Keep user data on reinstall and uninstall.', encoding='utf-8')
setup, = root.glob('*-Setup.exe')
report = {'hardwareAudioValidated': False, 'checks': []}


def run_setup(label):
    subprocess.run([str(setup), '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART',
                    f'/DIR={install}', f'/LOG={evidence / (label + ".log")}'],
                   check=True, timeout=240)
    for source in (root / 'payload').rglob('*'):
        if source.is_file():
            target = install / source.relative_to(root / 'payload')
            assert target.is_file(), target
            assert hashlib.sha256(target.read_bytes()).digest() == hashlib.sha256(source.read_bytes()).digest(), target
    report['checks'].append(label + ': all installed file hashes match payload')


def launch(label):
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        debug_port = probe.getsockname()[1]
    env = dict(os.environ, SONICANVAS_HOME=str(home),
               WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=f'--remote-debugging-port={debug_port}')
    proc = subprocess.Popen([str(install / 'Sonicanvas.exe')], cwd=install, env=env)
    try:
        with sync_playwright() as pw:
            browser = None
            deadline = time.monotonic() + 75
            while time.monotonic() < deadline:
                assert proc.poll() is None, f'app exited {proc.returncode}'
                try:
                    browser = pw.chromium.connect_over_cdp(f'http://127.0.0.1:{debug_port}', timeout=1500)
                    break
                except Exception:
                    time.sleep(.5)
            assert browser, 'WebView2 did not start'
            # Sync Playwright delivers CDP events while executing Playwright calls.
            # Polling cached context.pages/page.url with time.sleep can miss a window
            # created just after connect_over_cdp, even while the app is fully loaded.
            assert browser.contexts, 'No WebView2 browser context'
            context = browser.contexts[0]
            page = context.pages[0] if context.pages else context.wait_for_event('page', timeout=60000)
            try:
                page.wait_for_url(lambda url: str(url).startswith('http://127.0.0.1:'), timeout=60000)
            except Exception:
                (evidence / (label + '-pages.json')).write_text(json.dumps([
                    {'url': p.url} for c in browser.contexts for p in c.pages
                ], indent=2), encoding='utf-8')
                page.screenshot(path=str(evidence / (label + '-failed.png')))
                raise
            page.wait_for_load_state('domcontentloaded')
            page.locator('body').wait_for()
            page.wait_for_timeout(2500)
            assert len(page.locator('body').inner_text()) > 50, 'Empty app UI'
            base = '/'.join(page.url.split('/')[:3])
            for _ in range(80):
                with urllib.request.urlopen(base + '/api/health', timeout=5) as response:
                    health = json.load(response)
                health = health.get('data', health)
                if health.get('hardware') and health.get('desktopShell'):
                    break
                time.sleep(.25)
            assert health['platform'] == 'windows', health
            assert health['hardware'] and health['desktopShell'], health
            (evidence / (label + '-health.json')).write_text(json.dumps(health, indent=2), encoding='utf-8')
            page.screenshot(path=str(evidence / (label + '.png')))
            report['checks'].append(label + ': installed WebView2 UI and native audio engine ready')
            browser.close()
    finally:
        if proc.poll() is None:
            subprocess.run(['taskkill', '/PID', str(proc.pid), '/T', '/F'], capture_output=True)
        proc.wait(timeout=20)
        time.sleep(1)


try:
    run_setup('install')
    launch('first-launch')
    run_setup('reinstall')
    assert sentinel.is_file()
    launch('reinstalled-launch')
    subprocess.run([str(install / 'unins000.exe'), '/VERYSILENT', '/SUPPRESSMSGBOXES',
                    '/NORESTART', f'/LOG={evidence / "uninstall.log"}'], check=True, timeout=120)
    for _ in range(40):
        if not (install / 'Sonicanvas.exe').exists():
            break
        time.sleep(.25)
    assert not (install / 'Sonicanvas.exe').exists()
    assert sentinel.read_text(encoding='utf-8') == 'Keep user data on reinstall and uninstall.'
    report['checks'].append('uninstall: executable removed and user data preserved')
    report['passed'] = True
finally:
    (evidence / 'validation.json').write_text(json.dumps(report, indent=2), encoding='utf-8')
print(json.dumps(report, indent=2))
