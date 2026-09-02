import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../src/api/server.js';

let base;
let server;
let home;
let webRoot;

before(async () => {
  home = mkdtempSync(join(tmpdir(), 'sonicanvas-api-'));
  webRoot = mkdtempSync(join(tmpdir(), 'sonicanvas-web-'));
  writeFileSync(join(webRoot, 'index.html'), '<!doctype html><title>sonicanvas</title>');
  ({ server, url: base } = await startServer({ port: 0, home, webRoot, useHardware: false }));
});

after(async () => {
  await server.shutdown();
  rmSync(home, { recursive: true, force: true });
  rmSync(webRoot, { recursive: true, force: true });
});

async function api(method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* non-json */
  }
  return { status: res.status, json };
}

test('health endpoint（v3，统一信封 {ok,data}）', async () => {
  const { status, json } = await api('GET', '/api/health');
  assert.equal(status, 200);
  assert.equal(json.ok, true);
  assert.equal(json.data.version, 3);
  assert.equal(json.data.activeProfileId, null);
});

test('static GUI served at /', async () => {
  const res = await fetch(base + '/');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  const text = await res.text();
  assert.match(text, /sonicanvas/);
});

test('profile CRUD over HTTP + 生效（全局唯一）', async () => {
  const create = await api('POST', '/api/profiles', { name: 'API Profile' });
  assert.equal(create.status, 201);
  assert.ok(create.json.data.id.startsWith('prf_'));

  const bad = await api('POST', '/api/profiles', { name: '' });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.ok, false);

  const list = await api('GET', '/api/profiles');
  assert.ok(Array.isArray(list.json.data.profiles));
  assert.ok(list.json.data.profiles.some((p) => p.name === 'API Profile'));

  const other = (await api('POST', '/api/profiles', { name: 'API Other' })).json.data;
  const on = await api('PATCH', `/api/profiles/${create.json.data.id}`, { active: true, name: 'API Renamed' });
  assert.equal(on.json.data.name, 'API Renamed');
  let snap = (await api('GET', '/api/profiles')).json.data;
  assert.equal(snap.meta.activeProfileId, create.json.data.id, '激活');
  const on2 = await api('PATCH', `/api/profiles/${other.id}`, { active: true });
  snap = (await api('GET', '/api/profiles')).json.data;
  assert.equal(snap.meta.activeProfileId, other.id, '激活另一个 → 前者自动让位（全局唯一）');

  const missing = await api('PATCH', '/api/profiles/prf_nope', { name: 'x' });
  assert.equal(missing.status, 404);

  const del = await api('DELETE', `/api/profiles/${create.json.data.id}`);
  assert.equal(del.json.data.removed, create.json.data.id);
  await api('DELETE', `/api/profiles/${other.id}`);
});

test('node CRUD over HTTP（源/处理/输出；同 ref 唯一）', async () => {
  const p = (await api('POST', '/api/profiles', { name: 'Nodes API' })).json.data;

  const src = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'application', app: 'Music', volume: 0.5 });
  assert.equal(src.status, 201);
  assert.equal(src.json.data.type, 'source');
  assert.equal(src.json.data.ref.id, 'app:Music');

  const dup = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'application', app: 'Music' });
  assert.equal(dup.status, 400, '同 ref 节点被拒绝');

  const mixer = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'mixer', name: 'Bus' });
  assert.equal(mixer.status, 201);
  assert.equal(mixer.json.data.channels, 1, 'mixer 输出端口恒 1');
  assert.equal(mixer.json.data.inChannels, 2, 'mixer 默认 2 路输入');

  const out = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'device', device: { id: 'hw_spk', name: 'Speakers' } });
  assert.equal(out.status, 201);

  const bad = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'bogus' });
  assert.equal(bad.status, 400);

  const patched = await api('PATCH', `/api/profiles/${p.id}/nodes/${mixer.json.data.id}`, { volume: 0.25, muted: true, x: 42, y: 7, filterType: 'lowpass' });
  assert.equal(patched.json.data.params.volume, 0.25);
  assert.equal(patched.json.data.params.muted, true);
  assert.equal(patched.json.data.x, 42);
  assert.equal(patched.json.data.params.filterType, undefined, 'mixer 无 filterType');

  const noNode = await api('PATCH', `/api/profiles/${p.id}/nodes/nd_nope`, { volume: 1 });
  assert.equal(noNode.status, 404);

  const del = await api('DELETE', `/api/profiles/${p.id}/nodes/${out.json.data.id}`);
  assert.equal(del.status, 200);
  await api('DELETE', `/api/profiles/${p.id}`);
});

