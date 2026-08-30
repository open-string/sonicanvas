/** place — 画布落位纯几何（GUI 与服务端共用的单一来源；无 DOM 依赖）。
 *  语义：期望位置被占时先向下逐档、再左右换列扫描，障碍 = 全部节点矩形 + 呼吸间距。
 *  GUI 侧已渲染节点用 DOM 实测尺寸建矩形（app.js nodeSize），未渲染与服务端
 *  （src/core/placement.js freeSpot）都用本模块的类型估计 —— 两端自此不再各持一份算法。 */
export const NODE_GAP = 14; // 节点间呼吸间距

/** 节点尺寸估计（未渲染时按类型估）。宽度全类型统一 230（卡片语言一致，落位几何同源）；SEQ 例外 258 宽卡。 */
export const estW = (n) => (n?.kind === 'seq' ? 258 : 230);
export const estH = (n) => n.kind === 'application' ? 230 : n.kind === 'mixer' ? 150 + (n.inChannels || 2) * 26
  : n.kind === 'recorder' ? 140 : n.kind === 'filter' ? 170
  : n.kind === 'seq' ? 240 : 160;

export const rectsOverlapGap = (a, b) =>
  a.x < b.x + b.w + NODE_GAP && b.x < a.x + a.w + NODE_GAP && a.y < b.y + b.h + NODE_GAP && b.y < a.y + a.h + NODE_GAP;

/** 从 (x,y) 起找不与 others（矩形列表）重叠的落位。 */
export function findFreeSpot(x, y, others, size = { w: 230, h: 200 }) {
  const want = { x, y, ...size };
  const freeAt = (px, py) => px >= 0 && py >= 0 && !others.some((o) => rectsOverlapGap({ ...want, x: px, y: py }, o));
  if (freeAt(x, y)) return { x, y };
  for (let d = 40; d <= 4000; d += 40) {
    for (const c of [
      { x, y: y + d },
      { x: x + size.w + NODE_GAP + 220, y: y + Math.max(0, d - 40) },
      { x: x - size.w - NODE_GAP - 220, y: y + Math.max(0, d - 40) },
    ]) {
      if (freeAt(c.x, c.y)) return { x: Math.round(c.x), y: Math.round(c.y) };
    }
  }
  return { x, y: y + 4000 };
}
