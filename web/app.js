/* wavway web GUI v2 — canvas-style audio routing, vanilla JS, no build step.
 *
 * 信息架构：侧栏（设备）→ 主区（设备头 + 三列路由画布）
 *   源（左） —贝塞尔连线→ 混音枢纽（中） —连线→ 输出/监听（右）
 * 连线随实时电平流动（SSE levels + rAF 平滑），模板化空状态，渐进披露高级映射。
 */

const state = {
  devices: [],
  physical: { inputs: [], outputs: [] },
  apps: [],
  selectedId: null,
  connected: false,
  hardware: null,
  sysAudio: null,
  recording: null, // { deviceId, ms, local }
  levels: {},
  addTab: 'application',
};
const advOpen = new Set(); // source ids with expanded channel mapping drawer

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

/* surface runtime errors to the console */
window.addEventListener('error', (e) => console.error('wavway UI error:', e.message, e.filename, e.lineno));
window.addEventListener('unhandledrejection', (e) => console.error('wavway UI rejection:', e.reason));
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pct = (v) => Math.round(v * 100);
/** Linear-in-dB meter position: -60 dBFS → 0%, 0 dBFS → 100% (matches the -60/0 scale labels). */
const pctDb = (v) => {
  if (!(v > 0.0001)) return 0;
  return Math.max(0, Math.min(100, ((20 * Math.log10(v) + 60) / 60) * 100));
};
const tiny = (icon, n = 12) => icon.replace('width="15"', `width="${n}"`).replace('height="15"', `height="${n}"`);

/* ---------------- icons (inline SVG, 16px grid) ---------------- */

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
  monitor: I('<path d="M3 13l3-3 4 6 5-9 3 6h3"/>'),
  search: I('<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/>'),
  check: I('<path d="M4.5 12.5l5 5L19.5 7"/>'),
  warn: I('<path d="M12 4L2.8 19.5h18.4L12 4z"/><path d="M12 10.2v4.3"/><path d="M12 17.4h.01" stroke-width="2.6"/>'),
  x: I('<path d="M5.5 5.5l13 13M18.5 5.5l-13 13"/>'),
  chev: I('<path d="M9 5.5l6.5 6.5L9 18.5"/>'),
  globe: I('<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.5 2.3 3.8 5.2 3.8 8.5S14.5 18.2 12 20.5c-2.5-2.3-3.8-5.2-3.8-8.5S9.5 5.8 12 3.5z"/>'),
  cast: I('<path d="M4 8V6a1.5 1.5 0 0 1 1.5-1.5h13A1.5 1.5 0 0 1 20 6v8a1.5 1.5 0 0 1-1.5 1.5H13"/><path d="M4 12v4a1.5 1.5 0 0 0 1.5 1.5"/><circle cx="7" cy="17.5" r="1.3" fill="currentColor" stroke="none"/><path d="M9.5 17.5h4"/>'),
  flow: I('<circle cx="5.5" cy="12" r="2.3"/><circle cx="18.5" cy="5.5" r="2.3"/><circle cx="18.5" cy="18.5" r="2.3"/><path d="M7.8 12h4.4c1.5 0 1.7-6.5 4-6.5M7.8 12h4.4c1.5 0 1.7 6.5 4 6.5"/>'),
};

const kindMeta = {
  input: { icon: ICON.mic, label: '输入设备', cls: 'kind-input' },
  application: { icon: ICON.app, label: '应用程序', cls: 'kind-application' },
  'virtual-device': { icon: ICON.wave, label: '虚拟设备', cls: 'kind-virtual-device' },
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
      if (opener && opener.isConnected) opener.focus(); // return focus to the trigger
      resolve(v);
    };
    layer.onclick = (e) => {
      const b = e.target.closest('[data-m]');
      if (b) return done(b.dataset.m === 'ok');
      if (e.target === layer) done(false);
    };
    // focus trap + keyboard (Enter activates the focused button natively; Escape cancels)
    layer.onkeydown = (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); done(false); }
      if (e.key === 'Tab') {
        const focusables = [...layer.querySelectorAll('[data-m]')];
        const i = focusables.indexOf(document.activeElement);
        e.preventDefault();
        focusables[(i + (e.shiftKey ? -1 : 1) + focusables.length) % focusables.length].focus();
      }
    };
    $('[data-m="cancel"]', layer).focus(); // destructive action: default to the safe choice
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
  const [devices, physical, apps, hardware, sysAudio, recs] = await Promise.all([
    api('GET', '/api/devices'),
    api('GET', '/api/physical'),
    api('GET', '/api/apps'),
    api('GET', '/api/hardware').catch(() => null),
    api('GET', '/api/system-audio').catch(() => null),
    api('GET', '/api/record/status').catch(() => []),
  ]);
  state.devices = devices;
  state.physical = physical;
  state.apps = apps;
  state.hardware = hardware;
  state.sysAudio = sysAudio;
  const rec = (recs || [])[0];
  state.recording = rec ? { deviceId: rec.deviceId, ms: rec.ms || 0, local: false } : null;
  ensureSelection();
}

function ensureSelection() {
  if (!state.devices.some((d) => d.id === state.selectedId)) state.selectedId = state.devices[0]?.id ?? null;
}
const selectedDevice = () => state.devices.find((d) => d.id === state.selectedId) || null;

/* ---------------- render ---------------- */

let pendingRender = false;
let renaming = false; // rename input active — defer re-render until commit
let interactingUntil = 0; // user is dragging a slider — defer re-render until it settles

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
  afterRender(); // sync pass (accurate: gBCR forces layout) — works even when rAF is suspended
  requestAnimationFrame(afterRender); // refine once the compositor is active
}

function afterRender() {
  drawFlows();
  bindMeterDom();
  bindCanvasScroll();
  if (popover) { const a = $(popover.selector); if (a) positionPopover(a, popover.el); } // canvas reflowed under the popover
}

/** Sticky hub moves on scroll — redraw connections on a throttled rAF. */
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
  const ul = $('#device-list');
  ul.innerHTML = state.devices
    .map(
      (d) => `
    <div role="listitem"><button data-id="${d.id}" class="dev-row ${d.id === state.selectedId ? 'selected' : ''} ${d.enabled ? '' : 'off'}" aria-current="${d.id === state.selectedId ? 'true' : 'false'}" aria-label="选择设备 ${esc(d.name)}">
      <span class="dot ${d.enabled ? 'on' : ''}" title="${d.enabled ? '已启用' : '已停用'}"></span>
      <span class="name">${esc(d.name)}</span>
      <span class="mini-meter" aria-hidden="true"><i data-mini="${d.id}"></i></span>
      <span class="meta">${d.channels}ch</span>
    </button></div>`
    )
    .join('');
  $('#conn-dot').className = `dot ${state.connected ? 'on' : 'err'}`;
  $('#conn-text').innerHTML = state.connected ? '<b>daemon</b> 已连接' : 'daemon 离线';
  renderHwLine();
}

function renderHwLine() {
  const hw = state.hardware;
  const dot = $('#hw-dot'), text = $('#hw-text');
  if (!hw || !hw.available) {
    dot.className = 'dot';
    text.innerHTML = '硬件不可用<span style="color:var(--text-3)">（模拟模式）</span>';
  } else if (hw.mode === 'core') {
    dot.className = 'dot on';
    text.innerHTML = `<b>实时核</b> 运行中 · ${hw.captures?.length || 0} 采集 / ${hw.players?.length || 0} 播放`;
  } else if (hw.started) {
    dot.className = 'dot warn';
    text.innerHTML = `子进程模式 · ${hw.captures?.length || 0} 采集 / ${hw.players?.length || 0} 播放`;
  } else {
    dot.className = 'dot warn';
    text.innerHTML = '硬件待机';
  }
}

