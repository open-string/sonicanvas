import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/api/server.js';
import { readWav } from '../src/core/wav.js';

/* 密闭硬件测试：fake-audio-helper 以 core 协议模拟 Swift 核
 * （设备列表 / processes / mix.set 节点图 / meters 传播 / 录音）。
 * autolife=false —— 自动节点生命周期在 autolife.test.js 单独验证。 */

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
  home = mkdtempSync(join(tmpdir(), 'wavway-hw-'));
  const wrapper = join(home, 'fake-helper.sh');
  writeFileSync(wrapper, `#!/bin/sh\nexec ${process.execPath} ${join(HERE, 'fixtures', 'fake-audio-helper.mjs')} "$@"\n`, { mode: 0o755 });
  process.env.WAVWAY_AUDIO_HELPER = wrapper;
  ({ server, url: base } = await startServer({
    port: 0,
    home,
    helperCmd: HELPER,
    webRoot: join(home, 'noweb'),
    autolife: false,
  }));
});

after(async () => {
  server.closeAllConnections?.();
  await server.shutdown().catch(() => {});
  rmSync(home, { recursive: true, force: true });
});

test('physical list comes from the helper with hwId + defaults', async () => {
  const phys = await api('GET', '/api/physical');
  assert.ok(phys.inputs.some((d) => d.name === 'Fake Mic (Input)' && d.hwId === 50));
  assert.ok(phys.outputs.some((d) => d.name === 'Fake Speakers (Output)' && d.hwId === 51));
});

test('hardware status: resident core mode', async () => {
  const st = await api('GET', '/api/hardware');
  assert.equal(st.available, true);
  assert.equal(st.mode, 'core');
  assert.ok(st.coreaudioDevices.length >= 2);
});

test('应用源按应用名解析 PID 并启动 tap（captures 拆分 pid/hwId 字段）', async () => {
  const apps = await api('GET', '/api/apps');
  assert.ok(apps.some((a) => a.name === 'FakeMusic' && a.pid === 4242), 'processes 列表提供 pid');
  assert.ok(!apps.some((a) => a.name === 'ww-audio'), 'wavway 自身模块不出现在应用表（含其他实例的核）');

  const p = await api('POST', '/api/profiles', { name: 'App Tap', active: true });
  const src = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'application', app: 'FakeMusic' });
  const mix = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'mixer' });
  await api('POST', `/api/profiles/${p.id}/edges`, { from: { node: src.id, ch: 0 }, to: { node: mix.id, ch: 0 } });
  await api('POST', `/api/profiles/${p.id}/edges`, { from: { node: src.id, ch: 1 }, to: { node: mix.id, ch: 1 } });
  await new Promise((r) => setTimeout(r, 700));

  const st = await api('GET', '/api/hardware');
  const tap = st.captures.find((c) => c.mode === 'tap');
  assert.ok(tap, 'tap capture 运行');
  assert.equal(tap.pid, 4242, 'pid 独立字段（不再塞进 hwId）');
  assert.equal(tap.hwId, null, 'tap 模式无 hwId');

  const tapData = await api('GET', `/api/audio/tap/${p.id}`);
  assert.ok(tapData.nodes[src.id].out > 0.05, '源节点电平来自 core meters');
  assert.ok(tapData.nodes[mix.id].in > 0.05, '混音器输入电平沿连线传播');
  await api('PATCH', `/api/profiles/${p.id}`, { active: false });
  await api('DELETE', `/api/profiles/${p.id}`);
});

test('未生效的 Profile 不编译（单一生效约束）', async () => {
  const p = await api('POST', '/api/profiles', { name: 'Inactive' });
  const src = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'input', device: { id: 'hw_fake_mic_in', name: 'Fake Mic (Input)' } });
  const out = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'device', device: { id: 'hw_fake_speakers_out', name: 'Fake Speakers (Output)' } });
  await api('POST', `/api/profiles/${p.id}/edges`, { from: { node: src.id, ch: 0 }, to: { node: out.id, ch: 0 } });
  await new Promise((r) => setTimeout(r, 500));
  let st = await api('GET', '/api/hardware');
  assert.ok(!st.captures.some((c) => c.hwId === 50), '未生效 → 不启动采集端点');
  await api('PATCH', `/api/profiles/${p.id}`, { active: true });
  await new Promise((r) => setTimeout(r, 500));
  st = await api('GET', '/api/hardware');
  assert.ok(st.captures.some((c) => c.hwId === 50), '激活后编译并启动采集端点');
  await api('DELETE', `/api/profiles/${p.id}`);
});

