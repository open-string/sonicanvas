import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RoutingEngine } from '../src/core/engine.js';
import {
  createNode,
  createProfile,
  inPortCount,
  outPortCount,
  migrateDevice,
  edgeKey,
} from '../src/core/model.js';

function tempHome() {
  return mkdtempSync(join(tmpdir(), 'wavway-test-'));
}

/* ---------------- 模型：节点与端口 ---------------- */

test('model: 端口数量 = 声道数（源只有出，输出只有入，处理有入有出）', () => {
  const src = createNode({ kind: 'input', device: { id: 'hw_mic', name: 'Mic' }, channels: 4 });
  assert.equal(outPortCount(src), 4);
  assert.equal(inPortCount(src), 0);

  const app = createNode({ kind: 'application', app: 'QQMusic' });
  assert.equal(inPortCount(app), 2, '应用节点常驻输入端口（送音给录音中的应用）');
  assert.equal(outPortCount(app), 2);

  const out = createNode({ kind: 'device', device: { id: 'hw_spk', name: 'Spk' }, channels: 6 });
  assert.equal(inPortCount(out), 6);
  assert.equal(outPortCount(out), 0);

  const mixer = createNode({ kind: 'mixer', channels: 2, inChannels: 4 });
  assert.equal(outPortCount(mixer), 2);
  assert.equal(inPortCount(mixer), 4);

  const rec = createNode({ kind: 'recorder', inChannels: 2 });
  assert.equal(outPortCount(rec), 0, '录音机是终端节点');
  assert.equal(inPortCount(rec), 2);

  const filter = createNode({ kind: 'filter', channels: 2, inChannels: 8 });
  assert.equal(filter.inChannels, 2, '滤波器输入声道数固定等于输出声道数');
});

test('engine: 连线可进入应用节点（送音），声道路由校验正常', () => {
  const e = new RoutingEngine({});
  const p = e.addProfile({ name: 'App In' });
  const src = e.addNode(p.id, { kind: 'input', device: { id: 'hw_mic', name: 'Mic' } });
  const app = e.addNode(p.id, { kind: 'application', app: 'Audacity' });
  const edge = e.addEdge(p.id, { from: { node: src.id, ch: 0 }, to: { node: app.id, ch: 0 } });
  assert.ok(edge.id);
  assert.throws(() => e.addEdge(p.id, { from: { node: src.id, ch: 1 }, to: { node: app.id, ch: 2 } }), /端口越界/);
});

test('model: node 校验（kind/channels/ref）', () => {
  assert.throws(() => createNode({ kind: 'bogus' }), /kind/);
  assert.throws(() => createNode({ kind: 'mixer', channels: 99 }), /channels/);
  assert.throws(() => createNode({ kind: 'input' }), /device/);
  assert.throws(() => createNode({ kind: 'application' }), /app/);
  const app = createNode({ kind: 'application', app: 'QQMusic' });
  assert.equal(app.ref.id, 'app:QQMusic');
  assert.equal(app.ref.muteOriginal, undefined, '默认不改变原应用播放');
  assert.equal(app.type, 'source');
});

/* ---------------- 引擎：profile / node / edge CRUD ---------------- */

test('engine: profile CRUD 与解析', () => {
  const e = new RoutingEngine({});
  const p = e.addProfile({ name: 'Podcast' });
  assert.equal(e.resolveProfile('podcast').id, p.id);
  assert.equal(e.resolveProfile(p.id.slice(0, 8)).id, p.id);
  e.updateProfile(p.id, { name: 'Show', enabled: false });
  assert.equal(e.getProfile(p.id).name, 'Show');
  assert.equal(e.getProfile(p.id).enabled, false);
  e.removeProfile(p.id);
  assert.equal(e.getProfile(p.id), null);
  assert.throws(() => e.addProfile({ name: '' }), /name/);
});

test('engine: node CRUD + patch（音量/滤波/位置/声道裁剪连线）', () => {
  const e = new RoutingEngine({});
  const p = e.addProfile({ name: 'P' });
  const src = e.addNode(p.id, { kind: 'input', device: { id: 'hw_mic', name: 'Mic' } });
  const mix = e.addNode(p.id, { kind: 'mixer', channels: 2 });
  const out = e.addNode(p.id, { kind: 'device', device: { id: 'hw_spk', name: 'Spk' } });
  e.addEdge(p.id, { from: { node: src.id, ch: 0 }, to: { node: mix.id, ch: 0 } });
  e.addEdge(p.id, { from: { node: mix.id, ch: 1 }, to: { node: out.id, ch: 1 } });

  e.updateNode(p.id, mix.id, { volume: 0.3, muted: true, x: 120, y: 40, name: '主混音' });
  const m = e.getProfile(p.id).nodes.find((n) => n.id === mix.id);
  assert.equal(m.params.volume, 0.3);
  assert.equal(m.params.muted, true);
  assert.equal(m.x, 120);
  assert.equal(m.params.name, '主混音');

  // 声道数收缩 → 越界连线被裁剪
  e.updateNode(p.id, mix.id, { channels: 1, inChannels: 1 });
  const edges = e.getProfile(p.id).edges;
  assert.equal(edges.length, 1, '越界连线已裁剪');
  assert.equal(edges[0].to.ch, 0);

  e.removeNode(p.id, mix.id);
  assert.equal(e.getProfile(p.id).edges.length, 0, '删除节点连带删除连线');
  assert.throws(() => e.addNode(p.id, { kind: 'nope' }), /kind/);
});

