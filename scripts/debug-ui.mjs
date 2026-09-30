// 临时调试工具：以最小 DOM stub 加载 web/app.js，回放关键点击路径定位添加节点 bug。
// 定位（v9）：仅作「模块加载 + 弹层/添加路径」冒烟 —— DOM stub 的 querySelector 只支持
// id/属性/类正则三种，勿扩展；完整 GUI 回归请用 scripts/gui-test.mjs（密闭 daemon + Playwright）。
import { readFileSync } from 'node:fs';

const BASE = process.env.BASE || 'http://127.0.0.1:7790';
const listeners = { click: [], change: [], keydown: [] };

function fakeEl(tag = 'div') {
  const el = {
    tagName: tag, children: [], style: {}, dataset: {}, attrs: {},
    _html: '', hidden: false, classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k]; },
    appendChild(c) { this.children.push(c); return c; }, replaceChild() {}, remove() {}, removeChild() {},
    addEventListener() {}, removeEventListener() {},
    querySelector(sel) {
      // 极简类选择器解析（toast 等关键路径需要）
      if (sel.startsWith('.') && this._html) {
        const cls = sel.slice(1);
        const re = new RegExp(`<[^>]*class="[^"]*\\b${cls}\\b[^"]*"[^>]*>`);
        return re.test(this._html) ? fakeEl('button') : null;
      }
      return null;
    }, querySelectorAll() { return []; },
    closest() { return null; }, focus() {}, select() {}, blur() {}, click() {},
    getBoundingClientRect() { return { left: 0, top: 0, bottom: 0, right: 0, width: 0, height: 0 }; },
    scrollIntoView() {}, insertBefore() {}, contains() { return false; },
    get firstChild() { return null; }, get isConnected() { return true; },
    attachShadow() { return fakeEl(); },
    cloneNode() { return fakeEl(tag); },
  };
  Object.defineProperty(el, 'innerHTML', {
    get() { return this._html; },
    set(v) { this._html = v; },
  });
  Object.defineProperty(el, 'className', { get() { return this._cls || ''; }, set(v) { this._cls = v; } });
  Object.defineProperty(el, 'textContent', { get() { return ''; }, set() {} });
  Object.defineProperty(el, 'value', { get() { return ''; }, set() {} });
  return el;
}

const byId = new Map();
// toast 输出捕获：把 .toast 节点文本打印出来观察流程
const origCreate = fakeEl;
// （innerHTML setter 已捕获文本；在 appendChild 到 toast-layer 时打印）
globalThis.document = {
  addEventListener(t, fn) { (listeners[t] ||= []).push(fn); },
  removeEventListener() {},
  querySelector(sel) {
    if (sel.startsWith('#')) return byId.get(sel.slice(1)) ?? null;
    if (sel.startsWith('[')) return fakeEl('button'); // 属性选择器（open-add 锚点等）
    return null;
  },
  querySelectorAll() { return []; },
  createElement: fakeEl,
  createTextNode() { return fakeEl('text'); },
  getElementById(id) { return byId.get(id) ?? null; },
  body: Object.assign(fakeEl('body'), { classList: { add() {}, remove() {}, toggle() {}, contains: () => false } }),
  activeElement: null,
};
globalThis.window = globalThis;
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};
globalThis.innerWidth = 1440; globalThis.innerHeight = 900;
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });
globalThis.EventSource = class {
  addEventListener() {} close() {}
};
globalThis.screencapture = undefined;
globalThis.location = { origin: BASE, reload() {} };
globalThis.requestAnimationFrame = (fn) => setTimeout(() => fn(performance.now()), 16);
globalThis.cancelAnimationFrame = clearTimeout;
const realFetch = globalThis.fetch;
globalThis.fetch = (url, opts) => realFetch(url.startsWith('http') ? url : BASE + url, opts);

// index.html 里的骨架元素
for (const id of ['app', 'topbar', 'main', 'profile-capsule', 'profile-actions', 'topbar-menu-btn',
  'settings-layer', 'modal-layer', 'canvas-scroll', 'field', 'flow-svg']) {
  byId.set(id, fakeEl());
}
const toastLayer = fakeEl();
toastLayer.appendChild = (c) => {
  const m = /class="t-msg">([^<]*)/.exec(c._html || '');
  console.log('[toast]', (m ? m[1] : c._html || '').slice(0, 120).replace(/<[^>]+>/g, ''));
  return c;
};
byId.set('toast-layer', toastLayer);
const popLayer = fakeEl();
popLayer.appendChild = (c) => { popLayer._child = c; console.log('[popover] opened, html len:', (c._html || '').length); return c; };
popLayer.innerHTML = '';
byId.set('popover-layer', popLayer);

try {
  await import(new URL('../web/app.js', import.meta.url).href);
  console.log('MODULE LOADED OK');
} catch (err) {
  console.error('MODULE LOAD ERROR:', err);
  process.exit(1);
}

// 合成事件：模拟点击添加弹层里的一行
function clickOn(dataset, classes = []) {
  const chain = [];
  const row = { dataset, classList: { contains: (c) => classes.includes(c) } };
  for (const c of classes) chain.push(row);
  const target = {
    closest: (sel) => {
      if (sel === '[data-action]') return row;
      if (sel === '.popover') return classes.includes('pop-item') ? row : null;
      if (classes.includes(sel.replace(/^\./, ''))) return row;
      return null;
    },
  };
  const ev = { target, preventDefault() {}, stopPropagation() {} };
  for (const fn of listeners.click) fn(ev);
}

// 1) 等 boot（loadAll）完成：轮询 profiles 接口已就绪且 state 吸收
await new Promise((r) => setTimeout(r, 1500));
console.log('--- open add popover');
clickOn({ action: 'open-add' });
await new Promise((r) => setTimeout(r, 300));
console.log('--- click add-device row (after boot)');
clickOn({ action: 'add-device', state: 'add', cap: 'out', refId: 'hw_test_out', refName: 'Test Out' }, ['pop-item']);
await new Promise((r) => setTimeout(r, 600));

// 3) 点击插件行
console.log('--- click add-plugin row');
clickOn({ action: 'add-plugin', kind: 'mixer' }, ['pop-item']);
await new Promise((r) => setTimeout(r, 500));
console.log('done');
process.exit(0);