function renderMain() {
  const main = $('#main');
  const d = selectedDevice();
  if (!d) { main.innerHTML = emptyStateHtml(); return; }
  main.innerHTML = `
    <div class="dev-header">
      ${deviceHeaderHtml(d)}
    </div>
    <div id="canvas-scroll">
      <div id="canvas" ${d.enabled ? '' : 'class="device-off"'}>
        <svg class="flow-svg" id="flow-svg" aria-hidden="true"></svg>
        <div class="canvas-col" id="col-sources">
          <div class="col-head">
            <span class="col-title">${ICON.mic} 源 <span class="col-count">${d.sources.length}</span></span>
            <span class="col-hint">混入本设备的音频</span>
          </div>
          ${d.sources.map((s) => sourceCardHtml(d, s)).join('')}
          <button class="add-card" data-action="open-add-source">${ICON.plus}<span>添加源 — 麦克风 / 应用 / 设备</span></button>
        </div>
        <div class="canvas-col" id="col-hub">
          <div class="col-head"><span class="col-title">${ICON.flow} 混音</span></div>
          ${hubCardHtml(d)}
        </div>
        <div class="canvas-col" id="col-outputs">
          <div class="col-head">
            <span class="col-title">${ICON.speaker} 输出与监听 <span class="col-count">${d.outputs.length + (d.monitor.deviceId ? 1 : 0)}</span></span>
            <span class="col-hint">混音发送到物理设备</span>
          </div>
          ${d.outputs.map((o) => outputCardHtml(o)).join('')}
          ${monitorCardHtml(d)}
          <button class="add-card" data-action="open-add-output">${ICON.plus}<span>添加输出设备</span></button>
        </div>
      </div>
    </div>`;
}

function deviceHeaderHtml(d) {
  const chans = [1, 2, 4, 6, 8, 10, 12, 16, 24, 32, 64];
  const rec = state.recording?.deviceId === d.id;
  return `
    <div class="dev-id-block">
      <span class="dev-title" data-action="edit-name" role="button" tabindex="0" title="点击重命名">
        <span class="dev-name">${esc(d.name)}</span>${ICON.pencil.replace('<svg', '<svg class="pencil" width="13" height="13"')}
      </span>
      <span class="dev-sub">${esc(d.id)} · ${d.channels} 声道 · ${d.sources.length} 源 · ${d.outputs.length} 输出</span>
    </div>
    ${d.enabled ? '' : '<span class="badge off">已停用</span>'}
    <div class="master-meter" role="meter" aria-label="设备主电平" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" data-master-meter="${d.id}">
      <div class="mm-track mm-dual"><span class="dm"><i data-meter="hdr-${d.id}-L"></i><span class="peak" data-peak="hdr-${d.id}-L"></span></span><span class="dm"><i data-meter="hdr-${d.id}-R"></i><span class="peak" data-peak="hdr-${d.id}-R"></span></span></div>
      <div class="mm-label"><span>-60</span><b data-dbl="hdr-${d.id}">-∞ dB</b><span>0</span></div>
    </div>
    <div class="spacer"></div>
    <label class="btn sm" style="gap:5px" title="虚拟设备声道数">声道
      <select data-action="channels" style="padding:2px 4px;font-size:11.5px">
        ${chans.map((n) => `<option value="${n}" ${n === d.channels ? 'selected' : ''}>${n}</option>`).join('')}
      </select>
    </label>
    <button class="btn" data-action="tone" title="向混音注入 1.5 秒 440Hz 测试音，验证整条链路">${ICON.tone} 测试音</button>
    <button class="btn rec ${rec ? 'toggled' : ''}" data-action="rec" title="把设备混音录制为 WAV 文件">
      ${rec ? `${ICON.stop}<span class="rec-time" data-rec-time>${recTimeText()}</span>` : `${ICON.rec} 录音`}
    </button>
    <label class="switch" title="${d.enabled ? '停用设备' : '启用设备'}" aria-label="${d.enabled ? '停用设备' : '启用设备'}">
      <input type="checkbox" data-action="toggle-enabled" ${d.enabled ? 'checked' : ''} /><i></i>
    </label>
    <button class="btn icon danger" data-action="delete-device" aria-label="删除设备" title="删除设备">${ICON.trash}</button>`;
}

function sourceCardHtml(d, s) {
  const meta = kindMeta[s.kind] || kindMeta.input;
  const chanPills = Array.from({ length: s.channels }, (_, c) => {
    const mapped = s.channelMap ? s.channelMap[c] : c < d.channels ? c : -1;
    return `
      <span class="chan-pill">
        <b>${c + 1}</b>→
        <select class="sel" data-action="map" data-src="${s.id}" data-chan="${c}" aria-label="源声道 ${c + 1} 映射到设备声道">
          <option value="-1" ${mapped === -1 ? 'selected' : ''}>断开</option>
          ${Array.from({ length: d.channels }, (_, dc) => `<option value="${dc}" ${mapped === dc ? 'selected' : ''}>设备 ${dc + 1}</option>`).join('')}
        </select>
      </span>`;
  }).join('');

  const app = s.kind === 'application';
  const appLive = app && state.apps.some((a) => a.name === s.ref.name && (a.pid || a.audioActive));
  return `
  <div class="card ${meta.cls} ${s.muted ? 'muted' : ''}" data-flow="src-${s.id}" data-src="${s.id}">
    <div class="card-head">
      <span class="card-icon">${meta.icon}</span>
      <div style="flex:1;min-width:0">
        <div class="card-name" title="${esc(s.ref.name)}">${esc(s.ref.name)}</div>
        <div style="display:flex;gap:8px;align-items:center">
          <span class="card-kind">${meta.label}</span>
          ${appLive ? '<span class="card-app-badge">运行中</span>' : ''}
          ${app && s.ref.pid ? `<span class="card-kind mono">pid ${s.ref.pid}</span>` : ''}
        </div>
      </div>
      <button class="btn icon danger ghost" data-action="rm-source" data-src="${s.id}" aria-label="移除源" title="移除源">${ICON.x}</button>
    </div>
    <div class="card-controls">
      <div class="vol">
        <input type="range" min="0" max="100" value="${pct(s.volume)}" data-action="vol" data-src="${s.id}"
          style="--fill:${pct(s.volume)}%" ${s.muted ? 'disabled' : ''} aria-label="${esc(s.ref.name)} 音量" />
        <span class="vol-val">${pct(s.volume)}%</span>
      </div>
      <button class="btn sm ${s.muted ? 'toggled' : ''}" data-action="mute" data-src="${s.id}" title="静音该源">${s.muted ? '已静音' : '静音'}</button>
    </div>
    <div class="card-controls" style="flex-wrap:wrap">
      <button class="btn sm ghost ${s.passThru ? 'toggled' : ''}" data-action="passthru" data-src="${s.id}"
        title="开启后该源同时发送到右侧输出设备；关闭则只进入虚拟设备（供其他应用读取）">${s.passThru ? tiny(ICON.check, 11) + ' ' : ''}发送到输出</button>
      <button class="btn sm ghost ${s.mono ? 'toggled' : ''}" data-action="mono" data-src="${s.id}"
        title="所有声道混合为相同的单声道">${s.mono ? tiny(ICON.check, 11) + ' ' : ''}单声道</button>
      ${app ? `<button class="btn sm ghost ${s.ref.muteOriginal !== false ? 'toggled' : ''}" data-action="mute-src" data-src="${s.id}"
        title="捕获时静音原应用的播放，避免原声与路由声叠加">${s.ref.muteOriginal !== false ? tiny(ICON.check, 11) + ' ' : ''}原应用静音</button>` : ''}
      <button class="adv-toggle ${advOpen.has(s.id) ? 'open' : ''}" data-action="adv" data-src="${s.id}">
        ${ICON.chev.replace('<svg', '<svg class="chev" width="11" height="11"')} 声道映射
      </button>
    </div>
    <div class="adv-body ${advOpen.has(s.id) ? 'open' : ''}">
      <div class="hint" style="margin-bottom:6px">源声道 → 设备声道（“断开”= 不混入）</div>
      <div class="chan-row" style="max-height:96px;overflow-y:auto">${chanPills}</div>
    </div>
    <div class="card-meter"><i data-meter="src-${s.id}"></i><span class="peak" data-peak="src-${s.id}"></span></div>
  </div>`;
}

