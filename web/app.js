/* wavway web GUI v3 — profile 型路由画布，vanilla JS，无构建步骤。
 *
 * 概念：
 *   Profile（配置集合）= 源（左列）→ 处理（中间自由画布）→ 输出（右列）
 *   节点按声道展开端口（几个声道几个端口）；连线 = 输出端口 → 输入端口；
 *   多条连线进入同一输入端口即混音（求和）。
 *   DSP 全部在 Swift 音频核内执行；JS 只负责图编辑与实时电平展示。
 */

const state = {
  profiles: [],
  physical: { inputs: [], outputs: [] },
  apps: [],
  selectedId: null,
  connected: false,
  hardware: null,
  sysAudio: null,
  recordings: [], // [{ nodeId, ms }]
  levels: {},
  addTab: 'application',
};

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

window.addEventListener('error', (e) => console.error('wavway UI error:', e.message, e.filename, e.lineno));
window.addEventListener('unhandledrejection', (e) => console.error('wavway UI rejection:', e.reason));

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pct = (v) => Math.round(v * 100);
/** Linear-in-dB meter position: -60 dBFS → 0%, 0 dBFS → 100%. */
const pctDb = (v) => {
  if (!(v > 0.0001)) return 0;
  return Math.max(0, Math.min(100, ((20 * Math.log10(v) + 60) / 60) * 100));
};
const tiny = (icon, n = 12) => icon.replace('width="15"', `width="${n}"`).replace('height="15"', `height="${n}"`);

/* ---------------- icons ---------------- */

const I = (d) =>
  `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICON = {
  mic: I('<path d="M12 3a3 3 0 0 1 3 3v5a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3z"/><path d="M6 11a6 6 0 0 0 12 0"/><path d="M12 17v4"/>'),
  app: I('<rect x="3.5" y="3.5" width="17" height="17" rx="4.5"/><path d="M8.5 15.5l2.8-3.2 2 2.2 2.2-2.6"/><path d="M8.2 8.4h.01M12 8.4h.01M15.8 8.4h.01" stroke-width="2.6"/>'),
  wave: I('<path d="M3 12h2.2l2-5.5 3 11 3-8.5 1.6 3h5"/>'),
  speaker: I('<path d="M4 9.5v5h3.5L13 19V5L7.5 9.5H4z" fill="currentColor" stroke="none"/><path d="M16.5 8.5a5 5 0 0 1 0 7"/><path d="M19 6a8.2 8.2 0 0 1 0 12"/>'),
  headphones: I('<path d="M4 14v-1a8 8 0 0 1 16 0v1"/><rect x="3" y="14" width="4.5" height="7" rx="2"/><rect x="16.5" y="14" width="4.5" height="7" rx="2"/>'),
  plus: I('<path d="M12 5v14M5 12h14"/>'),
  trash: I('<path d="M4 7h16M9.5 7V4.8h5V7M6.5 7l1 13h9l1-13"/><path d="M10 11v5.5M14 11v5.5"/>'),
  rec: I('<circle cx="12" cy="12" r="6" fill="currentColor" stroke="none"/>'),
  stop: I('<rect x="6.5" y="6.5" width="11" height="11" rx="2" fill="currentColor" stroke="none"/>'),
  tone: I('<path d="M4 12h2.5l1.8-4.5 2.6 9 2.4-6.5 1.4 2h4.3"/>'),
  pencil: I('<path d="M4 20l4.5-1L20 7.5a2.1 2.1 0 0 0-3-3L5.5 16 4 20z"/>'),
  search: I('<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/>'),
  check: I('<path d="M4.5 12.5l5 5L19.5 7"/>'),
  warn: I('<path d="M12 4L2.8 19.5h18.4L12 4z"/><path d="M12 10.2v4.3"/><path d="M12 17.4h.01" stroke-width="2.6"/>'),
  x: I('<path d="M5.5 5.5l13 13M18.5 5.5l-13 13"/>'),
  chev: I('<path d="M9 5.5l6.5 6.5L9 18.5"/>'),
  globe: I('<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.5 2.3 3.8 5.2 3.8 8.5S14.5 18.2 12 20.5c-2.5-2.3-3.8-5.2-3.8-8.5S9.5 5.8 12 3.5z"/>'),
  cast: I('<path d="M4 8V6a1.5 1.5 0 0 1 1.5-1.5h13A1.5 1.5 0 0 1 20 6v8a1.5 1.5 0 0 1-1.5 1.5H13"/><path d="M4 12v4a1.5 1.5 0 0 0 1.5 1.5"/><circle cx="7" cy="17.5" r="1.3" fill="currentColor" stroke="none"/><path d="M9.5 17.5h4"/>'),
  flow: I('<circle cx="5.5" cy="12" r="2.3"/><circle cx="18.5" cy="5.5" r="2.3"/><circle cx="18.5" cy="18.5" r="2.3"/><path d="M7.8 12h4.4c1.5 0 1.7-6.5 4-6.5M7.8 12h4.4c1.5 0 1.7 6.5 4 6.5"/>'),
  filter: I('<path d="M4 5h16l-6.2 7.4v5.1L10.2 20v-7.6L4 5z"/>'),
  card: I('<rect x="3" y="6.5" width="18" height="11" rx="2.5"/><path d="M7 10.5v3M9.5 12h-5"/><path d="M14.5 10.5h4M14.5 13.5h4"/>'),
  grip: I('<circle cx="9" cy="7" r="1.2" fill="currentColor" stroke="none"/><circle cx="15" cy="7" r="1.2" fill="currentColor" stroke="none"/><circle cx="9" cy="12" r="1.2" fill="currentColor" stroke="none"/><circle cx="15" cy="12" r="1.2" fill="currentColor" stroke="none"/><circle cx="9" cy="17" r="1.2" fill="currentColor" stroke="none"/><circle cx="15" cy="17" r="1.2" fill="currentColor" stroke="none"/>'),
};

const kindMeta = {
  input: { icon: ICON.mic, label: '输入设备' },
  application: { icon: ICON.app, label: '应用程序' },
  system: { icon: ICON.globe, label: '系统音频' },
  mixer: { icon: ICON.flow, label: '混音器' },
  filter: { icon: ICON.filter, label: '滤波器' },
  virtual: { icon: ICON.card, label: '虚拟声卡' },
  recorder: { icon: ICON.rec, label: '录音机' },
  device: { icon: ICON.speaker, label: '输出设备' },
};

/* ---------------- api / toast / modal ---------------- */

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`);
  return json;
}

function toast(msg, { err = false } = {}) {
  const layer = $('#toast-layer');
  const el = document.createElement('div');
  el.className = 'toast' + (err ? ' err' : '');
  const ico = (err ? ICON.warn : ICON.check).replace('width="15"', 'width="14"').replace('height="15"', 'height="14"');
  el.innerHTML = `<span class="t-ico">${ico}</span><span class="t-msg">${msg}</span><button class="t-close" aria-label="关闭提示">${ICON.x.replace('width="15"', 'width="12"').replace('height="15"', 'height="12"')}</button>`;
  el.querySelector('.t-close').addEventListener('click', () => { el.classList.add('gone'); setTimeout(() => el.remove(), 300); });
  layer.appendChild(el);
  while (layer.children.length > 3) layer.firstChild.remove();
  clearTimeout(el._t);
  el._t = setTimeout(() => { el.classList.add('gone'); setTimeout(() => el.remove(), 300); }, err ? 5000 : 3000);
}

function confirmModal({ title, body, confirmText = '删除', danger = true }) {
  return new Promise((resolve) => {
    const layer = $('#modal-layer');
    const opener = document.activeElement;
    layer.setAttribute('aria-hidden', 'false');
    layer.innerHTML = `
      <div class="modal" role="dialog" aria-modal="true" aria-label="${esc(title)}">
        <h3>${esc(title)}</h3><p>${body}</p>
        <div class="modal-actions">
          <button class="btn" data-m="cancel">取消</button>
          <button class="btn ${danger ? 'danger' : 'primary'}" data-m="ok">${esc(confirmText)}</button>
        </div>
      </div>`;
    const done = (v) => {
      layer.setAttribute('aria-hidden', 'true');
      layer.innerHTML = '';
      layer.onkeydown = null;
      if (opener && opener.isConnected) opener.focus();
      resolve(v);
    };
    layer.onclick = (e) => {
      const b = e.target.closest('[data-m]');
      if (b) return done(b.dataset.m === 'ok');
      if (e.target === layer) done(false);
    };
    layer.onkeydown = (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); done(false); }
      if (e.key === 'Tab') {
        const focusables = [...layer.querySelectorAll('[data-m]')];
        const i = focusables.indexOf(document.activeElement);
        e.preventDefault();
        focusables[(i + (e.shiftKey ? -1 : 1) + focusables.length) % focusables.length].focus();
      }
    };
    $('[data-m="cancel"]', layer).focus();
  });
}

async function doAction(fn) {
  try {
    return await fn();
  } catch (err) {
    toast(esc(err.message), { err: true });
  }
}

/* ---------------- data ---------------- */

async function loadAll() {
  const [profiles, physical, apps, hardware, sysAudio, recs] = await Promise.all([
    api('GET', '/api/profiles'),
    api('GET', '/api/physical'),
    api('GET', '/api/apps'),
    api('GET', '/api/hardware').catch(() => null),
    api('GET', '/api/system-audio').catch(() => null),
    api('GET', '/api/record/status').catch(() => []),
  ]);
  state.profiles = profiles;
  state.physical = physical;
  state.apps = apps;
  state.hardware = hardware;
  state.sysAudio = sysAudio;
  state.recordings = recs || [];
  ensureSelection();
}

