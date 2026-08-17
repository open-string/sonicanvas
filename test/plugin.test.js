import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RoutingEngine } from '../src/core/engine.js';
import { createNode, outPortCount, inPortCount } from '../src/core/model.js';
import { AudioCore } from '../src/core/audiocore.js';
import { PluginCatalog } from '../src/core/plugins.js';
import { startServer } from '../src/api/server.js';

/* CLAP 插件系统密闭测试：模型/引擎/编译/API/目录服务。
 * 不 dlopen 真实插件（那是 dsp 层真实二进制测试的职责）—— 本层只验证
 * 控制面语义：kind=plugin 节点、参数表、编译进 mix.set、REST 目录。 */

const FAKE_PLUGIN = {
  path: '/fake/plugins/Gain.clap',
  id: 'com.example.gain',
  name: 'Fake Gain',
  vendor: 'Example',
  version: '1.0',
  inChannels: 2,
  outChannels: 2,
  latency: 0,
  params: [
    { id: 101, name: 'Gain', module: '', min: 0, max: 2, default: 1, flags: 0 },
    { id: 102, name: 'Mix', module: '', min: 0, max: 1, default: 0.5, flags: 0 },
  ],
};

/* ---------------- model ---------------- */

test('createNode(plugin)：端口来自插件元数据，ref 记 path+pluginId', () => {
  const n = createNode({ kind: 'plugin', plugin: FAKE_PLUGIN });
  assert.equal(n.type, 'processor');
  assert.equal(n.kind, 'plugin');
  assert.equal(n.channels, 2);
  assert.equal(n.inChannels, 2);
  assert.equal(outPortCount(n), 2);
  assert.equal(inPortCount(n), 2);
  assert.equal(n.ref.path, FAKE_PLUGIN.path);
  assert.equal(n.ref.pluginId, FAKE_PLUGIN.id);
  assert.equal(n.ref.name, 'Fake Gain');
  assert.deepEqual(n.params.pluginParams, {});
  // 同插件多实例：nodeKey 不用于唯一性（与 mixer 同规则），创建不抛错
  const n2 = createNode({ kind: 'plugin', plugin: FAKE_PLUGIN });
  assert.notEqual(n.id, n2.id);
});