function hubCardHtml(d) {
  const nOut = d.outputs.length + (d.monitor.deviceId ? 1 : 0);
  const anyPass = d.sources.some((s) => s.passThru);
  let note;
  if (!d.sources.length) note = '先添加源，这里会实时显示混音电平。';
  else if (nOut && !anyPass) note = tiny(ICON.warn, 11) + ' 所有源都未开启「发送到输出」——输出将静音。';
  else if (!nOut) note = '混音已在虚拟设备中可用，其他应用可选择它作为输入。';
  else note = `${d.sources.length} 路源 → ${d.channels} 声道混音，正在发送到输出。`;
  const chips = Array.from({ length: d.channels }, (_, c) =>
    `<span class="hub-chip" data-chip="${c}">D${c + 1}</span>`);
  return `
  <div class="hub-card">
    <div class="hub-top">
      <span class="hub-icon">${ICON.wave}</span>
      <div style="flex:1;min-width:0">
        <div class="hub-title">${esc(d.name)}</div>
        <div class="hub-sub">${d.channels} 声道 · 48 kHz</div>
      </div>
    </div>
    <div class="hub-chips" title="设备声道">${chips.slice(0, 16).join('')}${d.channels > 16 ? `<span class="hub-chip" title="其余 ${d.channels - 16} 个声道">+${d.channels - 16}</span>` : ''}</div>
    <div class="hub-meter-wrap">
      <div class="card-meter dual">
        <span class="dm"><i data-meter="dev-${d.id}-L"></i><span class="peak" data-peak="dev-${d.id}-L"></span></span>
        <span class="dm"><i data-meter="dev-${d.id}-R"></i><span class="peak" data-peak="dev-${d.id}-R"></span></span>
      </div>
      <div class="mm-label" style="font-size:10.5px;color:var(--text-3);font-family:var(--mono);display:flex;justify-content:space-between;margin-top:3px">
        <span>主电平 L/R</span><b data-dbl="dev-${d.id}" style="color:var(--text-2);font-weight:500">-∞ dB</b>
      </div>
    </div>
    <div class="hub-note ${nOut && !anyPass && d.sources.length ? 'warn' : ''}">${note}</div>
  </div>`;
}

function outputCardHtml(o) {
  return `
  <div class="card out ${o.muted ? 'muted' : ''}" data-flow="out-${o.id}" data-out="${o.id}">
    <div class="card-head">
      <span class="card-icon">${ICON.speaker}</span>
      <div style="flex:1;min-width:0">
        <div class="card-name" title="${esc(o.ref.name)}">${esc(o.ref.name)}</div>
        <span class="card-kind">输出设备</span>
      </div>
      <button class="btn icon danger ghost" data-action="rm-output" data-out="${o.id}" aria-label="移除输出" title="移除输出">${ICON.x}</button>
    </div>
    <div class="card-controls">
      <div class="vol">
        <input type="range" min="0" max="100" value="${pct(o.volume)}" data-action="out-vol" data-out="${o.id}"
          style="--fill:${pct(o.volume)}%" ${o.muted ? 'disabled' : ''} aria-label="${esc(o.ref.name)} 输出音量" />
        <span class="vol-val">${pct(o.volume)}%</span>
      </div>
      <button class="btn sm ${o.muted ? 'toggled' : ''}" data-action="out-mute" data-out="${o.id}">${o.muted ? '已静音' : '静音'}</button>
    </div>
    <div class="card-meter dual" title="按输出音量折算的混音母线电平（估算）">
      <span class="dm"><i data-meter="out-${o.id}-L"></i><span class="peak" data-peak="out-${o.id}-L"></span></span>
      <span class="dm"><i data-meter="out-${o.id}-R"></i><span class="peak" data-peak="out-${o.id}-R"></span></span>
    </div>
    <div class="mm-label" style="font-size:10.5px;color:var(--text-3);font-family:var(--mono);display:flex;justify-content:space-between;margin-top:3px">
      <span>输出 L/R</span><b data-dbl="out-${o.id}" style="color:var(--text-2);font-weight:500">-∞ dB</b>
    </div>
  </div>`;
}