function ensureSelection() {
  if (!state.profiles.some((p) => p.id === state.selectedId)) state.selectedId = state.profiles[0]?.id ?? null;
}
const selectedProfile = () => state.profiles.find((p) => p.id === state.selectedId) || null;

const inPorts = (n) => (n.type === 'output' ? n.channels : n.type === 'processor' ? n.inChannels : 0);
const outPorts = (n) => (n.type === 'source' ? n.channels : n.type === 'processor' ? (n.kind === 'recorder' ? 0 : n.channels) : 0);
const nodeLabel = (n) => (n.type === 'processor' ? n.params?.name || kindMeta[n.kind].label : n.ref?.name || kindMeta[n.kind].label);
const chLabel = (n, c) => (n.channels === 2 && c < 2 ? (c === 0 ? 'L' : 'R') : String(c + 1));
/** 端口标签：in/out 声道数可能不同 */
const portLabel = (total, c) => (total === 2 && c < 2 ? (c === 0 ? 'L' : 'R') : String(c + 1));

/* ---------------- render ---------------- */

let pendingRender = false;
let renaming = false;
let interactingUntil = 0;

function render() {
  if (renaming || Date.now() < interactingUntil) {
    pendingRender = true;
    clearTimeout(render._t);
    render._t = setTimeout(() => {
      if (pendingRender && !renaming && Date.now() >= interactingUntil) { pendingRender = false; render(); }
    }, Math.max(60, interactingUntil - Date.now() + 40));
    return;
  }
  pendingRender = false;
  renderSidebar();
  renderMain();
  afterRender();
  requestAnimationFrame(afterRender);
}

function afterRender() {
  drawFlows();
  markConnectedPorts();
  bindMeterDom();
  bindCanvasScroll();
  if (popover) { const a = $(popover.selector); if (a) positionPopover(a, popover.el); }
}

function bindCanvasScroll() {
  const sc = $('#canvas-scroll');
  if (!sc || sc._flowBound) return;
  sc._flowBound = true;
  sc.addEventListener('scroll', () => {
    if (sc._flowT) return;
    sc._flowT = requestAnimationFrame(() => { sc._flowT = 0; drawFlows(); });
  }, { passive: true });
}

function renderSidebar() {
  const ul = $('#profile-list');
  ul.innerHTML = state.profiles
    .map((p) => `
    <div role="listitem"><button data-id="${p.id}" class="prf-row ${p.id === state.selectedId ? 'selected' : ''} ${p.enabled ? '' : 'off'}" aria-current="${p.id === state.selectedId ? 'true' : 'false'}" aria-label="选择 Profile ${esc(p.name)}">
      <span class="dot ${p.enabled ? 'on' : ''}" title="${p.enabled ? '已启用' : '已停用'}"></span>
      <span class="name">${esc(p.name)}</span>
      <span class="mini-meter" aria-hidden="true"><i data-mini="${p.id}"></i></span>
      <span class="meta">${p.nodes.length}n</span>
    </button></div>`)
    .join('');
  $('#conn-dot').className = `dot ${state.connected ? 'on' : 'err'}`;
  $('#conn-text').innerHTML = state.connected ? '<b>daemon</b> 已连接' : 'daemon 离线';
  renderHwLine();
}

function renderHwLine() {
  const hw = state.hardware;
  const dot = $('#hw-dot'), text = $('#hw-text');
  if (!hw || !hw.available) {
    dot.className = 'dot warn';
    text.innerHTML = '仅配置模式<span style="color:var(--text-3)">（无音频核）</span>';
  } else if (hw.mode === 'core' && hw.started) {
    dot.className = 'dot on';
    text.innerHTML = `<b>实时核</b> 运行中 · ${hw.captures?.length || 0} 采集 / ${hw.players?.length || 0} 播放`;
  } else {
    dot.className = 'dot warn';
    text.innerHTML = '音频核待机';
  }
}

function renderMain() {
  const main = $('#main');
  const p = selectedProfile();
  if (!p) { main.innerHTML = emptyStateHtml(); return; }
  const sources = p.nodes.filter((n) => n.type === 'source');
  const processors = p.nodes.filter((n) => n.type === 'processor');
  const outputs = p.nodes.filter((n) => n.type === 'output');
  main.innerHTML = `
    <div class="dev-header">${profileHeaderHtml(p, sources)}</div>
    <div id="canvas-scroll">
      <div id="canvas" ${p.enabled ? '' : 'class="profile-off"'}>
        <svg class="flow-svg" id="flow-svg" aria-hidden="true"></svg>
        <div class="canvas-col" id="col-sources">
          <div class="col-head">
            <span class="col-title">${ICON.mic} 源 <span class="col-count">${sources.length}</span></span>
            <span class="col-hint">音频从这里进入</span>
          </div>
          ${sources.map((n) => sourceCardHtml(n, p)).join('')}
          <button class="add-card" data-action="open-add-source">${ICON.plus}<span>添加源 — 麦克风 / 应用 / 系统</span></button>
        </div>
        <div id="proc-wrap">
          <div class="col-head">
            <span class="col-title">${ICON.flow} 处理 <span class="col-count">${processors.length}</span></span>
            <span class="col-hint">自由画布：混音 / 滤波 / 转发，可互相连接</span>
            <button class="btn sm ghost" data-action="open-add-proc" style="margin-left:8px">${ICON.plus} 添加处理</button>
          </div>
          <div id="proc-field">${processors.map((n) => procNodeHtml(n, p)).join('') || procEmptyHtml()}</div>
        </div>
        <div class="canvas-col" id="col-outputs">
          <div class="col-head">
            <span class="col-title">${ICON.speaker} 输出 <span class="col-count">${outputs.length}</span></span>
            <span class="col-hint">含监听 — 都是输出设备</span>
          </div>
          ${outputs.map((n) => outputCardHtml(n)).join('')}
          <button class="add-card" data-action="open-add-output">${ICON.plus}<span>添加输出设备</span></button>
        </div>
      </div>
    </div>`;
}

function procEmptyHtml() {
  return `
  <div class="proc-empty">
    <b>处理画布</b><br/>
    点击「添加处理」放置 混音器 / 滤波器 / 虚拟声卡 / 录音机。<br/>
    节点可自由拖拽，从输出端口连到下一级的输入端口；<br/>
    多条线进入同一输入端口 = 混音。也可以把源直接连到输出。
  </div>`;
}

function profileHeaderHtml(p, sources) {
  const wired = p.edges.some((e) => sources.some((s) => s.id === e.from.node));
  return `
    <div class="dev-id-block">
      <span class="dev-title" data-action="edit-name" role="button" tabindex="0" title="点击重命名">
        <span class="dev-name">${esc(p.name)}</span>${ICON.pencil.replace('<svg', '<svg class="pencil" width="13" height="13"')}
      </span>
      <span class="dev-sub">${esc(p.id)} · ${p.nodes.length} 节点 · ${p.edges.length} 连线</span>
    </div>
    ${p.enabled ? '' : '<span class="badge off">已停用</span>'}
    <div class="spacer"></div>
    <button class="btn" data-action="tone" ${wired ? '' : 'disabled'} title="向所有已接线的源注入测试音，验证整条链路">${ICON.tone} 测试音</button>
    <label class="switch" title="${p.enabled ? '停用 Profile' : '启用 Profile'}" aria-label="${p.enabled ? '停用 Profile' : '启用 Profile'}">
      <input type="checkbox" data-action="toggle-enabled" ${p.enabled ? 'checked' : ''} /><i></i>
    </label>
    <button class="btn icon danger" data-action="delete-profile" aria-label="删除 Profile" title="删除 Profile">${ICON.trash}</button>`;
}

/* ---------- 端口 ---------- */

const MAX_GUI_PORTS = 16;

function portsHtml(node, dir) {
  const total = dir === 'in' ? inPorts(node) : outPorts(node);
  if (total <= 0) return '';
  const shown = Math.min(total, MAX_GUI_PORTS);
  let html = '';
  for (let c = 0; c < shown; c++) {
    html += `
    <button class="port dir-${dir}" data-port="${node.id}:${dir}:${c}" data-node="${node.id}" data-dir="${dir}" data-ch="${c}"
      title="${dir === 'out' ? '输出' : '输入'}端口 ${portLabel(total, c)} — 点击或拖拽连线" aria-label="${nodeLabel(node)} ${dir === 'out' ? '输出' : '输入'}端口 ${portLabel(total, c)}">
      <span class="pd"></span><span class="pl">${portLabel(total, c)}</span>
    </button>`;
  }
  if (total > shown) html += `<span class="port-more" title="其余 ${total - shown} 个端口请用 CLI/API 连接">+${total - shown}</span>`;
  return `<div class="ports pr-${dir}" data-ports="${node.id}:${dir}">${html}</div>`;
}

