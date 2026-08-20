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
  home = mkdtempSync(join(tmpdir(), 'wavway-ex-'));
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

test('REST：export 返回原始 JSON（附件头）→ import 往返重建', async () => {
  const prof = await api('POST', '/api/profiles', { name: 'Exchange' });
  const mix = await api('POST', `/api/profiles/${prof.id}/nodes`, { kind: 'mixer', inChannels: 2, x: 10, y: 10 });
  const rec = await api('POST', `/api/profiles/${prof.id}/nodes`, { kind: 'recorder', x: 300, y: 10 });
  await api('POST', `/api/profiles/${prof.id}/edges`, { from: { node: mix.id, ch: 0 }, to: { node: rec.id, ch: 0 } });

  const res = await fetch(`${base}/api/profiles/${prof.id}/export`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition') || '', /^attachment/);
  const payload = await res.json(); // 非 {ok,data} 信封
  assert.equal(payload.app, 'wavway');
  assert.equal(payload.profile.nodes.length, 2);

  const imported = await api('POST', '/api/profiles/import', { profile: payload.profile });
  assert.equal(imported.name, 'Exchange 2'); // 重名后缀
  assert.equal(imported.nodes.length, 2);
  assert.equal(imported.edges.length, 1);
  const back = await api('GET', `/api/profiles/${imported.id}`);
  assert.equal(back.edges[0].from.node, back.nodes[0].id); // 边已重映射
});
