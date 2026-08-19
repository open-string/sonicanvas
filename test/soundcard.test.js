import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/api/server.js';
import { RoutingEngine } from '../src/core/engine.js';
import { AudioCore } from '../src/core/audiocore.js';
import { normalizeSoundcards } from '../src/core/soundcards.js';
import { mapNativeDevices } from '../src/core/physical.js';
import { createNode, inPortCount, outPortCount } from '../src/core/model.js';

/* 声卡合一节点（虚拟双向设备）密闭测试：模型 / 归一化 / 编译双端点 /
 * REST vdevices CRUD（fake 核 va.* 协议）/ 创建自动上画布。 */

const HERE = dirname(fileURLToPath(import.meta.url));
const HELPER = [process.execPath, join(HERE, 'fixtures', 'fake-audio-helper.mjs')];

let server;
let base;
let home;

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
  home = mkdtempSync(join(tmpdir(), 'wavway-sc-'));
  const wrapper = join(home, 'fake-helper.sh');
  writeFileSync(wrapper, `#!/bin/sh\nexec ${process.execPath} ${join(HERE, 'fixtures', 'fake-audio-helper.mjs')} "$@"\n`, { mode: 0o755 });
  process.env.WAVWAY_AUDIO_HELPER = wrapper;
  ({ server, url: base } = await startServer({
    port: 0, home, helperCmd: HELPER, webRoot: join(home, 'noweb'), autolife: false,
  }));
});

after(async () => {
  server.closeAllConnections?.();
  await server.shutdown().catch(() => {});
  rmSync(home, { recursive: true, force: true });
});

/* ---------------- 模型 ---------------- */

test('soundcard 节点：输入=输出=通道数端口，同 ref 唯一', async () => {
  const p = await api('POST', '/api/profiles', { name: 'SC Model' });
  const n = await api('POST', `/api/profiles/${p.id}/nodes`, {
    kind: 'soundcard',
    device: { id: 'hw_wavwayva_fake_card', name: 'WavwayVA Fake Card', uid: 'WavwayVA_FAKEUID0001_UID' },
    channels: 6,
  });
  assert.equal(n.type, 'soundcard');
  assert.equal(n.channels, 6);
  assert.equal(n.inChannels, 6);
  assert.equal(inPortCount(n), 6);
  assert.equal(outPortCount(n), 6);
  assert.equal(n.ref.uid, 'WavwayVA_FAKEUID0001_UID');
  assert.equal(n.ref.virtual, true);
  // 同 ref 唯一
  await assert.rejects(
    () => api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'soundcard', device: { id: 'hw_wavwayva_fake_card', name: 'dup' } }),
    /已存在/,
  );
  // 通道数 PATCH 同步两侧端口
  const upd = await api('PATCH', `/api/profiles/${p.id}/nodes/${n.id}`, { channels: 4 });
  assert.equal(upd.channels, 4);
  assert.equal(upd.inChannels, 4);
  await api('DELETE', `/api/profiles/${p.id}`);
});

test('模型层：soundcard 两侧端口数跟随通道数', () => {
  const node = createNode({ kind: 'soundcard', device: { id: 'hw_x', name: 'X' }, channels: 2 });
  assert.equal(outPortCount(node), 2);
  assert.equal(inPortCount(node), 2);
  assert.throws(() => createNode({ kind: 'soundcard', channels: 0 }), /channels/);
});

/* ---------------- 物理表 / 归一化 ---------------- */

test('mapNativeDevices：虚拟双向设备单条进 cards（不再拆两行）', () => {
  const r = mapNativeDevices([
    { id: 50, name: 'Fake Mic', inputs: 2, outputs: 0 },
    { id: 53, name: 'WavwayVA Fake Card', inputs: 6, outputs: 6, virtual: true, uid: 'WavwayVA_U_UID' },
  ]);
  assert.equal(r.cards.length, 1);
  assert.equal(r.cards[0].kind, 'soundcard');
  assert.equal(r.cards[0].managed, true);
  assert.equal(r.cards[0].channels, 6);
  assert.ok(!r.inputs.some((x) => x.hwId === 53), '卡设备不再进 inputs');
  assert.ok(!r.outputs.some((x) => x.hwId === 53), '卡设备不再进 outputs');
  assert.equal(r.inputs.length, 1, '单向设备维持拆分形态');
});

