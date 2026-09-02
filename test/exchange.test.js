import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RoutingEngine } from '../src/core/engine.js';
import { startServer } from '../src/api/server.js';

/* Profile 导出/导入：engine importProfile（id 全重生成/重名后缀/坏载荷拒绝/悬边丢弃）
 * + REST（export 原始 JSON 附件头 / import 重建往返）。 */

let home;
let server;
let base;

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
  home = mkdtempSync(join(tmpdir(), 'sonicanvas-ex-'));
  ({ server } = await startServer({ port: 0, host: '127.0.0.1', home, useHardware: false, autolife: false }));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await server.shutdown();
  rmSync(home, { recursive: true, force: true });
});

test('engine：导入重建（节点/连线数保留、id 全部重生成、参数/位置原样）', () => {
  const eng = new RoutingEngine({});
  const src = eng.addProfile({ name: '原' });
  const a = eng.addNode(src.id, { kind: 'mixer', inChannels: 4, volume: 0.6, x: 33, y: 44 });
  const b = eng.addNode(src.id, { kind: 'recorder', x: 300, y: 60 });
  eng.addEdge(src.id, { from: { node: a.id, ch: 0 }, to: { node: b.id, ch: 0 } });
  const imported = eng.importProfile({ name: '导入', nodes: src.nodes, edges: src.edges });
  assert.notEqual(imported.id, src.id);
  assert.equal(imported.nodes.length, 2);
  assert.equal(imported.edges.length, 1);
  assert.notEqual(imported.nodes[0].id, a.id); // id 重生成
  assert.equal(imported.edges[0].from.node, imported.nodes[0].id); // 边指向重映射后的节点
  const mix = imported.nodes.find((n) => n.kind === 'mixer');
  assert.equal(mix.params.volume, 0.6); // 参数保留
  assert.equal(mix.x, 33);
});

test('engine：重名自动加序号；悬边（指向不存在节点）被丢弃；坏载荷拒绝', () => {
  const eng = new RoutingEngine({});
  eng.addProfile({ name: 'X' });
  const p1 = eng.importProfile({ name: 'X', nodes: [], edges: [] });
  assert.equal(p1.name, 'X 2');
  const p2 = eng.importProfile({ name: 'Y', nodes: [{ id: 'nd_a', kind: 'mixer' }],
    edges: [{ id: 'ed_1', from: { node: 'nd_a', ch: 0 }, to: { node: 'nd_ghost', ch: 0 } }] });
  assert.equal(p2.edges.length, 0); // 悬边丢弃
  assert.throws(() => eng.importProfile({ name: 'Z', nodes: 'nope', edges: [] }));
  assert.throws(() => eng.importProfile({ name: 'Z', nodes: [{ kind: 'mixer' }], edges: [] })); // 缺 id
});

test('engine：导入经模型校验重建 —— 畸形节点/连线被丢弃而非落盘（audit B1）', () => {
  const eng = new RoutingEngine({});
  const p = eng.importProfile({
    name: '畸形',
    nodes: [
      { id: 'nd_ok', kind: 'mixer', inChannels: 2 },
      { id: 'nd_rec', kind: 'recorder' },
      { id: 'nd_bad1', kind: '不存在的kind' }, // 非法 kind
      { id: 'nd_bad2', kind: 'filter', channels: 9999 }, // 越界声道数
      { id: 'nd_bad3', kind: 'plugin' }, // plugin 缺 format/id
      { id: 'nd_bad4', kind: 'input' }, // 设备节点缺 ref
    ],
    edges: [
      { from: { node: 'nd_ok', ch: 0 }, to: { node: 'nd_rec', ch: 0 } }, // 合法
      { from: { node: 'nd_ok', ch: 0 }, to: { node: 'nd_rec', ch: 999999 } }, // edge.ch 越界（曾绕过 createEdge 的 0–64 校验）
      { from: { node: 'nd_ok', ch: 0 }, to: { node: 'nd_bad1', ch: 0 } }, // 指向被丢弃的节点
      { from: { node: 'nd_ok', ch: 0 }, to: { node: 'nd_ok', ch: 0 } }, // 自环
    ],
  });
  assert.equal(p.nodes.length, 2, '只保留合法节点');
  assert.equal(p.edges.length, 1, '只保留合法连线');
  // 重建后的节点带完整 params（旧实现缺 params 的节点会让 compileGraph 抛 TypeError → 看门狗杀核循环）
  for (const n of p.nodes) {
    assert.equal(typeof n.params?.volume, 'number');
    assert.ok(n.id.startsWith('nd_') && n.id !== 'nd_ok', 'id 重新生成');
  }
  // 导入含活跃环的图：环边被丢弃（与 addEdge 同规则）
  const c = eng.importProfile({
    name: '环',
    nodes: [
      { id: 'a', kind: 'filter', channels: 2 },
      { id: 'b', kind: 'filter', channels: 2 },
    ],
    edges: [
      { from: { node: 'a', ch: 0 }, to: { node: 'b', ch: 0 } },
      { from: { node: 'b', ch: 0 }, to: { node: 'a', ch: 0 } },
    ],
  });
  assert.equal(c.edges.length, 1, '成环的第二条边被丢弃');
  // 体量上限
  assert.throws(() => eng.importProfile({ name: '巨', nodes: new Array(201).fill({ id: 'x', kind: 'mixer' }), edges: [] }), /too large/);
});

test('REST：export 返回原始 JSON（附件头）→ import 往返重建', async () => {
  const prof = await api('POST', '/api/profiles', { name: 'Exchange' });
  const mix = await api('POST', `/api/profiles/${prof.id}/nodes`, { kind: 'mixer', inChannels: 2, x: 10, y: 10 });
  const rec = await api('POST', `/api/profiles/${prof.id}/nodes`, { kind: 'recorder', x: 300, y: 10 });
  await api('POST', `/api/profiles/${prof.id}/edges`, { from: { node: mix.id, ch: 0 }, to: { node: rec.id, ch: 0 } });

  const res = await fetch(`${base}/api/profiles/${prof.id}/export`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition') || '', /^attachment/);
  const payload = await res.json(); // 非 {ok,data} 信封
  assert.equal(payload.app, 'sonicanvas');
  assert.equal(payload.profile.nodes.length, 2);

  const imported = await api('POST', '/api/profiles/import', { profile: payload.profile });
  assert.equal(imported.name, 'Exchange 2'); // 重名后缀
  assert.equal(imported.nodes.length, 2);
  assert.equal(imported.edges.length, 1);
  const back = await api('GET', `/api/profiles/${imported.id}`);
  assert.equal(back.edges[0].from.node, back.nodes[0].id); // 边已重映射
});