test('输入源 capture + 图编译 mix.set（节点/连线直达 core）', async () => {
  const p = await api('POST', '/api/profiles', { name: 'HW Pass', active: true });
  const src = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'input', device: { id: 'hw_fake_mic_in', name: 'Fake Mic (Input)' } });
  const out = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'device', device: { id: 'hw_fake_speakers_out', name: 'Fake Speakers (Output)' } });
  await api('POST', `/api/profiles/${p.id}/edges`, { from: { node: src.id, ch: 0 }, to: { node: out.id, ch: 0 } });
  await api('POST', `/api/profiles/${p.id}/edges`, { from: { node: src.id, ch: 1 }, to: { node: out.id, ch: 1 } });
  await new Promise((r) => setTimeout(r, 700));

  const st = await api('GET', '/api/hardware');
  assert.equal(st.captures.length, 1);
  assert.equal(st.captures[0].hwId, 50);
  assert.ok(st.players.some((x) => x.hwId === 51), '输出节点启动了硬件播放端点');

  const tapData = await api('GET', `/api/audio/tap/${p.id}`);
  assert.ok(tapData.nodes[out.id].in > 0.05, '直连 源→输出 的电平可见');
});

test('连线静音（muted edge）：编译期跳过，恢复后重新发声', async () => {
  const profiles = (await api('GET', '/api/profiles')).profiles;
  const p = profiles.find((x) => x.name === 'HW Pass');
  const edges = p.edges.filter((e) => e.to.ch === 0);
  await api('PATCH', `/api/profiles/${p.id}/edges/${edges[0].id}`, { muted: true });
  await new Promise((r) => setTimeout(r, 500));
  let tapData = await api('GET', `/api/audio/tap/${p.id}`);
  assert.ok(tapData.nodes[p.nodes.find((n) => n.kind === 'device').id].in > 0, '另一条连线仍在送音');
  await api('PATCH', `/api/profiles/${p.id}/edges/${edges[0].id}`, { muted: false });
  await new Promise((r) => setTimeout(r, 400));
  tapData = await api('GET', `/api/audio/tap/${p.id}`);
  assert.ok(tapData.nodes[p.nodes.find((n) => n.kind === 'device').id].in > 0, '恢复后正常');
});

test('连线技术可行性校验：不存在的设备拒绝建立（提示无法连接，不产生无声连线）', async () => {
  const p = await api('POST', '/api/profiles', { name: 'Reject' });
  // 节点可以建（配置保留），但连线时校验设备在核内可解析
  const ghostIn = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'input', device: { id: 'hw_ghost_in', name: 'Ghost (Input)' }, pinned: true });
  const mix = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'mixer', pinned: true });
  const fail1 = await api('POST', `/api/profiles/${p.id}/edges`, { from: { node: ghostIn.id, ch: 0 }, to: { node: mix.id, ch: 0 } }).catch((e) => e);
  assert.match(fail1.message, /无法建立音频流.*输入设备/);

  const ghostOut = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'device', device: { id: 'hw_ghost_out', name: 'Ghost (Output)' }, pinned: true });
  const fail2 = await api('POST', `/api/profiles/${p.id}/edges`, { from: { node: mix.id, ch: 0 }, to: { node: ghostOut.id, ch: 0 } }).catch((e) => e);
  assert.match(fail2.message, /无法建立音频流.*输出设备/);

  // 真实设备不受影响
  const mic = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'input', device: { id: 'hw_fake_mic_in', name: 'Fake Mic (Input)' }, pinned: true });
  const okEdge = await api('POST', `/api/profiles/${p.id}/edges`, { from: { node: mic.id, ch: 0 }, to: { node: mix.id, ch: 0 } });
  assert.ok(okEdge.id.startsWith('ed_'));
  await api('DELETE', `/api/profiles/${p.id}`);
});

