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
  home = mkdtempSync(join(tmpdir(), 'sonicanvas-sc-'));
  const wrapper = join(home, 'fake-helper.sh');
  writeFileSync(wrapper, `#!/bin/sh\nexec ${process.execPath} ${join(HERE, 'fixtures', 'fake-audio-helper.mjs')} "$@"\n`, { mode: 0o755 });
  process.env.SONICANVAS_AUDIO_HELPER = wrapper;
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
    device: { id: 'hw_sonicanvasva_fake_card', name: 'SonicanvasVA Fake Card', uid: 'SonicanvasVA_FAKEUID0001_UID' },
    channels: 6,
  });
  assert.equal(n.type, 'soundcard');
  assert.equal(n.channels, 6);
  assert.equal(n.inChannels, 6);
  assert.equal(inPortCount(n), 6);
  assert.equal(outPortCount(n), 6);
  assert.equal(n.ref.uid, 'SonicanvasVA_FAKEUID0001_UID');
  assert.equal(n.ref.virtual, true);
  // 同 ref 唯一
  await assert.rejects(
    () => api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'soundcard', device: { id: 'hw_sonicanvasva_fake_card', name: 'dup' } }),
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
    { id: 53, name: 'SonicanvasVA Fake Card', inputs: 6, outputs: 6, virtual: true, uid: 'SonicanvasVA_U_UID' },
  ]);
  assert.equal(r.cards.length, 1);
  assert.equal(r.cards[0].kind, 'soundcard');
  assert.equal(r.cards[0].managed, true);
  assert.equal(r.cards[0].channels, 6);
  assert.ok(!r.inputs.some((x) => x.hwId === 53), '卡设备不再进 inputs');
  assert.ok(!r.outputs.some((x) => x.hwId === 53), '卡设备不再进 outputs');
  assert.equal(r.inputs.length, 1, '单向设备维持拆分形态');
});

/* v4：拆分节点（input+device）→ soundcard 的历史合并已移除 ——
   模型单一形态，虚拟双向设备只经声卡入口创建合一节点 */

/* ---------------- 编译（双端点） ---------------- */

test('compileGraph：soundcard 节点同时建立采集端点与播放端点', async () => {
  const p = await api('POST', '/api/profiles', { name: 'SC Compile', active: true });
  const card = await api('POST', `/api/profiles/${p.id}/nodes`, {
    kind: 'soundcard',
    device: { id: 'hw_sonicanvasva_fake_card', name: 'SonicanvasVA Fake Card', uid: 'SonicanvasVA_FAKEUID0001_UID' },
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
  assert.ok(created.uid && created.uid.startsWith('SonicanvasVA_'));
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
    { id: 77, name: '改名设备', inputs: 4, outputs: 4, virtual: true, uid: 'SonicanvasVA_STABLE_UID' },
  ];
  const hit = core.findCard('hw_old_name', '旧名', 'SonicanvasVA_STABLE_UID');
  assert.ok(hit && hit.id === 77, '按 uid 找到设备（slug 已失效）');
  assert.equal(core.findCard('hw_nope', 'nope', null), null);
});

/* ---------------- 首启/新建默认画布（seed） ---------------- */

test('首启引导：全新安装 → 默认画布（声卡+信号发生器+录音机+演示连线）并激活', async () => {
  const h2 = mkdtempSync(join(tmpdir(), 'sonicanvas-seed-'));
  const s2 = await startServer({ port: 0, home: h2, helperCmd: HELPER, webRoot: join(h2, 'noweb'), autolife: false });
  try {
    const snap = await (await fetch(s2.url + '/api/profiles')).json();
    const ps = snap.data.profiles;
    assert.equal(ps.length, 1, '自动建 Profile 1');
    const p = ps[0];
    const kinds = p.nodes.map((n) => n.kind).sort();
    assert.deepEqual(kinds, ['recorder', 'soundcard', 'tone'], '默认三节点');
    assert.equal(p.edges.length, 2, 'tone→声卡播放侧、声卡采集侧→录音机');
    assert.equal(snap.data.meta?.activeProfileId, p.id, '默认画布已激活');
  } finally {
    s2.server.closeAllConnections?.();
    await s2.server.shutdown().catch(() => {});
    rmSync(h2, { recursive: true, force: true });
  }
});

test('POST /api/profiles seed:true → 默认画布；不传 seed 保持空（兼容语义）', async () => {
  const p = await api('POST', '/api/profiles', { name: 'Seeded', seed: true });
  const kinds = p.nodes.map((n) => n.kind).sort();
  assert.deepEqual(kinds, ['recorder', 'soundcard', 'tone']);
  assert.equal(p.edges.length, 2);
  const plain = await api('POST', '/api/profiles', { name: 'Plain' });
  assert.equal(plain.nodes.length, 0);
  assert.equal(plain.edges.length, 0);
});
