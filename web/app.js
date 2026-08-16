/* wavway web GUI v5 — 统一自由画布，vanilla JS，无构建步骤。
 *
 * 概念：
 *   Profile（配置集合）= 一张节点图：源 / 处理 / 输出 全部自由摆放在同一画布；
 *   全局同一时刻只有一个 Profile 生效（红色页签点 / 「生效」开关）。
 *   节点按声道展开端口；连线 = 输出端口 → 输入端口；多线进同一输入端口即混音。
 *   连线两类（颜色即语义）：
 *     绿线 = 用户创建的音频流 —— 可删除（悬停出「断开」按钮），点击 = 静音/恢复
 *     红线 = 系统默认音频流（应用原声→默认输出 / 录音应用←声卡）—— 不可删除，点击 = 静音/恢复
 *   混音器：唯一输出端口；每个输入端口一条音量；只有输出侧有能量条。
 *   电平条只出现在有数据来源的节点（麦克风等纯源不显示）。
 *   DSP 全部在 Swift 音频核内执行；JS 只负责图编辑与实时展示；
 *   自动节点（活动应用/使用中设备）由服务端 AutoLife 增删，GUI 只渲染。
 */

const state = {
  profiles: [],
  activeId: null, // 生效中的 Profile（全局唯一）
  physical: { inputs: [], outputs: [] },
  apps: [],
  selectedId: null, // 当前查看的 Profile（可与 activeId 不同）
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
  check: I('<path d="M4.5 12.5l5 5L19.5 7"/>'),
  warn: I('<path d="M12 4L2.8 19.5h18.4L12 4z"/><path d="M12 10.2v4.3"/><path d="M12 17.4h.01" stroke-width="2.6"/>'),
  x: I('<path d="M5.5 5.5l13 13M18.5 5.5l-13 13"/>'),
  chev: I('<path d="M9 5.5l6.5 6.5L9 18.5"/>'),
  globe: I('<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.5 2.3 3.8 5.2 3.8 8.5S14.5 18.2 12 20.5c-2.5-2.3-3.8-5.2-3.8-8.5S9.5 5.8 12 3.5z"/>'),
  cast: I('<path d="M4 8V6a1.5 1.5 0 0 1 1.5-1.5h13A1.5 1.5 0 0 1 20 6v8a1.5 1.5 0 0 1-1.5 1.5H13"/><path d="M4 12v4a1.5 1.5 0 0 0 1.5 1.5"/><circle cx="7" cy="17.5" r="1.3" fill="currentColor" stroke="none"/><path d="M9.5 17.5h4"/>'),
  flow: I('<circle cx="5.5" cy="12" r="2.3"/><circle cx="18.5" cy="5.5" r="2.3"/><circle cx="18.5" cy="18.5" r="2.3"/><path d="M7.8 12h4.4c1.5 0 1.7-6.5 4-6.5M7.8 12h4.4c1.5 0 1.7 6.5 4 6.5"/>'),
  filter: I('<path d="M4 5h16l-6.2 7.4v5.1L10.2 20v-7.6L4 5z"/>'),
  sysIcon: I('<path d="M12 8.5h4.5L12 13h5"/><path d="M8.5 11H12m-3.5 2.5H12" opacity=".85"/>'),
};

const kindMeta = {
  input: { icon: ICON.mic, label: '输入设备' },
  application: { icon: ICON.app, label: '应用程序' },
  system: { icon: ICON.globe, label: '系统音频' },
  mixer: { icon: ICON.flow, label: '混音器' },
  filter: { icon: ICON.filter, label: '滤波器' },
  recorder: { icon: ICON.rec, label: '录音机' },
  device: { icon: ICON.speaker, label: '输出设备' },
};

/** 电平条策略：节点类型 → 取哪条总线（in=输入侧 / out=输出侧）。
 *  没有可测量位置的节点（如麦克风等纯输入源）不显示能量条。 */
const METER_BUS = {
  input: null,
  application: 'out',
  system: 'out',
  mixer: 'out',
  filter: 'out',
  recorder: 'in',
  device: 'in',
};

/* ---------------- api / toast / modal ---------------- */

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || json?.ok === false) throw new Error(json?.error || `HTTP ${res.status}`);
  return json?.data ?? json;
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
  const [snap, physical, apps, hardware, sysAudio, recs] = await Promise.all([
    api('GET', '/api/profiles'),
    api('GET', '/api/physical'),
    api('GET', '/api/apps'),
    api('GET', '/api/hardware').catch(() => null),
    api('GET', '/api/system-audio').catch(() => null),
    api('GET', '/api/record/status').catch(() => []),
  ]);
  applySnapshot(snap);
  state.physical = physical;
  state.apps = apps;
  state.hardware = hardware;
  state.sysAudio = sysAudio;
  state.recordings = recs || [];
  ensureSelection();
}

function applySnapshot(snap) {
  state.profiles = snap?.profiles || [];
  state.activeId = snap?.meta?.activeProfileId ?? null;
}

function ensureSelection() {
  if (!state.profiles.some((p) => p.id === state.selectedId)) {
    state.selectedId = state.activeId && state.profiles.some((p) => p.id === state.activeId)
      ? state.activeId
      : state.profiles[0]?.id ?? null;
  }
}
const selectedProfile = () => state.profiles.find((p) => p.id === state.selectedId) || null;
const isActive = (p) => !!p && p.id === state.activeId;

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
const outPorts = (n) => (n.type === 'source' ? (n.kind === 'application' ? appOutCh(n) : (physCh('in', n.ref?.id) || n.channels)) : n.type === 'processor' ? (n.kind === 'recorder' ? 0 : n.channels) : 0);
const nodeLabel = (n) => (n.type === 'processor' ? n.params?.name || kindMeta[n.kind].label : n.ref?.name || kindMeta[n.kind].label);
const portLabel = (total, c) => (total === 2 && c < 2 ? (c === 0 ? 'L' : 'R') : String(c + 1));

/** 统一画布缺省布局：源靠左、处理居中、输出靠右（未持久化坐标的节点按序堆叠）。 */
function nodePos(p, n) {
  if (n.x !== undefined && n.y !== undefined) return { x: n.x, y: n.y };
  const lane = n.type === 'source' ? 36 : n.type === 'output' ? 780 : 390;
  const same = p.nodes.filter((m) => m.type === n.type && m.x === undefined).findIndex((m) => m.id === n.id);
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
  applySelection();
  if (popover) { const a = $(popover.selector); if (a) positionPopover(a, popover.el); }
}