test('normalizeSoundcards：拆分节点合并为合一节点（边重挂 + 幂等）', () => {
  const engine = new RoutingEngine({});
  const profile = { id: 'prf_1', name: 't', nodes: [], edges: [], createdAt: 0, updatedAt: 0 };
  engine.profiles.set(profile.id, profile);
  const dev53 = { id: 53, name: 'WavwayVA Fake Card', inputs: 6, outputs: 6, virtual: true, uid: 'WavwayVA_FAKEUID0001_UID' };

  const sink = createNode({ kind: 'mixer', inChannels: 2 });
  const inNode = createNode({ kind: 'input', device: { id: 'hw_wavwayva_fake_card_in', name: 'WavwayVA Fake Card (Input)' }, channels: 6 });
  const outNode = createNode({ kind: 'device', device: { id: 'hw_wavwayva_fake_card_out', name: 'WavwayVA Fake Card (Output)' }, channels: 6 });
  profile.nodes.push(sink, inNode, outNode);
  // 边：卡出端口 → mixer；mixer → 卡入端口
  const e1 = { id: 'ed_1', from: { node: inNode.id, ch: 0 }, to: { node: sink.id, ch: 0 } };
  const e2 = { id: 'ed_2', from: { node: sink.id, ch: 0 }, to: { node: outNode.id, ch: 0 } };
  profile.edges.push(e1, e2);

  let changed = false;
  let events = 0;
  engine.on('profiles', () => events++);
  engine._changed = () => { events++; };
  changed = normalizeSoundcards(engine, [dev53]);
  assert.ok(changed, '发生合并');
  assert.equal(profile.nodes.filter((n) => n.kind === 'soundcard').length, 1, '合一节点');
  assert.equal(profile.nodes.filter((n) => n.kind === 'input' || n.kind === 'device').length, 0, '拆分节点移除');
  const card = profile.nodes.find((n) => n.kind === 'soundcard');
  assert.equal(card.id, outNode.id, '以播放侧节点为骨架（入边不动）');
  assert.equal(card.ref.id, 'hw_wavwayva_fake_card');
  assert.equal(card.ref.uid, 'WavwayVA_FAKEUID0001_UID');
  assert.equal(card.channels, 6);
  assert.equal(card.inChannels, 6);
  // 边重挂
  assert.ok(profile.edges.some((e) => e.id === 'ed_1' && e.from.node === card.id), '采集侧出边改挂合一节点');
  assert.ok(profile.edges.some((e) => e.id === 'ed_2' && e.to.node === card.id), '播放侧入边保持');
  // 幂等
  const changed2 = normalizeSoundcards(engine, [dev53]);
  assert.ok(!changed2, '再次运行无变化');
  assert.ok(events >= 1);
});

/* ---------------- 编译（双端点） ---------------- */

test('compileGraph：soundcard 节点同时建立采集端点与播放端点', async () => {
  const p = await api('POST', '/api/profiles', { name: 'SC Compile', active: true });
  const card = await api('POST', `/api/profiles/${p.id}/nodes`, {
    kind: 'soundcard',
    device: { id: 'hw_wavwayva_fake_card', name: 'WavwayVA Fake Card', uid: 'WavwayVA_FAKEUID0001_UID' },
    channels: 6,
  });
  await new Promise((r) => setTimeout(r, 700));
  const st = await api('GET', '/api/hardware');
  const cap = st.captures.find((c) => c.mode === 'capture' && c.hwId === 53);
  assert.ok(cap, 'capture 端点已建（采集侧）');
  assert.equal(cap.channels, 6);
  const play = st.players.find((x) => x.hwId === 53);
  assert.ok(play, 'output 端点已建（播放侧）');
  await api('PATCH', `/api/profiles/${p.id}`, { active: false });
  await api('DELETE', `/api/profiles/${p.id}`);
});

/* ---------------- REST：虚拟声卡 CRUD + 自动上画布 ---------------- */

