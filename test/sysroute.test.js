import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/api/server.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const HELPER = [process.execPath, join(HERE, 'fixtures', 'fake-audio-helper.mjs')];
const FAKE_DEFAULT_FILE = join(tmpdir(), 'ww-fake-default-output');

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
  home = mkdtempSync(join(tmpdir(), 'wavway-sys-'));
  const wrapper = join(home, 'fake-helper.sh');
  writeFileSync(wrapper, `#!/bin/sh\nexec ${process.execPath} ${join(HERE, 'fixtures', 'fake-audio-helper.mjs')} "$@"\n`, { mode: 0o755 });
  process.env.WAVWAY_AUDIO_HELPER = wrapper;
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
  assert.equal(res.loopback.name, 'WavwayVA Fake Card', '优先选择 wavway 虚拟声卡（uid 前缀）作为环回');
  assert.ok(res.previousOutput && res.previousOutput.name === 'Fake Speakers');
  assert.equal(readFileSync(FAKE_DEFAULT_FILE, 'utf8').trim(), '53', '默认输出已切到环回 (53)');

  const after = await api('GET', `/api/profiles/${p.id}`);
  const sys = after.nodes.find((n) => n.kind === 'system');
  assert.ok(sys, 'system 源节点已创建');
  assert.equal(sys.ref.id, 'hw_wavwayva_fake_card_in');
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
  assert.equal(status.currentDefaultOutput.name, 'WavwayVA Fake Card');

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
  const core = new AudioCore(engine, { helperCmd: HELPER });
  core.devices = [{ id: 60, name: 'Mic Only', inputs: 1, outputs: 0 }];
  assert.equal(core.findLoopbackDevice(), null);
  const status = await (await import('../src/api/server.js')).__systemAudioStatus(engine, core);
  assert.equal(status.supported, false);
});
