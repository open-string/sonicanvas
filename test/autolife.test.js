import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/api/server.js';
import { AutoLife } from '../src/core/autolife.js';

/* 自动节点生命周期（服务端 AutoLife 裁决）：
 * fake 核的固定状态 —— FakeMusic 播放中（→ 默认输出 Fake Speakers）、
 * FakeCall 录音中（来源 Fake Mic）。 */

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

const waitFor = async (fn, ms = 8000) => {
  const t0 = Date.now();
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() - t0 > ms) return null;
    await new Promise((r) => setTimeout(r, 250));
  }
};

before(async () => {
  home = mkdtempSync(join(tmpdir(), 'sonicanvas-life-'));
  const wrapper = join(home, 'fake-helper.sh');
  writeFileSync(wrapper, `#!/bin/sh\nexec ${process.execPath} ${join(HERE, 'fixtures', 'fake-audio-helper.mjs')} "$@"\n`, { mode: 0o755 });
  process.env.SONICANVAS_AUDIO_HELPER = wrapper;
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

const nodeOf = (p, pred) => p.nodes.find(pred);

test('_runningInputs：auto 节点自身的计量 capture 不再把设备从 desired 排除（闪烁回归）', () => {
  // 场景：内置麦克风被系统侧持续持有（runningInput=true）。AutoLife 加节点 → 核为该
  // 节点开计量 capture（key=节点id）→ 修复前该 capture 被当成用户占用 → 节点被回收
  // → capture 停 → 设备仍运行 → 再加 → 无限闪烁（实测 MacBook 内置麦克风）。
  const profiles = new Map([
    ['p1', { nodes: [{ id: 'nd_auto', kind: 'input', params: { pinned: false, origin: 'auto' } }] }],
  ]);
  const al = new AutoLife(
    { profiles },
    {
      coreSources: new Map([['nd_auto', { method: 'capture.start', params: { key: 'nd_auto', hwId: 188 } }]]),
      devices: [{ id: 188, name: 'MacBook Pro Microphone', inputs: 1, outputs: 0, runningInput: true }],
    },
  );
  assert.deepEqual(al._runningInputs().map((x) => x.id), ['hw_macbook_pro_microphone_in']);
  // 对照：用户路由的 capture（key 不是任何 auto 节点 id）仍把设备排除 —— 不回退原语义
  al.core.coreSources.set('cli-capture', { method: 'capture.start', params: { key: 'cli-capture', hwId: 188 } });
  assert.deepEqual(al._runningInputs().map((x) => x.id), []);
});

test('生效 Profile 自动出现：播放应用 + 默认输出 + 录音应用 + 录音来源声卡', async () => {
  const p = await api('POST', '/api/profiles', { name: 'Life', active: true });
  const got = await waitFor(async () => {
    const cur = (await api('GET', '/api/profiles')).profiles.find((x) => x.id === p.id);
    return nodeOf(cur, (n) => n.kind === 'application' && n.ref.name === 'FakeMusic') &&
      nodeOf(cur, (n) => n.kind === 'application' && n.ref.name === 'FakeCall') &&
      nodeOf(cur, (n) => n.kind === 'input' && n.ref.id === 'hw_fake_mic_in') &&
      nodeOf(cur, (n) => n.kind === 'device' && n.ref.id === 'hw_fake_speakers_out')
      ? cur : null;
  });
  assert.ok(got, '四类自动节点都上画布');
  const app = nodeOf(got, (n) => n.kind === 'application' && n.ref.name === 'FakeMusic');
  assert.equal(app.params.origin, 'auto', 'origin=auto（虚线边框 / 活动停止自动移除）');
  assert.equal(app.params.pinned, undefined);
});

test('未生效 Profile 不受自动生命周期管理', async () => {
  const p = await api('POST', '/api/profiles', { name: 'Idle' });
  await new Promise((r) => setTimeout(r, 1200));
  const cur = (await api('GET', '/api/profiles')).profiles.find((x) => x.id === p.id);
  assert.equal(cur.nodes.length, 0, '未生效 → 不自动添加节点');
});

test('用户连线即「采纳」：auto 节点置 pinned，停止活动后不被回收', async () => {
  const snap = await waitFor(async () => {
    const cur = (await api('GET', '/api/profiles')).profiles.find((x) => x.name === 'Life');
    return nodeOf(cur, (n) => n.kind === 'application' && n.ref.name === 'FakeMusic') ? cur : null;
  });
  const app = nodeOf(snap, (n) => n.kind === 'application' && n.ref.name === 'FakeMusic');
  const mix = await api('POST', `/api/profiles/${snap.id}/nodes`, { kind: 'mixer', name: 'M' });
  await api('POST', `/api/profiles/${snap.id}/edges`, { from: { node: app.id, ch: 0 }, to: { node: mix.id, ch: 0 } });
  const adopted = await waitFor(async () => {
    const cur = (await api('GET', '/api/profiles')).profiles.find((x) => x.id === snap.id);
    return nodeOf(cur, (n) => n.id === app.id)?.params.pinned ? cur : null;
  });
  assert.ok(adopted, '连线后 auto 节点置 pinned（永不自动移除）');
});

test('停止生效 → 正在被使用的节点保留（不消失）；再次激活无需重建', async () => {
  const p = (await api('GET', '/api/profiles')).profiles.find((x) => x.name === 'Life');
  await api('PATCH', `/api/profiles/${p.id}`, { active: false });
  await new Promise((r) => setTimeout(r, 1500)); // 超过一轮 reconcile
  const cur = (await api('GET', '/api/profiles')).profiles.find((x) => x.id === p.id);
  // fake 核固定活动：FakeCall 录音（来源 Fake Mic）、FakeMusic 播放（默认输出 Fake Speakers）
  assert.ok(nodeOf(cur, (n) => n.kind === 'input' && n.ref.id === 'hw_fake_mic_in'), '录音来源声卡保留（正在被使用）');
  assert.ok(nodeOf(cur, (n) => n.kind === 'device' && n.ref.id === 'hw_fake_speakers_out'), '默认输出设备保留（正在被使用）');
  assert.ok(nodeOf(cur, (n) => n.kind === 'mixer'), '手动节点保留');
  const adoptedApp = cur.nodes.find((n) => n.kind === 'application');
  assert.ok(adoptedApp?.params.pinned, '采纳的应用节点保留');

  await api('PATCH', `/api/profiles/${p.id}`, { active: true });
  await new Promise((r) => setTimeout(r, 1200));
  const cur2 = (await api('GET', '/api/profiles')).profiles.find((x) => x.id === p.id);
  assert.ok(nodeOf(cur2, (n) => n.kind === 'input' && n.ref.id === 'hw_fake_mic_in'), '再次激活后节点仍在（从未消失）');
});

test('用户删除的 auto 节点本会话不再自动重建', async () => {
  await api('PUT', '/api/preferences', { allowDeleteActive: true }); // 本用例需删除使用中的录音来源声卡
  const p = (await api('GET', '/api/profiles')).profiles.find((x) => x.name === 'Life');
  const cap = nodeOf(p, (n) => n.kind === 'input' && n.ref.id === 'hw_fake_mic_in');
  assert.ok(cap, '录音来源声卡在画布');
  await api('DELETE', `/api/profiles/${p.id}/nodes/${cap.id}`);
  await new Promise((r) => setTimeout(r, 1300)); // 超过一轮 reconcile
  const cur = (await api('GET', '/api/profiles')).profiles.find((x) => x.id === p.id);
  assert.ok(!nodeOf(cur, (n) => n.kind === 'input' && n.ref.id === 'hw_fake_mic_in'), '用户删除后不自动重建');
  await api('PUT', '/api/preferences', { allowDeleteActive: false }); // 还原，避免影响后续用例
});

/* ---- pin 语义（设备/应用画布唯一；未 pin 且无连线 → 宽限回收；手动添加默认带 pin） ---- */

let idleServer; let idleBase; let idleHome;

test.before(async () => {
  idleHome = mkdtempSync(join(tmpdir(), 'sonicanvas-pin-'));
  const wrapper = join(idleHome, 'fake-helper.sh');
  writeFileSync(wrapper, `#!/bin/sh\nexec ${process.execPath} ${join(HERE, 'fixtures', 'fake-audio-helper.mjs')} "$@"\n`, { mode: 0o755 });
  ({ server: idleServer, url: idleBase } = await startServer({
    port: 0,
    home: idleHome,
    helperCmd: HELPER,
    webRoot: join(idleHome, 'noweb'),
    autolife: { idleMs: 1500 }, // 宽限 1.5s（测试用）
  }));
});

test.after(async () => {
  idleServer.closeAllConnections?.();
  await idleServer.shutdown().catch(() => {});
  rmSync(idleHome, { recursive: true, force: true });
});

async function api2(method, path, body) {
  const res = await fetch(idleBase + path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || json?.ok === false) throw new Error(json?.error || `HTTP ${res.status}`);
  return json?.data ?? json;
}

test('活动中的未采纳 auto 节点常驻（v10.3：存在 ⇔ 活动，无宽限回收）', async () => {
  const p = await api2('POST', '/api/profiles', { name: 'Pin', active: true });
  const app = await waitFor(async () => {
    const cur = (await api2('GET', '/api/profiles')).profiles.find((x) => x.id === p.id);
    return nodeOf(cur, (n) => n.kind === 'application' && n.ref.name === 'FakeMusic');
  });
  assert.ok(app, 'auto 应用节点出现');
  await new Promise((r) => setTimeout(r, 4000)); // 远超旧宽限的多轮 reconcile
  const cur = (await api2('GET', '/api/profiles')).profiles.find((x) => x.id === p.id);
  assert.ok(nodeOf(cur, (n) => n.id === app.id), '活动（FakeMusic 播放中）未停 → 未采纳节点保留');
});

test('手动节点 unpin 且无连线：与自动节点同一规则 —— 活动不在即移除，活动在则保留', async () => {
  const p = (await api2('GET', '/api/profiles')).profiles.find((x) => x.name === 'Pin');
  // 手动添加（不带 pinned 字段）→ 默认 pinned=true（常驻）
  const dev = await api2('POST', `/api/profiles/${p.id}/nodes`, {
    kind: 'device', device: { id: 'hw_manual_out', name: 'Manual Out' },
  });
  assert.equal(dev.params.pinned, true, '手动添加默认带 pin');
  // 取消 pin：无活动（Manual Out 不是真实设备、无播放归因）→ 与自动节点一样被移除
  await api2('PATCH', `/api/profiles/${p.id}/nodes/${dev.id}`, { pinned: false });
  const gone = await waitFor(async () => {
    const cur = (await api2('GET', '/api/profiles')).profiles.find((x) => x.id === p.id);
    return !nodeOf(cur, (n) => n.id === dev.id) ? cur : null;
  }, 8000);
  assert.ok(gone, '手动未固定无连线且无活动 → 移除');
  // 对照：有活动的设备（Fake Speakers = 播放去向/默认输出）unpin 后保留
  const spk = nodeOf((await api2('GET', '/api/profiles')).profiles.find((x) => x.id === p.id),
    (n) => n.kind === 'device' && n.ref.id === 'hw_fake_speakers_out');
  assert.ok(spk, '活动中的设备在画布');
  await api2('PATCH', `/api/profiles/${p.id}/nodes/${spk.id}`, { pinned: false });
  await new Promise((r) => setTimeout(r, 2600)); // 多轮 reconcile
  const cur2 = (await api2('GET', '/api/profiles')).profiles.find((x) => x.id === p.id);
  assert.ok(nodeOf(cur2, (n) => n.id === spk.id), '手动/自动来源一致：活动在 → unpin 也保留');
});

test('偏好 selfNode：sonicanvas 自身进程（node/sonicanvas/sc-audio）默认不上画布，开启后出现', async () => {
  const { RoutingEngine } = await import('../src/core/engine.js');
  const { AutoLife: AutoLifeCls } = await import('../src/core/autolife.js');
  const home2 = mkdtempSync(join(tmpdir(), 'sonicanvas-self-'));
  const engine = new RoutingEngine({ home: home2 });
  const p = engine.addProfile({ name: 'Self', active: true });
  const core = {
    ready: true,
    devices: [
      { id: 50, name: 'Fake Mic', inputs: 2, outputs: 0 },
      { id: 51, name: 'Fake Speakers', inputs: 0, outputs: 2 },
    ],
    defaults: { output: 51 },
    appList: [
      { name: 'node', audioActive: true, playing: true, recording: false, inputDeviceInfo: [], outputDeviceInfo: [{ id: 51, name: 'Fake Speakers', channels: 2 }] },
      { name: 'Sonicanvas', audioActive: true, playing: true, recording: false, inputDeviceInfo: [], outputDeviceInfo: [{ id: 51, name: 'Fake Speakers', channels: 2 }] },
      { name: 'RealApp', audioActive: true, playing: true, recording: false, inputDeviceInfo: [], outputDeviceInfo: [{ id: 51, name: 'Fake Speakers', channels: 2 }] },
    ],
  };
  const life = new AutoLifeCls(engine, core);
  await life.reconcile();
  let cur = engine.getProfile(p.id);
  assert.ok(!cur.nodes.some((n) => n.kind === 'application' && /^(node|sonicanvas)$/i.test(n.ref.name)), '自身进程被服务端过滤');
  assert.ok(cur.nodes.some((n) => n.kind === 'application' && n.ref.name === 'RealApp'), '真实应用保留');
  assert.ok(cur.nodes.some((n) => n.kind === 'device' && n.ref.id === 'hw_fake_speakers_out'), '播放去向设备保留');

  engine.updatePreferences({ selfNode: true });
  await life.reconcile();
  cur = engine.getProfile(p.id);
  assert.ok(cur.nodes.some((n) => n.kind === 'application' && n.ref.name === 'node'), '开启偏好后自身节点出现');
  engine.stop();
  rmSync(home2, { recursive: true, force: true });
});

test('删除保护：正在播放/录音的应用与使用中的设备默认不可删（开启 allowDeleteActive 后放行）', async () => {
  const raw = async (method, path, body) => {
    const res = await fetch(base + path, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  const p = await api('POST', '/api/profiles', { name: 'DelGuard' });
  // fake 核固定状态：FakeMusic 播放中、FakeCall 录音中；设备 51 runningOutput、50 runningInput
  const music = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'application', app: 'FakeMusic', pinned: true });
  const call = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'application', app: 'FakeCall', pinned: true });
  const spk = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'device', device: { id: 'hw_fake_speakers_out', name: 'Fake Speakers (Output)' }, pinned: true });
  const mic = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'input', device: { id: 'hw_fake_mic_in', name: 'Fake Mic (Input)' }, pinned: true });
  await new Promise((r) => setTimeout(r, 400)); // 等 appList / devices 就绪

  const d1 = await raw('DELETE', `/api/profiles/${p.id}/nodes/${music.id}`);
  assert.equal(d1.status, 400);
  assert.match(d1.json.error, /正在播放/);
  const d2 = await raw('DELETE', `/api/profiles/${p.id}/nodes/${call.id}`);
  assert.equal(d2.status, 400);
  assert.match(d2.json.error, /正在录音/);
  const d3 = await raw('DELETE', `/api/profiles/${p.id}/nodes/${spk.id}`);
  assert.equal(d3.status, 400);
  assert.match(d3.json.error, /正在使用中（播放）/);
  const d4 = await raw('DELETE', `/api/profiles/${p.id}/nodes/${mic.id}`);
  assert.equal(d4.status, 400);
  assert.match(d4.json.error, /正在使用中（录音）/);

  // 开启偏好后放行（全部可删）
  await api('PUT', '/api/preferences', { allowDeleteActive: true });
  for (const n of [music, call, spk, mic]) {
    const d = await raw('DELETE', `/api/profiles/${p.id}/nodes/${n.id}`);
    assert.equal(d.status, 200, `node ${n.id} should be deletable with allowDeleteActive`);
  }
  await api('PUT', '/api/preferences', { allowDeleteActive: false }); // 还原，避免影响其他用例
  await api('DELETE', `/api/profiles/${p.id}`);
});