/* ---------------- 选中 + Delete 删除 ---------------- */

let selection = null; // { kind: 'node'|'edge'|'sys', id|key } — 点击选中，Delete 删除

function setSelection(sel) {
  selection = sel;
  applySelection();
}

function applySelection() {
  $$('.card, .pnode').forEach((el) =>
    el.classList.toggle('selected', !!selection && selection.kind === 'node' && el.dataset.node === selection.id));
  $$('.flow-g').forEach((g) =>
    g.classList.toggle('selected', !!selection && selection.kind !== 'node' &&
      (selection.kind === 'sys' ? g.dataset.key === selection.key : g.dataset.edgeId === selection.id)));
}

async function deleteSelection() {
  const p = selectedProfile();
  if (!p || !selection) return;
  if (selection.kind === 'node') {
    const node = p.nodes.find((n) => n.id === selection.id);
    await doAction(async () => {
      await api('DELETE', `/api/profiles/${p.id}/nodes/${selection.id}`);
      toast(`已删除 <code>${esc(nodeLabel(node))}</code>（相关连线一并删除）`);
    });
  } else if (selection.kind === 'edge') {
    await doAction(async () => {
      await api('DELETE', `/api/profiles/${p.id}/edges/${selection.id}`);
      toast('已删除连线');
    });
  } else {
    toast('红色系统连线是系统默认音频流，不可删除（点击可静音/恢复）');
    return;
  }
  setSelection(null);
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
      <button role="tab" data-id="${p.id}" class="prf-pill ${p.id === state.selectedId ? 'selected' : ''}"
        aria-selected="${p.id === state.selectedId}" title="${esc(p.name)}（双击重命名）· ${p.nodes.length} 节点 ${p.edges.length} 连线${isActive(p) ? ' · 生效中' : ''}">
        <span class="pp-dot ${isActive(p) ? 'on' : ''}"></span><span class="pp-name">${esc(p.name)}</span>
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
    <button class="btn sm" data-action="tone" ${wired && isActive(p) ? '' : 'disabled'} title="向已接线的下游注入测试音（需生效中）">${ICON.tone} 测试音</button>
    <label class="switch" title="${isActive(p) ? '停止生效（系统路由恢复原状）' : '设为生效（全局唯一生效 Profile）'}">
      <input type="checkbox" data-action="toggle-active" ${isActive(p) ? 'checked' : ''} /><i></i><span class="sw-label">生效</span>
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
  main.innerHTML = `
    <div id="canvas-scroll">
      <div id="field" ${isActive(p) ? '' : 'class="profile-off"'}>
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
    右下角「添加节点」分类添加 源 / 处理 / 输出；从输出端口连线到输入端口。<br/>
    绿线 = 你的路由（点击静音，悬停断开）；红线 = 系统默认音频流（点击静音）。<br/>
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

/** 能量条：按 METER_BUS 策略渲染（无数据来源的节点不渲染）。
 *  bars: 1=单条（mono/总线），2=L/R。 */
function meterHtml(node, bars = 2, title = '节点电平') {
  const bus = METER_BUS[node.kind];
  if (!bus) return '';
  if (bars === 1) {
    return `<div class="card-meter single" title="${title}"><i data-meter="nd-${node.id}"></i><span class="peak" data-peak="nd-${node.id}"></span></div>`;
  }
  return `
    <div class="card-meter dual" title="${title}">
      <span class="dm"><i data-meter="nd-${node.id}-L"></i><span class="peak" data-peak="nd-${node.id}-L"></span></span>
      <span class="dm"><i data-meter="nd-${node.id}-R"></i><span class="peak" data-peak="nd-${node.id}-R"></span></span>
    </div>`;
}

function sourceCardHtml(n, p) {
  const meta = kindMeta[n.kind] || kindMeta.input;
  const app = n.kind === 'application';
  const appInfo = app && state.apps.find((a) => a.name === n.ref.name);
  const recBadge = appInfo?.recording ? '<span class="rec-badge" title="应用正在录音 — 红色系统连线为其实际录音来源，点击连线可静音该声卡输入">REC</span>' : '';
  const vol = n.params.volume;
  const muted = n.params.muted;
  const pos = nodePos(p, n);
  // 输入设备节点：音量/静音 = 系统设备输入控制（双向同步，⌘ 标记系统侧）
  const inputEntry = n.kind === 'input' ? (state.physical.inputs || []).find((x) => x.id === n.ref?.id) : null;
  const devCtl = inputEntry ? devCtlHtml(inputEntry.hwId, 'input', inputEntry) : '';

  // 应用节点：上下两层 —— 上层 = 原输出（系统默认流，on/off + 专属端口），
  // 下层 = taps（现有控件：音量/静音只管 wavway 路由副本，不关联原输出）
  if (app) {
    const origOn = n.ref.muteOriginal !== true;
    const playing = !!appInfo?.playing;
    // 原输出端口：播放中显示（ON 红 / OFF 灰）；无播放 = 无系统流 → 端口与连线隐藏。
    // 自动连线到输出设备，不支持手动连接。
    const origPorts = playing ? `<div class="ports pr-out">${[0, 1].map((ch) => `
      <span class="port orig dir-out ${origOn ? '' : 'off'}" data-origport="${n.id}:${ch}"
        title="原输出 ${ch === 0 ? '左' : '右'}声道 — 系统默认音频流，自动连接到输出设备（不支持手动连线）；点击连线或开关切换">
        <span class="pd"></span><span class="pl">${ch === 0 ? 'L' : 'R'}</span>
      </span>`).join('')}</div>` : '';
    return `
  <div class="card kind-application two-layer ${muted ? 'muted' : ''} has-in-ports ${isAutoNode(n) ? 'auto-node' : ''}" style="left:${pos.x}px;top:${pos.y}px" data-node="${n.id}">
    ${nodeHeadHtml(n, meta.icon, n.ref?.name || kindMeta.application.label, recBadge)}
    <div class="app-orig-row">
      <span class="ao-label">原输出</span>
      <button class="btn sm orig ${origOn ? 'toggled' : ''}" data-action="orig" data-node="${n.id}"
        title="${origOn ? '原输出开启中：应用自身播放走系统默认输出（红色连线）' : '原输出已关闭：应用自身播放被静音（0 数据流，灰线），仅 taps 路由副本可用'}">${origOn ? 'ON' : 'OFF'}</button>
      ${origPorts}
    </div>
    <div class="layer-divider" title="上层 = 原输出（系统默认流）；下层 = taps 路由"></div>
    <div class="app-taps-layer">
      ${appInPortsHtml(n, p)}
      ${portsHtml(n, 'out')}
      <div class="card-controls">
        <div class="vol">
          <input type="range" min="0" max="100" value="${pct(vol)}" data-action="vol" data-node="${n.id}"
            style="--fill:${pct(vol)}%" ${muted ? 'disabled' : ''} aria-label="${esc(n.ref?.name)} 音量" />
          <span class="vol-val">${pct(vol)}%</span>
        </div>
        <button class="btn sm ${muted ? 'toggled' : ''}" data-action="mute" data-node="${n.id}"
          title="静音 taps 路由副本（不影响原输出）">${muted ? '已静音' : '静音'}</button>
      </div>
      ${meterHtml(n, 2, 'taps 输出电平')}
    </div>
  </div>`;
  }

  return `
  <div class="card kind-${n.kind} ${muted ? 'muted' : ''} ${isAutoNode(n) ? 'auto-node' : ''}" style="left:${pos.x}px;top:${pos.y}px" data-node="${n.id}">
    ${portsHtml(n, 'out')}
    ${nodeHeadHtml(n, meta.icon, n.ref?.name || kindMeta[n.kind].label)}
    ${inputEntry ? devCtl : `
    <div class="card-controls">
      <div class="vol">
        <input type="range" min="0" max="100" value="${pct(vol)}" data-action="vol" data-node="${n.id}"
          style="--fill:${pct(vol)}%" ${muted ? 'disabled' : ''} aria-label="${esc(n.ref?.name)} 音量" />
        <span class="vol-val">${pct(vol)}%</span>
      </div>
      <button class="btn sm ${muted ? 'toggled' : ''}" data-action="mute" data-node="${n.id}" title="静音该源">${muted ? '已静音' : '静音'}</button>
    </div>`}
    ${n.kind === 'system' ? `
    <div class="card-controls" style="flex-wrap:wrap">
      <button class="btn sm ghost ${n.params.mono ? 'toggled' : ''}" data-action="mono" data-node="${n.id}"
        title="所有声道混合为单声道后复制到每个输出端口">${n.params.mono ? tiny(ICON.check, 11) + ' ' : ''}单声道</button>
    </div>` : ''}
    ${meterHtml(n, 2, '节点输出电平')}
  </div>`;
}

/** 系统设备控件行：音量/静音与系统设置双向同步（⌘ 图标标记系统侧）；
 *  音量 null（设备不支持）则不显示音量条。 */
function devCtlHtml(hwId, scope, entry, label = '') {
  if (!entry || hwId === undefined || hwId === null) return '';
  const isIn = scope === 'input';
  const vol = isIn ? entry.inVolume : entry.outVolume;
  const muted = isIn ? entry.inputMuted : entry.outMuted;
  const volHtml = (vol === null || vol === undefined) ? '' : `
      <div class="vol dev-vol">
        <span class="sys-mark" title="系统音量（与系统设置双向同步）">${ICON.sysIcon}</span>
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
  // 系统设备控制：输出侧（v3：双向设备已拆分，采集侧是独立的输入设备节点）
  const outEntry = (state.physical.outputs || []).find((x) => x.id === n.ref?.id);
  const outCtl = devCtlHtml(outEntry?.hwId, 'output', outEntry);
  return `
  <div class="card kind-device has-in-ports ${isAutoNode(n) ? 'auto-node' : ''}" style="left:${pos.x}px;top:${pos.y}px" data-node="${n.id}">
    ${portsHtml(n, 'in')}
    ${nodeHeadHtml(n, ICON.speaker, (n.ref?.name || '输出设备').replace(/ \((Input|Output)\)$/, ''))}
    ${outCtl}
    ${meterHtml(n, 2, '节点输入电平')}
  </div>`;
}