function monitorCardHtml(d) {
  const m = d.monitor;
  if (!m.deviceId) {
    return `
    <div class="card mon" data-flow="mon" data-monitor>
      <div class="card-head">
        <span class="card-icon">${ICON.headphones}</span>
        <div style="flex:1;min-width:0">
          <div class="card-name">监听</div>
          <span class="card-kind">耳机实时监听混音</span>
        </div>
      </div>
      <div class="card-controls">
        <button class="btn" style="flex:1" data-action="open-mon-dev" aria-haspopup="dialog">${ICON.headphones} 选择监听设备…</button>
      </div>
    </div>`;
  }
  const target = state.physical.outputs.find((p) => p.id === m.deviceId);
  return `
  <div class="card mon ${m.muted ? 'muted' : ''}" data-flow="mon" data-monitor>
    <div class="card-head">
      <span class="card-icon">${ICON.headphones}</span>
      <div style="flex:1;min-width:0">
        <div class="card-name" title="${esc(target?.name || m.deviceId)}">${esc(target?.name || m.deviceId)}</div>
        <span class="card-kind">监听</span>
      </div>
      <button class="btn icon danger ghost" data-action="mon-off" aria-label="关闭监听" title="关闭监听">${ICON.x}</button>
    </div>
    <div class="card-controls">
      <div class="vol">
        <input type="range" min="0" max="100" value="${pct(m.volume)}" data-action="mon-vol"
          style="--fill:${pct(m.volume)}%" ${m.muted ? 'disabled' : ''} aria-label="监听音量" />
        <span class="vol-val">${pct(m.volume)}%</span>
      </div>
      <button class="btn sm ${m.muted ? 'toggled' : ''}" data-action="mon-mute">${m.muted ? '已静音' : '静音'}</button>
    </div>
    <div class="card-meter dual">
      <span class="dm"><i data-meter="mon-L"></i><span class="peak" data-peak="mon-L"></span></span>
      <span class="dm"><i data-meter="mon-R"></i><span class="peak" data-peak="mon-R"></span></span>
    </div>
    <div class="mm-label" style="font-size:10.5px;color:var(--text-3);font-family:var(--mono);display:flex;justify-content:space-between;margin-top:3px">
      <span>监听 L/R</span><b data-dbl="mon" style="color:var(--text-2);font-weight:500">-∞ dB</b>
    </div>
  </div>`;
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
    <div class="big">创建你的第一个虚拟设备</div>
    <div class="sub">从模板开始——选择一个常见场景，wavway 会帮你接好线；<br/>也可以先建空白设备，再到画布上自由添加源与输出。</div>
    <div class="template-grid">
      ${tpl('podcast', ICON.mic, 'var(--kind-input)', '播客混录', '麦克风 + 应用声音混成一路，边监听边录音。', '麦克风 + 应用 → 混音 → 监听')}
      ${tpl('app', ICON.app, 'var(--kind-app)', '录制应用音频', '只捕获某个应用（如音乐/浏览器）的声音，不惊动其他应用。', '应用 → 混音 → 录音')}
      ${tpl('sys', ICON.globe, 'var(--kind-output)', '捕获全部系统音频', '把整个系统的声音引到 wavway（需要 BlackHole）。', '系统输出 → 混音 → 录音')}
      ${tpl('blank', ICON.plus, 'var(--text-2)', '空白设备', '从零开始，自由添加源、输出与声道映射。', '空画布')}
    </div>
    <div class="hint" style="margin-top:22px">等价的 CLI：<code class="mono">wavway device create "My Mix"</code></div>
  </div>`;
}

async function applyTemplate(id) {
  await doAction(async () => {
    if (id === 'blank') {
      const d = await api('POST', '/api/devices', { name: `设备 ${state.devices.length + 1}`, channels: 2 });
      state.selectedId = d.id;
      toast('已创建空白设备，添加源开始混音');
      return;
    }
    if (id === 'podcast') {
      const d = await api('POST', '/api/devices', { name: '播客混录', channels: 2 });
      state.selectedId = d.id;
      const mic = state.physical.inputs.find((p) => !p.virtual) || state.physical.inputs[0];
      const spk = state.physical.outputs.find((p) => !p.virtual) || state.physical.outputs[0];
      if (mic) await api('POST', `/api/devices/${d.id}/sources`, { kind: 'input', device: { id: mic.id, name: mic.name }, volume: 0.85 });
      if (spk) await api('PUT', `/api/devices/${d.id}/monitor`, { deviceId: spk.id, volume: 0.9 });
      toast(mic
        ? '模板就绪：麦克风已接入，监听已打开，点 ● 录音即可开始'
        : '设备已创建——未检测到物理输入设备，请手动添加源');
      return;
    }
    if (id === 'app') {
      const d = await api('POST', '/api/devices', { name: '应用录音', channels: 2 });
      state.selectedId = d.id;
      state.addTab = 'application';
      toast('设备已创建——点击要捕获的应用即可加入');
      render();
      await openAddPopover('[data-action="open-add-source"]');
      return;
    }
    if (id === 'sys') {
      const d = await api('POST', '/api/devices', { name: '系统音频', channels: 2 });
      state.selectedId = d.id;
      try {
        await api('POST', '/api/system-audio', { action: 'on', deviceId: d.id });
        toast('系统音频已接入：系统输出已切换到环回设备，原输出保留在输出列');
      } catch (err) {
        toast(`设备已创建，但系统音频不可用：${esc(err.message)}`, { err: true });
      }
      return;
    }
  });
}

/* ---------------- popover ---------------- */

let popover = null; // { el, kind, selector, opener }

async function openAddPopover(selector, tab) {
  const anchor = $(selector);
  if (!anchor) return;
  if (tab) state.addTab = tab;
  const kind = selector.includes('output') ? 'output' : selector.includes('new-device') ? 'new' : selector.includes('mon-dev') ? 'mon' : 'source';
  closePopover();
  const layer = $('#popover-layer');
  layer.setAttribute('aria-hidden', 'false');
  const el = document.createElement('div');
  el.className = 'popover';
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', kind === 'output' ? '添加输出设备' : kind === 'new' ? '新建虚拟设备' : kind === 'mon' ? '选择监听设备' : '添加源');
  layer.appendChild(el);
  popover = { el, kind, selector, opener: document.activeElement };
  renderPopover();
  positionPopover(anchor, el);
  anchor.setAttribute('aria-expanded', 'true');
  // focus management: search box for source/output, first item otherwise
  const search = $('.pop-search', el);
  const firstItem = $('.pop-item', el);
  if (search) search.focus();
  else if (firstItem) firstItem.focus();
  // Tab trap (runtime-queried focusables) + ↑/↓ list navigation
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
  const w = Math.min(380, window.innerWidth - 24);
  let x = Math.min(Math.max(12, r.left), window.innerWidth - w - 12);
  el.style.left = x + 'px';
  el.style.width = w + 'px';
  el.style.top = '0px';
  const ph = el.offsetHeight;
  const below = r.bottom + 8;
  const above = r.top - 8 - ph;
  el.style.top = Math.max(10, below + ph < window.innerHeight - 10 ? below : Math.max(above, 10)) + 'px';
}

let popSearch = '';
function renderPopover() {
  if (!popover) return;
  const { el, kind } = popover;
  if (kind === 'new') {
    el.innerHTML = `
      <div class="pop-head"><div class="pop-title">${ICON.plus} 新建虚拟设备</div></div>
      <div class="pop-body">${newDeviceItemsHtml()}</div>`;
    return;
  }
  if (kind === 'output' || kind === 'mon') {
    const label = kind === 'mon' ? '选择监听设备' : '添加输出设备';
    const action = kind === 'mon' ? 'mon-set' : 'add-output';
    const items = state.physical.outputs
      .filter((p) => p.name.toLowerCase().includes(popSearch.toLowerCase()))
      .map((p) => popoverItem(ICON.speaker, p.name, p.virtual ? '虚拟环回' : p.default ? '系统默认' : '', { 'data-action': action, 'data-ref-id': esc(p.id), 'data-ref-name': esc(p.name) }));
    el.innerHTML = `
      <div class="pop-head">
        <div class="pop-title">${ICON.speaker} ${label} <span style="color:var(--text-3);font-weight:400">— 混音将发送到这里</span></div>
        <input class="pop-search" type="search" placeholder="搜索设备…" value="${esc(popSearch)}" aria-label="搜索设备" />
      </div>
      <div class="pop-body">${items.join('') || '<div class="pop-empty">没有匹配的输出设备</div>'}</div>`;
    bindPopoverSearch();
    if (kind === 'output') markPopoverAdded();
    return;
  }
  // source popover — search input lives in the head, only the body re-renders on keystrokes
  const tabs = [
    ['application', `${ICON.app} 应用`],
    ['input', `${ICON.mic} 输入设备`],
    ['virtual-device', `${ICON.wave} 虚拟设备`],
  ];
  el.innerHTML = `
    <div class="pop-head">
      <div class="pop-title">${ICON.plus} 添加源 <span style="color:var(--text-3);font-weight:400">— 点击可连续添加多个</span></div>
      <input class="pop-search" type="search" placeholder="搜索…" value="${esc(popSearch)}" aria-label="搜索源" />
      <div class="seg" style="margin-top:9px" role="tablist" aria-label="源类型">
        ${tabs.map(([id, label]) => `<button role="tab" aria-selected="${state.addTab === id}" tabindex="${state.addTab === id ? '0' : '-1'}" class="${state.addTab === id ? 'active' : ''}" data-action="add-tab" data-tab="${id}">${label}</button>`).join('')}
      </div>
    </div>
    <div class="pop-body">${sourceBodyHtml()}</div>`;
  bindPopoverSearch();
  bindSegArrows();
  markPopoverAdded();
}

/** Re-render only the item list / tab highlight — keeps search focus intact. */
function refreshPopoverBody() {
  if (!popover) return;
  const body = $('.pop-body', popover.el);
  if (!body) return;
  if (popover.kind === 'output' || popover.kind === 'mon') {
    const action = popover.kind === 'mon' ? 'mon-set' : 'add-output';
    const items = state.physical.outputs
      .filter((p) => p.name.toLowerCase().includes(popSearch.toLowerCase()))
      .map((p) => popoverItem(ICON.speaker, p.name, p.virtual ? '虚拟环回' : p.default ? '系统默认' : '', { 'data-action': action, 'data-ref-id': esc(p.id), 'data-ref-name': esc(p.name) }));
    body.innerHTML = items.join('') || '<div class="pop-empty">没有匹配的输出设备</div>';
  } else {
    body.innerHTML = sourceBodyHtml();
  }
  $$('.seg button', popover.el).forEach((b) => {
    const active = b.dataset.tab === state.addTab;
    b.classList.toggle('active', active);
    b.setAttribute('aria-selected', active);
    b.tabIndex = active ? 0 : -1; // roving tabindex
  });
  markPopoverAdded();
}

function newDeviceItemsHtml() {
  const meta = {
    blank: [ICON.plus, '空白设备', '从零开始自由配置'],
    podcast: [ICON.mic, '播客混录', '麦克风+应用，开箱即录'],
    app: [ICON.app, '应用录音', '只捕获单个应用'],
    sys: [ICON.globe, '系统音频', '全部系统声音'],
  };
  return ['blank', 'podcast', 'app', 'sys']
    .map((t) => {
      const m = meta[t];
      return `<div class="pop-item" data-action="template" data-t="${t}" role="button" tabindex="0"><span class="pi-icon">${m[0]}</span><span class="pi-name"><b>${m[1]}</b><div class="pi-meta">${m[2]}</div></span><span class="pi-add">${ICON.chev}</span></div>`;
    })
    .join('');
}

function sourceBodyHtml() {
  let items = [];
  let note = '';
  const d = selectedDevice();
  const q = popSearch.toLowerCase();
  if (state.addTab === 'input') {
    items = state.physical.inputs
      .filter((p) => p.name.toLowerCase().includes(q))
      .map((p) => popoverItem(ICON.mic, p.name, p.virtual ? '虚拟环回' : '', { 'data-action': 'add-source', 'data-kind': 'input', 'data-ref-id': esc(p.id), 'data-ref-name': esc(p.name) }));
  } else if (state.addTab === 'virtual-device') {
    const others = state.devices.filter((x) => x.id !== d?.id && x.name.toLowerCase().includes(q));
    items = others.map((o) => popoverItem(ICON.wave, o.name, `${o.channels} 声道`, { 'data-action': 'add-source', 'data-kind': 'virtual-device', 'data-ref-id': esc(o.id), 'data-ref-name': esc(o.name) }));
    if (!others.length) return '<div class="pop-empty">暂无其他虚拟设备可用作源</div>';
  } else {
    const sys = state.sysAudio || {};
    note = `
      <div class="pop-note">
        <b>${ICON.globe.replace('<svg', '<svg width="13" height="13" style="vertical-align:-2px"')} 只捕获选中的应用</b> —— 无需改变系统输出。
        想抓取全部系统声音？<b data-action="sysaudio" role="button" tabindex="0" style="cursor:pointer;border-bottom:1px dashed var(--accent)">${sys.active ? '系统音频捕获中 · 点击关闭' : '启用系统音频捕获'}</b>
        ${sys.active && sys.previousOutput ? `<br/>已切换系统输出：${esc(sys.previousOutput.name)}` : ''}
        ${!sys.supported ? '<br/><span style="color:var(--text-3)">（需要带硬件的 daemon + BlackHole）</span>' : ''}
      </div>`;
    const apps = [...state.apps]
      .sort((a, b) => (b.audioActive ? 1 : 0) - (a.audioActive ? 1 : 0) || (b.pid ? 1 : 0) - (a.pid ? 1 : 0) || a.name.localeCompare(b.name))
      .filter((a) => a.name.toLowerCase().includes(q));
    items = apps.map((a) =>
      popoverItem(ICON.app, a.name,
        a.audioActive ? '<span class="pi-live">正在发声</span>' : a.pid ? `pid ${a.pid}` : '未运行',
        { 'data-action': 'add-source', 'data-kind': 'application', 'data-ref-name': esc(a.name), ...(a.pid ? { 'data-ref-pid': a.pid } : {}) }));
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
    refreshPopoverBody(); // only the list re-renders; the input keeps focus + caret
  });
}

/** Arrow-key navigation between source-kind tabs. */
function bindSegArrows() {
  const seg = $('.seg', popover.el);
  if (!seg || seg._arrowBound) return;
  seg._arrowBound = true;
  seg.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    const btns = [...seg.querySelectorAll('button')];
    const i = btns.indexOf(document.activeElement);
    if (i < 0) return;
    e.preventDefault();
    const next = btns[(i + (e.key === 'ArrowRight' ? 1 : -1) + btns.length) % btns.length];
    next.focus();
    next.click();
  });
}

function markPopoverAdded() {
  if (!popover) return;
  const d = selectedDevice();
  if (!d) return;
  let added = null;
  let action = null;
  if (popover.kind === 'source') {
    added = new Set(d.sources.map((s) => `${s.kind}:${s.kind === 'virtual-device' ? s.ref.id : s.ref.name}`));
    action = 'add-source';
  } else if (popover.kind === 'output') {
    added = new Set(d.outputs.map((o) => o.ref.id));
    action = 'add-output';
  } else {
    return;
  }
  $$(`.pop-item[data-action="${action}"]`, popover.el).forEach((item) => {
    const key = action === 'add-source'
      ? `${item.dataset.kind}:${item.dataset.kind === 'virtual-device' ? item.dataset.refId : item.dataset.refName}`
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

/* ---------------- flows (SVG bezier connections) ---------------- */

const SVGNS = 'http://www.w3.org/2000/svg';
let flowEls = {}; // key -> { g, path, glow, dot, len, phase }

function drawFlows() {
  const canvas = $('#canvas');
  const svg = $('#flow-svg');
  flowEls = {};
  if (!canvas || !svg) return;
  const svgBox = svg.getBoundingClientRect();
  if (!svgBox.width && !svgBox.height) return; // hidden on narrow layouts — skip geometry work
  const base = canvas.getBoundingClientRect();
  svg.innerHTML = '';
  svg.setAttribute('width', canvas.scrollWidth);
  svg.setAttribute('height', canvas.scrollHeight);
  const hub = $('.hub-card', canvas);
  if (!hub) return;
  const hb = relRect(hub, base);
  const dev = selectedDevice();
  // anchor slots on the hub edges: evenly spread but at least 22px apart (hit zones stay distinct)
  const anchorY = (n, i) => {
    if (n <= 1) return hb.top + hb.height / 2;
    const minGap = 22;
    const span = Math.min(hb.height - 16, (n - 1) * minGap);
    const start = hb.top + (hb.height - span) / 2;
    return start + (span * i) / (n - 1);
  };
  const srcCards = $$('.card[data-flow^="src-"]', canvas);
  const outCards = $$('.card[data-flow^="out-"]', canvas);
  const monCard = $('[data-flow="mon"]', canvas);
  srcCards.forEach((el, i) => {
    const r = relRect(el, base);
    const y = anchorY(srcCards.length, i);
    const s = dev?.sources.find((x) => x.id === el.dataset.src);
    makeFlow(`src-${el.dataset.src}`, kindClass(el), r.right, r.top + r.height / 2, hb.left - 1, y, svg, s ? `${s.ref.name} → ${dev.name}` : '');
  });
  const outs = [...outCards];
  if (monCard && !$('.btn[data-action="open-mon-dev"]', monCard)) outs.push(monCard); // monitor active
  outs.forEach((el, i) => {
    const r = relRect(el, base);
    const y = anchorY(outs.length, i);
    const isMon = el.dataset.flow === 'mon';
    const o = !isMon ? dev?.outputs.find((x) => x.id === el.dataset.out) : null;
    const label = isMon ? `${dev?.name || ''} → 监听 ${$('.card-name', el)?.textContent || ''}` : o ? `${dev?.name} → ${o.ref.name}` : '';
    makeFlow(isMon ? 'mon' : `out-${el.dataset.out}`, isMon ? 'flow-mon' : 'flow-out', hb.right + 1, y, r.left, r.top + r.height / 2, svg, label);
  });
}

function kindClass(cardEl) {
  if (cardEl.classList.contains('kind-input')) return 'kind-input';
  if (cardEl.classList.contains('kind-application')) return 'kind-application';
  return 'kind-virtual-device';
}

function relRect(el, base) {
  const r = el.getBoundingClientRect();
  return { left: r.left - base.left, right: r.right - base.left, top: r.top - base.top, bottom: r.bottom - base.top, height: r.height, width: r.width };
}

function makeFlow(key, cls, x1, y1, x2, y2, svg, label) {
  const dx = Math.max(26, Math.min(72, Math.abs(x2 - x1) * 0.5));
  const dstr = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
  const g = document.createElementNS(SVGNS, 'g');
  g.classList.add('flow-g');
  g.dataset.key = key;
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
  hit.setAttribute('role', 'img');
  hit.setAttribute('aria-label', label || '信号连线');
  hit.setAttribute('aria-describedby', 'flow-tip');
  const dot = document.createElementNS(SVGNS, 'circle');
  dot.setAttribute('r', '2.6');
  dot.setAttribute('class', 'flow-dot');
  g.append(glow, path, dot, hit);
  svg.appendChild(g);
  // stable per-key phase: rebuilding the SVG (scroll/resize) must not jump the dots
  let h = 0;
  for (const ch of key) h = (h * 31 + ch.charCodeAt(0)) % 997;
  flowEls[key] = { g, path, glow, dot, len: path.getTotalLength(), phase: h / 997 };
}

/* interactive connections: hover or keyboard-focus a cable to highlight its cards and see what it carries */
function activateFlow(hitEl) {
  const g = hitEl.closest('.flow-g');
  const svg = $('#flow-svg');
  if (!svg || !g) return;
  $$('.flow-g', svg).forEach((x) => x.classList.remove('hovered'));
  g.classList.add('hovered');
  const key = g.dataset.key;
  let card = null;
  if (key.startsWith('src-')) card = $(`.card[data-src="${key.slice(4)}"]`);
  else if (key.startsWith('out-')) card = $(`.card[data-out="${key.slice(4)}"]`);
  else if (key === 'mon') card = $('[data-monitor]');
  $$('.card.highlight').forEach((c) => c.classList.remove('highlight'));
  if (card) card.classList.add('highlight');
  if (card?.matches('[data-src]')) highlightSourceCard(card, true);
  let tip = $('#flow-tip');
  if (!tip) { tip = document.createElement('div'); tip.id = 'flow-tip'; tip.className = 'flow-tip'; tip.setAttribute('role', 'tooltip'); document.body.appendChild(tip); }
  tip.textContent = g.dataset.label;
  tip.style.display = 'block';
  if (hitEl.getBoundingClientRect) {
    // keyboard focus has no mouse coords — anchor the tip to the path midpoint
    const r = hitEl.getBoundingClientRect();
    tip.style.left = Math.min(window.innerWidth - 170, r.left + r.width / 2) + 'px';
    tip.style.top = Math.max(8, r.top - 30) + 'px';
  }
}
function deactivateFlows() {
  $$('.flow-g').forEach((x) => x.classList.remove('hovered'));
  $$('.card.highlight').forEach((c) => c.classList.remove('highlight'));
  highlightSourceCard(null, false);
  const tip = $('#flow-tip');
  if (tip) tip.style.display = 'none';
}
document.addEventListener('mouseover', (e) => {
  const hit = e.target.closest?.('.flow-hit');
  if (hit) activateFlow(hit);
});
document.addEventListener('focusin', (e) => {
  const hit = e.target.closest?.('.flow-hit');
  if (hit) activateFlow(hit);
});
document.addEventListener('mousemove', (e) => {
  const tip = $('#flow-tip');
  if (tip && tip.style.display === 'block' && e.target.closest?.('.flow-hit')) {
    tip.style.left = Math.min(window.innerWidth - 170, e.clientX + 12) + 'px';
    tip.style.top = Math.max(8, e.clientY - 30) + 'px';
  }
});
document.addEventListener('mouseout', (e) => {
  if (e.target.closest?.('.flow-hit')) deactivateFlows();
});
document.addEventListener('focusout', (e) => {
  if (e.target.closest?.('.flow-hit')) deactivateFlows();
});
document.addEventListener('click', (e) => {
  const hit = e.target.closest?.('.flow-hit');
  if (hit) activateFlow(hit); // clicking a cable confirms the highlight (matches the pointer affordance)
});

/* ---------------- meters: rAF smoothing + peak hold + flow dots ---------------- */

const meterTargets = {}; // key -> target level 0..1
const meterFx = {};      // key -> { disp, peak, peakAt }
let meterDom = {};       // key -> { fill, peak, mini, db }

function computeTargets() {
  const d = selectedDevice();
  if (!d) return;
  const lv = state.levels[d.id];
  if (!lv) return;
  // sidebar minis for all devices + hub/header meters for the selected one
  for (const [devId, l] of Object.entries(state.levels)) meterTargets[`dev-${devId}`] = l.device || 0;
  meterTargets[`hdr-${d.id}`] = lv.device || 0;
  const devCh = lv.channels || [];
  meterTargets[`hdr-${d.id}-L`] = devCh[0] ?? (lv.device || 0);
  meterTargets[`hdr-${d.id}-R`] = devCh[1] ?? devCh[0] ?? (lv.device || 0);
  meterTargets[`dev-${d.id}-L`] = devCh[0] ?? (lv.device || 0);
  meterTargets[`dev-${d.id}-R`] = devCh[1] ?? devCh[0] ?? (lv.device || 0);
  for (const [sid, rms] of Object.entries(lv.sources || {})) {
    const s = d.sources.find((x) => x.id === sid);
    meterTargets[`src-${sid}`] = s?.muted ? 0 : rms || 0;
  }
  const outLv = lv.output || 0;
  const outCh = lv.outChannels || [];
  const chL = outCh[0] ?? outLv;
  const chR = outCh[1] ?? outCh[0] ?? outLv;
  for (const o of d.outputs) {
    const v = o.muted ? 0 : o.volume;
    meterTargets[`out-${o.id}`] = Math.min(1, outLv * v);
    meterTargets[`out-${o.id}-L`] = Math.min(1, chL * v);
    meterTargets[`out-${o.id}-R`] = Math.min(1, chR * v);
  }
  const m = d.monitor;
  const mv = m.deviceId && !m.muted ? m.volume : 0;
  meterTargets['mon'] = Math.min(1, outLv * mv);
  meterTargets['mon-L'] = Math.min(1, chL * mv);
  meterTargets['mon-R'] = Math.min(1, chR * mv);
}

const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
let meterTimer = null; // interval fallback: drives meters when rAF is suspended (hidden webviews)
let lastFrameTs = 0; // last rAF tick — interval stands down while rAF is alive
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
    if (performance.now() - lastFrameTs > 120) meterFrame(performance.now()); // rAF suspended
  }, 40);
  requestAnimationFrame(rafMeterLoop); // smooth 60fps path when available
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
    if (dom.db) {
      const db = fx.disp > 0.0002 ? (20 * Math.log10(fx.disp)).toFixed(1) + ' dB' : '-∞ dB';
      if (dom.db.textContent !== db) dom.db.textContent = db;
    }
  }
  // flow dots + flowing class — glow intensity and dot size track the level
  for (const [key, f] of Object.entries(flowEls)) {
    const lvl = meterTargets[key] || 0;
    const active = lvl > 0.004;
    f.g.classList.toggle('flowing', active);
    f.glow.style.opacity = active ? (0.1 + 0.32 * Math.min(1, Math.sqrt(lvl))).toFixed(3) : '0';
    f.dot.setAttribute('r', (2.1 + 1.1 * Math.min(1, Math.sqrt(lvl))).toFixed(2));
    if (active && !reduceMotion) {
      const tt = ((t / 1000) * (0.22 + 0.35 * Math.min(1, Math.sqrt(lvl))) + f.phase) % 1;
      const p = f.path.getPointAtLength(tt * f.len);
      f.dot.setAttribute('cx', p.x);
      f.dot.setAttribute('cy', p.y);
    } else if (!reduceMotion) {
      const p = f.path.getPointAtLength(f.len * 0.5);
      f.dot.setAttribute('cx', p.x);
      f.dot.setAttribute('cy', p.y);
    }
  }
  // idle: stop the loop when everything has decayed to silence (restart from SSE levels)
  if (!anySignal) {
    if (!idleSince) idleSince = t;
    if (t - idleSince > 3000) stopMeters();
  } else idleSince = 0;
  // screen-reader meter value, throttled (valuenow = dB-linear %)
  if (t - (meterFrame._ariaTs || 0) > 500) {
    meterFrame._ariaTs = t;
    for (const el of $$('[data-master-meter]')) {
      const fx = meterFx[`hdr-${el.dataset.masterMeter}`];
      if (fx) el.setAttribute('aria-valuenow', String(Math.round(pctDb(fx.disp))));
    }
  }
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
  $$('[data-dbl]').forEach((el) => {
    const key = el.dataset.dbl;
    (meterDom[key] = meterDom[key] || {}).db = el;
  });
  computeTargets();
}

/* ---------------- recording timer ---------------- */

function recTimeText() {
  const ms = state.recording?.ms || 0;
  const s = Math.floor(ms / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}
setInterval(() => {
  if (state.recording) {
    if (state.recording.local !== false) state.recording.ms = Date.now() - state.recording.local;
    const el = $('[data-rec-time]');
    if (el) el.textContent = recTimeText();
  }
}, 1000);

/* keep a restored recording (page loaded mid-record) in sync with the engine */
setInterval(async () => {
  if (!state.recording || state.recording.local !== false) return;
  const recs = await api('GET', '/api/record/status').catch(() => null);
  if (!recs) return;
  const rec = recs.find((r) => r.deviceId === state.recording.deviceId);
  if (!rec) { state.recording = null; render(); }
  else state.recording.ms = rec.ms || state.recording.ms;
}, 2000);

/* ---------------- events ---------------- */

document.addEventListener('click', async (e) => {
  const layer = e.target.closest('#popover-layer');
  if (layer && e.target === layer) { closePopover(); return; }
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const action = el.dataset.action;
  const d = selectedDevice();

  if (action === 'template') { const t = el.dataset.t; closePopover(); await applyTemplate(t); return; }
  if (action === 'add-tab') {
    if (!popover) return;
    state.addTab = el.dataset.tab;
    popSearch = '';
    const s = $('.pop-search', popover.el);
    if (s) s.value = '';
    refreshPopoverBody();
    return;
  }
  if (action === 'sysaudio') {
    if (!popover) return;
    const sys = state.sysAudio || {};
    await doAction(async () => {
      if (sys.active) await api('POST', '/api/system-audio', { action: 'off' });
      else await api('POST', '/api/system-audio', { action: 'on', deviceId: d?.id });
      state.sysAudio = await api('GET', '/api/system-audio').catch(() => state.sysAudio);
    });
    refreshPopoverBody();
    return;
  }
  if (action === 'add-source') {
    if (el.classList.contains('added')) return; // already wired — ignore repeat clicks
    const body = { kind: el.dataset.kind };
    if (body.kind === 'input') body.device = { id: el.dataset.refId, name: el.dataset.refName };
    if (body.kind === 'application') {
      body.app = el.dataset.refName;
      if (el.dataset.refPid) body.pid = Number(el.dataset.refPid);
    }
    if (body.kind === 'virtual-device') body.virtualDevice = el.dataset.refId;
    await doAction(async () => {
      await api('POST', `/api/devices/${d.id}/sources`, body);
      toast(`已添加源 <code>${esc(el.dataset.refName)}</code>`);
    });
    markPopoverAdded();
    return;
  }
  if (action === 'add-output' || action === 'mon-set') {
    if (action === 'mon-set') {
      await doAction(async () => {
        await api('PUT', `/api/devices/${d.id}/monitor`, { deviceId: el.dataset.refId, volume: d.monitor.volume ?? 0.9 });
        toast(`监听已发送到 <code>${esc(el.dataset.refName)}</code>`);
      });
      closePopover();
      return;
    }
    if (el.classList.contains('added')) return; // already wired
    await doAction(async () => {
      await api('POST', `/api/devices/${d.id}/outputs`, { device: { id: el.dataset.refId, name: el.dataset.refName } });
      toast(`已添加输出 <code>${esc(el.dataset.refName)}</code>`);
    });
    markPopoverAdded();
    return;
  }
  if (popover && !e.target.closest('.popover')) closePopover();

  if (action === 'open-add-source') { popSearch = ''; await openAddPopover('[data-action="open-add-source"]'); return; }
  if (action === 'open-add-output') { popSearch = ''; await openAddPopover('[data-action="open-add-output"]'); return; }
  if (action === 'open-mon-dev') { popSearch = ''; await openAddPopover('[data-action="open-mon-dev"]'); return; }

  if (!d) return;

  if (action === 'edit-name') {
    const nameEl = $('.dev-name', el);
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'dev-title-input';
    input.value = d.name;
    el.replaceWith(input);
    renaming = true;
    input.focus();
    input.select();
    const commit = async () => {
      renaming = false;
      const name = input.value.trim();
      if (name && name !== d.name) await doAction(() => api('PATCH', `/api/devices/${d.id}`, { name }));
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
    try {
      await api('POST', '/api/audio/tone', { deviceId: d.id, freq: 440, ms: 1500, amp: 0.85 });
      toast('已注入 440 Hz 测试音（1.5s）');
      const btn = document.querySelector('[data-action="tone"]');
      if (btn) {
        btn.classList.add('tone-playing');
        setTimeout(() => btn.classList.remove('tone-playing'), 1600);
      }
    } catch (err) {
      toast(esc(err.message), { err: true });
    }
    return;
  }
  if (action === 'rec') {
    if (state.recording?.deviceId === d.id) {
      await doAction(async () => {
        const res = await api('POST', '/api/record/stop', { deviceId: d.id, file: `wavway-${new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-')}.wav` });
        state.recording = null;
        if (res?.wav) toast(`已保存 <code>${esc(res.wav.file)}</code>（${res.wav.ms} ms）`);
        else toast('录制已停止');
      });
      render();
    } else {
      await doAction(async () => {
        await api('POST', '/api/record/start', { deviceId: d.id });
        state.recording = { deviceId: d.id, ms: 0, local: Date.now() };
        toast('● 录制中 — 再次点击停止并保存 WAV');
      });
      render();
    }
    return;
  }
  if (action === 'toggle-enabled') {
    await doAction(() => api('PATCH', `/api/devices/${d.id}`, { enabled: el.checked }));
    return;
  }
  if (action === 'delete-device') {
    const ok = await confirmModal({
      title: `删除设备「${d.name}」？`,
      body: `将移除 ${d.sources.length} 个源、${d.outputs.length} 个输出的全部接线，引用它的其他设备源也会一并移除。此操作不可撤销。`,
    });
    if (ok) await doAction(() => api('DELETE', `/api/devices/${d.id}`));
    return;
  }
  if (action === 'rm-source') {
    await doAction(() => api('DELETE', `/api/devices/${d.id}/sources/${el.dataset.src}`));
    return;
  }
  if (action === 'mute') {
    const s = d.sources.find((x) => x.id === el.dataset.src);
    if (s) { s.muted = !s.muted; render(); await doAction(() => api('PATCH', `/api/devices/${d.id}/sources/${s.id}`, { muted: s.muted })); }
    return;
  }
  if (action === 'mono') {
    const s = d.sources.find((x) => x.id === el.dataset.src);
    if (s) { s.mono = !s.mono; render(); await doAction(() => api('PATCH', `/api/devices/${d.id}/sources/${s.id}`, { mono: s.mono })); }
    return;
  }
  if (action === 'mute-src') {
    const s = d.sources.find((x) => x.id === el.dataset.src);
    if (s) { s.ref.muteOriginal = s.ref.muteOriginal === false; render(); await doAction(() => api('PATCH', `/api/devices/${d.id}/sources/${s.id}`, { muteOriginal: s.ref.muteOriginal })); }
    return;
  }
  if (action === 'passthru') {
    const s = d.sources.find((x) => x.id === el.dataset.src);
    if (s) { s.passThru = !s.passThru; render(); await doAction(() => api('PATCH', `/api/devices/${d.id}/sources/${s.id}`, { passThru: s.passThru })); }
    return;
  }
  if (action === 'adv') {
    if (advOpen.has(el.dataset.src)) advOpen.delete(el.dataset.src);
    else advOpen.add(el.dataset.src);
    render();
    return;
  }
  if (action === 'rm-output') {
    await doAction(() => api('DELETE', `/api/devices/${d.id}/outputs/${el.dataset.out}`));
    return;
  }
  if (action === 'out-mute') {
    const o = d.outputs.find((x) => x.id === el.dataset.out);
    if (o) { o.muted = !o.muted; render(); await doAction(() => api('PATCH', `/api/devices/${d.id}/outputs/${o.id}`, { muted: o.muted })); }
    return;
  }
  if (action === 'mon-mute') {
    d.monitor.muted = !d.monitor.muted;
    render();
    await doAction(() => api('PUT', `/api/devices/${d.id}/monitor`, { muted: d.monitor.muted }));
    return;
  }
  if (action === 'mon-off') {
    await doAction(() => api('PUT', `/api/devices/${d.id}/monitor`, { deviceId: null }));
    return;
  }
});

