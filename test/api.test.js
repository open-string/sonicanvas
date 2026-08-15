import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../src/api/server.js';

let base;
let server;
let home;
let webRoot;

before(async () => {
  home = mkdtempSync(join(tmpdir(), 'wavway-api-'));
  webRoot = mkdtempSync(join(tmpdir(), 'wavway-web-'));
  writeFileSync(join(webRoot, 'index.html'), '<!doctype html><title>wavway</title>');
  ({ server, url: base } = await startServer({ port: 0, home, webRoot, useHardware: false }));
});

after(async () => {
  await server.shutdown();
  rmSync(home, { recursive: true, force: true });
  rmSync(webRoot, { recursive: true, force: true });
});

async function api(method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* non-json */
  }
  return { status: res.status, json };
}

test('health endpoint', async () => {
  const { status, json } = await api('GET', '/api/health');
  assert.equal(status, 200);
  assert.equal(json.ok, true);
  assert.equal(json.app, 'wavway');
});

test('static GUI served at /', async () => {
  const res = await fetch(base + '/');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  const text = await res.text();
  assert.match(text, /wavway/);
});

test('device CRUD over HTTP', async () => {
  const create = await api('POST', '/api/devices', { name: 'API Device', channels: 4 });
  assert.equal(create.status, 201);
  assert.equal(create.json.channels, 4);

  const bad = await api('POST', '/api/devices', { name: 'Bad', channels: 999 });
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /channels/);

  const list = await api('GET', '/api/devices');
  assert.equal(list.status, 200);
  assert.ok(list.json.some((d) => d.name === 'API Device'));

  const patch = await api('PATCH', `/api/devices/${create.json.id}`, { enabled: false, name: 'API Renamed' });
  assert.equal(patch.status, 200);
  assert.equal(patch.json.enabled, false);
  assert.equal(patch.json.name, 'API Renamed');

  const missing = await api('PATCH', '/api/devices/vd_nope', { name: 'x' });
  assert.equal(missing.status, 404);

  const del = await api('DELETE', `/api/devices/${create.json.id}`);
  assert.equal(del.status, 200);
  assert.equal(del.json.removed, create.json.id);
});

test('source CRUD over HTTP (input, application, virtual-device + cycle guard)', async () => {
  const d1 = (await api('POST', '/api/devices', { name: 'Src Test A' })).json;
  const d2 = (await api('POST', '/api/devices', { name: 'Src Test B' })).json;

  const s1 = await api('POST', `/api/devices/${d1.id}/sources`, { kind: 'input', device: { id: 'hw_mic', name: 'Mic' } });
  assert.equal(s1.status, 201);
  const s2 = await api('POST', `/api/devices/${d1.id}/sources`, { kind: 'application', app: 'Music', volume: 0.5 });
  assert.equal(s2.status, 201);
  assert.equal(s2.json.ref.id, 'app:Music');

  const vsrc = await api('POST', `/api/devices/${d2.id}/sources`, { kind: 'virtual-device', virtualDevice: d1.id });
  assert.equal(vsrc.status, 201);

  const cycle = await api('POST', `/api/devices/${d1.id}/sources`, { kind: 'virtual-device', virtualDevice: d2.id });
  assert.equal(cycle.status, 400);
  assert.match(cycle.json.error, /feedback loop/);

  const patch = await api('PATCH', `/api/devices/${d1.id}/sources/${s1.json.id}`, { volume: 0.25, mono: true, channelMap: [0, 1] });
  assert.equal(patch.status, 200);
  assert.equal(patch.json.volume, 0.25);
  assert.equal(patch.json.mono, true);

  const badPatch = await api('PATCH', `/api/devices/${d1.id}/sources/src_nope`, { volume: 1 });
  assert.equal(badPatch.status, 404);

  const del = await api('DELETE', `/api/devices/${d1.id}/sources/${s2.json.id}`);
  assert.equal(del.status, 200);
  await api('DELETE', `/api/devices/${d1.id}`);
  await api('DELETE', `/api/devices/${d2.id}`);
});

