/* wavway web GUI — vanilla JS, no build step. */

const state = {
  devices: [],
  physical: { inputs: [], outputs: [] },
  apps: [],
  selectedId: null,
  levels: {},
  addTab: 'input',
  connected: false,
};

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const ICONS = {
  input: '🎙️',
  application: '🎧',
  'virtual-device': '🎛️',
  output: '🔊',
  monitor: '👁️',
};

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

function toast(msg) {
  let el = $('#toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    el.className = 'toast';
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('show'), 2600);
}

async function doAction(fn) {
  try {
    return await fn();
  } catch (err) {
    toast(`⚠ ${err.message}`);
  }
}

/* ---------------- data loading ---------------- */

async function loadAll() {
  const [devices, physical, apps, hardware] = await Promise.all([
    api('GET', '/api/devices'),
    api('GET', '/api/physical'),
    api('GET', '/api/apps'),
    api('GET', '/api/hardware').catch(() => null),
  ]);
  state.devices = devices;
  state.physical = physical;
  state.apps = apps;
  state.hardware = hardware;
  const recs = await api('GET', '/api/record/status').catch(() => []);
  state.recording = recs[0]?.deviceId || null;
  state.sysAudio = await api('GET', '/api/system-audio').catch(() => null);
  if (!state.devices.some((d) => d.id === state.selectedId)) {
    state.selectedId = state.devices[0]?.id ?? null;
  }
}

/* ---------------- rendering ---------------- */

function render() {
  renderSidebar();
  renderMain();
}

function renderSidebar() {
  const ul = $('#device-list');
  ul.innerHTML = state.devices
    .map(
      (d) => `
    <li data-id="${d.id}" class="${d.id === state.selectedId ? 'selected' : ''} ${d.enabled ? '' : 'off'}">
      <span class="dot ${d.enabled ? 'on' : ''}"></span>
      <span class="name">${esc(d.name)}</span>
      <span class="mini-meter"><i data-mini="${d.id}"></i></span>
      <span class="meta">${d.channels}ch</span>
    </li>`
    )
    .join('');
  $('#conn-dot').className = `dot ${state.connected ? 'ok' : ''}`;
  $('#conn-text').textContent = state.connected ? 'daemon connected' : 'daemon offline';
  const hwEl = $('#hw-status');
  if (!hwEl) {
    const div = document.createElement('div');
    div.id = 'hw-status';
    div.className = 'sidebar-foot';
    $('#sidebar').appendChild(div);
  }
  const hw = state.hardware;
  const hwLine = $('#hw-status');
  if (hw) {
    const capN = hw.captures?.length || 0;
    const playN = hw.players?.length || 0;
    hwLine.innerHTML = `<span class="dot ${hw.started ? 'on' : ''}"></span> 硬件 ${hw.started ? 'ON' : 'OFF'} · ${capN}采集 ${playN}播放`;
  } else {
    hwLine.innerHTML = `<span class="dot"></span> 硬件不可用`;
  }
}

function selectedDevice() {
  return state.devices.find((d) => d.id === state.selectedId) || null;
}

function renderMain() {
  const main = $('#main');
  const d = selectedDevice();
  if (!d) {
    main.innerHTML = `<div class="empty"><div class="big">🎛️</div>
      No virtual devices yet.<br/>Create one with “New Virtual Device”, then add sources and outputs.<br/><br/>
      <span class="hint">Equivalent CLI: <code>wavway device create "My Mix"</code></span></div>`;
    return;
  }
  main.innerHTML = `
    <div class="dev-header">
      <span class="dev-title" data-action="edit-name" title="点击重命名">${esc(d.name)}</span>
      <span class="dev-sub">id ${esc(d.id)} · ${d.sources.length} source(s) · ${d.outputs.length} output(s) · monitor ${d.monitor.deviceId ? 'on' : 'off'}</span>
      <div class="dev-meter meter"><i data-meter="dev-${d.id}"></i></div>
      <div class="spacer"></div>
      <label class="chan-pick">声道
        <select data-action="channels">
          ${[1, 2, 4, 6, 8, 10, 12, 16, 24, 32, 64].map((n) => `<option value="${n}" ${n === d.channels ? 'selected' : ''}>${n}</option>`).join('')}
        </select>
      </label>
      <button class="btn" data-action="tone" ${d.sources.length ? '' : 'disabled title="先添加源"'}>🔈 Test Tone</button>
      <button class="btn ${state.recording === d.id ? 'toggled' : ''}" data-action="rec" title="录制设备混音到 WAV">${state.recording === d.id ? '⏹ 停止录制' : '● REC'}</button>
      <label class="switch" title="启用/停用设备">
        <input type="checkbox" data-action="toggle-enabled" ${d.enabled ? 'checked' : ''} /><i></i>
      </label>
      <button class="btn danger" data-action="delete-device">删除</button>
    </div>

    <div class="section">
      <div class="section-head">
        <span class="section-title">Sources · 源</span>
        <span class="section-hint">输入设备 / 应用程序 / 其他虚拟设备 → 混入本设备</span>
      </div>
      <div class="cards">${d.sources.map((s) => sourceCard(d, s)).join('') || ''}</div>
      ${addSourcePanel(d)}
    </div>

    <div class="section">
      <div class="section-head">
        <span class="section-title">Outputs · 输出</span>
        <span class="section-hint">Pass-Thru 的音频发送到这些物理输出设备</span>
      </div>
      <div class="cards">
        ${d.outputs.map((o) => outputCard(o)).join('')}
        ${monitorCard(d)}
      </div>
      ${addOutputPanel(d)}
    </div>
  `;
}

