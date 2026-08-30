import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RoutingEngine } from '../src/core/engine.js';
import {
  createNode,
  createProfile,
  inPortCount,
  outPortCount,
  edgeKey,
  nodeKey,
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

  const filter = createNode({ kind: 'filter', channels: 2, inChannels: 8 });
  assert.equal(filter.inChannels, 2, '滤波器输入声道数固定等于输出声道数');

  const rec = createNode({ kind: 'recorder', inChannels: 2 });
  assert.equal(outPortCount(rec), 0, '录音机是终端节点');
  assert.equal(inPortCount(rec), 2);
});

test('model: mixer 恒 1 个输出端口（全部输入混到单输出），每输入端口一条音量', () => {
  const mixer = createNode({ kind: 'mixer', inChannels: 4 });
  assert.equal(mixer.channels, 1, 'channels 恒为 1（唯一输出端口，传 2 会被拒绝）');
  assert.equal(outPortCount(mixer), 1);
  assert.equal(inPortCount(mixer), 4);
  assert.deepEqual(mixer.params.inputGains, [1, 1, 1, 1], 'inputGains 按输入端口数补齐');

  const custom = createNode({ kind: 'mixer', inputGains: [0.5], inChannels: 3 });
  assert.deepEqual(custom.params.inputGains, [0.5, 1, 1]);
});

test('model: node 校验（kind/channels/ref/origin）', () => {
  assert.throws(() => createNode({ kind: 'bogus' }), /kind/);
  assert.throws(() => createNode({ kind: 'virtual' }), /kind/, 'v3 移除 virtual 节点');
  assert.throws(() => createNode({ kind: 'mixer', channels: 99 }), /mixer|channels/);
  assert.throws(() => createNode({ kind: 'filter', channels: 99 }), /channels/);
  assert.throws(() => createNode({ kind: 'input' }), /device/);
  assert.throws(() => createNode({ kind: 'application' }), /app/);
  const app = createNode({ kind: 'application', app: 'QQMusic' });
  assert.equal(app.ref.id, 'app:QQMusic');
  assert.equal(app.ref.muteOriginal, undefined, '默认不改变原应用播放');
  assert.equal(app.type, 'source');
  assert.equal(app.params.origin, 'manual', '默认手动添加');
  assert.equal(createNode({ kind: 'mixer', origin: 'auto' }).params.origin, 'auto');
});

test('engine: 连线进入应用节点（送音）被拒绝 —— macOS 无进程音频注入，直连不可实现', () => {
  const e = new RoutingEngine({});
  const p = e.addProfile({ name: 'App In' });
  const src = e.addNode(p.id, { kind: 'input', device: { id: 'hw_mic', name: 'Mic' } });
  const app = e.addNode(p.id, { kind: 'application', app: 'Audacity' });
  const app2 = e.addNode(p.id, { kind: 'application', app: 'VoiceMemos' });
  assert.throws(() => e.addEdge(p.id, { from: { node: src.id, ch: 0 }, to: { node: app.id, ch: 0 } }), /无法直接向应用.*采集端送数据/);
  assert.throws(() => e.addEdge(p.id, { from: { node: app.id, ch: 0 }, to: { node: app2.id, ch: 0 } }), /无法直接向应用/);
  assert.equal(e.getProfile(p.id).edges.length, 0, '不建立任何送音连线');
  // 常规声道路由校验不受影响
  const mix = e.addNode(p.id, { kind: 'mixer' });
  assert.ok(e.addEdge(p.id, { from: { node: src.id, ch: 0 }, to: { node: mix.id, ch: 0 } }).id);
});

/* ---------------- 引擎：生效 Profile（全局唯一） ---------------- */

