import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freeSpot, estW, estH, rectsOverlapGap, NODE_GAP } from '../src/core/placement.js';

test('placement: 空画布期望位置直接命中', () => {
  const s = freeSpot([], 36, 36);
  assert.deepEqual([s.x, s.y], [36, 36]);
});

test('placement: 期望位置被占 → 扫描首个空位（右列同行优先于继续向下）', () => {
  const nodes = [{ type: 'output', kind: 'device', x: 36, y: 36 }];
  const s = freeSpot(nodes, 36, 36);
  // 同行右列（36+230+14+220=500, 36）是扫描序里的第一个空位
  assert.deepEqual([s.x, s.y], [500, 36]);
  assert.ok(!rectsOverlapGap({ x: s.x, y: s.y, w: 230, h: 200 }, { x: 36, y: 36, w: estW(nodes[0]), h: estH(nodes[0]) }));
});

test('placement: 下方空档可命中（上方与右列皆被占时向下）', () => {
  const nodes = [
    { type: 'output', kind: 'device', x: 36, y: 36 },
    { type: 'output', kind: 'device', x: 500, y: 36 },
  ];
  const s = freeSpot(nodes, 36, 36);
  // 右列被占 → 向下：y=210 以下才出首个障碍区（36+160+14）
  assert.ok(s.x === 36 && s.y >= 210, `x=${s.x} y=${s.y}`);
  const rects = nodes.map((n) => ({ x: n.x, y: n.y, w: estW(n), h: estH(n) }));
  assert.ok(!rects.some((o) => rectsOverlapGap({ x: s.x, y: s.y, w: 230, h: 200 }, o)), '不重叠');
});

test('placement: 整列被占 → 换列扫描（右侧新列）', () => {
  // 36 列塞满 20 张卡（每张间隔 240）
  const nodes = Array.from({ length: 20 }, (_, i) => ({ type: 'output', kind: 'device', x: 36, y: 36 + i * 240 }));
  const s = freeSpot(nodes, 36, 36);
  assert.ok(s.x > 36, `换列 x=${s.x}`);
  const all = nodes.map((n) => ({ x: n.x, y: n.y, w: estW(n), h: estH(n) }));
  assert.ok(!all.some((o) => rectsOverlapGap({ x: s.x, y: s.y, w: 230, h: 200 }, o)), '落位不重叠');
});

test('placement: 尺寸估计 —— 宽度全类型统一 230 / 应用高卡 / 混音器随输入口增长', () => {
  assert.equal(estW({ type: 'processor' }), 230);
  assert.equal(estW({ type: 'source' }), 230);
  assert.equal(estW({ type: 'output', kind: 'device' }), 230);
  assert.equal(estH({ kind: 'application' }), 230);
  assert.equal(estH({ kind: 'mixer', inChannels: 4 }), 150 + 4 * 26);
  assert.equal(estH({ kind: 'recorder' }), 140);
  assert.equal(estH({ kind: 'filter' }), 170);
});

test('placement: 负坐标候选被拒（x<0 不落位）', () => {
  // 左侧换列会得到负 x —— 只有向下与右侧候选可命中
  const nodes = Array.from({ length: 20 }, (_, i) => ({ type: 'output', kind: 'device', x: 36, y: 36 + i * 240 }));
  const s = freeSpot(nodes, 36, 36);
  assert.ok(s.x >= 0 && s.y >= 0);
});