test('outputs and monitor over HTTP', async () => {
  const d = (await api('POST', '/api/devices', { name: 'Out Test' })).json;
  const o = await api('POST', `/api/devices/${d.id}/outputs`, { device: { id: 'hw_spk', name: 'Speakers' }, volume: 0.7 });
  assert.equal(o.status, 201);
  const patched = await api('PATCH', `/api/devices/${d.id}/outputs/${o.json.id}`, { muted: true, volume: 0.2 });
  assert.equal(patched.json.muted, true);
  const mon = await api('PUT', `/api/devices/${d.id}/monitor`, { deviceId: 'hw_spk', volume: 0.6 });
  assert.equal(mon.status, 200);
  assert.equal(mon.json.deviceId, 'hw_spk');
  const del = await api('DELETE', `/api/devices/${d.id}/outputs/${o.json.id}`);
  assert.equal(del.status, 200);
  await api('DELETE', `/api/devices/${d.id}`);
});

test('physical + apps endpoints', async () => {
  const phys = await api('GET', '/api/physical');
  assert.equal(phys.status, 200);
  assert.ok(Array.isArray(phys.json.inputs) && phys.json.inputs.length > 0);
  assert.ok(Array.isArray(phys.json.outputs) && phys.json.outputs.length > 0);
  const apps = await api('GET', '/api/apps');
  assert.equal(apps.status, 200);
  assert.ok(Array.isArray(apps.json) && apps.json.length > 0);
});

test('tone injection + tap over HTTP (audio path)', async () => {
  const d = (await api('POST', '/api/devices', { name: 'Audio Test', channels: 2 })).json;
  const s = (await api('POST', `/api/devices/${d.id}/sources`, { kind: 'input', device: { id: 'hw_mic', name: 'Mic' } })).json;
  await api('POST', `/api/devices/${d.id}/outputs`, { device: { id: 'hw_spk', name: 'Speakers' } });
  await api('PUT', `/api/devices/${d.id}/monitor`, { deviceId: 'hw_spk' });

  const tone = await api('POST', '/api/audio/tone', { deviceId: d.id, freq: 440, ms: 150 });
  assert.equal(tone.status, 200);
  assert.ok(tone.json.frames > 0);

  const tap = await api('GET', `/api/audio/tap/${d.id}`);
  assert.equal(tap.status, 200);
  assert.ok(tap.json.deviceBus.overall > 0.1);
  assert.ok(tap.json.outputBus.overall > 0.1);
  assert.ok(tap.json.outputs[0].rms > 0.1);
  assert.ok(tap.json.monitor.rms > 0.1);
  assert.ok(Array.isArray(tap.json.deviceBus.data) && tap.json.deviceBus.data.length > 0);

  const noSource = await api('POST', '/api/audio/tone', { deviceId: (await api('POST', '/api/devices', { name: 'Empty' })).json.id });
  assert.equal(noSource.status, 400);
  await api('DELETE', `/api/devices/${d.id}`);
});

test('SSE stream delivers devices + levels events', async () => {
  const controller = new AbortController();
  const res = await fetch(base + '/api/events', { signal: controller.signal });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const events = [];
  const readUntil = async (predicate) => {
    for (let i = 0; i < 30 && !predicate(); i++) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const chunk = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const ev = {};
        for (const line of chunk.split('\n')) {
          if (line.startsWith('event: ')) ev.event = line.slice(7);
          if (line.startsWith('data: ')) ev.data = line.slice(6);
        }
        if (ev.event) events.push(ev);
      }
    }
  };
  await readUntil(() => events.some((e) => e.event === 'hello'));
  // trigger a mutation -> devices event; the ticker emits levels continuously
  await api('POST', '/api/devices', { name: 'SSE Test' });
  await readUntil(
    () => events.some((e) => e.event === 'devices') && events.some((e) => e.event === 'levels')
  );
  assert.ok(events.some((e) => e.event === 'devices' && JSON.parse(e.data).devices.some((d) => d.name === 'SSE Test')));
  controller.abort();
});

test('invalid JSON body yields 400', async () => {
  const res = await fetch(base + '/api/devices', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{oops',
  });
  assert.equal(res.status, 400);
  const json = await res.json();
  assert.match(json.error, /invalid JSON/);
});

test('unknown API route yields 404', async () => {
  const { status } = await api('GET', '/api/nope');
  assert.equal(status, 404);
});