function sourceCardHtml(n, p) {
  const meta = kindMeta[n.kind] || kindMeta.input;
  const app = n.kind === 'application';
  const appLive = app && state.apps.some((a) => a.name === n.ref.name && (a.pid || a.audioActive));
  const vol = n.params.volume;
  const muted = n.params.muted;
  return `
  <div class="card kind-${n.kind} ${muted ? 'muted' : ''}" data-node="${n.id}">
    ${portsHtml(n, 'out')}
    <div class="card-head">
      <span class="card-icon">${meta.icon}</span>
      <div style="flex:1;min-width:0">
        <div class="card-name" title="${esc(n.ref?.name)}">${esc(n.ref?.name)}</div>
        <div style="display:flex;gap:8px;align-items:center">
          <span class="card-kind">${meta.label}</span>
          ${appLive ? '<span class="card-app-badge">运行中</span>' : ''}
          ${app && n.ref.pid ? `<span class="card-kind mono">pid ${n.ref.pid}</span>` : ''}
          ${n.channels > 2 ? `<span class="card-kind mono">${n.channels}ch</span>` : ''}
        </div>
      </div>
      <button class="btn icon danger ghost" data-action="rm-node" data-node="${n.id}" aria-label="移除源" title="移除源">${ICON.x}</button>
    </div>
    <div class="card-controls">
      <div class="vol">
        <input type="range" min="0" max="100" value="${pct(vol)}" data-action="vol" data-node="${n.id}"
          style="--fill:${pct(vol)}%" ${muted ? 'disabled' : ''} aria-label="${esc(n.ref?.name)} 音量" />
        <span class="vol-val">${pct(vol)}%</span>
      </div>
      <button class="btn sm ${muted ? 'toggled' : ''}" data-action="mute" data-node="${n.id}" title="静音该源">${muted ? '已静音' : '静音'}</button>
    </div>
    <div class="card-controls" style="flex-wrap:wrap">
      <button class="btn sm ghost ${n.params.mono ? 'toggled' : ''}" data-action="mono" data-node="${n.id}"
        title="所有声道混合为单声道后复制到每个输出端口">${n.params.mono ? tiny(ICON.check, 11) + ' ' : ''}单声道</button>
      ${app ? `<button class="btn sm ghost ${n.ref.muteOriginal === true ? 'toggled' : ''}" data-action="mute-src" data-node="${n.id}"
        title="捕获时静音原应用的播放（默认关闭：不改变系统现有路由）">${n.ref.muteOriginal === true ? tiny(ICON.check, 11) + ' ' : ''}原应用静音</button>` : ''}
    </div>
    <div class="card-meter dual" title="节点输出电平">
      <span class="dm"><i data-meter="nd-${n.id}-L"></i><span class="peak" data-peak="nd-${n.id}-L"></span></span>
      <span class="dm"><i data-meter="nd-${n.id}-R"></i><span class="peak" data-peak="nd-${n.id}-R"></span></span>
    </div>
  </div>`;
}

function outputCardHtml(n) {
  const vol = n.params.volume;
  const muted = n.params.muted;
  return `
  <div class="card kind-device ${muted ? 'muted' : ''} has-in-ports" data-node="${n.id}">
    ${portsHtml(n, 'in')}
    <div class="card-head">
      <span class="card-icon">${ICON.speaker}</span>
      <div style="flex:1;min-width:0">
        <div class="card-name" title="${esc(n.ref?.name)}">${esc(n.ref?.name)}</div>
        <span class="card-kind">输出设备</span>
      </div>
      <button class="btn icon danger ghost" data-action="rm-node" data-node="${n.id}" aria-label="移除输出" title="移除输出">${ICON.x}</button>
    </div>
    <div class="card-controls">
      <div class="vol">
        <input type="range" min="0" max="100" value="${pct(vol)}" data-action="vol" data-node="${n.id}"
          style="--fill:${pct(vol)}%" ${muted ? 'disabled' : ''} aria-label="${esc(n.ref?.name)} 输出音量" />
        <span class="vol-val">${pct(vol)}%</span>
      </div>
      <button class="btn sm ${muted ? 'toggled' : ''}" data-action="mute" data-node="${n.id}">${muted ? '已静音' : '静音'}</button>
    </div>
    <div class="card-meter dual" title="节点输入电平（乘输出音量前）">
      <span class="dm"><i data-meter="nd-${n.id}-L"></i><span class="peak" data-peak="nd-${n.id}-L"></span></span>
      <span class="dm"><i data-meter="nd-${n.id}-R"></i><span class="peak" data-peak="nd-${n.id}-R"></span></span>
    </div>
  </div>`;
}

function procNodeHtml(n, p) {
  const meta = kindMeta[n.kind];
  const muted = n.params.muted;
  const vol = n.params.volume;
  const x = n.x ?? 30;
  const y = n.y ?? 30;
  let body = '';
  if (n.kind === 'mixer') {
    const chans = [2, 4, 6, 8];
    body = `
      <div class="card-controls">
        <label class="hint">声道
          <select data-action="proc-channels" style="padding:2px 4px;font-size:11px">
            ${chans.map((c) => `<option value="${c}" ${c === n.channels ? 'selected' : ''}>${c}</option>`).join('')}
          </select>
        </label>
        <span class="hint">${n.inChannels} 入 / ${n.channels} 出</span>
      </div>`;
  } else if (n.kind === 'filter') {
    const t = n.params.filterType || 'gain';
    body = `
      <div class="filter-row">
        <select data-action="filter-type" aria-label="滤波类型">
          <option value="gain" ${t === 'gain' ? 'selected' : ''}>增益</option>
          <option value="lowpass" ${t === 'lowpass' ? 'selected' : ''}>低通</option>
          <option value="highpass" ${t === 'highpass' ? 'selected' : ''}>高通</option>
        </select>
        ${t !== 'gain' ? `
        <input type="range" min="20" max="20000" step="10" value="${n.params.freq ?? 1000}" data-action="filter-freq" data-node="${n.id}"
          style="--fill:${((Math.log10((n.params.freq ?? 1000) / 20)) / 3 * 100).toFixed(0)}%" aria-label="截止频率" />
        <span class="fr-val">${freqText(n.params.freq ?? 1000)}</span>` : ''}
      </div>`;
  } else if (n.kind === 'virtual') {
    body = `
      <div class="hint" title="转发目标：虚拟环回设备（BlackHole 等），其他应用可选择它作为输入">
        ${ICON.cast} 转发到 ${esc(n.ref?.name || '虚拟声卡（自动选择环回设备）')}
      </div>`;
  } else if (n.kind === 'recorder') {
    const rec = state.recordings.find((r) => r.nodeId === n.id);
    body = `
      <div class="card-controls">
        <button class="btn sm rec ${rec ? 'toggled' : ''}" data-action="rec" data-node="${n.id}">
          ${rec ? `${ICON.stop}<span class="rec-time" data-rec-time>${recTimeText(rec.ms)}</span>` : `${ICON.rec} 录音`}
        </button>
        <span class="rec-state">${rec ? '录制中 — 输入总线' : `${n.inChannels} 声道输入`}</span>
      </div>`;
  }
  return `
  <div class="pnode kind-${n.kind} ${muted ? 'muted' : ''}" style="left:${x}px;top:${y}px" data-node="${n.id}" data-proc>
    ${portsHtml(n, 'in')}
    ${portsHtml(n, 'out')}
    <div class="pnode-head" data-drag title="拖拽移动；双击标题重命名">
      <span class="card-icon" style="width:24px;height:24px;border-radius:7px">${meta.icon}</span>
      <span class="pnode-title" data-action="proc-rename" title="双击重命名">${esc(nodeLabel(n))}</span>
      <span style="color:var(--text-3);flex:none" aria-hidden="true">${tiny(ICON.grip, 13)}</span>
      <button class="btn icon danger ghost" data-action="rm-node" data-node="${n.id}" aria-label="移除节点" title="移除节点"
        style="padding:2px 4px">${tiny(ICON.x, 12)}</button>
    </div>
    <div class="pnode-sub">${n.kind === 'recorder' ? `${n.inChannels} 入` : `${n.inChannels} 入 / ${n.channels} 出`}</div>
    <div class="pnode-body">
      ${body}
      ${n.kind !== 'recorder' ? `
      <div class="card-controls" style="margin-top:0">
        <div class="vol">
          <input type="range" min="0" max="100" value="${pct(vol)}" data-action="vol" data-node="${n.id}"
            style="--fill:${pct(vol)}%" ${muted ? 'disabled' : ''} aria-label="${esc(nodeLabel(n))} 音量" />
          <span class="vol-val">${pct(vol)}%</span>
        </div>
        <button class="btn sm ${muted ? 'toggled' : ''}" data-action="mute" data-node="${n.id}">${muted ? '已静音' : '静音'}</button>
      </div>` : ''}
      <div class="card-meter dual">
        <span class="dm"><i data-meter="nd-${n.id}-L"></i><span class="peak" data-peak="nd-${n.id}-L"></span></span>
        <span class="dm"><i data-meter="nd-${n.id}-R"></i><span class="peak" data-peak="nd-${n.id}-R"></span></span>
      </div>
    </div>
  </div>`;
}

function freqText(f) {
  return f >= 1000 ? `${(f / 1000).toFixed(1)}k` : `${Math.round(f)}`;
}

/* ---------------- empty state / templates ---------------- */

function emptyStateHtml() {
  const tpl = (id, icon, tint, name, desc, flow) => `
  <div class="template-card" data-action="template" data-t="${id}" role="button" tabindex="0">
    <span class="t-icon" style="color:${tint}">${icon}</span>
    <span class="t-name">${name}</span>
    <span class="t-desc">${desc}</span>
    <span class="t-flow">${flow}</span>
  </div>`;
  return `
  <div class="empty">
    <div style="display:flex;justify-content:center">${ICON.wave.replace('<svg', '<svg width="44" height="44" style="color:var(--accent);opacity:.9"')}</div>
    <div class="big">创建你的第一个 Profile</div>
    <div class="sub">Profile 是一组音频路由配置：源 → 处理 → 输出。<br/>新建 Profile 不会改变系统现有路由；从模板开始，或在画布上自由接线。</div>
    <div class="template-grid">
      ${tpl('blank', ICON.plus, 'var(--text-2)', '空白 Profile', '从零开始，自由添加节点与连线。', '空画布')}
      ${tpl('podcast', ICON.mic, 'var(--kind-input)', '播客混录', '麦克风 + 混音器 + 输出/监听，边听边录。', '麦克风 → 混音器 → 输出')}
      ${tpl('app', ICON.app, 'var(--kind-application)', '录制应用音频', '只捕获某个应用（如 QQMusic），不惊动其他应用。', '应用 → 录音机')}
      ${tpl('sys', ICON.globe, 'var(--kind-system)', '捕获系统音频', '把整个系统的声音引到 wavway（需要 BlackHole）。', '系统音频 → 输出')}
    </div>
    <div class="hint" style="margin-top:22px">等价的 CLI：<code class="mono">wavway profile create "My Route"</code></div>
  </div>`;
}