/* sliders: live label + debounced patch; re-render deferred while dragging */
const volTimers = new Map();
document.addEventListener('pointerdown', (e) => {
  if (e.target.matches('input[type="range"]')) interactingUntil = Date.now() + 800;
});
document.addEventListener('input', (e) => {
  const el = e.target;
  if (el.matches('input[type="range"]')) interactingUntil = Date.now() + 800;
  if (el.dataset.action === 'vol' || el.dataset.action === 'out-vol' || el.dataset.action === 'mon-vol') {
    const card = el.closest('.card');
    const val = card && card.querySelector('.vol-val');
    if (val) val.textContent = el.value + '%';
    el.style.setProperty('--fill', el.value + '%');
    const key = el.dataset.action + (el.dataset.src || el.dataset.out || '');
    clearTimeout(volTimers.get(key));
    volTimers.set(key, setTimeout(async () => {
      const d = selectedDevice();
      if (!d) return;
      const v = Number(el.value) / 100;
      if (el.dataset.action === 'vol') await doAction(() => api('PATCH', `/api/devices/${d.id}/sources/${el.dataset.src}`, { volume: v }));
      if (el.dataset.action === 'out-vol') await doAction(() => api('PATCH', `/api/devices/${d.id}/outputs/${el.dataset.out}`, { volume: v }));
      if (el.dataset.action === 'mon-vol') await doAction(() => api('PUT', `/api/devices/${d.id}/monitor`, { volume: v }));
    }, 140));
  }
});