test('红线锚点设备在活动期间常驻（v10.3 由「存在 ⇔ 活动」保证）', async () => {
  const p = (await api2('GET', '/api/profiles')).profiles.find((x) => x.name === 'Pin');
  // fake 核固定状态：FakeMusic 播放中 → 归因设备 Fake Speakers（也是默认输出）
  const spk = await waitFor(async () => {
    const cur = (await api2('GET', '/api/profiles')).profiles.find((x) => x.id === p.id);
    return nodeOf(cur, (n) => n.kind === 'device' && n.ref.id === 'hw_fake_speakers_out') ? cur : null;
  }, 8000);
  assert.ok(spk, '播放去向设备在画布');
  // 等远超宽限（1.5s）+ 多轮 reconcile：未 pin 无连线的应用节点可回收，但锚点设备必须常驻
  await new Promise((r) => setTimeout(r, 4500));
  const cur = (await api2('GET', '/api/profiles')).profiles.find((x) => x.id === p.id);
  assert.ok(nodeOf(cur, (n) => n.kind === 'device' && n.ref.id === 'hw_fake_speakers_out'), '红线锚点设备未被宽限回收');
});

test('AutoLife 自动节点不覆盖既有节点（落位扫描空位）', async () => {
  const p = await api('POST', '/api/profiles', { name: 'Spot', active: true });
  // 手动堵住左泳道顶部（BlackHole Fake 输入，pinned）—— 自动节点须另找空位
  await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'input', device: { id: 'hw_blackhole_fake_in', name: 'BlackHole Fake (Input)' }, pinned: true, x: 36, y: 36 });
  const got = await waitFor(async () => {
    const cur = (await api('GET', '/api/profiles')).profiles.find((x) => x.id === p.id);
    const has = (pred) => cur.nodes.some(pred);
    return has((n) => n.kind === 'application' && n.ref.name === 'FakeMusic')
      && has((n) => n.kind === 'input' && n.ref.id === 'hw_fake_mic_in') ? cur : null;
  }, 8000);
  assert.ok(got, '自动节点出现');
  // 两两不重叠（与服务端 estW/estH 同源的矩形估计）
  const GAP = 14;
  const rs = got.nodes.map((n) => ({ id: n.id, x: n.x ?? 0, y: n.y ?? 0, w: 230, h: n.kind === 'application' ? 230 : 160 }));
  const bad = [];
  for (let i = 0; i < rs.length; i++) for (let j = i + 1; j < rs.length; j++) {
    const a = rs[i], b = rs[j];
    if (a.x < b.x + b.w + GAP && b.x < a.x + a.w + GAP && a.y < b.y + b.h + GAP && b.y < a.y + a.h + GAP) bad.push([a.id, b.id]);
  }
  assert.deepEqual(bad, [], `自动落位无重叠：${JSON.stringify(bad)}`);
  await api('DELETE', `/api/profiles/${p.id}`);
});