function sourceCard(d, s) {
  const chans = Array.from({ length: s.channels }, (_, c) => {
    const mapped = s.channelMap ? s.channelMap[c] : c < d.channels ? c : -1;
    return `
      <span class="chan-pill">
        <b>CH ${c + 1}</b> →
        <select data-action="map" data-src="${s.id}" data-chan="${c}">
          <option value="-1" ${mapped === -1 ? 'selected' : ''}>—</option>
          ${Array.from({ length: d.channels }, (_, dc) => `<option value="${dc}" ${mapped === dc ? 'selected' : ''}>D${dc + 1}</option>`).join('')}
        </select>
      </span>`;
  }).join('');

  return `
  <div class="card kind-${s.kind} ${s.muted ? 'muted' : ''}" data-card="${s.id}">
    <div class="card-head">
      <span class="card-icon">${ICONS[s.kind]}</span>
      <span class="card-name">${esc(s.ref.name)}</span>
      <span class="card-kind">${s.kind === 'input' ? 'input device' : s.kind === 'application' ? 'application' : 'virtual device'}</span>
      <button class="btn icon danger" data-action="rm-source" data-src="${s.id}" title="移除源">×</button>
    </div>
    <div class="card-controls">
      <div class="vol">
        <input type="range" min="0" max="100" value="${Math.round(s.volume * 100)}"
          data-action="vol" data-src="${s.id}" />
        <span class="vol-val">${Math.round(s.volume * 100)}%</span>
      </div>
      <button class="btn ${s.muted ? 'toggled' : ''}" data-action="mute" data-src="${s.id}">Mute</button>
      <button class="btn ${s.mono ? 'toggled' : ''}" data-action="mono" data-src="${s.id}">Mono</button>
      <button class="btn ${s.passThru ? 'toggled' : ''}" data-action="passthru" data-src="${s.id}"
        title="直通：该源音频同时发送到输出设备与监听">Pass-Thru</button>
      ${s.kind === 'application' ? `<button class="btn ${s.ref.muteOriginal !== false ? 'toggled' : ''}" data-action="mute-src" data-src="${s.id}"
        title="捕获时静音原应用输出（避免原声与路由声叠加刺耳）">原声静音</button>` : ''}
    </div>
    <div class="chan-row">${chans}</div>
    <div class="meter"><i data-meter="src-${s.id}"></i></div>
  </div>`;
}

