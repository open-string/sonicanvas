import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/api/server.js';
import { readWav } from '../src/core/wav.js';

/* 密闭硬件测试：fake-audio-helper 以 core 协议 v2 模拟 Swift 核
 * （设备列表 / processes / mix.set 节点图 / meters 传播 / 录音）。 */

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
  if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`);
  return json;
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

test('应用源按应用名解析 PID 并启动 tap（重启换 pid 也恢复）', async () => {
  const apps = await api('GET', '/api/apps');
  assert.ok(apps.some((a) => a.name === 'FakeMusic' && a.pid === 4242), 'processes 列表提供 pid');

  const p = await api('POST', '/api/profiles', { name: 'App Tap' });
  const src = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'application', app: 'FakeMusic' });
  const mix = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'mixer', channels: 2 });
  await api('POST', `/api/profiles/${p.id}/edges`, { from: { node: src.id, ch: 0 }, to: { node: mix.id, ch: 0 } });
  await api('POST', `/api/profiles/${p.id}/edges`, { from: { node: src.id, ch: 1 }, to: { node: mix.id, ch: 1 } });
  await new Promise((r) => setTimeout(r, 700));

  const st = await api('GET', '/api/hardware');
  const tap = st.captures.find((c) => c.mode === 'tap' && c.hwId === 4242);
  assert.ok(tap, 'tap capture 运行在解析出的 pid 上（配置只记应用名）');

  const tapData = await api('GET', `/api/audio/tap/${p.id}`);
  assert.ok(tapData.nodes[src.id].out > 0.05, '源节点电平来自 core meters');
  assert.ok(tapData.nodes[mix.id].in > 0.05, '混音器输入电平沿连线传播');
  await api('DELETE', `/api/profiles/${p.id}`);
});

test('输入源 capture + 图编译 mix.set（节点/连线直达 core）', async () => {
  const p = await api('POST', '/api/profiles', { name: 'HW Pass' });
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

test('tone 经音频核注入，整条链路电平上升', async () => {
  const profiles = await api('GET', '/api/profiles');
  const p = profiles.find((x) => x.name === 'HW Pass');
  await api('POST', '/api/audio/tone', { profileId: p.id, freq: 1000, ms: 500, amp: 0.8 });
  await new Promise((r) => setTimeout(r, 600));
  const tapData = await api('GET', `/api/audio/tap/${p.id}`);
  const nodes = Object.values(tapData.nodes);
  assert.ok(nodes.some((n) => n.out > 0.05 || n.in > 0.05), 'tone 后链路有电平');
});

test('recorder 节点录制输入总线为 WAV', async () => {
  const profiles = await api('GET', '/api/profiles');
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

test('虚拟声卡节点（virtual）把转发目标编译为环回输出端点', async () => {
  const p = (await api('GET', '/api/profiles')).find((x) => x.name === 'HW Pass');
  const virt = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'virtual', device: { id: 'hw_blackhole_fake_out', name: 'BlackHole Fake (Output)' } });
  const src = p.nodes.find((n) => n.kind === 'input');
  await api('POST', `/api/profiles/${p.id}/edges`, { from: { node: src.id, ch: 0 }, to: { node: virt.id, ch: 0 } });
  await new Promise((r) => setTimeout(r, 500));
  const st = await api('GET', '/api/hardware');
  assert.ok(st.players.some((x) => x.hwId === 52), 'BlackHole 播放端点启动（转发）');
  await api('DELETE', `/api/profiles/${p.id}/nodes/${virt.id}`);
});

test('应用录音检测 + 送音：连线进入应用节点 → 环回输出端点 + 默认输入切换，断开恢复', async () => {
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
  await api('POST', `/api/profiles/${p.id}/edges`, { from: { node: src.id, ch: 0 }, to: { node: appNode.id, ch: 0 } });
  await api('POST', `/api/profiles/${p.id}/edges`, { from: { node: src.id, ch: 1 }, to: { node: appNode.id, ch: 1 } });

  // 轮询等待送音端点/默认输入就绪（核偶发重启时由监督自动恢复）
  const waitFor = async (fn, ms = 8000) => {
    const t0 = Date.now();
    for (;;) {
      if (await fn()) return true;
      if (Date.now() - t0 > ms) return false;
      await new Promise((r) => setTimeout(r, 300));
    }
  };
  const okEndpoint = await waitFor(async () => (await api('GET', '/api/hardware')).players.some((x) => x.hwId === 52));
  assert.ok(okEndpoint, '送音 sink 启动了环回输出端点 (BlackHole Fake=52)');
  const okInput = await waitFor(async () => readFileSync(DEF_INPUT_FILE, 'utf8').trim() === '52');
  assert.ok(okInput, '系统默认输入已切到环回');
  const okLevel = await waitFor(async () => {
    const t = await api('GET', `/api/audio/tap/${p.id}`);
    return (t.nodes[appNode.id]?.in || 0) > 0.05;
  });
  assert.ok(okLevel, '送音链路电平可见（应用节点 in）');

  // 断开全部送音连线 → 恢复原默认输入
  const edges = (await api('GET', `/api/profiles/${p.id}`)).edges.filter((e) => e.to.node === appNode.id);
  for (const e of edges) await api('DELETE', `/api/profiles/${p.id}/edges/${e.id}`);
  const okRestore = await waitFor(async () => readFileSync(DEF_INPUT_FILE, 'utf8').trim() === '50');
  assert.ok(okRestore, '断开后默认输入恢复 Fake Mic');
  const okStopped = await waitFor(async () => !(await api('GET', '/api/hardware')).players.some((x) => x.hwId === 52));
  assert.ok(okStopped, '环回输出端点已停止');
  await api('DELETE', `/api/profiles/${p.id}`);
});

test('双向设备节点（BlackHole）：采集输出端口 + /in 播放 sink', async () => {
  const p = await api('POST', '/api/profiles', { name: 'Both Device' });
  // 双向设备：播放侧 hw 52 out + 采集侧 hw 52 in
  const dev = await api('POST', `/api/profiles/${p.id}/nodes`, {
    kind: 'device', device: { id: 'hw_blackhole_fake_out', name: 'BlackHole Fake (Output)' },
    capture: true, captureChannels: 2,
    captureDevice: { id: 'hw_blackhole_fake_in', name: 'BlackHole Fake (Input)' },
  });
  // 采集输出端口 -> 录音机（验证 source 侧）
  const rec = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'recorder', inChannels: 2 });
  await api('POST', `/api/profiles/${p.id}/edges`, { from: { node: dev.id, ch: 0 }, to: { node: rec.id, ch: 0 } });
  await api('POST', `/api/profiles/${p.id}/edges`, { from: { node: dev.id, ch: 1 }, to: { node: rec.id, ch: 1 } });
  // 麦克风 -> 设备输入端口（验证 /in 播放 sink）
  const mic = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'input', device: { id: 'hw_fake_mic_in', name: 'Fake Mic (Input)' } });
  await api('POST', `/api/profiles/${p.id}/edges`, { from: { node: mic.id, ch: 0 }, to: { node: dev.id, ch: 0 } });
  await new Promise((r) => setTimeout(r, 900));
  const st = await api('GET', '/api/hardware');
  assert.ok(st.captures.some((c) => c.hwId === 52), '双向设备采集端点启动 (hw 52 in)');
  assert.ok(st.players.some((x) => x.hwId === 52), '/in 播放端点启动 (hw 52 out)');
  const tapData = await api('GET', `/api/audio/tap/${p.id}`);
  assert.ok(tapData.nodes[dev.id].out > 0.05, '采集输出端口有电平');
  await api('DELETE', `/api/profiles/${p.id}`);
});

test('移除源节点停止 capture 端点', async () => {
  const p = (await api('GET', '/api/profiles')).find((x) => x.name === 'HW Pass');
  const src = p.nodes.find((n) => n.kind === 'input');
  await api('DELETE', `/api/profiles/${p.id}/nodes/${src.id}`);
  await new Promise((r) => setTimeout(r, 400));
  const st = await api('GET', '/api/hardware');
  assert.equal(st.captures.length, 0, 'capture stopped after node removal');
  await api('DELETE', `/api/profiles/${p.id}`);
});

test('声卡输入静音：POST /api/devices/mute → inputMuted 全链路可见', async () => {
  const on = await api('POST', '/api/devices/mute', { hwId: 50, mute: true });
  assert.equal(on.inputMuted, true, '静音成功并回读状态');
  const phys = await api('GET', '/api/physical?refresh=1');
  const mic = phys.inputs.find((x) => x.hwId === 50);
  assert.equal(mic.inputMuted, true, 'physical 列表携带 inputMuted');
  assert.equal(mic.channels, 2, 'physical 列表携带输入通道数');
  const off = await api('POST', '/api/devices/mute', { hwId: 50, mute: false });
  assert.equal(off.inputMuted, false, '恢复');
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

test('应用节点静音联动原声：tap 以 mute=1 重启', async () => {
  const p = await api('POST', '/api/profiles', { name: 'AppMute' });
  await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'application', app: 'FakeMusic', pinned: true });
  await new Promise((r) => setTimeout(r, 700));
  const before = (await api('GET', '/api/hardware')).captures.find((c) => c.mode === 'tap');
  assert.ok(before && !before.mute, '初始 tap 未静音原声');
  await api('PATCH', `/api/profiles/${p.id}/nodes/${before.key}`, { muted: true });
  const t0 = Date.now();
  let after;
  for (;;) {
    await new Promise((r) => setTimeout(r, 300));
    after = (await api('GET', '/api/hardware')).captures.find((c) => c.key === before.key);
    if (after?.mute || Date.now() - t0 > 6000) break;
  }
  assert.ok(after?.mute, '节点静音 → tap mute=1（原声同步静音）');
  await api('DELETE', `/api/profiles/${p.id}`);
});
