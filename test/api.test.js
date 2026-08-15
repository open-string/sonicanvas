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

test('health endpoint（v3，统一信封 {ok,data}）', async () => {
  const { status, json } = await api('GET', '/api/health');
  assert.equal(status, 200);
  assert.equal(json.ok, true);
  assert.equal(json.data.version, 3);
  assert.equal(json.data.activeProfileId, null);
});

test('static GUI served at /', async () => {
  const res = await fetch(base + '/');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  const text = await res.text();
  assert.match(text, /wavway/);
});

test('profile CRUD over HTTP + 生效（全局唯一）', async () => {
  const create = await api('POST', '/api/profiles', { name: 'API Profile' });
  assert.equal(create.status, 201);
  assert.ok(create.json.data.id.startsWith('prf_'));

  const bad = await api('POST', '/api/profiles', { name: '' });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.ok, false);

  const list = await api('GET', '/api/profiles');
  assert.ok(Array.isArray(list.json.data.profiles));
  assert.ok(list.json.data.profiles.some((p) => p.name === 'API Profile'));

  const other = (await api('POST', '/api/profiles', { name: 'API Other' })).json.data;
  const on = await api('PATCH', `/api/profiles/${create.json.data.id}`, { active: true, name: 'API Renamed' });
  assert.equal(on.json.data.name, 'API Renamed');
  let snap = (await api('GET', '/api/profiles')).json.data;
  assert.equal(snap.meta.activeProfileId, create.json.data.id, '激活');
  const on2 = await api('PATCH', `/api/profiles/${other.id}`, { active: true });
  snap = (await api('GET', '/api/profiles')).json.data;
  assert.equal(snap.meta.activeProfileId, other.id, '激活另一个 → 前者自动让位（全局唯一）');

  const missing = await api('PATCH', '/api/profiles/prf_nope', { name: 'x' });
  assert.equal(missing.status, 404);

  const del = await api('DELETE', `/api/profiles/${create.json.data.id}`);
  assert.equal(del.json.data.removed, create.json.data.id);
  await api('DELETE', `/api/profiles/${other.id}`);
});

test('node CRUD over HTTP（源/处理/输出；同 ref 唯一）', async () => {
  const p = (await api('POST', '/api/profiles', { name: 'Nodes API' })).json.data;

  const src = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'application', app: 'Music', volume: 0.5 });
  assert.equal(src.status, 201);
  assert.equal(src.json.data.type, 'source');
  assert.equal(src.json.data.ref.id, 'app:Music');

  const dup = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'application', app: 'Music' });
  assert.equal(dup.status, 400, '同 ref 节点被拒绝');

  const mixer = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'mixer', name: 'Bus' });
  assert.equal(mixer.status, 201);
  assert.equal(mixer.json.data.channels, 1, 'mixer 输出端口恒 1');
  assert.equal(mixer.json.data.inChannels, 4, 'mixer 默认 4 路输入');

  const out = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'device', device: { id: 'hw_spk', name: 'Speakers' } });
  assert.equal(out.status, 201);

  const bad = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'bogus' });
  assert.equal(bad.status, 400);

  const patched = await api('PATCH', `/api/profiles/${p.id}/nodes/${mixer.json.data.id}`, { volume: 0.25, muted: true, x: 42, y: 7, filterType: 'lowpass' });
  assert.equal(patched.json.data.params.volume, 0.25);
  assert.equal(patched.json.data.params.muted, true);
  assert.equal(patched.json.data.x, 42);
  assert.equal(patched.json.data.params.filterType, undefined, 'mixer 无 filterType');

  const noNode = await api('PATCH', `/api/profiles/${p.id}/nodes/nd_nope`, { volume: 1 });
  assert.equal(noNode.status, 404);

  const del = await api('DELETE', `/api/profiles/${p.id}/nodes/${out.json.data.id}`);
  assert.equal(del.status, 200);
  await api('DELETE', `/api/profiles/${p.id}`);
});

test('edge CRUD + 校验 + muted PATCH over HTTP', async () => {
  const p = (await api('POST', '/api/profiles', { name: 'Edges API' })).json.data;
  const src = (await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'input', device: { id: 'hw_mic', name: 'Mic' } })).json.data;
  const mix = (await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'mixer' })).json.data;
  const out = (await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'device', device: { id: 'hw_spk', name: 'Spk' } })).json.data;

  const e1 = await api('POST', `/api/profiles/${p.id}/edges`, { from: { node: src.id, ch: 0 }, to: { node: mix.id, ch: 0 } });
  assert.equal(e1.status, 201);
  assert.ok(e1.json.data.id.startsWith('ed_'));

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

  // 连线静音（点击绿线）：PATCH muted
  const muted = await api('PATCH', `/api/profiles/${p.id}/edges/${e1.json.data.id}`, { muted: true });
  assert.equal(muted.json.data.muted, true);
  const detail = await api('GET', `/api/profiles/${p.id}`);
  assert.equal(detail.json.data.edges.find((x) => x.id === e1.json.data.id).muted, true);
  const unmuted = await api('PATCH', `/api/profiles/${p.id}/edges/${e1.json.data.id}`, { muted: false });
  assert.notEqual(unmuted.json.data.muted, true);

  const del = await api('DELETE', `/api/profiles/${p.id}/edges/${e1.json.data.id}`);
  assert.equal(del.json.data.removed, e1.json.data.id);
  await api('DELETE', `/api/profiles/${p.id}`);
});

test('仅配置模式：无假设备回退（无核时最多一次性 helper，无 system_profiler/内置表）', async () => {
  const phys = await api('GET', '/api/physical');
  assert.equal(phys.status, 200);
  assert.ok(Array.isArray(phys.json.data.inputs) && Array.isArray(phys.json.data.outputs));
  // 不再有 FALLBACK_INPUTS/OUTPUTS 假设备（hw_mic_builtin 等）
  assert.ok(!phys.json.data.inputs.some((d) => d.id === 'hw_mic_builtin' || d.id === 'hw_linein'), '无内置假输入');
  assert.ok(!phys.json.data.outputs.some((d) => d.id === 'hw_out_builtin' || d.id === 'hw_headphones'), '无内置假输出');
  // 无核（常驻 core 未启动）→ 应用表为空（不再有 FALLBACK_APPS）
  const apps = await api('GET', '/api/apps');
  assert.deepEqual(apps.json.data, [], '无核 → 空应用表');
});

test('tone/record 需要音频核；tap 返回节点电平结构（配置模式全 0）', async () => {
  const p = (await api('POST', '/api/profiles', { name: 'Audio API' })).json.data;
  await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'input', device: { id: 'hw_mic', name: 'Mic' } });

  const tone = await api('POST', '/api/audio/tone', { profileId: p.id, freq: 440, ms: 150 });
  assert.equal(tone.status, 400);
  assert.match(tone.json.error, /音频核/);

  const tap = await api('GET', `/api/audio/tap/${p.id}`);
  assert.equal(tap.status, 200);
  const nodes = Object.values(tap.json.data.nodes);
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
