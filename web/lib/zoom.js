/* 画布缩放 —— #field transform:scale，所有指针→画布换算处除以 canvasZoom。
 * canvasZoom 为 ES module live binding：import 方读到的永远是当前值。
 * 重绘回调（drawFlows）经 setZoomRedraw 注入，避免与画布模块互相依赖。 */
import { $ } from './dom.js';

export const ZOOM_MIN = 0.25;
export const ZOOM_MAX = 1.6;
export const ZOOM_STEP = 0.1;
/** 语义缩放阈值：低于该倍率节点卡切紧凑态（隐藏滑杆等控件，保留标题/端口/电平）。 */
export const ZOOM_COMPACT = 0.65;

export let canvasZoom = 1;
let redraw = () => {};

export function setZoomRedraw(fn) { redraw = fn || (() => {}); }

export function applyZoomDom() {
  const field = $('#field');
  if (field) {
    field.style.transform = canvasZoom === 1 ? '' : `scale(${canvasZoom})`;
    // 语义缩放（LOD）：概览倍率下卡片收起控件行 —— 大图不再密密麻麻全是滑杆。
    // 端口/连线锚点位置随卡片高度变化，调用方（setZoom/render）随后必重绘连线。
    field.classList.toggle('zoom-compact', canvasZoom <= ZOOM_COMPACT);
  }
  // 倍率标签：顶栏 ⋮ 菜单内的缩放行（旧顶栏常驻 #zoom-level 已收纳进菜单）
  const label = $('#menu-zoom-level');
  if (label) label.textContent = `${Math.round(canvasZoom * 100)}%`;
}

/** 缩放到 z（钳制 ZOOM_MIN–ZOOM_MAX），锚点 = 指针下的画布内容点保持不动（无锚点用视口中心）。
 *  舍入到 0.1%：触控板捏合是每步 ~1% 的乘法微步，按 1% 舍入在低倍率端（0.25×1.5%≈0.004）
 *  会整段吞掉步进 —— 滑不动。 */
export function setZoom(z, anchor) {
  const sc = $('#canvas-scroll');
  const z0 = canvasZoom;
  z = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, Math.round(z * 1000) / 1000));
  canvasZoom = z;
  applyZoomDom();
  if (z === z0 || !sc) { redraw(); return; }
  const sr = sc.getBoundingClientRect();
  const cx = anchor ? anchor.clientX - sr.left : sc.clientWidth / 2;
  const cy = anchor ? anchor.clientY - sr.top : sc.clientHeight / 2;
  const contentX = (cx + sc.scrollLeft) / z0;
  const contentY = (cy + sc.scrollTop) / z0;
  sc.scrollLeft = Math.max(0, contentX * z - cx);
  sc.scrollTop = Math.max(0, contentY * z - cy);
  redraw();
}

/** ⌘/Ctrl + 滚轮缩放（普通滚轮不拦截；触控板捏合 = 系统合成的 ctrlKey wheel 流）。
 *  步长与 deltaY 成比例：旧实现每个事件固定 ±10%，捏合每秒几十个小 delta 事件 →
 *  一捏冲到顶（用户反馈「太灵敏」）。指数映射 exp(-ΔY·k) 让捏合微步平滑连续；
 *  单齿鼠标滚轮（|ΔY|≈100+）钳到 ±10%，手感与旧版一致。挂在滚动容器上，须 non-passive。 */
export function bindZoomWheel(scroller) {
  scroller?.addEventListener('wheel', (e) => {
    if (!(e.metaKey || e.ctrlKey)) return;
    e.preventDefault();
    const f = Math.max(1 - ZOOM_STEP, Math.min(1 + ZOOM_STEP, Math.exp(-e.deltaY * 0.0035)));
    setZoom(canvasZoom * f, { clientX: e.clientX, clientY: e.clientY });
  }, { passive: false });
}