test('设为系统默认设备：POST /api/system/default（校验 + 默认徽标全链路移动）', async () => {
  const raw = (body) => fetch(base + '/api/system/default', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await raw({ hwId: 51, scope: 'sideways' })).status, 400, '非法 scope → 400');
  assert.equal((await raw({ hwId: 9999, scope: 'output' })).status, 404, '未知设备 → 404');
  assert.equal((await raw({ hwId: 50, scope: 'output' })).status, 404, '无输出能力的设备 → 404');

  const done = await api('POST', '/api/system/default', { hwId: 52, scope: 'output' });
  assert.equal(done.hwId, 52, '核确认切换');
  const phys = await api('GET', '/api/physical?refresh=1');
  assert.equal(phys.outputs.find((x) => x.hwId === 52)?.default, true, '默认徽标移到 BlackHole Fake');
  assert.ok(!phys.outputs.some((x) => x.hwId === 51 && x.default), '原默认输出让位');

  // 输入方向同理（Fake Mic=50 → BlackHole=52），结束后恢复，避免影响其他用例
  await api('POST', '/api/system/default', { hwId: 52, scope: 'input' });
  const phys2 = await api('GET', '/api/physical?refresh=1');
  assert.ok(!phys2.inputs.some((x) => x.hwId === 50 && x.default), '默认输入徽标移走');
  await api('POST', '/api/system/default', { hwId: 51, scope: 'output' });
  await api('POST', '/api/system/default', { hwId: 50, scope: 'input' });
});

test('/api/apps 透传 isApp 标志（GUI 应用 tab 系统进程过滤）', async () => {
  const apps = await api('GET', '/api/apps');
  assert.equal(apps.find((a) => a.name === 'FakeMusic')?.isApp, true, '.app 进程标志透传');
  assert.equal(apps.find((a) => a.name === 'FakeCall')?.isApp, false, '非 .app 进程标志原样透传（默认隐藏的判据）');
});

test('tone 经音频核注入（仅生效 Profile），整条链路电平上升', async () => {
  const profiles = (await api('GET', '/api/profiles')).profiles;
  const p = profiles.find((x) => x.name === 'HW Pass');
  await api('POST', '/api/audio/tone', { profileId: p.id, freq: 1000, ms: 500, amp: 0.8 });
  await new Promise((r) => setTimeout(r, 600));
  const tapData = await api('GET', `/api/audio/tap/${p.id}`);
  const nodes = Object.values(tapData.nodes);
  assert.ok(nodes.some((n) => n.out > 0.05 || n.in > 0.05), 'tone 后链路有电平');

  // 未生效的 Profile 注入 tone 被拒绝
  const inactive = profiles.find((x) => x.name === 'Inactive');
  if (inactive) {
    const fail = await api('POST', '/api/audio/tone', { profileId: inactive.id }).catch((e) => e);
    assert.match(fail.message, /生效/);
  }
});

test('recorder 节点录制输入总线为 WAV（仅生效 Profile）', async () => {
  const profiles = (await api('GET', '/api/profiles')).profiles;
  const p = profiles.find((x) => x.name === 'HW Pass');
  const src = p.nodes.find((n) => n.kind === 'input');
  const rec = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'recorder', inChannels: 2 });
  await api('POST', `/api/profiles/${p.id}/edges`, { from: { node: src.id, ch: 0 }, to: { node: rec.id, ch: 0 } });
  await api('POST', `/api/profiles/${p.id}/edges`, { from: { node: src.id, ch: 1 }, to: { node: rec.id, ch: 1 } });

  await api('POST', '/api/record/start', { nodeId: rec.id });
  await new Promise((r) => setTimeout(r, 900));
  const statusWhile = await api('GET', '/api/record/status');
  assert.equal(statusWhile.length, 1);
  assert.equal(statusWhile[0].nodeId, rec.id);

  const res = await api('POST', '/api/record/stop', { nodeId: rec.id, file: 'live.wav' });
  assert.ok(res.wav && res.wav.file, 'wav 路径返回');
  assert.ok(existsSync(res.wav.file), 'wav 文件落盘');
  const wav = readWav(res.wav.file);
  assert.equal(wav.channels, 2);
  assert.ok(wav.frames > 4800, `frames=${wav.frames}`);
});