document.addEventListener('change', async (e) => {
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const action = el.dataset.action;
  const d = selectedDevice();
  if (!d) return;
  if (action === 'channels') {
    const prevVal = el.value;
    try {
      await api('PATCH', `/api/devices/${d.id}`, { channels: Number(el.value) });
    } catch (err) {
      el.value = prevVal;
      toast(esc(err.message), { err: true });
    }
    return;
  }
  if (action === 'map') {
    const s = d.sources.find((x) => x.id === el.dataset.src);
    const chan = Number(el.dataset.chan);
    const map = Array.from({ length: s.channels }, (_, c) =>
      s.channelMap ? (s.channelMap[c] ?? -1) : c < d.channels ? c : -1
    );
    map[chan] = Number(el.value);
    try {
      await api('PATCH', `/api/devices/${d.id}/sources/${s.id}`, { channelMap: map });
    } catch (err) {
      el.value = s.channelMap ? String(s.channelMap[chan] ?? -1) : String(chan);
      toast(esc(err.message), { err: true });
    }
    return;
  }
});

/* keyboard */
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (popover) closePopover();
    const layer = $('#modal-layer');
    if (layer.getAttribute('aria-hidden') === 'false') layer.click();
  }
  // Enter/Space activates faux buttons (template cards, popover items, list rows)
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('[role="button"]') && !e.target.matches('button,li')) {
    e.preventDefault();
    e.target.click();
  }
});