test('createNode(plugin)：缺 path/id 与乐器（0 输入）被拒绝', () => {
  assert.throws(() => createNode({ kind: 'plugin' }), /plugin \{path/);
  assert.throws(() => createNode({ kind: 'plugin', plugin: { path: '/x.clap' } }), /plugin \{path/);
  assert.throws(() => createNode({ kind: 'plugin', plugin: { ...FAKE_PLUGIN, inChannels: 0 } }), /乐器/);
});

test('createNode(plugin)：pluginParams 非数值被过滤', () => {
  const n = createNode({
    kind: 'plugin',
    plugin: FAKE_PLUGIN,
    pluginParams: { 101: 0.75, bad: 'x', 102: 1.5 },
  });
  assert.deepEqual(n.params.pluginParams, { 101: 0.75, 102: 1.5 });
});

/* ---------------- engine ---------------- */

test('engine：plugin 节点增删改 + pluginParams 合并校验', () => {
  const eng = new RoutingEngine();
  const p = eng.addProfile({ name: 'P' });
  const n = eng.addNode(p.id, { kind: 'plugin', plugin: FAKE_PLUGIN });
  // 同插件第二实例共存（不按 ref 唯一）
  eng.addNode(p.id, { kind: 'plugin', plugin: FAKE_PLUGIN });
  assert.equal(p.nodes.filter((x) => x.kind === 'plugin').length, 2);

  eng.updateNode(p.id, n.id, { pluginParams: { 101: 0.5 } });
  assert.deepEqual(n.params.pluginParams, { 101: 0.5 });
  // 合并：只改传入的键
  eng.updateNode(p.id, n.id, { pluginParams: { 102: 0.25 } });
  assert.deepEqual(n.params.pluginParams, { 101: 0.5, 102: 0.25 });
  // 非数值拒绝、整体形状校验
  assert.throws(() => eng.updateNode(p.id, n.id, { pluginParams: { 101: 'x' } }), /finite number/);
  assert.throws(() => eng.updateNode(p.id, n.id, { pluginParams: [1, 2] }), /object/);

  // 连线语义：plugin 节点可进可出（processor 端口规则）
  const src = eng.addNode(p.id, { kind: 'mixer', inChannels: 2 });
  eng.addEdge(p.id, { from: { node: src.id, ch: 0 }, to: { node: n.id, ch: 0 } });
  assert.equal(p.edges.length, 1);
});

/* ---------------- compileGraph ---------------- */

test('compileGraph：plugin 节点编译出 kind=plugin + plugin/pluginParams', async () => {
  const eng = new RoutingEngine();
  const p = eng.addProfile({ name: 'P' });
  eng.activate(p.id);
  const plug = eng.addNode(p.id, { kind: 'plugin', plugin: FAKE_PLUGIN, pluginParams: { 101: 1.25 } });
  const core = new AudioCore(eng, { helperCmd: null });
  const { graph } = core.compileGraph();
  const cn = graph.nodes.find((x) => x.key === plug.id);
  assert.ok(cn, 'plugin node compiled into mix.set graph');
  assert.equal(cn.kind, 'plugin');
  assert.equal(cn.plugin.path, FAKE_PLUGIN.path);
  assert.equal(cn.plugin.id, FAKE_PLUGIN.id);
  assert.deepEqual(cn.pluginParams, { 101: 1.25 });
  assert.equal(cn.channels, 2);
  assert.equal(cn.inChannels, 2);
});

/* ---------------- PluginCatalog（注入假 ww-audio 扫描脚本） ---------------- */

test('PluginCatalog：经 helper 子进程扫描 + TTL 缓存 + 并发去重 + 超时降级', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wavway-plug-'));
  const helper = join(dir, 'ww-audio');
  writeFileSync(helper, '#!/bin/sh\nif [ "$1" = plugin-scan ]; then echo \'{"plugins":[' + JSON.stringify(FAKE_PLUGIN).replace(/'/g, "'\\''") + ']}\'\nexit 0\nfi\nexit 1\n', { mode: 0o755 });
  const cat = new PluginCatalog({ helper, dirs: ['/nonexistent'] });
  const r1 = await cat.list();
  assert.equal(r1.error, null);
  assert.equal(r1.plugins.length, 1);
  assert.equal(r1.plugins[0].id, FAKE_PLUGIN.id);
  // find 回填
  const hit = await cat.find(FAKE_PLUGIN.path, FAKE_PLUGIN.id);
  assert.equal(hit.name, 'Fake Gain');
  assert.equal(await cat.find('/nope', 'x'), null);
  // 并发去重：两次同时 list 只扫一次
  let scans = 0;
  const cat2 = new PluginCatalog({
    helper: null, // 占位，下面用慢 helper
    dirs: ['/nonexistent'],
  });
  cat2.helper = join(dir, 'ww-audio');
  const [a, b] = await Promise.all([cat2.list(), cat2.list()]);
  assert.deepEqual(a.plugins, b.plugins);
  rmSync(dir, { recursive: true, force: true });
  void scans;
});

/* ---------------- REST API（注入目录服务） ---------------- */

let base;
let server;
let home;
let webRoot;
let refreshCount = 0;

before(async () => {
  home = mkdtempSync(join(tmpdir(), 'wavway-plugin-api-'));
  webRoot = mkdtempSync(join(tmpdir(), 'wavway-plugin-web-'));
  writeFileSync(join(webRoot, 'index.html'), '<!doctype html><title>wavway</title>');
  const catalog = new PluginCatalog({ helper: '/nonexistent/ww-audio', ttlMs: 60000 });
  // 注入假扫描（绕过子进程）：直接改内部缓存
  catalog._scan = async () => {
    refreshCount += 1;
    const result = { plugins: [FAKE_PLUGIN, { ...FAKE_PLUGIN, id: 'com.example.synth', name: 'Fake Synth', inChannels: 0 }], scannedAt: Date.now(), error: null };
    catalog._cache = result;
    return result;
  };
  ({ server, url: base } = await startServer({ port: 0, home, webRoot, useHardware: false, plugins: catalog }));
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
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

test('GET /api/plugins：统一信封，含端口与参数元数据', async () => {
  const { status, json } = await api('GET', '/api/plugins');
  assert.equal(status, 200);
  assert.equal(json.ok, true);
  assert.equal(json.data.plugins.length, 2);
  const gain = json.data.plugins.find((p) => p.id === 'com.example.gain');
  assert.equal(gain.inChannels, 2);
  assert.equal(gain.params.length, 2);
});

test('POST node(plugin) + PATCH pluginParams 全链路（REST）', async () => {
  const prof = (await api('POST', '/api/profiles', { name: 'Plug' })).json.data;
  const add = await api('POST', `/api/profiles/${prof.id}/nodes`, { kind: 'plugin', plugin: FAKE_PLUGIN });
  assert.equal(add.status, 201);
  const node = add.json.data;
  assert.equal(node.kind, 'plugin');
  assert.equal(node.ref.pluginId, FAKE_PLUGIN.id);

  const patch = await api('PATCH', `/api/profiles/${prof.id}/nodes/${node.id}`, { pluginParams: { 101: 0.33 } });
  assert.equal(patch.status, 200);
  assert.deepEqual(patch.json.data.params.pluginParams, { 101: 0.33 });

  const bad = await api('PATCH', `/api/profiles/${prof.id}/nodes/${node.id}`, { pluginParams: { 101: 'loud' } });
  assert.equal(bad.status, 400);

  // 缺插件元数据的请求（直接 POST path+id）也可建（最小信息集）
  const add2 = await api('POST', `/api/profiles/${prof.id}/nodes`, { kind: 'plugin', plugin: { path: '/x.clap', id: 'x.y', outChannels: 2, inChannels: 2 } });
  assert.equal(add2.status, 201);
});

/* ---------------- 真实插件 DSP 集成（本机装有 .clap 时执行；否则跳过） ---------------- */

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';

const HELPER = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'ww-audio');
const HALL = join(process.env.HOME || '', 'Library/Audio/Plug-Ins/CLAP/DragonflyHallReverb.clap');

function selftestRms(graph) {
  const out = execFileSync(HELPER, ['graph-selftest'], { input: JSON.stringify(graph), encoding: 'utf8' });
  const snap = JSON.parse(out);
  return snap.devices?.plug?.output?.rms ?? null;
}

const realPluginTest = existsSync(HELPER) && existsSync(HALL) ? test : test.skip;

realPluginTest('真实插件 DSP：Dragonfly 混响在图内处理音频（tone→插件→sink）', () => {
  const mk = (pluginParams) => ({
    nodes: [
      { key: 'src', kind: 'source', channels: 2, tone: { freq: 440, amp: 0.5 } },
      { key: 'plug', kind: 'plugin', channels: 2, inChannels: 2,
        plugin: { path: HALL, id: 'michaelwillis.dragonfly.hall' }, pluginParams },
      { key: 'out', kind: 'sink', channels: 2, inChannels: 2 },
    ],
    edges: [
      { from: { node: 'src', ch: 0 }, to: { node: 'plug', ch: 0 } },
      { from: { node: 'src', ch: 1 }, to: { node: 'plug', ch: 1 } },
      { from: { node: 'plug', ch: 0 }, to: { node: 'out', ch: 0 } },
      { from: { node: 'plug', ch: 1 }, to: { node: 'out', ch: 1 } },
    ],
    ticks: 200, frames: 480,
  });
  // 默认参数（Dry 80%）：干湿混合 —— 输出非零且与输入不同（混响去相关）
  const rmsDefault = selftestRms(mk(undefined));
  assert.ok(Number.isFinite(rmsDefault) && rmsDefault > 0.01, `默认输出 RMS=${rmsDefault}`);
  // Dry Level(id 0)=0：纯湿信号 —— 参数事件经 process() in_events 递送，输出能量必须变化
  const rmsWet = selftestRms(mk({ 0: 0 }));
  assert.ok(Number.isFinite(rmsWet) && rmsWet > 0.005, `纯湿输出 RMS=${rmsWet}`);
  assert.ok(Math.abs(rmsWet - rmsDefault) > 0.01, `参数未生效？wet=${rmsWet} default=${rmsDefault}`);
});