test('停用配置上活动停止的 auto 节点仍被回收（保留≠永久）', async () => {
  const { RoutingEngine } = await import('../src/core/engine.js');
  const { AutoLife: AutoLifeCls } = await import('../src/core/autolife.js');
  const home2 = mkdtempSync(join(tmpdir(), 'sonicanvas-inactive-'));
  const engine = new RoutingEngine({ home: home2 });
  const p = engine.addProfile({ name: 'Inact', active: true });
  const core = {
    ready: true,
    devices: [{ id: 51, name: 'Fake Speakers', inputs: 0, outputs: 2 }],
    defaults: { output: 51 },
    coreSources: new Map(),
    appList: [{ name: 'RealApp', audioActive: true, playing: true, recording: false, inputDeviceInfo: [], outputDeviceInfo: [{ id: 51, name: 'Fake Speakers', channels: 2 }] }],
  };
  const life = new AutoLifeCls(engine, core);
  await life.reconcile();
  let cur = engine.getProfile(p.id);
  assert.ok(cur.nodes.some((n) => n.kind === 'application' && n.ref.name === 'RealApp'), '生效时自动节点出现');
  // 停用 + 活动停止 → 即使未采纳也回收
  engine.deactivate();
  core.appList = [];
  await life.reconcile();
  cur = engine.getProfile(p.id);
  assert.ok(!cur.nodes.some((n) => n.params?.origin === 'auto' && !n.params?.pinned), '活动停止的 auto 节点在停用配置上被回收');
  engine.stop();
  rmSync(home2, { recursive: true, force: true });
});

