import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/api/server.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const HELPER = [process.execPath, join(HERE, 'fixtures', 'fake-audio-helper.mjs')];
const FAKE_DEFAULT_FILE = join(tmpdir(), 'ww-fake-default-output');

let server;
let base;
let home;
let engine;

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
  home = mkdtempSync(join(tmpdir(), 'wavway-sys-'));
  const wrapper = join(home, 'fake-helper.sh');
  writeFileSync(wrapper, `#!/bin/sh\nexec ${process.execPath} ${join(HERE, 'fixtures', 'fake-audio-helper.mjs')} "$@"\n`, { mode: 0o755 });
  process.env.WAVWAY_AUDIO_HELPER = wrapper;
  writeFileSync(FAKE_DEFAULT_FILE, '51'); // default output = Fake Speakers
  ({ server, url: base, engine } = await startServer({ port: 0, home, helperCmd: HELPER, webRoot: join(home, 'noweb') }));
});

after(async () => {
  server?.closeAllConnections?.();
  await server?.shutdown().catch(() => {});
  rmSync(home, { recursive: true, force: true });
});

test('sysroute on: switches system output to the loopback and wires the device', async () => {
  const d = await api('POST', '/api/devices', { name: 'Sys Route', channels: 2 });
  const res = await api('POST', '/api/system-audio', { action: 'on', deviceId: d.id });
  assert.equal(res.loopback.name, 'BlackHole Fake', 'picks the in+out loopback device');
  assert.ok(res.previousOutput && res.previousOutput.name === 'Fake Speakers');
  assert.equal(readFileSync(FAKE_DEFAULT_FILE, 'utf8').trim(), '52', 'fake default output switched to loopback (52)');

  const after = await api('GET', `/api/devices/${d.id}`);
  assert.ok(after.sources.some((s) => s.kind === 'input' && s.ref.id === 'hw_blackhole_fake_in'), 'loopback input wired as source');
  assert.ok(after.outputs.some((o) => o.ref.id === 'hw_fake_speakers_out'), 'previous output wired as output');

  const status = await api('GET', '/api/system-audio');
  assert.equal(status.supported, true);
  assert.equal(status.active, true);
  assert.equal(status.currentDefaultOutput.name, 'BlackHole Fake');

  // idempotent: switching on again does not duplicate sources
  await api('POST', '/api/system-audio', { action: 'on', deviceId: d.id });
  const dedup = await api('GET', `/api/devices/${d.id}`);
  assert.equal(dedup.sources.filter((s) => s.ref.id === 'hw_blackhole_fake_in').length, 1);
});

test('sysroute persists in config meta across restart', async () => {
  engine.flushSync();
  const meta = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')).meta;
  assert.equal(meta.systemAudioActive, true);
  assert.equal(meta.systemAudioPrev.name, 'Fake Speakers');
});

test('sysroute off: restores the previous system output', async () => {
  const res = await api('POST', '/api/system-audio', { action: 'off' });
  assert.ok(res.restoredTo, 'restored');
  assert.equal(res.restoredTo.name, 'Fake Speakers');
  assert.equal(readFileSync(FAKE_DEFAULT_FILE, 'utf8').trim(), '51');
  const status = await api('GET', '/api/system-audio');
  assert.equal(status.active, false);
});

test('sysroute without BlackHole reports unsupported', async () => {
  // unit level: an AudioCore whose device list has no in+out device reports unsupported
  const { AudioCore } = await import('../src/core/audiocore.js');
  const { RoutingEngine } = await import('../src/core/engine.js');
  const engine = new RoutingEngine({});
  const core = new AudioCore(engine, { helperCmd: HELPER });
  core.devices = [{ id: 60, name: 'Mic Only', inputs: 1, outputs: 0 }];
  assert.equal(core.findLoopbackDevice(), null);
  const status = await (await import('../src/api/server.js')).__systemAudioStatus(engine, core);
  assert.equal(status.supported, false);
});
