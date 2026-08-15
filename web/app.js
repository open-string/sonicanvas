/* wavway web GUI v4 — 统一自由画布，vanilla JS，无构建步骤。
 *
 * 概念：
 *   Profile（配置集合）= 一张节点图：源 / 处理 / 输出 全部自由摆放在同一画布
 *   节点按声道展开端口；连线 = 输出端口 → 输入端口；多线进同一输入端口即混音
 *   应用原声 = 应用节点 → 系统默认输出 的虚拟连线（断开即静音原应用）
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
  recordings: [],
  levels: {},
  addTab: 'source',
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
  plus: I('<path d="M12 5v14M5 12h14"/>'),
  trash: I('<path d="M4 7h16M9.5 7V4.8h5V7M6.5 7l1 13h9l1-13"/><path d="M10 11v5.5M14 11v5.5"/>'),
  rec: I('<circle cx="12" cy="12" r="6" fill="currentColor" stroke="none"/>'),
  stop: I('<rect x="6.5" y="6.5" width="11" height="11" rx="2" fill="currentColor" stroke="none"/>'),
  tone: I('<path d="M4 12h2.5l1.8-4.5 2.6 9 2.4-6.5 1.4 2h4.3"/>'),
  pencil: I('<path d="M4 20l4.5-1L20 7.5a2.1 2.1 0 0 0-3-3L5.5 16 4 20z"/>'),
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

/** 真实通道数：设备节点端口数 = 声卡实际输入/输出通道（physical 携带，缺失回退配置）。 */
function physCh(dir, refId) {
  const list = dir === 'in' ? state.physical.inputs : state.physical.outputs;
  const e = (list || []).find((x) => x.id === refId);
  return e?.channels;
}

/** 应用节点实时输入通道数：录音来源声卡的真实通道数（无则回退节点配置）。 */
function appInCh(n) {
  const info = state.apps.find((a) => a.name === n.ref?.name);
  return info?.recording && info.inputDeviceInfo?.[0]?.channels
    ? Math.max(1, info.inputDeviceInfo[0].channels)
    : (n.inChannels || 2);
}

/** 应用节点实时输出通道数：播放去向设备的最大通道数（无则回退节点配置）。 */
function appOutCh(n) {
  const info = state.apps.find((a) => a.name === n.ref?.name);
  if (info?.playing) {
    const m = Math.max(0, ...(info.outputDeviceInfo || []).map((d) => d.channels || 0));
    if (m > 0) return m;
  }
  return n.channels || 2;
}

const inPorts = (n) => (n.type === 'output' ? (physCh('out', n.ref?.id) || n.channels) : n.type === 'processor' ? n.inChannels : n.kind === 'application' ? appInCh(n) : 0);
const outPorts = (n) => (n.type === 'source' ? (n.kind === 'application' ? appOutCh(n) : (physCh('in', n.ref?.id) || n.channels)) : n.type === 'processor' ? (n.kind === 'recorder' ? 0 : n.channels) : n.kind === 'device' && n.params?.capture ? (n.params.captureChannels || 2) : 0);
const nodeLabel = (n) => (n.type === 'processor' ? n.params?.name || kindMeta[n.kind].label : n.ref?.name || kindMeta[n.kind].label);
const portLabel = (total, c) => (total === 2 && c < 2 ? (c === 0 ? 'L' : 'R') : String(c + 1));

/** 统一画布缺省布局：源靠左、处理居中、输出靠右（未持久化坐标的节点按序堆叠）。 */
function nodePos(p, n) {
  if (n.x !== undefined && n.y !== undefined) return { x: n.x, y: n.y };
  const col = (kind) => p.nodes.filter((m) => m.kind === kind && m.x === undefined);
  const lane = n.type === 'source' ? 36 : n.type === 'output' ? 780 : 390;
  const same = col(n.kind).findIndex((m) => m.id === n.id);
  return { x: lane, y: 36 + Math.max(0, same) * 168 };
}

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
  renderTopbar();
  renderMain();
  afterRender();
  requestAnimationFrame(afterRender);
}