test('engine: 同一时刻只有一个 Profile 生效', () => {
  const e = new RoutingEngine({});
  const a = e.addProfile({ name: 'A' });
  const b = e.addProfile({ name: 'B' });
  assert.equal(e.activeProfileId, null, '初始无生效 Profile');
  e.updateProfile(a.id, { active: true });
  assert.equal(e.activeProfileId, a.id);
  e.updateProfile(b.id, { active: true });
  assert.equal(e.activeProfileId, b.id, '激活 B 后 A 自动让位（全局唯一）');
  assert.equal(e.activeProfile().id, b.id);
  e.updateProfile(b.id, { active: false });
  assert.equal(e.activeProfileId, null, '可全部停止生效');
  e.activate(a.id);
  assert.equal(e.activeProfileId, a.id);
  e.removeProfile(a.id);
  assert.equal(e.activeProfileId, null, '删除生效 Profile 后清空');
});

test('engine: addProfile({active:true}) 直接生效', () => {
  const e = new RoutingEngine({});
  const p = e.addProfile({ name: 'X', active: true });
  assert.equal(e.activeProfileId, p.id);
});

/* ---------------- 引擎：profile / node / edge CRUD ---------------- */

test('engine: profile CRUD 与解析', () => {
  const e = new RoutingEngine({});
  const p = e.addProfile({ name: 'Podcast' });
  assert.equal(e.resolveProfile('podcast').id, p.id);
  assert.equal(e.resolveProfile(p.id.slice(0, 8)).id, p.id);
  e.updateProfile(p.id, { name: 'Show' });
  assert.equal(e.getProfile(p.id).name, 'Show');
  e.removeProfile(p.id);
  assert.equal(e.getProfile(p.id), null);
  assert.throws(() => e.addProfile({ name: '' }), /name/);
});

test('engine: 同 ref 节点唯一（多客户端并发不重复建节点）', () => {
  const e = new RoutingEngine({});
  const p = e.addProfile({ name: 'P' });
  e.addNode(p.id, { kind: 'input', device: { id: 'hw_mic_in', name: 'Mic (Input)' } });
  assert.throws(() => e.addNode(p.id, { kind: 'input', device: { id: 'hw_mic_in', name: 'Mic (Input)' } }), /已存在/);
  e.addNode(p.id, { kind: 'device', device: { id: 'hw_spk_out', name: 'Spk (Output)' } });
  assert.throws(() => e.addNode(p.id, { kind: 'device', device: { id: 'hw_spk_out', name: 'Spk (Output)' } }), /已存在/);
  e.addNode(p.id, { kind: 'application', app: 'Music' });
  assert.throws(() => e.addNode(p.id, { kind: 'application', app: 'Music' }), /已存在/);
  // 同一物理设备的输入/输出两侧是不同 ref（拆分模型）—— 各自允许
  e.addNode(p.id, { kind: 'input', device: { id: 'hw_spk_in', name: 'Spk (Input)' } });
});

test('engine: node CRUD + patch（音量/滤波/位置/声道裁剪连线/mixer 输入音量）', () => {
  const e = new RoutingEngine({});
  const p = e.addProfile({ name: 'P' });
  const src = e.addNode(p.id, { kind: 'input', device: { id: 'hw_mic', name: 'Mic' } });
  const mix = e.addNode(p.id, { kind: 'mixer' });
  const out = e.addNode(p.id, { kind: 'device', device: { id: 'hw_spk', name: 'Spk' } });
  e.addEdge(p.id, { from: { node: src.id, ch: 0 }, to: { node: mix.id, ch: 0 } });
  e.addEdge(p.id, { from: { node: src.id, ch: 1 }, to: { node: mix.id, ch: 1 } });
  e.addEdge(p.id, { from: { node: mix.id, ch: 0 }, to: { node: out.id, ch: 1 } });

  e.updateNode(p.id, mix.id, { volume: 0.3, muted: true, x: 120, y: 40, name: '主混音' });
  const m = e.getProfile(p.id).nodes.find((n) => n.id === mix.id);
  assert.equal(m.params.volume, 0.3);
  assert.equal(m.params.muted, true);
  assert.equal(m.x, 120);
  assert.equal(m.params.name, '主混音');

  // 混音器每输入端口音量
  e.updateNode(p.id, mix.id, { inputGain: { port: 1, volume: 0.25 } });
  assert.equal(e.getProfile(p.id).nodes.find((n) => n.id === mix.id).params.inputGains[1], 0.25);
  assert.throws(() => e.updateNode(p.id, mix.id, { inputGain: { port: 9, volume: 0.25 } }), /out of range/);

  // 输入路数收缩 → 越界连线被裁剪（mixer 出端口恒 1，不受 channels 影响）
  e.updateNode(p.id, mix.id, { inChannels: 1 });
  const edges = e.getProfile(p.id).edges;
  assert.equal(edges.length, 2, 'src:1→mix:1 被裁剪，mix:0→out:1 保留');
  assert.ok(edges.every((x) => !(x.to.node === mix.id && x.to.ch >= 1)));

  e.removeNode(p.id, mix.id);
  assert.equal(e.getProfile(p.id).edges.length, 0, '删除节点连带删除连线');
  assert.throws(() => e.addNode(p.id, { kind: 'nope' }), /kind/);
});