test('engine: 连线语义 — 重复/越界/自连/成环均拒绝', () => {
  const e = new RoutingEngine({});
  const p = e.addProfile({ name: 'P' });
  const a = e.addNode(p.id, { kind: 'input', device: { id: 'hw_a', name: 'A' } });
  const m1 = e.addNode(p.id, { kind: 'mixer', channels: 2 });
  const m2 = e.addNode(p.id, { kind: 'filter', channels: 2 });
  const out = e.addNode(p.id, { kind: 'device', device: { id: 'hw_o', name: 'O' } });

  const edge = e.addEdge(p.id, { from: { node: a.id, ch: 0 }, to: { node: m1.id, ch: 0 } });
  assert.throws(() => e.addEdge(p.id, { from: { node: a.id, ch: 0 }, to: { node: m1.id, ch: 0 } }), /已存在/);
  assert.throws(() => e.addEdge(p.id, { from: { node: a.id, ch: 5 }, to: { node: m1.id, ch: 0 } }), /端口越界/);
  assert.throws(() => e.addEdge(p.id, { from: { node: a.id, ch: 0 }, to: { node: a.id, ch: 0 } }), /itself/);
  assert.throws(() => e.addEdge(p.id, { from: { node: out.id, ch: 0 }, to: { node: m1.id, ch: 0 } }), /没有输出端口/);

  e.addEdge(p.id, { from: { node: m1.id, ch: 0 }, to: { node: m2.id, ch: 0 } });
  e.addEdge(p.id, { from: { node: m2.id, ch: 0 }, to: { node: out.id, ch: 0 } });
  // a → m1 → m2 → out 已成链，反向连线成环
  assert.throws(() => e.addEdge(p.id, { from: { node: m2.id, ch: 1 }, to: { node: m1.id, ch: 1 } }), /feedback loop/);
  assert.throws(() => e.addEdge(p.id, { from: { node: out.id, ch: 0 }, to: { node: m1.id, ch: 0 } }), /没有输出端口|没有输入端口|self/);

  // 断开
  e.removeEdge(p.id, edge.id);
  assert.equal(e.getProfile(p.id).edges.length, 2);
  assert.throws(() => e.removeEdge(p.id, 'ed_nope'), /edge not found/);
});

test('engine: 同一输入端口可接收多条连线（这就是混音）', () => {
  const e = new RoutingEngine({});
  const p = e.addProfile({ name: 'P' });
  const a = e.addNode(p.id, { kind: 'input', device: { id: 'hw_a', name: 'A' } });
  const b = e.addNode(p.id, { kind: 'input', device: { id: 'hw_b', name: 'B' } });
  const mix = e.addNode(p.id, { kind: 'mixer', channels: 2 });
  const e1 = e.addEdge(p.id, { from: { node: a.id, ch: 0 }, to: { node: mix.id, ch: 0 } });
  const e2 = e.addEdge(p.id, { from: { node: b.id, ch: 0 }, to: { node: mix.id, ch: 0 } });
  assert.equal(edgeKey(e1) !== edgeKey(e2), true);
  assert.equal(e.getProfile(p.id).edges.length, 2);
});

test('engine: 变更事件与快照', () => {
  const e = new RoutingEngine({});
  let events = 0;
  e.on('profiles', (snap) => {
    events++;
    assert.ok(Array.isArray(snap.profiles));
  });
  e.addProfile({ name: 'E' });
  assert.ok(events >= 1);
});

/* ---------------- v1 迁移 ---------------- */