test('删光 Profile 后画布仍动态响应：活动在 → 自动补建未激活 Profile 承载动态节点', async () => {
  const { RoutingEngine } = await import('../src/core/engine.js');
  const { AutoLife: AutoLifeCls } = await import('../src/core/autolife.js');
  const home2 = mkdtempSync(join(tmpdir(), 'sonicanvas-noprofile-'));
  const engine = new RoutingEngine({ home: home2 });
  const core = {
    ready: true,
    devices: [{ id: 51, name: 'Fake Speakers', inputs: 0, outputs: 2 }],
    defaults: { output: 51 },
    appList: [
      { name: 'Safari', audioActive: true, playing: true, recording: false, inputDeviceInfo: [], outputDeviceInfo: [{ id: 51, name: 'Fake Speakers', channels: 2 }] },
    ],
  };
  const life = new AutoLifeCls(engine, core);
  await life.reconcile();
  assert.equal(engine.profiles.size, 1, '自动补建唯一 Profile');
  const p = [...engine.profiles.values()][0];
  assert.equal(engine.activeProfileId, null, '不激活（激活会改变系统路由）');
  assert.ok(p.nodes.some((n) => n.kind === 'application' && n.ref.name === 'Safari'), 'Safari 应用节点上画布');
  assert.ok(p.nodes.some((n) => n.kind === 'device'), '播放去向设备上画布');

  // 活动停止 → 动态节点回收；Profile 本身保留（用户可继续编辑/连线采纳）
  core.appList = [];
  await life.reconcile();
  const cur = engine.getProfile(p.id);
  assert.equal(cur.nodes.filter((n) => n.type !== 'processor').length, 0, '活动停止节点回收');
  assert.equal(engine.profiles.size, 1, 'Profile 保留');

  // 活动恢复 → 空载的补建图继续承载（autolife 标记持久化，跨回合不依赖「本轮刚补建」）
  core.appList = [
    { name: 'Safari', audioActive: true, playing: true, recording: false, inputDeviceInfo: [], outputDeviceInfo: [{ id: 51, name: 'Fake Speakers', channels: 2 }] },
  ];
  await life.reconcile();
  assert.ok(engine.getProfile(p.id).nodes.some((n) => n.kind === 'application' && n.ref.name === 'Safari'), '活动恢复重新上画布');

  // 静默系统不补建：删光且无活动 → 不自动建空 Profile（空画布由 GUI 引导新建）
  core.appList = [];
  engine.removeProfile(p.id);
  await life.reconcile();
  assert.equal(engine.profiles.size, 0, '无活动不补建');
  engine.stop();
  rmSync(home2, { recursive: true, force: true });
});