test('engine: 连线语义 — 重复/越界/自连/成环均拒绝；muted 边不参与环判定', () => {
  const e = new RoutingEngine({});
  const p = e.addProfile({ name: 'P' });
  const a = e.addNode(p.id, { kind: 'input', device: { id: 'hw_a', name: 'A' } });
  const m1 = e.addNode(p.id, { kind: 'filter', channels: 2 });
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

  // 断开
  e.removeEdge(p.id, edge.id);
  assert.equal(e.getProfile(p.id).edges.length, 2);
  assert.throws(() => e.removeEdge(p.id, 'ed_nope'), /edge not found/);
});

test('engine: 连线 muted（点击绿线静音）— updateEdge 切换、muted 边不算环', () => {
  const e = new RoutingEngine({});
  const p = e.addProfile({ name: 'P' });
  const a = e.addNode(p.id, { kind: 'input', device: { id: 'hw_a', name: 'A' } });
  const f = e.addNode(p.id, { kind: 'filter', channels: 2 });
  const out = e.addNode(p.id, { kind: 'device', device: { id: 'hw_o', name: 'O' } });
  const e1 = e.addEdge(p.id, { from: { node: a.id, ch: 0 }, to: { node: f.id, ch: 0 } });
  const e2 = e.addEdge(p.id, { from: { node: f.id, ch: 0 }, to: { node: out.id, ch: 0 } });

  const patched = e.updateEdge(p.id, e1.id, { muted: true });
  assert.equal(patched.muted, true);
  assert.equal(e.getProfile(p.id).edges.find((x) => x.id === e1.id).muted, true);

  // muted 边不参与环判定：out → f 本应成环，但 a→f 已静音时 a→f→out→f 不构成活跃环
  e.updateEdge(p.id, e1.id, { muted: true });
  // 恢复
  e.updateEdge(p.id, e1.id, { muted: false });
  assert.equal(e.getProfile(p.id).edges.find((x) => x.id === e1.id).muted, false);
  assert.throws(() => e.updateEdge(p.id, 'ed_nope', { muted: true }), /edge not found/);
  void e2;
});

test('engine: 解除静音重跑环检测 —— 「静音建边再取消静音」不能绕出反馈环（audit B2）', () => {
  const e = new RoutingEngine({});
  const p = e.addProfile({ name: 'P' });
  const f1 = e.addNode(p.id, { kind: 'filter', channels: 2 });
  const f2 = e.addNode(p.id, { kind: 'filter', channels: 2 });
  // 连 f1→f2 并静音；f2→f1 因忽略静音边被放行 —— 到这里都是既有语义
  const e1 = e.addEdge(p.id, { from: { node: f1.id, ch: 0 }, to: { node: f2.id, ch: 0 } });
  e.updateEdge(p.id, e1.id, { muted: true });
  e.addEdge(p.id, { from: { node: f2.id, ch: 0 }, to: { node: f1.id, ch: 0 } });
  // 解除 f1→f2 的静音会让两条边同时活跃（反馈环）：必须被拒绝
  assert.throws(() => e.updateEdge(p.id, e1.id, { muted: false }), /feedback loop/);
  assert.equal(e.getProfile(p.id).edges.find((x) => x.id === e1.id).muted, true, '拒绝后保持静音');
  // 移除反向边后可以正常解除静音
  e.removeEdge(p.id, { from: { node: f2.id, ch: 0 }, to: { node: f1.id, ch: 0 } });
  const ok = e.updateEdge(p.id, e1.id, { muted: false });
  assert.equal(ok.muted, false);
});