test('POST /api/vdevices：创建 → 自动上画布 + physical.cards 出现', async () => {
  const p = await api('POST', '/api/profiles', { name: 'VD Create', active: true });
  const created = await api('POST', '/api/vdevices', { name: 'Meeting Loop', channels: 4 });
  assert.ok(created.uid && created.uid.startsWith('WavwayVA_'));
  assert.equal(created.channels, 4);
  assert.equal(created.profileId, p.id, '创建后自动加到生效 Profile 画布');
  const after = await api('GET', `/api/profiles/${p.id}`);
  const node = after.nodes.find((n) => n.kind === 'soundcard' && n.ref?.uid === created.uid);
  assert.ok(node, '画布上有 soundcard 节点');
  assert.equal(node.channels, 4);

  const phys = await api('GET', '/api/physical?refresh=1');
  assert.ok((phys.cards || []).some((c) => c.uid === created.uid && c.managed), 'physical.cards 出现新卡');
  await api('DELETE', `/api/profiles/${p.id}`);
  // 清理：删除虚拟声卡
  await api('DELETE', `/api/vdevices/${encodeURIComponent(created.uid)}`);
  const phys2 = await api('GET', '/api/physical?refresh=1');
  assert.ok(!(phys2.cards || []).some((c) => c.uid === created.uid), '删除后 cards 不再包含');
});

test('PATCH /api/vdevices：改通道数 → 节点端口同步', async () => {
  const p = await api('POST', '/api/profiles', { name: 'VD Patch', active: true });
  const created = await api('POST', '/api/vdevices', { name: 'Chg Ch', channels: 2 });
  const upd = await api('PATCH', `/api/vdevices/${encodeURIComponent(created.uid)}`, { channels: 8 });
  assert.equal(upd.channels, 8);
  const after = await api('GET', `/api/profiles/${p.id}`);
  const node = after.nodes.find((n) => n.kind === 'soundcard' && n.ref?.uid === created.uid);
  assert.equal(node.channels, 8, '节点通道数同步');
  assert.equal(node.inChannels, 8, '节点输入端口同步');
  await api('DELETE', `/api/vdevices/${encodeURIComponent(created.uid)}`);
  const gone = await api('GET', `/api/profiles/${p.id}`);
  assert.ok(!gone.nodes.some((n) => n.ref?.uid === created.uid), '删除虚拟声车时节点一并移除');
  await api('DELETE', `/api/profiles/${p.id}`);
});

test('GET /api/vdevices：fake 驱动在（driver=true）', async () => {
  const r = await api('GET', '/api/vdevices');
  assert.equal(r.driver, true);
  assert.ok(Array.isArray(r.devices));
});

test('compileGraph：输出设备节点透传总线 = 输入通道数（右声道回归）', async () => {
  const { RoutingEngine } = await import('../src/core/engine.js');
  const { AudioCore } = await import('../src/core/audiocore.js');
  const engine = new RoutingEngine({});
  const core = new AudioCore(engine, { helperCmd: HELPER });
  core.devices = [
    { id: 51, name: 'Spk', inputs: 0, outputs: 2 },
    { id: 60, name: 'AppSrc', inputs: 2, outputs: 0 },
  ];
  const profile = engine.addProfile({ name: 'sinkch', active: true });
  const src = engine.addNode(profile.id, { kind: 'input', device: { id: 'hw_appsrc_in', name: 'AppSrc (Input)' }, channels: 2 });
  const sink = engine.addNode(profile.id, { kind: 'device', device: { id: 'hw_spk_out', name: 'Spk (Output)' }, channels: 2 });
  for (const ch of [0, 1]) engine.addEdge(profile.id, { from: { node: src.id, ch }, to: { node: sink.id, ch } });
  const { graph } = core.compileGraph();
  const sinkCore = graph.nodes.find((n) => n.key === sink.id);
  // 此前 outPortCount(输出节点)=0 → 核内钳到 1 → pushToOutput 只送声道 0（右声道静音）
  assert.equal(sinkCore.channels, 2, 'sink 透传总线承载全部输入通道');
  assert.equal(sinkCore.inChannels, 2);
});

test('findCard：uid 优先解析（HAL id 变化后仍可联）', () => {
  const engine = new RoutingEngine({});
  const core = new AudioCore(engine, { helperCmd: HELPER });
  core.devices = [
    { id: 77, name: '改名设备', inputs: 4, outputs: 4, virtual: true, uid: 'WavwayVA_STABLE_UID' },
  ];
  const hit = core.findCard('hw_old_name', '旧名', 'WavwayVA_STABLE_UID');
  assert.ok(hit && hit.id === 77, '按 uid 找到设备（slug 已失效）');
  assert.equal(core.findCard('hw_nope', 'nope', null), null);
});