test('edge CRUD + 校验 + muted PATCH over HTTP', async () => {
  const p = (await api('POST', '/api/profiles', { name: 'Edges API' })).json.data;
  const src = (await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'input', device: { id: 'hw_mic', name: 'Mic' } })).json.data;
  const mix = (await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'mixer' })).json.data;
  const out = (await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'device', device: { id: 'hw_spk', name: 'Spk' } })).json.data;

  const e1 = await api('POST', `/api/profiles/${p.id}/edges`, { from: { node: src.id, ch: 0 }, to: { node: mix.id, ch: 0 } });
  assert.equal(e1.status, 201);
  assert.ok(e1.json.data.id.startsWith('ed_'));

  const dup = await api('POST', `/api/profiles/${p.id}/edges`, { from: { node: src.id, ch: 0 }, to: { node: mix.id, ch: 0 } });
  assert.equal(dup.status, 400);
  assert.match(dup.json.error, /已存在/);

  const range = await api('POST', `/api/profiles/${p.id}/edges`, { from: { node: src.id, ch: 9 }, to: { node: mix.id, ch: 0 } });
  assert.equal(range.status, 400);
  assert.match(range.json.error, /端口越界/);

  await api('POST', `/api/profiles/${p.id}/edges`, { from: { node: mix.id, ch: 0 }, to: { node: out.id, ch: 0 } });
  const cycle = await api('POST', `/api/profiles/${p.id}/edges`, { from: { node: out.id, ch: 0 }, to: { node: mix.id, ch: 1 } });
  assert.equal(cycle.status, 400);
  assert.match(cycle.json.error, /没有输出端口/);

  // 连线静音（点击绿线）：PATCH muted
  const muted = await api('PATCH', `/api/profiles/${p.id}/edges/${e1.json.data.id}`, { muted: true });
  assert.equal(muted.json.data.muted, true);
  const detail = await api('GET', `/api/profiles/${p.id}`);
  assert.equal(detail.json.data.edges.find((x) => x.id === e1.json.data.id).muted, true);
  const unmuted = await api('PATCH', `/api/profiles/${p.id}/edges/${e1.json.data.id}`, { muted: false });
  assert.notEqual(unmuted.json.data.muted, true);

  const del = await api('DELETE', `/api/profiles/${p.id}/edges/${e1.json.data.id}`);
  assert.equal(del.json.data.removed, e1.json.data.id);
  await api('DELETE', `/api/profiles/${p.id}`);
});

test('仅配置模式：无假设备回退（无核时最多一次性 helper，无 system_profiler/内置表）', async () => {
  const phys = await api('GET', '/api/physical');
  assert.equal(phys.status, 200);
  assert.ok(Array.isArray(phys.json.data.inputs) && Array.isArray(phys.json.data.outputs));
  // 不再有 FALLBACK_INPUTS/OUTPUTS 假设备（hw_mic_builtin 等）
  assert.ok(!phys.json.data.inputs.some((d) => d.id === 'hw_mic_builtin' || d.id === 'hw_linein'), '无内置假输入');
  assert.ok(!phys.json.data.outputs.some((d) => d.id === 'hw_out_builtin' || d.id === 'hw_headphones'), '无内置假输出');
  // 无核（常驻 core 未启动）→ 应用表为空（不再有 FALLBACK_APPS）
  const apps = await api('GET', '/api/apps');
  assert.deepEqual(apps.json.data, [], '无核 → 空应用表');
});