async function applyTemplate(id) {
  await doAction(async () => {
    if (id === 'blank') {
      const p = await api('POST', '/api/profiles', { name: `Profile ${state.profiles.length + 1}` });
      state.selectedId = p.id;
      toast('已创建空白 Profile，添加源开始接线');
      return;
    }
    if (id === 'podcast') {
      const p = await api('POST', '/api/profiles', { name: '播客混录' });
      state.selectedId = p.id;
      const mic = state.physical.inputs.find((x) => !x.virtual) || state.physical.inputs[0];
      const spk = state.physical.outputs.find((x) => !x.virtual) || state.physical.outputs[0];
      if (!mic || !spk) throw new Error('未找到物理输入/输出设备');
      const src = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'input', device: { id: mic.id, name: mic.name }, volume: 0.85 });
      const mix = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'mixer', name: '主混音', channels: 2 });
      const out = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'device', device: { id: spk.id, name: spk.name }, volume: 0.9 });
      await connectAll(p.id, src, mix);
      await connectAll(p.id, mix, out);
      toast('模板就绪：麦克风 → 混音器 → 输出，可再加录音机');
      return;
    }
    if (id === 'app') {
      const p = await api('POST', '/api/profiles', { name: '应用录音' });
      state.selectedId = p.id;
      await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'recorder', name: '录音机', inChannels: 2 });
      state.addTab = 'application';
      toast('Profile 已创建 — 点击要捕获的应用，将自动接到录音机');
      render();
      await openAddPopover('[data-action="open-add-source"]');
      return;
    }
    if (id === 'sys') {
      const p = await api('POST', '/api/profiles', { name: '系统音频' });
      state.selectedId = p.id;
      try {
        await api('POST', '/api/system-audio', { action: 'on', profileId: p.id });
        toast('系统音频已接入：系统输出已切到环回设备，原输出保留在输出列');
      } catch (err) {
        toast(`Profile 已创建，但系统音频不可用：${esc(err.message)}`, { err: true });
      }
      return;
    }
  });
}

/** 声道对齐批量连线（身份映射，取两侧较小的声道数）。 */
async function connectAll(profileId, from, to) {
  const n = Math.min(outPorts(from), inPorts(to));
  for (let c = 0; c < n; c++) {
    try {
      await api('POST', `/api/profiles/${profileId}/edges`, { from: { node: from.id, ch: c }, to: { node: to.id, ch: c } });
    } catch {
      /* 已存在等情形跳过 */
    }
  }
}

/** 新增节点后的自动接线：唯一可配对端时按声道对齐连接。 */
async function autoWire(profileId, node) {
  const p = state.profiles.find((x) => x.id === profileId);
  if (!p) return;
  if (node.type === 'source') {
    const targets = p.nodes.filter((n) => n.id !== node.id && inPorts(n) > 0);
    if (targets.length === 1) await connectAll(p.id, node, targets[0]);
  } else if (node.type === 'output' || node.kind === 'recorder' || node.kind === 'virtual') {
    const feeders = p.nodes.filter((n) => n.id !== node.id && outPorts(n) > 0 && !p.edges.some((e) => e.from.node === n.id));
    if (feeders.length === 1) await connectAll(p.id, feeders[0], node);
  }
}

/* ---------------- flows（声道级连线，SVG 贝塞尔） ---------------- */

const SVGNS = 'http://www.w3.org/2000/svg';
let flowEls = {}; // edgeId -> { g, path, glow, dot, len, phase, fromNode }

function drawFlows() {
  const canvas = $('#canvas');
  const svg = $('#flow-svg');
  flowEls = {};
  if (!canvas || !svg) return;
  const svgBox = svg.getBoundingClientRect();
  if (!svgBox.width && !svgBox.height) return;
  const base = canvas.getBoundingClientRect();
  svg.innerHTML = '';
  svg.setAttribute('width', canvas.scrollWidth);
  svg.setAttribute('height', canvas.scrollHeight);
  const p = selectedProfile();
  if (!p) return;
  const byId = new Map(p.nodes.map((n) => [n.id, n]));
  for (const edge of p.edges) {
    const fromEl = portEl(edge.from.node, 'out', edge.from.ch);
    const toEl = portEl(edge.to.node, 'in', edge.to.ch);
    if (!fromEl || !toEl) continue;
    const a = centerOf(fromEl, base);
    const b = centerOf(toEl, base);
    const fromNode = byId.get(edge.from.node);
    const toNode = byId.get(edge.to.node);
    const label = fromNode && toNode
      ? `${nodeLabel(fromNode)} · ${portLabel(outPorts(fromNode), edge.from.ch)} → ${nodeLabel(toNode)} · ${portLabel(inPorts(toNode), edge.to.ch)}（点击断开）`
      : '信号连线（点击断开）';
    makeFlow(edge.id, `kind-${fromNode?.kind || 'input'}`, a.x, a.y, b.x, b.y, svg, label, edge.from.node);
  }
}

const portEl = (nodeId, dir, ch) => $(`[data-port="${nodeId}:${dir}:${ch}"]`);

function centerOf(el, base) {
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2 - base.left, y: r.top + r.height / 2 - base.top };
}

function makeFlow(key, cls, x1, y1, x2, y2, svg, label, fromNode) {
  const dx = Math.max(26, Math.min(96, Math.abs(x2 - x1) * 0.5));
  const dstr = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
  const g = document.createElementNS(SVGNS, 'g');
  g.classList.add('flow-g');
  g.dataset.key = key;
  g.dataset.from = fromNode || '';
  g.dataset.label = label || '';
  const glow = document.createElementNS(SVGNS, 'path');
  glow.setAttribute('d', dstr);
  glow.setAttribute('class', `flow-glow ${cls}`);
  const path = document.createElementNS(SVGNS, 'path');
  path.setAttribute('d', dstr);
  path.setAttribute('class', `flow-path ${cls}`);
  const hit = document.createElementNS(SVGNS, 'path');
  hit.setAttribute('d', dstr);
  hit.setAttribute('class', 'flow-hit');
  hit.setAttribute('tabindex', '0');
  hit.setAttribute('role', 'button');
  hit.setAttribute('aria-label', label || '信号连线');
  const dot = document.createElementNS(SVGNS, 'circle');
  dot.setAttribute('r', '2.6');
  dot.setAttribute('class', 'flow-dot');
  g.append(glow, path, dot, hit);
  svg.appendChild(g);
  let h = 0;
  for (const ch of key) h = (h * 31 + ch.charCodeAt(0)) % 997;
  flowEls[key] = { g, path, glow, dot, len: path.getTotalLength(), phase: h / 997 };
}

/** 已连接的端口加实心标记。 */
function markConnectedPorts() {
  const p = selectedProfile();
  if (!p) return;
  $$('.port').forEach((el) => el.classList.remove('connected'));
  for (const e of p.edges) {
    portEl(e.from.node, 'out', e.from.ch)?.classList.add('connected');
    portEl(e.to.node, 'in', e.to.ch)?.classList.add('connected');
  }
}

/* hover 连线：高亮两端卡片 */
function activateFlow(hitEl) {
  const g = hitEl.closest('.flow-g');
  const svg = $('#flow-svg');
  if (!svg || !g) return;
  $$('.flow-g', svg).forEach((x) => x.classList.remove('hovered'));
  g.classList.add('hovered');
  $$('.card.highlight, .pnode.highlight').forEach((c) => c.classList.remove('highlight'));
  const p = selectedProfile();
  const edge = p?.edges.find((e) => e.id === g.dataset.key);
  if (edge) {
    $(`.card[data-node="${edge.from.node}"], .pnode[data-node="${edge.from.node}"]`)?.classList.add('highlight');
    $(`.card[data-node="${edge.to.node}"], .pnode[data-node="${edge.to.node}"]`)?.classList.add('highlight');
  }
  let tip = $('#flow-tip');
  if (!tip) { tip = document.createElement('div'); tip.id = 'flow-tip'; tip.className = 'flow-tip'; tip.setAttribute('role', 'tooltip'); document.body.appendChild(tip); }
  tip.textContent = g.dataset.label;
  tip.style.display = 'block';
  const r = hitEl.getBoundingClientRect();
  tip.style.left = Math.min(window.innerWidth - 220, r.left + r.width / 2) + 'px';
  tip.style.top = Math.max(8, r.top - 30) + 'px';
}
function deactivateFlows() {
  $$('.flow-g').forEach((x) => x.classList.remove('hovered'));
  $$('.card.highlight, .pnode.highlight').forEach((c) => c.classList.remove('highlight'));
  const tip = $('#flow-tip');
  if (tip) tip.style.display = 'none';
}
document.addEventListener('mouseover', (e) => {
  const hit = e.target.closest?.('.flow-hit');
  if (hit) activateFlow(hit);
});
document.addEventListener('mouseout', (e) => {
  if (e.target.closest?.('.flow-hit')) deactivateFlows();
});
document.addEventListener('focusin', (e) => {
  const hit = e.target.closest?.('.flow-hit');
  if (hit) activateFlow(hit);
});
document.addEventListener('focusout', (e) => {
  if (e.target.closest?.('.flow-hit')) deactivateFlows();
});

/* ---------------- 端口连线交互：拖拽 或 点击-点击 ---------------- */

let connectDrag = null; // { fromEl, moved, tempPath }
let stickyPort = null;  // 点击模式起点端口元素