function afterRender() {
  drawFlows();
  markConnectedPorts();
  bindMeterDom();
  startMeters(); // 重渲染后恢复动画循环（闲置期间录音/播放开始时也能立即流动）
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

function renderTopbar() {
  const ul = $('#profile-tabs');
  ul.innerHTML = state.profiles
    .map((p) => `
      <button role="tab" data-id="${p.id}" class="prf-pill ${p.id === state.selectedId ? 'selected' : ''} ${p.enabled ? '' : 'off'}"
        aria-selected="${p.id === state.selectedId}" title="${esc(p.name)}（双击重命名）· ${p.nodes.length} 节点 ${p.edges.length} 连线">
        <span class="pp-dot"></span><span class="pp-name">${esc(p.name)}</span>
        <span class="pp-meta">${p.nodes.length}n</span>
      </button>`)
    .join('');
  $('#conn-dot').className = `dot ${state.connected ? 'on' : 'err'}`;
  $('#conn-text').innerHTML = state.connected ? '<b>daemon</b>' : '离线';
  renderHwLine();
  renderProfileActions();
}

function renderHwLine() {
  const hw = state.hardware;
  const dot = $('#hw-dot'), text = $('#hw-text');
  if (!hw || !hw.available) {
    dot.className = 'dot warn';
    text.innerHTML = '仅配置模式（无音频核）';
  } else if (hw.mode === 'core' && hw.started) {
    dot.className = 'dot on';
    text.innerHTML = `<b>实时核</b> ${hw.captures?.length || 0} 采集 / ${hw.players?.length || 0} 播放`;
  } else {
    dot.className = 'dot warn';
    text.innerHTML = '音频核待机';
  }
}

function renderProfileActions() {
  const box = $('#profile-actions');
  const p = selectedProfile();
  if (!p) { box.innerHTML = ''; return; }
  const wired = p.edges.some((e) => p.nodes.some((n) => n.type === 'source' && n.id === e.from.node));
  box.innerHTML = `
    <button class="btn sm" data-action="tone" ${wired ? '' : 'disabled'} title="向所有已接线的源注入测试音">${ICON.tone} 测试音</button>
    <label class="switch" title="${p.enabled ? '停用 Profile' : '启用 Profile'}">
      <input type="checkbox" data-action="toggle-enabled" ${p.enabled ? 'checked' : ''} /><i></i>
    </label>
    <button class="btn icon danger" data-action="delete-profile" aria-label="删除 Profile" title="删除 Profile">${ICON.trash}</button>`;
}

function renderMain() {
  const main = $('#main');
  const p = selectedProfile();
  if (!p) { main.innerHTML = emptyStateHtml(); return; }
  const sources = p.nodes.filter((n) => n.type === 'source');
  const processors = p.nodes.filter((n) => n.type === 'processor');
  const outputs = p.nodes.filter((n) => n.type === 'output');
  const hasApps = sources.some((n) => n.kind === 'application');
  main.innerHTML = `
    <div id="canvas-scroll">
      <div id="field" ${p.enabled ? '' : 'class="profile-off"'}>
        <svg class="flow-svg" id="flow-svg" aria-hidden="true"></svg>
        ${sources.map((n) => sourceCardHtml(n, p)).join('')}
        ${processors.map((n) => procNodeHtml(n)).join('')}
        ${outputs.map((n) => outputCardHtml(n)).join('')}
        ${p.nodes.length ? '' : canvasEmptyHtml()}
      </div>
    </div>
    <button class="fab" data-action="open-add">${ICON.plus} 添加节点</button>`;
}

function canvasEmptyHtml() {
  return `
  <div class="canvas-empty">
    <b>空画布</b><br/>
    右下角「添加节点」分类添加 源 / 处理 / 输出；<br/>
    所有节点自由拖拽，从输出端口连线到输入端口；多条线进同一端口 = 混音。<br/>
    正在发声的应用与使用中的设备会自动出现在画布上。
  </div>`;
}

/* ---------- 端口 ---------- */

const MAX_GUI_PORTS = 16;

/** 应用节点输入端口：录音中或已有入边时显示（否则隐藏 —— 没在录音送不进去）。
 *  端口数 = 录音来源声卡通道数，与录音连线一一对应。 */
function appInPortsHtml(n, p) {
  const info = state.apps.find((a) => a.name === n.ref.name);
  const wired = (p?.edges || []).some((e) => e.to.node === n.id);
  if (!(info?.recording || wired)) return '';
  return portsHtml({ ...n, inChannels: appInCh(n) }, 'in');
}

function portsHtml(node, dir) {
  const total = dir === 'in' ? inPorts(node) : outPorts(node);
  if (total <= 0) return '';
  const shown = Math.min(total, MAX_GUI_PORTS);
  let html = '';
  for (let c = 0; c < shown; c++) {
    html += `
    <button class="port dir-${dir}" data-port="${node.id}:${dir}:${c}" data-node="${node.id}" data-dir="${dir}" data-ch="${c}"
      title="${dir === 'out' ? '输出' : '输入'}端口 ${portLabel(total, c)} — 点击或拖拽连线" aria-label="${esc(nodeLabel(node))} ${dir === 'out' ? '输出' : '输入'}端口 ${portLabel(total, c)}">
      <span class="pd"></span><span class="pl">${portLabel(total, c)}</span>
    </button>`;
  }
  if (total > shown) html += `<span class="port-more" title="其余 ${total - shown} 个端口请用 CLI/API 连接">+${total - shown}</span>`;
  return `<div class="ports pr-${dir}" data-ports="${node.id}:${dir}">${html}</div>`;
}

function dragGripHtml() {
  return ''; // 保留占位：header 已含拖动手柄
}

/** 统一节点头：类型图标 + 名称 +（可选徽标）+ 关闭；整行 header 可拖动。 */
function nodeHeadHtml(node, icon, title, badge = '') {
  return `
  <div class="node-head" data-drag title="拖拽移动；双击名称重命名">
    <span class="card-icon">${icon}</span>
    <span class="node-title" title="${esc(title)}">${esc(title)}</span>
    ${badge}
    <button class="btn icon danger ghost nh-close" data-action="rm-node" data-node="${node.id}"
      aria-label="移除节点" title="移除节点">${tiny(ICON.x, 12)}</button>
  </div>`;
}

function sourceCardHtml(n, p) {
  const meta = kindMeta[n.kind] || kindMeta.input;
  const app = n.kind === 'application';
  const appInfo = app && state.apps.find((a) => a.name === n.ref.name);
  const recBadge = appInfo?.recording ? '<span class="rec-badge" title="应用正在录音（消费输入设备）— 点击红色录音连线可静音该声卡输入">REC</span>' : '';
  const vol = n.params.volume;
  const muted = n.params.muted;
  const pos = nodePos(p, n);
  // 输入设备节点：音量/静音 = 系统设备输入控制（双向同步）；不支持音量的设备只留静音
  const inputEntry = n.kind === 'input' ? (state.physical.inputs || []).find((x) => x.id === n.ref?.id) : null;
  const devCtl = inputEntry ? devCtlHtml(inputEntry.hwId, 'input', inputEntry) : '';
  return `
  <div class="card kind-${n.kind} ${muted ? 'muted' : ''} ${app ? 'has-in-ports' : ''} ${isAutoNode(n) ? 'auto-node' : ''}" style="left:${pos.x}px;top:${pos.y}px" data-node="${n.id}">
    ${app ? appInPortsHtml(n, p) : ''}
    ${portsHtml(n, 'out')}
    ${nodeHeadHtml(n, meta.icon, n.ref?.name || kindMeta.application.label, recBadge)}
    ${inputEntry ? devCtl : `
    <div class="card-controls">
      <div class="vol">
        <input type="range" min="0" max="100" value="${pct(vol)}" data-action="vol" data-node="${n.id}"
          style="--fill:${pct(vol)}%" ${muted ? 'disabled' : ''} aria-label="${esc(n.ref?.name)} 音量" />
        <span class="vol-val">${pct(vol)}%</span>
      </div>
      <button class="btn sm ${muted ? 'toggled' : ''}" data-action="mute" data-node="${n.id}" title="${app ? '静音该源与应用原声（默认输出不再出声）' : '静音该源'}">${muted ? '已静音' : '静音'}</button>
    </div>`}
    ${app ? '' : `
    <div class="card-controls" style="flex-wrap:wrap">
      <button class="btn sm ghost ${n.params.mono ? 'toggled' : ''}" data-action="mono" data-node="${n.id}"
        title="所有声道混合为单声道后复制到每个输出端口">${n.params.mono ? tiny(ICON.check, 11) + ' ' : ''}单声道</button>
    </div>`}
    <div class="card-meter dual" title="节点输出电平">
      <span class="dm"><i data-meter="nd-${n.id}-L"></i><span class="peak" data-peak="nd-${n.id}-L"></span></span>
      <span class="dm"><i data-meter="nd-${n.id}-R"></i><span class="peak" data-peak="nd-${n.id}-R"></span></span>
    </div>
  </div>`;
}

/** 系统设备控件行：音量/静音与系统设置双向同步；音量 null（设备不支持）则不显示音量条。 */
function devCtlHtml(hwId, scope, entry, label = '') {
  if (!entry || hwId === undefined || hwId === null) return '';
  const isIn = scope === 'input';
  const vol = isIn ? entry.inVolume : entry.outVolume;
  const muted = isIn ? entry.inputMuted : entry.outMuted;
  const volHtml = (vol === null || vol === undefined) ? '' : `
      <div class="vol">
        <input type="range" min="0" max="100" value="${pct(vol)}" data-action="devvol" data-hwid="${hwId}" data-scope="${scope}"
          style="--fill:${pct(vol)}%" aria-label="${esc(entry.name)} ${isIn ? '输入' : '输出'}音量（系统同步）" />
        <span class="vol-val">${pct(vol)}%</span>
      </div>`;
  const muteHtml = `
      <button class="btn sm ${muted ? 'toggled' : ''}" data-action="devmute" data-hwid="${hwId}" data-scope="${scope}"
        title="${isIn ? '静音该设备输入（此设备的全部录音静音，系统同步）' : '静音该设备输出（系统静音同步）'}">${muted ? '已静音' : '静音'}</button>`;
  if (!volHtml && !muteHtml.trim()) return '';
  return `<div class="card-controls" style="flex-wrap:wrap">${label ? `<span class="hint">${label}</span>` : ''}${volHtml}${muteHtml}</div>`;
}

function outputCardHtml(n) {
  const p = selectedProfile();
  const pos = nodePos(p, n);
  const cap = !!n.params?.capture;
  const devIcon = cap ? ICON.cast : ICON.speaker;
  // 系统设备控制：输出侧（双向设备再加输入侧），与系统音量/静音双向同步
  const outEntry = (state.physical.outputs || []).find((x) => x.id === n.ref?.id);
  const outCtl = devCtlHtml(outEntry?.hwId, 'output', outEntry);
  let inCtl = '';
  if (cap) {
    const capId = n.params.captureRef?.id || n.ref?.id?.replace(/_out$/, '_in');
    const inEntry = (state.physical.inputs || []).find((x) => x.id === capId);
    inCtl = devCtlHtml(inEntry?.hwId, 'input', inEntry, '采集');
  }
  return `
  <div class="card kind-device has-in-ports ${isAutoNode(n) ? 'auto-node' : ''}" style="left:${pos.x}px;top:${pos.y}px" data-node="${n.id}">
    ${portsHtml(n, 'in')}
    ${cap ? portsHtml(n, 'out') : ''}
    ${nodeHeadHtml(n, devIcon, (n.ref?.name || '输出设备').replace(/ \((Input|Output)\)$/, ''))}
    ${outCtl}
    ${inCtl}
    ${cap ? `<div class="hint" style="margin-top:4px">双向设备：左入 = 播放（其他应用可录），右出 = 采集</div>` : ''}
    <div class="card-meter dual" title="${cap ? '采集输出电平' : '节点输入电平'}">
      <span class="dm"><i data-meter="nd-${n.id}-L"></i><span class="peak" data-peak="nd-${n.id}-L"></span></span>
      <span class="dm"><i data-meter="nd-${n.id}-R"></i><span class="peak" data-peak="nd-${n.id}-R"></span></span>
    </div>
  </div>`;
}

function procNodeHtml(n) {
  const meta = kindMeta[n.kind];
  const muted = n.params.muted;
  const vol = n.params.volume;
  const x = n.x ?? 390;
  const y = n.y ?? 36;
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
  <div class="pnode kind-${n.kind} ${muted ? 'muted' : ''} ${isAutoNode(n) ? 'auto-node' : ''}" style="left:${x}px;top:${y}px" data-node="${n.id}" data-proc>
    ${portsHtml(n, 'in')}
    ${portsHtml(n, 'out')}
    ${nodeHeadHtml(n, meta.icon, nodeLabel(n))}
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

/* ---------------- 空状态 / 模板 ---------------- */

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
      toast('已创建空白 Profile，右下角「添加节点」开始接线');
      return;
    }
    if (id === 'podcast') {
      const p = await api('POST', '/api/profiles', { name: '播客混录' });
      state.selectedId = p.id;
      const mic = state.physical.inputs.find((x) => !x.virtual) || state.physical.inputs[0];
      const spk = state.physical.outputs.find((x) => !x.virtual) || state.physical.outputs[0];
      if (!mic || !spk) throw new Error('未找到物理输入/输出设备');
      const src = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'input', device: { id: mic.id, name: mic.name }, pinned: true, volume: 0.85, x: 36, y: 36 });
      const mix = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'mixer', name: '主混音', channels: 2, pinned: true, x: 390, y: 36 });
      const out = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'device', device: { id: spk.id, name: spk.name }, pinned: true, volume: 0.9, x: 780, y: 36 });
      await connectAll(p.id, src, mix);
      await connectAll(p.id, mix, out);
      toast('模板就绪：麦克风 → 混音器 → 输出，可再加录音机');
      return;
    }
    if (id === 'app') {
      const p = await api('POST', '/api/profiles', { name: '应用录音' });
      state.selectedId = p.id;
      await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'recorder', name: '录音机', inChannels: 2, pinned: true, x: 390, y: 36 });
      state.addTab = 'app';
      toast('Profile 已创建 — 点击要捕获的应用，将自动接到录音机');
      render();
      await openAddPopover('[data-action="open-add"]', 'app');
      return;
    }
    if (id === 'sys') {
      const p = await api('POST', '/api/profiles', { name: '系统音频' });
      state.selectedId = p.id;
      try {
        await api('POST', '/api/system-audio', { action: 'on', profileId: p.id });
        toast('系统音频已接入：系统输出已切到环回设备，原输出保留在画布');
      } catch (err) {
        toast(`Profile 已创建，但系统音频不可用：${esc(err.message)}`, { err: true });
      }
      return;
    }
  });
}

