import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

test('health endpoint（v2）', async () => {
  const { status, json } = await api('GET', '/api/health');
  assert.equal(status, 200);
  assert.equal(json.ok, true);
  assert.equal(json.version, 2);
});

test('static GUI served at /', async () => {
  const res = await fetch(base + '/');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  const text = await res.text();
  assert.match(text, /wavway/);
});

test('profile CRUD over HTTP', async () => {
  const create = await api('POST', '/api/profiles', { name: 'API Profile' });
  assert.equal(create.status, 201);
  assert.ok(create.json.id.startsWith('prf_'));

  const bad = await api('POST', '/api/profiles', { name: '' });
  assert.equal(bad.status, 400);

  const list = await api('GET', '/api/profiles');
  assert.ok(list.json.some((p) => p.name === 'API Profile'));

  const patch = await api('PATCH', `/api/profiles/${create.json.id}`, { enabled: false, name: 'API Renamed' });
  assert.equal(patch.json.enabled, false);
  assert.equal(patch.json.name, 'API Renamed');

  const missing = await api('PATCH', '/api/profiles/prf_nope', { name: 'x' });
  assert.equal(missing.status, 404);

  const del = await api('DELETE', `/api/profiles/${create.json.id}`);
  assert.equal(del.json.removed, create.json.id);
});

test('node CRUD over HTTP（源/处理/输出）', async () => {
  const p = (await api('POST', '/api/profiles', { name: 'Nodes API' })).json;

  const src = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'application', app: 'Music', volume: 0.5 });
  assert.equal(src.status, 201);
  assert.equal(src.json.type, 'source');
  assert.equal(src.json.ref.id, 'app:Music');

  const mixer = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'mixer', channels: 2, name: 'Bus' });
  assert.equal(mixer.status, 201);
  assert.equal(mixer.json.inChannels, 2);

  const out = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'device', device: { id: 'hw_spk', name: 'Speakers' } });
  assert.equal(out.status, 201);

  const bad = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'bogus' });
  assert.equal(bad.status, 400);

  const patched = await api('PATCH', `/api/profiles/${p.id}/nodes/${mixer.json.id}`, { volume: 0.25, muted: true, x: 42, y: 7, filterType: 'lowpass' });
  assert.equal(patched.json.params.volume, 0.25);
  assert.equal(patched.json.params.muted, true);
  assert.equal(patched.json.x, 42);
  assert.equal(patched.json.params.filterType, undefined, 'mixer 无 filterType');

  const noNode = await api('PATCH', `/api/profiles/${p.id}/nodes/nd_nope`, { volume: 1 });
  assert.equal(noNode.status, 404);

  const del = await api('DELETE', `/api/profiles/${p.id}/nodes/${out.json.id}`);
  assert.equal(del.status, 200);
  await api('DELETE', `/api/profiles/${p.id}`);
});

test('edge CRUD + 校验（重复/越界/成环）over HTTP', async () => {
  const p = (await api('POST', '/api/profiles', { name: 'Edges API' })).json;
  const src = (await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'input', device: { id: 'hw_mic', name: 'Mic' } })).json;
  const mix = (await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'mixer', channels: 2 })).json;
  const out = (await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'device', device: { id: 'hw_spk', name: 'Spk' } })).json;

  const e1 = await api('POST', `/api/profiles/${p.id}/edges`, { from: { node: src.id, ch: 0 }, to: { node: mix.id, ch: 0 } });
  assert.equal(e1.status, 201);
  assert.ok(e1.json.id.startsWith('ed_'));

  const dup = await api('POST', `/api/profiles/${p.id}/edges`, { from: { node: src.id, ch: 0 }, to: { node: mix.id, ch: 0 } });
  assert.equal(dup.status, 400);
  assert.match(dup.json.error, /已存在/);

  const range = await api('POST', `/api/profiles/${p.id}/edges`, { from: { node: src.id, ch: 9 }, to: { node: mix.id, ch: 0 } });
  assert.equal(range.status, 400);
  assert.match(range.json.error, /端口越界/);

  await api('POST', `/api/profiles/${p.id}/edges`, { from: { node: mix.id, ch: 0 }, to: { node: out.id, ch: 0 } });
  const cycle = await api('POST', `/api/profiles/${p.id}/edges`, { from: { node: out.id, ch: 0 }, to: { node: mix.id, ch: 1 } });
  assert.equal(cycle.status, 400);
  assert.match(cycle.json.error, /没有输出端口/);

  const del = await api('DELETE', `/api/profiles/${p.id}/edges/${e1.json.id}`);
  assert.equal(del.json.removed, e1.json.id);
  await api('DELETE', `/api/profiles/${p.id}`);
});

test('physical + apps endpoints', async () => {
  const phys = await api('GET', '/api/physical');
  assert.equal(phys.status, 200);
  assert.ok(Array.isArray(phys.json.inputs) && phys.json.inputs.length > 0);
  assert.ok(Array.isArray(phys.json.outputs) && phys.json.outputs.length > 0);
  const apps = await api('GET', '/api/apps');
  assert.ok(Array.isArray(apps.json) && apps.json.length > 0);
});

test('tone 需要音频核；tap 返回节点电平结构（配置模式全 0）', async () => {
  const p = (await api('POST', '/api/profiles', { name: 'Audio API' })).json;
  await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'input', device: { id: 'hw_mic', name: 'Mic' } });

  const tone = await api('POST', '/api/audio/tone', { profileId: p.id, freq: 440, ms: 150 });
  assert.equal(tone.status, 400);
  assert.match(tone.json.error, /音频核/);

  const tap = await api('GET', `/api/audio/tap/${p.id}`);
  assert.equal(tap.status, 200);
  const nodes = Object.values(tap.json.nodes);
  assert.ok(nodes.length === 1);
  assert.equal(nodes[0].in, 0);
  assert.equal(nodes[0].out, 0);

  const rec = await api('POST', '/api/record/start', { nodeId: 'nd_x' });
  assert.equal(rec.status, 400);
  await api('DELETE', `/api/profiles/${p.id}`);
});

test('SSE stream delivers profiles + levels events', async () => {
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
  await api('POST', '/api/profiles', { name: 'SSE Test' });
  await readUntil(() => events.some((e) => e.event === 'profiles'));
  assert.ok(events.some((e) => e.event === 'profiles' && JSON.parse(e.data).profiles.some((p) => p.name === 'SSE Test')));
  controller.abort();
});

test('invalid JSON body yields 400; unknown route 404', async () => {
  const res = await fetch(base + '/api/profiles', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{oops',
  });
  assert.equal(res.status, 400);
  const json = await res.json();
  assert.match(json.error, /invalid JSON/);
  const { status } = await api('GET', '/api/nope');
  assert.equal(status, 404);
});