function compatibleTarget(fromEl, toEl) {
  if (!fromEl || !toEl || fromEl === toEl) return false;
  if (fromEl.dataset.node === toEl.dataset.node) return false;
  return fromEl.dataset.dir !== toEl.dataset.dir;
}

function beginConnect(el) {
  const svg = $('#flow-svg');
  if (!svg) return;
  const base = $('#canvas').getBoundingClientRect();
  const a = centerOf(el, base);
  const path = document.createElementNS(SVGNS, 'path');
  path.setAttribute('class', 'flow-temp');
  path.setAttribute('d', `M ${a.x} ${a.y} L ${a.x} ${a.y}`);
  svg.appendChild(path);
  connectDrag = { fromEl: el, moved: true, tempPath: path, origin: a };
  highlightCompatible(el);
}

function moveConnect(clientX, clientY) {
  if (!connectDrag) return;
  const base = $('#canvas').getBoundingClientRect();
  const x = clientX - base.left;
  const y = clientY - base.top;
  const o = connectDrag.origin;
  connectDrag.tempPath.setAttribute('d', `M ${o.x} ${o.y} L ${x} ${y}`);
}

function highlightCompatible(fromEl) {
  const wantDir = fromEl.dataset.dir === 'out' ? 'in' : 'out';
  $$(`.port.dir-${wantDir}`).forEach((el) => {
    if (compatibleTarget(fromEl, el)) el.classList.add('can-conn');
  });
}

function clearConnect() {
  connectDrag?.tempPath?.remove();
  connectDrag = null;
  $$('.port.can-conn').forEach((el) => el.classList.remove('can-conn'));
}

function cancelSticky() {
  stickyPort?.classList.remove('sticky');
  stickyPort = null;
  $$('.port.can-conn').forEach((el) => el.classList.remove('can-conn'));
}

async function tryConnect(fromEl, toEl) {
  const p = selectedProfile();
  if (!p) return;
  const from = { node: fromEl.dataset.node, ch: Number(fromEl.dataset.ch) };
  const to = { node: toEl.dataset.node, ch: Number(toEl.dataset.ch) };
  await doAction(async () => {
    await api('POST', `/api/profiles/${p.id}/edges`, { from, to });
    const fn = p.nodes.find((n) => n.id === from.node);
    const tn = p.nodes.find((n) => n.id === to.node);
    toast(`已连接 <code>${esc(nodeLabel(fn))}·${portLabel(outPorts(fn), from.ch)}</code> → <code>${esc(nodeLabel(tn))}·${portLabel(inPorts(tn), to.ch)}</code>`);
  });
}

document.addEventListener('pointerdown', (e) => {
  const port = e.target.closest?.('.port');
  if (!port || e.button !== 0) return;
  if (stickyPort && compatibleTarget(stickyPort, port)) return; // 由 click 处理完成
  connectDrag = { fromEl: port, moved: false, tempPath: null, startX: e.clientX, startY: e.clientY };
  e.preventDefault();
});

document.addEventListener('pointermove', (e) => {
  if (!connectDrag) return;
  if (!connectDrag.moved) {
    if (Math.hypot(e.clientX - connectDrag.startX, e.clientY - connectDrag.startY) < 5) return;
    connectDrag.moved = true;
    beginConnect(connectDrag.fromEl);
  }
  moveConnect(e.clientX, e.clientY);
});

document.addEventListener('pointerup', (e) => {
  if (!connectDrag) return;
  const drag = connectDrag;
  if (drag.moved) {
    const target = document.elementFromPoint(e.clientX, e.clientY)?.closest?.('.port');
    clearConnect();
    if (target && compatibleTarget(drag.fromEl, target)) tryConnect(drag.fromEl, target);
  } else {
    clearConnect();
    // 单击端口：进入 sticky 连接模式（完成在 click 事件里处理）
    cancelSticky();
    stickyPort = drag.fromEl;
    stickyPort.classList.add('sticky');
    highlightCompatible(stickyPort);
    toast('已选中端口 — 点击对侧端口完成连接（Esc 取消）');
  }
  connectDrag = null;
});

/* ---------------- 处理节点拖拽（自由画布） ---------------- */

let nodeDrag = null; // { el, nodeId, offX, offY, moved }

document.addEventListener('pointerdown', (e) => {
  const head = e.target.closest?.('.pnode-head');
  if (!head || e.button !== 0) return;
  if (e.target.closest('button, input, select, [data-action="rm-node"]')) return;
  const el = head.closest('.pnode');
  const field = $('#proc-field');
  if (!el || !field) return;
  const fr = field.getBoundingClientRect();
  const er = el.getBoundingClientRect();
  nodeDrag = { el, field, nodeId: el.dataset.node, offX: e.clientX - er.left, offY: e.clientY - er.top, moved: false, baseW: fr.width };
  el.classList.add('dragging');
  e.preventDefault();
});

document.addEventListener('pointermove', (e) => {
  if (!nodeDrag) return;
  nodeDrag.moved = true;
  interactingUntil = Date.now() + 600;
  const { el, field, offX, offY } = nodeDrag;
  const fr = field.getBoundingClientRect();
  const x = Math.max(0, Math.min(fr.width - el.offsetWidth, e.clientX - fr.left - offX));
  const y = Math.max(0, Math.min(Math.max(fr.height - el.offsetHeight, 0), e.clientY - fr.top - offY));
  el.style.left = `${Math.round(x)}px`;
  el.style.top = `${Math.round(y)}px`;
  requestAnimationFrame(() => drawFlows());
});

document.addEventListener('pointerup', async (e) => {
  if (!nodeDrag) return;
  const { el, nodeId, moved } = nodeDrag;
  el.classList.remove('dragging');
  nodeDrag = null;
  if (!moved) return;
  const p = selectedProfile();
  const x = Math.round(parseFloat(el.style.left));
  const y = Math.round(parseFloat(el.style.top));
  // 画布高度随节点生长
  const field = $('#proc-field');
  if (field) field.style.minHeight = `${Math.max(460, y + 320)}px`;
  await doAction(() => api('PATCH', `/api/profiles/${p.id}/nodes/${nodeId}`, { x, y }));
  drawFlows();
});

/* 双击处理节点标题重命名 */
document.addEventListener('dblclick', (e) => {
  const title = e.target.closest?.('.pnode-title');
  if (!title) return;
  const p = selectedProfile();
  const node = p?.nodes.find((n) => n.id === title.closest('.pnode').dataset.node);
  if (!node) return;
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'pnode-title-input';
  input.value = nodeLabel(node);
  title.replaceWith(input);
  renaming = true;
  input.focus();
  input.select();
  const commit = async () => {
    renaming = false;
    const name = input.value.trim();
    if (name && name !== nodeLabel(node)) {
      await doAction(() => api('PATCH', `/api/profiles/${p.id}/nodes/${node.id}`, { name }));
    }
    render();
  };
  input.addEventListener('blur', commit);
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') input.blur();
    if (ev.key === 'Escape') { input.removeEventListener('blur', commit); renaming = false; render(); }
  });
});

/* ---------------- meters: rAF 平滑 + 峰值保持 + 流动点 ---------------- */

const meterTargets = {};
const meterFx = {};
let meterDom = {};

function computeTargets() {
  const p = selectedProfile();
  if (!p) return;
  const lv = state.levels[p.id]?.nodes;
  if (!lv) return;
  for (const node of p.nodes) {
    const e = lv[node.id];
    if (!e) continue;
    const isSink = node.type === 'output' || node.kind === 'recorder';
    const main = isSink ? e.in : e.out;
    const chs = isSink ? e.inCh : e.outCh;
    meterTargets[`nd-${node.id}`] = node.params?.muted ? 0 : main || 0;
    meterTargets[`nd-${node.id}-L`] = chs?.[0] ?? main ?? 0;
    meterTargets[`nd-${node.id}-R`] = chs?.[1] ?? chs?.[0] ?? main ?? 0;
  }
  // 侧栏迷你表：profile 内最大节点电平
  for (const [pid, l] of Object.entries(state.levels)) {
    let m = 0;
    for (const v of Object.values(l.nodes || {})) m = Math.max(m, v.out || 0, v.in || 0);
    meterTargets[`dev-${pid}`] = m;
  }
  // 连线流动强度 = 上游节点 out 电平
  for (const [key, f] of Object.entries(flowEls)) {
    const fromNode = f.g.dataset.from;
    if (fromNode) meterTargets[`flow-${key}`] = lv?.[fromNode]?.out || 0;
  }
}

const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
let meterTimer = null;
let lastFrameTs = 0;
let idleSince = 0;

function rafMeterLoop(t) {
  lastFrameTs = t;
  meterFrame(t);
  if (meterTimer) requestAnimationFrame(rafMeterLoop);
}
function startMeters() {
  if (meterTimer) return;
  idleSince = 0;
  lastFrameTs = performance.now();
  meterTimer = setInterval(() => {
    if (performance.now() - lastFrameTs > 120) meterFrame(performance.now());
  }, 40);
  requestAnimationFrame(rafMeterLoop);
}
function stopMeters() {
  clearInterval(meterTimer);
  meterTimer = null;
}