function addSourcePanel(d) {
  const others = state.devices.filter((x) => x.id !== d.id);
  let items = '';
  if (state.addTab === 'input') {
    items = state.physical.inputs
      .map((p) => `<span class="add-item" data-action="add-source" data-kind="input" data-ref-id="${esc(p.id)}" data-ref-name="${esc(p.name)}">${ICONS.input} ${esc(p.name)}</span>`)
      .join('');
  } else if (state.addTab === 'application') {
    const sys = state.sysAudio || {};
    items = `
      <div style="flex-basis:100%;background:var(--bg-2);border:1px solid var(--line);border-radius:9px;padding:9px 12px;font-size:11.5px;color:var(--muted)">
        <b style="color:var(--text)"> 应用音频捕获（Core Audio Process Tap）</b><br/>
        点击下方运行中的应用即可<b style="color:var(--text)">只捕获该应用</b>的声音（无需切换系统输出）。应用未在列表 = 未运行。
        也可捕获全部系统音频：
        <button class="btn" style="margin-top:6px" data-action="sysaudio">${sys.active ? '✓ 系统音频捕获中 — 点击关闭' : '🖥 系统音频 (BlackHole)'}</button>
        ${sys.active && sys.previousOutput ? `<br/>原输出: ${esc(sys.previousOutput.name)}` : ''}
      </div>` + state.apps
      .map((a) => `<span class="add-item" data-action="add-source" data-kind="application" data-ref-name="${esc(a.name)}" ${a.pid ? `data-ref-pid="${a.pid}"` : ''} title="${a.audioActive ? `pid ${a.pid} — 正在发声 🔊` : a.pid ? `pid ${a.pid} — 运行中，播放即可捕获` : '未运行'}">${ICONS.application} ${esc(a.name)}${a.audioActive ? ' 🔊' : a.pid ? ' ●' : ''}</span>`)
      .join('');
  } else {
    items = others
      .map((o) => `<span class="add-item" data-action="add-source" data-kind="virtual-device" data-ref-id="${esc(o.id)}" data-ref-name="${esc(o.name)}">${ICONS['virtual-device']} ${esc(o.name)}</span>`)
      .join('') || '<span class="hint">没有其他虚拟设备可用作源</span>';
  }
  return `
  <div style="margin-top:10px">
    <div class="add-tabs">
      <span class="add-tab ${state.addTab === 'input' ? 'active' : ''}" data-action="add-tab" data-tab="input">🎙️ 输入设备</span>
      <span class="add-tab ${state.addTab === 'application' ? 'active' : ''}" data-action="add-tab" data-tab="application">🎧 应用程序</span>
      <span class="add-tab ${state.addTab === 'virtual-device' ? 'active' : ''}" data-action="add-tab" data-tab="virtual-device">🎛️ 虚拟设备</span>
    </div>
    <div class="add-list">${items || '<span class="hint">列表为空</span>'}</div>
  </div>`;
}

function outputCard(o) {
  return `
  <div class="card output-card ${o.muted ? 'muted' : ''}">
    <div class="card-head">
      <span class="card-icon">${ICONS.output}</span>
      <span class="card-name">${esc(o.ref.name)}</span>
      <span class="card-kind">output</span>
      <button class="btn icon danger" data-action="rm-output" data-out="${o.id}">×</button>
    </div>
    <div class="card-controls">
      <div class="vol">
        <input type="range" min="0" max="100" value="${Math.round(o.volume * 100)}" data-action="out-vol" data-out="${o.id}" />
        <span class="vol-val">${Math.round(o.volume * 100)}%</span>
      </div>
      <button class="btn ${o.muted ? 'toggled' : ''}" data-action="out-mute" data-out="${o.id}">Mute</button>
    </div>
  </div>`;
}

function monitorCard(d) {
  const m = d.monitor;
  const opts = state.physical.outputs
    .map((p) => `<option value="${esc(p.id)}" ${m.deviceId === p.id ? 'selected' : ''}>${esc(p.name)}</option>`)
    .join('');
  return `
  <div class="card monitor-card ${m.deviceId && !m.muted ? '' : 'muted'}">
    <div class="card-head">
      <span class="card-icon">${ICONS.monitor}</span>
      <span class="card-name">Monitor · 监听</span>
      <span class="card-kind">listen in</span>
    </div>
    <div class="card-controls">
      <select data-action="mon-dev">
        <option value="">— 关闭 —</option>${opts}
      </select>
      <div class="vol">
        <input type="range" min="0" max="100" value="${Math.round(m.volume * 100)}" data-action="mon-vol" />
        <span class="vol-val">${Math.round(m.volume * 100)}%</span>
      </div>
      <button class="btn ${m.muted ? 'toggled' : ''}" data-action="mon-mute">Mute</button>
    </div>
  </div>`;
}

function addOutputPanel(d) {
  return `
  <div style="margin-top:10px">
    <div class="section-hint" style="margin-bottom:6px">添加输出设备：</div>
    <div class="add-list">
      ${state.physical.outputs
        .map((p) => `<span class="add-item" data-action="add-output" data-ref-id="${esc(p.id)}" data-ref-name="${esc(p.name)}">${ICONS.output} ${esc(p.name)}</span>`)
        .join('')}
    </div>
  </div>`;
}

