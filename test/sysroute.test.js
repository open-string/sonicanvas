import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/api/server.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const HELPER = [process.execPath, join(HERE, 'fixtures', 'fake-audio-helper.mjs')];
const FAKE_DEFAULT_FILE = join(tmpdir(), 'sc-fake-default-output');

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
  if (!res.ok || json?.ok === false) throw new Error(json?.error || `HTTP ${res.status}`);
  return json?.data ?? json;
}

before(async () => {
  home = mkdtempSync(join(tmpdir(), 'sonicanvas-sys-'));
  const wrapper = join(home, 'fake-helper.sh');
  writeFileSync(wrapper, `#!/bin/sh\nexec ${process.execPath} ${join(HERE, 'fixtures', 'fake-audio-helper.mjs')} "$@"\n`, { mode: 0o755 });
  process.env.SONICANVAS_AUDIO_HELPER = wrapper;
  writeFileSync(FAKE_DEFAULT_FILE, '51'); // default output = Fake Speakers
  ({ server, url: base, engine } = await startServer({ port: 0, home, helperCmd: HELPER, webRoot: join(home, 'noweb'), autolife: false }));
});

after(async () => {
  server?.closeAllConnections?.();
  await server?.shutdown().catch(() => {});
  rmSync(home, { recursive: true, force: true });
});

test('sysroute on: 切换环回并自动接线（system 源 + 原输出 + 声道连线）', async () => {
  const p = await api('POST', '/api/profiles', { name: 'Sys Route' });
  const res = await api('POST', '/api/system-audio', { action: 'on', profileId: p.id });
  assert.equal(res.loopback.name, 'SonicanvasVA Fake Card', '优先选择 sonicanvas 虚拟声卡（uid 前缀）作为环回');
  assert.ok(res.previousOutput && res.previousOutput.name === 'Fake Speakers');
  assert.equal(readFileSync(FAKE_DEFAULT_FILE, 'utf8').trim(), '53', '默认输出已切到环回 (53)');

  const after = await api('GET', `/api/profiles/${p.id}`);
  const sys = after.nodes.find((n) => n.kind === 'system');
  assert.ok(sys, 'system 源节点已创建');
  assert.equal(sys.ref.id, 'hw_sonicanvasva_fake_card_in');
  const out = after.nodes.find((n) => n.kind === 'device');
  assert.ok(out && out.ref.id === 'hw_fake_speakers_out', '原输出已加入输出列');
  // 声道级直连：system out ch → 输出 in ch
  for (let ch = 0; ch < 2; ch++) {
    const key = `${sys.id}:${ch}->${out.id}:${ch}`;
    assert.ok(
      after.edges.some((e) => `${e.from.node}:${e.from.ch}->${e.to.node}:${e.to.ch}` === key),
      `连线 ${key} 存在`
    );
  }

  const status = await api('GET', '/api/system-audio');
  assert.equal(status.supported, true);
  assert.equal(status.active, true);
  assert.equal(status.currentDefaultOutput.name, 'SonicanvasVA Fake Card');

  // sysroute on(带 profile) 同时激活该 Profile（全局唯一生效）
  const snap = await api('GET', '/api/profiles');
  assert.equal(snap.meta.activeProfileId, p.id, '系统音频路由自动生效');

  // 幂等：再次 on 不重复建节点
  await api('POST', '/api/system-audio', { action: 'on', profileId: p.id });
  const dedup = await api('GET', `/api/profiles/${p.id}`);
  assert.equal(dedup.nodes.filter((n) => n.kind === 'system').length, 1);
});

test('sysroute 状态持久化在 meta', async () => {
  engine.flushSync();
  const meta = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')).meta;
  assert.equal(meta.systemAudioActive, true);
  assert.equal(meta.systemAudioPrev.name, 'Fake Speakers');
});

test('sysroute off: 恢复原系统输出', async () => {
  const res = await api('POST', '/api/system-audio', { action: 'off' });
  assert.ok(res.restoredTo, 'restored');
  assert.equal(res.restoredTo.name, 'Fake Speakers');
  assert.equal(readFileSync(FAKE_DEFAULT_FILE, 'utf8').trim(), '51');
  const status = await api('GET', '/api/system-audio');
  assert.equal(status.active, false);
});

test('sysroute 无环回设备时报告不支持', async () => {
  const { AudioCore } = await import('../src/core/audiocore.js');
  const { RoutingEngine } = await import('../src/core/engine.js');
  const engine = new RoutingEngine({});
  // 无驱动的 helper：既无环回卡、va.list 也失败 —— 收敛后这才是真「不支持」
  const core = new AudioCore(engine, { helperCmd: [process.execPath, '/nonexistent-helper.mjs'] });
  core.devices = [{ id: 60, name: 'Mic Only', inputs: 1, outputs: 0 }];
  assert.equal(core.findLoopbackDevice(), null);
  const status = await (await import('../src/api/server.js')).__systemAudioStatus(engine, core);
  assert.equal(status.supported, false);
});