function meterFrame(t) {
  let anySignal = false;
  for (const key in meterDom) {
    const target = meterTargets[key] || 0;
    if (target > 0.004) anySignal = true;
    let fx = meterFx[key];
    if (!fx) fx = meterFx[key] = { disp: 0, peak: 0, peakAt: 0 };
    fx.disp = target > fx.disp ? target : Math.max(target, fx.disp * 0.9);
    if (target >= fx.peak) { fx.peak = target; fx.peakAt = t; }
    else if (t - fx.peakAt > 900) fx.peak = Math.max(target, fx.peak * 0.975);
    if (fx.disp > 0.0004) anySignal = true;
    const dom = meterDom[key];
    const w = pctDb(fx.disp);
    if (dom.fill) dom.fill.style.width = w + '%';
    if (dom.mini) dom.mini.style.width = w + '%';
    if (dom.peak) {
      const pw = pctDb(fx.peak);
      dom.peak.style.opacity = fx.peak > 0.002 ? '1' : '0';
      dom.peak.style.left = `calc(${pw}% - 1.5px)`;
    }
  }
  for (const [key, f] of Object.entries(flowEls)) {
    const lvl = meterTargets[`flow-${key}`] || 0;
    const active = lvl > 0.004;
    f.g.classList.toggle('flowing', active);
    f.glow.style.opacity = active ? (0.1 + 0.32 * Math.min(1, Math.sqrt(lvl))).toFixed(3) : '0';
    f.dot.setAttribute('r', (2.1 + 1.1 * Math.min(1, Math.sqrt(lvl))).toFixed(2));
    if (!reduceMotion) {
      if (active) {
        const tt = ((t / 1000) * (0.22 + 0.35 * Math.min(1, Math.sqrt(lvl))) + f.phase) % 1;
        const p = f.path.getPointAtLength(tt * f.len);
        f.dot.setAttribute('cx', p.x);
        f.dot.setAttribute('cy', p.y);
      } else {
        const p = f.path.getPointAtLength(f.len * 0.5);
        f.dot.setAttribute('cx', p.x);
        f.dot.setAttribute('cy', p.y);
      }
    }
  }
  if (!anySignal) {
    if (!idleSince) idleSince = t;
    if (t - idleSince > 3000) stopMeters();
  } else idleSince = 0;
}

function bindMeterDom() {
  meterDom = {};
  $$('[data-meter]').forEach((el) => {
    const key = el.dataset.meter;
    (meterDom[key] = meterDom[key] || {}).fill = el;
  });
  $$('[data-peak]').forEach((el) => {
    const key = el.dataset.peak;
    (meterDom[key] = meterDom[key] || {}).peak = el;
  });
  $$('[data-mini]').forEach((el) => {
    const key = `dev-${el.dataset.mini}`;
    (meterDom[key] = meterDom[key] || {}).mini = el;
  });
  computeTargets();
}

/* ---------------- 录音计时 ---------------- */

function recTimeText(ms) {
  const s = Math.floor((ms || 0) / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}
setInterval(async () => {
  const recs = await api('GET', '/api/record/status').catch(() => null);
  if (!recs) return;
  const prev = JSON.stringify(state.recordings);
  state.recordings = recs;
  for (const r of recs) {
    const el = $(`[data-rec-time]`);
    if (el && el.closest('.pnode')?.dataset.node === r.nodeId) el.textContent = recTimeText(r.ms);
  }
  if (JSON.stringify(state.recordings) !== prev) {
    // 录音开始/结束 → 重绘画布上的录音机节点
    render();
  }
}, 1500);

/* ---------------- popover ---------------- */

let popover = null; // { el, kind, selector, opener }
let popSearch = '';

async function openAddPopover(selector, tab) {
  const anchor = $(selector);
  if (!anchor) return;
  if (tab) state.addTab = tab;
  const kind = selector.includes('add-output') ? 'output' : selector.includes('add-proc') ? 'proc' : selector.includes('new-profile') ? 'new' : 'source';
  closePopover();
  const layer = $('#popover-layer');
  layer.setAttribute('aria-hidden', 'false');
  const el = document.createElement('div');
  el.className = 'popover';
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', kind === 'output' ? '添加输出设备' : kind === 'proc' ? '添加处理节点' : kind === 'new' ? '新建 Profile' : '添加源');
  layer.appendChild(el);
  popover = { el, kind, selector, opener: document.activeElement };
  popSearch = '';
  renderPopover();
  positionPopover(anchor, el);
  anchor.setAttribute('aria-expanded', 'true');
  const search = $('.pop-search', el);
  const firstItem = $('.pop-item', el);
  if (search) search.focus();
  else if (firstItem) firstItem.focus();
  layer.onkeydown = (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const items = $$('.pop-item', el);
      if (!items.length) return;
      e.preventDefault();
      const i = items.indexOf(document.activeElement);
      const next = items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length + (i < 0 ? 1 : 0)) % items.length];
      next.focus();
      next.scrollIntoView({ block: 'nearest' });
      return;
    }
    if (e.key !== 'Tab') return;
    const focusables = $$('button, input, [role="button"], [tabindex]:not([tabindex="-1"])', el)
      .filter((x) => !x.disabled && x.tabIndex >= 0);
    if (!focusables.length) return;
    const i = focusables.indexOf(document.activeElement);
    e.preventDefault();
    focusables[(i + (e.shiftKey ? -1 : 1) + focusables.length) % focusables.length].focus();
  };
}

function closePopover() {
  if (popover) {
    const a = $(popover.selector);
    if (a) a.setAttribute('aria-expanded', 'false');
  }
  const layer = $('#popover-layer');
  layer.setAttribute('aria-hidden', 'true');
  layer.innerHTML = '';
  layer.onkeydown = null;
  if (popover && popover.opener && popover.opener.isConnected) popover.opener.focus();
  popover = null;
  if (pendingRender) { pendingRender = false; render(); }
}

function positionPopover(anchor, el) {
  const r = anchor.getBoundingClientRect();
  const w = Math.min(390, window.innerWidth - 24);
  let x = Math.min(Math.max(12, r.left), window.innerWidth - w - 12);
  el.style.left = x + 'px';
  el.style.width = w + 'px';
  el.style.top = '0px';
  const ph = el.offsetHeight;
  const below = r.bottom + 8;
  const above = r.top - 8 - ph;
  el.style.top = Math.max(10, below + ph < window.innerHeight - 10 ? below : Math.max(above, 10)) + 'px';
}

function renderPopover() {
  if (!popover) return;
  const { el, kind } = popover;
  if (kind === 'new') {
    el.innerHTML = `
      <div class="pop-head"><div class="pop-title">${ICON.plus} 新建 Profile</div></div>
      <div class="pop-body">${newProfileItemsHtml()}</div>`;
    return;
  }
  if (kind === 'proc') {
    const meta = {
      mixer: [ICON.flow, '混音器', '多条连线进同一输入端口即混音', 'var(--kind-mixer)'],
      filter: [ICON.filter, '滤波器', '低通 / 高通 / 增益', 'var(--kind-filter)'],
      virtual: [ICON.card, '虚拟声卡', '转发到 BlackHole 等环回设备', 'var(--kind-virtual)'],
      recorder: [ICON.rec, '录音机', '录制输入总线为 WAV', 'var(--kind-recorder)'],
    };
    el.innerHTML = `
      <div class="pop-head"><div class="pop-title">${ICON.flow} 添加处理节点 <span style="color:var(--text-3);font-weight:400">— 放置到自由画布</span></div></div>
      <div class="pop-body">
        ${Object.entries(meta).map(([k, m]) => `
        <div class="pop-item" data-action="add-proc" data-kind="${k}" role="button" tabindex="0">
          <span class="pi-icon" style="color:${m[3]}">${m[0]}</span>
          <span class="pi-name"><b>${m[1]}</b><div class="pi-meta">${m[2]}</div></span>
          <span class="pi-add">${ICON.chev}</span>
        </div>`).join('')}
      </div>`;
    return;
  }
  if (kind === 'output') {
    const items = state.physical.outputs
      .filter((p) => p.name.toLowerCase().includes(popSearch.toLowerCase()))
      .map((p) => popoverItem(ICON.speaker, p.name, p.virtual ? '虚拟设备' : p.default ? '系统默认' : '', { 'data-action': 'add-output', 'data-ref-id': esc(p.id), 'data-ref-name': esc(p.name) }));
    el.innerHTML = `
      <div class="pop-head">
        <div class="pop-title">${ICON.speaker} 添加输出设备 <span style="color:var(--text-3);font-weight:400">— 监听也是一种输出</span></div>
        <input class="pop-search" type="search" placeholder="搜索设备…" value="${esc(popSearch)}" aria-label="搜索设备" />
      </div>
      <div class="pop-body">${items.join('') || '<div class="pop-empty">没有匹配的输出设备</div>'}</div>`;
    bindPopoverSearch();
    markPopoverAdded();
    return;
  }
  // source popover
  const tabs = [
    ['application', `${ICON.app} 应用`],
    ['input', `${ICON.mic} 输入设备`],
    ['system', `${ICON.globe} 系统音频`],
  ];
  el.innerHTML = `
    <div class="pop-head">
      <div class="pop-title">${ICON.plus} 添加源 <span style="color:var(--text-3);font-weight:400">— 应用路由按应用名记录，重启自动恢复</span></div>
      <input class="pop-search" type="search" placeholder="搜索…" value="${esc(popSearch)}" aria-label="搜索源" />
      <div class="seg" style="margin-top:9px" role="tablist" aria-label="源类型">
        ${tabs.map(([id, label]) => `<button role="tab" aria-selected="${state.addTab === id}" tabindex="${state.addTab === id ? '0' : '-1'}" class="${state.addTab === id ? 'active' : ''}" data-action="add-tab" data-tab="${id}">${label}</button>`).join('')}
      </div>
    </div>
    <div class="pop-body">${sourceBodyHtml()}</div>`;
  bindPopoverSearch();
  markPopoverAdded();
}

