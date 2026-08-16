/**
 * placement — 画布落位算法（服务端侧）：节点尺寸估计 + 空位扫描。
 *
 * GUI 的 placeFree/findFreeSpot（web/app.js）与本模块是同一套算法的两份实现
 * （服务端无 DOM 只能按类型估尺寸）。修改任一侧时保持另一侧同步 ——
 * 语义：期望位置被占时先向下逐档、再左右换列扫描，障碍 = 全部节点矩形 + 呼吸间距。
 */
export const NODE_GAP = 14;

/** 节点尺寸估计（与 GUI nodeSize 一致）。 */
export const estW = (n) => (n.type === 'processor' ? 216 : 230);
export const estH = (n) => n.kind === 'application' ? 230 : n.kind === 'mixer' ? 150 + (n.inChannels || 2) * 26
  : n.kind === 'recorder' ? 140 : n.kind === 'filter' ? 170 : 160;

export const rectsOverlapGap = (a, b) =>
  a.x < b.x + b.w + NODE_GAP && b.x < a.x + a.w + NODE_GAP && a.y < b.y + b.h + NODE_GAP && b.y < a.y + a.h + NODE_GAP;

/** 自动节点落位：不覆盖既有节点；放不下时向下/换列扫描，最终兜底 +4000（极罕见）。 */
export function freeSpot(nodes, x, y, size = { w: 230, h: 200 }) {
  const others = nodes.map((n) => ({ x: n.x ?? 0, y: n.y ?? 0, w: estW(n), h: estH(n) }));
  const freeAt = (px, py) => px >= 0 && py >= 0 && !others.some((o) => rectsOverlapGap({ x: px, y: py, ...size }, o));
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