test('输出设备节点（BlackHole 播放侧）作为转发目标 → 环回输出端点', async () => {
  const profiles = (await api('GET', '/api/profiles')).profiles;
  const p = profiles.find((x) => x.name === 'HW Pass');
  const dev = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'device', device: { id: 'hw_blackhole_fake_out', name: 'BlackHole Fake (Output)' } });
  const src = p.nodes.find((n) => n.kind === 'input');
  await api('POST', `/api/profiles/${p.id}/edges`, { from: { node: src.id, ch: 0 }, to: { node: dev.id, ch: 0 } });
  await new Promise((r) => setTimeout(r, 500));
  const st = await api('GET', '/api/hardware');
  assert.ok(st.players.some((x) => x.hwId === 52), 'BlackHole 播放端点启动（转发）');
  await api('DELETE', `/api/profiles/${p.id}/nodes/${dev.id}`);
});

test('应用录音检测；送音连线（进入应用节点）被拒绝 —— 直连不可实现', async () => {
  const apps = await api('GET', '/api/apps');
  const call = apps.find((a) => a.name === 'FakeCall');
  assert.ok(call, 'processes 提供 FakeCall');
  assert.equal(call.recording, true, '检测到 FakeCall 正在录音');
  assert.deepEqual(call.inputDevices, [50], '上报录音真实来源设备（Fake Mic=50）');
  assert.equal(apps.find((a) => a.name === 'FakeMusic').playing, true, '检测到 FakeMusic 播放中');

  const DEF_INPUT_FILE = join(tmpdir(), 'ww-fake-default-input');
  writeFileSync(DEF_INPUT_FILE, '50'); // 默认输入 = Fake Mic
  const p = await api('POST', '/api/profiles', { name: 'App Feed' });
  const src = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'input', device: { id: 'hw_fake_mic_in', name: 'Fake Mic (Input)' } });
  const appNode = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'application', app: 'FakeCall' });
  // 设备 → 应用：拒绝（无法直接注入进程采集端）
  const fail = await api('POST', `/api/profiles/${p.id}/edges`, { from: { node: src.id, ch: 0 }, to: { node: appNode.id, ch: 0 } }).catch((e) => e);
  assert.match(fail.message, /无法直接向应用.*采集端送数据/);
  // 应用 → 应用：同样拒绝
  const music = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'application', app: 'FakeMusic' });
  const fail2 = await api('POST', `/api/profiles/${p.id}/edges`, { from: { node: music.id, ch: 0 }, to: { node: appNode.id, ch: 0 } }).catch((e) => e);
  assert.match(fail2.message, /无法直接向应用/);
  assert.equal((await api('GET', `/api/profiles/${p.id}`)).edges.length, 0, '不建立送音连线');
  assert.equal(readFileSync(DEF_INPUT_FILE, 'utf8').trim(), '50', '默认输入不被触碰');
  await api('DELETE', `/api/profiles/${p.id}`);
});

test('v4：旧版本 config（v3）被直接拒绝，不再做兼容变换', async () => {
  const home = mkdtempSync(join(tmpdir(), 'wavway-v4-'));
  writeFileSync(join(home, 'config.json'), JSON.stringify({ version: 3, profiles: [], meta: {} }));
  const { RoutingEngine } = await import('../src/core/engine.js');
  assert.throws(() => new RoutingEngine({ home }), /版本不兼容.*v3.*v4/);
  rmSync(home, { recursive: true, force: true });
});