function refreshPopoverBody() {
  if (!popover) return;
  const body = $('.pop-body', popover.el);
  if (!body) return;
  if (popover.kind === 'output') {
    const items = state.physical.outputs
      .filter((p) => p.name.toLowerCase().includes(popSearch.toLowerCase()))
      .map((p) => popoverItem(ICON.speaker, p.name, p.virtual ? '虚拟设备' : p.default ? '系统默认' : '', { 'data-action': 'add-output', 'data-ref-id': esc(p.id), 'data-ref-name': esc(p.name) }));
    body.innerHTML = items.join('') || '<div class="pop-empty">没有匹配的输出设备</div>';
  } else if (popover.kind === 'source') {
    body.innerHTML = sourceBodyHtml();
  }
  markPopoverAdded();
}

function newProfileItemsHtml() {
  const meta = {
    blank: [ICON.plus, '空白 Profile', '从零开始自由配置', 'var(--text-2)'],
    podcast: [ICON.mic, '播客混录', '麦克风+混音器+输出，开箱即用', 'var(--kind-input)'],
    app: [ICON.app, '录制应用音频', '只捕获单个应用并录音', 'var(--kind-application)'],
    sys: [ICON.globe, '系统音频', '捕获全部系统声音（BlackHole）', 'var(--kind-system)'],
  };
  return ['blank', 'podcast', 'app', 'sys']
    .map((t) => {
      const m = meta[t];
      return `<div class="pop-item" data-action="template" data-t="${t}" role="button" tabindex="0"><span class="pi-icon" style="color:${m[3]}">${m[0]}</span><span class="pi-name"><b>${m[1]}</b><div class="pi-meta">${m[2]}</div></span><span class="pi-add">${ICON.chev}</span></div>`;
    })
    .join('');
}

function sourceBodyHtml() {
  let items = [];
  let note = '';
  const d = selectedProfile();
  const q = popSearch.toLowerCase();
  if (state.addTab === 'input') {
    items = state.physical.inputs
      .filter((p) => p.name.toLowerCase().includes(q))
      .map((p) => popoverItem(ICON.mic, p.name, p.virtual ? '虚拟环回' : '', { 'data-action': 'add-source', 'data-kind': 'input', 'data-ref-id': esc(p.id), 'data-ref-name': esc(p.name) }));
  } else if (state.addTab === 'system') {
    const sys = state.sysAudio || {};
    note = `
      <div class="pop-note">
        <b>${ICON.globe.replace('<svg', '<svg width="13" height="13" style="vertical-align:-2px"')} 系统音频（全部应用）</b><br/>
        会把系统默认输出切换到环回设备（BlackHole），并把原输出自动加入输出列 —— 声音不会中断。
        ${sys.supported ? '' : '<br/><span style="color:var(--warn)">未检测到环回设备：brew install blackhole-2ch</span>'}
      </div>`;
    items = [
      { t: sys.active ? 'off' : 'on', name: sys.active ? '关闭系统音频捕获' : '启用系统音频捕获', meta: sys.active ? `当前经 ${esc(sys.loopback?.name || '环回设备')}` : sys.supported ? '可用' : '不可用' },
    ].map((x) => popoverItem(ICON.globe, x.name, x.meta, { 'data-action': 'sysaudio', 'data-sys': x.t }));
  } else {
    const sys = state.sysAudio || {};
    note = `
      <div class="pop-note">
        <b>${ICON.app.replace('<svg', '<svg width="13" height="13" style="vertical-align:-2px"')} 只捕获选中的应用</b> —— 无需改变系统输出，应用重启后自动重新挂载。
        想抓取全部系统声音？<b data-action="add-tab" data-tab="system" role="button" tabindex="0" style="cursor:pointer;border-bottom:1px dashed var(--accent)">系统音频</b>
        ${sys.active && sys.previousOutput ? `<br/>已切换系统输出：${esc(sys.previousOutput.name)}` : ''}
      </div>`;
    const apps = [...state.apps]
      .sort((a, b) => (b.audioActive ? 1 : 0) - (a.audioActive ? 1 : 0) || (b.pid ? 1 : 0) - (a.pid ? 1 : 0) || a.name.localeCompare(b.name))
      .filter((a) => a.name.toLowerCase().includes(q));
    items = apps.map((a) =>
      popoverItem(ICON.app, a.name,
        a.audioActive ? '<span class="pi-live">正在发声</span>' : a.pid ? `pid ${a.pid}` : '未运行',
        { 'data-action': 'add-source', 'data-kind': 'application', 'data-ref-name': esc(a.name) }));
  }
  return note + items.join('') + (items.length ? '' : '<div class="pop-empty">没有匹配项</div>');
}

function popoverItem(icon, name, meta, data) {
  const attrs = Object.entries(data).map(([k, v]) => `${k}="${v}"`).join(' ');
  return `
  <div class="pop-item" ${attrs} role="button" tabindex="0">
    <span class="pi-icon">${icon}</span>
    <span class="pi-name">${esc(name)}</span>
    <span class="pi-meta">${meta}</span>
    <span class="pi-add" data-add-mark>${ICON.plus.replace('width="15"', 'width="13"').replace('height="15"', 'height="13"')}</span>
  </div>`;
}

function bindPopoverSearch() {
  const input = $('.pop-search', popover.el);
  if (!input) return;
  input.addEventListener('input', () => {
    popSearch = input.value;
    refreshPopoverBody();
  });
}

function markPopoverAdded() {
  if (!popover) return;
  const d = selectedProfile();
  if (!d) return;
  let added = null;
  let action = null;
  if (popover.kind === 'source' && state.addTab !== 'system') {
    added = new Set(d.nodes.filter((n) => n.type === 'source' && n.kind !== 'system').map((n) => `${n.kind}:${n.ref?.id || n.ref?.name}`));
    action = 'add-source';
  } else if (popover.kind === 'output') {
    added = new Set(d.nodes.filter((n) => n.kind === 'device').map((n) => n.ref.id));
    action = 'add-output';
  } else {
    return;
  }
  $$(`.pop-item[data-action="${action}"]`, popover.el).forEach((item) => {
    const key = action === 'add-source'
      ? `${item.dataset.kind}:${item.dataset.kind === 'input' ? item.dataset.refId : item.dataset.refName}`
      : item.dataset.refId;
    const isAdded = added.has(key);
    item.classList.toggle('added', isAdded);
    if (isAdded) item.setAttribute('aria-disabled', 'true');
    else item.removeAttribute('aria-disabled');
    const mark = $('[data-add-mark]', item);
    if (mark) mark.innerHTML = isAdded
      ? `<span style="color:var(--ok);display:inline-flex">${tiny(ICON.check, 13)}</span>`
      : tiny(ICON.plus, 13);
  });
}

/* ---------------- events ---------------- */

