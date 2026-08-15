import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/api/server.js';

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
  home = mkdtempSync(join(tmpdir(), 'wavway-life-'));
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

const nodeOf = (p, pred) => p.nodes.find(pred);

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

test('停止生效 → 未采纳的 auto 节点全部回收；再次激活重建', async () => {
  const p = (await api('GET', '/api/profiles')).profiles.find((x) => x.name === 'Life');
  await api('PATCH', `/api/profiles/${p.id}`, { active: false });
  const cleared = await waitFor(async () => {
    const cur = (await api('GET', '/api/profiles')).profiles.find((x) => x.id === p.id);
    return cur.nodes.filter((n) => n.params.origin === 'auto' && !n.params.pinned).length === 0 &&
      cur.nodes.some((n) => n.id && n.kind === 'mixer')
      ? cur : null;
  });
  assert.ok(cleared, '未采纳的 auto 节点被回收');
  assert.ok(cleared.nodes.some((n) => n.kind === 'mixer'), '手动节点保留');
  const adoptedApp = cleared.nodes.find((n) => n.kind === 'application');
  assert.ok(adoptedApp?.params.pinned, '采纳的应用节点保留');

  await api('PATCH', `/api/profiles/${p.id}`, { active: true });
  const rebuilt = await waitFor(async () => {
    const cur = (await api('GET', '/api/profiles')).profiles.find((x) => x.id === p.id);
    return cur.nodes.some((n) => n.kind === 'input' && n.ref.id === 'hw_fake_mic_in') ? cur : null;
  });
  assert.ok(rebuilt, '重新激活后自动节点重建');
});

test('用户删除的 auto 节点本会话不再自动重建', async () => {
  const p = (await api('GET', '/api/profiles')).profiles.find((x) => x.name === 'Life');
  const cap = nodeOf(p, (n) => n.kind === 'input' && n.ref.id === 'hw_fake_mic_in');
  assert.ok(cap, '录音来源声卡在画布');
  await api('DELETE', `/api/profiles/${p.id}/nodes/${cap.id}`);
  await new Promise((r) => setTimeout(r, 1300)); // 超过一轮 reconcile
  const cur = (await api('GET', '/api/profiles')).profiles.find((x) => x.id === p.id);
  assert.ok(!nodeOf(cur, (n) => n.kind === 'input' && n.ref.id === 'hw_fake_mic_in'), '用户删除后不自动重建');
});