test('tone/record 需要音频核；tap 返回节点电平结构（配置模式全 0）', async () => {
  const p = (await api('POST', '/api/profiles', { name: 'Audio API' })).json.data;
  await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'input', device: { id: 'hw_mic', name: 'Mic' } });

  const tone = await api('POST', '/api/audio/tone', { profileId: p.id, freq: 440, ms: 150 });
  assert.equal(tone.status, 400);
  assert.match(tone.json.error, /音频核/);

  const tap = await api('GET', `/api/audio/tap/${p.id}`);
  assert.equal(tap.status, 200);
  const nodes = Object.values(tap.json.data.nodes);
  assert.ok(nodes.length === 1);
  assert.equal(nodes[0].in, 0);
  assert.equal(nodes[0].out, 0);

  const rec = await api('POST', '/api/record/start', { nodeId: 'nd_x' });
  assert.equal(rec.status, 400);
  await api('DELETE', `/api/profiles/${p.id}`);
});

test('SSE stream delivers profiles + levels events', async () => {
  const controller = new AbortController();
  const res = await fetch(base + '/api/events', { signal: controller.signal });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const events = [];
  const readUntil = async (predicate) => {
    for (let i = 0; i < 30 && !predicate(); i++) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const chunk = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const ev = {};
        for (const line of chunk.split('\n')) {
          if (line.startsWith('event: ')) ev.event = line.slice(7);
          if (line.startsWith('data: ')) ev.data = line.slice(6);
        }
        if (ev.event) events.push(ev);
      }
    }
  };
  await readUntil(() => events.some((e) => e.event === 'hello'));
  await api('POST', '/api/profiles', { name: 'SSE Test' });
  await readUntil(() => events.some((e) => e.event === 'profiles'));
  assert.ok(events.some((e) => e.event === 'profiles' && JSON.parse(e.data).profiles.some((p) => p.name === 'SSE Test')));
  controller.abort();
});

test('invalid JSON body yields 400; unknown route 404', async () => {
  const res = await fetch(base + '/api/profiles', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{oops',
  });
  assert.equal(res.status, 400);
  const json = await res.json();
  assert.match(json.error, /invalid JSON/);
  const { status } = await api('GET', '/api/nope');
  assert.equal(status, 404);
});

test('用户偏好：GET/PUT /api/preferences（布尔白名单 + 未知键忽略 + SSE 广播）', async () => {
  const initial = await api('GET', '/api/preferences');
  assert.equal(initial.status, 200);
  assert.equal(initial.json.ok, true);
  // 默认值与 GUI localStorage 默认一致（否则服务端空值会反向覆盖客户端）
  assert.deepEqual(initial.json.data, { flowAnim: true, meters: true, selfNode: false, autoOnboard: true, goalGuide: true, allowDeleteActive: false,
    pluginClap: true, pluginAu: true, pluginLv2: true, pluginVst3: true });

  // SSE：PUT 偏好应广播 preferences 事件（多端同步）
  const controller = new AbortController();
  const events = [];
  const readerPromise = (async () => {
    const res = await fetch(base + '/api/events', { signal: controller.signal });
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const ev = {};
          for (const line of chunk.split('\n')) {
            if (line.startsWith('event: ')) ev.event = line.slice(7);
            if (line.startsWith('data: ')) ev.data = line.slice(6);
          }
          if (ev.event) events.push(ev);
        }
      }
    } catch { /* aborted */ }
  })();
  await new Promise((r) => setTimeout(r, 300)); // 等 hello

  const put = await api('PUT', '/api/preferences', { meters: true, selfNode: true, evil: 'hack', lang: 'en' });
  assert.equal(put.status, 200);
  assert.deepEqual(put.json.data, { flowAnim: true, meters: true, selfNode: true, autoOnboard: true, goalGuide: true, allowDeleteActive: false,
    pluginClap: true, pluginAu: true, pluginLv2: true, pluginVst3: true });

  const deadline = Date.now() + 5000;
  while (!events.some((e) => e.event === 'preferences') && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
  }
  const prefEv = events.find((e) => e.event === 'preferences');
  assert.ok(prefEv, 'SSE preferences 事件已广播');
  assert.equal(JSON.parse(prefEv.data).meters, true);
  assert.equal(JSON.parse(prefEv.data).evil, undefined, '白名单外的键不落库');
  controller.abort();
  await readerPromise.catch(() => {});

  // 持久化：引擎 snapshot.meta携带（写盘由 debounce 完成，此处验证内存态）
  assert.equal(server.engine.getPreferences().selfNode, true);
});

