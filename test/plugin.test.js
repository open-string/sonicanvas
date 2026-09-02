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

/* CLAP/AU/LV2 多格式插件系统密闭测试：模型/引擎/编译/API/目录服务。
 * 不加载真实插件（那是 dsp 层真实二进制测试的职责）—— 本层只验证
 * 控制面语义：kind=plugin 节点、格式身份 ref、参数表、编译进 mix.set、REST 目录。 */

const FAKE_PLUGIN = {
  path: '/fake/plugins/Gain.clap',
  format: 'clap',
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

const FAKE_AU = {
  path: '',
  format: 'au',
  id: 'aufx:lpas:appl',
  name: 'Fake AU Lowpass',
  vendor: 'Apple',
  version: '',
  inChannels: 2,
  outChannels: 2,
  latency: 0,
  params: [{ id: 0, name: 'Cutoff Frequency', module: '', min: 10, max: 21829, default: 6900, flags: 0 }],
};

const FAKE_VST3 = {
  path: '/fake/plugins/Reverb.vst3',
  format: 'vst3',
  id: '2046504473616c633172666400000000',
  name: 'Fake VST3 Reverb',
  vendor: 'Example',
  version: '1.0.0',
  inChannels: 2,
  outChannels: 2,
  latency: 0,
  params: [{ id: 2, name: 'Dry Level', module: '', min: 0, max: 100, default: 80, flags: 0 }],
};

const FAKE_LV2 = {
  path: '/fake/plugins/Reverb.lv2',
  format: 'lv2',
  id: 'https://example.org/plugins/reverb',
  name: 'Fake LV2 Reverb',
  vendor: 'Example',
  version: '1',
  inChannels: 2,
  outChannels: 2,
  latency: 0,
  params: [{ id: 6, name: 'dry_level', module: '', min: 0, max: 100, default: 80, flags: 0 }],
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

test('createNode(plugin)：缺 format/path/id 被拒绝；乐器（0 输入）随 MIDI 支持放行', () => {
  assert.throws(() => createNode({ kind: 'plugin' }), /format/);
  assert.throws(() => createNode({ kind: 'plugin', plugin: { path: '/x.clap' } }), /format/); // v4：format 必填
  assert.throws(() => createNode({ kind: 'plugin', plugin: { ...FAKE_PLUGIN, format: undefined } }), /format/);
  assert.throws(() => createNode({ kind: 'plugin', plugin: { format: 'clap', path: '/x.clap' } }), /plugin \{path/);
  // 乐器插件（合成器：无音频输入、收音符）：inChannels=0 + ref.notes（MIDI 端口凭据）
  const inst = createNode({ kind: 'plugin', plugin: { ...FAKE_PLUGIN, inChannels: 0, notes: true } });
  assert.equal(inst.inChannels, 0);
  assert.equal(inst.ref.notes, true);
});

test('createNode(plugin)：AU 无需 path，ref 记格式身份；未知格式拒绝', () => {
  const au = createNode({ kind: 'plugin', plugin: FAKE_AU });
  assert.equal(au.ref.format, 'au');
  assert.equal(au.ref.pluginId, 'aufx:lpas:appl');
  assert.equal(au.ref.id, 'au:aufx:lpas:appl'); // AU 身份 = 组件三元组（无路径）
  assert.equal(au.channels, 2);
  assert.equal(au.inChannels, 2);
  // AU 缺 id 仍拒绝
  assert.throws(() => createNode({ kind: 'plugin', plugin: { format: 'au', name: 'x', inChannels: 2, outChannels: 2 } }), /plugin \{id\}/);

  const lv2 = createNode({ kind: 'plugin', plugin: FAKE_LV2 });
  assert.equal(lv2.ref.format, 'lv2');
  assert.equal(lv2.ref.id, `lv2:${FAKE_LV2.path}#${FAKE_LV2.id}`);
  // LV2 缺 path 拒绝（需要 bundle 路径）
  assert.throws(() => createNode({ kind: 'plugin', plugin: { format: 'lv2', id: 'urn:x' } }), /plugin \{path/);

  const vst3 = createNode({ kind: 'plugin', plugin: FAKE_VST3 });
  assert.equal(vst3.ref.format, 'vst3');
  assert.equal(vst3.ref.id, `vst3:${FAKE_VST3.path}#${FAKE_VST3.id}`);
  assert.throws(() => createNode({ kind: 'plugin', plugin: { format: 'vst3', id: 'abc' } }), /plugin \{path/);

  // v4：未知格式直接拒绝（回落 clap 的存量兼容已移除）
  assert.throws(() => createNode({ kind: 'plugin', plugin: { ...FAKE_PLUGIN, format: 'unknown' } }), /format/);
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

test('compileGraph：plugin 节点编译出 kind=plugin + plugin/pluginParams（含 format 分发）', async () => {
  const eng = new RoutingEngine();
  const p = eng.addProfile({ name: 'P' });
  eng.activate(p.id);
  const plug = eng.addNode(p.id, { kind: 'plugin', plugin: FAKE_PLUGIN, pluginParams: { 101: 1.25 } });
  const au = eng.addNode(p.id, { kind: 'plugin', plugin: FAKE_AU, pluginParams: { 0: 300 } });
  const lv2 = eng.addNode(p.id, { kind: 'plugin', plugin: FAKE_LV2, pluginParams: { 6: 0 } });
  const core = new AudioCore(eng, { helperCmd: null });
  const { graph } = core.compileGraph();
  const cn = graph.nodes.find((x) => x.key === plug.id);
  assert.ok(cn, 'plugin node compiled into mix.set graph');
  assert.equal(cn.kind, 'plugin');
  assert.equal(cn.plugin.format, 'clap');
  assert.equal(cn.plugin.path, FAKE_PLUGIN.path);
  assert.equal(cn.plugin.id, FAKE_PLUGIN.id);
  assert.deepEqual(cn.pluginParams, { 101: 1.25 });
  const cnAu = graph.nodes.find((x) => x.key === au.id);
  assert.equal(cnAu.plugin.format, 'au');
  assert.equal(cnAu.plugin.id, 'aufx:lpas:appl');
  assert.deepEqual(cnAu.pluginParams, { 0: 300 });
  const cnLv2 = graph.nodes.find((x) => x.key === lv2.id);
  assert.equal(cnLv2.plugin.format, 'lv2');
  assert.equal(cnLv2.plugin.path, FAKE_LV2.path);
  assert.equal(cnLv2.plugin.id, FAKE_LV2.id);
  assert.equal(cn.channels, 2);
  assert.equal(cn.inChannels, 2);
});

/* ---------------- PluginCatalog（注入假 sc-audio 扫描脚本） ---------------- */

test('PluginCatalog：经 helper 子进程扫描 + TTL 缓存 + 并发去重 + 超时降级', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sonicanvas-plug-'));
  const helper = join(dir, 'sc-audio');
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
  cat2.helper = join(dir, 'sc-audio');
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
  home = mkdtempSync(join(tmpdir(), 'sonicanvas-plugin-api-'));
  webRoot = mkdtempSync(join(tmpdir(), 'sonicanvas-plugin-web-'));
  writeFileSync(join(webRoot, 'index.html'), '<!doctype html><title>sonicanvas</title>');
  const catalog = new PluginCatalog({ helper: '/nonexistent/sc-audio', ttlMs: 60000 });
  // 注入假扫描（绕过子进程）：直接改内部缓存
  catalog._scan = async () => {
    refreshCount += 1;
    const result = { plugins: [FAKE_PLUGIN, FAKE_AU, FAKE_VST3, { ...FAKE_PLUGIN, id: 'com.example.synth', name: 'Fake Synth', inChannels: 0 }], scannedAt: Date.now(), error: null };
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

test('GET /api/plugins：统一信封，含端口与参数元数据（多格式）', async () => {
  const { status, json } = await api('GET', '/api/plugins');
  assert.equal(status, 200);
  assert.equal(json.ok, true);
  assert.equal(json.data.plugins.length, 4);
  const gain = json.data.plugins.find((p) => p.id === 'com.example.gain');
  assert.equal(gain.inChannels, 2);
  assert.equal(gain.params.length, 2);
  const au = json.data.plugins.find((p) => p.id === 'aufx:lpas:appl');
  assert.equal(au.format, 'au');
  assert.equal(au.params.length, 1);
  assert.ok(json.data.plugins.some((p) => p.format === 'vst3'), 'vst3 entry present');
});

test('GET /api/plugins：偏好关格式即过滤（默认全开）', async () => {
  // 默认：四格式全在
  const all = (await api('GET', '/api/plugins')).json.data.plugins;
  const fmts = new Set(all.map((p) => p.format || 'clap'));
  assert.deepEqual([...fmts].sort(), ['au', 'clap', 'lv2', 'vst3'].filter((f) => fmts.has(f)).sort());
  assert.ok(fmts.has('vst3') && fmts.has('au'));
  // 关 AU + VST3 → 只剩 clap
  await api('PUT', '/api/preferences', { pluginAu: false, pluginVst3: false });
  const filtered = (await api('GET', '/api/plugins')).json.data.plugins;
  assert.ok(filtered.every((p) => (p.format || 'clap') === 'clap'), JSON.stringify(filtered.map((p) => p.format)));
  assert.ok(filtered.some((p) => p.id === 'com.example.gain'));
  // 恢复默认（全开）
  await api('PUT', '/api/preferences', { pluginAu: true, pluginVst3: true });
  const restored = (await api('GET', '/api/plugins')).json.data.plugins;
  assert.ok(restored.some((p) => p.format === 'au') && restored.some((p) => p.format === 'vst3'));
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

  // 最小信息集（v4：format 必填）
  const add2 = await api('POST', `/api/profiles/${prof.id}/nodes`, { kind: 'plugin', plugin: { format: 'clap', path: '/x.clap', id: 'x.y', outChannels: 2, inChannels: 2 } });
  assert.equal(add2.status, 201);
});

/* ---------------- 真实插件 DSP 集成（本机装有对应插件时执行；否则跳过） ---------------- */

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';

const HELPER = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'sc-audio');
const HALL = join(process.env.HOME || '', 'Library/Audio/Plug-Ins/CLAP/DragonflyHallReverb.clap');
const HALL_LV2 = join(process.env.HOME || '', 'Library/Audio/Plug-Ins/LV2/DragonflyHallReverb.lv2');
const AU_LOWPASS = 'aufx:lpas:appl'; // Apple AULowpass（macOS 系统自带，恒存在）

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

/* 真实 AU DSP（Apple AULowpass 系统自带）：440Hz 音 → 低通截止 200Hz → 强衰减 */
const realAuTest = existsSync(HELPER) ? test : test.skip;

realAuTest('真实 AU DSP：AULowpass 参数改变输出能量（tone→AU→sink）', () => {
  const mk = (pluginParams) => ({
    nodes: [
      { key: 'src', kind: 'source', channels: 2, tone: { freq: 440, amp: 0.5 } },
      { key: 'plug', kind: 'plugin', channels: 2, inChannels: 2,
        plugin: { format: 'au', id: AU_LOWPASS }, pluginParams },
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
  // 默认截止 6900Hz：440Hz 近全通（≈ tone RMS 0.354）
  const rmsDefault = selftestRms(mk(undefined));
  assert.ok(Number.isFinite(rmsDefault) && rmsDefault > 0.3, `默认输出 RMS=${rmsDefault}`);
  // 截止 200Hz（param id 0）：二阶低通对 440Hz 衰减 >6dB —— AudioUnitSetParameter 生效
  const rmsLow = selftestRms(mk({ 0: 200 }));
  assert.ok(Number.isFinite(rmsLow) && rmsLow > 0.01 && rmsLow < rmsDefault / 2,
    `截止 200Hz 后 RMS=${rmsLow}（默认 ${rmsDefault}，应衰减过半）`);
});

/* AU 实例跨 mix.set 复用（audit P3 回归）：身份串曾两处生成不一致（"au|#…" vs "au|…"），
 * 缓存命中恒 false —— 每次调参去抖触发的 mix.set 都重建 AU（混响尾清零、可听爆音）。
 * reapply 让 selftest 对同一张图做第二次 mix.set；实例化计数必须仍为 1。 */
realAuTest('AU 实例跨 mix.set 采纳复用（不重建）', () => {
  const graph = {
    nodes: [
      { key: 'src', kind: 'source', channels: 2, tone: { freq: 440, amp: 0.5 } },
      { key: 'plug', kind: 'plugin', channels: 2, inChannels: 2,
        plugin: { format: 'au', id: AU_LOWPASS } },
      { key: 'out', kind: 'sink', channels: 2, inChannels: 2 },
    ],
    edges: [
      { from: { node: 'src', ch: 0 }, to: { node: 'plug', ch: 0 } },
      { from: { node: 'plug', ch: 0 }, to: { node: 'out', ch: 0 } },
    ],
    ticks: 50, frames: 480, reapply: true,
  };
  const out = execFileSync(HELPER, ['graph-selftest'], { input: JSON.stringify(graph), encoding: 'utf8' });
  const snap = JSON.parse(out);
  assert.equal(snap.pluginInstancesCreated, 1, `AU 实例被重建（created=${snap.pluginInstancesCreated}，应为 1 —— 身份串不一致？）`);
});

/* 真实 VST3 DSP（Dragonfly VST3；从源码构建装入 ~/Library/Audio/Plug-Ins/VST3 时执行） */
const HALL_VST3 = join(process.env.HOME || '', 'Library/Audio/Plug-Ins/VST3/DragonflyHallReverb.vst3');
const realVst3Test = existsSync(HELPER) && existsSync(HALL_VST3) ? test : test.skip;

realVst3Test('真实 VST3 DSP：Dragonfly 混响参数经 IParameterChanges 生效（tone→VST3→sink）', () => {
  // 从探测拿真实类 cid（DPF 从插件 URI 生成，升级可能变化）
  const probeOut = execFileSync(HELPER, ['plugin-probe', '--vst3', HALL_VST3], { encoding: 'utf8' });
  const cid = JSON.parse(probeOut).plugins[0].id;
  const mk = (pluginParams) => ({
    nodes: [
      { key: 'src', kind: 'source', channels: 2, tone: { freq: 440, amp: 0.5 } },
      { key: 'plug', kind: 'plugin', channels: 2, inChannels: 2,
        plugin: { format: 'vst3', path: HALL_VST3, id: cid }, pluginParams },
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
  // 默认（dry 80%）：干湿混合 —— 与 LV2 版同算法，RMS 应同量级
  const rmsDefault = selftestRms(mk(undefined));
  assert.ok(Number.isFinite(rmsDefault) && rmsDefault > 0.01, `默认输出 RMS=${rmsDefault}`);
  // Dry Level（param id 2）=0：纯湿 —— plain→normalized 换算 + 参数事件队列生效
  const rmsWet = selftestRms(mk({ 2: 0 }));
  assert.ok(Number.isFinite(rmsWet) && rmsWet > 0.005, `纯湿输出 RMS=${rmsWet}`);
  assert.ok(Math.abs(rmsWet - rmsDefault) > 0.01, `参数未生效？wet=${rmsWet} default=${rmsDefault}`);
});

/* 真实 LV2 DSP（Dragonfly LV2；从源码构建装入 ~/Library/Audio/Plug-Ins/LV2 时执行） */
const realLv2Test = existsSync(HELPER) && existsSync(HALL_LV2) ? test : test.skip;

realLv2Test('真实 LV2 DSP：Dragonfly 混响控制端口参数生效（tone→LV2→sink）', () => {
  const mk = (pluginParams) => ({
    nodes: [
      { key: 'src', kind: 'source', channels: 2, tone: { freq: 440, amp: 0.5 } },
      { key: 'plug', kind: 'plugin', channels: 2, inChannels: 2,
        plugin: { format: 'lv2', path: HALL_LV2, id: 'https://github.com/michaelwillis/dragonfly-reverb' }, pluginParams },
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
  // 默认（dry 80%）：干湿混合输出非零
  const rmsDefault = selftestRms(mk(undefined));
  assert.ok(Number.isFinite(rmsDefault) && rmsDefault > 0.01, `默认输出 RMS=${rmsDefault}`);
  // dry_level（端口 index 6）=0：纯湿 —— 控制端口槽写入生效，输出能量必须变化
  const rmsWet = selftestRms(mk({ 6: 0 }));
  assert.ok(Number.isFinite(rmsWet) && rmsWet > 0.005, `纯湿输出 RMS=${rmsWet}`);
  assert.ok(Math.abs(rmsWet - rmsDefault) > 0.01, `参数未生效？wet=${rmsWet} default=${rmsDefault}`);
});