/* ---------------- meters (no full re-render) ---------------- */

function updateMeters(levels) {
  state.levels = levels;
  for (const [devId, lv] of Object.entries(levels)) {
    setMeter(`dev-${devId}`, lv.device);
    const mini = document.querySelector(`[data-mini="${devId}"]`);
    if (mini) mini.style.width = meterPct(lv.device) + '%';
    for (const [sid, rms] of Object.entries(lv.sources || {})) {
      setMeter(`src-${sid}`, rms);
    }
  }
}

function meterPct(rms) {
  return Math.max(0, Math.min(100, Math.sqrt(Math.min(1, rms)) * 105));
}

function setMeter(key, rms) {
  const el = document.querySelector(`[data-meter="${key}"]`);
  if (el) el.style.width = meterPct(rms || 0) + '%';
}

/* ---------------- events ---------------- */

document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const action = el.dataset.action;
  const d = selectedDevice();

  if (action === 'edit-name') {
    const input = document.createElement('input');
    input.className = 'dev-title-input';
    input.value = d.name;
    el.replaceWith(input);
    input.focus();
    input.select();
    const commit = async () => {
      const name = input.value.trim();
      if (name && name !== d.name) await doAction(() => api('PATCH', `/api/devices/${d.id}`, { name }));
      else render();
    };
    input.addEventListener('blur', commit);
    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') input.blur();
      if (ev.key === 'Escape') render();
    });
    return;
  }

  if (action === 'tone') {
    await doAction(() => api('POST', '/api/audio/tone', { deviceId: d.id, freq: 440, ms: 1500, amp: 0.85 }));
    return;
  }
  if (action === 'rec') {
    if (state.recording === d.id) {
      const res = await doAction(() => api('POST', '/api/record/stop', { deviceId: d.id, file: `wavway-${Date.now()}.wav` }));
      state.recording = null;
      if (res?.wav) toast(`💾 已保存 ${res.wav.file} (${res.wav.ms} ms)`);
    } else {
      await doAction(() => api('POST', '/api/record/start', { deviceId: d.id }));
      state.recording = d.id;
      toast('● 录制中 — 再次点击停止');
    }
    render();
    return;
  }
  if (action === 'toggle-enabled') {
    await doAction(() => api('PATCH', `/api/devices/${d.id}`, { enabled: el.checked }));
    return;
  }
  if (action === 'delete-device') {
    if (!confirm(`删除虚拟设备 “${d.name}”？`)) return;
    await doAction(() => api('DELETE', `/api/devices/${d.id}`));
    return;
  }
  if (action === 'rm-source') {
    await doAction(() => api('DELETE', `/api/devices/${d.id}/sources/${el.dataset.src}`));
    return;
  }
  if (action === 'mute') {
    const s = d.sources.find((x) => x.id === el.dataset.src);
    await doAction(() => api('PATCH', `/api/devices/${d.id}/sources/${s.id}`, { muted: !s.muted }));
    return;
  }
  if (action === 'mono') {
    const s = d.sources.find((x) => x.id === el.dataset.src);
    await doAction(() => api('PATCH', `/api/devices/${d.id}/sources/${s.id}`, { mono: !s.mono }));
    return;
  }
  if (action === 'mute-src') {
    const s2 = d.sources.find((x) => x.id === el.dataset.src);
    await doAction(() => api('PATCH', `/api/devices/${d.id}/sources/${s2.id}`, { muteOriginal: s2.ref.muteOriginal === false }));
    return;
  }
  if (action === 'passthru') {
    const s = d.sources.find((x) => x.id === el.dataset.src);
    await doAction(() => api('PATCH', `/api/devices/${d.id}/sources/${s.id}`, { passThru: !s.passThru }));
    return;
  }
  if (action === 'sysaudio') {
    const sys = state.sysAudio || {};
    if (sys.active) {
      await doAction(() => api('POST', '/api/system-audio', { action: 'off' }));
    } else {
      const d = selectedDevice();
      await doAction(() => api('POST', '/api/system-audio', { action: 'on', deviceId: d ? d.id : undefined }));
    }
    state.sysAudio = await api('GET', '/api/system-audio').catch(() => state.sysAudio);
    state.addTab = 'application';
    render();
    return;
  }
  if (action === 'add-tab') {
    state.addTab = el.dataset.tab;
    render();
    return;
  }
  if (action === 'add-source') {
    const body = { kind: el.dataset.kind };
    if (body.kind === 'input') body.device = { id: el.dataset.refId, name: el.dataset.refName };
    if (body.kind === 'application') {
      body.app = el.dataset.refName;
      if (el.dataset.refPid) body.pid = Number(el.dataset.refPid);
    }
    if (body.kind === 'virtual-device') body.virtualDevice = el.dataset.refId;
    await doAction(() => api('POST', `/api/devices/${d.id}/sources`, body));
    return;
  }
  if (action === 'add-output') {
    await doAction(() => api('POST', `/api/devices/${d.id}/outputs`, { device: { id: el.dataset.refId, name: el.dataset.refName } }));
    return;
  }
  if (action === 'rm-output') {
    await doAction(() => api('DELETE', `/api/devices/${d.id}/outputs/${el.dataset.out}`));
    return;
  }
  if (action === 'out-mute') {
    const o = d.outputs.find((x) => x.id === el.dataset.out);
    await doAction(() => api('PATCH', `/api/devices/${d.id}/outputs/${o.id}`, { muted: !o.muted }));
    return;
  }
  if (action === 'mon-mute') {
    await doAction(() => api('PUT', `/api/devices/${d.id}/monitor`, { muted: !d.monitor.muted }));
    return;
  }
});