test('双向设备拆分：input（采集）+ device（播放）两个节点各司其职', async () => {
  const p = await api('POST', '/api/profiles', { name: 'Both Device', active: true });
  // v3：同一物理设备的两侧 = 两个节点（不同 ref）
  const dev = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'device', device: { id: 'hw_blackhole_fake_out', name: 'BlackHole Fake (Output)' } });
  const cap = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'input', device: { id: 'hw_blackhole_fake_in', name: 'BlackHole Fake (Input)' } });
  assert.equal(dev.kind, 'device');
  assert.equal(cap.kind, 'input');
  // 采集输出端口 -> 录音机（验证 input 节点 source 侧）
  const rec = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'recorder', inChannels: 2 });
  await api('POST', `/api/profiles/${p.id}/edges`, { from: { node: cap.id, ch: 0 }, to: { node: rec.id, ch: 0 } });
  await api('POST', `/api/profiles/${p.id}/edges`, { from: { node: cap.id, ch: 1 }, to: { node: rec.id, ch: 1 } });
  // 麦克风 -> 设备播放节点输入端口（验证播放侧直接入硬件）
  const mic = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'input', device: { id: 'hw_fake_mic_in', name: 'Fake Mic (Input)' } });
  await api('POST', `/api/profiles/${p.id}/edges`, { from: { node: mic.id, ch: 0 }, to: { node: dev.id, ch: 0 } });
  await new Promise((r) => setTimeout(r, 900));
  const st = await api('GET', '/api/hardware');
  assert.ok(st.captures.some((c) => c.hwId === 52), '采集侧 input 节点启动端点 (hw 52 in)');
  assert.ok(st.players.some((x) => x.hwId === 52), '播放侧 device 节点启动端点 (hw 52 out)');
  const tapData = await api('GET', `/api/audio/tap/${p.id}`);
  assert.ok(tapData.nodes[cap.id].out > 0.05, '采集节点输出端口有电平');
  await api('DELETE', `/api/profiles/${p.id}`);
});

test('移除源节点停止 capture 端点', async () => {
  await api('PUT', '/api/preferences', { allowDeleteActive: true }); // 本用例需删除使用中的输入设备
  const profiles = (await api('GET', '/api/profiles')).profiles;
  const p = profiles.find((x) => x.name === 'HW Pass');
  const src = p.nodes.find((n) => n.kind === 'input');
  await api('DELETE', `/api/profiles/${p.id}/nodes/${src.id}`);
  await new Promise((r) => setTimeout(r, 400));
  const st = await api('GET', '/api/hardware');
  assert.equal(st.captures.length, 0, 'capture stopped after node removal');
  await api('DELETE', `/api/profiles/${p.id}`);
});

test('声卡输入静音：POST /api/devices/control{scope:input,mute} → inputMuted 全链路可见', async () => {
  const on = await api('POST', '/api/devices/control', { hwId: 50, scope: 'input', mute: true });
  assert.equal(on.mute, true, '静音成功并回读状态');
  const phys = await api('GET', '/api/physical?refresh=1');
  const mic = phys.inputs.find((x) => x.hwId === 50);
  assert.equal(mic.inputMuted, true, 'physical 列表携带 inputMuted');
  assert.equal(mic.channels, 2, 'physical 列表携带输入通道数');
  const off = await api('POST', '/api/devices/control', { hwId: 50, scope: 'input', mute: false });
  assert.equal(off.mute, false, '恢复');
  const phys2 = await api('GET', '/api/physical?refresh=1');
  assert.equal(phys2.inputs.find((x) => x.hwId === 50).inputMuted, false);
});

test('系统设备控制：node 音量/静音 ↔ 设备状态全链路（不支持的音量报错）', async () => {
  const set1 = await api('POST', '/api/devices/control', { hwId: 51, scope: 'output', volume: 0.3 });
  assert.equal(set1.volume, 0.3, '写扬声器音量并回读');
  const phys = await api('GET', '/api/physical?refresh=1');
  const spk = phys.outputs.find((x) => x.hwId === 51);
  assert.equal(spk.outVolume, 0.3, 'physical 携带系统音量');
  const set2 = await api('POST', '/api/devices/control', { hwId: 51, scope: 'output', mute: true });
  assert.equal(set2.mute, true, '静音输出');
  const phys2 = await api('GET', '/api/physical?refresh=1');
  assert.equal(phys2.outputs.find((x) => x.hwId === 51).outMuted, true, 'physical 携带输出静音');
  await api('POST', '/api/devices/control', { hwId: 51, scope: 'output', mute: false });
  // Fake Mic 输入音量不支持（inVolume null）→ 写入报错（GUI 据此隐藏音量条）
  const fail = await api('POST', '/api/devices/control', { hwId: 50, scope: 'input', volume: 0.5 }).catch((e) => e);
  assert.ok(/not supported/.test(fail.message), '不支持的音量返回错误');
  const physMic = await api('GET', '/api/physical?refresh=1');
  assert.equal(physMic.inputs.find((x) => x.hwId === 50).inVolume, null, '输入音量 null（不支持）');
});

