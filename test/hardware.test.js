import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/api/server.js';
import { readWav } from '../src/core/wav.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const HELPER = [process.execPath, join(HERE, 'fixtures', 'fake-audio-helper.mjs')];

let server;
let base;
let home;
const playLog = () => join(home, 'play.log');

async function api(method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`);
  return json;
}

before(async () => {
  home = mkdtempSync(join(tmpdir(), 'wavway-hw-'));
  // shell wrapper so physical.js can exec the stub via WAVWAY_AUDIO_HELPER
  const wrapper = join(home, 'fake-helper.sh');
  writeFileSync(wrapper, `#!/bin/sh\nexec ${process.execPath} ${join(HERE, 'fixtures', 'fake-audio-helper.mjs')} "$@"\n`, { mode: 0o755 });
  process.env.WAVWAY_AUDIO_HELPER = wrapper;
  ({ server, url: base } = await startServer({
    port: 0,
    home,
    helperCmd: HELPER,
    webRoot: join(home, 'noweb'),
  }));
});

after(async () => {
  server.closeAllConnections?.();
  await server.shutdown().catch(() => {});
  rmSync(home, { recursive: true, force: true });
});

test('physical list comes from the native helper with hwId + defaults', async () => {
  const phys = await api('GET', '/api/physical');
  assert.ok(phys.inputs.some((d) => d.name === 'Fake Mic (Input)' && d.hwId === 50));
  assert.ok(phys.outputs.some((d) => d.name === 'Fake Speakers (Output)' && d.hwId === 51));
});

test('hardware status reports the loop', async () => {
  const st = await api('GET', '/api/hardware');
  assert.equal(st.available, true);
  assert.equal(st.started, true);
  assert.ok(st.coreaudioDevices.length >= 2);
});

test('real capture flows through the engine to the device bus (levels + tap)', async () => {
  const d = await api('POST', '/api/devices', { name: 'HW Pass', channels: 2 });
  await api('POST', `/api/devices/${d.id}/sources`, { kind: 'input', device: { id: 'hw_fake_mic_in', name: 'Fake Mic (Input)' } });
  // give the fake capture stream a moment to produce blocks + a few engine ticks
  await new Promise((r) => setTimeout(r, 700));
  const tap = await api('GET', `/api/audio/tap/${d.id}`);
  assert.ok(tap.frames > 0, `frames=${tap.frames}`);
  assert.ok(tap.deviceBus.overall > 0.05, `overall=${tap.deviceBus.overall}`);
  const status = await api('GET', '/api/hardware');
  assert.equal(status.captures.length, 1);
  assert.equal(status.captures[0].hwId, 50);
});

test('routed audio reaches the hardware player (pass-through to output)', async () => {
  const d = (await api('GET', '/api/devices')).find((x) => x.name === 'HW Pass');
  await api('POST', `/api/devices/${d.id}/outputs`, { device: { id: 'hw_fake_speakers_out', name: 'Fake Speakers (Output)' } });
  await new Promise((r) => setTimeout(r, 800));
  const status = await api('GET', '/api/hardware');
  assert.equal(status.players.length, 1, 'player spawned for the output');
  assert.equal(status.players[0].hwId, 51);
  assert.ok(status.players[0].samplesWritten > 0, 'PCM samples were written to the player stdin');
});

test('monitor path also drives the player', async () => {
  const d = (await api('GET', '/api/devices')).find((x) => x.name === 'HW Pass');
  await api('PUT', `/api/devices/${d.id}/monitor`, { deviceId: 'hw_fake_speakers_out' });
  await new Promise((r) => setTimeout(r, 600));
  const status = await api('GET', '/api/hardware');
  assert.equal(status.players.length, 1);
  assert.ok(status.players[0].samplesWritten > 0);
});

test('WAV recording captures live routed audio', async () => {
  const d = (await api('GET', '/api/devices')).find((x) => x.name === 'HW Pass');
  await api('POST', '/api/record/start', { deviceId: d.id });
  await new Promise((r) => setTimeout(r, 900));
  const statusWhile = await api('GET', '/api/record/status');
  assert.equal(statusWhile.length, 1);
  assert.ok(statusWhile[0].frames > 0);
  const res = await api('POST', '/api/record/stop', { deviceId: d.id, file: 'live.wav' });
  assert.ok(res.wav && res.wav.file, 'wav file path returned');
  assert.ok(existsSync(res.wav.file), 'wav file exists on disk');
  const wav = readWav(res.wav.file);
  assert.equal(wav.channels, 2);
  assert.ok(wav.frames > 4800, `recorded frames=${wav.frames}`);
  const rms = Math.sqrt(wav.data.reduce((a, v) => a + v * v, 0) / wav.data.length);
  assert.ok(rms > 0.05, `recorded audio non-silent (rms=${rms.toFixed(4)})`);
});

test('removing sources stops the capture process', async () => {
  const d = (await api('GET', '/api/devices')).find((x) => x.name === 'HW Pass');
  const s = d.sources[0];
  await api('DELETE', `/api/devices/${d.id}/sources/${s.id}`);
  await new Promise((r) => setTimeout(r, 400));
  const status = await api('GET', '/api/hardware');
  assert.equal(status.captures.length, 0, 'capture stopped after source removal');
  await api('DELETE', `/api/devices/${d.id}`);
});


test('application source (process tap) is captured per-pid', async () => {
  const d = await api('POST', '/api/devices', { name: 'App Tap', channels: 2 });
  await api('POST', `/api/devices/${d.id}/sources`, { kind: 'application', app: 'FakeMusic', pid: 4242 });
  await new Promise((r) => setTimeout(r, 800));
  const status = await api('GET', '/api/hardware');
  const tap = status.captures.find((c) => c.mode === 'tap' && c.hwId === 4242);
  assert.ok(tap, 'tap capture spawned for pid 4242');
  const tapData = await api('GET', `/api/audio/tap/${d.id}`);
  assert.ok(tapData.frames > 0, `tap frames=${tapData.frames}`);
  assert.ok(tapData.deviceBus.overall > 0.05, `tap rms=${tapData.deviceBus.overall}`);
  await api('DELETE', `/api/devices/${d.id}`);
});

test('apps list includes pids', async () => {
  const apps = await api('GET', '/api/apps');
  assert.ok(Array.isArray(apps) && apps.length > 0);
  assert.ok(apps.every((a) => typeof a.name === 'string'));
});

test('core mode is active and responsive', async () => {
  const st = await api('GET', '/api/hardware');
  // resident-core architecture: no per-stream child processes are spawned
  assert.equal(st.mode, 'core');
});

test('shutdown (player byte log only applies to per-process fallback)', async () => {
  await server.shutdown();
  if (existsSync(playLog())) {
    const lines = readFileSync(playLog(), 'utf8').trim().split('\n');
    const total = lines.reduce((a, l) => a + Number(l.split(':')[1] || 0), 0);
    assert.ok(total > 0, `player consumed ${total} bytes`);
  }
  // prevent double-shutdown in after()
  server.shutdown = async () => {};
});

