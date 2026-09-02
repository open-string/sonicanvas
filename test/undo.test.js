import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RoutingEngine } from '../src/core/engine.js';
import { startServer } from '../src/api/server.js';

/* 画布操作撤销（快照式命令栈）：engine 语义密闭（增删改可逆/级联恢复/批删合并/
 * redo 失效与失败回退）+ REST 接线（withUndo 包裹 / /api/undo / /api/redo）。 */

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
  home = mkdtempSync(join(tmpdir(), 'sonicanvas-undo-'));
  ({ server } = await startServer({ port: 0, host: '127.0.0.1', home, useHardware: false, autolife: false }));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await server.shutdown();
  rmSync(home, { recursive: true, force: true });
});

test('engine：增 → 撤销 → 消失 → 重做 → 回来', () => {
  const eng = new RoutingEngine({});
  const p = eng.addProfile({ name: 'T' });
  eng.captureUndo(p.id);
  eng.addNode(p.id, { kind: 'mixer' });
  assert.equal(eng.getProfile(p.id).nodes.length, 1);
  assert.equal(eng.undo().undone, true);
  assert.equal(eng.getProfile(p.id).nodes.length, 0);
  assert.equal(eng.redo().redone, true);
  assert.equal(eng.getProfile(p.id).nodes.length, 1);
});

test('engine：删节点级联删边，撤销一并恢复（含 pinned 采纳联动）', () => {
  const eng = new RoutingEngine({});
  const p = eng.addProfile({ name: 'T' });
  const a = eng.addNode(p.id, { kind: 'mixer' });
  const b = eng.addNode(p.id, { kind: 'recorder' });
  eng.addEdge(p.id, { from: { node: a.id, ch: 0 }, to: { node: b.id, ch: 0 } });
  eng.captureUndo(p.id);
  eng.removeNode(p.id, a.id);
  assert.equal(eng.getProfile(p.id).nodes.length, 1);
  assert.equal(eng.getProfile(p.id).edges.length, 0);
  eng.undo();
  const restored = eng.getProfile(p.id);
  assert.equal(restored.nodes.length, 2);
  assert.equal(restored.edges.length, 1);
  assert.equal(restored.edges[0].from.node, a.id); // id 稳定（GUI NodePool 键不失效）
});

test('engine：参数与位置修改可逆', () => {
  const eng = new RoutingEngine({});
  const p = eng.addProfile({ name: 'T' });
  const n = eng.addNode(p.id, { kind: 'mixer', volume: 0.8, x: 10, y: 20 });
  eng.captureUndo(p.id);
  eng.updateNode(p.id, n.id, { volume: 0.1, x: 500, y: 600 });
  assert.equal(eng.getProfile(p.id).nodes[0].params.volume, 0.1);
  eng.undo();
  const back = eng.getProfile(p.id).nodes[0];
  assert.equal(back.params.volume, 0.8);
  assert.equal(back.x, 10);
  assert.equal(back.y, 20);
});

test('engine：600ms 内同 profile 连续捕获合并为一步（Delete 批删语义）', () => {
  const eng = new RoutingEngine({});
  const p = eng.addProfile({ name: 'T' });
  const a = eng.addNode(p.id, { kind: 'mixer' });
  const b = eng.addNode(p.id, { kind: 'filter' });
  eng.captureUndo(p.id);
  eng.removeNode(p.id, a.id);
  eng.captureUndo(p.id); // 批删第二连（<600ms）→ 合并
  eng.removeNode(p.id, b.id);
  assert.equal(eng.undoDepth(), 1);
  eng.undo();
  assert.equal(eng.getProfile(p.id).nodes.length, 2); // 一次撤销整批恢复
});