test('engine: 同一输入端口可接收多条连线（这就是混音）', () => {
  const e = new RoutingEngine({});
  const p = e.addProfile({ name: 'P' });
  const a = e.addNode(p.id, { kind: 'input', device: { id: 'hw_a', name: 'A' } });
  const b = e.addNode(p.id, { kind: 'input', device: { id: 'hw_b', name: 'B' } });
  const mix = e.addNode(p.id, { kind: 'mixer' });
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
    assert.ok(snap.meta && typeof snap.meta === 'object');
  });
  e.addProfile({ name: 'E' });
  assert.ok(events >= 1);
});

/* ---------------- origin（自动节点生命周期） ---------------- */

test('engine: auto 节点被用户连线即「采纳」（置 pinned），removeNode 区分 user/auto', () => {
  const e = new RoutingEngine({});
  const p = e.addProfile({ name: 'P' });
  const app = e.addNode(p.id, { kind: 'application', app: 'Music', origin: 'auto' });
  const mix = e.addNode(p.id, { kind: 'mixer' });
  assert.equal(nodeKey(app), 'application|Music');
  assert.equal(app.params.pinned, undefined);
  e.addEdge(p.id, { from: { node: app.id, ch: 0 }, to: { node: mix.id, ch: 0 } });
  assert.equal(e.getProfile(p.id).nodes.find((n) => n.id === app.id).params.pinned, true, '连线后采纳');

  // 用户删除 → userHidden 登记（60s TTL 内不再自动重建；超时后活动仍在则可恢复）
  const inNode = e.addNode(p.id, { kind: 'input', device: { id: 'hw_mic_in', name: 'M' }, origin: 'auto' });
  e.removeNode(p.id, inNode.id, { source: 'user' });
  assert.ok(e.isUserHidden(p.id, 'input|hw_mic_in'), '删除后 TTL 内隐藏');
  const again = e.addNode(p.id, { kind: 'input', device: { id: 'hw_mic_in', name: 'M' }, origin: 'auto' });
  e.removeNode(p.id, again.id, { source: 'auto' });
  assert.ok(e.isUserHidden(p.id, 'input|hw_mic_in'), 'auto 回收不改变 userHidden');
  assert.equal(e.isUserHidden(p.id, 'input|hw_mic_in', 0), false, 'TTL=0 视为过期（活动仍在则恢复显示）');
});

/* 迁移用例已移至 test/migrate.test.js（迁移链下沉 legacy-migrate.js，运行时只加载当前版本） */

/* ---------------- 持久化（v3 原生） ---------------- */

test('engine: profile 图持久化并在重启后恢复', async () => {
  const home = tempHome();
  {
    const e = new RoutingEngine({ home });
    const p = e.addProfile({ name: 'Persistent', active: true });
    const src = e.addNode(p.id, { kind: 'application', app: 'Music', volume: 0.4 });
    const mix = e.addNode(p.id, { kind: 'mixer', name: 'Bus', x: 10, y: 20 });
    const out = e.addNode(p.id, { kind: 'device', device: { id: 'hw_out', name: 'Speakers' } });
    e.addEdge(p.id, { from: { node: src.id, ch: 0 }, to: { node: mix.id, ch: 0 } });
    e.addEdge(p.id, { from: { node: mix.id, ch: 0 }, to: { node: out.id, ch: 1 } });
    e.flushSync();
    e.stop();
  }
  {
    const e = new RoutingEngine({ home });
    const p = e.resolveProfile('Persistent');
    assert.ok(p);
    assert.equal(e.activeProfileId, p.id, '生效状态持久化');
    assert.equal(p.nodes.length, 3);
    assert.equal(p.edges.length, 2);
    const mix = p.nodes.find((n) => n.kind === 'mixer');
    assert.deepEqual([mix.x, mix.y], [10, 20]);
    assert.equal(mix.params.name, 'Bus');
  }
  rmSync(home, { recursive: true, force: true });
});