test('最近事件：GET /api/events/log 环形缓冲（形状；无核环境可为空）', async () => {
  const res = await api('GET', '/api/events/log');
  assert.equal(res.status, 200);
  assert.ok(Array.isArray(res.json.data.events), 'events 为数组');
  for (const e of res.json.data.events) {
    assert.equal(typeof e.at, 'number');
    assert.equal(typeof e.msg, 'string');
  }
});

test('GUI 日志上报：POST /api/log 恒 ok（fire-and-forget 端点）', async () => {
  const res = await api('POST', '/api/log', { level: 'error', message: 'x'.repeat(900), stack: 'Error: x\n  at foo\n  at bar' });
  assert.equal(res.status, 200);
  assert.equal(res.json.data.logged, true);
  const empty = await api('POST', '/api/log', null);
  assert.equal(empty.status, 200);
});

test('POST /api/apps/pick {path}：解析 .app 路径（CFBundleExecutable，回退 bundle 名）', async () => {
  const home2 = mkdtempSync(join(tmpdir(), 'sonicanvas-pick-'));
  // XML plist（plutil 可读）
  const appDir = join(home2, 'FakePick.app');
  mkdirSync(join(appDir, 'Contents'), { recursive: true });
  writeFileSync(join(appDir, 'Contents', 'Info.plist'),
    '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>PickMe</string></dict></plist>');
  const ok1 = await api('POST', '/api/apps/pick', { path: appDir });
  assert.equal(ok1.status, 200);
  assert.deepEqual(ok1.json.data, { name: 'PickMe', path: appDir });
  // 无 Info.plist → 回退 bundle 文件名
  const appDir2 = join(home2, 'NoPlist.app');
  mkdirSync(appDir2, { recursive: true });
  const ok2 = await api('POST', '/api/apps/pick', { path: appDir2 });
  assert.equal(ok2.json.data.name, 'NoPlist');
  // 非 .app / 不存在 → 400
  const bad1 = await api('POST', '/api/apps/pick', { path: join(home2, 'foo.txt') });
  assert.equal(bad1.status, 400);
  const bad2 = await api('POST', '/api/apps/pick', { path: '/Applications/Nope.app' });
  assert.equal(bad2.status, 400);
  rmSync(home2, { recursive: true, force: true });
});

test('GET /api/apps/icon：.app 图标提取（icns→iconutil→PNG + 落盘缓存）/ 未知应用与穿越 404', async (t) => {
  // 系统自带 Calculator：应用目录按名直查 → iconutil 提取（确定性、无 QuickLook 依赖，CI 可跑）。
  // 未来系统若改为 Assets.car-only（无 icns）则按设计跳过 —— 与插件用例的环境跳过同一惯例。
  const { existsSync: ex } = await import('node:fs');
  const hasIcns = ex('/System/Applications/Calculator.app/Contents/Resources/AppIcon.icns');
  const res = await fetch(base + '/api/apps/icon?name=Calculator');
  if (!hasIcns && res.status === 404) {
    t.skip('Calculator.app 无 icns（Assets.car-only 环境）');
    return;
  }
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /image\/png/);
  const buf = Buffer.from(await res.arrayBuffer());
  assert.ok(buf.length > 1000, `PNG 过小：${buf.length}B`);
  assert.equal(buf.subarray(0, 4).toString('hex'), '89504e47', 'PNG 魔数');
  // 第二次命中磁盘缓存（同样成功；内容一致）
  const res2 = await fetch(base + '/api/apps/icon?name=Calculator');
  assert.equal(res2.status, 200);
  assert.equal(Buffer.from(await res2.arrayBuffer()).length, buf.length);
  // 未知应用 → 404（GUI <img> onerror 回退通用图形）
  assert.equal((await api('GET', '/api/apps/icon?name=NoSuchAppEver12345')).status, 404);
  // name 含路径分隔符 → 拒绝解析（防目录穿越）
  assert.equal((await api('GET', '/api/apps/icon?name=' + encodeURIComponent('../../../etc'))).status, 404);
  // 缺 name → 400
  assert.equal((await api('GET', '/api/apps/icon')).status, 400);
});