test('sysroute 收敛：无环回卡但自研驱动在场 → on 自动创建专用卡（无需 BlackHole）', async () => {
  const { RoutingEngine } = await import('../src/core/engine.js');
  const serverMod = await import('../src/api/server.js');
  // 硬件桩：无环回卡 + va.* 可用（= 驱动在场）；findLoopbackDevice 语义与 AudioCore 同源
  const created = [];
  const hardware = {
    available: true,
    devices: [{ id: 51, name: 'Fake Speakers', inputs: 0, outputs: 2 }],
    findLoopbackDevice() {
      return this.devices.find((d) => d.inputs > 0 && d.outputs > 0 && typeof d.uid === 'string' && d.uid.startsWith('SonicanvasVA_')) || null;
    },
    async vaList() { return created.map((c) => ({ ...c })); },
    async vaCreate({ name, channels }) {
      const card = { uid: 'SonicanvasVA_TESTUID0001_UID', name, channels, id: 99 };
      created.push(card);
      this.devices.push({ id: 99, name, inputs: channels, outputs: channels, virtual: true, uid: card.uid });
      return card;
    },
    async getSystemDefaultOutput() { return { id: 51, name: 'Fake Speakers' }; },
    async setSystemDefaultOutput(id) { this.defaultSet = id; return true; },
    async setDeviceControl() {},
  };
  const engine = new RoutingEngine({});
  const status0 = await serverMod.__systemAudioStatus(engine, hardware);
  assert.equal(status0.supported, true, '驱动在场即支持（无环回卡也可建）');
  const res = await serverMod.__systemAudioOn(engine, hardware, {});
  assert.equal(res.loopback.name, 'Sonicanvas System Audio', '自动创建专用 2ch 卡作为环回');
  assert.equal(res.loopback.id, 99, '返回 HAL 设备 id');
  assert.equal(hardware.defaultSet, 99, '默认输出已切到新卡');
  // 幂等：再次 on 复用同一张卡（SonicanvasVA uid 命中 findLoopbackDevice 第一优先级）
  const res2 = await serverMod.__systemAudioOn(engine, hardware, {});
  assert.equal(res2.loopback.name, 'Sonicanvas System Audio');
  assert.equal(created.length, 1, '复用既有卡，不重复创建');
});

test('sysroute off: previous 丢失且默认滞留环回 → 兜底恢复物理输出（不选 BlackHole 等环回形态）', async () => {
  const { RoutingEngine } = await import('../src/core/engine.js');
  const serverMod2 = await import('../src/api/server.js');
  const hardware = {
    available: true,
    devices: [
      { id: 51, name: 'Fake Speakers', inputs: 0, outputs: 2 },
      { id: 52, name: 'BlackHole Fake', inputs: 2, outputs: 2 },
      { id: 53, name: 'SonicanvasVA Fake Card', inputs: 2, outputs: 2, uid: 'SonicanvasVA_X' },
    ],
    findLoopbackDevice() {
      return this.devices.find((d) => typeof d.uid === 'string' && d.uid.startsWith('SonicanvasVA_')) || null;
    },
    async getSystemDefaultOutput() { return { id: 53, name: 'SonicanvasVA Fake Card' }; },
    async setSystemDefaultOutput(id) { this.defaultSet = id; return true; },
    async setDeviceControl() {},
  };
  const engine = new RoutingEngine({});
  const res = await serverMod2.__systemAudioOff(engine, hardware);
  assert.equal(hardware.defaultSet, 51, '默认输出恢复到物理输出（跳过 BlackHole/环回形态）');
  assert.equal(res.restoredTo?.name, 'Fake Speakers', 'restoredTo 指向兜底恢复到的设备');
  assert.equal(engine.meta.systemAudioActive, false);
});

test('sysroute off: previous 在场 → 直接恢复 previous（不走兜底）', async () => {
  const { RoutingEngine } = await import('../src/core/engine.js');
  const serverMod2 = await import('../src/api/server.js');
  const calls = [];
  const hardware = {
    available: true,
    devices: [
      { id: 51, name: 'Fake Speakers', inputs: 0, outputs: 2 },
      { id: 53, name: 'SonicanvasVA Fake Card', inputs: 2, outputs: 2, uid: 'SonicanvasVA_X' },
    ],
    findLoopbackDevice() {
      return this.devices.find((d) => typeof d.uid === 'string' && d.uid.startsWith('SonicanvasVA_')) || null;
    },
    async getSystemDefaultOutput() { return { id: 51, name: 'Fake Speakers' }; },
    async setSystemDefaultOutput(id) { calls.push(id); return true; },
    async setDeviceControl() {},
  };
  const engine = new RoutingEngine({});
  engine.setMeta('systemAudioActive', true);
  engine.setMeta('systemAudioPrev', { id: 51, name: 'Fake Speakers' });
  const res = await serverMod2.__systemAudioOff(engine, hardware);
  assert.deepEqual(calls, [51], '只恢复 previous 一次');
  assert.equal(res.restoredTo?.id, 51);
});

test('mix.set warnings → plugin-status 事件差分（失败发出、恢复清除）', async () => {
  const { AudioCore } = await import('../src/core/audiocore.js');
  const { RoutingEngine } = await import('../src/core/engine.js');
  const eng = new RoutingEngine({});
  const core = new AudioCore(eng, { helperCmd: null });
  const events = [];
  eng.on('plugin-status', (info) => events.push(info));
  core.call = async () => ({ nodes: 1, warnings: ['nd_a: 加载失败: au:x:y:z'] });
  await core._mixSetWithWarnings({ nodes: [], edges: [] });
  await core._mixSetWithWarnings({ nodes: [], edges: [] }); // 重复 warning 不重发
  core.call = async () => ({ nodes: 1 });
  await core._mixSetWithWarnings({ nodes: [], edges: [] }); // 恢复 → ok:true
  assert.deepEqual(events, [
    { nodeId: 'nd_a', ok: false, message: '加载失败: au:x:y:z' },
    { nodeId: 'nd_a', ok: true },
  ]);
});