test('唯一 Profile 未激活：全新空图保持干净（等用户首次动作），有内容的图仍承载动态节点', async () => {
  const { RoutingEngine } = await import('../src/core/engine.js');
  const { AutoLife: AutoLifeCls } = await import('../src/core/autolife.js');
  const home2 = mkdtempSync(join(tmpdir(), 'sonicanvas-sole-inactive-'));
  const engine = new RoutingEngine({ home: home2 });
  const core = {
    ready: true,
    devices: [{ id: 51, name: 'Fake Speakers', inputs: 0, outputs: 2 }],
    defaults: { output: 51 },
    appList: [
      { name: 'Music', audioActive: true, playing: true, recording: false, inputDeviceInfo: [], outputDeviceInfo: [{ id: 51, name: 'Fake Speakers', channels: 2 }] },
    ],
  };
  const life = new AutoLifeCls(engine, core);

  // 全新空白图（GUI 新建不激活）：保持干净启动页，AutoLife 不铺节点 ——
  // 用户首次落节点/连线时 GUI 才激活，铺节点从激活时刻开始
  const fresh = engine.addProfile({ name: 'Fresh' }); // 未激活、零节点
  await life.reconcile();
  assert.equal(engine.profiles.size, 1, '仍是唯一 Profile');
  assert.equal(engine.activeProfileId, null, '保持未激活');
  assert.equal(engine.getProfile(fresh.id).nodes.length, 0, '全新空图不被自动铺节点');

  // 有内容的图（用户搭好后手动停用）：生效开关只管路由，不管监测显示 ——
  // 画布仍反映系统实时活动
  engine.addNode(fresh.id, { kind: 'mixer', name: 'Main Mix', pinned: true });
  await life.reconcile();
  const cur = engine.getProfile(fresh.id);
  assert.equal(engine.activeProfileId, null, '仍保持未激活（不路由）');
  assert.ok(cur.nodes.some((n) => n.kind === 'application' && n.ref.name === 'Music'), '唯一未生效且有内容的 Profile 上动态节点照常呈现');
  engine.stop();
  rmSync(home2, { recursive: true, force: true });
});