test('最近录音：/api/record/files 列表（新→旧、仅 WAV）+ /api/record/reveal 路径穿越拒绝', async () => {
  // 空目录 → 空数组
  const empty = await api('GET', '/api/record/files');
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.json.data, []);

  // 造两个 wav + 一个非 wav（应被忽略）
  const recDir = join(home, 'recordings');
  mkdirSync(recDir, { recursive: true });
  const older = new Date(Date.now() - 60_000).getTime();
  writeFileSync(join(recDir, 'a-old.wav'), Buffer.alloc(44));
  writeFileSync(join(recDir, 'b-new.wav'), Buffer.alloc(88));
  writeFileSync(join(recDir, 'notes.txt'), 'x');
  utimesSync(join(recDir, 'a-old.wav'), new Date(older), new Date(older));

  const list = await api('GET', '/api/record/files');
  assert.equal(list.status, 200);
  const names = list.json.data.map((f) => f.name);
  assert.deepEqual(names, ['b-new.wav', 'a-old.wav'], '新→旧排序，非 wav 排除');
  assert.equal(list.json.data[0].size, 88);

  // reveal：目录内文件 200；路径穿越（绝对路径/非 wav/不存在）拒绝
  const okReveal = await api('POST', '/api/record/reveal', { file: join(recDir, 'b-new.wav') });
  assert.equal(okReveal.status, 200);
  // 注意：该用例会触发一次 `open -R`（在测试环境无 Finder 也只是空操作）
  for (const bad of [
    { file: '/etc/passwd' },
    { file: join(recDir, 'notes.txt') },
    { file: join(recDir, 'missing.wav') },
    { file: '' },
  ]) {
    const r = await api('POST', '/api/record/reveal', bad);
    assert.equal(r.status, 400, `应拒绝: ${bad.file}`);
  }
});

test('security: 跨源 Origin 被拒（403）、同源/无 Origin 放行 —— 恶意网页不可驱动本机 daemon', async () => {
  // 跨源（浏览器恶意页必带 Origin）：读写全拒
  const evil = await fetch(base + '/api/health', { headers: { Origin: 'http://evil.example' } });
  assert.equal(evil.status, 403);
  const evilPost = await fetch(base + '/api/record/start', {
    method: 'POST', headers: { Origin: 'http://evil.example', 'Content-Type': 'application/json' },
    body: JSON.stringify({ nodeId: 'x' }),
  });
  assert.equal(evilPost.status, 403);
  // 同源（GUI fetch 带 Origin == 本源）：放行
  const same = await fetch(base + '/api/health', { headers: { Origin: base } });
  assert.equal(same.status, 200);
  // 无 Origin（curl/CLI/EventSource 直连）：放行
  const plain = await fetch(base + '/api/health');
  assert.equal(plain.status, 200);
  // 通配 CORS 头不再下发（跨源读面关闭）
  assert.equal(plain.headers.get('access-control-allow-origin'), null);
});

test('security: 静态文件伺服的路径穿越防护（../../ 与编码 %2e%2e 均不可越出 webRoot）', async () => {
  const up = await fetch(base + '/../../../../etc/passwd');
  assert.equal(up.status, 404);
  const enc = await fetch(base + '/..%2f..%2f..%2fetc%2fpasswd');
  assert.equal(enc.status, 404);
  const deep = await fetch(base + '/lib/../../../../../etc/hosts');
  assert.equal(deep.status, 404);
});
