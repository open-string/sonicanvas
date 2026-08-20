/**
 * placement — 画布落位（服务端侧包装）：纯几何在 web/lib/place.js —— GUI 与
 * 服务端共用的单一来源（此前两份实现靠注释约定人工同步）。本模块保留
 * 节点表 → 矩形表的换算（服务端无 DOM，按类型估尺寸）与既有导出面。
 */
import { NODE_GAP, estW, estH, rectsOverlapGap, findFreeSpot } from '../../web/lib/place.js';

export { NODE_GAP, estW, estH, rectsOverlapGap };

/** 自动节点落位：不覆盖既有节点；放不下时向下/换列扫描，最终兜底 +4000（极罕见）。 */
export function freeSpot(nodes, x, y, size = { w: 230, h: 200 }) {
  const others = nodes.map((n) => ({ x: n.x ?? 0, y: n.y ?? 0, w: estW(n), h: estH(n) }));
  return findFreeSpot(x, y, others, size);
}
