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

test('移除源节点停止 capture 端点', async () => {
  const p = (await api('GET', '/api/profiles')).find((x) => x.name === 'HW Pass');
  const src = p.nodes.find((n) => n.kind === 'input');
  await api('DELETE', `/api/profiles/${p.id}/nodes/${src.id}`);
  await new Promise((r) => setTimeout(r, 400));
  const st = await api('GET', '/api/hardware');
  assert.equal(st.captures.length, 0, 'capture stopped after node removal');
  await api('DELETE', `/api/profiles/${p.id}`);
});