test('engine：新用户操作使 redo 失效；失败操作不消耗历史也不丢 redo', () => {
  const eng = new RoutingEngine({});
  const p = eng.addProfile({ name: 'T' });
  eng.captureUndo(p.id);
  eng.addNode(p.id, { kind: 'mixer' });
  eng.undo();
  // 新捕获 → redo 清空
  eng.captureUndo(p.id);
  eng.addNode(p.id, { kind: 'filter' });
  assert.equal(eng.redo().redone, false);
  // 模拟变更抛错：discardUndoAbove 回退栈并恢复被清空的 redo
  eng.undo(); // 回到空
  eng.captureUndo(p.id); // 这次捕获清空了 redo（备份在条目上）
  const depth = eng.undoDepth();
  eng.discardUndoAbove(depth - 1); // 丢弃刚捕获的快照
  assert.equal(eng.undoDepth(), depth - 1);
  assert.equal(eng.redo().redone, true); // redo 历史仍在
});

test('engine：未捕获的变更（AutoLife/服务端编排）不入撤销栈', () => {
  const eng = new RoutingEngine({});
  const p = eng.addProfile({ name: 'T' });
  eng.addNode(p.id, { kind: 'mixer' }); // 无 captureUndo（自动来源）
  assert.equal(eng.undoDepth(), 0);
  assert.equal(eng.undo().undone, false);
});

test('REST：/api/undo /api/redo 全链路（withUndo 在路由层捕获）', async () => {
  const prof = await api('POST', '/api/profiles', { name: 'R' });
  const node = await api('POST', `/api/profiles/${prof.id}/nodes`, { kind: 'mixer' });
  assert.ok(node.id);
  await new Promise((r) => setTimeout(r, 650)); // 越过合并窗口：添加与删除各为独立撤销步
  const removed = await api('DELETE', `/api/profiles/${prof.id}/nodes/${node.id}`);
  assert.equal(removed.removed, node.id);
  const undone = await api('POST', '/api/undo');
  assert.equal(undone.undone, true);
  // 深度随响应携带（GUI 置灰 undo/redo 按钮的依据）
  assert.equal(typeof undone.undoDepth, 'number');
  assert.equal(typeof undone.redoDepth, 'number');
  const after = await api('GET', `/api/profiles/${prof.id}`);
  assert.equal(after.nodes.length, 1); // 撤销删除
  const redone = await api('POST', '/api/redo');
  assert.equal(redone.redone, true);
  assert.ok(redone.undoDepth >= 1 && redone.redoDepth >= 0);
  const after2 = await api('GET', `/api/profiles/${prof.id}`);
  assert.equal(after2.nodes.length, 0); // 重做删除
  const empty = await api('POST', '/api/undo');
  assert.equal(empty.undone, true); // 之前的增删各算一步
  // 连续撤销到栈空 → undoDepth 0 + redoDepth > 0（按钮置灰状态可推导）
  await api('POST', '/api/undo');
  const drained = await api('POST', '/api/undo');
  assert.equal(drained.undone, false);
  assert.equal(drained.undoDepth, 0);
  assert.ok(drained.redoDepth >= 1);
});

test('undo: 栈深上限 UNDO_LIMIT=50 截断（假时钟拉开合并窗口）+ 600ms 内连续捕获合并为一步', async () => {
  const { RoutingEngine } = await import('../src/core/engine.js');
  const eng = new RoutingEngine({});
  const p = eng.addProfile({ name: 'UL' });
  // 假时钟：每次捕获间隔 1s（> 600ms 合并窗）→ 60 个独立条目；恢复真实时钟后验证
  const realNow = Date.now;
  let fake = 1_000_000;
  Date.now = () => fake;
  try {
    for (let i = 0; i < 60; i++) { eng.captureUndo(p.id); fake += 1000; }
    assert.equal(eng.undoDepth(), 50, '超出的历史被 shift 截断（恰保留 50 条）');
    let undone = 0;
    while (eng.undo().undone) undone++;
    assert.equal(undone, 50, '至多回退 50 步');
    assert.equal(eng.undo().undone, false, '栈空后 undo 为 no-op');
    // 合并：600ms 内同 profile 连续捕获 → 一步（窗口顺延）
    fake = 5_000_000;
    for (let i = 0; i < 10; i++) eng.captureUndo(p.id); // 同一假时刻：全部合并
    assert.equal(eng.undoDepth(), 1);
  } finally {
    Date.now = realNow;
  }
});