/** 声道对齐批量连线（身份映射，取两侧较小的声道数）。返回创建的边（供自动管理跟踪）。 */
async function connectAll(profileId, from, to) {
  const n = Math.min(outPorts(from), inPorts(to));
  const created = [];
  for (let c = 0; c < n; c++) {
    try {
      const edge = await api('POST', `/api/profiles/${profileId}/edges`, { from: { node: from.id, ch: c }, to: { node: to.id, ch: c } });
      if (edge?.id) created.push(edge.id);
    } catch (err) {
      if (!/已存在/.test(err.message)) console.warn('connectAll:', err.message, from.id, '->', to.id, 'ch', c);
      /* 已存在等情形跳过 */
    }
  }
  return created;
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

/* ---------------- 画布动态加载：正在发声的应用 / 使用中的设备 ---------------- */

const userRemoved = new Set(); // `${profileId}|${kind}|${ref}` — 用户删除过的节点，本次会话不再自动加载
const autoEdgeRemoved = new Set(); // `${profileId}|${fromRef}->${toRef}` — 用户删除过的自动连线，不再自动接回
const AUTO_HIDE_MS = 0; // 自动节点：活动一停立即隐藏（下一次事件巡检即移除）
const autoNodes = new Map(); // nodeKey -> { profileId, nodeId, lastActive } — 自动创建的节点（可自动隐藏）
const autoEdges = new Map(); // edgeId -> true — 自动创建的连线（隐藏节点时一并撤掉）

const nodeKey = (n) => `${n.kind}|${n.kind === 'application' ? n.ref?.name : n.ref?.id}`;

/** 自动显示的节点（自动添加、活动停止后移除）— 用于虚线边框区分手动添加。 */
const isAutoNode = (n) => !n.params?.pinned && autoNodes.has(nodeKey(n));

/** 泳道下一个可用 y：水平带（约一张卡宽）内有节点的都算同泳道，向下堆叠避免重叠。 */
function laneY(p, laneX) {
  const ys = p.nodes.filter((n) => (n.x ?? -1) >= laneX && (n.x ?? -1) < laneX + 240).map((n) => n.y ?? 0);
  return ys.length ? Math.max(...ys) + 172 : 36;
}

/** 确保某设备/应用在画布上有节点（用户删除过或已存在则跳过；新建的登记为自动节点）。
 *  opts.lane：泳道 x —— 播放应用/麦克风设备 36（左）、录音应用 390（中）、输出设备 780（右）。 */
async function ensureNode(p, spec, key, opts = {}) {
  if (userRemoved.has(`${p.id}|${key}`)) return null;
  const exists = p.nodes.some((n) => nodeKey(n) === key);
  if (exists) return null;
  const lane = opts.lane ?? (spec.kind === 'application' || spec.kind === 'input' ? 36 : 780);
  const body = { ...spec, x: lane, y: laneY(p, lane) };
  // 输入设备节点：输出端口数 = 该声卡真实输入通道数（连线与通道一一对应）
  if (spec.kind === 'input' && opts.channels) body.channels = opts.channels;
  if (spec.kind === 'application') body.inChannels = opts.inChannels || 2;
  const node = await api('POST', `/api/profiles/${p.id}/nodes`, body);
  p.nodes.push(node);
  autoNodes.set(key, { profileId: p.id, nodeId: node.id, lastActive: Date.now() });
  return node;
}

/** 应用原声虚拟连线的目标：系统默认输出设备节点（缺失则自动创建）。 */
async function ensureDefaultOutputNode(p) {
  const def = state.physical.outputs.find((o) => o.default);
  if (!def || !p.nodes.some((n) => n.kind === 'application')) return null;
  return ensureNode(p, { kind: 'device', device: { id: def.id, name: def.name } }, `device|${def.id}`);
}

/** 连线是否符合自动送音模式（输入设备 → 应用）。用于识别未被用户采纳的存量节点。 */
function isAutoFeedEdge(p, e) {
  const f = p.nodes.find((x) => x.id === e.from.node);
  const t = p.nodes.find((x) => x.id === e.to.node);
  return f?.kind === 'input' && t?.kind === 'application';
}

let autoLoading = false;
async function autoLoadTick() {
  const p = selectedProfile();
  if (!p || autoLoading || renaming || Date.now() < interactingUntil) return;
  autoLoading = true;
  try {
    await autoLoadOnce(p);
  } catch (err) {
    console.error('autoLoad error:', err);
    toast(`自动加载：${esc(err.message)}`, { err: true });
  } finally {
    autoLoading = false;
  }
}
async function autoLoadOnce(p) {
    const [apps, physical, sysAudio] = await Promise.all([
      api('GET', '/api/apps').catch(() => null),
      api('GET', '/api/physical?refresh=1').catch(() => null),
      api('GET', '/api/system-audio').catch(() => null),
    ]);
    if (apps) state.apps = apps;
    if (physical) state.physical = physical;
    if (sysAudio) state.sysAudio = sysAudio;
    const fresh = selectedProfile();
    if (!fresh || fresh.id !== p.id) return;
    let changed = false;
    const now = Date.now();

    // 正在发声或录音的应用 → 源节点（录音应用居中：左输入设备 → 中应用送音 → 右输出）；
    // 录音应用自动接上其真实录音来源设备
    for (const a of (apps || []).filter((x) => x.audioActive || x.recording)) {
      const srcInfo = a.recording ? ((a.inputDeviceInfo || [])[0] ?? null) : null;
      const node = await ensureNode(fresh, { kind: 'application', app: a.name },
        `application|${a.name}`, { inChannels: srcInfo?.channels || 2, lane: a.recording ? 390 : 36 }).catch(() => null);
      if (node) changed = true;
      if (!a.recording) continue;
      // 录音来源只认进程设备列表（CoreAudio 'pdv#'）；拿不到就不连线，环回/虚拟来源不回接
      const phys = physical?.inputs || [];
      const realHw = (a.inputDevices || []).map(Number);
      const srcEntry = phys.find((x) => !x.virtual && realHw.includes(x.hwId));
      if (!srcEntry) continue;
      const devNode = fresh.nodes.find((n) => n.kind === 'input' && n.ref?.id === srcEntry.id)
        || (await ensureNode(fresh, { kind: 'input', device: { id: srcEntry.id, name: srcEntry.name } },
          `input|${srcEntry.id}`, { channels: srcEntry.channels || 2 }).catch(() => null));
      if (devNode) changed = true;
      const appNode = fresh.nodes.find((n) => n.kind === 'application' && n.ref?.name === a.name);
      if (!devNode || !appNode) continue;
      // 通道数对应：存量输入节点无连线且通道数 ≠ 声卡实际 → 同步（pruneEdges 安全）
      if (devNode.channels !== (srcEntry.channels || 2)
        && !fresh.edges.some((e) => e.from.node === devNode.id || e.to.node === devNode.id)) {
        await api('PATCH', `/api/profiles/${fresh.id}/nodes/${devNode.id}`, { channels: srcEntry.channels || 2 }).catch(() => {});
        devNode.channels = srcEntry.channels || 2;
        changed = true;
      }
      const wireKey = `${fresh.id}|${srcEntry.id}->${a.name}`;
      const wired = fresh.edges.some((e) => e.from.node === devNode.id && e.to.node === appNode.id);
      if (!wired && !autoEdgeRemoved.has(wireKey)) {
        const created = await connectAll(fresh.id, devNode, { ...appNode, inChannels: appInCh(appNode) });
        for (const id of created) autoEdges.set(id, true);
        if (created.length) {
          fresh.edges.push(...(await api('GET', `/api/profiles/${fresh.id}`)).edges.filter((e) => created.includes(e.id)));
          changed = true;
        }
      }
    }
    // 默认输出设备 → 输出节点（应用原声虚拟连线的落点）
    const defNode = await ensureDefaultOutputNode(fresh).catch(() => null);
    if (defNode) changed = true;
    // 正在被应用录音的输入设备 → 源节点（用 apps 的录音来源驱动 ——
    // 设备 running 标志会被 wavway 自身的采集端点污染，导致节点永不隐藏）
    const recSrcHw = new Set();
    for (const a of apps || []) {
      if (!a.recording) continue;
      for (const d of a.inputDeviceInfo || []) recSrcHw.add(d.id);
    }
    for (const d of (physical?.inputs || []).filter((x) => recSrcHw.has(x.hwId) && !x.virtual)) {
      const node = await ensureNode(fresh, { kind: 'input', device: { id: d.id, name: d.name } },
        `input|${d.id}`, { channels: d.channels || 2 }).catch(() => null);
      if (node) changed = true;
    }

    // 存量自动节点登记（此前会话自动创建）：无用户接线（无边或仅自动送音模式）→ 可自动隐藏。
    // 手动添加（pinned）的节点永不接管；任何非自动模式的连线都视为用户采纳。
    for (const n of fresh.nodes) {
      if (n.kind !== 'application' && n.kind !== 'input') continue;
      if (n.params?.pinned) continue;
      const key = nodeKey(n);
      if (autoNodes.has(key) || userRemoved.has(`${fresh.id}|${key}`)) continue;
      const touching = fresh.edges.filter((e) => e.from.node === n.id || e.to.node === n.id);
      if (touching.some((e) => !isAutoFeedEdge(fresh, e))) continue;
      autoNodes.set(key, { profileId: fresh.id, nodeId: n.id, lastActive: Date.now() });
    }

    // 自动节点生命周期：活跃键集合（应用发声/录音、录音来源输入设备、默认输出在应用存在期间）
    const activeKeys = new Set();
    for (const a of (apps || []).filter((x) => x.audioActive || x.recording)) activeKeys.add(`application|${a.name}`);
    for (const d of (physical?.inputs || []).filter((x) => recSrcHw.has(x.hwId))) activeKeys.add(`input|${d.id}`);
    const defOut = (physical?.outputs || []).find((o) => o.default);
    if (defOut && fresh.nodes.some((n) => n.kind === 'application')) activeKeys.add(`device|${defOut.id}`);
    for (const [key, info] of autoNodes) {
      if (activeKeys.has(key)) { info.lastActive = now; continue; }
      if (now - info.lastActive < AUTO_HIDE_MS) continue;
      const cur = selectedProfile();
      const node = cur && cur.id === info.profileId ? cur.nodes.find((n) => n.id === info.nodeId) : null;
      if (!node) { autoNodes.delete(key); continue; }
      if (node.params?.pinned) { autoNodes.delete(key); continue; } // 手动添加：不隐藏
      // 用户采纳判定：存在非自动创建且不属自动送音模式的连线 → 保留并停止跟踪
      const touching = cur.edges.filter((e) => e.from.node === node.id || e.to.node === node.id);
      if (touching.some((e) => !autoEdges.has(e.id) && !isAutoFeedEdge(cur, e))) { autoNodes.delete(key); continue; }
      for (const e of touching) {
        autoEdges.delete(e.id);
        await api('DELETE', `/api/profiles/${cur.id}/edges/${e.id}`).catch(() => {});
      }
      autoNodes.delete(key);
      await api('DELETE', `/api/profiles/${cur.id}/nodes/${node.id}`).catch(() => {});
      changed = true;
    }
    if (changed) {
      await refreshProfiles();
      render();
    }
}
setInterval(autoLoadTick, 5000);

/* ---------------- flows：图连线 + 应用原声虚拟连线 ---------------- */

const SVGNS = 'http://www.w3.org/2000/svg';
let flowEls = {}; // key -> { g, path, glow, dot, len, phase, fromNode }

function drawFlows() {
  const field = $('#field');
  const svg = $('#flow-svg');
  flowEls = {};
  if (!field || !svg) return;
  const svgBox = svg.getBoundingClientRect();
  if (!svgBox.width && !svgBox.height) return;
  const base = field.getBoundingClientRect();
  svg.innerHTML = '';
  svg.setAttribute('width', field.scrollWidth);
  svg.setAttribute('height', field.scrollHeight);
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
        makeFlow(edge.id, `kind-${fromNode?.kind || 'input'}`, a.x, a.y, b.x, b.y, svg, label, edge.from.node,
          { syncKey: `${edge.from.node}->${edge.to.node}` });
  }
  // 应用原声虚拟连线：应用输出端口 → 系统默认输出节点的输入端口（按声道）。
  // 只为「正在播放」的应用绘制（没在播放就没有原声可路由）。
  // 连线不断开删除：点击切换 灰=原应用静音 / 亮=原声正常输出。
  const defOut = state.physical.outputs.find((o) => o.default);
  const tNode = defOut ? byId.get(p.nodes.find((n) => n.kind === 'device' && n.ref?.id === defOut.id)?.id) : null;
  if (defOut && tNode) {
    for (const n of p.nodes) {
      if (n.kind !== 'application') continue;
      const info = state.apps.find((a) => a.name === n.ref?.name);
      if (!info?.playing) continue;
      // 节点静音 = 原声也静音（tap mutedWhenTapped），与 muteOriginal 任一生效即灰线
      const muted = n.ref.muteOriginal === true || n.params.muted === true;
      const chans = Math.min(outPorts(n), inPorts(tNode));
      for (let ch = 0; ch < chans; ch++) {
        const fromEl = portEl(n.id, 'out', ch);
        const toEl = portEl(tNode.id, 'in', ch);
        if (!fromEl || !toEl) continue;
        const a = centerOf(fromEl, base);
        const b = centerOf(toEl, base);
        const label = muted
          ? `${n.ref.name} 原声已静音（点击红色连线恢复）`
          : `${n.ref.name} 原声 → ${tNode.ref.name} · ${portLabel(inPorts(tNode), ch)}（点击连线静音原应用）`;
        makeFlow(`vsys-${n.id}-${ch}`, 'flow-vsys', a.x, a.y, b.x, b.y, svg, label, n.id, { virtual: true, muted, animate: !muted, syncKey: `vsys-${n.id}` });
      }
    }
  }
  // 系统录音链路（红色虚线，同原声连线色系）：输入设备节点 ⇢ 正在录音的应用节点。
  // 按来源声卡通道数逐声道画线；点击 = 静音/恢复该声卡输入（灰线 = 已静音）。
  for (const a of state.apps) {
    if (!a.recording) continue;
    const appNode = p.nodes.find((n) => n.kind === 'application' && n.ref?.name === a.name);
    if (!appNode) continue;
    for (const info of (a.inputDeviceInfo || []).slice(0, 2)) {
      const entry = (state.physical.inputs || []).find((x) => x.hwId === info.id);
      if (!entry) continue;
      const devNode = p.nodes.find((n) => n.kind === 'input' && n.ref?.id === entry.id)
        || p.nodes.find((n) => n.kind === 'device' && n.params?.capture && n.params.captureRef?.id === entry.id);
      if (!devNode || devNode.id === appNode.id) continue;
      const muted = !!entry.inputMuted;
      const chans = Math.max(1, Math.min(info.channels || 2, outPorts(devNode), appInCh(appNode)));
      for (let ch = 0; ch < chans; ch++) {
        const fromEl = portEl(devNode.id, 'out', ch);
        const toEl = portEl(appNode.id, 'in', ch);
        if (!fromEl || !toEl) continue;
        const c1 = centerOf(fromEl, base);
        const c2 = centerOf(toEl, base);
        makeFlow(`live-${a.pid}-${info.id}-${ch}`, 'flow-live', c1.x, c1.y, c2.x, c2.y, svg,
          muted
            ? `系统录音链路（已静音）：${a.name} ←「${info.name}」— 点击恢复声卡输入`
            : `系统录音链路：${a.name} 正在从「${info.name}」采集${info.channels ? `（${info.channels}ch @ ${freqText(info.rate)}Hz）` : ''} — 点击静音该声卡输入`,
          devNode.id, { live: true, to: appNode.id, muted, hwId: info.id, animate: !muted, syncKey: `live-${a.pid}-${info.id}` });
      }
    }
  }
}