document.addEventListener('click', async (e) => {
  const layer = e.target.closest('#popover-layer');
  if (layer && e.target === layer) { closePopover(); return; }

  // sticky 端口模式：点击兼容端口完成连线；点击空白/不兼容端口取消
  const clickedPort = e.target.closest?.('.port');
  if (stickyPort) {
    if (clickedPort && clickedPort !== stickyPort) {
      if (compatibleTarget(stickyPort, clickedPort)) {
        const a = stickyPort;
        cancelSticky();
        await tryConnect(a, clickedPort);
        return;
      }
      cancelSticky();
    } else if (!clickedPort) {
      cancelSticky();
    }
    // clickedPort === stickyPort：刚选中的那次点击，保持 sticky
  }

  // 点击连线 → 断开
  const hit = e.target.closest?.('.flow-hit');
  if (hit) {
    const g = hit.closest('.flow-g');
    const p = selectedProfile();
    const edge = p?.edges.find((x) => x.id === g?.dataset.key);
    if (edge && p) {
      await doAction(async () => {
        await api('DELETE', `/api/profiles/${p.id}/edges/${edge.id}`);
        toast('已断开连线');
      });
      deactivateFlows();
    }
    return;
  }

  const el = e.target.closest('[data-action]');
  if (!el) return;
  const action = el.dataset.action;
  const p = selectedProfile();

  if (action === 'template') { const t = el.dataset.t; closePopover(); await applyTemplate(t); return; }
  if (action === 'add-tab') {
    if (!popover) return;
    state.addTab = el.dataset.tab;
    popSearch = '';
    const s = $('.pop-search', popover.el);
    if (s) s.value = '';
    if (popover.kind === 'source') refreshPopoverBody();
    return;
  }
  if (action === 'sysaudio') {
    if (!popover) return;
    const sys = state.sysAudio || {};
    await doAction(async () => {
      if (sys.active) await api('POST', '/api/system-audio', { action: 'off' });
      else await api('POST', '/api/system-audio', { action: 'on', profileId: p?.id });
      state.sysAudio = await api('GET', '/api/system-audio').catch(() => state.sysAudio);
    });
    refreshPopoverBody();
    return;
  }
  if (action === 'add-source') {
    if (el.classList.contains('added')) return;
    const body = { kind: el.dataset.kind };
    if (body.kind === 'input') body.device = { id: el.dataset.refId, name: el.dataset.refName };
    if (body.kind === 'application') body.app = el.dataset.refName;
    await doAction(async () => {
      const node = await api('POST', `/api/profiles/${p.id}/nodes`, body);
      toast(`已添加源 <code>${esc(el.dataset.refName)}</code>`);
      await refreshProfiles();
      await autoWire(p.id, node);
    });
    markPopoverAdded();
    return;
  }
  if (action === 'add-output') {
    if (el.classList.contains('added')) return;
    await doAction(async () => {
      const node = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'device', device: { id: el.dataset.refId, name: el.dataset.refName } });
      toast(`已添加输出 <code>${esc(el.dataset.refName)}</code>`);
      await refreshProfiles();
      await autoWire(p.id, node);
    });
    markPopoverAdded();
    return;
  }
  if (action === 'add-proc') {
    closePopover();
    await doAction(async () => {
      const idx = p.nodes.filter((n) => n.type === 'processor').length;
      const spec = { kind: el.dataset.kind };
      if (spec.kind === 'filter') spec.filterType = 'lowpass';
      if (spec.kind === 'virtual') {
        const loop = state.physical.outputs.find((o) => o.virtual) || state.sysAudio?.loopback;
        if (loop) spec.device = { id: loop.id, name: loop.name };
      }
      const node = await api('POST', `/api/profiles/${p.id}/nodes`, { ...spec, x: 40 + (idx % 2) * 250, y: 30 + Math.floor(idx / 2) * 200 });
      toast(`已添加${kindMeta[spec.kind].label}，从端口拖出连线`);
      await refreshProfiles();
      await autoWire(p.id, node);
    });
    return;
  }
  if (popover && !e.target.closest('.popover')) closePopover();

  if (action === 'open-add-source') { popSearch = ''; await openAddPopover('[data-action="open-add-source"]'); return; }
  if (action === 'open-add-output') { popSearch = ''; await openAddPopover('[data-action="open-add-output"]'); return; }
  if (action === 'open-add-proc') { await openAddPopover('[data-action="open-add-proc"]'); return; }

  if (!p) return;

  if (action === 'edit-name') {
    const nameEl = $('.dev-name', el);
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'dev-title-input';
    input.value = p.name;
    el.replaceWith(input);
    renaming = true;
    input.focus();
    input.select();
    const commit = async () => {
      renaming = false;
      const name = input.value.trim();
      if (name && name !== p.name) await doAction(() => api('PATCH', `/api/profiles/${p.id}`, { name }));
      render();
    };
    input.addEventListener('blur', commit);
    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') input.blur();
      if (ev.key === 'Escape') { input.removeEventListener('blur', commit); renaming = false; render(); }
    });
    return;
  }
  if (action === 'tone') {
    await doAction(async () => {
      await api('POST', '/api/audio/tone', { profileId: p.id, freq: 440, ms: 1500, amp: 0.85 });
      toast('已注入 440 Hz 测试音（1.5s）');
      const btn = $('[data-action="tone"]');
      if (btn) {
        btn.classList.add('tone-playing');
        setTimeout(() => btn.classList.remove('tone-playing'), 1600);
      }
    });
    return;
  }
  if (action === 'toggle-enabled') {
    await doAction(() => api('PATCH', `/api/profiles/${p.id}`, { enabled: el.checked }));
    return;
  }
  if (action === 'delete-profile') {
    const ok = await confirmModal({
      title: `删除 Profile「${p.name}」？`,
      body: `将移除 ${p.nodes.length} 个节点、${p.edges.length} 条连线的全部配置。此操作不可撤销。`,
    });
    if (ok) await doAction(() => api('DELETE', `/api/profiles/${p.id}`));
    return;
  }
  if (action === 'rm-node') {
    const node = p.nodes.find((n) => n.id === el.dataset.node);
    await doAction(async () => {
      await api('DELETE', `/api/profiles/${p.id}/nodes/${el.dataset.node}`);
      toast(`已移除 ${esc(nodeLabel(node))}（相关连线一并删除）`);
    });
    return;
  }
  if (action === 'mute') {
    const node = p.nodes.find((n) => n.id === el.dataset.node);
    if (node) { node.params.muted = !node.params.muted; render(); await doAction(() => api('PATCH', `/api/profiles/${p.id}/nodes/${node.id}`, { muted: node.params.muted })); }
    return;
  }
  if (action === 'mono') {
    const node = p.nodes.find((n) => n.id === el.dataset.node);
    if (node) { node.params.mono = !node.params.mono; render(); await doAction(() => api('PATCH', `/api/profiles/${p.id}/nodes/${node.id}`, { mono: node.params.mono })); }
    return;
  }
  if (action === 'mute-src') {
    const node = p.nodes.find((n) => n.id === el.dataset.node);
    if (node) { node.ref.muteOriginal = node.ref.muteOriginal !== true; render(); await doAction(() => api('PATCH', `/api/profiles/${p.id}/nodes/${node.id}`, { muteOriginal: node.ref.muteOriginal })); }
    return;
  }
  if (action === 'rec') {
    const nodeId = el.dataset.node;
    const active = state.recordings.some((r) => r.nodeId === nodeId);
    if (active) {
      await doAction(async () => {
        const res = await api('POST', '/api/record/stop', { nodeId, file: `wavway-${new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-')}.wav` });
        state.recordings = state.recordings.filter((r) => r.nodeId !== nodeId);
        if (res?.wav) toast(`已保存 <code>${esc(res.wav.file)}</code>（${res.wav.frames} 帧）`);
        else toast('录制已停止');
      });
      render();
    } else {
      await doAction(async () => {
        await api('POST', '/api/record/start', { nodeId });
        state.recordings = [...state.recordings, { nodeId, ms: 0 }];
        toast('● 录制中 — 再次点击停止并保存 WAV');
      });
      render();
    }
    return;
  }
});

/* sliders：即时标签 + 去抖 PATCH；拖动期间延迟重渲染 */
document.addEventListener('pointerdown', (e) => {
  if (e.target.matches('input[type="range"]')) interactingUntil = Date.now() + 800;
});
document.addEventListener('input', (e) => {
  const el = e.target;
  if (el.matches('input[type="range"]')) interactingUntil = Date.now() + 800;
  if (el.dataset.action === 'vol') {
    const box = el.closest('.vol');
    const val = box && box.querySelector('.vol-val');
    if (val) val.textContent = el.value + '%';
    el.style.setProperty('--fill', el.value + '%');
    clearTimeout(el._t);
    el._t = setTimeout(async () => {
      const p = selectedProfile();
      if (!p) return;
      const v = Number(el.value) / 100;
      await doAction(() => api('PATCH', `/api/profiles/${p.id}/nodes/${el.dataset.node}`, { volume: v }));
    }, 140);
    return;
  }
  if (el.dataset.action === 'filter-freq') {
    el.style.setProperty('--fill', el.value + '%');
    const fr = el.closest('.filter-row');
    const val = fr && fr.querySelector('.fr-val');
    if (val) val.textContent = freqText(Number(el.value));
    clearTimeout(el._t);
    el._t = setTimeout(async () => {
      const p = selectedProfile();
      if (!p) return;
      await doAction(() => api('PATCH', `/api/profiles/${p.id}/nodes/${el.dataset.node}`, { freq: Number(el.value) }));
    }, 160);
  }
});

document.addEventListener('change', async (e) => {
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const action = el.dataset.action;
  const p = selectedProfile();
  if (!p) return;
  if (action === 'proc-channels') {
    const node = p.nodes.find((n) => n.id === el.closest('.pnode').dataset.node);
    try {
      await api('PATCH', `/api/profiles/${p.id}/nodes/${node.id}`, { channels: Number(el.value), inChannels: Number(el.value) });
    } catch (err) {
      toast(esc(err.message), { err: true });
    }
    return;
  }
  if (action === 'filter-type') {
    const node = p.nodes.find((n) => n.id === el.closest('.pnode')?.dataset.node);
    if (node) await doAction(() => api('PATCH', `/api/profiles/${p.id}/nodes/${node.id}`, { filterType: el.value }));
    return;
  }
});

/* keyboard */
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (connectDrag) { clearConnect(); connectDrag = null; return; }
    if (stickyPort) { cancelSticky(); return; }
    if (popover) closePopover();
    const layer = $('#modal-layer');
    if (layer.getAttribute('aria-hidden') === 'false') layer.click();
  }
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('[role="button"]') && !e.target.matches('button,li')) {
    e.preventDefault();
    e.target.click();
  }
});

/* sidebar selection + new profile */
$('#profile-list').addEventListener('click', (e) => {
  const row = e.target.closest('.prf-row');
  if (!row) return;
  state.selectedId = row.dataset.id;
  cancelSticky();
  render();
});
$('#new-profile').addEventListener('click', () => openAddPopover('#new-profile'));

/* window resize → redraw flows */
let resizeT;
window.addEventListener('resize', () => {
  clearTimeout(resizeT);
  resizeT = setTimeout(() => {
    drawFlows();
    if (popover) { const a = $(popover.selector); if (a) positionPopover(a, popover.el); }
  }, 120);
});

/* ---------------- SSE ---------------- */

async function refreshProfiles() {
  state.profiles = await api('GET', '/api/profiles').catch(() => state.profiles);
  ensureSelection();
}

function connectSSE() {
  const es = new EventSource('/api/events');
  let hadError = false;
  es.addEventListener('hello', async () => {
    state.connected = true;
    renderSidebar();
    if (hadError) {
      hadError = false;
      await loadAll().catch(() => {});
      render();
    }
  });
  es.addEventListener('profiles', (ev) => {
    state.profiles = JSON.parse(ev.data).profiles;
    ensureSelection();
    render();
    api('GET', '/api/hardware').then((h) => { state.hardware = h; renderHwLine(); }).catch(() => {});
    api('GET', '/api/system-audio').then((s2) => { state.sysAudio = s2; }).catch(() => {});
    markPopoverAdded();
  });
  es.addEventListener('levels', (ev) => {
    state.levels = JSON.parse(ev.data);
    computeTargets();
    startMeters();
  });
  es.onerror = () => {
    hadError = true;
    state.connected = false;
    renderSidebar();
  };
}

/* ---------------- boot ---------------- */

async function boot() {
  try {
    await loadAll();
    state.connected = true;
  } catch (err) {
    $('#main').innerHTML = `<div class="empty"><div class="big">无法连接 wavway daemon</div><div class="sub">${esc(err.message)}<br/><br/>启动：<code class="mono">node bin/wavway.js serve</code></div></div>`;
  }
  render();
  connectSSE();
  startMeters();
}

boot();