test('应用节点双层语义：静音只管 taps 副本，原输出开关（muteOriginal）独立控制 tap mute', async () => {
  const p = await api('POST', '/api/profiles', { name: 'AppMute', active: true });
  const app = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'application', app: 'FakeMusic', pinned: true });
  await new Promise((r) => setTimeout(r, 700));
  const before = (await api('GET', '/api/hardware')).captures.find((c) => c.mode === 'tap');
  assert.ok(before && !before.mute, '初始 tap 未静音原声（原输出 ON）');

  const waitForTapMute = async (want) => {
    const t0 = Date.now();
    for (;;) {
      await new Promise((r) => setTimeout(r, 300));
      const cur = (await api('GET', '/api/hardware')).captures.find((c) => c.key === before.key);
      if (!!cur?.mute === want) return true;
      if (Date.now() - t0 > 6000) return false;
    }
  };

  // 1) 节点静音（下层 taps）→ 只影响 wavway 副本，不改 tap mute（原输出不受关联）
  await api('PATCH', `/api/profiles/${p.id}/nodes/${app.id}`, { muted: true });
  await new Promise((r) => setTimeout(r, 800));
  let cur = (await api('GET', '/api/hardware')).captures.find((c) => c.key === before.key);
  assert.ok(cur && !cur.mute, 'taps 静音不联动原输出（解耦）');
  await api('PATCH', `/api/profiles/${p.id}/nodes/${app.id}`, { muted: false });

  // 2) 原输出开关（上层）→ tap mute 切换
  await api('PATCH', `/api/profiles/${p.id}/nodes/${app.id}`, { muteOriginal: true });
  assert.ok(await waitForTapMute(true), '原输出 OFF → tap mute=1');
  await api('PATCH', `/api/profiles/${p.id}/nodes/${app.id}`, { muteOriginal: false });
  assert.ok(await waitForTapMute(false), '原输出 ON → tap mute=0');
  await api('DELETE', `/api/profiles/${p.id}`);
});

test('tone 信号发生器节点：播放开关端到端（tone.start 端点 → 电平跟随 → 停止静音）', async () => {
  const p = await api('POST', '/api/profiles', { name: 'Tone Gen', active: true });
  const tone = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'tone', on: true, freq: 1000 });
  const out = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'device', device: { id: 'hw_fake_speakers_out', name: 'Fake Speakers (Output)' } });
  await api('POST', `/api/profiles/${p.id}/edges`, { from: { node: tone.id, ch: 0 }, to: { node: out.id, ch: 0 } });
  await new Promise((r) => setTimeout(r, 800));
  let tap = await api('GET', `/api/audio/tap/${p.id}`);
  assert.ok(tap.nodes[out.id].in > 0.05, '播放中输出电平可见（tone.start 端点已接通）');

  // 播放中改频率：端点按新参数重启（toneChanged 分支），信号不断流
  await api('PATCH', `/api/profiles/${p.id}/nodes/${tone.id}`, { freq: 2000 });
  await new Promise((r) => setTimeout(r, 700));
  tap = await api('GET', `/api/audio/tap/${p.id}`);
  assert.ok(tap.nodes[out.id].in > 0.05, '频率变更重启端点后仍有流');

  // 停止：端点 source.stop → 下游静音（接线保留）
  await api('PATCH', `/api/profiles/${p.id}/nodes/${tone.id}`, { on: false });
  await new Promise((r) => setTimeout(r, 700));
  tap = await api('GET', `/api/audio/tap/${p.id}`);
  assert.equal(tap.nodes[out.id].in, 0, '停止后下游静音');
  const profile = (await api('GET', `/api/profiles/${p.id}`));
  assert.equal(profile.edges.length, 1, '停止（off）不移除节点与连线 —— 静音待命');
});