function procNodeHtml(n) {
  const meta = kindMeta[n.kind];
  const muted = n.params.muted;
  const vol = n.params.volume;
  const pos = nodePos(selectedProfile(), n);
  let body = '';
  let sub = `${n.inChannels} 入 / ${n.channels} 出`;
  if (n.kind === 'mixer') {
    // 混音器：唯一输出端口；每个输入端口一条音量；只有输出侧有能量条
    const chans = [2, 4, 6, 8];
    const gains = n.params.inputGains || [];
    sub = `${n.inChannels} 路输入 · 混至 1 输出`;
    body = `
      <div class="card-controls">
        <label class="hint">输入路数
          <select data-action="proc-inchannels" style="padding:2px 4px;font-size:11px">
            ${chans.map((c) => `<option value="${c}" ${c === n.inChannels ? 'selected' : ''}>${c}</option>`).join('')}
          </select>
        </label>
      </div>
      <div class="mix-gains">
        ${Array.from({ length: n.inChannels }, (_, c) => `
          <div class="mix-gain-row" data-port-row="${c}">
            <span class="mg-l">${n.inChannels <= 2 && c < 2 ? (c === 0 ? 'L' : 'R') : c + 1}</span>
            <input type="range" min="0" max="100" value="${pct(gains[c] ?? 1)}" data-action="mixgain" data-node="${n.id}" data-port="${c}"
              style="--fill:${pct(gains[c] ?? 1)}%" aria-label="输入 ${c + 1} 音量" />
            <span class="mg-v">${pct(gains[c] ?? 1)}%</span>
          </div>`).join('')}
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
  } else if (n.kind === 'recorder') {
    const rec = state.recordings.find((r) => r.nodeId === n.id);
    sub = `${n.inChannels} 入`;
    body = `
      <div class="card-controls">
        <button class="btn sm rec ${rec ? 'toggled' : ''}" data-action="rec" data-node="${n.id}">
          ${rec ? `${ICON.stop}<span class="rec-time" data-rec-time>${recTimeText(rec.ms)}</span>` : `${ICON.rec} 录音`}
        </button>
        <span class="rec-state">${rec ? '录制中 — 输入总线' : `${n.inChannels} 声道输入`}</span>
      </div>`;
  }
  const meterBars = n.kind === 'mixer' ? 1 : 2;
  return `
  <div class="pnode kind-${n.kind} ${muted ? 'muted' : ''} ${isAutoNode(n) ? 'auto-node' : ''}" style="left:${pos.x}px;top:${pos.y}px" data-node="${n.id}" data-proc>
    ${portsHtml(n, 'in')}
    ${portsHtml(n, 'out')}
    ${nodeHeadHtml(n, meta.icon, nodeLabel(n))}
    <div class="pnode-sub">${sub}</div>
    <div class="pnode-body">
      ${body}
      ${n.kind !== 'recorder' && n.kind !== 'mixer' ? `
      <div class="card-controls" style="margin-top:0">
        <div class="vol">
          <input type="range" min="0" max="100" value="${pct(vol)}" data-action="vol" data-node="${n.id}"
            style="--fill:${pct(vol)}%" ${muted ? 'disabled' : ''} aria-label="${esc(nodeLabel(n))} 音量" />
          <span class="vol-val">${pct(vol)}%</span>
        </div>
        <button class="btn sm ${muted ? 'toggled' : ''}" data-action="mute" data-node="${n.id}">${muted ? '已静音' : '静音'}</button>
      </div>` : ''}
      ${meterHtml(n, meterBars, n.kind === 'mixer' ? '混音输出电平' : '节点电平')}
    </div>
  </div>`;
}

function freqText(f) {
  return f >= 1000 ? `${(f / 1000).toFixed(1)}k` : `${Math.round(f)}`;
}

/** 自动节点（服务端 AutoLife 管理，活动停止自动移除；用户连线即采纳=实线边框）。 */
const isAutoNode = (n) => n.params?.origin === 'auto' && !n.params?.pinned;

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
    <div class="sub">Profile 是一组音频路由配置：源 → 处理 → 输出。同一时刻只有一个 Profile 生效。<br/>新建 Profile 不会改变系统现有路由；从模板开始，或在画布上自由接线。</div>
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
      toast('已创建空白 Profile，右下角「添加节点」开始接线；顶部「生效」开关启用路由');
      return;
    }
    if (id === 'podcast') {
      const p = await api('POST', '/api/profiles', { name: '播客混录' });
      state.selectedId = p.id;
      const mic = state.physical.inputs.find((x) => !x.virtual) || state.physical.inputs[0];
      const spk = state.physical.outputs.find((x) => !x.virtual) || state.physical.outputs[0];
      if (!mic || !spk) throw new Error('未找到物理输入/输出设备');
      const src = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'input', device: { id: mic.id, name: mic.name }, pinned: true, volume: 0.85, x: 36, y: 36 });
      const mix = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'mixer', name: '主混音', pinned: true, x: 390, y: 36 });
      const out = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'device', device: { id: spk.id, name: spk.name }, pinned: true, volume: 0.9, x: 780, y: 36 });
      await connectAll(p.id, src, mix);
      await connectAll(p.id, mix, out);
      await api('PATCH', `/api/profiles/${p.id}`, { active: true });
      toast('模板就绪并已生效：麦克风 → 混音器 → 输出，可再加录音机');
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
        toast('系统音频已接入并生效：系统输出已切到环回设备，原输出保留在画布');
      } catch (err) {
        toast(`Profile 已创建，但系统音频不可用：${esc(err.message)}`, { err: true });
      }
      return;
    }
  });
}

/** 声道对齐批量连线（身份映射，取两侧较小的声道数）。
 *  混音器只有 1 个输出端口：单输出扇出到目标全部输入端口（mono 总线复制）。 */
async function connectAll(profileId, from, to) {
  const created = [];
  const addEdge = async (fc, tc) => {
    try {
      const edge = await api('POST', `/api/profiles/${profileId}/edges`, { from: { node: from.id, ch: fc }, to: { node: to.id, ch: tc } });
      if (edge?.id) created.push(edge.id);
    } catch (err) {
      if (!/已存在/.test(err.message)) console.warn('connectAll:', err.message, from.id, '->', to.id);
    }
  };
  if (from.kind === 'mixer') {
    for (let c = 0; c < inPorts(to); c++) await addEdge(0, c);
  } else {
    const n = Math.min(outPorts(from), inPorts(to));
    for (let c = 0; c < n; c++) await addEdge(c, c);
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
  } else if (node.type === 'output' || node.kind === 'recorder') {
    const feeders = p.nodes.filter((n) => n.id !== node.id && outPorts(n) > 0 && !p.edges.some((e) => e.from.node === n.id));
    if (feeders.length === 1) await connectAll(p.id, feeders[0], node);
  }
}

/* ---------------- flows：绿线（用户路由） + 红线（系统默认音频流） ---------------- */

const SVGNS = 'http://www.w3.org/2000/svg';
let flowEls = {}; // key -> { g, path, glow, dot, len, phase, fromNode }

/** 节点是否真的有音频流（图真实反映：实线 = 流已建立，虚线 = 期望流）：
 *  应用节点 = 正在播放（有 tap 流）；input/system = 设备在核内可解析（采集端点随编译建立）；
 *  输出设备 = 设备可解析；处理节点 = 上游任一未静音连线来自 live 节点；节点静音 = 无流。
 *  已激活的流即使数据全 0（静音音频/数字静音）也保持流动。 */
function computeLive(p, byId) {
  const live = new Map();
  const isLive = (n, seen) => {
    if (live.has(n.id)) return live.get(n.id);
    if (seen.has(n.id)) return false;
    seen.add(n.id);
    let v = false;
    if (n && !n.params?.muted) {
      if (n.kind === 'application') {
        const info = state.apps.find((a) => a.name === n.ref?.name);
        v = !!info?.playing;
      } else if (n.kind === 'input' || n.kind === 'system') {
        v = !!(state.physical.inputs || []).some((x) => x.id === n.ref?.id);
      } else if (n.type === 'output') {
        v = !!(state.physical.outputs || []).some((x) => x.id === n.ref?.id);
      } else {
        v = p.edges.some((e) => !e.muted && e.to.node === n.id && isLive(byId.get(e.from.node), seen));
      }
    }
    live.set(n.id, v);
    return v;
  };
  for (const n of p.nodes) isLive(n, new Set());
  return live;
}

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
  const live = computeLive(p, byId);

  // 绿线：用户创建的音频流（profile.edges）。点击 = 静音/恢复；悬停 = 断开按钮。
  // 流存在（上游 live 且未静音）= 实线 + 动画（有信号着色，0 数据灰）；无流 = 虚线。
  for (const edge of p.edges) {
    const fromEl = portEl(edge.from.node, 'out', edge.from.ch);
    const toEl = portEl(edge.to.node, 'in', edge.to.ch);
    if (!fromEl || !toEl) continue;
    const a = centerOf(fromEl, base);
    const b = centerOf(toEl, base);
    const fromNode = byId.get(edge.from.node);
    const toNode = byId.get(edge.to.node);
    const muted = edge.muted === true;
    const label = fromNode && toNode
      ? `${nodeLabel(fromNode)} · ${portLabel(outPorts(fromNode), edge.from.ch)} → ${nodeLabel(toNode)} · ${portLabel(inPorts(toNode), edge.to.ch)}（点击${muted ? '恢复' : '静音'}）`
      : '用户连线';
    makeFlow(edge.id, {
      type: 'user', x1: a.x, y1: a.y, x2: b.x, y2: b.y, svg, label,
      from: edge.from.node, to: edge.to.node, edgeId: edge.id, muted,
      stream: !!live.get(edge.from.node), syncKey: `${edge.from.node}->${edge.to.node}`,
    });
  }

  // 红线（系统默认音频流，不可删除；原输出端口自动连接，不支持手动）：
  // 1) 正在播放的应用 → 从原输出端口（上层）到其实际播放去向设备节点（outputDeviceInfo；
  //    无归因则系统默认输出）。着色依据 mute 状态：ON = 红 / OFF = 灰（0 数据），动画照常。
  //    未播放 = 无系统流 → 端口与连线隐藏。
  const defOut = state.physical.outputs.find((o) => o.default);
  const defNode = defOut ? byId.get(p.nodes.find((n) => n.kind === 'device' && n.ref?.id === defOut.id)?.id) : null;
  for (const n of p.nodes) {
    if (n.kind !== 'application') continue;
    const info = state.apps.find((a) => a.name === n.ref?.name);
    if (!info?.playing) continue; // 无播放 = 无系统流 → 端口与连线隐藏
    const origOn = n.ref.muteOriginal !== true;
    // 播放去向：进程归因的输出设备（缺画布节点时兜底默认输出）
    const targets = [];
    for (const d of ((info.outputDeviceInfo || []).slice(0, 4))) {
      const entry = (state.physical.outputs || []).find((x) => x.hwId === d.id);
      if (!entry) continue;
      const node = byId.get(p.nodes.find((m) => m.kind === 'device' && m.ref?.id === entry.id)?.id);
      if (node && !targets.includes(node)) targets.push(node);
    }
    if (!targets.length && defNode) targets.push(defNode);
    for (const tNode of targets) {
      const chans = Math.min(2, inPorts(tNode));
      for (let ch = 0; ch < chans; ch++) {
        const fromEl = $(`[data-origport="${n.id}:${ch}"]`);
        const toEl = portEl(tNode.id, 'in', ch);
        if (!fromEl || !toEl) continue;
        const a = centerOf(fromEl, base);
        const b = centerOf(toEl, base);
        makeFlow(`vsys-${n.id}-${tNode.id}-${ch}`, {
          type: 'vsys', x1: a.x, y1: a.y, x2: b.x, y2: b.y, svg,
          label: origOn
            ? `${n.ref.name} 原声 → ${tNode.ref.name}（点击关闭原输出）`
            : `${n.ref.name} 原输出已关闭（0 数据流）→ ${tNode.ref.name}（点击开启）`,
          from: n.id, to: tNode.id, muted: !origOn, stream: true, syncKey: `vsys-${n.id}-${tNode.id}`,
        });
      }
    }
  }

  // 2) 输入设备 ⇢ 正在录音的应用（系统录音链路）。点击 = 静音/恢复该声卡输入。
  for (const a of state.apps) {
    if (!a.recording) continue;
    const appNode = p.nodes.find((n) => n.kind === 'application' && n.ref?.name === a.name);
    if (!appNode) continue;
    for (const info of (a.inputDeviceInfo || []).slice(0, 2)) {
      const entry = (state.physical.inputs || []).find((x) => x.hwId === info.id);
      if (!entry) continue;
      const devNode = p.nodes.find((n) => n.kind === 'input' && n.ref?.id === entry.id);
      if (!devNode || devNode.id === appNode.id) continue;
      const muted = !!entry.inputMuted;
      const chans = Math.max(1, Math.min(info.channels || 2, outPorts(devNode), appInCh(appNode)));
      for (let ch = 0; ch < chans; ch++) {
        const fromEl = portEl(devNode.id, 'out', ch);
        const toEl = portEl(appNode.id, 'in', ch);
        if (!fromEl || !toEl) continue;
        const c1 = centerOf(fromEl, base);
        const c2 = centerOf(toEl, base);
        makeFlow(`live-${a.pid}-${info.id}-${ch}`, {
          type: 'live', x1: c1.x, y1: c1.y, x2: c2.x, y2: c2.y, svg,
          label: muted
            ? `系统录音链路（0 数据 — 声卡输入已静音）：${a.name} ←「${info.name}」— 点击恢复`
            : `系统录音链路：${a.name} 正在从「${info.name}」采集${info.channels ? `（${info.channels}ch @ ${freqText(info.rate)}Hz）` : ''} — 点击静音该声卡输入`,
          from: devNode.id, to: appNode.id, muted, hwId: info.id, stream: true,
          syncKey: `live-${a.pid}-${info.id}`,
        });
      }
    }
  }
}

const portEl = (nodeId, dir, ch) => $(`[data-port="${nodeId}:${dir}:${ch}"]`);

function centerOf(el, base) {
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2 - base.left, y: r.top + r.height / 2 - base.top };
}

/** 连线对象：type ∈ user|vsys|live 决定颜色与点击行为（绿=用户可删，红=系统默认流）。
 *  stream = 音频流是否存在：存在 → 实线 + 流动动画；不存在 → 虚线灰（路径待命，无动画）。
 *  muted = 静音状态（决定灰/着色，与电平无关；也用于点击切换语义）。 */
function makeFlow(key, { type, x1, y1, x2, y2, svg, label, from, to, edgeId = '', hwId = '', muted = false, stream = true, syncKey = '' }) {
  const dx = Math.max(26, Math.min(120, Math.abs(x2 - x1) * 0.5));
  const dstr = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
  const g = document.createElementNS(SVGNS, 'g');
  g.classList.add('flow-g');
  if (muted) g.classList.add('line-muted');
  if (!stream) g.classList.add('no-stream');
  g.dataset.key = key;
  g.dataset.flowType = type;
  g.dataset.from = from || '';
  g.dataset.to = to || '';
  g.dataset.edgeId = edgeId;
  g.dataset.label = label || '';
  g.dataset.hwId = hwId === '' ? '' : String(hwId);
  g.dataset.muted = muted ? '1' : '';
  const glow = document.createElementNS(SVGNS, 'path');
  glow.setAttribute('d', dstr);
  glow.setAttribute('class', `flow-glow flow-${type}`);
  const path = document.createElementNS(SVGNS, 'path');
  path.setAttribute('d', dstr);
  path.setAttribute('class', `flow-path flow-${type}`);
  const hit = document.createElementNS(SVGNS, 'path');
  hit.setAttribute('d', dstr);
  hit.setAttribute('class', 'flow-hit');
  hit.setAttribute('tabindex', '0');
  hit.setAttribute('role', 'button');
  hit.setAttribute('aria-label', label || '信号连线');
  g.append(glow, path, hit);
  if (stream) {
    const dot = document.createElementNS(SVGNS, 'circle');
    dot.setAttribute('r', '2.6');
    dot.setAttribute('class', 'flow-dot');
    g.insertBefore(dot, hit);
  }
  svg.appendChild(g);
  if (!stream) return;
  // acc = 流动相位（按帧推进）；disp = 平滑电平（只影响速度与辉度，不隐藏动画）；
  // syncKey = 同组连线（同一连接的各声道）共享相位 → 左右声道动画完全同步
  let h = 0;
  for (const ch of (syncKey || key)) h = (h * 31 + ch.charCodeAt(0)) % 997;
  flowEls[key] = { g, path, glow, dot: g.querySelector('.flow-dot'), len: path.getTotalLength(), acc: h / 997, disp: 0 };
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

/* hover 连线：高亮两端卡片 + 浮动标签（用户连线附「断开」按钮） */
let hoverEdgeId = null;
function activateFlow(hitEl) {
  const g = hitEl.closest('.flow-g');
  const svg = $('#flow-svg');
  if (!svg || !g) return;
  $$('.flow-g', svg).forEach((x) => x.classList.remove('hovered'));
  g.classList.add('hovered');
  $$('.card.highlight, .pnode.highlight').forEach((c) => c.classList.remove('highlight'));
  $(`.card[data-node="${g.dataset.from}"]`)?.classList.add('highlight');
  $(`.pnode[data-node="${g.dataset.from}"]`)?.classList.add('highlight');
  if (g.dataset.to) {
    $(`.card[data-node="${g.dataset.to}"]`)?.classList.add('highlight');
    $(`.pnode[data-node="${g.dataset.to}"]`)?.classList.add('highlight');
  }
  let tip = $('#flow-tip');
  if (!tip) {
    tip = document.createElement('div');
    tip.id = 'flow-tip';
    tip.className = 'flow-tip';
    tip.setAttribute('role', 'tooltip');
    document.body.appendChild(tip);
    // 鼠标移入 tooltip（去点「断开」）时保持显示；移出才隐藏
    tip.addEventListener('mouseenter', () => clearTimeout(tip._hideT));
    tip.addEventListener('mouseleave', () => hideTipSoon(tip, 0));
  }
  clearTimeout(tip._hideT);
  const isUser = g.dataset.flowType === 'user';
  hoverEdgeId = isUser ? g.dataset.edgeId : null;
  tip.innerHTML = `<span class="tip-text">${esc(g.dataset.label)}</span>${isUser ? `<button class="tip-del" data-tip-del aria-label="断开连线" title="断开该连线">${tiny(ICON.x, 12)}</button>` : ''}`;
  tip.classList.toggle('with-action', isUser);
  tip.style.display = 'flex';
  const r = hitEl.getBoundingClientRect();
  tip.style.left = Math.min(window.innerWidth - 260, r.left + r.width / 2) + 'px';
  tip.style.top = Math.max(8, r.top - 34) + 'px';
}
function hideTipSoon(tip, ms = 140) {
  clearTimeout(tip._hideT);
  tip._hideT = setTimeout(() => {
    tip.style.display = 'none';
    hoverEdgeId = null; // tooltip 真正隐藏时才清除断开目标
  }, ms);
}
function deactivateFlows({ immediate = false } = {}) {
  $$('.flow-g').forEach((x) => x.classList.remove('hovered'));
  $$('.card.highlight, .pnode.highlight').forEach((c) => c.classList.remove('highlight'));
  const tip = $('#flow-tip');
  // 延迟隐藏：给鼠标从连线移到「断开」按钮的时间（tooltip mouseenter 会取消）
  if (tip) {
    if (immediate) {
      clearTimeout(tip._hideT);
      tip.style.display = 'none';
    } else {
      hideTipSoon(tip);
      return;
    }
  }
  hoverEdgeId = null;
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
  if (!moved) {
    // header 单击 = 选中节点（pointerdown 的 preventDefault 吞掉了 click 事件）
    setSelection({ kind: 'node', id: nodeId });
    return;
  }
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
  // 清理上一轮的连线电平目标（静音/删除的连线不能沿用旧值 —— 否则灰线会残留着色）
  for (const k of Object.keys(meterTargets)) {
    if (k.startsWith('flow-')) delete meterTargets[k];
  }
  const lv = state.levels[p.id]?.nodes;
  if (!lv) return;
  for (const node of p.nodes) {
    const e = lv[node.id];
    const bus = METER_BUS[node.kind];
    if (!e || !bus) continue; // 无电平数据来源的节点（如麦克风）不更新目标
    const main = bus === 'in' ? e.in : e.out;
    const chs = bus === 'in' ? e.inCh : e.outCh;
    meterTargets[`nd-${node.id}`] = node.params?.muted ? 0 : main || 0;
    meterTargets[`nd-${node.id}-L`] = chs?.[0] ?? main ?? 0;
    meterTargets[`nd-${node.id}-R`] = chs?.[1] ?? chs?.[0] ?? main ?? 0;
  }
  for (const [key, f] of Object.entries(flowEls)) {
    const fromNode = f.g.dataset.from;
    if (fromNode && !f.g.dataset.muted) meterTargets[`flow-${key}`] = lv?.[fromNode]?.out || 0;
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
  // 连线动画与着色：流存在即恒流动（0 数据也动）；着色由 mute 状态决定
  // （line-muted = 灰，见 CSS），电平只调制速度与辉光
  const dt = flowPrevT ? Math.min(0.1, Math.max(0, (t - flowPrevT) / 1000)) : 0.016;
  flowPrevT = t;
  const flows = Object.values(flowEls);
  for (const f of flows) anySignal = true;
  for (const f of flows) {
    const target = meterTargets[`flow-${f.g.dataset.key}`] || 0;
    f.disp += (target - f.disp) * Math.min(1, dt * 10);
    f.g.classList.add('flowing');
    f.glow.style.opacity = (0.12 + 0.3 * Math.min(1, Math.sqrt(f.disp))).toFixed(3);
    f.dot.setAttribute('r', (2.1 + 1.1 * Math.min(1, Math.sqrt(f.disp))).toFixed(2));
    f.dot.style.opacity = '1';
    f.acc = (f.acc + dt * (0.24 + 0.35 * Math.min(1, Math.sqrt(f.disp)))) % 1;
    if (!reduceMotion) {
      const pt = f.path.getPointAtLength(f.acc * f.len);
      f.dot.setAttribute('cx', pt.x);
      f.dot.setAttribute('cy', pt.y);
    }
  }
  if (!anySignal && !flows.length) {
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

/* ---------------- popover（分类添加：设备 / 应用 / 插件） ---------------- */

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

/** 添加节点分类：设备（输出/输入/双向环回）/ 应用 / 插件（mixer·filter·recorder）。
 *  双向设备（如 BlackHole）一次添加两个节点：输入（采集）+ 输出（播放）。 */
function addBodyHtml() {
  const d = selectedProfile();
  if (!d) return '<div class="pop-empty">先创建或选择一个 Profile</div>';
  const q = popSearch.toLowerCase();
  if (state.addTab === 'plugin') {
    const meta = [
      ['mixer', ICON.flow, '混音器', '多路输入混至单一输出，每路独立音量', 'var(--kind-mixer)'],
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
      <b>应用</b> —— 按应用名记录路由，重启自动恢复；原声走红色系统连线（点击可静音）。录音中的应用可接收送音（输入端口）。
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
      // 双向（环回/虚拟）：一次添加 输出（播放）+ 输入（采集）两个节点
      items.push(popoverItem(ICON.cast, o.name.replace(/ \(Output\)$/, ''), '双向 · 一次添加 播放+采集 两节点', { 'data-action': 'add-device', 'data-cap': 'both', 'data-ref-id': esc(o.id), 'data-ref-name': esc(o.name), 'data-cap-id': esc(twin.id), 'data-cap-name': esc(twin.name) }));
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
  let isAdded = null;
  if (state.addTab === 'device') {
    action = 'add-device';
    const ids = new Set(d.nodes.filter((n) => n.kind === 'device' || n.kind === 'input').map((n) => n.ref?.id));
    isAdded = (item) => {
      // 双向设备：两侧都已在画布才算已添加
      if (item.dataset.cap === 'both') return ids.has(item.dataset.refId) && ids.has(item.dataset.capId);
      return ids.has(item.dataset.refId);
    };
  } else if (state.addTab === 'app') {
    action = 'add-app';
    const names = new Set(d.nodes.filter((n) => n.kind === 'application').map((n) => n.ref?.name));
    isAdded = (item) => names.has(item.dataset.refName);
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
  // 连线悬停标签里的「断开」按钮（绿线删除入口）
  const delBtn = e.target.closest?.('[data-tip-del]');
  if (delBtn) {
    const p = selectedProfile();
    const edge = p?.edges.find((x) => x.id === hoverEdgeId);
    deactivateFlows({ immediate: true });
    if (edge && p) {
      await doAction(async () => {
        await api('DELETE', `/api/profiles/${p.id}/edges/${edge.id}`);
        toast('已断开连线');
      });
    }
    return;
  }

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

  // 点击连线：绿线/红线统一 = 静音/恢复该音频流（删除走悬停「断开」按钮或 Delete 键）
  const hit = e.target.closest?.('.flow-hit');
  if (hit) {
    const g = hit.closest('.flow-g');
    const p = selectedProfile();
    const type = g?.dataset.flowType;
    const muted = g?.dataset.muted === '1';
    if (type === 'user') {
      setSelection({ kind: 'edge', id: g.dataset.edgeId });
      const edge = p?.edges.find((x) => x.id === g.dataset.edgeId);
      if (edge && p) {
        edge.muted = !edge.muted; // 乐观更新（SSE 随后校准）
        drawFlows();
        await doAction(() => api('PATCH', `/api/profiles/${p.id}/edges/${edge.id}`, { muted: edge.muted }));
        toast(edge.muted ? '已静音该音频流（连线变灰）' : '已恢复该音频流');
      }
    } else if (type === 'vsys' && p) {
      setSelection({ kind: 'sys', key: g.dataset.key });
      const node = p.nodes.find((n) => n.id === g.dataset.from);
      if (node) await toggleOriginal(node);
    } else if (type === 'live') {
      setSelection({ kind: 'sys', key: g.dataset.key });
      // 系统录音链路：静音/恢复该声卡输入（对该设备全部录音进程生效）
      const hwId = Number(g.dataset.hwId);
      await doAction(async () => {
        const res = await api('POST', '/api/devices/control', { hwId, scope: 'input', mute: !muted });
        const entry = (state.physical.inputs || []).find((x) => x.hwId === hwId);
        if (entry) entry.inputMuted = !!res.mute;
        toast(res.mute ? '已静音声卡输入 — 此设备的全部录音静音' : '已恢复声卡输入');
        drawFlows(); // 即时反馈；SSE ambient 随后校准
      });
    }
    deactivateFlows({ immediate: true });
    return;
  }

  // 节点选中（点击卡片非交互区）；点击画布空白/其他区域取消选中
  const card = e.target.closest?.('.card, .pnode');
  if (card && !e.target.closest('button, input, select, [data-action], .port')) {
    setSelection({ kind: 'node', id: card.dataset.node });
    return;
  }
  if (!card && !e.target.closest?.('.flow-hit, .port, [data-action], #topbar, .popover, .modal, .fab, #flow-tip')) {
    setSelection(null);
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
      const laneY = (lane) => 36 + p.nodes.filter((n) => (n.x ?? -1) >= lane && (n.x ?? -1) < lane + 240).length * 172;
      if (cap === 'in') {
        await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'input', device: { id: el.dataset.refId, name: el.dataset.refName }, pinned: true, x: 36, y: laneY(36) });
        toast(`已添加输入设备 <code>${esc(el.dataset.refName)}</code>`);
      } else if (cap === 'both') {
        // 双向设备拆分：输出（播放）+ 输入（采集）两个节点
        const out = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'device', device: { id: el.dataset.refId, name: el.dataset.refName }, pinned: true, x: 780, y: laneY(780) });
        const inp = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'input', device: { id: el.dataset.capId, name: el.dataset.capName }, pinned: true, x: 36, y: laneY(36) });
        toast(`已添加双向设备 <code>${esc(el.dataset.refName.replace(/ \((Input|Output)\)$/, ''))}</code>（输出 + 输入 两个节点）`);
        await refreshProfiles();
        await autoWire(p.id, out);
        await autoWire(p.id, inp);
        markPopoverAdded();
        return;
      } else {
        const node = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'device', device: { id: el.dataset.refId, name: el.dataset.refName }, pinned: true, x: 780, y: laneY(780) });
        toast(`已添加输出设备 <code>${esc(el.dataset.refName)}</code>`);
        await refreshProfiles();
        await autoWire(p.id, node);
        markPopoverAdded();
        return;
      }
      await refreshProfiles();
      markPopoverAdded();
    });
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
    });
    markPopoverAdded();
    return;
  }
  if (action === 'add-plugin') {
    closePopover();
    await doAction(async () => {
      const idx = p.nodes.filter((n) => n.type === 'processor').length;
      const spec = { kind: el.dataset.kind, pinned: true, x: 390, y: 36 + (idx % 3) * 210 };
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

  if (action === 'toggle-active') {
    await doAction(async () => {
      await api('PATCH', `/api/profiles/${p.id}`, { active: el.checked });
      toast(el.checked ? `「${esc(p.name)}」已生效（全局唯一）` : `「${esc(p.name)}」已停止生效`);
    });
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
      toast(`已移除 ${esc(nodeLabel(node))}（相关连线一并删除，本会话不再自动加载）`);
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
  if (action === 'orig') {
    // 应用节点上层：原输出 on/off（muteOriginal 翻转；与 taps 静音互不关联）
    const node = p.nodes.find((n) => n.id === el.dataset.node);
    if (node) {
      node.ref.muteOriginal = !(node.ref.muteOriginal === true); // 乐观更新
      render();
      await doAction(() => api('PATCH', `/api/profiles/${p.id}/nodes/${node.id}`, { muteOriginal: node.ref.muteOriginal }));
    }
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

/** 红色系统连线 / 上层开关：切换原输出（muteOriginal）。与 taps 静音互不关联。 */
async function toggleOriginal(node) {
  const p = selectedProfile();
  if (!p || node.kind !== 'application') return;
  const off = node.ref.muteOriginal === true;
  await doAction(async () => {
    await api('PATCH', `/api/profiles/${p.id}/nodes/${node.id}`, { muteOriginal: off ? false : true });
    toast(off
      ? `已开启 <code>${esc(node.ref.name)}</code> 原输出（端口与红色连线恢复）`
      : `已关闭 <code>${esc(node.ref.name)}</code> 原输出（应用自身播放静音）`);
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
  if (el.dataset.action === 'mixgain') {
    // 混音器输入音量：即时标签 + 去抖写入
    const row = el.closest('.mix-gain-row');
    const val = row && row.querySelector('.mg-v');
    if (val) val.textContent = el.value + '%';
    el.style.setProperty('--fill', el.value + '%');
    clearTimeout(el._t);
    el._t = setTimeout(async () => {
      const p = selectedProfile();
      if (!p) return;
      await doAction(() => api('PATCH', `/api/profiles/${p.id}/nodes/${el.dataset.node}`, { inputGain: { port: Number(el.dataset.port), volume: Number(el.value) / 100 } }));
    }, 140);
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
  if (action === 'proc-inchannels') {
    const node = p.nodes.find((n) => n.id === el.closest('.pnode').dataset.node);
    try {
      await api('PATCH', `/api/profiles/${p.id}/nodes/${node.id}`, { inChannels: Number(el.value) });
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
    setSelection(null);
  }
  // Delete/Backspace 删除选中的节点或连线（输入框/弹层内不触发）
  if ((e.key === 'Delete' || e.key === 'Backspace') && selection) {
    const t = e.target;
    if (t && (t.matches?.('input, select, textarea') || t.isContentEditable)) return;
    if (popover) return;
    e.preventDefault();
    deleteSelection();
  }
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('[role="button"]') && !e.target.matches('button,li')) {
    e.preventDefault();
    e.target.click();
  }
});

/* profile 页签：点击切换查看、双击重命名（生效状态由「生效」开关控制） */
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
  const snap = await api('GET', '/api/profiles').catch(() => null);
  if (snap) applySnapshot(snap);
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
    applySnapshot(JSON.parse(ev.data));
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
  // 音频系统事件：应用播放/录音状态、设备/默认设备变化 —— 单一刷新入口（节流 500ms）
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

/* ---------------- 音频系统事件 → 单一刷新（节流 500ms） ---------------- */

let ambientTimer = null;
function onAmbientChange() {
  if (ambientTimer) return;
  ambientTimer = setTimeout(async () => {
    ambientTimer = null;
    await Promise.all([
      api('GET', '/api/physical?refresh=1').then((x) => { state.physical = x; }).catch(() => {}),
      api('GET', '/api/system-audio').then((x) => { state.sysAudio = x; }).catch(() => {}),
    ]);
    renderTopbar();
    renderHwLine();
    render(); // 自动节点由服务端 AutoLife 增删，profiles SSE 会带新图；这里刷新依赖 physical/apps 的红连线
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