const portEl = (nodeId, dir, ch) => $(`[data-port="${nodeId}:${dir}:${ch}"]`);

function centerOf(el, base) {
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2 - base.left, y: r.top + r.height / 2 - base.top };
}

function makeFlow(key, cls, x1, y1, x2, y2, svg, label, fromNode, opts = {}) {
  const { virtual = false, muted = false, animate = true, live = false, to = '', hwId = '', syncKey = '' } = opts;
  const dx = Math.max(26, Math.min(120, Math.abs(x2 - x1) * 0.5));
  const dstr = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
  const g = document.createElementNS(SVGNS, 'g');
  g.classList.add('flow-g');
  if (muted) g.classList.add(virtual ? 'vsys-muted' : 'live-muted');
  g.dataset.key = key;
  g.dataset.from = fromNode || '';
  g.dataset.to = to || '';
  g.dataset.label = label || '';
  g.dataset.virtual = virtual ? '1' : '';
  g.dataset.live = live ? '1' : '';
  g.dataset.hwId = hwId === '' ? '' : String(hwId);
  g.dataset.muted = muted ? '1' : '';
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
  g.append(glow, path, hit);
  if (animate) {
    const dot = document.createElementNS(SVGNS, 'circle');
    dot.setAttribute('r', '2.6');
    dot.setAttribute('class', 'flow-dot');
    g.insertBefore(dot, hit);
  }
  svg.appendChild(g);
  if (!animate) return;
  // acc = 流动相位（按帧推进）；disp = 平滑电平；force = 录音链路恒有流动感；
  // syncKey = 同组连线（同一连接的各声道）共享相位 → 左右声道动画完全同步
  let h = 0;
  for (const ch of (syncKey || key)) h = (h * 31 + ch.charCodeAt(0)) % 997;
  flowEls[key] = { g, path, glow, dot: g.querySelector('.flow-dot'), len: path.getTotalLength(), acc: h / 997, disp: 0, force: live && !muted };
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
  if (g.dataset.virtual === '1') {
    $(`.card[data-node="${g.dataset.from}"]`)?.classList.add('highlight');
  } else if (g.dataset.live === '1') {
    $(`.card[data-node="${g.dataset.from}"], .pnode[data-node="${g.dataset.from}"]`)?.classList.add('highlight');
    $(`.card[data-node="${g.dataset.to}"], .pnode[data-node="${g.dataset.to}"]`)?.classList.add('highlight');
  } else {
    const edge = p?.edges.find((e) => e.id === g.dataset.key);
    if (edge) {
      $(`.card[data-node="${edge.from.node}"], .pnode[data-node="${edge.from.node}"]`)?.classList.add('highlight');
      $(`.card[data-node="${edge.to.node}"], .pnode[data-node="${edge.to.node}"]`)?.classList.add('highlight');
    }
  }
  let tip = $('#flow-tip');
  if (!tip) { tip = document.createElement('div'); tip.id = 'flow-tip'; tip.className = 'flow-tip'; tip.setAttribute('role', 'tooltip'); document.body.appendChild(tip); }
  tip.textContent = g.dataset.label;
  tip.style.display = 'block';
  const r = hitEl.getBoundingClientRect();
  tip.style.left = Math.min(window.innerWidth - 240, r.left + r.width / 2) + 'px';
  tip.style.top = Math.max(8, r.top - 30) + 'px';
}
function deactivateFlows() {
  $$('.flow-g').forEach((x) => x.classList.remove('hovered'));
  $$('.card.highlight, .pnode.highlight, .sys-dock.highlight').forEach((c) => c.classList.remove('highlight'));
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

let connectDrag = null;
let stickyPort = null;

function compatibleTarget(fromEl, toEl) {
  if (!fromEl || !toEl || fromEl === toEl) return false;
  if (fromEl.dataset.node === toEl.dataset.node) return false;
  return fromEl.dataset.dir !== toEl.dataset.dir;
}

function beginConnect(el) {
  const svg = $('#flow-svg');
  if (!svg) return;
  const base = $('#field').getBoundingClientRect();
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
  const base = $('#field').getBoundingClientRect();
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
  if (stickyPort && compatibleTarget(stickyPort, port)) return;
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

/* ---------------- 节点拖拽（所有类型统一） ---------------- */

let nodeDrag = null;

document.addEventListener('pointerdown', (e) => {
  const grip = e.target.closest?.('[data-drag]');
  if (!grip || e.button !== 0) return;
  if (e.target.closest('button, input, select, .port')) return;
  const el = grip.closest('.card, .pnode');
  const field = $('#field');
  if (!el || !field) return;
  const er = el.getBoundingClientRect();
  nodeDrag = { el, field, nodeId: el.dataset.node, offX: e.clientX - er.left, offY: e.clientY - er.top, moved: false };
  el.classList.add('dragging');
  e.preventDefault();
});

document.addEventListener('pointermove', (e) => {
  if (!nodeDrag) return;
  nodeDrag.moved = true;
  interactingUntil = Date.now() + 600;
  const { el, field, offX, offY } = nodeDrag;
  const fr = field.getBoundingClientRect();
  const x = Math.max(0, Math.min(Math.max(fr.width - el.offsetWidth, 0), e.clientX - fr.left - offX + field.scrollLeft));
  const y = Math.max(0, Math.min(Math.max(field.scrollHeight - el.offsetHeight, 0), e.clientY - fr.top - offY + field.scrollTop));
  el.style.left = `${Math.round(x)}px`;
  el.style.top = `${Math.round(y)}px`;
  requestAnimationFrame(() => drawFlows());
});

document.addEventListener('pointerup', async () => {
  if (!nodeDrag) return;
  const { el, nodeId, moved } = nodeDrag;
  el.classList.remove('dragging');
  nodeDrag = null;
  if (!moved) return;
  const p = selectedProfile();
  const x = Math.round(parseFloat(el.style.left));
  const y = Math.round(parseFloat(el.style.top));
  const field = $('#field');
  if (field) field.style.minHeight = `${Math.max(field.clientHeight, y + 340)}px`;
  await doAction(() => api('PATCH', `/api/profiles/${p.id}/nodes/${nodeId}`, { x, y }));
  drawFlows();
});

/* 双击节点标题重命名（应用节点除外 —— 其名称即路由键，改名会改绑应用） */
document.addEventListener('dblclick', (e) => {
  const title = e.target.closest?.('.node-title');
  if (!title) return;
  const p = selectedProfile();
  const host = title.closest('.card, .pnode');
  const node = p?.nodes.find((n) => n.id === host?.dataset.node);
  if (!node || node.kind === 'application') return;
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

/* ---------------- meters ---------------- */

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

let flowPrevT = 0;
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
  // 连线动画：电平平滑 + 相位按 dt 推进 —— 速度连续，信号停止圆点原地淡出（不回跳中点）
  const dt = flowPrevT ? Math.min(0.1, Math.max(0, (t - flowPrevT) / 1000)) : 0.016;
  flowPrevT = t;
  for (const [key, f] of Object.entries(flowEls)) {
    let target = meterTargets[`flow-${key}`] || 0;
    if (f.force) target = Math.max(target, 0.3); // 录音链路：录音中恒有流动
    f.disp += (target - f.disp) * Math.min(1, dt * 10);
    const active = f.disp > 0.004;
    if (active) anySignal = true;
    f.g.classList.toggle('flowing', active);
    f.glow.style.opacity = active ? (0.1 + 0.32 * Math.min(1, Math.sqrt(f.disp))).toFixed(3) : '0';
    f.dot.setAttribute('r', (2.1 + 1.1 * Math.min(1, Math.sqrt(f.disp))).toFixed(2));
    f.dot.style.opacity = active ? '1' : '0';
    f.acc = (f.acc + dt * (0.22 + 0.35 * Math.min(1, Math.sqrt(f.disp)))) % 1;
    if (!reduceMotion && active) {
      const pt = f.path.getPointAtLength(f.acc * f.len);
      f.dot.setAttribute('cx', pt.x);
      f.dot.setAttribute('cy', pt.y);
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
    const el = $('[data-rec-time]');
    if (el && el.closest('.pnode')?.dataset.node === r.nodeId) el.textContent = recTimeText(r.ms);
  }
  if (JSON.stringify(state.recordings) !== prev) render();
}, 1500);

/* ---------------- popover（分类添加：源 / 处理 / 输出） ---------------- */

let popover = null;
let popSearch = '';

async function openAddPopover(selector, tab) {
  const anchor = $(selector);
  if (!anchor) return;
  if (tab) state.addTab = tab;
  closePopover();
  const layer = $('#popover-layer');
  layer.setAttribute('aria-hidden', 'false');
  const el = document.createElement('div');
  el.className = 'popover';
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', '添加节点');
  layer.appendChild(el);
  popover = { el, kind: 'add', selector, opener: document.activeElement };
  popSearch = '';
  renderPopover();
  positionPopover(anchor, el);
  anchor.setAttribute('aria-expanded', 'true');
  const search = $('.pop-search', el);
  if (search) search.focus();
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
  const w = Math.min(400, window.innerWidth - 24);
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
  const { el } = popover;
  const tabs = [
    ['device', `${ICON.speaker} 设备`],
    ['app', `${ICON.app} 应用`],
    ['plugin', `${ICON.flow} 插件`],
  ];
  el.innerHTML = `
    <div class="pop-head">
      <div class="pop-title">${ICON.plus} 添加节点 <span style="color:var(--text-3);font-weight:400">— 分类添加到自由画布</span></div>
      <input class="pop-search" type="search" placeholder="搜索…" value="${esc(popSearch)}" aria-label="搜索" />
      <div class="seg" style="margin-top:9px" role="tablist" aria-label="节点分类">
        ${tabs.map(([id, label]) => `<button role="tab" aria-selected="${state.addTab === id}" tabindex="${state.addTab === id ? '0' : '-1'}" class="${state.addTab === id ? 'active' : ''}" data-action="add-tab" data-tab="${id}">${label}</button>`).join('')}
      </div>
    </div>
    <div class="pop-body">${addBodyHtml()}</div>`;
  bindPopoverSearch();
  markPopoverAdded();
}

function refreshPopoverBody() {
  if (!popover) return;
  const body = $('.pop-body', popover.el);
  if (!body) return;
  body.innerHTML = addBodyHtml();
  markPopoverAdded();
}

/** 添加节点分类：设备（输入/输出/环回双向）/ 应用 / 插件（mixer·filter·recorder）。 */
function addBodyHtml() {
  const d = selectedProfile();
  if (!d) return '<div class="pop-empty">先创建或选择一个 Profile</div>';
  const q = popSearch.toLowerCase();
  if (state.addTab === 'plugin') {
    const meta = [
      ['mixer', ICON.flow, '混音器', '多条连线进同一输入端口即混音', 'var(--kind-mixer)'],
      ['filter', ICON.filter, '滤波器', '低通 / 高通 / 增益', 'var(--kind-filter)'],
      ['recorder', ICON.rec, '录音机', '录制输入总线为 WAV', 'var(--kind-recorder)'],
    ].filter(([, , name, desc]) => `${name}${desc}`.toLowerCase().includes(q));
    return `${meta.map(([k, icon, name, desc, tint]) => `
      <div class="pop-item" data-action="add-plugin" data-kind="${k}" role="button" tabindex="0">
        <span class="pi-icon" style="color:${tint}">${icon}</span>
        <span class="pi-name"><b>${name}</b><div class="pi-meta">${desc}</div></span>
        <span class="pi-add">${ICON.chev}</span>
      </div>`).join('')}` || '<div class="pop-empty">没有匹配的插件</div>';
  }
  if (state.addTab === 'app') {
    const sys = state.sysAudio || {};
    const apps = [...state.apps]
      .sort((a, b) => (b.audioActive ? 1 : 0) - (a.audioActive ? 1 : 0) || (b.pid ? 1 : 0) - (a.pid ? 1 : 0) || a.name.localeCompare(b.name))
      .filter((a) => a.name.toLowerCase().includes(q));
    return `
    <div class="pop-note">
      <b>应用</b> —— 按应用名记录路由，重启自动恢复；原声经红色连线到系统默认输出，点击连线静音。录音中的应用可接收送音（输入端口）。
      全部系统声音？<b data-action="sysaudio" data-sys="${sys.active ? 'off' : 'on'}" role="button" tabindex="0" style="cursor:pointer;border-bottom:1px dashed var(--accent)">${sys.active ? '关闭系统音频捕获' : '启用系统音频捕获'}</b>
    </div>
    ${apps.map((a) =>
      popoverItem(ICON.app, a.name,
        a.recording ? '<span class="pi-live">录音中</span>' : a.audioActive ? '<span class="pi-live">发声中</span>' : a.pid ? `pid ${a.pid}` : '未运行',
        { 'data-action': 'add-app', 'data-ref-name': esc(a.name) })).join('')}
    ${apps.length ? '' : '<div class="pop-empty">没有匹配的应用</div>'}`;
  }
  // 设备 tab：输出 / 输入 / 双向（环回）统一列表，按能力建节点
  const outs = state.physical.outputs.filter((x) => x.name.toLowerCase().includes(q));
  const ins = state.physical.inputs.filter((x) => x.name.toLowerCase().includes(q));
  const outIds = new Set(outs.map((x) => x.id));
  const items = [];
  for (const o of outs) {
    const twin = ins.find((x) => x.id.replace(/_in$/, '') === o.id.replace(/_out$/, ''));
    if (twin) {
      // 双向（环回/虚拟）：输入端口接收播放（其他应用可录），输出端口提供采集流
      items.push(popoverItem(ICON.cast, o.name.replace(/ \(Output\)$/, ''), '双向 · 播放 + 采集', { 'data-action': 'add-device', 'data-cap': 'both', 'data-ref-id': esc(o.id), 'data-ref-name': esc(o.name), 'data-cap-id': esc(twin.id), 'data-cap-name': esc(twin.name) }));
    } else {
      items.push(popoverItem(ICON.speaker, o.name, o.default ? '输出 · 系统默认' : '输出', { 'data-action': 'add-device', 'data-cap': 'out', 'data-ref-id': esc(o.id), 'data-ref-name': esc(o.name) }));
    }
  }
  for (const i of ins) {
    const twin = outs.find((x) => x.id.replace(/_out$/, '') === i.id.replace(/_in$/, ''));
    if (twin) continue; // 已作为双向列出
    items.push(popoverItem(ICON.mic, i.name, i.virtual ? '输入 · 虚拟环回' : '输入', { 'data-action': 'add-device', 'data-cap': 'in', 'data-ref-id': esc(i.id), 'data-ref-name': esc(i.name) }));
  }
  return items.join('') || '<div class="pop-empty">没有匹配的设备</div>';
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
  let action = null;
  let keyOf = null;
  if (state.addTab === 'device') {
    action = 'add-device';
    const ids = new Set(d.nodes.filter((n) => n.kind === 'device' || n.kind === 'input' || n.kind === 'virtual').map((n) => n.ref?.id));
    keyOf = (item) => item.dataset.refId;
    var isAdded = (item) => ids.has(keyOf(item));
  } else if (state.addTab === 'app') {
    action = 'add-app';
    const names = new Set(d.nodes.filter((n) => n.kind === 'application').map((n) => n.ref?.name));
    keyOf = (item) => item.dataset.refName;
    var isAdded = (item) => names.has(keyOf(item));
  } else {
    return;
  }
  $$(`.pop-item[data-action="${action}"]`, popover.el).forEach((item) => {
    const added = isAdded(item);
    item.classList.toggle('added', added);
    if (added) item.setAttribute('aria-disabled', 'true');
    else item.removeAttribute('aria-disabled');
    const mark = $('[data-add-mark]', item);
    if (mark) mark.innerHTML = added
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
  }

  // 点击连线：图连线断开 / 虚拟连线切换应用原声
  const hit = e.target.closest?.('.flow-hit');
  if (hit) {
    const g = hit.closest('.flow-g');
    const p = selectedProfile();
    if (g?.dataset.virtual === '1' && p) {
      const node = p.nodes.find((n) => n.id === g.dataset.from);
      if (node) await toggleSysLink(node);
    } else if (g?.dataset.live === '1') {
      // 系统录音链路（状态连线）：点击 静音/恢复 该声卡输入（对该设备全部录音进程生效）
      const hwId = Number(g.dataset.hwId);
      const muted = g.dataset.muted === '1';
      await doAction(async () => {
        const res = await api('POST', '/api/devices/mute', { hwId, mute: !muted });
        toast(res.inputMuted ? '已静音声卡输入 — 此设备的全部录音静音' : '已恢复声卡输入');
        const entry = (state.physical.inputs || []).find((x) => x.hwId === hwId);
        if (entry) entry.inputMuted = res.inputMuted;
        drawFlows(); // 即时反馈；SSE ambient 随后校准
      });
    } else {
      const edge = p?.edges.find((x) => x.id === g?.dataset.key);
      if (edge && p) {
        await doAction(async () => {
          await api('DELETE', `/api/profiles/${p.id}/edges/${edge.id}`);
          // 用户删除 送音设备→录音应用 的自动连线后，本次会话不再自动接回
          const from = p.nodes.find((n) => n.id === edge.from.node);
          const to = p.nodes.find((n) => n.id === edge.to.node);
          if (from?.kind === 'input' && to?.kind === 'application') {
            autoEdgeRemoved.add(`${p.id}|${from.ref?.id}->${to.ref?.name}`);
          }
          toast('已断开连线');
        });
      }
    }
    deactivateFlows();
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
    renderPopover();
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
  if (action === 'add-device') {
    if (el.classList.contains('added')) return;
    const cap = el.dataset.cap;
    await doAction(async () => {
      let body;
      let laneKind = 'output';
      if (cap === 'in') {
        body = { kind: 'input', device: { id: el.dataset.refId, name: el.dataset.refName }, pinned: true };
        laneKind = 'source';
      } else if (cap === 'both') {
        body = {
          kind: 'device',
          device: { id: el.dataset.refId, name: el.dataset.refName },
          capture: true, captureChannels: 2,
          captureDevice: { id: el.dataset.capId, name: el.dataset.capName },
          pinned: true,
        };
      } else {
        body = { kind: 'device', device: { id: el.dataset.refId, name: el.dataset.refName }, pinned: true };
      }
      const lane = laneKind === 'source' ? 36 : 780;
      const cnt = p.nodes.filter((n) => (n.x ?? -1) >= lane && (n.x ?? -1) < lane + 40).length;
      const node = await api('POST', `/api/profiles/${p.id}/nodes`, { ...body, x: lane, y: 36 + cnt * 172 });
      toast(`已添加设备 <code>${esc(el.dataset.refName.replace(/ \((Input|Output)\)$/, ''))}</code>`);
      await refreshProfiles();
      await autoWire(p.id, node);
    });
    markPopoverAdded();
    return;
  }
  if (action === 'add-app') {
    if (el.classList.contains('added')) return;
    await doAction(async () => {
      const cnt = p.nodes.filter((n) => n.kind === 'application' && n.x !== undefined).length;
      const node = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'application', app: el.dataset.refName, pinned: true, x: 36, y: 36 + cnt * 168 });
      toast(`已添加应用 <code>${esc(el.dataset.refName)}</code>`);
      await refreshProfiles();
      await autoWire(p.id, node);
      const fresh = selectedProfile();
      const created = await ensureDefaultOutputNode(fresh).catch(() => null);
      if (created) await refreshProfiles();
    });
    markPopoverAdded();
    return;
  }
  if (action === 'add-plugin') {
    closePopover();
    await doAction(async () => {
      const idx = p.nodes.filter((n) => n.type === 'processor').length;
      const spec = { kind: el.dataset.kind, pinned: true, x: 390, y: 36 + (idx % 3) * 190 };
      if (spec.kind === 'filter') spec.filterType = 'lowpass';
      const node = await api('POST', `/api/profiles/${p.id}/nodes`, spec);
      toast(`已添加${kindMeta[spec.kind].label}插件，从端口拖出连线`);
      await refreshProfiles();
      await autoWire(p.id, node);
    });
    return;
  }
  if (popover && !e.target.closest('.popover')) closePopover();

  if (action === 'open-add') { await openAddPopover('[data-action="open-add"]'); return; }

  if (!p) return;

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
      if (node) userRemoved.add(`${p.id}|${nodeKey(node)}`);
      toast(`已移除 ${esc(nodeLabel(node))}（相关连线一并删除，本次会话不再自动加载）`);
    });
    return;
  }
  if (action === 'devmute') {
    // 系统设备静音（node ↔ 系统设置双向同步）
    const hwId = Number(el.dataset.hwid);
    const scope = el.dataset.scope === 'input' ? 'input' : 'output';
    const entry = (scope === 'input' ? state.physical.inputs : state.physical.outputs)?.find((x) => x.hwId === hwId);
    const muted = scope === 'input' ? !!entry?.inputMuted : !!entry?.outMuted;
    await doAction(async () => {
      const res = await api('POST', '/api/devices/control', { hwId, scope, mute: !muted });
      if (entry) {
        if (scope === 'input') entry.inputMuted = !!res.mute;
        else entry.outMuted = !!res.mute;
      }
      render();
      toast(res.mute ? '已静音（系统设备同步）' : '已恢复（系统设备同步）');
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
  if (action === 'sys-link') {
    const node = p.nodes.find((n) => n.id === el.dataset.node);
    if (node) await toggleSysLink(node);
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
});

/** 应用原声 ↔ 系统默认输出：连线亮=正常外放，灰=原应用静音（底层是 tap 的 mute 策略）。 */
async function toggleSysLink(node) {
  const p = selectedProfile();
  if (!p || node.kind !== 'application') return;
  const restore = node.ref.muteOriginal === true; // 当前灰 → 恢复亮
  await doAction(async () => {
    await api('PATCH', `/api/profiles/${p.id}/nodes/${node.id}`, { muteOriginal: !restore });
    toast(restore
      ? `已恢复 <code>${esc(node.ref.name)}</code> 原声输出（连线变亮）`
      : `已静音 <code>${esc(node.ref.name)}</code> 原应用（连线变灰）`);
  });
}

/* sliders：即时标签 + 去抖 PATCH */
document.addEventListener('pointerdown', (e) => {
  if (e.target.matches('input[type="range"]')) interactingUntil = Date.now() + 800;
});
document.addEventListener('input', (e) => {
  const el = e.target;
  if (el.matches('input[type="range"]')) interactingUntil = Date.now() + 800;
  if (el.dataset.action === 'devvol') {
    // 系统设备音量：即时标签 + 乐观更新 + 去抖写入（系统侧回事件校准）
    const box = el.closest('.vol');
    const val = box && box.querySelector('.vol-val');
    if (val) val.textContent = el.value + '%';
    el.style.setProperty('--fill', el.value + '%');
    const hwId = Number(el.dataset.hwid);
    const scope = el.dataset.scope;
    const entry = (scope === 'input' ? state.physical.inputs : state.physical.outputs)?.find((x) => x.hwId === hwId);
    if (entry) {
      if (scope === 'input') entry.inVolume = Number(el.value) / 100;
      else entry.outVolume = Number(el.value) / 100;
    }
    clearTimeout(el._t);
    el._t = setTimeout(async () => {
      await doAction(() => api('POST', '/api/devices/control', { hwId, scope, volume: Number(el.value) / 100 }));
    }, 180);
    return;
  }
  if (el.dataset.action === 'vol') {
    const box = el.closest('.vol');
    const val = box && box.querySelector('.vol-val');
    if (val) val.textContent = el.value + '%';
    el.style.setProperty('--fill', el.value + '%');
    clearTimeout(el._t);
    el._t = setTimeout(async () => {
      const p = selectedProfile();
      if (!p) return;
      await doAction(() => api('PATCH', `/api/profiles/${p.id}/nodes/${el.dataset.node}`, { volume: Number(el.value) / 100 }));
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

/* profile 页签：点击切换、双击重命名 */
$('#profile-tabs').addEventListener('click', (e) => {
  const pill = e.target.closest('.prf-pill');
  if (!pill || pill.dataset.id === state.selectedId) return;
  state.selectedId = pill.dataset.id;
  cancelSticky();
  render();
});
$('#profile-tabs').addEventListener('dblclick', (e) => {
  const pill = e.target.closest('.prf-pill');
  if (!pill || pill.dataset.id !== state.selectedId) return;
  const p = selectedProfile();
  if (!p) return;
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'pnode-title-input';
  input.value = p.name;
  input.style.width = '140px';
  pill.replaceWith(input);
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
});
$('#new-profile').addEventListener('click', () => openNewPopover());

/** 新建 Profile 走模板 popover。 */
async function openNewPopover() {
  const layer = $('#popover-layer');
  layer.setAttribute('aria-hidden', 'false');
  const el = document.createElement('div');
  el.className = 'popover';
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', '新建 Profile');
  layer.appendChild(el);
  const meta = {
    blank: [ICON.plus, '空白 Profile', '从零开始自由配置', 'var(--text-2)'],
    podcast: [ICON.mic, '播客混录', '麦克风+混音器+输出，开箱即用', 'var(--kind-input)'],
    app: [ICON.app, '录制应用音频', '只捕获单个应用并录音', 'var(--kind-application)'],
    sys: [ICON.globe, '系统音频', '捕获全部系统声音（BlackHole）', 'var(--kind-system)'],
  };
  el.innerHTML = `
    <div class="pop-head"><div class="pop-title">${ICON.plus} 新建 Profile</div></div>
    <div class="pop-body">
      ${['blank', 'podcast', 'app', 'sys'].map((t) => {
        const m = meta[t];
        return `<div class="pop-item" data-action="template" data-t="${t}" role="button" tabindex="0"><span class="pi-icon" style="color:${m[3]}">${m[0]}</span><span class="pi-name"><b>${m[1]}</b><div class="pi-meta">${m[2]}</div></span><span class="pi-add">${ICON.chev}</span></div>`;
      }).join('')}
    </div>`;
  popover = { el, kind: 'new', selector: '#new-profile', opener: document.activeElement };
  positionPopover($('#new-profile'), el);
}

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
    renderTopbar();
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
  // 音频系统事件：应用播放/录音状态、设备/默认设备变化 —— 即时刷新 UI 与自动加载
  es.addEventListener('apps', (ev) => {
    state.apps = JSON.parse(ev.data);
    onAmbientChange();
  });
  es.addEventListener('ambient', () => {
    onAmbientChange();
  });
  es.onerror = () => {
    hadError = true;
    state.connected = false;
    renderTopbar();
  };
}

/* ---------------- 音频系统事件 → 即时刷新（节流 500ms） ---------------- */

let ambientTimer = null;
function onAmbientChange() {
  if (ambientTimer) return;
  ambientTimer = setTimeout(async () => {
    ambientTimer = null;
    const p = selectedProfile();
    await Promise.all([
      api('GET', '/api/physical?refresh=1').then((x) => { state.physical = x; }).catch(() => {}),
      api('GET', '/api/system-audio').then((x) => { state.sysAudio = x; }).catch(() => {}),
      api('GET', '/api/apps').then((x) => { state.apps = x; }).catch(() => {}),
    ]);
    renderTopbar();
    renderHwLine();
    if (p) {
      await autoLoadOnce(p).catch(() => {});
      render();
    }
  }, 500);
  ambientTimer.unref?.();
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