test('migration: v1 device（channelMap/monitor）→ v2 profile 图', () => {
  const legacy = {
    id: 'vd_legacy',
    name: 'Legacy Mix',
    channels: 2,
    enabled: true,
    sources: [
      { id: 'src_mic', kind: 'input', ref: { id: 'hw_mic', name: 'Mic' }, channels: 2, volume: 0.5, muted: false, mono: false, passThru: true, channelMap: [1, -1] },
      { id: 'src_app', kind: 'application', ref: { id: 'app:Music', name: 'Music', muteOriginal: true }, channels: 2, volume: 1, muted: false, mono: false, passThru: true },
      { id: 'src_vd', kind: 'virtual-device', ref: { id: 'vd_x', name: 'Other' }, channels: 2, volume: 1, muted: false, mono: false, passThru: true },
    ],
    outputs: [{ id: 'out_1', ref: { id: 'hw_spk', name: 'Speakers' }, volume: 0.8, muted: false }],
    monitor: { deviceId: 'hw_hp', volume: 0.6, muted: false },
  };
  const p = migrateDevice(legacy);
  assert.equal(p.id, 'vd_legacy', 'profile id 保持稳定');
  const mixers = p.nodes.filter((n) => n.kind === 'mixer');
  assert.equal(mixers.length, 1);
  const inputs = p.nodes.filter((n) => n.kind === 'input');
  const apps = p.nodes.filter((n) => n.kind === 'application');
  const devices = p.nodes.filter((n) => n.kind === 'device');
  assert.equal(inputs.length, 1);
  assert.equal(apps.length, 1);
  assert.equal(apps[0].ref.muteOriginal, true);
  assert.equal(devices.length, 2, '输出 + 监听各一个输出节点');
  assert.equal(p.nodes.filter((n) => n.kind === 'virtual-device').length, 0, '旧 virtual-device 源被丢弃');

  // channelMap [1,-1]: src ch0 → mixer in1，src ch1 断开
  const micEdges = p.edges.filter((e2) => e2.from.node === inputs[0].id);
  assert.equal(micEdges.length, 1);
  assert.equal(micEdges[0].to.node, mixers[0].id);
  assert.equal(micEdges[0].to.ch, 1);
  // mixer → 两个输出节点按声道直连
  assert.equal(p.edges.filter((e2) => e2.from.node === mixers[0].id).length, 4);
});

test('engine: v1 config.json 加载时自动迁移并持久化为 v2', () => {
  const home = tempHome();
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify({
      version: 1,
      devices: [{ id: 'vd_old', name: 'Old', channels: 2, sources: [], outputs: [], monitor: { deviceId: null } }],
      meta: { systemAudioActive: false },
    })
  );
  const e = new RoutingEngine({ home });
  assert.ok(e.resolveProfile('Old'), 'v1 设备迁移为 profile');
  assert.equal(e.snapshot().version, 2);
  e.flushSync();
  const saved = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
  assert.equal(saved.version, 2);
  assert.ok(Array.isArray(saved.profiles));
  rmSync(home, { recursive: true, force: true });
});

/* ---------------- 持久化（v2 原生） ---------------- */

test('engine: profile 图持久化并在重启后恢复', async () => {
  const home = tempHome();
  {
    const e = new RoutingEngine({ home });
    const p = e.addProfile({ name: 'Persistent' });
    const src = e.addNode(p.id, { kind: 'application', app: 'Music', volume: 0.4 });
    const mix = e.addNode(p.id, { kind: 'mixer', channels: 4, name: 'Bus', x: 10, y: 20 });
    const out = e.addNode(p.id, { kind: 'device', device: { id: 'hw_out', name: 'Speakers' } });
    e.addEdge(p.id, { from: { node: src.id, ch: 0 }, to: { node: mix.id, ch: 0 } });
    e.addEdge(p.id, { from: { node: mix.id, ch: 1 }, to: { node: out.id, ch: 1 } });
    e.updateProfile(p.id, { enabled: false });
    e.flushSync();
    e.stop();
  }
  {
    const e = new RoutingEngine({ home });
    const p = e.resolveProfile('Persistent');
    assert.ok(p);
    assert.equal(p.enabled, false);
    assert.equal(p.nodes.length, 3);
    assert.equal(p.edges.length, 2);
    const mix = p.nodes.find((n) => n.kind === 'mixer');
    assert.deepEqual([mix.x, mix.y], [10, 20]);
    assert.equal(mix.params.name, 'Bus');
  }
  rmSync(home, { recursive: true, force: true });
});

test('engine: 纯控制面 — 无音频方法（DSP 全在 Swift 核）', () => {
  const e = new RoutingEngine({});
  assert.equal(typeof e.tick, 'undefined');
  assert.equal(typeof e.inject, 'undefined');
  assert.deepEqual(e.levelsSnapshot(), {});
});

test('engine: pinned 标记 — 手动添加的节点不会被自动隐藏逻辑接管', () => {
  const e = new RoutingEngine({});
  const p = e.addProfile({ name: 'Pinned' });
  const pinned = e.addNode(p.id, { kind: 'input', device: { id: 'hw_mic_in', name: 'Mic (Input)' }, pinned: true });
  assert.equal(pinned.params.pinned, true, 'createNode 接受 pinned 并持久化到 params');
  const later = e.addNode(p.id, { kind: 'mixer', name: 'M' });
  e.updateNode(p.id, later.id, { pinned: true });
  assert.equal(e.resolveProfile(p.id).nodes.find((n) => n.id === later.id).params.pinned, true, 'updateNode 可补设 pinned');
  e.updateNode(p.id, pinned.id, { pinned: false });
  assert.equal(e.resolveProfile(p.id).nodes.find((n) => n.id === pinned.id).params.pinned, false, '可取消 pinned');
});