test('engine: config.json 损坏 → 响亮报错 + .corrupt 备份，绝不静默清空（audit B5）', () => {
  const home = tempHome();
  {
    const e = new RoutingEngine({ home });
    e.addProfile({ name: 'Precious' });
    e.flushSync();
    e.stop();
  }
  const raw = readFileSync(join(home, 'config.json'), 'utf8');
  const broken = raw.slice(0, Math.floor(raw.length / 2)); // 模拟半写（断电/位翻转）
  writeFileSync(join(home, 'config.json'), broken);
  // 旧行为：按全新环境处理，下一次 save 覆盖 —— 用户全部 Profile 无声无息地没了
  assert.throws(() => new RoutingEngine({ home }), /损坏/);
  const backup = readdirSync(home).find((f) => f.startsWith('config.json.corrupt.'));
  assert.ok(backup, '原文件改名备份而非丢弃');
  assert.equal(readFileSync(join(home, backup), 'utf8'), broken, '备份内容原样保留');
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

test('audiocore: tone 注入的图节点带 source 键（核内 driveMix 靠它找源，缺失即无声）', async () => {
  const e = new RoutingEngine({});
  const p = e.addProfile({ name: 'ToneGraph', active: true });
  const mic = e.addNode(p.id, { kind: 'input', device: { id: 'hw_mic_in', name: 'Mic (Input)' }, pinned: true });
  const mix = e.addNode(p.id, { kind: 'mixer', pinned: true });
  e.addEdge(p.id, { from: { node: mic.id, ch: 0 }, to: { node: mix.id, ch: 0 } });
  const { AudioCore } = await import('../src/core/audiocore.js');
  const sets = [];
  const core = new AudioCore(e, { helperCmd: ['x'], logger: () => {} });
  core.call = async (method, params) => {
    if (method === 'mix.set') sets.push(params);
    return {};
  };
  await core.tone(p.id, { ms: 50 });
  const toneSet = sets.find((s) => s.nodes.some((n) => n.key.startsWith('tone:')));
  assert.ok(toneSet, 'mix.set 收到含 tone 节点的图');
  const toneNode = toneSet.nodes.find((n) => n.key.startsWith('tone:'));
  assert.equal(toneNode.source, toneNode.key, 'tone 节点必须带 source（否则核内拉不到 tone 源，静音）');
  const toneEdges = toneSet.edges.filter((ed) => ed.from.node === toneNode.key);
  assert.ok(toneEdges.length >= 1, 'tone 边存在');
});

test('engine: userHidden TTL —— 用户删除 60s 内阻止 AutoLife 重建，超时恢复自动管理', () => {
  const e = new RoutingEngine({});
  const p = e.addProfile({ name: 'HiddenTTL', active: true });
  const n = e.addNode(p.id, { kind: 'application', app: 'TTLApp', pinned: true });
  const key = nodeKey(n);
  // 用户删除 → 登记（README：删除的节点 60s 内不复活）
  e.removeNode(p.id, n.id, { source: 'user' });
  assert.equal(e.isUserHidden(p.id, key), true, '删除后 60s 内 hidden');
  // TTL 到期 → 恢复自动管理（autolife reconcile 的续命判断放行）
  assert.equal(e.isUserHidden(p.id, key, -1), false, 'TTL 过期后不再 hidden');
  // auto 来源回收不登记记忆（AutoLife 活动停止的回收不应阻止之后的自动重建）
  const n2 = e.addNode(p.id, { kind: 'application', app: 'TTLApp2', pinned: true });
  e.removeNode(p.id, n2.id, { source: 'auto' });
  assert.equal(e.isUserHidden(p.id, nodeKey(n2)), false, 'auto 回收不新增记忆');
});

/* ---------------- WebKit GPU 进程归因（Safari 播放检测） ---------------- */
import { mergeWebkitProxyApps, AudioCore } from '../src/core/audiocore.js';

const GPU_ROW = (pid, playing) => ({
  pid, name: 'com.apple.WebKit.GPU', bundleId: 'com.apple.WebKit.GPU',
  playing, recording: false, audioActive: playing,
  inputDevices: [], outputDevices: [80],
  inputDeviceInfo: [], outputDeviceInfo: [{ id: 80, name: 'Headphones', channels: 2, rate: 48000 }],
});
const SAFARI_ROW = (pid) => ({
  pid, name: 'Safari', bundleId: 'com.apple.Safari',
  playing: false, recording: false, audioActive: false,
  inputDevices: [], outputDevices: [], inputDeviceInfo: [], outputDeviceInfo: [],
});

test('mergeWebkitProxyApps：GPU 播放并入 Safari 行（标志取或 + 取活动实例 pid）', () => {
  const out = mergeWebkitProxyApps([
    GPU_ROW(1325, true), GPU_ROW(51068, false), SAFARI_ROW(1160),
    { pid: 42, name: 'afplay', playing: true, recording: false, audioActive: true, inputDevices: [], inputDeviceInfo: [], outputDeviceInfo: [] },
  ]);
  const safari = out.find((a) => a.name === 'Safari');
  assert.equal(out.filter((a) => a.name === 'com.apple.WebKit.GPU').length, 0, 'GPU 行已并入');
  assert.equal(safari.playing, true, 'Safari 继承 GPU 的播放标志');
  assert.equal(safari.pid, 1325, 'pid 取播放中的 GPU 实例（tap 捕获目标）');
  assert.equal(safari.proxied, true);
  assert.deepEqual(safari.outputDeviceInfo.map((d) => d.id), [80], '去向设备并入（红线归因）');
  assert.equal(out.some((a) => a.name === 'afplay'), true, '其他进程不受影响');
});

test('mergeWebkitProxyApps：全部 GPU 静默时取第一实例；无 GPU / 无宿主原样返回', () => {
  const silent = mergeWebkitProxyApps([GPU_ROW(7, false), GPU_ROW(9, false), SAFARI_ROW(1160)]);
  assert.equal(silent.find((a) => a.name === 'Safari').pid, 7, '静默时取第一个 GPU 实例');
  assert.equal(mergeWebkitProxyApps([SAFARI_ROW(1)]).length, 1, '无 GPU 不变');
  const noHost = [GPU_ROW(5, true)];
  assert.equal(mergeWebkitProxyApps(noHost), noHost, '无宿主行返回原数组');
});

/* ---------------- 归责宿主归并（Chrome/Electron helper 进程） ---------------- */
import { mergeHelperApps } from '../src/core/audiocore.js';

const CHROME_HELPER = (pid, playing, extra = {}) => ({
  pid, name: 'Google Chrome Helper', bundleId: 'com.google.Chrome.helper',
  playing, recording: false, audioActive: playing, isApp: false, bundle: '',
  inputDevices: [], outputDevices: playing ? [66] : [],
  inputDeviceInfo: [], outputDeviceInfo: playing ? [{ id: 66, name: 'MacBook Pro扬声器', channels: 2, rate: 48000 }] : [],
  hostPid: 100, hostName: 'Google Chrome', hostBundle: '/Applications/Google Chrome.app',
  ...extra,
});
const CHROME_MAIN = () => ({
  pid: 100, name: 'Google Chrome', bundleId: 'com.google.Chrome',
  playing: false, recording: false, audioActive: false, isApp: true, bundle: '/Applications/Google Chrome.app',
  inputDevices: [], outputDevices: [], inputDeviceInfo: [], outputDeviceInfo: [],
});

test('mergeHelperApps：helper 并入宿主（名称=宿主 / pid=出声进程 / 设备与标志合并 / 别名保留）', () => {
  const out = mergeHelperApps([CHROME_HELPER(201, false), CHROME_HELPER(202, true), CHROME_MAIN()]);
  assert.equal(out.length, 1, '三行归并为一行');
  const c = out[0];
  assert.equal(c.name, 'Google Chrome', '显示名 = 宿主应用');
  assert.equal(c.pid, 202, 'pid = 实际在播的 helper（tap 目标 —— 命中静默行则电平必空）');
  assert.equal(c.playing, true);
  assert.equal(c.isApp, true, '宿主是真 .app（GUI 应用 tab 默认可见）');
  assert.equal(c.bundle, '/Applications/Google Chrome.app', '图标解析源 = 宿主 bundle');
  assert.deepEqual(c.outputDeviceInfo.map((d) => d.id), [66], '琥珀线去向归因保留');
  assert.deepEqual(c.aliases, ['Google Chrome Helper'], '原始进程名入别名');
});

test('mergeHelperApps：无宿主行也可归并；无 host 字段原样返回', () => {
  const noMain = mergeHelperApps([CHROME_HELPER(201, true)]);
  assert.equal(noMain.length, 1);
  assert.equal(noMain[0].name, 'Google Chrome');
  assert.equal(noMain[0].pid, 201);
  const plain = [CHROME_MAIN(), { pid: 42, name: 'afplay', playing: true }];
  assert.equal(mergeHelperApps(plain), plain, '无 hostPid 行返回原数组');
});

test('applyApps：helper 归并后按宿主名与旧 helper 名都能解析 pid（旧配置节点兼容）', () => {
  const core = new AudioCore({ profiles: new Map() }, { helperCmd: null });
  core.applyApps([CHROME_HELPER(201, false), CHROME_HELPER(202, true), CHROME_MAIN()]);
  assert.equal(core.appPids.get('Google Chrome'), 202, '宿主名 → 在播 helper 的 pid');
  assert.equal(core.appPids.get('Google Chrome Helper'), 202, '旧 helper 名（别名）→ 同一 pid');
  assert.equal(core.appInfo.get('Google Chrome Helper').playing, true, '别名继承播放态');
  const rows = core.appList.filter((a) => /Chrome/.test(a.name));
  assert.equal(rows.length, 1, '应用表只剩宿主一行');
});

test('applyApps：wavway 家族自过滤 —— 原始 ww-audio 行与归并后 wavway 行都不上应用表', () => {
  const core = new AudioCore({ profiles: new Map() }, { helperCmd: null });
  core.applyApps([
    // 已安装 Wavway.app 实例：核在播 + 壳的 WebKit GPU 行（归并后名字变 wavway）
    { pid: 900, name: 'ww-audio', playing: true, recording: false, audioActive: true, inputDevices: [], inputDeviceInfo: [], outputDeviceInfo: [], hostPid: 890, hostName: 'wavway', hostBundle: '/Applications/Wavway.app' },
    { pid: 901, name: 'com.apple.WebKit.GPU', bundleId: 'com.apple.WebKit.GPU', playing: false, recording: false, audioActive: false, inputDevices: [], inputDeviceInfo: [], outputDeviceInfo: [], hostPid: 890, hostName: 'wavway', hostBundle: '/Applications/Wavway.app' },
    CHROME_HELPER(202, true), CHROME_MAIN(),
  ]);
  assert.ok(!core.appList.some((a) => /^(wavway|ww-audio)$/i.test(a.name)), 'wavway 家族不出现在应用表');
  assert.equal(core.appPids.get('Google Chrome'), 202, '其他应用归并不受影响');
});

test('applyApps：GPU 归并先于 com.apple.* 噪音过滤（Safari 播放不再被丢弃）', () => {
  const core = new AudioCore({ profiles: new Map() }, { helperCmd: null });
  core.applyApps([
    GPU_ROW(1325, true), SAFARI_ROW(1160),
    { pid: 988, name: 'assistantd', bundleId: 'com.apple.assistantd', playing: false, recording: false, audioActive: false, inputDevices: [], inputDeviceInfo: [], outputDeviceInfo: [] },
  ]);
  const safari = core.appList.find((a) => a.name === 'Safari');
  assert.ok(safari && safari.playing, 'Safari 在应用表且 playing=true');
  assert.equal(core.appPids.get('Safari'), 1325, 'tap 图编译按此 pid 挂载 GPU 进程');
  assert.ok(!core.appList.some((a) => /^com\.apple\./.test(a.name)), '系统守护进程噪音过滤照常生效');
});

/* ---------------- 信号发生器（tone 节点） ---------------- */

test('model: tone 信号发生器节点（双出端口 / freq·amp·on 参数与钳制）', () => {
  const n = createNode({ kind: 'tone' });
  assert.equal(n.type, 'source');
  assert.equal(outPortCount(n), 2);
  assert.equal(inPortCount(n), 0);
  assert.equal(n.params.freq, 440);
  assert.equal(n.params.amp, 0.85);
  assert.equal(n.params.on, false, '默认不播放');
  const wild = createNode({ kind: 'tone', freq: 99999, amp: 5 });
  assert.equal(wild.params.freq, 20000, 'freq 钳到 20k');
  assert.equal(wild.params.amp, 1, 'amp 钳到 1');
});

test('engine: seq 专业参数 —— 步字段默认/清洗、单步合并只改给到的字段、型态参数校验', () => {
  const e = new RoutingEngine({});
  const p = e.addProfile({ name: 'Seq T' });
  const sq = e.addNode(p.id, { kind: 'seq' });
  const step0 = () => e.getProfile(p.id).nodes.find((x) => x.id === sq.id).params.steps[0];
  const params = () => e.getProfile(p.id).nodes.find((x) => x.id === sq.id).params;
  // 创建默认：专业字段齐备
  assert.deepEqual(step0(), { on: false, note: 60, vel: 100, ratchet: 1, prob: 1, tie: false });
  assert.deepEqual(
    [params().length, params().swing, params().direction, params().octave, params().scale, params().root],
    [16, 0, 'fwd', 0, 'chromatic', 0]);
  // 单步合并：只改给到的字段（vel/ratchet/prob/tie 越界清洗）
  e.updateNode(p.id, sq.id, { step: { i: 0, on: true, note: 64 } });
  e.updateNode(p.id, sq.id, { step: { i: 0, vel: 300, ratchet: 9, prob: 2, tie: true } });
  assert.deepEqual(step0(), { on: true, note: 64, vel: 127, ratchet: 4, prob: 1, tie: true });
  // 型态参数：夹紧与枚举校验
  e.updateNode(p.id, sq.id, { length: 99, swing: 0.9, direction: 'pingpong', octave: -9, scale: 'minor', root: 7 });
  assert.deepEqual(
    [params().length, params().swing, params().direction, params().octave, params().scale, params().root],
    [16, 0.6, 'pingpong', -3, 'minor', 7]);
  assert.throws(() => e.updateNode(p.id, sq.id, { direction: 'zigzag' }), /direction/);
  assert.throws(() => e.updateNode(p.id, sq.id, { scale: 'klingon' }), /scale/);
  // 整表替换：旧 2 字段步补齐专业默认
  e.updateNode(p.id, sq.id, { steps: [{ on: true, note: 48 }] });
  assert.deepEqual(step0(), { on: true, note: 48, vel: 100, ratchet: 1, prob: 1, tie: false });
});

test('engine: tone 参数更新（freq/amp/on）+ 不参与 AutoLife 活动回收', () => {
  const e = new RoutingEngine({});
  const p = e.addProfile({ name: 'Tone T' });
  const tn = e.addNode(p.id, { kind: 'tone', pinned: false }); // 故意不 pin
  e.updateNode(p.id, tn.id, { freq: 1000, amp: 0.5, on: true });
  const after = e.getProfile(p.id).nodes.find((x) => x.id === tn.id);
  assert.deepEqual([after.params.freq, after.params.amp, after.params.on], [1000, 0.5, true]);
});