/* hover or keyboard focus on a source card: highlight the hub channels it feeds */
function highlightSourceCard(cardEl, on) {
  const chips = $$('.hub-chip[data-chip]');
  if (!on) { chips.forEach((c) => c.classList.remove('hot', 'hot2', 'hot3')); return; }
  if (!chips.length) return;
  const d = selectedDevice();
  const s = d?.sources.find((x) => x.id === cardEl.dataset.src);
  if (!s) return;
  const base = s.channelMap && s.channelMap.length ? s.channelMap : Array.from({ length: s.channels }, (_, c) => (c < d.channels ? c : -1));
  const fed = new Set(base.filter((v) => v >= 0 && v < d.channels));
  const order = ['hot', 'hot2', 'hot3'];
  const cls = order[['kind-input', 'kind-application', 'kind-virtual-device'].indexOf(s.kind)] || 'hot';
  chips.forEach((chipEl) => { if (fed.has(Number(chipEl.dataset.chip))) chipEl.classList.add(cls); });
}
document.addEventListener('mouseover', (e) => {
  const card = e.target.closest('.card[data-src]');
  if (card) highlightSourceCard(card, true);
});
document.addEventListener('mouseout', (e) => {
  if (e.target.closest('.card[data-src]')) highlightSourceCard(null, false);
});
document.addEventListener('focusin', (e) => {
  const card = e.target.closest('.card[data-src]');
  if (card) highlightSourceCard(card, true);
});
document.addEventListener('focusout', (e) => {
  if (e.target.closest('.card[data-src]')) highlightSourceCard(null, false);
});

/* sidebar selection + new device */
$('#device-list').addEventListener('click', (e) => {
  const row = e.target.closest('.dev-row');
  if (!row) return;
  state.selectedId = row.dataset.id;
  advOpen.clear();
  render();
});
$('#new-device').addEventListener('click', () => openAddPopover('#new-device'));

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

function connectSSE() {
  const es = new EventSource('/api/events');
  let hadError = false;
  es.addEventListener('hello', async () => {
    state.connected = true;
    renderSidebar();
    if (hadError) {
      // daemon restarted or connection dropped: resync everything
      hadError = false;
      await loadAll().catch(() => {});
      render();
    }
  });
  es.addEventListener('devices', (ev) => {
    state.devices = JSON.parse(ev.data).devices;
    ensureSelection();
    pruneStaleState();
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

/** Drop per-source UI state (drawer, meter history) for sources that no longer exist. */
function pruneStaleState() {
  const live = new Set();
  for (const d of state.devices) for (const s of d.sources) live.add(s.id);
  for (const id of [...advOpen]) if (!live.has(id)) advOpen.delete(id);
  for (const key of Object.keys(meterFx)) {
    if (key.startsWith('src-') && !live.has(key.slice(4))) delete meterFx[key];
  }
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