document.addEventListener('change', async (e) => {
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const action = el.dataset.action;
  const d = selectedDevice();

  if (action === 'channels') {
    await doAction(() => api('PATCH', `/api/devices/${d.id}`, { channels: Number(el.value) }));
    return;
  }
  if (action === 'vol') {
    const card = el.closest('.card');
    card.querySelector('.vol-val').textContent = el.value + '%';
    await doAction(() => api('PATCH', `/api/devices/${d.id}/sources/${el.dataset.src}`, { volume: Number(el.value) / 100 }));
    return;
  }
  if (action === 'out-vol') {
    const card = el.closest('.card');
    card.querySelector('.vol-val').textContent = el.value + '%';
    await doAction(() => api('PATCH', `/api/devices/${d.id}/outputs/${el.dataset.out}`, { volume: Number(el.value) / 100 }));
    return;
  }
  if (action === 'mon-vol') {
    const card = el.closest('.card');
    card.querySelector('.vol-val').textContent = el.value + '%';
    await doAction(() => api('PUT', `/api/devices/${d.id}/monitor`, { volume: Number(el.value) / 100 }));
    return;
  }
  if (action === 'mon-dev') {
    await doAction(() => api('PUT', `/api/devices/${d.id}/monitor`, { deviceId: el.value || null }));
    return;
  }
  if (action === 'map') {
    const s = d.sources.find((x) => x.id === el.dataset.src);
    const chan = Number(el.dataset.chan);
    const map = Array.from({ length: s.channels }, (_, c) =>
      s.channelMap ? (s.channelMap[c] ?? -1) : c < d.channels ? c : -1
    );
    map[chan] = Number(el.value);
    await doAction(() => api('PATCH', `/api/devices/${d.id}/sources/${s.id}`, { channelMap: map }));
    return;
  }
});

$('#new-device').addEventListener('click', async () => {
  await doAction(async () => {
    const d = await api('POST', '/api/devices', { name: `Device ${state.devices.length + 1}`, channels: 2 });
    state.selectedId = d.id;
  });
});

$('#device-list').addEventListener('click', (e) => {
  const li = e.target.closest('li');
  if (!li) return;
  state.selectedId = li.dataset.id;
  render();
});

/* ---------------- SSE ---------------- */

function connectSSE() {
  const es = new EventSource('/api/events');
  es.addEventListener('hello', () => {
    state.connected = true;
    renderSidebar();
  });
  es.addEventListener('devices', (ev) => {
    state.devices = JSON.parse(ev.data).devices;
    if (!state.devices.some((x) => x.id === state.selectedId)) {
      state.selectedId = state.devices[0]?.id ?? null;
    }
    render();
    api('GET', '/api/hardware').then((h) => {
      state.hardware = h;
      renderSidebar();
    }).catch(() => {});
    api('GET', '/api/system-audio').then((s2) => { state.sysAudio = s2; }).catch(() => {});
  });
  es.addEventListener('levels', (ev) => {
    updateMeters(JSON.parse(ev.data));
  });
  es.onerror = () => {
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
    $('#main').innerHTML = `<div class="empty">无法连接 wavway daemon API。<br/>${esc(err.message)}</div>`;
  }
  render();
  connectSSE();
}

boot();
