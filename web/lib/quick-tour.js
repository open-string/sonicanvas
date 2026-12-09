import { t } from '../i18n.js';

const STEPS = ['add', 'wire', 'activate', 'menu'];
const MARGIN = 12;
const GAP = 14;
const clamp = (n, min, max) => Math.max(min, Math.min(n, max));

export function visibleInViewport(element, clip = document.documentElement) {
  const box = element.getBoundingClientRect();
  const bounds = clip.getBoundingClientRect();
  return box.width > 0 && box.height > 0
    && box.left >= Math.max(0, bounds.left) && box.top >= Math.max(0, bounds.top)
    && box.right <= Math.min(innerWidth, bounds.right) && box.bottom <= Math.min(innerHeight, bounds.bottom);
}

function spotlightPath(box, width, height) {
  const x = Math.max(1, box.left - 5);
  const y = Math.max(1, box.top - 5);
  const right = Math.min(width - 1, box.right + 5);
  const bottom = Math.min(height - 1, box.bottom + 5);
  const r = Math.min(8, (right - x) / 2, (bottom - y) / 2);
  return `M${x + r},${y} H${right - r} Q${right},${y} ${right},${y + r} V${bottom - r}`
    + ` Q${right},${bottom} ${right - r},${bottom} H${x + r} Q${x},${bottom} ${x},${bottom - r}`
    + ` V${y + r} Q${x},${y} ${x + r},${y} Z`;
}

/** Keep the real canvas controls operable through the spotlight. The guide itself only changes its step. */
export function createQuickTour({ targetsFor, onFinish }) {
  const layer = document.querySelector('#quick-tour');
  const card = layer.querySelector('.qt-card');
  const next = layer.querySelector('.qt-next');
  const skip = layer.querySelector('.qt-skip');
  const overlays = [...document.querySelectorAll('#popover-layer, #settings-layer, #perms-layer, #modal-layer')];
  let index = -1;
  let paintedIndex = -1;
  let frame = 0;
  let controls = [];

  function refresh() {
    if (index < 0 || frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (index < 0) return;
      if (overlays.some((el) => el.getAttribute('aria-hidden') === 'false')) {
        layer.hidden = true;
        return;
      }

      const step = STEPS[index];
      const targets = targetsFor(step).filter(({ highlight }) => visibleInViewport(highlight));
      controls = targets.map(({ control }) => control);
      const shouldFocus = layer.hidden || paintedIndex !== index;
      const copyKey = targets[0]?.copyKey ?? `tour.${step}`;
      const heading = t(`${copyKey}.title`);
      const description = t(`${copyKey}.${targets.length ? 'body' : 'fallback'}`);
      const copy = [
        ['.qt-progress', t('tour.progress', { current: index + 1, total: STEPS.length })],
        ['#qt-title', heading], ['#qt-body', description],
        ['.qt-skip', t('tour.skip')], ['.qt-next', t(index === STEPS.length - 1 ? 'tour.done' : 'tour.next')],
      ];
      for (const [selector, value] of copy) {
        const el = layer.querySelector(selector);
        if (el.textContent !== value) el.textContent = value;
      }
      layer.hidden = false;
      paintedIndex = index;

      const { clientWidth: width, clientHeight: height } = document.documentElement;
      const boxes = targets.map(({ highlight }) => highlight.getBoundingClientRect());
      const holes = boxes.map((box) => spotlightPath(box, width, height)).join(' ');
      layer.querySelector('.qt-shade').setAttribute('d', `M0,0 H${width} V${height} H0 Z ${holes}`);
      layer.querySelector('.qt-ring').setAttribute('d', holes);
      const left = boxes.length ? Math.min(...boxes.map((box) => box.left)) : width / 2;
      const right = boxes.length ? Math.max(...boxes.map((box) => box.right)) : width / 2;
      const top = boxes.length ? Math.min(...boxes.map((box) => box.top)) : height / 2;
      const bottom = boxes.length ? Math.max(...boxes.map((box) => box.bottom)) : height / 2;
      const x = clamp((left + right - card.offsetWidth) / 2, MARGIN, width - card.offsetWidth - MARGIN);
      const roomBelow = height - bottom;
      const y = boxes.length
        ? (roomBelow >= card.offsetHeight + GAP + MARGIN || roomBelow >= top ? bottom + GAP : top - GAP - card.offsetHeight)
        : (height - card.offsetHeight) / 2;
      card.style.left = `${x}px`;
      card.style.top = `${clamp(y, MARGIN, height - card.offsetHeight - MARGIN)}px`;
      if (shouldFocus) next.focus({ preventScroll: true });
    });
  }

  function finish() {
    index = -1;
    layer.hidden = true;
    observer.disconnect();
    window.removeEventListener('resize', refresh);
    document.removeEventListener('scroll', refresh, true);
    document.removeEventListener('keydown', onKey, true);
    onFinish();
  }

  function advance() {
    if (index === STEPS.length - 1) finish();
    else { index++; refresh(); }
  }

  function onKey(event) {
    if (layer.hidden) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      finish();
    } else if (event.key === 'Tab') {
      const focusable = [next, skip, ...controls].filter((el) => el?.isConnected);
      const from = focusable.indexOf(document.activeElement);
      const to = from === -1 ? (event.shiftKey ? focusable.length - 1 : 0)
        : (from + (event.shiftKey ? -1 : 1) + focusable.length) % focusable.length;
      event.preventDefault();
      event.stopPropagation();
      focusable[to].focus({ preventScroll: true });
    } else {
      // Keep native button activation, but keep canvas shortcuts out of the guide.
      event.stopPropagation();
    }
  }

  const observer = new MutationObserver(refresh);
  next.addEventListener('click', advance);
  skip.addEventListener('click', finish);
  layer.addEventListener('click', (event) => event.stopPropagation());

  return {
    start() {
      if (index >= 0) return;
      index = 0;
      paintedIndex = -1;
      for (const overlay of overlays) observer.observe(overlay, { attributes: true, attributeFilter: ['aria-hidden'] });
      window.addEventListener('resize', refresh);
      document.addEventListener('scroll', refresh, true);
      document.addEventListener('keydown', onKey, true);
      refresh();
    },
    complete(step) { if (STEPS[index] === step) advance(); },
    refresh,
  };
}
