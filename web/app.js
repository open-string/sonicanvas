/* sonicanvas web GUI — 统一自由画布，vanilla JS，无构建步骤。
 *
 * 概念：
 *   Profile（配置）= 一张节点图：源 / 处理 / 输出 全部自由摆放在同一画布；
 *   全局同一时刻只有一个配置启用（绿点 / 「启用」开关）。
 *   节点按声道展开端口；连线 = 输出端口 → 输入端口；多线进同一输入端口即混音。
 *   连线两类（颜色即语义）：
 *     绿线 = 用户创建的音频流 —— 可删除；琥珀线 = 系统默认音频流（应用默认输出 /
 *     录音应用←声卡）—— 不可删除。交互统一：点击 = 选中，双击 = 静音/恢复，
 *     悬停浮层与右键菜单提供 静音/断开；红色只保留给录音与削波指示。
 *   混音器：唯一输出端口；每个输入端口一条音量；只有输出侧有能量条。
 *   电平条只出现在有数据来源的节点（麦克风等纯源不显示）。
 *   DSP 全部在平台原生音频核内执行；JS 只负责图编辑与实时展示；
 *   自动节点（活动应用/使用中设备）由服务端 AutoLife 增删，GUI 只渲染。
 *
 * i18n / 主题：文案与配色全部经 web/i18n.js 与 CSS data-theme token；
 * 用户偏好（语言 / 主题 / 动画等）存 localStorage，见 settings。
 */

import { t, setLang, setPlatform } from './i18n.js';
import { $, $$, esc } from './lib/dom.js';
import { api } from './lib/net.js';
import { ICON, kindIcon, tiny } from './lib/icons.js';
import { canvasZoom, setZoom, applyZoomDom, bindZoomWheel, setZoomRedraw, ZOOM_STEP, ZOOM_MIN } from './lib/zoom.js';
import { NODE_GAP, rectsOverlapGap as rectsOverlap, findFreeSpot, estW, estH } from './lib/place.js';
import { createQuickTour, visibleInViewport } from './lib/quick-tour.js';

const state = {
  pluginErrors: {}, // nodeId -> 插件加载失败原因（降级直通徽标）
  desktopShell: false, // 桌面壳（无边框窗口）模式：顶栏承担标题栏（窗口控制 + 拖拽）
  profiles: [],
  activeId: null,
  pending: 0, // 已发出未回证的操作数（SSE profiles 到达清零）—— 胶囊同步点
  physical: { inputs: [], outputs: [] },
  apps: [],
  selectedId: null,
  connected: false,
  bootFailed: false, // loadAll 失败 → 失败页驻留（连上后由 SSE hello 清除）
  undoDepth: 0, // 撤销/重做栈深（服务端快照携带）—— 按钮置灰依据
  redoDepth: 0,
  eventLog: [], // 最近事件（环形缓冲，服务端推 SSE event-log；设置「关于」页回看）
  hardware: null,
  sysAudio: null,
  recordings: [],
  levels: {},
  addTab: 'device',
  vdevices: { driver: false, devices: [] },
  plugins: null, // /api/plugins 扫描结果：{plugins: [...], error} | null=未加载
  perms: null, // /api/permissions：{available, mic, audioCapture}
  addAt: null, // 右键「在这里添加节点」的期望落点（field 坐标；placeVisible 一次性消费）
  pluginGui: {}, // nodeId -> true：插件原生编辑器窗口开着（核 plugin-gui 事件维护）
  midiDevices: [], // /api/midi 硬件源缓存（打开 MIDI tab 时拉取；热插拔事件刷新）
  midiDests: [], // /api/midi 输出目的地缓存（硬件/其他 App 的虚拟入口）
  playMode: null, // 键盘弹奏模式：生效中的键盘 MIDI 节点 id（电脑键盘 = 琴键）
  playOctave: 4, // 弹奏基准八度（C4=60；Z/X 升降）
};

/* ---------------- 客户端设置（localStorage 持久化） ---------------- */

const SETTINGS_KEY = 'sonicanvas-settings';
const detectLang = () =>
  (typeof navigator === 'undefined' || String(navigator.language || '').toLowerCase().startsWith('zh')) ? 'zh' : 'en';
const settings = Object.assign(
  { flowAnim: true, meters: true, autoOnboard: true, goalGuide: true, quickTourSeen: false, allowDeleteActive: false, pluginClap: true, pluginAu: true, pluginLv2: true, pluginVst3: true, showSystemProcesses: false, theme: 'auto', lang: detectLang() },
  (() => { try { return JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}'); } catch { return {}; } })(),
);
function saveSettings() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { /* 隐私模式等 */ }
  document.body.classList.toggle('no-meters', !settings.meters);
}

/* ---------------- 偏好服务端同步（多端一致；localStorage 作离线缓存） ---------------- */

/** 同步到 daemon 的偏好键（布尔）。主题/语言是客户端观感，保持本地。
 *  selfNode 已退出设置（sonicanvas 自身节点恒不显示，启动时向服务端推一次 false 对齐 AutoLife）。 */
const SYNCED_PREF_KEYS = ['flowAnim', 'meters', 'autoOnboard', 'goalGuide', 'quickTourSeen', 'allowDeleteActive', 'pluginClap', 'pluginAu', 'pluginLv2', 'pluginVst3'];

function applyServerPrefs(prefs) {
  if (!prefs) return;
  let changed = false;
  for (const k of SYNCED_PREF_KEYS) {
    if (k === 'quickTourSeen' && settings.quickTourSeen) continue;
    if (typeof prefs[k] === 'boolean' && settings[k] !== prefs[k]) { settings[k] = prefs[k]; changed = true; }
  }
  if (changed) {
    saveSettings();
    if (settings.meters) startMeters();
    if (!settings.goalGuide) clearAllGoals(); // 其他端关闭了引导：本地任务一并遗忘
    render();
    updateSettingsDom(); // 弹层开着时同步刷新开关状态（局部，不重建卡片）
  }
}

/** 拉取服务端偏好（PUT 后的回声是幂等的：值相同不触发重渲染）。 */
async function syncPreferences() {
  try { applyServerPrefs(await api('GET', '/api/preferences')); } catch { /* daemon 不可达：沿用本地 */ }
}

function pushPreference(key, value) {
  api('PUT', '/api/preferences', { [key]: value }).catch(() => {});
}

/* ---------------- 主题（dark / light / auto=跟随系统） ---------------- */

const THEME_MEDIA = matchMedia('(prefers-color-scheme: light)');
const resolvedTheme = () => (settings.theme === 'auto' ? (THEME_MEDIA.matches ? 'light' : 'dark') : settings.theme);
function applyTheme() {
  const de = document.documentElement;
  if (de) de.dataset.theme = resolvedTheme();
}
THEME_MEDIA.addEventListener?.('change', () => { if (settings.theme === 'auto') applyTheme(); });

/* ---------------- 语言（zh / en）：静态骨架属性 + 文档标题 ---------------- */

const hardwareId = value => state.platform === 'windows' ? String(value) : Number(value);
function keyLabel(text) { return state.platform === 'windows' ? text.replaceAll('⇧⌘', 'Ctrl+Shift+').replaceAll('⌘', 'Ctrl+').replaceAll('⌥', 'Alt+') : text; }

function applyLang() {
  const de = document.documentElement;
  if (de) de.lang = settings.lang === 'zh' ? 'zh-CN' : 'en';
  document.title = t('app.title');
  $('#profile-capsule')?.setAttribute('aria-label', t('topbar.profilesAria'));
  $('#edit-widget')?.setAttribute('aria-label', t('edit.toolbarAria'));
  const mmA = $('#minimap');
  if (mmA) mmA.setAttribute('aria-label', t('minimap.aria'));
  const ub = $('#undo-btn'), rb = $('#redo-btn');
  if (ub) { ub.innerHTML = ICON.undo; ub.title = t('edit.undoTitle'); ub.setAttribute('aria-label', t('edit.undoTitle')); }
  if (rb) { rb.innerHTML = ICON.redo; rb.title = t('edit.redoTitle'); rb.setAttribute('aria-label', t('edit.redoTitle')); }
  // 更多选项（顶栏 ⋮）：图标 + aria 随语言刷新（菜单内容每次打开时重建）
  const mb = $('#topbar-menu-btn');
  if (mb) {
    mb.innerHTML = ICON.dots;
    mb.title = t('topbar.menuAria');
    mb.setAttribute('aria-label', t('topbar.menuAria'));
  }
  // 顶栏居中搜索（添加入口）：placeholder/aria 随语言刷新
  const ts = $('#topbar-search-input');
  if (ts) {
    ts.placeholder = t('add.searchPlaceholder');
    ts.setAttribute('aria-label', t('add.title'));
  }
}

/** 连线流动动画开关（系统"减少动态效果"偏好同样生效）。 */
const animOn = () => settings.flowAnim && !matchMedia('(prefers-reduced-motion: reduce)').matches;

/** sonicanvas 自身进程（node / sc-audio / Sonicanvas 壳）在 HAL 的应用条目 —— 恒不显示
 *  （它们是 sonicanvas 的引擎室，不是用户路由的一部分；原设置项随本轮简化移除）。
 *  服务端 AutoLife 同步推 selfNode:false 对齐。 */
const SELF_APP_RE = /^(sonicanvas|sc-audio|node)$/i;
const isSelfApp = (name) => !!(name && SELF_APP_RE.test(String(name).trim()));
/** 画布可见节点（恒滤掉 sonicanvas 自身的应用节点；连线因端口缺失自动跳过）。 */
function visibleNodes(p) {
  return p.nodes.filter((n) => !(n.kind === 'application' && isSelfApp(n.ref?.name)));
}

window.addEventListener('error', (e) => console.error('sonicanvas UI error:', e.message, e.filename, e.lineno));
window.addEventListener('unhandledrejection', (e) => console.error('sonicanvas UI rejection:', e.reason));

const pct = (v) => Math.round(v * 100);
/** Linear-in-dB meter position: -60 dBFS → 0%, 0 dBFS → 100%. */
const pctDb = (v) => {
  if (!(v > 0.0001)) return 0;
  return Math.max(0, Math.min(100, ((20 * Math.log10(v) + 60) / 60) * 100));
};

/* icons / kindIcon → web/lib/icons.js；tiny 同 */

const kindLabel = (kind) => t(`kind.${kind}`);

/** 电平条策略：节点类型 → 取哪条总线（in=输入侧 / out=输出侧）。
 *  麦克风等输入源：sonicanvas 采集（图内流）或被动电平（设备被外部录音，核 ambient）时显示。 */
const METER_BUS = {
  input: 'in',
  application: 'out',
  system: 'out',
  tone: 'out',
  player: 'out',
  mixer: 'out',
  filter: 'out',
  separator: 'out',
  recorder: 'in',
  plugin: 'out',
  block: 'out', // Block 卡电平 = 内部喂出口节点的电平（服务端按别名合并）
  device: 'in',
};

/* ---------------- 应用真实图标（/api/apps/icon，daemon 从 .app bundle 提取） ---------------- */

/** 已确认取不到图标的应用名（404 一次即记住）：卡片重建不再反复请求。 */
const appIconFailed = new Set();

/** 应用图标 <img>：叠在通用类型图形上，加载成功才显示（.app-icon-loaded），
 *  失败自移除并记名回退通用图形 —— 密闭测试环境（假应用）天然走回退路径。
 *  不用 loading="lazy"：图标在加载成功前 display:none（无布局盒），懒加载永不触发。 */
const appIconImg = (name, path = '') => {
  const key = path || name;
  return key && !appIconFailed.has(key)
    ? `<img class="app-icon" src="/api/apps/icon?name=${encodeURIComponent(name || '')}${path ? '&path=' + encodeURIComponent(path) : ''}" alt="" data-name="${esc(name || '')}" data-key="${esc(key)}" />`
    : '';
};

// load/error 不冒泡 —— 捕获阶段委托（卡片经 NodePool 增删，逐元素绑定会漏）
document.addEventListener('load', (e) => {
  if (e.target.matches?.('img.app-icon')) e.target.closest('.card-icon, .pi-icon')?.classList.add('app-icon-loaded');
}, true);
document.addEventListener('error', (e) => {
  if (e.target.matches?.('img.app-icon')) {
    appIconFailed.add(e.target.dataset.key || e.target.dataset.name || '');
    e.target.closest('.card-icon, .pi-icon')?.classList.remove('app-icon-loaded');
    e.target.remove();
  }
}, true);

/* ---------------- api / toast / modal ---------------- */

function toast(msg, { err = false } = {}) {
  const layer = $('#toast-layer');
  const el = document.createElement('div');
  el.className = 'toast' + (err ? ' err' : '');
  const ico = (err ? ICON.warn : ICON.check).replace('width="15"', 'width="14"').replace('height="15"', 'height="14"');
  el.innerHTML = `<span class="t-ico">${ico}</span><span class="t-msg">${msg}</span><button class="t-close" aria-label="${t('common.dismiss')}">${ICON.x.replace('width="15"', 'width="12"').replace('height="15"', 'height="12"')}</button>`;
  el.querySelector('.t-close').addEventListener('click', () => { el.classList.add('gone'); setTimeout(() => el.remove(), 300); });
  layer.appendChild(el);
  while (layer.children.length > 3) layer.firstChild.remove();
  clearTimeout(el._t);
  el._t = setTimeout(() => { el.classList.add('gone'); setTimeout(() => el.remove(), 300); }, err ? 5000 : 3000);
}

function confirmModal({ title, body, confirmText, danger = true }) {
  return new Promise((resolve) => {
    const layer = $('#modal-layer');
    const opener = document.activeElement;
    layer.setAttribute('aria-hidden', 'false');
    layer.innerHTML = `
      <div class="modal" role="dialog" aria-modal="true" aria-label="${esc(title)}">
        <h3>${esc(title)}</h3><p>${body}</p>
        <div class="modal-actions">
          <button class="btn" data-m="cancel">${t('common.cancel')}</button>
          <button class="btn ${danger ? 'danger' : 'primary'}" data-m="ok">${esc(confirmText || t('common.delete'))}</button>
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

/** 轻量文本输入弹窗（Block 命名等）：Enter/确认提交、Esc/遮罩取消 → resolve(null)。 */
function promptModal({ title, placeholder = '', initial = '', confirmText }) {
  return new Promise((resolve) => {
    const layer = $('#modal-layer');
    const opener = document.activeElement;
    layer.setAttribute('aria-hidden', 'false');
    layer.innerHTML = `
      <div class="modal" role="dialog" aria-modal="true" aria-label="${esc(title)}">
        <h3>${esc(title)}</h3>
        <input type="text" class="pm-input" maxlength="48" placeholder="${esc(placeholder)}" value="${esc(initial)}"
          style="width:100%;margin:4px 0 2px" aria-label="${esc(title)}" />
        <div class="modal-actions">
          <button class="btn" data-m="cancel">${t('common.cancel')}</button>
          <button class="btn primary" data-m="ok">${esc(confirmText || t('common.ok'))}</button>
        </div>
      </div>`;
    const input = $('.pm-input', layer);
    const done = (v) => {
      layer.setAttribute('aria-hidden', 'true');
      layer.innerHTML = '';
      layer.onkeydown = null;
      layer.onclick = null;
      if (opener && opener.isConnected) opener.focus();
      resolve(v);
    };
    layer.onclick = (e) => {
      const b = e.target.closest('[data-m]');
      if (b) return done(b.dataset.m === 'ok' ? input.value.trim() || null : null);
      if (e.target === layer) done(null);
    };
    layer.onkeydown = (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); done(null); }
      if (e.key === 'Enter' && e.target === input) { e.preventDefault(); done(input.value.trim() || null); }
    };
    input.focus();
    input.select();
  });
}

async function doAction(fn, { rollback } = {}) {
  state.pending++;
  renderTopbar(); // 胶囊同步点亮（操作已受理、等待服务端回证）
  try {
    return await fn();
  } catch (err) {
    // 乐观更新的回滚钩子（audit F6）：请求失败只弹 toast 不回滚的话，界面与服务端
    // 会一直不一致到下一次恰好到来的快照（未生效配置上快照来得稀疏）
    if (rollback) { try { rollback(err); } catch { /* 回滚自身失败不再级联 */ } }
    console.error(err); // 完整栈进控制台（toast 只显示一句话）
    reportGuiError(err); // 同时落 daemon 日志，便于用户反馈后离线排查
    toast(esc(err.message), { err: true });
  } finally {
    // 请求落定即消账（audit F3）：旧实现只在 SSE profiles 事件清零，而录音起停
    // （recordings 事件）、设备音量、设为默认、失败请求、用户取消等一大批操作
    // 不产生该事件 —— 同步点会永久脉冲到下一次无关的配置变更。HTTP 返回本身
    // 就意味着服务端已受理并落库；profiles 回证到达时的清零保留作兜底。
    state.pending = Math.max(0, state.pending - 1);
    renderTopbar();
  }
}

/** UI 错误轻量上报：POST /api/log → daemon stdout / daemon.log（fire-and-forget）。 */
function reportGuiError(err) {
  fetch('/api/log', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ level: 'error', message: err?.message || String(err), stack: err?.stack || '' }),
  }).catch(() => {});
}


/* ---------------- data ---------------- */

async function loadAll() {
  // 插件目录扫描需数秒（子进程逐 bundle 探测），不阻塞首屏：后台到达后局部重渲染。
  api('GET', '/api/plugins')
    .then((r) => { state.plugins = r; render(); })
    .catch(() => {});
  const [snap, physical, apps, hardware, sysAudio, recs, perms, health, vdevices, eventLog] = await Promise.all([
    api('GET', '/api/profiles'),
    api('GET', '/api/physical'),
    api('GET', '/api/apps'),
    api('GET', '/api/hardware').catch(() => null),
    api('GET', '/api/system-audio').catch(() => null),
    api('GET', '/api/record/status').catch(() => []),
    api('GET', '/api/permissions').catch(() => null),
    api('GET', '/api/health').catch(() => null),
    api('GET', '/api/vdevices').catch(() => null),
    api('GET', '/api/events/log').catch(() => null),
  ]);
  applySnapshot(snap);
  state.eventLog = eventLog?.events || [];
  state.physical = physical;
  state.apps = apps;
  state.hardware = hardware;
  // 启动晚于插件失败：历史降级直通补齐（SSE 只推变更 —— 加载时的存量失败在这里取）
  if (hardware?.pluginWarnings && Object.keys(hardware.pluginWarnings).length) {
    for (const [id, msg] of Object.entries(hardware.pluginWarnings)) state.pluginErrors[id] = msg;
  }
  state.sysAudio = sysAudio;
  state.recordings = recs || [];
  state.perms = perms;
  startPermsWatch();
  state.vdevices = vdevices || { driver: false, devices: [] };
  state.appVersion = health?.appVersion || null;
  // 平台判定(arch-unify C4):daemon 上报为准,UA 嗅探仅作 health 缺失时的回退
  // (回退逻辑与 i18n.js 的默认探测一致;上报值同步给 i18n 文案门控)
  state.platform = health?.platform || (/Windows/.test(navigator.userAgent) ? 'windows' : 'macos');
  state.dataDirectory = health?.dataDirectory;
  state.logDirectory = health?.logDirectory;
  state.desktopShell = health?.desktopShell === true; // 无边框壳：顶栏即标题栏
  document.body.classList.toggle('desktop-shell', state.desktopShell);
  // app-shell 标记(红绿灯留位 CSS):mac 壳(桥在场)或非 Windows 桌面壳(原生红绿灯)
  // 时挂;Windows 壳用 #win-controls,不需要标题栏留位。boot() 里桥探测已挂过一次,
  // 这里补 health 路径(mac 壳经 daemon 转发时桥仍在,重挂幂等)。
  if (window.webkit?.messageHandlers?.sonicanvasShell || (state.desktopShell && state.platform !== 'windows')) {
    document.documentElement.classList.add('app-shell');
  }
  renderWinControls();
  setPlatform(state.platform);
  applyLang();
  ensureSelection();
}

function applySnapshot(snap) {
  state.profiles = snap?.profiles || [];
  state.activeId = snap?.meta?.activeProfileId ?? null;
  state.blocks = snap?.blocks || []; // Block 库随 profiles 快照下发（engine.snapshot 携带）
  // 撤销栈深（SSE profiles / GET profiles 附带）→ undo/redo 按钮置灰跟随
  if (snap && Number.isInteger(snap.undoDepth)) {
    state.undoDepth = snap.undoDepth;
    state.redoDepth = snap.redoDepth ?? 0;
    updateEditButtons();
  }
}

/** undo/redo 按钮：栈空 = 无可撤销/重做 → 置灰（视觉可供性，键盘 ⌘Z 不受影响）。 */
function updateEditButtons() {
  const ub = $('#undo-btn'), rb = $('#redo-btn');
  if (ub) ub.disabled = !(state.undoDepth > 0);
  if (rb) rb.disabled = !(state.redoDepth > 0);
}

/** undo/redo 响应携带的最新栈深回填（SSE profiles 回证也会带，这里先行一步）。 */
function applyUndoDepths(r) {
  if (r && Number.isInteger(r.undoDepth)) {
    state.undoDepth = r.undoDepth;
    state.redoDepth = r.redoDepth ?? 0;
    updateEditButtons();
  }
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


/** 声卡节点（虚拟双向设备）实时通道数（physical.cards 携带；缺失回退配置）。 */
function cardCh(n) {
  const c = (state.physical.cards || []).find((x) => (n.ref?.uid && x.uid === n.ref.uid) || x.id === n.ref?.id);
  return c?.channels;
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

const inPorts = (n) => (n.type === 'output' ? (physCh('out', n.ref?.id) || n.channels) : n.type === 'soundcard' ? (cardCh(n) || n.channels) : n.type === 'processor' ? n.inChannels : 0);
const outPorts = (n) => (n.type === 'source' ? (n.kind === 'application' ? appOutCh(n) : (physCh('in', n.ref?.id) || n.channels)) : n.type === 'soundcard' ? (cardCh(n) || n.channels) : n.type === 'processor' ? (n.kind === 'recorder' ? 0 : n.channels) : 0);
/** 服务端落库的默认节点名（src/core/model.js KIND_LABEL，中文硬编码）→ 按当前语言显示。
 *  命中表内默认值 = 未改过名 → 用本地化 kindLabel；用户 rename 后不再命中，原样显示。 */
/** 分离器档位元数据：[SDR(20首), 节点延迟线 ms, M6 独占 RTF] —— 面板指标行与 i18n 短标签配对。
 *  与 native/separator.swift 的档位注释同源（Apple Silicon 口径）。 */
const SEP_PRESET_META = {
  'balanced': [8.01, 337, 0.16],
  'lowlat': [7.89, 207, 0.38],
  'eco': [8.16, 497, 0.06],
  'saver': [8.22, 657, 0.05],
  'quality': [8.21, 457, 0.12],
  'b-balanced': [8.66, 337, 0.36],
  'b-quality': [8.94, 457, 0.28],
  'b-hiq': [9.01, 577, 0.16],
  'scnet': [7.86, 1157, 0.2],
};
/** Intel Mac（GPU 无 simdgroup matrix）：核只开放 eco 与 saver 两档；延迟多 100ms 调度储备，RTF 为
 *  i7-9750H + 5300M 在桌面负载下的实测（随负载浮动）。核上报的档位少于全量时查这张表。 */
const SEP_PRESET_META_INTEL = { 'eco': [8.16, 597, '0.7–0.9'], 'saver': [8.22, 757, '~0.55'] };
/** 核开放的档位（GET /api/hardware 的 separator.presets；核没报 = 全部）与默认档。 */
const sepOffered = () => {
  const offered = state.hardware?.separator?.presets;
  return offered?.length ? offered.filter((v) => SEP_PRESET_META[v]) : Object.keys(SEP_PRESET_META);
};
const sepDefault = () => {
  const offered = sepOffered();
  const d = state.hardware?.separator?.default;
  return offered.includes(d) ? d : offered[0];
};
/** 节点实际生效的档位：节点记的档位本机没开放（如 Intel Mac 上存量图里的 balanced）时，核按默认档跑。 */
const sepShown = (n) => {
  const offered = sepOffered();
  return offered.includes(n.params?.sepPreset) ? n.params.sepPreset : sepDefault();
};
const SERVER_DEFAULT_NAMES = {
  '信号发生器': 'tone', '播放器': 'player', '音序器': 'seq', '混音器': 'mixer',
  '滤波器': 'filter', '录音机': 'recorder', '音频插件': 'plugin', '分离器': 'separator',
  '输入设备': 'input', '输出设备': 'device', '声卡': 'soundcard', '系统音频': 'system',
  '应用程序': 'application', 'MIDI 设备': 'midi', 'MIDI 输出': 'midiout',
};
// 反查表：kind → 中文默认名。添加弹层搜索把中文别名并入可匹配文本 ——
// 英文界面下搜「播放器 / 混音器」等中文也能命中处理器。
const KIND_ZH = Object.fromEntries(Object.entries(SERVER_DEFAULT_NAMES).map(([zh, k]) => [k, zh]));
const nodeLabel = (n) => {
  const raw = n.type === 'processor' ? n.params?.name : n.ref?.name;
  if (!raw) return kindLabel(n.kind);
  if (raw === '键盘 MIDI') return t('midi.keyboardName'); // 虚拟键盘默认名（model.js 中文落库）
  const k = SERVER_DEFAULT_NAMES[raw];
  return k ? kindLabel(k) : raw; // 默认名 → 本地化；用户名 → 原样
};
const portLabel = (total, c) => (total === 2 && c < 2 ? (c === 0 ? 'L' : 'R') : String(c + 1));

/** 统一画布缺省布局：源靠左、处理居中、输出靠右（未持久化坐标的节点按序堆叠）。
 * LANE_* 三处共用：nodePos / add-card / add-device（原 168 与 172 漂移已统一）。 */
const LANE_X = { source: 36, proc: 390, out: 780 };
const LANE_H = 168;
function nodePos(p, n) {
  if (n.x !== undefined && n.y !== undefined) return { x: n.x, y: n.y };
  const lane = n.type === 'source' ? LANE_X.source : (n.type === 'output' || n.type === 'soundcard') ? LANE_X.out : LANE_X.proc;
  const same = p.nodes.filter((m) => m.type === n.type && m.x === undefined).findIndex((m) => m.id === n.id);
  return { x: lane, y: 36 + Math.max(0, same) * LANE_H };
}

/* ---------------- 画布占位：新增不重叠 / 拖放挤开 ---------------- */
/* 纯几何（NODE_GAP/rectsOverlap/findFreeSpot/尺寸估计）单一来源在 web/lib/place.js
 *（服务端 placement.js 同引 —— 两端不再各持一份算法）；此处只剩 DOM/Profile 相关包装。 */

/** 节点尺寸：已渲染用实际值，未渲染按类型估高（estW/estH 与服务端同源）。 */
function nodeSize(n) {
  const el = $(`.card[data-node="${n.id}"], .pnode[data-node="${n.id}"]`);
  if (el?.offsetWidth) return { w: el.offsetWidth, h: el.offsetHeight };
  return { w: estW(n), h: estH(n) };
}

/** p 内（不含 excludeIds）全部节点矩形（field 坐标）。 */
function nodeRects(p, excludeIds = []) {
  const ex = new Set(excludeIds);
  return visibleNodes(p)
    .filter((n) => !ex.has(n.id))
    .map((n) => {
      const pos = nodePos(p, n);
      const s = nodeSize(n);
      return { id: n.id, x: pos.x, y: pos.y, w: s.w, h: s.h };
    });
}

/** 从 (x,y) 起找不与 others 重叠的落点：先向下逐行，再左右换列（web/lib/place.js）。 */

/** 浮层（toast）在画布坐标系里的矩形：新节点落位要避开 —— 此前节点落在
 *  画布顶部中央正好被 toast 盖住（标题不可见，用户以为没加上）。
 *  引导 HUD 已停靠画布左旁栏（workbench 行布局），不占画布坐标域，无需在此避让。 */
function overlayFieldRects() {
  const sc = $('#canvas-scroll');
  if (!sc) return [];
  const sr = sc.getBoundingClientRect();
  const out = [];
  const push = (el) => {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return;
    out.push({
      x: (r.left - sr.left + sc.scrollLeft) / canvasZoom,
      y: (r.top - sr.top + sc.scrollTop) / canvasZoom,
      w: r.width / canvasZoom, h: r.height / canvasZoom,
    });
  };
  for (const t of document.querySelectorAll('.toast')) push(t);
  return out;
}

/** 落位障碍 = 既有节点 + 浮层（toast）。 */
function placeObstacles(p, selfId = null) {
  const rects = nodeRects(p, selfId ? [selfId] : []);
  rects.push(...overlayFieldRects().map((r, i) => ({ id: '__overlay' + i + '__', ...r })));
  return rects;
}

/** 新增节点的落点：期望位置被占则自动找空位（不覆盖既有节点）。 */
function placeFree(p, x, y, selfId = null) {
  return findFreeSpot(x, y, placeObstacles(p, selfId), { w: 230, h: 200 });
}

/** 优先落在画布当前可视区内（列按距视口中心由近及远扫描，新节点落在用户视野中央而非边缘）；
 *  可视区放不下回退泳道规则。右键「在这里添加节点」时优先落在右键点附近（state.addAt）。 */
function placeVisible(p, laneX, laneY, selfId = null) {
  if (state.addAt) {
    const at = state.addAt;
    state.addAt = null; // 一次性消费：只有紧随右键的这一次添加落在右键点
    return findFreeSpot(at.x, at.y, nodeRects(p, selfId ? [selfId] : []), { w: 230, h: 200 });
  }
  const sc = $('#canvas-scroll');
  const field = $('#field');
  const size = { w: 230, h: 200 };
  if (sc && field) {
    const others = placeObstacles(p, selfId);
    const vx = Math.max(0, sc.scrollLeft / canvasZoom);
    const vy = Math.max(0, sc.scrollTop / canvasZoom);
    const vw = Math.min(sc.clientWidth / canvasZoom, field.scrollWidth - vx);
    const vh = Math.min(sc.clientHeight / canvasZoom, field.scrollHeight - vy);
    const cx = vx + vw / 2;
    const cols = [];
    for (let gx = vx; gx <= Math.max(vx, vx + vw - size.w); gx += 60) cols.push(gx);
    cols.sort((a, b) => Math.abs(a + size.w / 2 - cx) - Math.abs(b + size.w / 2 - cx));
    for (let gy = vy; gy <= Math.max(vy, vy + vh - size.h); gy += 40) {
      for (const gx of cols) {
        if (!others.some((o) => rectsOverlap({ x: gx, y: gy, ...size }, o))) return { x: gx, y: gy };
      }
    }
  }
  return placeFree(p, laneX, laneY, selfId);
}

/** 拖放落点把被压住的节点沿推离方向挤到空位（带 .nudge 动画）并持久化。
 *  返回挤开的节点数。 */
async function nudgeOverlaps(p, draggedIds) {
  const draggedRects = nodeRects(p).filter((r) => draggedIds.includes(r.id));
  const others = nodeRects(p, draggedIds);
  const placed = [...draggedRects]; // 已占位障碍（拖拽组 + 已挤开的节点，防连锁叠压）
  const movedIds = new Set();
  const moves = [];
  for (const dr of draggedRects) {
    for (const o of others) {
      if (movedIds.has(o.id) || !rectsOverlap(dr, o)) continue;
      // 推离方向：被压节点中心相对拖拽节点中心的主轴方向
      const dx = o.x + o.w / 2 - (dr.x + dr.w / 2);
      const dy = o.y + o.h / 2 - (dr.y + dr.h / 2);
      let tx = o.x, ty = o.y;
      if (Math.abs(dx) * (o.h + dr.h) > Math.abs(dy) * (o.w + dr.w)) {
        tx = dx > 0 ? dr.x + dr.w + NODE_GAP : dr.x - o.w - NODE_GAP;
      } else {
        ty = dy > 0 ? dr.y + dr.h + NODE_GAP : dr.y - o.h - NODE_GAP;
      }
      // 障碍 = 全部静止节点（不含自己与已挤开的）+ 拖拽组 + 已挤开落位
      const obstacles = [...others.filter((x) => x.id !== o.id && !movedIds.has(x.id)), ...placed];
      const spot = findFreeSpot(Math.max(0, tx), Math.max(0, ty), obstacles, { w: o.w, h: o.h });
      moves.push({ id: o.id, x: spot.x, y: spot.y });
      movedIds.add(o.id);
      placed.push({ id: o.id, ...spot, w: o.w, h: o.h });
    }
  }
  for (const m of moves) {
    const n = p.nodes.find((x) => x.id === m.id);
    if (!n) continue;
    n.x = m.x; n.y = m.y; // 本地即时更新，SSE 随后校准
    const el = $(`.card[data-node="${m.id}"], .pnode[data-node="${m.id}"]`);
    if (el) {
      el.classList.add('nudge');
      el.style.left = `${m.x}px`;
      el.style.top = `${m.y}px`;
      setTimeout(() => el.classList.remove('nudge'), 280);
    }
  }
  if (moves.length) {
    drawFlows();
    await Promise.all(moves.map((m) =>
      api('PATCH', `/api/profiles/${p.id}/nodes/${m.id}`, { x: m.x, y: m.y }).catch(() => {})));
  }
  return moves.length;
}

/* ---------------- render ---------------- */

let pendingRender = false;
let renaming = false;
let interactingUntil = 0;

function render() {
  // 启动失败页驻留：loadAll 失败后不再渲染主区 —— 旧行为里紧随其后的无条件 render()
  // 因为没有 profile 而画出「创建第一个配置」引导页，把失败信息直接顶掉，用户面对
  // 一排点了只报错的模板卡，完全不知道是 daemon 没起来（audit F2）
  if (state.bootFailed) { renderTopbar(); return; }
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
  renderStatusBar();
  renderGoalHud();
  renderMain();
  applyZoomDom(); // renderMain 重建 #field 会清掉 transform
  afterRender();
  requestAnimationFrame(afterRender);
}

function afterRender() {
  drawFlows();
  updateMinimap();
  markConnectedPorts();
  bindMeterDom();
  startMeters(); // 重渲染后恢复动画循环（闲置期间录音/播放开始时也能立即流动）
  bindCanvasScroll();
  applySelection();
  if (popover) { const a = $(popover.selector); if (a) positionPopover(a, popover.el); }
  quickTour.refresh();
}

/* ---------------- 选中（多选：点击 / Shift 加选 / 空白框选）+ Delete 批删 ---------------- */

let selection = { nodes: new Set(), edges: new Set() }; // 用户节点与用户连线（琥珀系统流不可选删）
let marqueeConsumedClick = false; // 框选收尾产生的 click 不再触发“点空白清空选中”

function setSelection(sel) {
  selection = sel || { nodes: new Set(), edges: new Set() };
  applySelection();
}

/** extra：框选拖动中的实时预览（叠加显示，不改事实选中集）。 */
function applySelection(extra) {
  const nodes = extra ? new Set([...selection.nodes, ...extra.nodes]) : selection.nodes;
  const edges = extra ? new Set([...selection.edges, ...extra.edges]) : selection.edges;
  $$('.card, .pnode').forEach((el) => el.classList.toggle('selected', nodes.has(el.dataset.node)));
  $$('.flow-g').forEach((g) =>
    g.classList.toggle('selected', g.dataset.flowType === 'user' && edges.has(g.dataset.edgeId)));
}

const hasSelection = () => selection.nodes.size > 0 || selection.edges.size > 0;

/** Shift/Meta 点击：切换某成员（'nodes'|'edges'）的选中态。 */
function toggleSelection(kind, id) {
  const set = selection[kind];
  if (set.has(id)) set.delete(id); else set.add(id);
  applySelection();
}

async function deleteSelection() {
  const p = selectedProfile();
  if (!p) return;
  const nodeIds = [...selection.nodes].filter((id) => p.nodes.some((n) => n.id === id));
  const edgeIds = [...selection.edges].filter((id) => p.edges.some((e) => e.id === id));
  if (!nodeIds.length && !edgeIds.length) return;
  await doAction(async () => {
    let nd = 0, ed = 0;
    for (const id of nodeIds) {
      try { await api('DELETE', `/api/profiles/${p.id}/nodes/${id}`); nd++; } catch { /* 竞态：已被连带删除 */ }
    }
    for (const id of edgeIds) {
      try { await api('DELETE', `/api/profiles/${p.id}/edges/${id}`); ed++; } catch { /* 已随节点删除 */ }
    }
    toast(t('toast.deletedUndoable', { n: nd, m: ed }) + ` <kbd>${keyLabel('⌘Z')}</kbd>`);
  });
  setSelection(null);
}

/** 键盘微移选中节点（方向键；1px / Shift 10px）：本地即时位移 + PATCH 持久化。 */
async function nudgeSelection(dx, dy) {
  const p = selectedProfile();
  if (!p) return;
  const moves = [];
  for (const id of selection.nodes) {
    const n = p.nodes.find((x) => x.id === id);
    if (!n) continue;
    n.x = Math.max(0, Math.round((n.x ?? 0) + dx));
    n.y = Math.max(0, Math.round((n.y ?? 0) + dy));
    const el = $(`.card[data-node="${id}"], .pnode[data-node="${id}"]`);
    if (el) { el.style.left = `${n.x}px`; el.style.top = `${n.y}px`; }
    moves.push({ id, x: n.x, y: n.y });
  }
  if (!moves.length) return;
  drawFlows();
  await Promise.all(moves.map((m) =>
    api('PATCH', `/api/profiles/${p.id}/nodes/${m.id}`, { x: m.x, y: m.y }).catch(() => {})));
}

/** ⌘D 复制选中节点：仅处理器（mixer/filter/recorder/plugin —— 设备/应用/声卡
 *  同 ref 唯一不可复制）。插件节点连当前参数一并复制；副本落位偏移 +44px 并选中。 */
async function duplicateSelection() {
  const p = selectedProfile();
  if (!p) return;
  const nodes = [...selection.nodes].map((id) => p.nodes.find((n) => n.id === id)).filter((n) => n?.type === 'processor');
  if (!nodes.length) { toast(t('toast.dupOnlyProcessors')); return; }
  await doAction(async () => {
    const created = [];
    for (const n of nodes) {
      const spot = placeFree(p, (n.x ?? 0) + 44, (n.y ?? 0) + 44);
      const spec = { kind: n.kind, x: spot.x, y: spot.y };
      if (n.kind === 'mixer') spec.inChannels = n.inChannels;
      if (n.kind === 'filter') spec.channels = n.channels;
      if (n.kind === 'recorder') spec.inChannels = n.inChannels;
      if (n.kind === 'plugin') {
        spec.ref = n.ref; // createNode 兼容 spec.ref（插件身份：format/id/path）
        spec.pluginParams = n.params?.pluginParams;
        spec.replacementBackup = n.replacementBackup;
        if (n.params?.pluginState) spec.pluginState = n.params.pluginState;
        spec.inChannels = n.inChannels;
        spec.channels = n.channels;
      }
      if (n.kind === 'block') spec.block = n.block; // 内嵌定义随副本走（自包含）
      // 副本名跟随用户看到的显示名（改过名跟改名，默认名跟本地化标签 —— 而非插件身份名）
      const base = nodeLabel(n);
      if (base) spec.name = `${base}${t('common.copySuffix')}`;
      const node = await api('POST', `/api/profiles/${p.id}/nodes`, spec);
      created.push(node.id);
    }
    await ensureActive(p, { silent: true }); // 复制是建图动作（静默激活）
    setSelection({ nodes: new Set(created), edges: new Set() });
    await refreshProfiles();
  });
}

/* ---------------- 壳命令（Chrome 式 unified toolbar：Profile/偏好入菜单栏） ---------------- */

/** 菜单栏原生命令入口：动作全部转发为网页动作（画布/弹层/REST 单源都在本页）。 */
async function handleShellCommand(cmd) {
  if (cmd.startsWith('activate:')) {
    const id = cmd.slice('activate:'.length);
    if (id) await doAction(async () => {
      await api('PATCH', `/api/profiles/${id}`, { active: true });
      // 菜单切换 Profile：激活（引擎生效）之外画布也要跟过去 —— 否则勾变了、画布停在原处
      if (state.selectedId !== id) { state.selectedId = id; cancelSticky(); render(); }
    });
    return;
  }
  if (cmd.startsWith('pref:')) {
    const key = cmd.slice('pref:'.length);
    if (['meters', 'flowAnim'].includes(key)) await togglePref(key);
    return;
  }
  switch (cmd) {
    case 'undo': $('#undo-btn')?.click(); break;
    case 'redo': $('#redo-btn')?.click(); break;
    case 'import-profile': ACTIONS['prf-import'](); break;
    case 'export-profile': {
      const p = selectedProfile();
      if (p) await ACTIONS['prf-export']({ dataset: { id: p.id } });
      break;
    }
    case 'settings': openSettings(); break;
    case 'perms': openPermsDialog(false); break;
    case 'new-profile':
      await doAction(async () => {
        const p = await api('POST', '/api/profiles', { name: t('profile.defaultName', { n: state.profiles.length + 1 }) }); // 创建不激活：首次落节点/连线时 ensureActive 生效
        state.selectedId = p.id;
        toast(t('toast.blankCreated'));
        // 立即渲染切到新配置：SSE profiles 事件可能在 POST 应答之前到达（服务端在
        // addProfile 内同步广播），届时 selectedId 还是旧值 —— 不补这次 render 的话
        // 胶囊（renderTopbar）已切、画布停在旧 Profile，直到下一次无关的配置变更
        render();
      });
      break;
    case 'toggle-active': {
      const p = selectedProfile();
      if (p) await doAction(async () => { await api('PATCH', `/api/profiles/${p.id}`, { active: !isActive(p) }); });
      break;
    }
    case 'add-node': $('#topbar-search-input')?.focus(); break; // 聚焦即开弹层（焦点监听）
    case 'zoom-in': setZoom(canvasZoom + ZOOM_STEP); break;
    case 'zoom-out': setZoom(canvasZoom - ZOOM_STEP); break;
    case 'zoom-reset': setZoom(1); break;
    case 'zoom-fit': zoomToFit(); break;
    case 'arrange': autoArrange(); break;
    case 'shortcuts': openShortcutsDialog(); break;
  }
}

/** 偏好开关翻转（菜单栏「显示」菜单）：与设置弹层同一逻辑（本地 + 服务端 + SSE 多端）。 */
async function togglePref(key) {
  settings[key] = !settings[key];
  saveSettings();
  pushPreference(key, settings[key]);
  if (key === 'meters' && settings.meters) startMeters();
  renderTopbar(); // 推送新状态回菜单（打勾跟随）
}

/** 向壳推送菜单栏数据（profiles/选中/偏好）：renderTopbar 尾部调用，无壳零开销。 */
function pushUiState() {
  const shell = window.webkit?.messageHandlers?.sonicanvasShell;
  if (!shell || !window.__SONICANVAS_APP_SHELL__) return;
  shell.postMessage({
    cmd: 'uiState',
    selectedId: state.selectedId,
    profiles: (state.profiles || []).map((p) => ({ id: p.id, name: p.name, active: isActive(p) })),
    prefs: { meters: !!settings.meters, flowAnim: !!settings.flowAnim },
  });
}

/* ---------------- 节点搜索定位（⌘F）：过滤当前 Profile → 居中 + 选中 ---------------- */

let nodeSearchIdx = 0;

function openNodeSearch() {
  const p = selectedProfile();
  if (!p) return;
  let box = $('#node-search');
  if (!box) {
    box = document.createElement('div');
    box.id = 'node-search';
    box.className = 'node-search';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', t('search.aria'));
    box.innerHTML = `
      <input type="text" class="ns-input" placeholder="${t('search.placeholder')}" aria-label="${t('search.placeholder')}" />
      <div class="ns-list" role="listbox"></div>`;
    document.body.appendChild(box);
    const input = box.querySelector('.ns-input');
    input.addEventListener('input', () => renderNodeSearchList());
    input.addEventListener('keydown', (ev) => {
      const rows = [...box.querySelectorAll('.ns-row')];
      if (ev.key === 'Escape') { ev.stopPropagation(); closeNodeSearch(); return; }
      if (!rows.length) return;
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        ev.preventDefault();
        nodeSearchIdx = (nodeSearchIdx + (ev.key === 'ArrowDown' ? 1 : rows.length - 1)) % rows.length;
        rows.forEach((r, i) => r.classList.toggle('active', i === nodeSearchIdx));
        rows[nodeSearchIdx].scrollIntoView({ block: 'nearest' });
      } else if (ev.key === 'Enter') {
        ev.preventDefault();
        locateNode(rows[nodeSearchIdx]?.dataset.node);
        closeNodeSearch();
      }
    });
    box.addEventListener('click', (ev) => {
      const row = ev.target.closest('.ns-row');
      if (row) { locateNode(row.dataset.node); closeNodeSearch(); }
    });
    document.addEventListener('pointerdown', (ev) => {
      const b = $('#node-search');
      if (b && b.style.display === 'block' && !b.contains(ev.target) && ev.target !== document.body) closeNodeSearch();
    }, true);
  }
  nodeSearchIdx = 0;
  box.querySelector('.ns-input').value = '';
  renderNodeSearchList();
  box.style.display = 'block';
  box.querySelector('.ns-input').focus();
}

function closeNodeSearch() { const b = $('#node-search'); if (b) b.style.display = 'none'; }

function renderNodeSearchList() {
  const box = $('#node-search');
  const p = selectedProfile();
  const list = box?.querySelector('.ns-list');
  if (!box || !list) return;
  const q = box.querySelector('.ns-input').value.trim().toLowerCase();
  if (!p) { list.innerHTML = ''; return; }
  const nodes = visibleNodes(p).filter((n) => !q || nodeLabel(n).toLowerCase().includes(q)).slice(0, 9);
  list.innerHTML = nodes.length
    ? nodes.map((n, i) => `<div class="ns-row${i === nodeSearchIdx ? ' active' : ''}" role="option" data-node="${n.id}">${esc(nodeLabel(n))}<span class="ns-kind">${t(`kind.${n.kind}`)}</span></div>`).join('')
    : `<div class="ns-none">${t('search.none')}</div>`;
}

/** 搜索定位：视口平滑滚动到节点中心 + 选中 + 高亮闪一下。 */
function locateNode(id) {
  const p = selectedProfile();
  const n = p?.nodes.find((x) => x.id === id);
  const el = $(`.card[data-node="${id}"], .pnode[data-node="${id}"]`);
  if (!n || !el) return;
  const sc = $('#canvas-scroll');
  if (sc) {
    const s = nodeSize(n);
    sc.scrollTo({
      left: Math.max(0, ((n.x ?? 0) + s.w / 2) * canvasZoom - sc.clientWidth / 2),
      top: Math.max(0, ((n.y ?? 0) + s.h / 2) * canvasZoom - sc.clientHeight / 2),
      behavior: 'smooth',
    });
  }
  setSelection({ nodes: new Set([id]), edges: new Set() });
  el.classList.add('flash');
  setTimeout(() => el.classList.remove('flash'), 900);
}

function bindCanvasScroll() {
  const sc = $('#canvas-scroll');
  if (!sc || sc._flowBound) return;
  sc._flowBound = true;
  sc.addEventListener('scroll', () => {
    if (sc._flowT) return;
    sc._flowT = requestAnimationFrame(() => { sc._flowT = 0; drawFlows(); updateMinimap(); });
  }, { passive: true });
  bindZoomWheel(sc); // ⌘/Ctrl + 滚轮 = 以指针为锚缩放画布（普通滚轮仍是滚动）
}

/* ---------------- minimap：画布概览（右下角；点击/拖动跳转） ----------------
 * SVG 缩略图：节点 = 类型色小矩形、连线 = 细线、视口 = 强调蓝框。
 * 范围只按节点并集计算（视口矩形越界被 SVG 裁掉）—— 导航拖动时比例尺稳定不抖。
 * 重建挂 afterRender（节点集/位置变化）；scroll/zoom 只需重算（同一函数，量小）。 */
const MINIMAP_W = 180, MINIMAP_H = 120, MINIMAP_PAD = 40, MINIMAP_VIS_MARGIN = 32;

function updateMinimap() {
  const mm = $('#minimap');
  if (!mm) return;
  const p = selectedProfile();
  const sc = $('#canvas-scroll');
  const nodes = p ? visibleNodes(p) : [];
  if (!sc || !nodes.length) { mm.style.display = 'none'; mm._show = false; return; }
  // 视口（field 坐标）
  const vx = sc.scrollLeft / canvasZoom, vy = sc.scrollTop / canvasZoom;
  const vw = sc.clientWidth / canvasZoom, vh = sc.clientHeight / canvasZoom;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const rects = nodes.map((n) => {
    const pos = nodePos(p, n);
    const s = nodeSize(n);
    x0 = Math.min(x0, pos.x); y0 = Math.min(y0, pos.y);
    x1 = Math.max(x1, pos.x + s.w); y1 = Math.max(y1, pos.y + s.h);
    return { id: n.id, kind: n.kind, x: pos.x, y: pos.y, w: s.w, h: s.h };
  });
  // 显隐（带死区防边界闪烁）：有节点严格出视野才显示；全部节点收入视野
  //（带余量）才隐藏 —— 全可见时概览无信息量，不占角落地让位画布。
  const strictlyOutside = x0 < vx || y0 < vy || x1 > vx + vw || y1 > vy + vh;
  const insideWithMargin = x0 >= vx - MINIMAP_VIS_MARGIN && y0 >= vy - MINIMAP_VIS_MARGIN
    && x1 <= vx + vw + MINIMAP_VIS_MARGIN && y1 <= vy + vh + MINIMAP_VIS_MARGIN;
  if (strictlyOutside) mm._show = true;
  else if (insideWithMargin) mm._show = false;
  if (!mm._show) { mm.style.display = 'none'; return; }
  mm.style.display = 'block';
  mm.setAttribute('width', MINIMAP_W);
  mm.setAttribute('height', MINIMAP_H);
  x0 -= MINIMAP_PAD; y0 -= MINIMAP_PAD; x1 += MINIMAP_PAD; y1 += MINIMAP_PAD;
  const scale = Math.min(MINIMAP_W / (x1 - x0), MINIMAP_H / (y1 - y0));
  const mx = (v) => ((v - x0) * scale).toFixed(1);
  const my = (v) => ((v - y0) * scale).toFixed(1);
  const byId = new Map(rects.map((r) => [r.id, r]));
  let html = '';
  for (const e of p.edges) {
    const a = byId.get(e.from.node), b = byId.get(e.to.node);
    if (!a || !b) continue;
    html += `<line x1="${mx(a.x + a.w)}" y1="${my(a.y + a.h / 2)}" x2="${mx(b.x)}" y2="${my(b.y + b.h / 2)}" />`;
  }
  for (const r of rects) {
    html += `<rect class="mm-node kind-${r.kind}" x="${mx(r.x)}" y="${my(r.y)}" width="${Math.max(2.5, r.w * scale).toFixed(1)}" height="${Math.max(2.5, r.h * scale).toFixed(1)}" rx="1" />`;
  }
  html += `<rect class="mm-view" x="${mx(vx)}" y="${my(vy)}" width="${(vw * scale).toFixed(1)}" height="${(vh * scale).toFixed(1)}" rx="1.5" />`;
  mm.innerHTML = html;
  mm._map = { x0, y0, scale };
}

/** minimap 点击/拖动 → 画布滚动到对应 field 坐标（视口居中）。 */
function minimapNavigate(e) {
  const mm = $('#minimap');
  const sc = $('#canvas-scroll');
  const map = mm?._map;
  if (!mm || !sc || !map) return;
  const r = mm.getBoundingClientRect();
  const to = (ev) => {
    const fx = (ev.clientX - r.left) / map.scale + map.x0;
    const fy = (ev.clientY - r.top) / map.scale + map.y0;
    sc.scrollLeft = fx * canvasZoom - sc.clientWidth / 2;
    sc.scrollTop = fy * canvasZoom - sc.clientHeight / 2;
  };
  to(e);
  const move = (ev) => to(ev);
  const up = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    window.removeEventListener('pointercancel', up);
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
  window.addEventListener('pointercancel', up); // 触屏手势接管时同样收尾（audit F5）
}

/* 画布缩放 → web/lib/zoom.js（live binding：canvasZoom/setZoom/applyZoomDom/bindZoomWheel） */

/** 适配窗口（⌘1 / 控件按钮）：缩放并滚动到「全部节点收入视口」（上限 100%，下限 ZOOM_MIN）。 */
function zoomToFit() {
  const p = selectedProfile();
  const sc = $('#canvas-scroll');
  if (!p || !sc) return;
  const nodes = visibleNodes(p);
  if (!nodes.length) { setZoom(1); return; }
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const n of nodes) {
    const pos = nodePos(p, n);
    const s = nodeSize(n);
    x0 = Math.min(x0, pos.x); y0 = Math.min(y0, pos.y);
    x1 = Math.max(x1, pos.x + s.w); y1 = Math.max(y1, pos.y + s.h);
  }
  const PAD = 48;
  const z = Math.max(ZOOM_MIN, Math.min(1,
    sc.clientWidth / (x1 - x0 + PAD * 2),
    sc.clientHeight / (y1 - y0 + PAD * 2)));
  setZoom(z);
  sc.scrollLeft = Math.max(0, ((x0 + x1) / 2) * canvasZoom - sc.clientWidth / 2);
  sc.scrollTop = Math.max(0, ((y0 + y1) / 2) * canvasZoom - sc.clientHeight / 2);
  drawFlows();
  updateMinimap();
}

/* ---------------- 一键整理：按信号流向分层排列（拓扑最长路径 + 重心排序减少交叉） ---------------- */

async function autoArrange() {
  const p = selectedProfile();
  if (!p) return;
  const nodes = visibleNodes(p);
  if (nodes.length < 2) return;
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const preds = new Map(nodes.map((n) => [n.id, new Set()]));
  const succs = new Map(nodes.map((n) => [n.id, new Set()]));
  for (const e of p.edges) {
    if (byId.has(e.from.node) && byId.has(e.to.node) && e.from.node !== e.to.node) {
      succs.get(e.from.node).add(e.to.node);
      preds.get(e.to.node).add(e.from.node);
    }
  }
  // 分层 = 最长上游路径（引擎拒绝回路，图必为 DAG；seen 仅防御性护栏）
  const layer = new Map();
  const depth = (id, seen) => {
    if (layer.has(id)) return layer.get(id);
    if (seen.has(id)) return 0;
    seen.add(id);
    let d = 0;
    for (const q of preds.get(id)) d = Math.max(d, depth(q, seen) + 1);
    layer.set(id, d);
    return d;
  };
  for (const n of nodes) depth(n.id, new Set());
  let maxL = 0;
  for (const v of layer.values()) maxL = Math.max(maxL, v);
  // 无连线的孤立节点按类型归位：源靠左、处理居中、输出靠右（与泳道初始布局一致）
  for (const n of nodes) {
    if (preds.get(n.id).size || succs.get(n.id).size) continue;
    layer.set(n.id, n.type === 'source' ? 0
      : (n.type === 'output' || n.type === 'soundcard') ? Math.max(maxL, 2)
      : Math.max(1, Math.round(maxL / 2)));
  }
  maxL = 0;
  for (const v of layer.values()) maxL = Math.max(maxL, v);
  const cols = Array.from({ length: maxL + 1 }, () => []);
  for (const n of nodes) cols[layer.get(n.id)].push(n);
  // 列内排序：从当前 y 序出发（稳定），两轮重心（barycenter）往复减少连线交叉
  const order = new Map();
  cols.forEach((col) => col.sort((a, b) => (a.y ?? 0) - (b.y ?? 0)).forEach((n, i) => order.set(n.id, i)));
  const bary = (n, rel) => {
    const arr = [...rel.get(n.id)].map((id) => order.get(id)).filter((v) => v !== undefined);
    return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : order.get(n.id);
  };
  const barySort = (col, rel) => {
    col.sort((a, b) => bary(a, rel) - bary(b, rel) || (a.y ?? 0) - (b.y ?? 0));
    col.forEach((n, i) => order.set(n.id, i));
  };
  for (let pass = 0; pass < 2; pass++) {
    for (let c = 1; c < cols.length; c++) barySort(cols[c], preds);
    for (let c = cols.length - 2; c >= 0; c--) barySort(cols[c], succs);
  }
  // 坐标：列宽 = 列内最宽节点 + 走线间距；列内纵向堆叠、整列垂直居中
  const GAP_X = 120, GAP_Y = 28, X0 = 36, Y0 = 36;
  const sizes = new Map(nodes.map((n) => [n.id, nodeSize(n)]));
  const colH = cols.map((col) => col.reduce((a, n) => a + sizes.get(n.id).h, 0) + GAP_Y * Math.max(0, col.length - 1));
  const maxH = Math.max(...colH);
  const moves = [];
  let x = X0;
  cols.forEach((col, ci) => {
    if (!col.length) return;
    const w = Math.max(...col.map((n) => sizes.get(n.id).w));
    let y = Y0 + Math.max(0, (maxH - colH[ci]) / 2);
    for (const n of col) {
      moves.push({ id: n.id, x: Math.round(x), y: Math.round(y) });
      y += sizes.get(n.id).h + GAP_Y;
    }
    x += w + GAP_X;
  });
  const changed = moves.filter((m) => { const n = byId.get(m.id); return n.x !== m.x || n.y !== m.y; });
  if (!changed.length) { zoomToFit(); return; }
  // 本地即落位（.nudge 过渡动画），连线随过渡逐帧跟绘；动画期间抑制重渲染，
  // 随后批量持久化（服务端 600ms 内的移动合并为一步撤销 —— ⌘Z 一次全部还原）
  interactingUntil = Date.now() + 420;
  for (const m of changed) {
    const n = byId.get(m.id);
    n.x = m.x; n.y = m.y;
    const el = $(`.card[data-node="${m.id}"], .pnode[data-node="${m.id}"]`);
    if (el) {
      el.classList.add('nudge');
      el.style.left = `${m.x}px`;
      el.style.top = `${m.y}px`;
      setTimeout(() => el.classList.remove('nudge'), 280);
    }
  }
  const t0 = performance.now();
  const tick = () => {
    drawFlows();
    if (performance.now() - t0 < 320) requestAnimationFrame(tick);
    else { updateMinimap(); zoomToFit(); }
  };
  requestAnimationFrame(tick);
  await Promise.all(changed.map((m) =>
    api('PATCH', `/api/profiles/${p.id}/nodes/${m.id}`, { x: m.x, y: m.y }).catch(() => {})));
}

function renderTopbar() {
  renderProfileActions();
  renderProfileCapsule();
  renderMenuBadge();
  const cap = $('#profile-capsule');
  if (cap) {
    let dot = cap.querySelector('.sync-dot');
    if (!dot) {
      dot = document.createElement('span');
      dot.className = 'sync-dot';
      dot.title = t('profile.syncing');
      cap.appendChild(dot); // 容器级同步点：app 模式胶囊按钮隐藏（Profile 入菜单栏）后仍显示
    }
    dot.hidden = !(state.pending > 0);
    // 断线徽标（audit F2）：state.connected 一直被维护但从没有 UI 读它 —— daemon
    // 中途挂掉时界面看上去一切正常，唯一反馈是操作时的报错 toast
    let off = cap.querySelector('.conn-off');
    if (!off) {
      off = document.createElement('span');
      off.className = 'conn-off';
      cap.appendChild(off);
    }
    off.textContent = t('topbar.offline');
    off.title = t('topbar.offlineTitle');
    off.hidden = state.connected !== false;
  }
  pushUiState(); // 菜单栏数据源（app 壳）：无壳时零开销直接返回
  renderWinControls();
}

/* ---------------- 桌面壳窗口控制（desktopShell 模式,平台无关统一通道）----------------
 * 无边框窗口下顶栏即标题栏:窗口按钮 / 拖拽 / 双击缩放统一走守护进程同源 HTTP
 * （POST /api/shell/window → 壳进程原生调用,arch-unify C3;原 mac webkit 桥的
 * windowDrag/windowZoom 路径已废弃）,浏览器模式全部隐藏。mac 壳用原生红绿灯,
 * 仅 Windows 壳显示 #win-controls 按钮组。 */
let winControlsBound = false;
function renderWinControls() {
  const box = $('#win-controls');
  if (!box) return;
  box.hidden = !(state.desktopShell && state.platform === 'windows');
  if (!state.desktopShell || winControlsBound) return;
  winControlsBound = true;
  const send = (action) => api('POST', '/api/shell/window', { action }).catch(() => {});
  $('#win-min').addEventListener('click', () => send('minimize'));
  $('#win-max').addEventListener('click', () => send('maximize-toggle'));
  $('#win-close').addEventListener('click', () => send('close'));
  // 拖拽/双击最大化：命中在顶栏非交互区才生效（与画布空白守卫同思路;选择器合并
  // 原 win 路径与原 webkit 桥路径两套守卫,label 等表单控件不触发窗口操作）
  const interactive = 'button, input, select, textarea, label, a, [data-action], [role="toolbar"], .pc-btn, .sync-dot, .conn-off';
  const bar = $('#topbar');
  bar.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || e.target.closest(interactive)) return;
    send('drag');
  });
  bar.addEventListener('dblclick', (e) => {
    if (e.target.closest(interactive)) return;
    send('maximize-toggle');
  });
}

/** Profile 胶囊：当前配置（绿点 = 启用中）+ 下拉切换；新建入口在下拉底部。 */
function renderProfileCapsule() {
  const nav = $('#profile-capsule');
  const p = selectedProfile();
  nav.innerHTML = `
    <button id="profile-select" class="pc-btn" data-action="open-profiles" aria-haspopup="true" aria-expanded="false"
      title="${p ? esc(t('profile.capsuleTitle', { name: p.name })) : t('profile.capsuleEmpty')}">
      <span class="pp-dot ${p && isActive(p) ? 'on' : ''}"></span>
      <span class="pc-name">${esc(p?.name || t('profile.none'))}</span>
      ${ICON.chevDown.replace('width="15"', 'width="12"').replace('height="15"', 'height="12"')}
    </button>`;
}

/** 顶栏 ⋮ 菜单按钮：权限未齐时叠加警示红点（设置入口在菜单里，徽标挂在 ⋮ 上）。 */
function renderMenuBadge() {
  const btn = $('#topbar-menu-btn');
  if (!btn) return;
  const missing = permsMissing();
  btn.innerHTML = `${ICON.dots}<span class="perm-dot" ${missing ? '' : 'hidden'} title="${t('topbar.permDot')}"></span>`;
  btn.classList.toggle('perm-missing', !!missing);
}

function renderProfileActions() {
  const box = $('#profile-actions');
  const p = selectedProfile();
  if (!p) { box.innerHTML = ''; return; }
  box.innerHTML = `
    <label class="switch" title="${isActive(p) ? t('topbar.activeOnTitle') : t('topbar.activeOffTitle')}">
      <input type="checkbox" data-action="toggle-active" aria-label="${t('topbar.active')}" ${isActive(p) ? 'checked' : ''} /><i></i>
    </label>`;
}

/* renderMain：节点 DOM retained 化（NodePool）——画布 shell（滚动容器/field/连线 svg/添加钮）
 * 只在缺失时构建；节点卡片按 node.id 键控（上次渲染的 HTML 串比对），未变化的卡片
 * 跨渲染原样保留，只有内容变化的卡片被替换、消失的被移除、新增的按序插入。
 * SSE 高频刷新不再整块 innerHTML 重建：卡片悬停/拖拽中的 DOM 状态、电平动画相位、
 * 滚动位置天然保留；连线 EdgePool 也不再被 svg 重建打断（自愈路径仍保留作兜底）。 */
const nodeHtmlCache = new Map(); // node.id → 上次渲染的卡片 HTML 串

function renderMain() {
  const main = $('#main');
  const p = selectedProfile();
  if (!p) { main.innerHTML = emptyStateHtml(); nodeHtmlCache.clear(); return; }
  const nodes = visibleNodes(p);
  let field = $('#field');
  if (!field) {
    main.innerHTML = `
      <div id="canvas-scroll">
        <div id="field" ${isActive(p) ? '' : 'class="profile-off"'}>
          <svg class="flow-svg" id="flow-svg" aria-hidden="true"></svg>
        </div>
      </div>`;
    field = $('#field');
    nodeHtmlCache.clear();
  } else {
    field.classList.toggle('profile-off', !isActive(p));
  }
  field.classList.toggle('empty-hint', !nodes.length); // 空画布：网格居中承载启动页变体
  const cardHtml = (n) => n.type === 'source' ? sourceCardHtml(n, p)
    : n.type === 'processor' ? procNodeHtml(n)
    : n.type === 'output' ? outputCardHtml(n)
    : soundcardCardHtml(n);
  // 1) 移除消失的卡片
  for (const el of [...field.querySelectorAll('.card[data-node], .pnode[data-node]')]) {
    if (!nodes.some((n) => n.id === el.dataset.node)) {
      el.remove();
      nodeHtmlCache.delete(el.dataset.node);
    }
  }
  // 2) 空场景提示按需增删（唯一任务入口：任务启动页的画布变体）
  const emptyEl = field.querySelector('.canvas-empty');
  if (nodes.length && emptyEl) emptyEl.remove();
  if (!nodes.length && !emptyEl) field.insertAdjacentHTML('beforeend', `<div class="canvas-empty">${emptyStateHtml({ canvas: true })}</div>`);
  // 3) 按序更新/插入（svg 恒在最前；DOM 顺序跟随 nodes，位置未变的元素零操作）
  const tpl = document.createElement('template');
  let cursor = field.querySelector('#flow-svg');
  for (const n of nodes) {
    const html = cardHtml(n);
    const el = field.querySelector(`.card[data-node="${n.id}"], .pnode[data-node="${n.id}"]`);
    if (el && nodeHtmlCache.get(n.id) === html) {
      if (el.previousElementSibling !== cursor) cursor.after(el);
      cursor = el;
      continue;
    }
    tpl.innerHTML = html;
    const fresh = tpl.content.firstElementChild;
    if (el) el.remove();
    cursor.after(fresh);
    cursor = fresh;
    nodeHtmlCache.set(n.id, html);
  }
}

/* ---------- 端口 ---------- */

const MAX_GUI_PORTS = 16; // 录音归因端口上限（录音应用的实际通道输入端口数封顶，防巨型卡片）

/** 端口渲染：≤8 通道逐声道一列（带悬停标签）；>8 切紧凑网格（4 列圆点，
 *  通道号进 title 提示）——多通道声卡（最高 64）不再撑出巨型卡片。
 *  连线/锚定/markConnected 语义不变（仍是逐声道按钮）。 */
function portsHtml(node, dir) {
  const total = dir === 'in' ? inPorts(node) : outPorts(node);
  // 乐器插件（ref.notes）与带 MIDI 入口的 Block：输入侧顶部多一个 MIDI 端口
  const hasMidiIn = node.kind === 'plugin' ? !!node.ref?.notes : node.kind === 'block' && (node.block?.midiIns?.length || 0) > 0;
  const midiPort = dir === 'in' && hasMidiIn ? `
    <button class="port port-midi dir-in" data-port="${node.id}:in:m" data-node="${node.id}" data-dir="in" data-ch="0" data-midi="1"
      title="${t('midi.portIn')}" aria-label="${esc(t('midi.portInAria', { node: nodeLabel(node) }))}">
      <span class="pd"></span><span class="pl">♪</span>
    </button>` : '';
  if (total <= 0 && !midiPort) return '';
  const compact = total > 8;
  // 分离器出侧：4 个单声道 stem 端口 —— chip 用轨道名首字，tooltip 带全名
  const sepStems = node.kind === 'separator' && dir === 'out'
    ? [t('sep.stem.vocals'), t('sep.stem.bass'), t('sep.stem.drums'), t('sep.stem.other')] : null;
  let html = '';
  for (let c = 0; c < total; c++) {
    const pl = sepStems ? sepStems[c] : portLabel(total, c);
    html += `
    <button class="port dir-${dir}" data-port="${node.id}:${dir}:${c}" data-node="${node.id}" data-dir="${dir}" data-ch="${c}"
      title="${t(dir === 'out' ? 'port.out' : 'port.in', { label: pl })}" aria-label="${esc(t(dir === 'out' ? 'port.ariaOut' : 'port.ariaIn', { node: nodeLabel(node), label: pl }))}">
      <span class="pd"></span><span class="pl">${sepStems ? sepStems[c][0] : portLabel(total, c)}</span>
    </button>`;
  }
  return `<div class="ports pr-${dir}${compact ? ' compact' : ''}" data-ports="${node.id}:${dir}">${midiPort}${html}</div>`;
}

/** 音符名（C4=60）。 */
const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const noteName = (n) => `${NOTE_NAMES[n % 12]}${Math.floor(n / 12) - 1}`;


/** 统一节点头：类型图标 + 名称 +（可选徽标）+ pin/关闭；整行 header 可拖动。
 *  一种头一个故事：固定（图钉）= 常驻画布；× = 从画布移除 —— 设备/应用/处理节点全部一致。
 *  设备与应用画布唯一（固定与否决定是否随活动自动隐藏）；插件节点可多个同类，× 直接删除。 */
function nodeAudioError(node) {
  if (state.platform !== 'windows' || !node) return null;
  const errors = state.hardware?.sourceErrors || {};
  return errors[node.id] || Object.entries(errors).find(([id]) => id.startsWith(node.id + '/'))?.[1] || null;
}

function nodeHeadHtml(node, icon, title, badge = '') {
  const audioError = nodeAudioError(node);
  if (audioError) badge += `<span class="bypass-badge" role="status" title="${esc(String(audioError))}">${t('node.audioError')}</span>`;
  const pinnable = node.kind === 'input' || node.kind === 'application' || node.kind === 'device' || node.kind === 'soundcard';
  let action = '';
  if (pinnable) {
    const pinned = !!node.params?.pinned;
    action += `
    <button class="btn icon ghost nh-pin ${pinned ? 'pinned' : ''}" data-action="toggle-pin" data-node="${node.id}"
      aria-label="${pinned ? t('node.unpin') : t('node.pin')}" title="${pinned ? t('node.pinOn') : t('node.pinOff')}">${tiny(pinned ? ICON.pin : ICON.pinOff, 13)}</button>`;
  }
  action += `
    <button class="btn icon ghost nh-close" data-action="rm-node" data-node="${node.id}"
      aria-label="${t('node.remove')}" title="${t('node.remove')}">${tiny(ICON.x, 12)}</button>`;
  // 应用节点：通用图形上叠真实应用图标（加载成功才显示，失败回退 —— 见 appIconImg）
  const iconInner = node.kind === 'application' ? icon + appIconImg(node.ref?.name, node.ref?.executablePath) : icon;
  return `
  <div class="node-head" data-drag title="${t('node.dragHint')}">
    <span class="card-icon">${iconInner}</span>
    <span class="node-title" title="${esc(title)}">${esc(title)}</span>
    ${badge}
    ${action}
  </div>`;
}

/** 能量条：按 METER_BUS 策略渲染（无数据来源的节点不渲染）。
 *  bars: 1=单条（mono/总线），2=L/R。 */
function meterHtml(node, bars = 2, title) {
  const bus = METER_BUS[node.kind];
  if (!bus) return '';
  const tip = title || t('node.level');
  // aria-label 而非 title：悬停读数由 #meter-tip 提供实时 dBFS，原生 tooltip 会与其打架
  if (bars === 1) {
    return `<div class="card-meter single" aria-label="${tip}"><i data-meter="nd-${node.id}"></i><span class="peak" data-peak="nd-${node.id}"></span></div>`;
  }
  return `
    <div class="card-meter dual" aria-label="${tip}">
      <span class="dm"><i data-meter="nd-${node.id}-L"></i><span class="peak" data-peak="nd-${node.id}-L"></span></span>
      <span class="dm"><i data-meter="nd-${node.id}-R"></i><span class="peak" data-peak="nd-${node.id}-R"></span></span>
    </div>`;
}

/** 统一音量行（所有节点一致的唯一布局）：一行 = 滑杆 + 百分比 + 静音图标按钮。
 *  volAction/muteAction 决定写往哪里（节点自身增益 or 系统设备控制）。 */
function volRowHtml({ vol, muted, ariaName, muteTitle, volAttrs, muteAttrs }) {
  return `
  <div class="vol-row">
    <div class="vol">
      <input type="range" min="0" max="100" value="${pct(vol)}" ${volAttrs} data-default="100"
        style="--fill:${pct(vol)}%" ${muted ? 'disabled' : ''} aria-label="${esc(t('node.volume', { name: ariaName || '' }))}" />
      <span class="vol-val">${pct(vol)}%</span>
    </div>
    <button class="btn icon sm mute-btn ${muted ? 'toggled' : ''}" ${muteAttrs}
      title="${muteTitle}" aria-label="${muted ? t('common.muted') : t('common.mute')}">${muted ? ICON.speakerOff : ICON.speaker}</button>
  </div>`;
}

function sourceCardHtml(n, p) {
  const icon = kindIcon[n.kind] || kindIcon.input;
  const app = n.kind === 'application';
  const appInfo = app && state.apps.find((a) => a.name === n.ref.name);
  const recBadge = appInfo?.recording ? `<span class="rec-badge" title="${esc(t('app.recBadge', { name: n.ref?.name || '' }))}">REC</span>` : '';
  const vol = n.params.volume;
  const muted = n.params.muted;
  const pos = nodePos(p, n);
  // 输入设备节点：音量/静音 = 系统设备输入控制（双向同步，「系统」徽标标记系统侧）
  const inputEntry = n.kind === 'input' ? (state.physical.inputs || []).find((x) => x.id === n.ref?.id) : null;
  const devCtl = inputEntry ? devCtlHtml(inputEntry.hwId, 'input', inputEntry) : '';

  // 应用节点（端口合并版）：单一出端口列同时承载 绿=sonicanvas 路由流 与 红=默认输出系统流
  //（播放且默认输出开 → 端口带红环徽标，红线锚定同一端口；无系统流则无徽标）。
  // 默认输出开关降为纤细一行（不再占用独立端口列），录音端口仍居左（输入方向）。
  if (app) {
    const origOn = n.ref.muteOriginal !== true;
    const playing = !!appInfo?.playing;
    const sysFlow = playing && origOn;
    // 录音中的应用：输入端口 = 实际录音声道（系统录音链路红线的锚点，不可手动连线）
    const recInfo = appInfo?.recording ? ((appInfo.inputDeviceInfo || [])[0] ?? null) : null;
    const recCh = Math.min(recInfo?.channels || 2, MAX_GUI_PORTS);
    const recPorts = recInfo ? `<div class="ports pr-in">${Array.from({ length: Math.max(1, recCh) }, (_, ch) => `
      <span class="port orig rec dir-in" data-recport="${n.id}:${ch}" title="${t('app.recPort', { n: ch + 1 })}">
        <span class="pd"></span><span class="pl">${ch + 1}</span>
      </span>`).join('')}</div>` : '';
    return `
  <div class="card kind-application ${muted ? 'muted' : ''} ${isTransient(n) ? 'unpinned' : ''}" role="group" aria-label="${esc(nodeLabel(n))}" style="left:${pos.x}px;top:${pos.y}px" data-node="${n.id}">
    <div class="app-ports ${sysFlow ? 'sys-on' : playing ? 'sys-off' : ''}" title="${sysFlow ? t('app.sysFlowOn') : ''}">
      ${portsHtml(n, 'out')}
    </div>
    ${nodeHeadHtml(n, icon, nodeLabel(n), recBadge)}
    ${recPorts}
    <div class="app-orig-row">
      <span class="ao-label">${t('app.origLabel')}</span>
      <button class="btn icon sm mute-btn ${origOn ? '' : 'toggled'}" data-action="orig" data-node="${n.id}"
        title="${origOn ? t('app.origOn') : t('app.origOff')}" aria-label="${t('app.origLabel')}：${origOn ? t('common.on') : t('common.off')}">${origOn ? ICON.speaker : ICON.speakerOff}</button>
    </div>
    ${volRowHtml({
      vol, muted, ariaName: n.ref?.name, muteTitle: t('app.muteTitle'),
      volAttrs: `data-action="vol" data-node="${n.id}"`,
      muteAttrs: `data-action="mute" data-node="${n.id}"`,
    })}
    ${meterHtml(n, 2, t('node.levelOut'))}
  </div>`;
  }

  // 播放器：文件（原生选择器）+ 播放/停止 + 循环 + 出端口/音量/电平
  if (n.kind === 'player') {
    const on = !!n.params.on;
    const file = n.params.file;
    const base = file ? file.split('/').pop() : '';
    return `
  <div class="card kind-player ${muted ? 'muted' : ''}" style="left:${pos.x}px;top:${pos.y}px" data-node="${n.id}">
    ${portsHtml(n, 'out')}
    ${nodeHeadHtml(n, icon, nodeLabel(n))}
    <div class="card-controls">
      <button class="btn sm ${on ? 'toggled' : ''}" data-action="player-play" data-node="${n.id}" ${file ? '' : 'disabled'}
        title="${on ? t('player.stopTitle') : t('player.playTitle')}">${on ? ICON.stop : ICON.play} ${on ? t('player.stop') : t('player.play')}</button>
      <button class="btn icon sm ${n.params.loop ? 'toggled' : ''}" data-action="player-loop" data-node="${n.id}"
        title="${t('player.loopTitle')}" aria-pressed="${n.params.loop ? 'true' : 'false'}" aria-label="${t('player.loopTitle')}">${tiny(ICON.redo, 13)}</button>
      <button class="btn icon sm ghost" data-action="player-file" data-node="${n.id}"
        title="${t('player.pickTitle')}" aria-label="${t('player.pickTitle')}">${tiny(ICON.folder, 13)}</button>
    </div>
    <div class="player-file ${file ? '' : 'empty'}" title="${esc(file || '')}">${file ? esc(base) : t('player.noFile')}</div>
    ${volRowHtml({
      vol, muted, ariaName: nodeLabel(n), muteTitle: t('node.muteTitle'),
      volAttrs: `data-action="vol" data-node="${n.id}"`,
      muteAttrs: `data-action="mute" data-node="${n.id}"`,
    })}
    ${meterHtml(n, 2, t('node.levelOut'))}
  </div>`;
  }

  // MIDI 设备/键盘：无音频端口，1 个 MIDI 输出端口（连乐器插件）。
  // 键盘虚拟设备：弹奏开关 —— 开 = 电脑键盘变琴键（A..K 白键 / W..P 黑键，Z/X 换八度，Esc 退出）
  if (n.kind === 'midi') {
    const virtual = !!n.ref?.virtual;
    const playing = state.playMode === n.id;
    const online = virtual || (state.midiDevices || []).some((d) => String(d.id) === String(n.ref?.id));
    return `
  <div class="card kind-midi ${muted ? 'muted' : ''} ${playing ? 'midi-live' : ''}" style="left:${pos.x}px;top:${pos.y}px" data-node="${n.id}">
    <div class="ports pr-out">
      <button class="port port-midi dir-out" data-port="${n.id}:out:m" data-node="${n.id}" data-dir="out" data-ch="0" data-midi="1"
        title="${t('midi.portOut')}" aria-label="${esc(t('midi.portOutAria', { node: nodeLabel(n) }))}">
        <span class="pd"></span><span class="pl">♪</span>
      </button>
    </div>
    ${nodeHeadHtml(n, icon, nodeLabel(n))}
    ${virtual ? `
    <div class="card-controls">
      <button class="btn sm ${playing ? 'toggled' : ''}" data-action="midi-play" data-node="${n.id}"
        title="${playing ? t('midi.stopTitle') : t('midi.playTitle')}" aria-pressed="${playing ? 'true' : 'false'}">
        ${ICON.keyboard} ${playing ? t('midi.stop') : t('midi.play')}
      </button>
      ${playing ? `<span class="midi-oct" title="${t('midi.octTitle')}">C${state.playOctave}</span>` : ''}
    </div>
    ${playing ? `<div class="midi-hint">${t('midi.hint')}</div>` : ''}` : `
    <div class="midi-meta ${online ? '' : 'off'}">${online ? t('midi.hwOnline') : t('midi.hwOffline')}</div>`}
  </div>`;
  }

  // 步进音序器：16 步网格（单击开关步 / 按住上下拖改音高）+ 走带控制 + MIDI 出端口
  if (n.kind === 'seq') {
    const s = n.params;
    const stepBtn = (st, i) => `
      <button class="seq-step ${st.on ? 'on' : ''}" data-seqstep="${n.id}:${i}" data-i="${i}" data-note="${st.note}"
        title="${t('seq.stepTitle', { n: i + 1, note: noteName(st.note) })}"
        aria-label="${esc(t('seq.stepAria', { n: i + 1 }))}" aria-pressed="${st.on ? 'true' : 'false'}">${st.on ? noteName(st.note) : ''}</button>`;
    return `
  <div class="card kind-seq ${muted ? 'muted' : ''}" style="left:${pos.x}px;top:${pos.y}px" data-node="${n.id}">
    <div class="ports pr-out">
      <button class="port port-midi dir-out" data-port="${n.id}:out:m" data-node="${n.id}" data-dir="out" data-ch="0" data-midi="1"
        title="${t('midi.portOut')}" aria-label="${esc(t('midi.portOutAria', { node: nodeLabel(n) }))}">
        <span class="pd"></span><span class="pl">♪</span>
      </button>
    </div>
    ${nodeHeadHtml(n, icon, nodeLabel(n))}
    <div class="seq-ctl">
      <button class="btn sm ${s.playing ? 'toggled' : ''}" data-action="seq-play" data-node="${n.id}"
        title="${s.playing ? t('seq.stopTitle') : t('seq.playTitle')}">${s.playing ? ICON.stop : ICON.play} ${s.playing ? t('seq.stop') : t('seq.play')}</button>
      <input type="text" class="seq-bpm" inputmode="numeric" value="${s.bpm}" data-action="seq-bpm" data-node="${n.id}"
        title="BPM（30–300）" aria-label="${t('seq.bpm')}" />
      <select data-action="seq-division" data-node="${n.id}" aria-label="${t('seq.division')}">
        ${[[1, '1/4'], [2, '1/8'], [4, '1/16']].map(([v, label]) => `<option value="${v}" ${v === s.division ? 'selected' : ''}>${label}</option>`).join('')}
      </select>
    </div>
    <div class="seq-grid" data-seqgrid="${n.id}">
      ${s.steps.map(stepBtn).join('')}
    </div>
    <div class="seq-ctl">
      <span class="seq-gate">
        <input type="range" min="5" max="100" value="${Math.round(s.gate * 100)}" data-action="seq-gate" data-node="${n.id}"
          data-default="60" style="--fill:${Math.round(s.gate * 100)}%" aria-label="${t('seq.gate')}" />
        <span class="sg-val">${Math.round(s.gate * 100)}%</span>
      </span>
    </div>
  </div>`;
  }

  // 信号发生器：播放开关（tone.start 端点启停）+ 频率（对数刻度）+ 幅度滑杆 + 出端口
  if (n.kind === 'tone') {
    const freq = n.params.freq ?? 440;
    const amp = n.params.amp ?? 0.85;
    const on = !!n.params.on;
    return `
  <div class="card kind-tone ${muted ? 'muted' : ''} ${isTransient(n) ? 'unpinned' : ''}" role="group" aria-label="${esc(nodeLabel(n))}" style="left:${pos.x}px;top:${pos.y}px" data-node="${n.id}">
    ${portsHtml(n, 'out')}
    ${nodeHeadHtml(n, icon, nodeLabel(n))}
    <div class="card-controls">
      <button class="btn sm rec ${on ? 'toggled' : ''}" data-action="tone-play" data-node="${n.id}"
        title="${on ? t('tone.stopTitle') : t('tone.playTitle')}">${on ? ICON.stop : ICON.wave} ${on ? t('tone.stop') : t('tone.play')}</button>
    </div>
    <div class="filter-row">
      <input type="range" min="0" max="${FREQ_STEPS}" step="1" value="${freqToSlider(freq)}" data-action="tone-freq" data-node="${n.id}"
        data-default="${freqToSlider(440)}" aria-valuetext="${freqText(freq)}Hz"
        style="--fill:${(freqToSlider(freq) / FREQ_STEPS * 100).toFixed(0)}%" aria-label="${t('tone.freq')}" />
      <span class="fr-val">${freqText(freq)}</span>
    </div>
    <div class="vol-row">
      <div class="vol">
        <input type="range" min="0" max="100" value="${pct(amp)}" data-action="tone-amp" data-node="${n.id}"
          data-default="85" style="--fill:${pct(amp)}%" aria-label="${t('tone.amp')}" />
        <span class="vol-val">${pct(amp)}%</span>
      </div>
    </div>
    ${meterHtml(n, 2, t('node.levelOut'))}
  </div>`;
  }

  return `
  <div class="card kind-${n.kind} ${muted ? 'muted' : ''} ${isTransient(n) ? 'unpinned' : ''}" role="group" aria-label="${esc(nodeLabel(n))}" style="left:${pos.x}px;top:${pos.y}px" data-node="${n.id}">
    ${portsHtml(n, 'out')}
    ${nodeHeadHtml(n, icon, nodeLabel(n))}
    ${inputEntry ? devCtl : volRowHtml({
      vol, muted, ariaName: n.ref?.name, muteTitle: t('node.muteTitle'),
      volAttrs: `data-action="vol" data-node="${n.id}"`,
      muteAttrs: `data-action="mute" data-node="${n.id}"`,
    })}
    ${n.kind === 'system' ? `
    <div class="card-controls" style="flex-wrap:wrap">
      <button class="btn sm ghost ${n.params.mono ? 'toggled' : ''}" data-action="mono" data-node="${n.id}"
        title="${t('mono.title')}">${n.params.mono ? tiny(ICON.check, 11) + ' ' : ''}${t('mono.label')}</button>
    </div>` : ''}
    ${meterHtml(n, (inputEntry?.channels || n.channels || 2) >= 2 ? 2 : 1, t('node.levelIn'))}
  </div>`;
}

/** 系统设备控件行（统一单行布局 + 「系统」徽标）：音量/静音与系统设置双向同步；
 *  音量 null（设备不支持）则只显示静音按钮。 */
function devCtlHtml(hwId, scope, entry) {
  if (!entry || hwId === undefined || hwId === null) return '';
  const isIn = scope === 'input';
  const vol = isIn ? entry.inVolume : entry.outVolume;
  const muted = isIn ? entry.inputMuted : entry.outMuted;
  const volInput = (vol === null || vol === undefined) ? '' : `
      <input type="range" min="0" max="100" value="${pct(vol)}" data-action="devvol" data-hwid="${esc(hwId)}" data-scope="${scope}"
        style="--fill:${pct(vol)}%" aria-label="${esc(t(isIn ? 'vol.devAriaIn' : 'vol.devAriaOut', { name: entry.name }))}" />`;
  return `
  <div class="vol-row" title="${t('vol.sysTitle')}">
    <span class="sys-chip">${t('vol.sys')}</span>
    <div class="vol">${volInput}<span class="vol-val">${vol === null || vol === undefined ? '' : pct(vol) + '%'}</span></div>
    <button class="btn icon sm mute-btn ${muted ? 'toggled' : ''}" data-action="devmute" data-hwid="${esc(hwId)}" data-scope="${scope}"
      title="${t(isIn ? 'vol.muteIn' : 'vol.muteOut')}" aria-label="${muted ? t('common.muted') : t('common.mute')}">${muted ? ICON.speakerOff : ICON.speaker}</button>
  </div>`;
}

function outputCardHtml(n) {
  // MIDI 输出：sonicanvas 虚拟源（其他 App 的 MIDI 输入列表可见）或硬件 destination。
  // 只有一个 MIDI 输入端口（菱形），无音频端口/音量/电平。
  if (n.kind === 'midiout') {
    const pos = nodePos(selectedProfile(), n);
    const virtual = !!n.ref?.virtual;
    const online = virtual || (state.midiDests || []).some((d) => String(d.id) === String(n.ref?.id));
    return `
  <div class="card kind-midiout ${n.params.muted ? 'muted' : ''}" style="left:${pos.x}px;top:${pos.y}px" data-node="${n.id}">
    <div class="ports pr-in">
      <button class="port port-midi dir-in" data-port="${n.id}:in:m" data-node="${n.id}" data-dir="in" data-ch="0" data-midi="1"
        title="${t('midi.portIn')}" aria-label="${esc(t('midi.portInAria', { node: nodeLabel(n) }))}">
        <span class="pd"></span><span class="pl">♪</span>
      </button>
    </div>
    ${nodeHeadHtml(n, kindIcon.midiout || kindIcon.midi, nodeLabel(n))}
    <div class="midi-meta ${online ? '' : 'off'}">${virtual ? t('midiout.virtualMeta') : (online ? t('midi.hwOnline') : t('midi.hwOffline'))}</div>
  </div>`;
  }

  const p = selectedProfile();
  const pos = nodePos(p, n);
  // 系统设备控制：输出侧（双向设备已拆分，采集侧是独立的输入设备节点）
  const outEntry = (state.physical.outputs || []).find((x) => x.id === n.ref?.id);
  const outCtl = devCtlHtml(outEntry?.hwId, 'output', outEntry);
  return `
  <div class="card kind-device has-in-ports ${isTransient(n) ? 'unpinned' : ''}" role="group" aria-label="${esc(nodeLabel(n))}" style="left:${pos.x}px;top:${pos.y}px" data-node="${n.id}">
    ${portsHtml(n, 'in')}
    ${nodeHeadHtml(n, ICON.speaker, nodeLabel(n).replace(/ \((Input|Output)\)$/, ''))}
    ${outCtl}
    ${meterHtml(n, (n.channels || 2) >= 2 ? 2 : 1, t('node.levelIn'))}
  </div>`;
}

/** 声卡合一节点卡（虚拟双向设备）：左侧入端口（播放侧）+ 右侧出端口（采集侧）。
 *  sonicanvas 管理的虚拟声卡（SonicanvasVA_ uid）卡上可改通道数 / 删除设备；音量 = 系统输出侧。 */
function soundcardCardHtml(n) {
  const p = selectedProfile();
  const pos = nodePos(p, n);
  const entry = (state.physical.cards || []).find((x) => (n.ref?.uid && x.uid === n.ref.uid) || x.id === n.ref?.id);
  const ctl = devCtlHtml(entry?.hwId, 'output', entry);
  const managed = entry?.managed === true || (typeof n.ref?.uid === 'string' && n.ref.uid.startsWith('SonicanvasVA_'));
  const ch = inPorts(n);
  const chOptions = state.platform === 'windows' ? Array.from({ length: 64 }, (_, i) => i + 1) : [2, 4, 6, 8, 16, 24, 32, 64];
  const chCtl = managed ? `
    <div class="card-controls sc-ctl">
      <label class="hint sc-ch">
        <select data-action="vdev-ch" data-uid="${esc(n.ref.uid)}" aria-label="${t('sc.channels')}">
          ${chOptions.map((c) => `<option value="${c}" ${c === ch ? 'selected' : ''}>${c}</option>`).join('')}
          ${chOptions.includes(ch) ? '' : `<option value="${ch}" selected>${ch}</option>`}
        </select><span class="sc-ch-unit">${t('sc.chSuffix')}</span>
      </label>
      <button class="btn icon sm danger ghost" data-action="vdev-del" data-uid="${esc(n.ref.uid)}" data-node="${n.id}"
        title="${t('sc.deleteDevice')}" aria-label="${t('sc.deleteDevice')}">${tiny(ICON.trash, 13)}</button>
    </div>` : '';
  const meterSide = (kind, title) => `
    <div class="sc-meter" aria-label="${title}">
      <span class="sc-tag">${title}</span>
      <span class="dm"><i data-meter="nd-${n.id}-${kind}-L"></i></span>
      <span class="dm"><i data-meter="nd-${n.id}-${kind}-R"></i></span>
    </div>`;
  return `
  <div class="card kind-soundcard has-in-ports ${isTransient(n) ? 'unpinned' : ''}" role="group" aria-label="${esc(nodeLabel(n))}" style="left:${pos.x}px;top:${pos.y}px" data-node="${n.id}">
    ${portsHtml(n, 'in')}
    ${nodeHeadHtml(n, ICON.wave, nodeLabel(n))}
    ${chCtl}
    ${ctl}
    ${meterSide('play', t('sc.play'))}
    ${meterSide('cap', t('sc.capture'))}
    ${portsHtml(n, 'out')}
  </div>`;
}

function procNodeHtml(n) {
  const icon = kindIcon[n.kind];
  const muted = n.params.muted;
  const vol = n.params.volume;
  const pos = nodePos(selectedProfile(), n);
  let body = '';
  if (n.kind === 'mixer') {
    // 混音器：唯一输出端口；每个输入端口一条音量；只有输出侧有能量条
    const chans = [2, 4, 6, 8];
    const gains = n.params.inputGains || [];
    body = `
      <div class="card-controls">
        <label class="hint sc-ch">
          <select data-action="proc-inchannels" aria-label="${t('mixer.inputs')}">
            ${chans.map((c) => `<option value="${c}" ${c === n.inChannels ? 'selected' : ''}>${c}</option>`).join('')}
          </select><span class="sc-ch-unit">${t('sc.chSuffix')}</span>
        </label>
      </div>
      <div class="mix-gains">
        ${Array.from({ length: n.inChannels }, (_, c) => `
          <div class="mix-gain-row" data-port-row="${c}">
            <span class="mg-l">${n.inChannels <= 2 && c < 2 ? (c === 0 ? 'L' : 'R') : c + 1}</span>
            <input type="range" min="0" max="100" value="${pct(gains[c] ?? 1)}" data-action="mixgain" data-node="${n.id}" data-port="${c}"
              data-default="100" style="--fill:${pct(gains[c] ?? 1)}%" aria-label="${t('mixer.gainAria', { n: c + 1 })}" />
            <span class="mg-v">${pct(gains[c] ?? 1)}%</span>
          </div>`).join('')}
      </div>`;
  } else if (n.kind === 'filter') {
    const ft = n.params.filterType || 'gain';
    body = `
      <div class="filter-row">
        <select data-action="filter-type" aria-label="${t('filter.type')}">
          <option value="gain" ${ft === 'gain' ? 'selected' : ''}>${t('filter.gain')}</option>
          <option value="lowpass" ${ft === 'lowpass' ? 'selected' : ''}>${t('filter.lowpass')}</option>
          <option value="highpass" ${ft === 'highpass' ? 'selected' : ''}>${t('filter.highpass')}</option>
        </select>
        ${ft !== 'gain' ? `
        <input type="range" min="0" max="${FREQ_STEPS}" step="1" value="${freqToSlider(n.params.freq ?? 1000)}" data-action="filter-freq" data-node="${n.id}"
          data-default="${freqToSlider(1000)}" aria-valuetext="${freqText(n.params.freq ?? 1000)}Hz"
          style="--fill:${(freqToSlider(n.params.freq ?? 1000) / FREQ_STEPS * 100).toFixed(0)}%" aria-label="${t('filter.freq')}" />
        <span class="fr-val">${freqText(n.params.freq ?? 1000)}</span>` : ''}
      </div>`;
  } else if (n.kind === 'separator') {
    // 分离器：档位选择 + 选中档指标（SDR/延迟/RTF）+ 输出说明（4 单声道 stem 端口）。
    // 选项标签保持短（长标注会把节点卡撑爆）；指标随选中档动态显示在下方一行。
    // 下拉只列本机开放的档位（Intel Mac 仅 eco 与 saver）；节点记的档位没开放时按默认档显示与运行。
    const offered = sepOffered();
    const preset = sepShown(n);
    const table = offered.length < Object.keys(SEP_PRESET_META).length ? SEP_PRESET_META_INTEL : SEP_PRESET_META;
    const meta = table[preset] || SEP_PRESET_META[preset] || SEP_PRESET_META.eco;
    body = `
      <div class="filter-row">
        <select data-action="sep-preset" data-node="${n.id}" aria-label="${t('sep.preset')}">
${offered.map((v) => `          <option value="${v}" ${preset === v ? 'selected' : ''}>${t('sep.preset.' + v)}</option>`).join('\n')}
        </select>
      </div>
      <div class="sep-meta"><span class="hint">${t('sep.metrics', { sdr: meta[0], ms: meta[1], rtf: meta[2] })}</span></div>
      <div class="sep-meta"><span class="hint">${t('sep.stems')}</span></div>`;
  } else if (n.kind === 'block') {
    // Block 实例：内嵌子图（v1 不透出内部参数；右键可解散回画布）
    const d = n.block || {};
    body = `
      <div class="block-meta">
        <span class="hint">${t('block.meta', { n: (d.nodes || []).length, i: (d.inputs || []).length, o: (d.outputs || []).length })}</span>
      </div>`;
  } else if (n.kind === 'plugin') {
    // 第三方/系统插件（clap/au/lv2）：参数面板入口；音量=后增益（与滤波器同位）；通道数看端口端点，不放副标
    const meta = (state.plugins?.plugins || []).find((x) => (x.format || 'clap') === n.ref?.format && (x.path || '') === (n.ref?.path || '') && x.id === n.ref?.pluginId);
    body = `
      <div class="card-controls">
        <button class="btn sm" data-action="plug-params" data-node="${n.id}" aria-label="${t('plugin.paramsBtn')}">
          ${ICON.knobs} ${t('plugin.paramsBtn')}
        </button>
        <button class="btn sm ${state.pluginGui[n.id] ? 'toggled' : ''}" data-action="plug-native" data-node="${n.id}"
          title="${t('plugin.nativeTip')}" aria-label="${t('plugin.nativeBtn')}" aria-pressed="${state.pluginGui[n.id] ? 'true' : 'false'}">
          ${ICON.win} ${t('plugin.nativeBtn')}
        </button>
        ${meta ? '' : `<span class="pp-miss" title="${t('plugin.metaMissing')}">${ICON.warn}</span>`}
      </div>`;
  } else if (n.kind === 'recorder') {
    const rec = state.recordings.find((r) => r.nodeId === n.id);
    const chans = [1, 2, 4, 6, 8]; // 声道数可配置（默认 2；录音中锁定防通道错位）
    body = `
      <div class="card-controls">
        <label class="hint sc-ch">
          <select data-action="proc-inchannels" aria-label="${t('rec.channels')}" ${rec ? 'disabled' : ''}>
            ${chans.map((c) => `<option value="${c}" ${c === n.inChannels ? 'selected' : ''}>${c}</option>`).join('')}
          </select><span class="sc-ch-unit">${t('sc.chSuffix')}</span>
        </label>
      </div>
      <div class="card-controls">
        <button class="btn sm rec ${rec ? 'toggled' : ''}" data-action="rec" data-node="${n.id}"
          aria-label="${rec ? t('rec.stopAria') : t('rec.button')}" ${rec ? 'aria-live="polite"' : ''}>
          ${rec ? `${ICON.stop}<span class="rec-time" data-rec-time>${recTimeText(rec.ms)}</span>` : `${ICON.rec} ${t('rec.button')}`}
        </button>
        ${rec ? `<span class="rec-state">${t('rec.recording')}</span>` : ''}
        <button class="btn sm ghost" data-action="rec-files" data-node="${n.id}" title="${t('rec.files')}" aria-label="${t('rec.files')}">${tiny(ICON.folder, 13)}</button>
      </div>`;
  }
  const meterBars = n.kind === 'mixer' ? 1 : 2;
  // 插件加载失败（降级直通）：标题旁警示徽标 —— 效果器实际不生效，用户必须知道
  const bypass = state.pluginErrors?.[n.id];
  const badge = bypass ? `<span class="bypass-badge" title="${esc(t('plugin.bypassTitle', { msg: bypass }))}">${t('plugin.bypass')}</span>` : '';
  return `
  <div class="pnode kind-${n.kind} ${muted ? 'muted' : ''} ${isTransient(n) ? 'unpinned' : ''}" role="group" aria-label="${esc(nodeLabel(n))}" style="left:${pos.x}px;top:${pos.y}px" data-node="${n.id}" data-proc>
    ${portsHtml(n, 'in')}
    ${portsHtml(n, 'out')}
    ${nodeHeadHtml(n, icon, nodeLabel(n), badge)}
    <div class="pnode-body">
      ${body}
      ${n.kind !== 'recorder' && n.kind !== 'mixer' && n.kind !== 'block' ? volRowHtml({
        vol, muted, ariaName: nodeLabel(n), muteTitle: t('node.muteTitle'),
        volAttrs: `data-action="vol" data-node="${n.id}"`,
        muteAttrs: `data-action="mute" data-node="${n.id}"`,
      }) : ''}
      ${meterHtml(n, meterBars, n.kind === 'mixer' ? t('node.levelOut') : t('node.level'))}
    </div>
  </div>`;
}

function freqText(f) {
  return f >= 1000 ? `${(f / 1000).toFixed(1)}k` : `${Math.round(f)}`;
}

/* 频率滑杆 = 真对数刻度（20Hz–20kHz 映射滑杆 0–1000）：拇指位置与听感一致，低频段
 * 不再挤在最左端不可调；--fill 与拇指自此同源（此前 fill 按对数、拇指按线性，两者错位）。 */
const FREQ_STEPS = 1000;
const freqToSlider = (f) => Math.round(Math.log10(Math.min(20000, Math.max(20, Number(f) || 20)) / 20) / 3 * FREQ_STEPS);
const sliderToFreq = (v) => {
  const f = 20 * Math.pow(10, (Number(v) / FREQ_STEPS) * 3);
  return f < 100 ? Math.round(f * 10) / 10 : f < 1000 ? Math.round(f) : Math.round(f / 10) * 10;
};

/** 未固定（临时）节点：虚框显示，活动停止自动隐藏 —— 手动与自动来源一致（AutoLife 回收
 *  不分来源，视觉也应一个维度一个表达：固定 = 实框常驻，未固定 = 虚框临时）。
 *  tone/system 是非活动驱动的常驻源（不参与回收），不标虚框；处理节点不参与固定。 */
const isTransient = (n) => !n.params?.pinned
  && (n.kind === 'input' || n.kind === 'application' || n.kind === 'device' || n.kind === 'soundcard');

/* ---------------- 空状态 / 模板 ---------------- */

function emptyStateHtml(opts = {}) {
  /* 任务启动页（Guided 层）：新手想到的是任务不是节点图；每张任务卡带步骤预览，
   * 点击建图并由 HUD 接管引导。唯一的任务入口 —— 无配置态与空画布态共用本层，
   * 画布变体只追加「一键试听」与迷你图例（空白入口仅无配置态需要，空画布本来就在）。 */
  const card = (id, icon, tint, nameKey, descKey, steps) => `
  <div class="template-card" data-action="template" data-t="${id}" role="button" tabindex="0">
    <span class="t-icon" style="color:${tint}">${icon}</span>
    <span class="t-name">${t(nameKey)}</span>
    <span class="t-desc">${t(descKey)}</span>
    <span class="t-steps">${steps.map((sk, i) => `<span class="t-step${i === 0 ? ' current-hint' : ''}"><i>${i + 1}</i>${t(sk)}</span>`).join('')}</span>
  </div>`;
  const tasks = `
    <div class="template-grid">
      ${card('app', ICON.app, 'var(--kind-application)', 'tpl.app.name', 'tpl.app.desc', GOALS['route-app'].steps.map(({ key }) => key))}
      ${card('sys', ICON.cast, 'var(--kind-system)', 'tpl.sys.name', 'tpl.sys.desc', state.platform === 'windows' ? ['windows.systemStep1', 'windows.systemStep2'] : ['goal.obsCard.s1', 'goal.obsCard.s2'])}
      ${card('podcast', ICON.mic, 'var(--kind-input)', 'tpl.podcast.name', 'tpl.podcast.desc', ['goal.podcast.s1', 'goal.podcast.s2', 'goal.podcast.s3'])}
    </div>`;
  if (opts.canvas) {
    const hasOut = (state.physical.outputs || []).some((x) => !x.virtual);
    return `
  <div class="empty">
    <span class="hero-badge">${tiny(ICON.wave, 12)} ${t('empty.badge')}</span>
    <div class="big">${t('empty.heroTitle')}</div>
    <div class="sub">${t('empty.heroSub')}</div>
    ${tasks}
    <button class="btn sm primary" data-action="demo-listen">${ICON.wave} ${t('canvas.demoListen')}</button>
    <div class="ce-hint">${hasOut ? t('canvas.demoHint') : t('canvas.demoNoOut')}</div>
    <div class="ce-legend"><span class="lg-line lg-user"></span>${t('legend.userShort')}<span class="lg-line lg-sys"></span>${t('legend.sysShort')}</div>
  </div>`;
  }
  return `
  <div class="empty">
    <span class="hero-badge">${tiny(ICON.wave, 12)} ${t('empty.badge')}</span>
    <div class="big">${t('empty.heroTitle')}</div>
    <div class="sub">${t('empty.heroSub')}</div>
    ${tasks}
    <div class="blank-entry">${t('empty.blankLead')}<button data-action="template" data-t="blank">${t('tpl.blank.name')} →</button></div>
  </div>`;
}

/** 未生效配置上的首次建图动作 = 生效时刻：全新 Profile 不再创建即激活（创建即激活
 *  会在启动页还没看清时就被 AutoLife 铺满播放中的应用/设备，还会立刻掐断原配置的
 *  声音）。用户真正开始搭图（落节点/连线/试听）才激活 —— AutoLife 从此接管自动放置。
 *  幂等：已生效直接返回；本地即时回写 activeId，不等 SSE（同动作内后续步骤可见）。 */
async function ensureActive(p, { silent = false } = {}) {
  if (!p || isActive(p)) return;
  await api('PATCH', `/api/profiles/${p.id}`, { active: true });
  state.activeId = p.id;
  if (!silent) toast(t('toast.autoActivated'));
}

async function applyTemplate(id) {
  await doAction(async () => {
    if (id === 'blank') {
      // 空白 = 真正从零开始（不再 seed 演示节点/另建虚拟声卡）；空画布自带启动页引导。
      // 创建不激活：保持干净启动页（AutoLife 不铺节点、不打断原配置声音），
      // 用户落第一个节点/连线时 ensureActive 自动生效。
      const p = await api('POST', '/api/profiles', { name: t('profile.defaultName', { n: state.profiles.length + 1 }) });
      state.selectedId = p.id;
      toast(t('toast.blankCreated'));
      render(); // 不等 SSE 广播，画布/胶囊立即切到新配置
      return;
    }
    if (id === 'podcast') {
      const p = await api('POST', '/api/profiles', { name: t('tpl.podcast.name') });
      state.selectedId = p.id;
      const mic0 = state.physical.inputs.find((x) => !x.virtual) || state.physical.inputs[0];
      const spk = state.physical.outputs.find((x) => !x.virtual) || state.physical.outputs[0];
      if (!mic0 || !spk) throw new Error(t('toast.noPhysical'));
      // 新 Profile 内累积占位（POST 返回的 p 是快照，不随 addNode 更新）。
      // 起点沿用历史坐标（HUD 悬浮时代第一列曾从 y=240 起避开左上浮层；HUD 已停靠
      // 左旁栏不再覆盖画布，坐标保留只维持模板版式稳定）。
      const placed = [];
      const spot = (x, y, w, h) => { const s = findFreeSpot(x, y, placed, { w, h }); placed.push({ x: s.x, y: s.y, w, h }); return s; };
      const s1 = spot(36, 240, 230, 170);
      const s2 = spot(390, 36, 230, 260);
      const s3 = spot(780, 36, 230, 170);
      const src = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'input', device: { id: mic0.id, name: mic0.name }, pinned: true, volume: 0.85, x: s1.x, y: s1.y });
      const mix = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'mixer', name: t('tpl.podcast.mixerName'), pinned: true, x: s2.x, y: s2.y });
      const out = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'device', device: { id: spk.id, name: spk.name }, pinned: true, volume: 0.9, x: s3.x, y: s3.y });
      await connectAll(p.id, src, mix);
      await connectAll(p.id, mix, out);
      await api('PATCH', `/api/profiles/${p.id}`, { active: true });
      setGoal(p.id, 'podcast');
      toast(t('toast.podcastReady'));
      return;
    }
    if (id === 'app') {
      const p = await api('POST', '/api/profiles', { name: t('tpl.app.name') });
      await refreshProfiles();
      state.selectedId = p.id;
      setGoal(p.id, 'route-app');
      render();
      await openAddPopover('#topbar-search', 'app');
      return;
    }
    if (id === 'sys') {
      const p = await api('POST', '/api/profiles', { name: t('tpl.sys.name') });
      state.selectedId = p.id;
      try {
        await api('POST', '/api/system-audio', { action: 'on', profileId: p.id });
        if (state.platform !== 'windows') setGoal(p.id, 'obs-card');
        toast(t('toast.sysReady'));
      } catch (err) {
        toast(t('toast.sysFail', { err: esc(err.message) }), { err: true });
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
      if (!/已存在|exists/i.test(err.message)) console.warn('connectAll:', err.message, from.id, '->', to.id);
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
  if (node.kind === 'midi' || node.kind === 'seq') {
    // 画布上唯一的乐器插件 → 自动接 MIDI 线（多个乐器时让用户自己选）
    const instruments = p.nodes.filter((n) => n.kind === 'plugin' && n.ref?.notes);
    if (instruments.length === 1) {
      await api('POST', `/api/profiles/${p.id}/edges`, {
        from: { node: node.id, ch: 0 }, to: { node: instruments[0].id, ch: 0 }, midi: true,
      }).catch(() => {}); // 已有同线等失败静默（自动接线是锦上添花）
    }
    return;
  }
  if (node.type === 'source') {
    const targets = p.nodes.filter((n) => n.id !== node.id && inPorts(n) > 0);
    if (targets.length === 1) await connectAll(p.id, node, targets[0]);
  } else if (node.type === 'output' || node.kind === 'recorder') {
    const feeders = p.nodes.filter((n) => n.id !== node.id && outPorts(n) > 0 && !p.edges.some((e) => e.from.node === n.id));
    if (feeders.length === 1) await connectAll(p.id, feeders[0], node);
  }
}

/* ---------------- flows：绿线（用户路由） + 琥珀线（系统默认音频流） ---------------- */

const SVGNS = 'http://www.w3.org/2000/svg';
let flowEls = {}; // key -> { g, path, glow, dot, len, phase, fromNode }
let sourceErrSeen = null; // nodeId|message -> 上次 toast 时刻（source-error 事件节流）
let pluginErrSeen = null; // nodeId|message -> 上次 toast 时刻（plugin-status 事件节流）

/** 节点是否真的有音频流（图真实反映：实线 = 流已建立，虚线 = 期望流）：
 *  流的存在只看端点与上游连通 —— 节点/连线静音 = 0 数据流（灰实线），不算断流。
 *  应用节点 = 正在播放（有 tap 流）；tone/player/seq = 播放开关；
 *  input/system = 设备在核内可解析（采集端点随编译建立）；
 *  输出设备 = 设备可解析；处理节点 = 上游任一连线来自 live 节点。
 *  已激活的流即使数据全 0（静音音频/数字静音）也保持流动。 */
function computeLive(p, byId) {
  const live = new Map();
  const isLive = (n, seen) => {
    if (live.has(n.id)) return live.get(n.id);
    if (seen.has(n.id)) return false;
    seen.add(n.id);
    let v = false;
    if (n && !nodeAudioError(n)) {
      if (n.kind === 'application') {
        const info = state.apps.find((a) => a.name === n.ref?.name);
        v = !!info?.playing;
      } else if (n.kind === 'tone' || n.kind === 'player' || n.kind === 'seq') {
        v = !!n.params.on; // 信号发生器/播放器/音序器：播放开关即「有流」（源节点，无上游）
      } else if (n.kind === 'input' || n.kind === 'system') {
        v = !!(state.physical.inputs || []).some((x) => x.id === n.ref?.id);
      } else if (n.type === 'output') {
        v = !!(state.physical.outputs || []).some((x) => x.id === n.ref?.id);
      } else if (n.type === 'soundcard') {
        v = !!(state.physical.cards || []).some((x) => (n.ref?.uid && x.uid === n.ref.uid) || x.id === n.ref?.id);
      } else {
        v = p.edges.some((e) => e.to.node === n.id && isLive(byId.get(e.from.node), seen));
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
  if (!field || !svg) return;
  const svgBox = svg.getBoundingClientRect();
  if (!svgBox.width && !svgBox.height) return;
  const base = field.getBoundingClientRect();
  svg.setAttribute('width', field.scrollWidth);
  svg.setAttribute('height', field.scrollHeight);
  const alive = new Set();
  const p = selectedProfile();
  if (!p) { pruneFlows(alive); return; }
  const byId = new Map(p.nodes.map((n) => [n.id, n]));
  // 未生效配置不编译进核 —— 其用户连线一律无流（虚线待命）；琥珀线是系统默认流
  // （应用默认输出/系统录音），与配置是否生效无关，按实际播放/录音状态绘制。
  const live = isActive(p) ? computeLive(p, byId) : new Map();

  // 绿线：用户创建的音频流（profile.edges）。点击 = 选中，双击 = 静音/恢复；悬停 = 操作浮层。
  // 流存在（上游 live 且未静音）= 实线 + 动画（有信号着色，0 数据灰）；无流 = 虚线。
  for (const edge of p.edges) {
    const isMidi = edge.midi === true;
    const fromEl = isMidi ? $(`[data-port="${edge.from.node}:out:m"]`) : portEl(edge.from.node, 'out', edge.from.ch);
    const toEl = isMidi ? $(`[data-port="${edge.to.node}:in:m"]`) : portEl(edge.to.node, 'in', edge.to.ch);
    if (!fromEl || !toEl) continue;
    const a = centerOf(fromEl, base);
    const b = centerOf(toEl, base);
    const fromNode = byId.get(edge.from.node);
    const toNode = byId.get(edge.to.node);
    const edgeMuted = edge.muted === true;
    // 源节点静音（含设备系统静音）= 0 数据流：连线同色变浅（实线/虚线、动画保持）
    const nodeMuted = isNodeMuted(fromNode);
    const label = (fromNode && toNode
      ? (isMidi
        ? t('flow.midi', { a: nodeLabel(fromNode), b: nodeLabel(toNode) })
        : t('flow.user', {
            a: nodeLabel(fromNode), ch: portLabel(outPorts(fromNode), edge.from.ch),
            b: nodeLabel(toNode), ch2: portLabel(inPorts(toNode), edge.to.ch),
          }))
      : t('flow.fallback')) + (edgeMuted || nodeMuted ? t('flow.mutedSuffix') : '');
    // 悬停浮层用短名（A → B）：通道号在画布端口上本来可见，浮层只留一眼可读的脉络
    const short = (fromNode && toNode
      ? (isMidi
        ? t('flow.midi', { a: nodeLabel(fromNode), b: nodeLabel(toNode) })
        : t('flow.userShort', { a: nodeLabel(fromNode), b: nodeLabel(toNode) }))
      : t('flow.fallback')) + (edgeMuted || nodeMuted ? t('flow.mutedSuffix') : '');
    upsertFlow(edge.id, {
      type: 'user', variant: isMidi ? 'midi' : '', x1: a.x, y1: a.y, x2: b.x, y2: b.y, svg, label, short,
      from: edge.from.node, to: edge.to.node, edgeId: edge.id, muted: edgeMuted || nodeMuted,
      stream: isMidi ? isActive(p) : !!live.get(edge.from.node), syncKey: `${edge.from.node}->${edge.to.node}`,
    });
    alive.add(edge.id);
  }

  // 琥珀线（系统默认音频流，不可删除；默认输出端口自动连接，不支持手动）：
  // 1) 正在播放的应用 → 从默认输出端口（上层）到其实际播放去向设备节点（outputDeviceInfo；
  //    无归因则系统默认输出）。着色依据开关状态：开 = 琥珀 / 关 = 灰（0 数据），动画照常。
  //    未播放 = 无系统流 → 端口与连线隐藏。
  // 目标设备节点解析：输出表或声卡表（虚拟双向设备 = soundcard 合一节点）
  const cardEntryByHw = (hwId) => (state.physical.cards || []).find((x) => String(x.hwId) === String(hwId));
  const targetNodeForHw = (hwId) => {
    const entry = (state.physical.outputs || []).find((x) => String(x.hwId) === String(hwId));
    if (entry) return byId.get(p.nodes.find((m) => m.kind === 'device' && m.ref?.id === entry.id)?.id);
    const card = cardEntryByHw(hwId);
    if (card) return byId.get(p.nodes.find((m) => m.kind === 'soundcard' && ((m.ref?.uid && card.uid && m.ref.uid === card.uid) || m.ref?.id === card.id))?.id);
    return null;
  };
  const defOut = state.physical.outputs.find((o) => o.default) || (state.physical.cards || []).find((c) => c.default);
  const defNode = defOut ? targetNodeForHw(defOut.hwId) : null;
  for (const n of p.nodes) {
    if (n.kind !== 'application') continue;
    const info = state.apps.find((a) => a.name === n.ref?.name);
    if (!info?.playing) continue; // 无播放 = 无系统流 → 端口与连线隐藏
    const origOn = n.ref.muteOriginal !== true;
    // 播放去向：进程归因的输出设备（缺画布节点时兜底默认输出）
    const targets = [];
    for (const d of ((info.outputDeviceInfo || []).slice(0, 4))) {
      const node = targetNodeForHw(d.id);
      if (node && !targets.includes(node)) targets.push(node);
    }
    if (!targets.length && defNode) targets.push(defNode);
    for (const tNode of targets) {
      const chans = Math.min(2, inPorts(tNode));
      for (let ch = 0; ch < chans; ch++) {
        // 端口合并：系统流锚定应用的同一出端口；端口缺失（未渲染等）兜底卡片右缘
        const fromEl = portEl(n.id, 'out', ch);
        const toEl = portEl(tNode.id, 'in', ch);
        if (!toEl) continue;
        let a;
        if (fromEl) {
          a = centerOf(fromEl, base);
        } else {
          const r = $(`.card[data-node="${n.id}"]`)?.getBoundingClientRect();
          if (!r) continue;
          a = { x: r.right - base.left, y: r.top - base.top + r.height / 2 };
        }
        const b = centerOf(toEl, base);
        upsertFlow(`vsys-${n.id}-${tNode.id}-${ch}`, {
          type: 'vsys', x1: a.x, y1: a.y, x2: b.x, y2: b.y, svg,
          label: t('flow.vsys', { app: n.ref.name, dev: tNode.ref.name }) + (origOn ? '' : t('flow.mutedSuffix')),
          short: t('flow.vsysShort', { app: n.ref.name, dev: tNode.ref.name }) + (origOn ? '' : t('flow.mutedSuffix')),
          from: n.id, to: tNode.id, muted: !origOn, stream: true, syncKey: `vsys-${n.id}-${tNode.id}`,
        });
        alive.add(`vsys-${n.id}-${tNode.id}-${ch}`);
      }
    }
  }

  // 2) 输入设备 ⇢ 正在录音的应用（系统录音链路，系统真实路径）。双击/浮层/右键 = 静音该声卡输入。
  //    应用节点无输入端口（直连送音不可实现已禁用）—— 琥珀线锚定到卡片左缘（下层区域）。
  const appAnchor = (nodeId) => {
    const card = $(`.card[data-node="${nodeId}"]`);
    if (!card) return null;
    const r = card.getBoundingClientRect();
    return { x: r.left - base.left, y: r.top - base.top + r.height * 0.72 };
  };
  for (const a of state.apps) {
    if (!a.recording) continue;
    const appNode = p.nodes.find((n) => n.kind === 'application' && n.ref?.name === a.name);
    if (!appNode) continue;
    for (const info of (a.inputDeviceInfo || []).slice(0, 2)) {
      let entry = (state.physical.inputs || []).find((x) => String(x.hwId) === String(info.id));
      let devNode = entry && p.nodes.find((n) => n.kind === 'input' && n.ref?.id === entry.id);
      if (!devNode) {
        // 录音来源是虚拟双向设备 → soundcard 合一节点（出端口 = 采集侧）
        const card = cardEntryByHw(info.id);
        if (card) {
          entry = card;
          devNode = p.nodes.find((n) => n.kind === 'soundcard' && ((n.ref?.uid && card.uid && n.ref.uid === card.uid) || n.ref?.id === card.id));
        }
      }
      if (!devNode || devNode.id === appNode.id) continue;
      const muted = !!entry.inputMuted;
      const chans = Math.max(1, Math.min(info.channels || 2, outPorts(devNode)));
      for (let ch = 0; ch < chans; ch++) {
        const fromEl = portEl(devNode.id, 'out', ch);
        const recPortEl = $(`[data-recport="${appNode.id}:${ch}"]`);
        const anchor = recPortEl ? centerOf(recPortEl, base) : appAnchor(appNode.id);
        if (!fromEl || !anchor) continue;
        const c1 = centerOf(fromEl, base);
        upsertFlow(`live-${a.pid}-${info.id}-${ch}`, {
          type: 'live', x1: c1.x, y1: c1.y, x2: anchor.x, y2: anchor.y, svg,
          label: t('flow.live', {
            app: a.name, dev: info.name,
            ch: info.channels ? t('flow.chInfo', { n: info.channels, rate: freqText(info.rate) }) : '',
          }) + (muted ? t('flow.mutedSuffix') : ''),
          short: t('flow.liveShort', { app: a.name, dev: info.name }) + (muted ? t('flow.mutedSuffix') : ''),
          from: devNode.id, to: appNode.id, muted, hwId: info.id, stream: true,
          syncKey: `live-${a.pid}-${info.id}`,
        });
        alive.add(`live-${a.pid}-${info.id}-${ch}`);
      }
    }
  }
  pruneFlows(alive);
}

const portEl = (nodeId, dir, ch) => $(`[data-port="${nodeId}:${dir}:${ch}"]`);

/** 节点是否处于静音（含设备节点的系统静音）—— 静音 = 0 数据流：其连线同色变浅。
 *  应用/系统/处理节点看 params.muted；输入设备看声卡输入静音（inputMuted），
 *  输出设备看系统输出静音（outMuted）。 */
function isNodeMuted(n) {
  if (!n) return false;
  if (n.params?.muted) return true;
  if (n.kind === 'input') {
    const e = (state.physical.inputs || []).find((x) => x.id === n.ref?.id);
    return !!e?.inputMuted;
  }
  if (n.type === 'output') {
    const e = (state.physical.outputs || []).find((x) => x.id === n.ref?.id);
    return !!e?.outMuted;
  }
  if (n.type === 'soundcard') {
    const e = (state.physical.cards || []).find((x) => (n.ref?.uid && x.uid === n.ref.uid) || x.id === n.ref?.id);
    return !!(e?.inputMuted || e?.outMuted);
  }
  return false;
}

function centerOf(el, base) {
  const r = el.getBoundingClientRect();
  return { x: (r.left + r.width / 2 - base.left) / canvasZoom, y: (r.top + r.height / 2 - base.top) / canvasZoom };
}

/** 连线对象：type ∈ user|vsys|live 决定颜色与点击行为（绿=用户可删，红=系统默认流）。
 *  stream = 音频流是否存在：存在 → 实线 + 流动动画；不存在 → 虚线灰（路径待命，无动画）。
 *  muted = 静音状态（决定灰/着色，与电平无关；也用于点击切换语义）。
 *
 *  retained-mode：EdgePool 按 key 复用 <g>（只更新 d/class/label/dot），
 *  不随 render 全量重建 —— 悬停态跨渲染保留；动画相位/平滑电平（acc/disp）连续，
 *  SSE 高频刷新（音量拖动、meters）不再闪烁归零。 */
const edgePool = new Map(); // key -> { g, glow, path, hit }
let poolSvg = null; // edgePool 当前挂载的 svg（renderMain 重建 svg 后整体失效）

function upsertFlow(key, { type, variant = '', x1, y1, x2, y2, svg, label, short = '', from, to, edgeId = '', hwId = '', muted = false, stream = true, syncKey = '' }) {
  const dx = Math.max(26, Math.min(120, Math.abs(x2 - x1) * 0.5));
  const dstr = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
  if (poolSvg !== svg) { // svg 被重建（renderMain）→ 池内元素全部失效
    for (const { g } of edgePool.values()) g.remove();
    edgePool.clear();
    poolSvg = svg;
  }
  let entry = edgePool.get(key);
  if (!entry) {
    const g = document.createElementNS(SVGNS, 'g');
    g.classList.add('flow-g');
    const glow = document.createElementNS(SVGNS, 'path');
    glow.setAttribute('class', `flow-glow flow-${type}${variant ? ` flow-${variant}` : ''}`);
    const path = document.createElementNS(SVGNS, 'path');
    path.setAttribute('class', `flow-path flow-${type}${variant ? ` flow-${variant}` : ''}`);
    const hit = document.createElementNS(SVGNS, 'path');
    hit.setAttribute('class', 'flow-hit');
    hit.setAttribute('tabindex', '0');
    hit.setAttribute('role', 'button');
    g.append(glow, path, hit);
    g.dataset.key = key;
    g.dataset.flowType = type;
    g.dataset.from = from || '';
    g.dataset.to = to || '';
    g.dataset.edgeId = edgeId;
    g.dataset.hwId = hwId === '' ? '' : String(hwId);
    svg.appendChild(g);
    entry = { g, glow, path, hit };
    edgePool.set(key, entry);
  }
  const { g, glow, path, hit } = entry;
  glow.setAttribute('d', dstr);
  path.setAttribute('d', dstr);
  hit.setAttribute('d', dstr);
  g.classList.toggle('line-muted', muted);
  g.classList.toggle('no-stream', !stream);
  g.dataset.label = label || ''; // 全称：aria 与右键菜单标题用（读屏/菜单要通道细节）
  g.dataset.short = short || label || ''; // 短名：悬停浮层用（一眼读，通道细节在画布上本来可见）
  g.dataset.muted = muted ? '1' : '';
  hit.setAttribute('aria-label', label || t('flow.conn'));
  // 圆点只在有流时存在（虚线待命无动画）
  let dot = g.querySelector('.flow-dot');
  if (stream && !dot) {
    dot = document.createElementNS(SVGNS, 'circle');
    dot.setAttribute('r', '2.6');
    dot.setAttribute('class', 'flow-dot');
    g.insertBefore(dot, hit);
  } else if (!stream && dot) {
    dot.remove();
    dot = null;
  }
  if (!stream) { delete flowEls[key]; return; }
  // acc = 流动相位（按帧推进）；disp = 平滑电平（只影响速度与辉度，不隐藏动画）；
  // syncKey = 同组连线（同一连接的各声道）共享相位 → 左右声道动画完全同步
  let h = 0;
  for (const ch of (syncKey || key)) h = (h * 31 + ch.charCodeAt(0)) % 997;
  const prev = flowEls[key];
  flowEls[key] = {
    g, path, glow, dot,
    len: path.getTotalLength(),
    acc: prev?.acc ?? h / 997, // 保留旧相位 —— 路径未变时动画不跳变
    disp: prev?.disp ?? 0,
  };
}

/** 移除本轮不存在的连线（Profile 切换/边删除/系统流消失）。 */
function pruneFlows(aliveKeys) {
  for (const [key, { g }] of edgePool) {
    if (!aliveKeys.has(key)) { g.remove(); edgePool.delete(key); delete flowEls[key]; }
  }
}

/** 已连接的端口加实心标记。 */
function markConnectedPorts() {
  const p = selectedProfile();
  if (!p) return;
  $$('.port').forEach((el) => el.classList.remove('connected'));
  for (const e of p.edges) {
    if (e.midi) {
      $(`[data-port="${e.from.node}:out:m"]`)?.classList.add('connected');
      $(`[data-port="${e.to.node}:in:m"]`)?.classList.add('connected');
      continue;
    }
    portEl(e.from.node, 'out', e.from.ch)?.classList.add('connected');
    portEl(e.to.node, 'in', e.to.ch)?.classList.add('connected');
  }
}

/* hover 连线：高亮两端卡片 + 压暗无关连线（聚焦模式）+ 浮动操作条（静音；用户连线另有「断开」） */
let hoverFlow = null; // { type, edgeId, hwId, from } —— tooltip 按钮/双击静音的目标
function activateFlow(hitEl, at = null) {
  const g = hitEl.closest('.flow-g');
  const svg = $('#flow-svg');
  if (!svg || !g) return;
  $$('.flow-g', svg).forEach((x) => x.classList.remove('hovered'));
  g.classList.add('hovered');
  svg.classList.add('flow-focus'); // 其余连线压暗 —— 交叉密集时看清当前这一条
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
    // 鼠标移入 tooltip（去点「静音/断开」）时保持显示；移出才隐藏
    tip.addEventListener('mouseenter', () => clearTimeout(tip._hideT));
    tip.addEventListener('mouseleave', () => hideTipSoon(tip, 0));
  }
  clearTimeout(tip._hideT);
  const isUser = g.dataset.flowType === 'user';
  const muted = g.dataset.muted === '1';
  hoverFlow = { type: g.dataset.flowType, edgeId: g.dataset.edgeId || null, hwId: g.dataset.hwId || '', from: g.dataset.from || '' };
  // 操作钮在文字左侧：浮层贴指针右上展开，静音/断开离光标最近，一步即达
  tip.innerHTML = `<button class="tip-act" data-tip-mute aria-label="${muted ? t('flow.unmute') : t('flow.mute')}" title="${muted ? t('flow.unmute') : t('flow.mute')}">${tiny(muted ? ICON.speaker : ICON.speakerOff, 12)}</button>
    ${isUser ? `<button class="tip-del" data-tip-del aria-label="${t('flow.disconnect')}" title="${t('flow.disconnect')}">${tiny(ICON.x, 12)}</button>` : ''}
    <span class="tip-text">${esc(g.dataset.short || g.dataset.label)}</span>`;
  tip.classList.add('with-action');
  tip.style.display = 'flex';
  if (at) {
    // 贴指针展开（先渲染后测量）：右上优先，贴边翻面/下移 —— 静音/断开就在手边，
    // 不再固定在线条上方中点（长线中段得横穿画布才够得到按钮）
    const tw = tip.offsetWidth, th = tip.offsetHeight;
    let x = at.x + 14, y = at.y - th - 12;
    if (y < 8) y = at.y + 18;
    if (x + tw > window.innerWidth - 8) x = Math.max(8, at.x - tw - 14);
    tip.style.left = x + 'px';
    tip.style.top = y + 'px';
  } else {
    // 键盘聚焦（无指针坐标）：退回线条上方居中
    const r = hitEl.getBoundingClientRect();
    tip.style.left = Math.min(window.innerWidth - 260, r.left + r.width / 2) + 'px';
    tip.style.top = Math.max(8, r.top - 34) + 'px';
  }
}
function hideTipSoon(tip, ms = 140) {
  clearTimeout(tip._hideT);
  tip._hideT = setTimeout(() => {
    tip.style.display = 'none';
    hoverFlow = null; // tooltip 真正隐藏时才清除操作目标
  }, ms);
}
function deactivateFlows({ immediate = false } = {}) {
  $$('.flow-g').forEach((x) => x.classList.remove('hovered'));
  $('#flow-svg')?.classList.remove('flow-focus');
  $$('.card.highlight, .pnode.highlight').forEach((c) => c.classList.remove('highlight'));
  const tip = $('#flow-tip');
  // 延迟隐藏：给鼠标从连线移到「静音/断开」按钮的时间（tooltip mouseenter 会取消）
  if (tip) {
    if (immediate) {
      clearTimeout(tip._hideT);
      tip.style.display = 'none';
    } else {
      hideTipSoon(tip);
      return;
    }
  }
  hoverFlow = null;
}
document.addEventListener('mouseover', (e) => {
  const hit = e.target.closest?.('.flow-hit');
  if (hit) activateFlow(hit, { x: e.clientX, y: e.clientY }); // 指针坐标：浮层贴指针展开
});
document.addEventListener('mouseout', (e) => {
  if (e.target.closest?.('.flow-hit')) deactivateFlows();
});
document.addEventListener('focusin', (e) => {
  const hit = e.target.closest?.('.flow-hit');
  if (hit) activateFlow(hit);
  // 虚拟声卡自动命名：聚焦即全选建议名 —— 直接输入即覆盖，想保留就点「创建」
  if (e.target.classList?.contains('vd-name')) e.target.select();
});
document.addEventListener('focusout', (e) => {
  // 焦点移入 tooltip（键盘去按「静音/断开」）时保持显示 —— 无条件隐藏会让操作按钮
  // 对键盘永不可达（audit F4 连带）
  if (e.target.closest?.('.flow-hit') && !e.relatedTarget?.closest?.('#flow-tip')) deactivateFlows();
});

/** 连线静音/恢复的唯一入口（双击连线 / 悬停浮层按钮 / 右键菜单共用）。
 *  user = 边级 muted；vsys = 应用默认输出开关；live = 该声卡输入的系统静音。 */
async function toggleFlowMute(info) {
  const p = selectedProfile();
  if (!info || !p) return;
  if (info.type === 'user') {
    const edge = p.edges.find((x) => x.id === info.edgeId);
    if (!edge) return;
    const prev = !!edge.muted;
    edge.muted = !prev; // 乐观更新（失败回滚；SSE 随后校准）
    drawFlows();
    await doAction(async () => {
      await api('PATCH', `/api/profiles/${p.id}/edges/${edge.id}`, { muted: edge.muted });
      // 连线灰显即反馈（成功才报错的原则：失败由 doAction 统一弹错误）
    }, { rollback: () => { edge.muted = prev; drawFlows(); } });
  } else if (info.type === 'vsys') {
    const node = p.nodes.find((n) => n.id === info.from);
    if (node) await toggleOriginal(node); // 函数声明有提升，定义在下文
  } else if (info.type === 'live') {
    const hwId = hardwareId(info.hwId);
    const entry = (state.physical.inputs || []).find((x) => x.hwId === hwId);
    const muted = !!entry?.inputMuted;
    await doAction(async () => {
      const res = await api('POST', '/api/devices/control', { hwId, scope: 'input', mute: !muted });
      if (entry) entry.inputMuted = !!res.mute;
      drawFlows(); // 即时反馈；SSE ambient 随后校准
    });
  }
}

/* ---------------- 端口连线交互：拖拽 或 点击-点击 ---------------- */

let connectDrag = null;
let stickyPort = null;

function compatibleTarget(fromEl, toEl) {
  if (!fromEl || !toEl || fromEl === toEl) return false;
  if (fromEl.dataset.node === toEl.dataset.node) return false;
  if ((fromEl.dataset.midi === '1') !== (toEl.dataset.midi === '1')) return false; // MIDI 只连 MIDI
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
  const x = (clientX - base.left) / canvasZoom;
  const y = (clientY - base.top) / canvasZoom;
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

async function tryConnect(aEl, bEl) {
  const p = selectedProfile();
  if (!p) return;
  // 方向归一：从输入端口起拖到输出端口同样成立（from 恒为 out 侧）
  const [fromEl, toEl] = aEl.dataset.dir === 'out' ? [aEl, bEl] : [bEl, aEl];
  const midi = fromEl.dataset.midi === '1';
  const from = { node: fromEl.dataset.node, ch: Number(fromEl.dataset.ch) };
  const to = { node: toEl.dataset.node, ch: Number(toEl.dataset.ch) };
  await doAction(async () => {
    await api('POST', `/api/profiles/${p.id}/edges`, midi ? { from, to, midi: true } : { from, to });
    quickTour.complete('wire');
    await ensureActive(p); // 连线即建图动作：未生效配置首次连线时自动生效（路由切换可听）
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
    toast(t('toast.portSelected'));
  }
  connectDrag = null;
});

/* ---------------- SEQ 步进交互：单击开关步 / 按住上下拖改音高（Elektron 手感） ---------------- */

let seqDrag = null; // { el, nodeId, i, startY, note0, note, moved }

document.addEventListener('pointerdown', (e) => {
  const step = e.target.closest?.('.seq-step');
  if (!step || e.button !== 0) return;
  const [nodeId, i] = String(step.dataset.seqstep).split(':');
  seqDrag = { el: step, nodeId, i: Number(i), startY: e.clientY, note0: Number(step.dataset.note) || 60, note: Number(step.dataset.note) || 60, moved: false };
  e.preventDefault();
  e.stopPropagation(); // 不进入节点拖拽/框选
}, true);

document.addEventListener('pointermove', (e) => {
  if (!seqDrag) return;
  const dy = seqDrag.startY - e.clientY;
  if (!seqDrag.moved && Math.abs(dy) < 5) return;
  seqDrag.moved = true;
  seqDrag.el.classList.add('dragging');
  // 每 6px 一个半音（⌥ 微调：每 12px）
  const perSemi = e.altKey ? 12 : 6;
  const note = Math.max(0, Math.min(127, seqDrag.note0 + Math.round(dy / perSemi)));
  if (note !== seqDrag.note) {
    seqDrag.note = note;
    seqDrag.el.textContent = noteName(note);
    seqDrag.el.dataset.note = String(note);
    seqDrag.el.classList.add('on'); // 拖音高的步视觉即时置为开启（提交时落库）
  }
});

document.addEventListener('pointerup', () => {
  if (!seqDrag) return;
  const drag = seqDrag;
  seqDrag = null;
  drag.el.classList.remove('dragging');
  const p = selectedProfile();
  const node = p?.nodes.find((n) => n.id === drag.nodeId);
  if (!p || !node) return;
  const st = node.params.steps?.[drag.i];
  if (drag.moved) {
    // 拖改音高：置开 + 新音高（本地乐观更新已在 move 中完成）
    if (st) { st.on = true; st.note = drag.note; }
    doAction(() => api('PATCH', `/api/profiles/${p.id}/nodes/${drag.nodeId}`, { step: { i: drag.i, on: true, note: drag.note } }));
  } else {
    // 单击：开关翻转
    const on = !(st?.on);
    if (st) st.on = on;
    drag.el.classList.toggle('on', on);
    drag.el.textContent = on ? noteName(st?.note ?? 60) : '';
    doAction(() => api('PATCH', `/api/profiles/${p.id}/nodes/${drag.nodeId}`, { step: { i: drag.i, on } }));
  }
});

/** 音序器播放位置高亮（meters 事件 __seq：~100ms 粒度）。 */
function applySeqPositions(seqPos) {
  if (!seqPos) return;
  for (const [nodeId, info] of Object.entries(seqPos)) {
    const grid = $(`[data-seqgrid="${nodeId}"]`);
    if (!grid) continue;
    const steps = grid.querySelectorAll('.seq-step');
    steps.forEach((el, i) => el.classList.toggle('cur', !!info.playing && i === info.step));
  }
}

/* ---------------- 节点拖拽（所有类型统一） ---------------- */

let nodeDrag = null;
let dragPointer = null; // 最近指针位置（边缘自动滚动循环用）
let headClickConsumed = false; // header 单击已在 pointerup 处理 —— 紧随的合成 click 跳过卡片选中
let edgeScrollRaf = 0;

/** 拖拽靠近画布边缘时按帧自动滚动（指针停住也持续），滚动中节点跟随指针重新定位。 */
function edgeScrollTick() {
  const sc = $('#canvas-scroll');
  if (!nodeDrag || !dragPointer) { edgeScrollRaf = 0; return; }
  const r = sc.getBoundingClientRect();
  const EDGE = 56;
  let dx = 0, dy = 0;
  if (dragPointer.x > r.right - EDGE) dx = Math.min(26, (dragPointer.x - (r.right - EDGE)) / 2 + 5);
  else if (dragPointer.x < r.left + EDGE) dx = -Math.min(26, ((r.left + EDGE) - dragPointer.x) / 2 + 5);
  if (dragPointer.y > r.bottom - EDGE) dy = Math.min(26, (dragPointer.y - (r.bottom - EDGE)) / 2 + 5);
  else if (dragPointer.y < r.top + EDGE) dy = -Math.min(26, ((r.top + EDGE) - dragPointer.y) / 2 + 5);
  if (dx || dy) {
    sc.scrollLeft += dx;
    sc.scrollTop += dy;
    applyDragPosition(); // scrollLeft/Top 变化 = 节点在画布坐标系里前移（指针保持原位持续触发）
  }
  edgeScrollRaf = requestAnimationFrame(edgeScrollTick);
}

/** 按当前指针位置 + 画布滚动量放置被拖节点（组拖拽保持相对位置）。
 *  位移 = (指针位移 + 视口滚动位移) / zoom —— 缩放下拖动跟手、自动滚动仍有效。 */
function applyDragPosition() {
  const { el, field, sx0, sy0, cx0, cy0, sl0, st0, group } = nodeDrag;
  const sc = $('#canvas-scroll');
  const dxC = (dragPointer.x - cx0 + (sc ? sc.scrollLeft - sl0 : 0)) / canvasZoom;
  const dyC = (dragPointer.y - cy0 + (sc ? sc.scrollTop - st0 : 0)) / canvasZoom;
  // 上限放宽到虚拟画布尺寸：节点可拖出当前可视区（画布随之扩展，配合边缘自动滚动）
  const x = Math.max(0, Math.min(CANVAS_MAX_W, sx0 + dxC));
  const y = Math.max(0, Math.min(CANVAS_MAX_H, sy0 + dyC));
  el.style.left = `${Math.round(x)}px`;
  el.style.top = `${Math.round(y)}px`;
  if (group) {
    // 组内成员保持相对位置：按各自起始位 + 同一位移（不越出画布）
    for (const g of group) {
      if (g.el === el) continue;
      const gx = Math.max(0, g.x0 + dxC);
      const gy = Math.max(0, g.y0 + dyC);
      g.el.style.left = `${Math.round(gx)}px`;
      g.el.style.top = `${Math.round(gy)}px`;
    }
  }
  requestAnimationFrame(() => drawFlows());
}

const CANVAS_MAX_W = 12000;
const CANVAS_MAX_H = 9000;

document.addEventListener('pointerdown', (e) => {
  const grip = e.target.closest?.('[data-drag]');
  if (!grip || e.button !== 0) return;
  if (e.target.closest('button, input, select, .port')) return;
  const el = grip.closest('.card, .pnode');
  const field = $('#field');
  if (!el || !field) return;
  const sc = $('#canvas-scroll');
  // 抓住的节点在多选中 → 整组一起拖（保持相对位置）
  const group = selection.nodes.has(el.dataset.node) && selection.nodes.size > 1
    ? [...selection.nodes].map((id) => {
        const ge = $(`.card[data-node="${id}"], .pnode[data-node="${id}"]`);
        return ge && { id, el: ge, x0: parseFloat(ge.style.left) || 0, y0: parseFloat(ge.style.top) || 0 };
      }).filter(Boolean)
    : null;
  nodeDrag = {
    el, field, nodeId: el.dataset.node,
    sx0: parseFloat(el.style.left) || 0, sy0: parseFloat(el.style.top) || 0,
    cx0: e.clientX, cy0: e.clientY,
    sl0: sc ? sc.scrollLeft : 0, st0: sc ? sc.scrollTop : 0,
    moved: false, shift: e.shiftKey || e.metaKey || e.ctrlKey, group,
  };
  el.classList.add('dragging');
  if (group) group.forEach((g) => g.el.classList.add('dragging'));
  e.preventDefault();
});

document.addEventListener('pointermove', (e) => {
  if (!nodeDrag) return;
  nodeDrag.moved = true;
  interactingUntil = Date.now() + 600;
  dragPointer = { x: e.clientX, y: e.clientY };
  if (!edgeScrollRaf) edgeScrollRaf = requestAnimationFrame(edgeScrollTick);
  applyDragPosition();
});

document.addEventListener('pointerup', async () => {
  if (!nodeDrag) return;
  const { el, nodeId, moved, shift, group } = nodeDrag;
  el.classList.remove('dragging');
  if (group) group.forEach((g) => g.el.classList.remove('dragging'));
  nodeDrag = null;
  dragPointer = null;
  if (edgeScrollRaf) { cancelAnimationFrame(edgeScrollRaf); edgeScrollRaf = 0; }
  if (!moved) {
    // header 单击 = 选中节点；Shift = 加选。preventDefault 并不吞 click（Chromium 实测
    // 照发）—— 置一次性标记让紧随的合成 click 跳过卡片选中分支，否则 Shift 加选被
    // pointerup 与 click 各 toggle 一次、双翻转抵消（head 上 Shift 加选永远失效）。
    headClickConsumed = true;
    setTimeout(() => { headClickConsumed = false; }, 0);
    if (shift) toggleSelection('nodes', nodeId);
    else setSelection({ nodes: new Set([nodeId]), edges: new Set() });
    return;
  }
  const p = selectedProfile();
  const draggedIds = group ? group.map((g) => g.id) : [nodeId];
  const y = Math.round(parseFloat(el.style.top));
  const field = $('#field');
  if (field) field.style.minHeight = `${Math.max(field.clientHeight, y + 340)}px`;
  // 本地先落位（挤开计算要用最终矩形），再持久化 + 把被压住的节点挤开
  const patches = group
    ? group.map((g) => {
        const n = p.nodes.find((x) => x.id === g.id);
        const gx = Math.round(parseFloat(g.el.style.left)), gy = Math.round(parseFloat(g.el.style.top));
        if (n) { n.x = gx; n.y = gy; }
        return { id: g.id, x: gx, y: gy };
      })
    : (() => {
        const n = p.nodes.find((x) => x.id === nodeId);
        const sx = Math.round(parseFloat(el.style.left));
        if (n) { n.x = sx; n.y = y; } // 挤开计算要用拖拽节点的最终矩形
        return [{ id: nodeId, x: sx, y }];
      })();
  await Promise.all(patches.map((pt) =>
    api('PATCH', `/api/profiles/${p.id}/nodes/${pt.id}`, { x: pt.x, y: pt.y }).catch(() => {})));
  await nudgeOverlaps(p, draggedIds);
  drawFlows();
});

/* ---------------- 画布框选（空白处左键拖动 = 多选节点与用户连线） ---------------- */

let marquee = null; // { field, x0, y0, x1, y1, moved, additive, el }

/** 与框选矩形相交的节点与用户连线（field 坐标系）。 */
function marqueeHits(rect, fieldRect) {
  const hits = { nodes: new Set(), edges: new Set() };
  for (const el of $$('.card, .pnode')) {
    const r = el.getBoundingClientRect();
    const fx = (r.left - fieldRect.left) / canvasZoom, fy = (r.top - fieldRect.top) / canvasZoom;
    if (fx < rect.x + rect.w && rect.x < fx + r.width / canvasZoom && fy < rect.y + rect.h && rect.y < fy + r.height / canvasZoom) hits.nodes.add(el.dataset.node);
  }
  for (const g of $$('.flow-g')) {
    if (g.dataset.flowType !== 'user') continue; // 琥珀系统流不可选删
    const bb = g.querySelector('.flow-path')?.getBBox();
    if (bb && bb.x < rect.x + rect.w && rect.x < bb.x + bb.width && bb.y < rect.y + rect.h && rect.y < bb.y + bb.height) hits.edges.add(g.dataset.edgeId);
  }
  return hits;
}

document.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || nodeDrag || connectDrag || marquee) return;
  if (e.target.closest('.card, .pnode, .port, .flow-hit, [data-action], #topbar, .popover, .modal, #flow-tip, #minimap, input, select, textarea, button')) return;
  const field = $('#field');
  if (!field) return;
  const fr = field.getBoundingClientRect();
  marquee = { field, x0: (e.clientX - fr.left) / canvasZoom, y0: (e.clientY - fr.top) / canvasZoom, x1: (e.clientX - fr.left) / canvasZoom, y1: (e.clientY - fr.top) / canvasZoom, moved: false, additive: e.shiftKey || e.metaKey || e.ctrlKey };
  e.preventDefault();
});

document.addEventListener('pointermove', (e) => {
  if (!marquee) return;
  const fr = marquee.field.getBoundingClientRect();
  marquee.x1 = (e.clientX - fr.left) / canvasZoom;
  marquee.y1 = (e.clientY - fr.top) / canvasZoom;
  if (!marquee.moved && Math.hypot(marquee.x1 - marquee.x0, marquee.y1 - marquee.y0) < 4) return;
  marquee.moved = true;
  interactingUntil = Date.now() + 600; // 拖动期间抑制重渲染
  if (!marquee.el) {
    marquee.el = document.createElement('div');
    marquee.el.id = 'marquee';
    marquee.field.appendChild(marquee.el);
  }
  const rect = {
    x: Math.min(marquee.x0, marquee.x1), y: Math.min(marquee.y0, marquee.y1),
    w: Math.abs(marquee.x1 - marquee.x0), h: Math.abs(marquee.y1 - marquee.y0),
  };
  Object.assign(marquee.el.style, { left: `${rect.x}px`, top: `${rect.y}px`, width: `${rect.w}px`, height: `${rect.h}px`, display: 'block' });
  applySelection(marqueeHits(rect, fr)); // 实时预览高亮
});

document.addEventListener('pointerup', () => {
  if (!marquee) return;
  const m = marquee;
  marquee = null;
  m.el?.remove();
  if (!m.moved) return; // 原地点击：交给 click 处理器（清空/保留选中）
  marqueeConsumedClick = true; // 吞掉紧随的 click，避免“点空白清空”覆盖刚选的集合
  setTimeout(() => { marqueeConsumedClick = false; }, 0);
  const base = m.additive ? selection : { nodes: new Set(), edges: new Set() };
  const fr = m.field.getBoundingClientRect();
  const rect = {
    x: Math.min(m.x0, m.x1), y: Math.min(m.y0, m.y1),
    w: Math.abs(m.x1 - m.x0), h: Math.abs(m.y1 - m.y0),
  };
  const hits = marqueeHits(rect, fr);
  selection = { nodes: new Set([...base.nodes, ...hits.nodes]), edges: new Set([...base.edges, ...hits.edges]) };
  applySelection();
});

/* 指针序列被系统接管（触屏滚动/手势/告警窗抢焦点）时派发 pointercancel 而非
 * pointerup —— 四个拖拽态都必须有清理路径，否则连线残留的临时线会在下一次触摸
 * 移动时复活成幽灵线、框选矩形留在画布上、节点卡死在拖拽态（audit F5）。
 * 语义 = 放弃本次操作：不提交任何变更，视觉状态从 state 重建。 */
document.addEventListener('pointercancel', () => {
  let dirty = false;
  if (connectDrag) {
    clearConnect();
    connectDrag = null;
  }
  if (nodeDrag) {
    nodeDrag.el.classList.remove('dragging');
    if (nodeDrag.group) nodeDrag.group.forEach((g) => g.el.classList.remove('dragging'));
    nodeDrag = null;
    dragPointer = null;
    if (edgeScrollRaf) { cancelAnimationFrame(edgeScrollRaf); edgeScrollRaf = 0; }
    dirty = true; // 位置未持久化：从 state 重建卡片，回到拖拽前的落位
  }
  if (marquee) {
    marquee.el?.remove();
    marquee = null;
  }
  if (dirty) render();
});

/** 节点标题原位重命名（双击标题 / 右键菜单共用；应用节点除外 —— 其名称即路由键，改名会改绑应用）。 */
function startRenameNode(node) {
  const p = selectedProfile();
  if (!p || !node || node.kind === 'application') return;
  const title = $(`.card[data-node="${node.id}"] .node-title, .pnode[data-node="${node.id}"] .node-title`);
  if (!title) return;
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
}

/* 双击：连线 = 静音/恢复；带默认值的滑杆 = 恢复默认；节点标题 = 重命名 */
document.addEventListener('dblclick', (e) => {
  const hit = e.target.closest?.('.flow-hit');
  if (hit) {
    const g = hit.closest('.flow-g');
    if (g) toggleFlowMute({ type: g.dataset.flowType, edgeId: g.dataset.edgeId || null, hwId: g.dataset.hwId || '', from: g.dataset.from || '' });
    return;
  }
  const range = e.target.closest?.('input[type="range"]');
  if (range && range.dataset.default !== undefined && !range.disabled) {
    range.value = range.dataset.default;
    range.dispatchEvent(new Event('input', { bubbles: true })); // 与拖动同一条更新/PATCH 路径
    return;
  }
  const title = e.target.closest?.('.node-title');
  if (!title) return;
  const p = selectedProfile();
  const host = title.closest('.card, .pnode');
  startRenameNode(p?.nodes.find((n) => n.id === host?.dataset.node));
});

/* ---------------- Block（v14）：多选存块 ---------------- */

/** Block 内部允许的节点种类（与 model.BLOCK_INNER_KINDS 同源）。 */
const BLOCK_SAVE_KINDS = ['mixer', 'filter', 'plugin', 'tone', 'player', 'seq'];

/** 当前选中节点 → 命名 → 存入 Block 库（服务端推导端口）。 */
async function saveSelectionAsBlock() {
  const p = selectedProfile();
  if (!p) return;
  const ids = [...selection.nodes].filter((id) => p.nodes.some((n) => n.id === id));
  if (!ids.length) return;
  const bad = ids.map((id) => p.nodes.find((n) => n.id === id)).find((n) => !BLOCK_SAVE_KINDS.includes(n.kind));
  if (bad) {
    toast(t('block.saveInvalid', { err: esc(nodeLabel(bad)) }), { err: true });
    return;
  }
  const name = await promptModal({ title: t('block.saveAs'), placeholder: t('block.namePh') });
  if (!name) return;
  await doAction(async () => {
    const def = await api('POST', '/api/blocks', { profileId: p.id, nodeIds: ids, name });
    toast(t('block.saved', { name: `<code>${esc(def.name)}</code>` }));
  });
}

/* ---------------- 选择批操作：全选（⌘A）/ 静音切换（M） ---------------- */

function selectAllCanvas() {
  const p = selectedProfile();
  if (!p) return;
  setSelection({ nodes: new Set(visibleNodes(p).map((n) => n.id)), edges: new Set(p.edges.map((x) => x.id)) });
}

/** M：静音/恢复所选（可静音节点 + 用户连线）。任一未静音 → 全部静音，否则全部恢复。
 *  设备类节点的静音是系统级开关，不纳入批量（防误伤系统设置），走节点按钮/右键菜单。 */
const PARAM_MUTE_KINDS = ['application', 'system', 'tone', 'filter', 'plugin', 'separator', 'midi', 'midiout', 'player', 'seq', 'block'];
async function toggleSelectionMute() {
  const p = selectedProfile();
  if (!p) return;
  const nodes = [...selection.nodes].map((id) => p.nodes.find((n) => n.id === id)).filter((n) => n && PARAM_MUTE_KINDS.includes(n.kind));
  const edges = [...selection.edges].map((id) => p.edges.find((x) => x.id === id)).filter(Boolean);
  if (!nodes.length && !edges.length) return;
  const target = nodes.some((n) => !n.params?.muted) || edges.some((x) => !x.muted);
  nodes.forEach((n) => { n.params.muted = target; }); // 乐观更新；SSE 快照随后校准
  edges.forEach((x) => { x.muted = target; });
  render();
  drawFlows();
  await doAction(async () => {
    for (const n of nodes) await api('PATCH', `/api/profiles/${p.id}/nodes/${n.id}`, { muted: target });
    for (const x of edges) await api('PATCH', `/api/profiles/${p.id}/edges/${x.id}`, { muted: target });
  });
}

/* ---------------- 右键菜单（节点 / 连线 / 画布空白） ---------------- */

let ctxMenu = null; // { el, opener }

function closeContextMenu() {
  if (!ctxMenu) return;
  ctxMenu.el.remove();
  if (ctxMenu.opener?.isConnected) ctxMenu.opener.focus?.();
  ctxMenu = null;
}

/** 通用右键菜单：items = [{icon, label, kbd, danger, disabled, action}, 'sep', …]（假值项自动滤除）。
 *  键盘：↑/↓ 循环、Enter 执行、Esc 关闭；点击菜单外任意处 / 窗口失焦关闭。 */
function openContextMenu(x, y, items, ariaLabel) {
  closeContextMenu();
  deactivateFlows({ immediate: true });
  const list = items.filter((it) => it === 'sep' || it);
  if (!list.some((it) => it !== 'sep')) return;
  const el = document.createElement('div');
  el.className = 'ctx-menu';
  el.setAttribute('role', 'menu');
  el.setAttribute('aria-label', ariaLabel || t('ctx.menuAria'));
  el.tabIndex = -1;
  el.innerHTML = list.map((it, i) => it === 'sep'
    ? '<div class="cm-sep" role="separator"></div>'
    : `<button class="cm-item${it.danger ? ' danger' : ''}" role="menuitem" data-i="${i}" ${it.disabled ? 'disabled' : ''}>
        <span class="cm-ico">${it.icon || ''}</span><span class="cm-label">${esc(it.label)}</span>${it.kbd ? `<kbd>${esc(keyLabel(it.kbd))}</kbd>` : ''}
      </button>`).join('');
  document.body.appendChild(el);
  const w = el.offsetWidth, h = el.offsetHeight;
  el.style.left = Math.max(8, Math.min(x, window.innerWidth - w - 8)) + 'px';
  el.style.top = Math.max(8, y + h > window.innerHeight - 8 ? y - h : y) + 'px';
  ctxMenu = { el, opener: document.activeElement };
  el.focus();
  el.addEventListener('click', async (e) => {
    const btn = e.target.closest('.cm-item');
    if (!btn || btn.disabled) return;
    e.stopPropagation(); // 不落入全局 click 分发器（防「点空白清选中」误伤）
    const it = list[Number(btn.dataset.i)];
    closeContextMenu();
    if (it?.action) await it.action();
  });
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); closeContextMenu(); return; }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const focusables = $$('.cm-item:not([disabled])', el);
      if (!focusables.length) return;
      const i = focusables.indexOf(document.activeElement);
      focusables[(i + (e.key === 'ArrowDown' ? 1 : -1) + focusables.length + (i < 0 ? 1 : 0)) % focusables.length].focus();
    }
  });
}
document.addEventListener('pointerdown', (e) => {
  if (ctxMenu && !e.target.closest('.ctx-menu')) closeContextMenu();
}, true);
window.addEventListener('blur', () => closeContextMenu());

/** 设备类节点的系统静音信息（devmute 通道）；非设备节点返回 null（走 params.muted）。 */
function nodeSysMute(node) {
  if (node.kind === 'input') {
    const e = (state.physical.inputs || []).find((x) => x.id === node.ref?.id);
    return e ? { hwId: e.hwId, scope: 'input', muted: !!e.inputMuted } : null;
  }
  if (node.type === 'output') {
    const e = (state.physical.outputs || []).find((x) => x.id === node.ref?.id);
    return e ? { hwId: e.hwId, scope: 'output', muted: !!e.outMuted } : null;
  }
  if (node.type === 'soundcard') {
    const e = (state.physical.cards || []).find((x) => (node.ref?.uid && x.uid === node.ref.uid) || x.id === node.ref?.id);
    return e ? { hwId: e.hwId, scope: 'output', muted: !!e.outMuted } : null;
  }
  return null;
}

function openNodeMenu(e, card) {
  const p = selectedProfile();
  const node = p?.nodes.find((n) => n.id === card.dataset.node);
  if (!node) return;
  // 右键未选中的节点：先把选中切到它（Finder 惯例）；已在多选中则保持整组
  if (!selection.nodes.has(node.id)) setSelection({ nodes: new Set([node.id]), edges: new Set() });
  const elRef = { dataset: { node: node.id } }; // 复用既有 ACTIONS 处理器（只读 dataset）
  if (selection.nodes.size + selection.edges.size > 1) {
    const n = selection.nodes.size + selection.edges.size;
    openContextMenu(e.clientX, e.clientY, [
      { icon: tiny(ICON.speakerOff, 13), label: t('ctx.mute') + ' / ' + t('ctx.unmute'), kbd: 'M', action: () => toggleSelectionMute() },
      { icon: tiny(ICON.plus, 13), label: t('ctx.dupSel'), kbd: '⌘D', action: () => duplicateSelection() },
      selection.nodes.size > 0 && { icon: tiny(ICON.block, 13), label: t('block.saveAs'), action: () => saveSelectionAsBlock() },
      'sep',
      { icon: tiny(ICON.trash, 13), label: t('ctx.deleteSel', { n }), kbd: '⌫', danger: true, action: () => deleteSelection() },
    ]);
    return;
  }
  const sys = nodeSysMute(node);
  const muted = sys ? sys.muted : !!node.params?.muted;
  const canMute = !!sys || PARAM_MUTE_KINDS.includes(node.kind);
  const pinnable = node.kind === 'input' || node.kind === 'application' || node.kind === 'device' || node.kind === 'soundcard';
  openContextMenu(e.clientX, e.clientY, [
    canMute && {
      icon: tiny(muted ? ICON.speaker : ICON.speakerOff, 13),
      label: sys ? t(muted ? 'ctx.sysUnmute' : 'ctx.sysMute') : t(muted ? 'ctx.unmute' : 'ctx.mute'),
      kbd: sys ? '' : 'M',
      action: () => sys
        ? ACTIONS['devmute']({ dataset: { hwid: String(sys.hwId), scope: sys.scope } }, p)
        : ACTIONS['mute'](elRef, p),
    },
    node.kind !== 'application' && { icon: tiny(ICON.pencil, 13), label: t('ctx.rename'), action: () => startRenameNode(node) },
    node.type === 'processor' && { icon: tiny(ICON.plus, 13), label: t('ctx.duplicate'), kbd: '⌘D', action: () => duplicateSelection() },
    node.kind === 'plugin' && {
      icon: tiny(ICON.knobs, 13), label: t('ctx.params'),
      action: () => { const b = $(`[data-action="plug-params"][data-node="${node.id}"]`); if (b) openPluginParamsPopover(node, b); },
    },
    node.kind === 'plugin' && {
      icon: tiny(ICON.win, 13),
      label: t(state.pluginGui[node.id] ? 'ctx.pluginNativeClose' : 'ctx.pluginNative'),
      action: () => togglePluginNative(node.id, p),
    },
    node.kind === 'plugin' && state.platform === 'windows' && {
      icon: tiny(ICON.knobs, 13), label: t('plugin.replace'),
      action: () => doAction(() => openPluginReplacement(node, $(`[data-node="${node.id}"]`))),
    },
    node.kind === 'recorder' && {
      icon: tiny(ICON.folder, 13), label: t('ctx.recFiles'),
      action: () => { const b = $(`.pnode[data-node="${node.id}"] [data-action="rec-files"]`); if (b) openRecFilesPopover(b); },
    },
    BLOCK_SAVE_KINDS.includes(node.kind) && { icon: tiny(ICON.block, 13), label: t('block.saveAs'), action: () => saveSelectionAsBlock() },
    node.kind === 'block' && {
      icon: tiny(ICON.layout, 13), label: t('block.dissolve'),
      action: async () => {
        await doAction(async () => {
          await api('POST', `/api/profiles/${p.id}/nodes/${node.id}/dissolve`, {});
          toast(t('block.dissolved') + ` <kbd>${keyLabel('⌘Z')}</kbd>`);
        });
      },
    },
    pinnable && {
      icon: tiny(node.params?.pinned ? ICON.pinOff : ICON.pin, 13),
      label: t(node.params?.pinned ? 'ctx.unpin' : 'ctx.pin'),
      action: () => ACTIONS['toggle-pin'](elRef, p),
    },
    'sep',
    { icon: tiny(ICON.trash, 13), label: t('ctx.delete'), kbd: '⌫', danger: true, action: () => deleteSelection() },
  ], nodeLabel(node));
}

function openFlowMenu(e, hit) {
  const g = hit.closest('.flow-g');
  if (!g) return;
  const type = g.dataset.flowType;
  const muted = g.dataset.muted === '1';
  const info = { type, edgeId: g.dataset.edgeId || null, hwId: g.dataset.hwId || '', from: g.dataset.from || '' };
  if (type === 'user' && !selection.edges.has(info.edgeId)) setSelection({ nodes: new Set(), edges: new Set([info.edgeId]) });
  const muteLabel = type === 'vsys' ? t(muted ? 'ctx.origUnmute' : 'ctx.origMute')
    : type === 'live' ? t(muted ? 'ctx.liveUnmute' : 'ctx.liveMute')
    : t(muted ? 'ctx.unmute' : 'ctx.mute');
  openContextMenu(e.clientX, e.clientY, [
    { icon: tiny(muted ? ICON.speaker : ICON.speakerOff, 13), label: muteLabel, kbd: type === 'user' ? 'M' : '', action: () => toggleFlowMute(info) },
    type === 'user' && 'sep',
    type === 'user' && {
      icon: tiny(ICON.x, 13), label: t('ctx.disconnect'), kbd: '⌫', danger: true,
      action: async () => {
        const p = selectedProfile();
        const edge = p?.edges.find((x) => x.id === info.edgeId);
        if (edge && p) await doAction(() => api('DELETE', `/api/profiles/${p.id}/edges/${edge.id}`));
      },
    },
  ], g.dataset.label || t('flow.conn'));
}

function openCanvasMenu(e) {
  const p = selectedProfile();
  const field = $('#field');
  const fr = field?.getBoundingClientRect();
  const at = fr ? { x: Math.max(0, (e.clientX - fr.left) / canvasZoom), y: Math.max(0, (e.clientY - fr.top) / canvasZoom) } : null;
  openContextMenu(e.clientX, e.clientY, [
    {
      icon: tiny(ICON.plus, 13), label: t('ctx.addHere'),
      action: () => { state.addAt = at; openAddPopover('#topbar-search-input', undefined, { x: e.clientX, y: e.clientY }); },
    },
    'sep',
    { icon: tiny(ICON.layout, 13), label: t('ctx.arrange'), disabled: !p || visibleNodes(p).length < 2, action: () => autoArrange() },
    { icon: tiny(ICON.fit, 13), label: t('ctx.fit'), kbd: '⌘1', action: () => zoomToFit() },
    { label: t('ctx.zoom100'), kbd: '⌘0', action: () => setZoom(1) },
    'sep',
    { label: t('ctx.selectAll'), kbd: '⌘A', disabled: !p, action: () => selectAllCanvas() },
    { icon: tiny(ICON.keyboard, 13), label: t('ctx.shortcuts'), kbd: '?', action: () => openShortcutsDialog() },
  ]);
}

document.addEventListener('contextmenu', (e) => {
  // 文本输入保留系统菜单；节点 / 连线 / 画布空白接管为快捷菜单
  if (e.target.closest?.('input, textarea, select, [contenteditable="true"]')) return;
  const hit = e.target.closest?.('.flow-hit');
  const card = e.target.closest?.('.card, .pnode');
  const inCanvas = e.target.closest?.('#canvas-scroll');
  if (!hit && !card && !inCanvas) return; // 顶栏/弹层等区域不接管
  e.preventDefault();
  if (!selectedProfile()) return;
  if (hit) openFlowMenu(e, hit);
  else if (card) openNodeMenu(e, card);
  else openCanvasMenu(e);
});

/* ---------------- 键盘快捷键速查（? / ⌘/ / 设置·关于 / 画布右键） ---------------- */

/** F 专注模式：画布独占视图。再按 F（或点提示胶囊）退出；Esc 一并退出。
 *  只动显示层（body.focus-mode 类）—— 不改任何状态，SSE 重渲染照常。 */
function toggleFocusMode(force) {
  const on = force !== undefined ? force : !document.body.classList.contains('focus-mode');
  document.body.classList.toggle('focus-mode', on);
  let chip = document.getElementById('focus-hint');
  if (on && !chip) {
    chip = document.createElement('button');
    chip.id = 'focus-hint';
    chip.className = 'btn sm ghost';
    chip.setAttribute('aria-label', t('focus.exit'));
    chip.textContent = t('focus.exit');
    chip.addEventListener('click', () => toggleFocusMode(false));
    document.body.appendChild(chip);
  } else if (!on && chip) {
    chip.remove();
  }
  drawFlows();
  updateMinimap();
}

/** ⌘K 命令面板（uiux-polish C 层规划落地）：全命令模糊过滤 + 键盘导航。
 *  命令 = 既有动作的扁平注册表（Profile 切换/新建模板/视图/偏好/弹层入口），
 *  标签走既有 i18n 键 —— 语言切换后面板自动跟随。 */
function commandList() {
  const cmds = [];
  const p = selectedProfile();
  for (const prof of state.profiles) {
    if (p && prof.id === p.id) continue;
    cmds.push({
      label: t('cmd.switchProfile', { name: prof.name }),
      icon: ICON.wave,
      action: () => { (async () => { await doAction(async () => { await api('PATCH', `/api/profiles/${prof.id}`, { active: true }); if (state.selectedId !== prof.id) { state.selectedId = prof.id; cancelSticky(); render(); } }); })(); },
    });
  }
  for (const [id, nameKey] of [['blank', 'tpl.blank.name'], ['podcast', 'tpl.podcast.name'], ['app', 'tpl.app.name'], ['sys', 'tpl.sys.name']]) {
    cmds.push({ label: `${t('profile.new')}: ${t(nameKey)}`, icon: ICON.plus, action: () => applyTemplate(id) });
  }
  const disabled = (sel) => document.querySelector(sel)?.disabled;
  if (p) {
    cmds.push({ label: t('edit.undoTitle'), icon: ICON.undo, disabled: disabled('#undo-btn'), action: () => doAction(async () => { applyUndoDepths(await api('POST', '/api/undo')); }) });
    cmds.push({ label: t('edit.redoTitle'), icon: ICON.redo, disabled: disabled('#redo-btn'), action: () => doAction(async () => { applyUndoDepths(await api('POST', '/api/redo')); }) });
    cmds.push({ label: t('add.title'), icon: ICON.plus, action: () => openAddPopover('#topbar-search') });
    cmds.push({ label: t('ctx.arrange'), icon: ICON.layout, action: () => autoArrange() });
  }
  cmds.push({ label: t('canvas.fit'), icon: ICON.fit, action: () => zoomToFit() });
  cmds.push({ label: t('canvas.zoomReset'), icon: ICON.win, action: () => setZoom(1) });
  cmds.push({ label: t('focus.enter'), icon: ICON.win, action: () => toggleFocusMode(true) });
  for (const th of ['light', 'dark', 'auto']) {
    cmds.push({ label: `${t('settings.theme')}: ${t('settings.' + th)}`, icon: ICON.win, action: () => { settings.theme = th; saveSettings(); applyTheme(); renderTopbar(); } });
  }
  cmds.push({ label: `${t('settings.language')}：中文`, icon: ICON.win, action: () => { settings.lang = 'zh'; saveSettings(); setLang('zh'); applyLang(); render(); } });
  cmds.push({ label: `${t('settings.language')}: English`, icon: ICON.win, action: () => { settings.lang = 'en'; saveSettings(); setLang('en'); applyLang(); render(); } });
  for (const key of ['meters', 'flowAnim']) {
    cmds.push({ label: `${t('settings.' + key)}: ${settings[key] ? 'OFF' : 'ON'}`, icon: ICON.knobs, action: () => { settings[key] = !settings[key]; saveSettings(); render(); } });
  }
  cmds.push({ label: t('topbar.settings'), icon: ICON.knobs, action: () => openSettings() });
  cmds.push({ label: t('shortcuts.title'), icon: ICON.keyboard, action: () => openShortcutsDialog() });
  return cmds;
}

function openCommandPalette() {
  const layer = $('#modal-layer');
  if (!layer) return;
  const opener = document.activeElement;
  layer.setAttribute('aria-hidden', 'false');
  const commands = commandList().filter((c) => !c.disabled);
  let idx = 0;
  let query = '';
  layer.innerHTML = `
    <div class="modal cmdk" role="dialog" aria-modal="true" aria-label="${t('cmd.title')}">
      <input type="text" class="cmdk-input" placeholder="${t('cmd.placeholder')}" aria-label="${t('cmd.title')}" />
      <div class="cmdk-list" role="listbox" aria-label="${t('cmd.title')}"></div>
    </div>`;
  const input = layer.querySelector('.cmdk-input');
  const list = layer.querySelector('.cmdk-list');
  const close = () => {
    layer.setAttribute('aria-hidden', 'true');
    layer.innerHTML = '';
    layer.onkeydown = null;
    if (opener && opener.isConnected) opener.focus();
  };
  const renderList = () => {
    const q = query.trim().toLowerCase();
    const matches = commands.filter((c) => !q || c.label.toLowerCase().includes(q)).slice(0, 9);
    idx = Math.min(idx, Math.max(0, matches.length - 1));
    list.innerHTML = matches.length
      ? matches.map((c, i) => `<div class="cmdk-row${i === idx ? ' active' : ''}" role="option" aria-selected="${i === idx}" data-i="${i}" tabindex="-1">${tiny(c.icon, 14)}<span>${esc(c.label)}</span></div>`).join('')
      : `<div class="cmdk-empty">${t('cmd.empty')}</div>`;
    list.querySelectorAll('.cmdk-row').forEach((row) => {
      row.addEventListener('click', () => { close(); matches[Number(row.dataset.i)]?.action(); });
    });
    return matches;
  };
  let matches = renderList();
  const run = () => { const c = matches[idx]; close(); c?.action(); };
  input.addEventListener('input', () => { query = input.value; idx = 0; matches = renderList(); });
  input.addEventListener('keydown', (ev) => {
    ev.stopPropagation();
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      if (!matches.length) return;
      idx = (idx + (ev.key === 'ArrowDown' ? 1 : matches.length - 1)) % matches.length;
      renderList();
      list.children[idx]?.scrollIntoView({ block: 'nearest' });
    } else if (ev.key === 'Enter') {
      ev.preventDefault();
      run();
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      close();
    }
  });
  layer.click();
  input.focus();
}

function openShortcutsDialog() {
  const layer = $('#modal-layer');
  if (!layer) return;
  const opener = document.activeElement;
  const row = (label, keys) => `<div class="sk-row"><span>${label}</span><span class="sk-keys">${keys.map((k) => `<kbd>${esc(keyLabel(k))}</kbd>`).join('')}</span></div>`;
  const group = (titleKey, rows) => `<div class="sk-group"><h4>${t(titleKey)}</h4>${rows.join('')}</div>`;
  layer.setAttribute('aria-hidden', 'false');
  layer.innerHTML = `
    <div class="modal shortcuts" role="dialog" aria-modal="true" aria-label="${t('sk.title')}">
      <h3>${tiny(ICON.keyboard, 15)} ${t('sk.title')}<button class="btn icon ghost sk-close" aria-label="${t('common.close')}">${tiny(ICON.x, 13)}</button></h3>
      <div class="sk-grid">
        ${group('shortcuts.groupFlow', [
          row(t('legend.user'), []).replace('<span class="sk-keys"></span>', '<span class="sk-keys"><span class="lg-line lg-user"></span></span>'),
          row(t('legend.sys'), []).replace('<span class="sk-keys"></span>', '<span class="sk-keys"><span class="lg-line lg-sys"></span></span>'),
          row(t('legend.flowState'), []).replace('<span class="sk-keys"></span>', '<span class="sk-keys"><span class="lg-line lg-solid"></span><span class="lg-line lg-dash"></span></span>'),
          row(t('legend.transient'), []).replace('<span class="sk-keys"></span>', '<span class="sk-keys"><span class="lg-card"></span></span>'),
        ])}
        ${group('sk.gCanvas', [
          row(t('cmd.title'), ['⌘ K']),
          row(t('focus.enter'), ['F']),
          row(t('sk.zoom'), ['⌘ +', '⌘ −', '⌘ 0']),
          row(t('sk.fit'), ['⌘ 1']),
          row(t('sk.wheelZoom'), [t('sk.kWheel')]),
          row(t('sk.search'), ['⌘ F']),
          row(t('sk.ctxMenu'), [t('sk.kRightClick')]),
        ])}
        ${group('sk.gEdit', [
          row(t('sk.undo'), ['⌘ Z', '⇧⌘ Z']),
          row(t('sk.selAll'), ['⌘ A']),
          row(t('sk.marquee'), [t('sk.kDragBlank')]),
          row(t('sk.addSel'), [t('sk.kShiftClick')]),
          row(t('sk.dup'), ['⌘ D']),
          row(t('sk.del'), ['⌫']),
          row(t('sk.nudge'), [t('sk.kArrows')]),
          row(t('sk.muteSel'), ['M']),
          row(t('sk.rename'), [t('sk.kDblTitle')]),
        ])}
        ${group('sk.gWire', [
          row(t('sk.wireDrag'), [t('sk.kPortDrag')]),
          row(t('sk.wireClick'), [t('sk.kPortClick')]),
          row(t('sk.wireSel'), [t('sk.kClick')]),
          row(t('sk.wireMute'), [t('sk.kDblClick')]),
        ])}
        ${group('sk.gParam', [
          row(t('sk.valEdit'), [t('sk.kClickVal')]),
          row(t('sk.valReset'), [t('sk.kDblSlider')]),
          row(t('sk.fine'), [t('sk.kAltDrag')]),
        ])}
      </div>
    </div>`;
  const done = () => {
    layer.setAttribute('aria-hidden', 'true');
    layer.innerHTML = '';
    layer.onkeydown = null;
    layer.onclick = null;
    if (opener?.isConnected) opener.focus?.();
  };
  layer.onclick = (e) => { if (e.target === layer || e.target.closest('.sk-close')) done(); };
  layer.onkeydown = (e) => { if (e.key === 'Escape') { e.stopPropagation(); done(); } };
  $('.sk-close', layer).focus();
}

/** 开源许可：读同源的 third-party-notices.html（scripts/third-party-notices.mjs 生成，随两个平台的安装包分发），
 *  取其 <main> 正文放进弹层。不用 iframe（安全头 X-Frame-Options: DENY），也不开外部窗口（Windows 壳会被导航走）。 */
async function openNoticesDialog() {
  const layer = $('#modal-layer');
  if (!layer) return;
  const opener = document.activeElement;
  layer.setAttribute('aria-hidden', 'false');
  layer.innerHTML = `
    <div class="modal shortcuts notices" role="dialog" aria-modal="true" aria-label="${t('about.notices')}">
      <h3>${tiny(ICON.shield, 15)} ${t('about.notices')}<button class="btn icon ghost sk-close" aria-label="${t('common.close')}">${tiny(ICON.x, 13)}</button></h3>
      <div class="nt-body">${t('about.loading')}</div>
    </div>`;
  const done = () => {
    layer.setAttribute('aria-hidden', 'true');
    layer.innerHTML = '';
    layer.onkeydown = null;
    layer.onclick = null;
    if (opener?.isConnected) opener.focus?.();
  };
  layer.onclick = (e) => { if (e.target === layer || e.target.closest('.sk-close')) done(); };
  layer.onkeydown = (e) => { if (e.key === 'Escape') { e.stopPropagation(); done(); } };
  $('.sk-close', layer).focus();
  const body = $('.nt-body', layer);
  try {
    const res = await fetch('third-party-notices.html', { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const main = new DOMParser().parseFromString(await res.text(), 'text/html').querySelector('main');
    if (!main) throw new Error('no <main>');
    main.querySelector('h1')?.remove(); // 弹层已有标题
    if (body.isConnected) body.replaceChildren(...main.childNodes);
  } catch (err) {
    if (body.isConnected) body.textContent = t('about.loadFailed', { err: err.message });
  }
}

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
  const ambient = state.levels.__ambient || {}; // 核被动输入电平：{hwId:{rms,ch}}
  for (const node of p.nodes) {
    if (node.type === 'soundcard') {
      // 声卡节点：播放侧（入总线）+ 采集侧（出总线；无图内流时回退核被动电平）
      const e = lv[node.id];
      if (e) {
        meterTargets[`nd-${node.id}-play`] = e.in || 0;
        meterTargets[`nd-${node.id}-play-L`] = e.inCh?.[0] ?? 0;
        meterTargets[`nd-${node.id}-play-R`] = e.inCh?.[1] ?? e.inCh?.[0] ?? 0;
        meterTargets[`nd-${node.id}-cap`] = e.out || 0;
        meterTargets[`nd-${node.id}-cap-L`] = e.outCh?.[0] ?? 0;
        meterTargets[`nd-${node.id}-cap-R`] = e.outCh?.[1] ?? e.outCh?.[0] ?? 0;
      } else {
        const card = (state.physical.cards || []).find((x) => (node.ref?.uid && x.uid === node.ref.uid) || x.id === node.ref?.id);
        const amb = card && ambient[String(card.captureHwId ?? card.hwId)];
        if (amb) {
          meterTargets[`nd-${node.id}-cap`] = amb.rms;
          meterTargets[`nd-${node.id}-cap-L`] = amb.ch?.[0] ?? 0;
          meterTargets[`nd-${node.id}-cap-R`] = amb.ch?.[1] ?? amb.ch?.[0] ?? 0;
        }
      }
      continue;
    }
    const bus = METER_BUS[node.kind];
    if (!bus) continue;
    let e = lv[node.id];
    if (!e && node.kind === 'input') {
      // sonicanvas 未采集：设备正被外部进程录音 → 核的被动电平
      const entry = (state.physical.inputs || []).find((x) => x.id === node.ref?.id);
      const amb = entry && ambient[String(entry.hwId)];
      if (amb) e = { in: amb.rms, inCh: amb.ch || [], out: 0, outCh: [] };
    }
    if (!e) continue; // 无电平数据来源的节点不更新目标
    const main = bus === 'in' ? e.in : e.out;
    const chs = bus === 'in' ? e.inCh : e.outCh;
    let boost = 0;
    if (node.kind === 'device') {
      // 输出设备：sonicanvas 自身驱动（e.in）之外，正在播放到该设备的画布应用电平也计入
      // （与应用节点相同的 tap 测量；归因同琥珀默认输出连线 —— outputDeviceInfo）
      const entry = (state.physical.outputs || []).find((x) => x.id === node.ref?.id);
      if (entry) {
        const defOut = (state.physical.outputs.find((o) => o.default) || {}).id === entry.id;
        for (const app of p.nodes) {
          if (app.kind !== 'application') continue;
          const info = state.apps.find((a) => a.name === app.ref?.name);
          if (!info?.playing) continue;
          const targets = (info.outputDeviceInfo || []).map((d) => d.id);
          if (targets.includes(hardwareId(entry.hwId)) || (!targets.length && defOut)) {
            boost = Math.max(boost, lv[app.id]?.out || 0, ...(lv[app.id]?.outCh || [0]));
          }
        }
      }
    }
    // 节点电平不再按静音置零：核按增益前计量，静音时电平条仍反映源信号
    meterTargets[`nd-${node.id}`] = Math.max(main || 0, boost);
    meterTargets[`nd-${node.id}-L`] = chs?.[0] ?? main ?? 0;
    meterTargets[`nd-${node.id}-R`] = chs?.[1] ?? chs?.[0] ?? main ?? 0;
  }
  for (const [key, f] of Object.entries(flowEls)) {
    const fromNode = f.g.dataset.from;
    if (fromNode && !f.g.dataset.muted) meterTargets[`flow-${key}`] = lv?.[fromNode]?.out || 0;
  }
}

// 减少动态效果系统偏好（连线动画开关见 settings.flowAnim / animOn()）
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
  if (settings.meters) {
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
      // 削波指示：峰值逼近满幅（≈ -0.13 dBFS）→ 该通道电平条红框保持 ~1.2s
      if (fx.peak >= 0.985) fx.clipUntil = t + 1200;
      if (dom.cont) dom.cont.classList.toggle('clipped', (fx.clipUntil || 0) > t);
    }
  }
  // 连线动画与着色：流存在即恒流动（0 数据也动）；着色由 mute 状态决定
  // （line-muted = 灰，见 CSS），电平只调制速度与辉光。
  // 设置「连线流动动画」关闭（或系统减少动态效果）→ 圆点静止半透明，连线仍着色。
  const dt = flowPrevT ? Math.min(0.1, Math.max(0, (t - flowPrevT) / 1000)) : 0.016;
  flowPrevT = t;
  const flows = Object.values(flowEls);
  for (const f of flows) anySignal = true;
  const animate = animOn();
  for (const f of flows) {
    const target = settings.meters ? (meterTargets[`flow-${f.g.dataset.key}`] || 0) : 0;
    f.disp += (target - f.disp) * Math.min(1, dt * 10);
    f.g.classList.add('flowing');
    // 静音（line-muted）：同色变浅 —— 辉光与圆点透明度一并压低（线本体由 CSS opacity 处理）
    const faded = f.g.classList.contains('line-muted');
    f.glow.style.opacity = ((0.12 + 0.3 * Math.min(1, Math.sqrt(f.disp))) * (faded ? 0.25 : 1)).toFixed(3);
    f.dot.setAttribute('r', (2.1 + 1.1 * Math.min(1, Math.sqrt(f.disp))).toFixed(2));
    if (animate) {
      f.dot.style.opacity = faded ? '0.4' : '1';
      f.acc = (f.acc + dt * (0.24 + 0.35 * Math.min(1, Math.sqrt(f.disp)))) % 1;
      const pt = f.path.getPointAtLength(f.acc * f.len);
      f.dot.setAttribute('cx', pt.x);
      f.dot.setAttribute('cy', pt.y);
    } else {
      f.dot.style.opacity = faded ? '0.2' : '0.35';
    }
  }
  updateMeterTip(t); // 悬停读数（未悬停零开销；内部 150ms 节流）
  if (!anySignal && !flows.length) {
    if (!idleSince) idleSince = t;
    if (t - idleSince > 3000) stopMeters();
  } else idleSince = 0;
}

/* ---- 电平悬停读数：悬停任一电平条 → 实时 dBFS（瞬时各声道 + 峰值保持） ---- */
let meterHover = null; // { box, keys: [{key, tag}], tip }
let meterTipAt = 0;

const dbText = (v) => (v > 0.0001 ? (20 * Math.log10(v)).toFixed(1) : t('meter.silence'));

document.addEventListener('mouseover', (e) => {
  const box = e.target.closest?.('.card-meter, .sc-meter');
  if (!box || meterHover?.box === box) return;
  const keys = $$('[data-meter]', box).map((m) => ({
    key: m.dataset.meter,
    tag: /-L$/.test(m.dataset.meter) ? 'L' : /-R$/.test(m.dataset.meter) ? 'R' : '',
  }));
  if (!keys.length) return;
  let tip = $('#meter-tip');
  if (!tip) {
    tip = document.createElement('div');
    tip.id = 'meter-tip';
    tip.className = 'flow-tip meter-tip';
    tip.setAttribute('role', 'tooltip');
    document.body.appendChild(tip);
  }
  const r = box.getBoundingClientRect();
  tip.style.display = 'flex';
  tip.style.left = Math.min(window.innerWidth - 240, Math.max(8, r.left)) + 'px';
  tip.style.top = Math.max(8, r.top - 30) + 'px';
  meterHover = { box, keys, tip };
  meterTipAt = 0;
  updateMeterTip(performance.now());
  startMeters(); // 空闲停表期间悬停也要出读数（静默即 −∞）
});
document.addEventListener('mouseout', (e) => {
  if (meterHover && e.target.closest?.('.card-meter, .sc-meter') === meterHover.box) {
    meterHover.tip.style.display = 'none';
    meterHover = null;
  }
});

function updateMeterTip(now) {
  if (!meterHover) return;
  if (now - meterTipAt < 150) return; // ~6fps 足够读数，避免文本抖动
  meterTipAt = now;
  let peak = 0;
  const parts = meterHover.keys.map(({ key, tag }) => {
    const fx = meterFx[key] || { disp: 0, peak: 0 };
    peak = Math.max(peak, fx.peak || 0);
    return `${tag ? tag + ' ' : ''}${dbText(fx.disp)}`;
  });
  meterHover.tip.textContent = `${parts.join(' · ')} dBFS · ${t('meter.peak')} ${dbText(peak)}`;
}

function bindMeterDom() {
  meterDom = {};
  $$('[data-meter]').forEach((el) => {
    const key = el.dataset.meter;
    (meterDom[key] = meterDom[key] || {}).fill = el;
    meterDom[key].cont = el.closest('.dm') || el.closest('.card-meter'); // 削波指示挂在通道条上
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
/** 录音状态更新（SSE 'recordings' 事件——record start/stop 时服务端广播；前端零轮询）：
 *  刷新 REC 徽标/计时，进行中的计时每秒本地推进（毫秒字段只随事件到，UI 走本地时钟）。 */
function applyRecordings(recs) {
  if (!Array.isArray(recs)) return;
  const prev = JSON.stringify(state.recordings);
  state.recordings = recs;
  for (const r of recs) {
    const el = $(`.pnode[data-node="${r.nodeId}"] [data-rec-time]`);
    if (el) el.textContent = recTimeText(r.ms);
  }
  if (JSON.stringify(state.recordings) !== prev) render();
}
setInterval(() => { // 计时推进（纯本地时钟，不发请求）——多录音机并行时逐台按节点推进
  for (const r of state.recordings) {
    if (r.ms === undefined) continue;
    r.ms += 1000;
    const el = $(`.pnode[data-node="${r.nodeId}"] [data-rec-time]`);
    if (el) el.textContent = recTimeText(r.ms);
  }
}, 1000);

/* ---------------- popover（分类添加：设备 / 应用 / 插件） ---------------- */

let popover = null;
let popSearch = '';

/** 弹层公共底座：layer/aria/opener 焦点 + Tab 循环 + 上下键导航（行是 .pop-item 时）。
 *  render(el) 负责内容（添加弹层 / Profile 下拉共用）。 */
function openPopoverBase({ anchor, selector, kind, ariaLabel, render, at, externalSearch = false, width, align }) {
  closePopover();
  const layer = $('#popover-layer');
  layer.setAttribute('aria-hidden', 'false');
  const el = document.createElement('div');
  el.className = 'popover' + (kind ? ` pop-${kind}` : '');
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', ariaLabel);
  layer.appendChild(el);
  // width/align 存进 popover 配置：positionPopover 与 afterRender 的重定位共用同一事实
  popover = { el, kind, selector, opener: document.activeElement, at, externalSearch, width, align };
  render(el);
  positionPopover(anchor, el);
  anchor.setAttribute('aria-expanded', 'true');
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
  return el;
}

async function openAddPopover(selector, tab, at, opts = {}) {
  const anchor = $(selector);
  if (!anchor) return;
  if (!at) state.addAt = null; // 常规入口（搜索框/菜单栏）清掉可能残留的右键落点
  if (tab) state.addTab = tab;
  if (opts.externalSearch && !tab) state.addTab = 'all'; // 外部搜索面默认「全部」类目
  if (!opts.externalSearch && state.addTab === 'all') state.addTab = 'device'; // 内部模式无「全部」页签
  popSearch = ''; // 外部搜索面模式下过滤词由顶栏输入框的 input 事件驱动
  const el = openPopoverBase({
    anchor, selector, kind: 'add', ariaLabel: t('add.title'), render: renderPopover, at,
    externalSearch: !!opts.externalSearch,
    align: 'center', // 与居中搜索框对齐（其余入口锚点不在搜索框时中轴对齐同样成立）
  });
  quickTour.complete('add');
  // 驱动状态可能刚变（如刚装好 SonicanvasVirtualAudio）——打开时重拉一次，变化才重渲染
  api('GET', '/api/vdevices').then((vd) => {
    if (!vd || JSON.stringify(vd) === JSON.stringify(state.vdevices)) return;
    state.vdevices = vd;
    refreshPopoverBody();
  }).catch(() => {});
  const search = $('.pop-search', el);
  if (search) search.focus();
}

/* ---------------- 顶栏 ⋮ 更多选项（Chrome 式收纳：缩放 / 适配 / 整理 / 快捷键 / 设置） ---------------- */

/** 顶栏 ⋮ 菜单：低频命令收进单入口，顶栏只留 Profile / 添加 / 撤销重做 / 窗口控制。
 *  缩放行点按不关菜单（可连续步进，% 实时刷新），其余行执行后关闭 —— 与 Chrome 一致。 */
function openTopbarMenu() {
  const anchor = $('#topbar-menu-btn');
  if (!anchor) return;
  openPopoverBase({
    anchor, selector: '#topbar-menu-btn', kind: 'topbar',
    ariaLabel: t('topbar.menuAria'), render: renderTopbarMenu,
    width: 248, align: 'right', // Chrome 式：菜单右缘对按钮右缘
  });
  quickTour.complete('menu');
}

function renderTopbarMenu(el) {
  el.innerHTML = `
    <div class="tm-zoom" role="group" aria-label="${t('canvas.zoomAria')}">
      <button id="menu-zoom-out" title="${t('canvas.zoomOut')}" aria-label="${t('canvas.zoomOut')}">−</button>
      <button id="menu-zoom-level" title="${t('canvas.zoomReset')}">${Math.round(canvasZoom * 100)}%</button>
      <button id="menu-zoom-in" title="${t('canvas.zoomIn')}" aria-label="${t('canvas.zoomIn')}">+</button>
    </div>
    <button id="menu-zoom-fit" class="tm-item" data-menu="fit">${tiny(ICON.fit, 14)}<span>${t('canvas.fit')}</span></button>
    <button id="menu-arrange" class="tm-item" data-menu="arrange">${tiny(ICON.layout, 14)}<span>${t('canvas.arrange')}</span></button>
    <div class="tm-sep"></div>
    <button id="menu-shortcuts" class="tm-item" data-menu="shortcuts">${tiny(ICON.keyboard, 14)}<span>${t('shortcuts.title')}</span><kbd>?</kbd></button>
    <button id="menu-quick-tour" class="tm-item" data-menu="tour">${tiny(ICON.crosshair, 14)}<span>${t('tour.show')}</span></button>
    <div class="tm-sep"></div>
    <button id="menu-settings" class="tm-item" data-menu="settings">${tiny(ICON.gear, 14)}<span>${t('topbar.settings')}</span></button>
    <button id="menu-about" class="tm-item" data-menu="about">${tiny(ICON.shield, 14)}<span>${t('about.menu')}</span></button>`;
  const zoom = (dz) => {
    setZoom(canvasZoom + dz);
    $('#menu-zoom-level', el).textContent = `${Math.round(canvasZoom * 100)}%`;
  };
  $('#menu-zoom-out', el).addEventListener('click', () => zoom(-ZOOM_STEP));
  $('#menu-zoom-in', el).addEventListener('click', () => zoom(ZOOM_STEP));
  $('#menu-zoom-level', el).addEventListener('click', () => setZoom(1)); // 点击 % 复位（不关菜单）
  const done = (fn) => async () => { closePopover(); await fn(); };
  $('[data-menu="fit"]', el).addEventListener('click', done(zoomToFit));
  $('[data-menu="arrange"]', el).addEventListener('click', done(autoArrange));
  $('[data-menu="shortcuts"]', el).addEventListener('click', done(openShortcutsDialog));
  $('[data-menu="tour"]', el).addEventListener('click', done(() => quickTour.start()));
  $('[data-menu="settings"]', el).addEventListener('click', done(() => openSettings()));
  $('[data-menu="about"]', el).addEventListener('click', done(() => { settingsTab = 'about'; openSettings(); }));
}

/* ---------------- 键盘弹奏模式（键盘 = MIDI 琴键，Ableton 音乐打字布局） ---------------- */

// A 排白键 / W 排黑键（e.code：物理键位，与输入法/布局无关）；Z/X 换八度，Esc 退出
const MUSICAL_KEYS = {
  KeyA: 0, KeyW: 1, KeyS: 2, KeyE: 3, KeyD: 4, KeyF: 5, KeyT: 6, KeyG: 7,
  KeyY: 8, KeyH: 9, KeyU: 10, KeyJ: 11, KeyK: 12, KeyO: 13, KeyL: 14, KeyP: 15, Semicolon: 16,
};
const heldKeys = new Map(); // e.code -> midi note（keyup 关音；退出模式全关）

function togglePlayMode(nodeId) {
  if (state.playMode === nodeId) { exitPlayMode(); return; }
  state.playMode = nodeId;
  render();
  toast(t('midi.playOnToast'));
}

function exitPlayMode() {
  for (const [, note] of heldKeys) sendPlayKey(note, false); // 悬留音符全关（不留长音）
  heldKeys.clear();
  state.playMode = null;
  render();
}

function sendPlayKey(note, on) {
  const nodeId = state.playMode;
  if (!nodeId) return;
  api('POST', '/api/midi/keys', { nodeId, note, on, velocity: 100 }).catch(() => {}); // 弹奏热路径：不弹错误 toast
}

// 捕获阶段拦截：弹奏时无修饰键不进画布快捷键（Delete/M 误触是事故）；⌘/Ctrl 组合放行
document.addEventListener('keydown', (e) => {
  if (!state.playMode) return;
  const t0 = e.target;
  if (t0 && (t0.matches?.('input, select, textarea') || t0.isContentEditable)) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.code === 'Escape') { e.stopPropagation(); e.preventDefault(); exitPlayMode(); return; }
  e.stopPropagation();
  if (e.code === 'KeyZ' || e.code === 'KeyX') {
    e.preventDefault();
    if (!e.repeat) {
      state.playOctave = Math.max(0, Math.min(7, state.playOctave + (e.code === 'KeyZ' ? -1 : 1)));
      render();
    }
    return;
  }
  const off = MUSICAL_KEYS[e.code];
  if (off === undefined) return;
  e.preventDefault();
  if (e.repeat || heldKeys.has(e.code)) return; // 系统连发不重触发（琴键语义：按住 = 持续）
  const note = 12 * (state.playOctave + 1) + off; // C4=60 @ 八度 4
  if (note > 127) return;
  heldKeys.set(e.code, note);
  sendPlayKey(note, true);
}, true);

document.addEventListener('keyup', (e) => {
  if (!state.playMode) return;
  const note = heldKeys.get(e.code);
  if (note === undefined) return;
  e.stopPropagation();
  heldKeys.delete(e.code);
  sendPlayKey(note, false);
}, true);

// 失焦兜底：切窗口时 keyup 可能丢 —— 悬留音符全部关掉（不退弹奏模式）
window.addEventListener('blur', () => {
  if (!state.playMode || !heldKeys.size) return;
  for (const [, note] of heldKeys) sendPlayKey(note, false);
  heldKeys.clear();
});

/** MIDI 硬件源列表拉取（打开 MIDI tab / 热插拔事件）。 */
async function fetchMidiDevices() {
  try {
    const r = await api('GET', '/api/midi');
    state.midiDevices = r.devices || [];state.virtualMidiOutput = r.virtualOutput === true;
    state.midiDests = r.destinations || [];
  } catch { state.midiDevices = []; state.midiDests = []; }
  if (popover?.kind === 'add') refreshPopoverBody();
  render(); // 硬件 midi 卡片的在线/离线状态
}

/** 插件原生编辑器开关：POST /plugin-gui → 核进程弹/收独立原生窗口。乐观置位按钮，
 *  失败回滚；窗口被用户直接关闭时核发 plugin-gui 事件（SSE ambient）复位。 */
async function togglePluginNative(nodeId, p) {
  if (!p || !nodeId) return;
  const wantOpen = !state.pluginGui[nodeId];
  await doAction(async () => {
    try {
      await api('POST', `/api/profiles/${p.id}/nodes/${nodeId}/plugin-gui`, { open: wantOpen });
    } catch (err) {
      // 核错误码 → 本地化提示（原文是给日志的英文码）
      if (/no native ui/i.test(err.message)) throw new Error(t('plugin.noNativeUi'));
      if (/no gui session/i.test(err.message)) throw new Error(t('plugin.noGuiSession'));
      if (/not loaded/i.test(err.message)) throw new Error(t('plugin.notLoaded'));
      throw err;
    }
    if (wantOpen) state.pluginGui[nodeId] = true;
    else delete state.pluginGui[nodeId];
    render();
  });
}

/** 插件节点参数面板：每个参数一条滑杆（min..max，步进参数取整），
 *  当前值 = 节点 pluginParams 覆盖 ?? 扫描默认；去抖 PATCH。 */
function openPluginParamsPopover(node, anchor) {
  const scanned = (state.plugins?.plugins || []);
  const meta = scanned.find((x) => (x.format || 'clap') === node.ref?.format && (x.path || '') === (node.ref?.path || '') && x.id === node.ref?.pluginId);
  const params = (meta?.params || []).filter((pp) => !(pp.flags & (1 << 3))).slice(0, 64); // READ_ONLY 隐藏
  const el = openPopoverBase({
    anchor, selector: `[data-action="plug-params"][data-node="${node.id}"]`, kind: 'plugparams',
    ariaLabel: t('plugin.paramsTitle', { name: nodeLabel(node) }),
    render: (el) => {
      const vals = node.params.pluginParams || {};
      const row = (pp) => {
        const stepped = (pp.flags & 1) !== 0; // CLAP_PARAM_IS_STEPPED
        const min = pp.min ?? 0;
        const max = pp.max ?? 1;
        const cur = vals?.[String(pp.id)] ?? pp.default ?? min;
        const pctv = max > min ? ((cur - min) / (max - min) * 100).toFixed(1) : 0;
        const label = stepped ? String(Math.round(cur)) : fmtParamVal(cur, pp);
        return `
        <div class="pp-row">
          <span class="pp-name" title="${esc(pp.module ? pp.module + '/' + pp.name : pp.name)}">${esc(pp.name)}</span>
          <input type="range" min="${min}" max="${max}" step="${stepped ? 1 : (max - min) / 200}" value="${cur}"
            data-action="plug-param" data-node="${node.id}" data-param="${pp.id}" data-default="${pp.default ?? min}"
            data-pp="${esc(JSON.stringify({ unit: pp.unit, unitName: pp.unitName || unitNameFromName(pp.name), name: pp.name }))}"
            style="--fill:${pctv}%" aria-label="${esc(pp.name)}" aria-valuetext="${esc(label)}" />
          <span class="pp-val">${esc(label)}</span>
        </div>`;
      };
      el.innerHTML = `
        <div class="pop-head">
          <div class="pop-title">${ICON.knobs} ${esc(nodeLabel(node))}</div>
          ${meta?.version ? `<div class="pp-ver">${esc(meta.vendor || '')}${meta.vendor && meta.version ? ' · ' : ''}${esc(meta.version || '')}${meta.latency ? ` · ${t('plugin.latency', { n: meta.latency })}` : ''}</div>` : ''}
        </div>
        <div class="pop-body pp-body">
          ${params.length ? params.map(row).join('') : `<div class="pop-empty">${t('plugin.noParams')}</div>`}
          ${(meta?.params || []).length > params.length ? `<div class="pop-hint">${t('plugin.moreParams', { n: (meta.params || []).length - params.length })}</div>` : ''}
          ${!meta ? `<div class="pop-hint">${t('plugin.metaMissing')}</div>` : ''}
          ${state.platform === 'windows' ? `<button class="btn" data-action="plugin-replace" data-node="${node.id}">${t('plugin.replace')}</button><button class="btn" data-action="plugin-retry" data-node="${node.id}">${t('plugin.retry')}</button>` : ''}
        </div>`;
      const first = $('input[type="range"]', el) || $('[role="button"]', el);
      if (first) first.focus();
    },
  });
  return el;
}

async function openPluginReplacement(node, anchor) {
  const catalog = await api('GET', '/api/plugins');
  const plugins = (catalog.plugins || []).filter(p => ['clap', 'vst3', 'lv2'].includes(p.format));
  openPopoverBase({ anchor, kind: 'plugin-replacement', ariaLabel: t('plugin.replace'), render: el => {
    el.innerHTML = `<div class="pop-head"><div class="pop-title">${t('plugin.replace')}</div></div>
      <div class="pop-body"><label>${t('plugin.chooseReplacement')}<input type="search" style="width:100%" /></label>
      <p class="pop-hint">${t('plugin.replaceState')}</p><div class="replacement-choices"></div></div>`;
    const choices = $('.replacement-choices', el), search = $('input', el);
    const renderChoices = () => {
      const query = search.value.toLowerCase();
      const matched = plugins.filter(p => `${p.name} ${p.vendor} ${p.format}`.toLowerCase().includes(query));
      choices.innerHTML = matched.map(p => `<button class="btn" style="display:block;width:100%;margin:6px 0;text-align:start" data-action="plugin-replace-choice" data-node="${node.id}" data-plugin="${esc(JSON.stringify({format:p.format,id:p.id,path:p.path}))}">${esc(p.name || p.id)} · ${esc(p.format.toUpperCase())} · ${p.inChannels || 0} → ${p.outChannels || 0}</button>`).join('') || `<p role="status">${t('plugin.noReplacement')}</p>`;
    };
    search.addEventListener('input', renderChoices);renderChoices();search.focus();
  }});
}

/** 插件参数值展示（位数自适应：整数不带小数）。 */
function fmtParamVal(v, pp = null) {
  if (!Number.isFinite(v)) return '?';
  // AU 单位（AudioUnitParameterUnit，au_host 扫描落 unit/unitName）→ 真实单位显示；
  // 其余格式无单位元数据时按参数名启发式（"…(ms)" / "Hz" 后缀等）。
  const unit = pp ? pp.unit : undefined;
  const unitName = pp?.unitName || unitNameFromName(pp?.name || '');
  const n1 = (x) => String(Math.round(x * 10) / 10);
  const n2 = (x) => String(Math.round(x * 100) / 100);
  if (unit !== undefined && unit !== 0) {
    switch (unit) {
      case 3: return `${n2(v)}%`; // percent
      case 16: return `${n2(v)}%`; // equalPowerCrossfade（Apple 系 dry/wet 即此单位，0..100）
      case 4: return Math.abs(v) < 1 ? `${Math.round(v * 1000)} ms` : `${n2(v)} s`; // seconds
      case 5: return `${Math.round(v)} smpl`; // sampleFrames
      case 6: return `${n1(v)}°`; // phase (0..360)
      case 7: return `${n2(v)}×`; // rate
      case 8: return `${n1(v)} Hz`; // hertz
      case 9: return `${n1(v)} cents`; // cents
      case 10: return `${v > 0 ? '+' : ''}${n2(v)} st`; // relativeSemiTones
      case 11: return `${Math.round(v)} note`; // midiNoteNumber
      case 12: return `CC ${Math.round(v)}`; // midiController
      case 13: return `${v > 0 ? '+' : ''}${n2(v)} dB`; // decibels
      case 14: return `${n2(v)}×`; // linearGain
      case 15: return `${n1(v)}°`; // degrees
      case 19: return n2(v); // pan (-1..1)
      case 21: return `${n2(v)} oct`; // octaves
      case 22: return `${n1(v)} BPM`; // BPM
      case 23: return `${n1(v)} beats`; // beats
      case 25: return `${Math.round(v)} ms`; // milliseconds
      case 26: return `${n2(v)}:1`; // ratio
      case 65535: return unitName ? `${fmtNum(v)} ${unitName}` : fmtNum(v); // custom unit
    }
  } else if (unitName) {
    if (unitName === '%') return `${n2(v)}%`;
    return `${fmtNum(v)} ${unitName}`;
  }
  return fmtNum(v);
}
/** 位数自适应（整数不带小数）。 */
function fmtNum(v) {
  const a = Math.abs(v);
  if (a >= 1000) return String(Math.round(v));
  if (a >= 100) return String(Math.round(v * 10) / 10);
  if (a >= 1) return String(Math.round(v * 100) / 100);
  return String(Math.round(v * 1000) / 1000);
}
/** 滑杆上的参数元数据（data-pp 由渲染时写入；拖动实时标签用）。 */
function ppMetaOf(el) {
  try { return JSON.parse(el.dataset.pp || 'null'); } catch { return null; }
}
/** 参数名启发式单位（CLAP/LV2/VST3 扫描不带单位元数据时的兜底）："(ms)" / "(Hz)" 等后缀。 */
function unitNameFromName(name) {
  const m = /\(([^)]{1,6})\)\s*$/.exec(name || '');
  if (!m) return '';
  const u = m[1];
  return /^(ms|s|Hz|kHz|dB|%|st|semitones?|cents?|BPM|oct)$/i.test(u) ? u : '';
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
  // 外部搜索面：不把焦点抢回输入框（点画布关闭后焦点应留在画布侧）；Esc 路径焦点本就在框内
  const backToOpener = popover && popover.opener && popover.opener.isConnected
    && !(popover.externalSearch && popover.opener.id === 'topbar-search-input');
  if (backToOpener) popover.opener.focus();
  popover = null;
  // 顶栏搜索（外部搜索面）：关闭即清空 —— 它是一次性命令入口，不是持久状态。
  // 焦点仍在输入框（点搜索框本体/Esc 后）则保留文本，避免清掉正在输入的词。
  const ts = $('#topbar-search-input');
  if (ts && document.activeElement !== ts) ts.value = '';
  if (pendingRender) { pendingRender = false; render(); }
}

function positionPopover(anchor, el, w, align) {
  // 宽度/对齐：显式参数 > popover 配置（openPopoverBase 存入）> 默认 380/left ——
  // afterRender 的重定位不传参，配置不随重渲染丢失
  w = Math.min(w ?? popover?.width ?? 380, window.innerWidth - 24);
  align = align ?? popover?.align ?? 'left';
  // 指针定位模式（右键「在这里添加节点」）：贴指针展开，锚元素只承载 aria-expanded
  if (popover?.at) {
    el.style.width = w + 'px';
    el.style.top = '0px';
    const ph = el.offsetHeight;
    el.style.left = Math.min(Math.max(12, popover.at.x), window.innerWidth - w - 12) + 'px';
    el.style.top = Math.min(Math.max(10, popover.at.y), Math.max(10, window.innerHeight - ph - 10)) + 'px';
    return;
  }
  const r = anchor.getBoundingClientRect();
  // 对齐：left = 弹层左缘对锚左缘（默认）；center = 弹层中轴对锚中轴（搜索框）；
  // right = 右缘对右缘（⋮ 菜单，Chrome 式）；统一钳制在视口内
  let x = r.left;
  if (align === 'center') x = r.left + (r.width - w) / 2;
  else if (align === 'right') x = r.right - w;
  el.style.left = Math.min(Math.max(12, x), window.innerWidth - w - 12) + 'px';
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
    // 外部搜索面（顶栏搜索框）才有「全部」：跨类结果视图；内部入口保持五页签
    ...(popover.externalSearch ? [['all', `${ICON.layout} ${t('add.tabAll')}`]] : []),
    ['device', `${ICON.speaker} ${t('add.tabDevice')}`],
    ['vcard', `${ICON.wave} ${t('add.tabVCard')}`],
    ['app', `${ICON.app} ${t('add.tabApp')}`],
    ['plugin', `${ICON.flow} ${t('add.tabPlugin')}`],
    ['midi', `${ICON.piano} ${t('add.tabMidi')}`],
  ];
  el.innerHTML = `
    <div class="pop-head">
      <div class="pop-title">${ICON.plus} ${t('add.title')}</div>
      ${popover.externalSearch ? '' : `<input class="pop-search" type="search" placeholder="${t('common.search')}" value="${esc(popSearch)}" aria-label="${t('add.searchAria')}" />`}
      <div class="seg" style="margin-top:9px" role="tablist" aria-label="${t('add.title')}">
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
  // body 内表单（虚拟声卡名称输入框等）聚焦时不重建 —— 全量 innerHTML 会清空正在填写
  // 的输入、丢焦点和列表滚动，而任何配置回声（含自己拖节点的 PATCH 回证）都会走到这里。
  // 延后到焦点离开 body 再刷；缓 250ms 是避开「mousedown 触发 focusout」瞬间把按钮换掉、
  // 吃掉正在进行的点击（如填完名称直接点「创建」）。
  const ae = document.activeElement;
  if (ae && body.contains(ae) && ae.matches('input,select,textarea')) {
    if (!body.dataset.refreshDeferred) {
      body.dataset.refreshDeferred = '1';
      body.addEventListener('focusout', () => {
        delete body.dataset.refreshDeferred;
        setTimeout(refreshPopoverBody, 250); // 重入时焦点仍在表单内则重新挂起
      }, { once: true });
    }
    return;
  }
  body.innerHTML = addBodyHtml(); // 行内自带状态；勿再调 markPopoverAdded（无限递归）
}

/** 虚拟声卡自动命名：默认「虚拟声卡」，重名时递增序号（对已有卡名去重，含大小写）。 */
function suggestCardName() {
  const taken = new Set((state.physical.cards || []).map((c) => String(c.name || '').toLowerCase()));
  const base = t('sc.suggestName');
  if (!taken.has(base.toLowerCase())) return base;
  for (let i = 2; i < 100; i++) {
    if (!taken.has(`${base} ${i}`.toLowerCase())) return `${base} ${i}`;
  }
  return base;
}

/** 添加节点分类：设备（输出/输入/双向环回）/ 应用 / 插件（mixer·filter·recorder）。
 *  三类风格统一：右侧操作位 —— 设备/应用画布唯一，用 固定/已固定（pin/unpin）；
 *  插件可添加多个同类，用 +。双向设备（如 BlackHole）一次固定两个节点：输入 + 输出。 */
function addBodyHtml() {
  const d = selectedProfile();
  if (!d) return `<div class="pop-empty">${t('add.needProfile')}</div>`;
  const q = popSearch.toLowerCase();
  // 跨类搜索（顶栏搜索面）：输入非空或停在「全部」时，所有类别的命中分组列出 ——
  // 搜索范围 = 设备/虚拟声卡/应用/插件/MIDI 全目录。rowsOnly = 只出行，
  // 创建表单与浏览态入口留在各页签。
  if (popover?.externalSearch && (q || state.addTab === 'all')) {
    const sections = [
      ['add.tabDevice', addDeviceRows(q, d, true)],
      ['add.tabVCard', addVCardRows(q, d, true)],
      ['add.tabApp', addAppRows(q, d, true)],
      ['add.tabPlugin', addPluginRows(q, d, true)],
      ['add.tabMidi', addMidiRows(q, d, true)],
    ].filter(([, html]) => html.trim()); // 模板串即使无行也含换行空白 —— 按裁剪后内容判空，空组头不出现
    return sections.length
      ? sections.map(([label, html]) => `<div class="pop-group"><span>${t(label)}</span></div>${html}`).join('')
      : `<div class="pop-empty">${t('add.noResult')}</div>`;
  }
  const perTab = { device: addDeviceRows, vcard: addVCardRows, app: addAppRows, plugin: addPluginRows, midi: addMidiRows };
  return (perTab[state.addTab] || addDeviceRows)(q, d);
}

function addPluginRows(q, d, rowsOnly) {
    const meta = [
      ['mixer', ICON.flow, t('add.pluginMixerDesc'), 'var(--kind-mixer)'],
      ['filter', ICON.filter, t('add.pluginFilterDesc'), 'var(--kind-filter)'],
      ['recorder', ICON.rec, t('add.pluginRecDesc'), 'var(--kind-recorder)'],
      ['separator', ICON.split, t('add.pluginSeparatorDesc'), 'var(--kind-separator)'],
      ['tone', ICON.wave, t('add.pluginToneDesc'), 'var(--kind-input)'],
      ['player', ICON.play, t('add.pluginPlayerDesc'), 'var(--kind-player)'],
    ].filter(([k, , desc]) => `${kindLabel(k)} ${desc} ${KIND_ZH[k] || ''}`.toLowerCase().includes(q));
    // 第三方/系统插件（AU 系统组件 + CLAP/LV2 目录扫描；乐器无音频输入不可加）
    const scanned = state.plugins;
    const fmtOf = (x) => x.format || 'clap';
    // 乐器（notes：合成器/采样器，无音频输入）随 MIDI 支持放行 —— 只有既无音频输入
    // 又不收音符的异类才隐藏
    const usable = (scanned?.plugins || [])
      .filter((x) => ((x.inChannels ?? 0) > 0 || x.notes) && (x.outChannels ?? 0) > 0)
      .filter((x) => `${x.name} ${x.vendor} ${x.id}`.toLowerCase().includes(q));
    const instruments = (scanned?.plugins || []).filter((x) => !((x.inChannels ?? 0) > 0 || x.notes) || !((x.outChannels ?? 0) > 0)).length;
    const groupDefs = [
      ['au', t('add.auGroup'), t('add.auEmpty'), settings.pluginAu],
      ['clap', t('add.clapGroup'), t('add.clapEmpty'), settings.pluginClap],
      ['lv2', t('add.lv2Group'), t('add.lv2Empty'), settings.pluginLv2],
      ['vst3', t('add.vst3Group'), t('add.vst3Empty'), settings.pluginVst3],
    ];
    let refreshPlaced = false;
    const groupHtml = ([fmt, label, emptyText, enabled]) => {
      if (!enabled) return ''; // 偏好关闭的格式整组隐藏
      const list = usable.filter((x) => fmtOf(x) === fmt);
      // 搜索中且本组无命中时整组隐藏（避免三组空态刷屏）
      if ((q || rowsOnly) && !list.length) return ''; // 搜索中或「全部」视图：空组整组隐藏
      let html = `<div class="pop-group"><span>${label}</span>`;
      if (!refreshPlaced) {
        refreshPlaced = true;
        html += `<button class="btn icon sm" data-action="plugins-refresh" title="${t('add.clapRefresh')}" aria-label="${t('add.clapRefresh')}">${ICON.gear}</button>`;
      }
      html += '</div>';
      if (!scanned) return html + `<div class="pop-empty">${t('add.clapUnavailable')}</div>`;
      if (scanned.error) return html + `<div class="pop-empty">${t('add.clapScanError', { msg: scanned.error })}</div>`;
      if (!list.length) {
        return html + `<div class="pop-empty">${emptyText}
          <div class="pop-hint">${fmt === 'au' ? t('add.auDirHint') : t('add.clapDirHint')}</div></div>`;
      }
      return html + list.map((x) => popoverRow({
        icon: x.notes && !(x.inChannels > 0) ? ICON.piano : ICON.knobs,
        tint: x.notes && !(x.inChannels > 0) ? 'var(--kind-midi)' : 'var(--kind-plugin)', name: x.name,
        meta: `${x.vendor ? esc(x.vendor) + ' · ' : ''}${x.notes && !(x.inChannels > 0) ? '♪' : x.inChannels}→${x.outChannels} · ${t('add.clapParams', { n: (x.params || []).length })}`,
        state: 'plus',
        data: { 'data-action': 'add-3p', 'data-format': fmt, 'data-path': esc(x.path || ''), 'data-id': esc(x.id) },
      })).join('');
    };
    const thirdHtml = state.platform === 'windows' && scanned?.available === false ? `<div class="pop-hint">${t('windows.pluginsPending')}</div>` : groupDefs.map(groupHtml).join('');
    // Block 库：多选存的子图（实例内嵌定义副本；行内可删/导出，底部导入入口）
    const blocks = (state.blocks || []).filter((b) => b.name.toLowerCase().includes(q));
    let blockHtml = '';
    if (!q || blocks.length) {
      blockHtml = `<div class="pop-group"><span>${t('block.group')}</span>
        <button class="btn icon sm" data-action="block-import" title="${t('block.import')}" aria-label="${t('block.import')}">${tiny(ICON.upload, 13)}</button></div>`;
      blockHtml += blocks.length
        ? blocks.map((b) => popoverRow({
          icon: ICON.block, tint: 'var(--kind-block)', name: b.name,
          meta: t('block.rowMeta', { n: b.nodes, i: b.inputs, o: b.outputs }),
          state: 'plus',
          data: { 'data-action': 'add-block', 'data-id': esc(b.id) },
          extra: `
            <button class="btn icon sm ghost pi-extra pi-hover" data-action="block-export-row" data-id="${esc(b.id)}" data-name="${esc(b.name)}"
              title="${t('block.export')}" aria-label="${t('block.export')}">${tiny(ICON.download, 13)}</button>
            <button class="btn icon sm danger ghost pi-extra" data-action="block-del-row" data-id="${esc(b.id)}" data-name="${esc(b.name)}"
              title="${t('block.deleteLib')}" aria-label="${t('block.deleteLib')}">${tiny(ICON.trash, 13)}</button>`,
        })).join('')
        : `<div class="pop-hint">${t('block.empty')}</div>`;
    }
    return `${meta.length ? meta.map(([k, icon, desc, tint]) =>
      popoverRow({ icon, tint, name: kindLabel(k), meta: desc, state: 'plus', data: { 'data-action': 'add-plugin', 'data-kind': k } })).join('') : ''}
      ${blockHtml}
      ${q && !usable.length ? '' : thirdHtml}
      ${instruments > 0 && !q && !rowsOnly ? `<div class="pop-hint">${t('add.clapInstrumentsSkipped', { n: instruments })}</div>` : ''}
      ${!q && !rowsOnly && !meta.length && !thirdHtml && !blockHtml ? `<div class="pop-empty">${t('add.noPlugin')}</div>` : ''}`;
  }

function addMidiRows(q, d, rowsOnly) {

    const devs = (state.midiDevices || []).filter((x) => (x.name || '').toLowerCase().includes(q));
    const nodeFor = (refId) => d.nodes.find((n) => n.kind === 'midi' && String(n.ref?.id) === String(refId));
    const items = [];
    const kb = nodeFor('keyboard');
    if (!q || t('midi.keyboardName').toLowerCase().includes(q)) {
      items.push(popoverRow({
        icon: ICON.keyboard, tint: 'var(--kind-midi)', name: t('midi.keyboardName'), meta: t('midi.keyboardMeta'),
        state: kb ? 'unpin' : 'plus',
        data: kb ? { 'data-action': 'pin-row', 'data-ids': kb.id } : { 'data-action': 'add-midi', 'data-virtual': '1' },
      }));
    }
    for (const dev of devs) {
      const existing = nodeFor(dev.id);
      items.push(popoverRow({
        icon: ICON.piano, tint: 'var(--kind-midi)', name: dev.name, meta: t('midi.hwMeta'),
        state: existing ? 'unpin' : 'plus',
        data: existing
          ? { 'data-action': 'pin-row', 'data-ids': existing.id }
          : { 'data-action': 'add-midi', 'data-id': esc(String(dev.id)), 'data-name': esc(dev.name) },
      }));
    }
    if (!devs.length && !q && !rowsOnly) items.push(`<div class="pop-hint">${t('midi.noHw')}</div>`);
    // —— 步进音序器（MIDI 源：音频时钟驱动，可多个）——
    if (!q || `${kindLabel('seq')} ${KIND_ZH.seq || ''} ${t('seq.rowMeta')}`.toLowerCase().includes(q)) {
      items.push(popoverRow({
        icon: ICON.seq, tint: 'var(--kind-seq)', name: kindLabel('seq'), meta: t('seq.rowMeta'),
        state: 'plus', data: { 'data-action': 'add-plugin', 'data-kind': 'seq' },
      }));
    }
    // —— MIDI 输出（画布 MIDI 线可以指向的对外出口）—— 无命中不露组头（跨类搜索不刷屏）
    const outRows = [];
    const outFor = (refId) => d.nodes.find((n) => n.kind === 'midiout' && String(n.ref?.id) === String(refId));
    const vOut = outFor('virtual');
    if ((state.platform !== 'windows' || state.virtualMidiOutput) && (!q || t('midiout.virtualName').toLowerCase().includes(q))) {
      outRows.push(popoverRow({
        icon: ICON.cast, tint: 'var(--kind-midi)', name: t('midiout.virtualName'), meta: t('midiout.virtualRowMeta'),
        state: vOut ? 'unpin' : 'plus',
        data: vOut ? { 'data-action': 'pin-row', 'data-ids': vOut.id } : { 'data-action': 'add-midiout', 'data-virtual': '1' },
      }));
    }
    for (const dest of (state.midiDests || []).filter((x) => (x.name || '').toLowerCase().includes(q))) {
      const existing = outFor(dest.id);
      outRows.push(popoverRow({
        icon: ICON.piano, tint: 'var(--kind-midi)', name: dest.name, meta: t('midiout.hwMeta'),
        state: existing ? 'unpin' : 'plus',
        data: existing
          ? { 'data-action': 'pin-row', 'data-ids': existing.id }
          : { 'data-action': 'add-midiout', 'data-id': esc(String(dest.id)), 'data-name': esc(dest.name) },
      }));
    }
    if (outRows.length) items.push(`<div class="pop-group"><span>${t('midiout.group')}</span></div>`, ...outRows);
    if (rowsOnly || q) return items.join('');
    return items.join('') || `<div class="pop-empty">${t('midi.noHw')}</div>`;
  }

function addAppRows(q, d, rowsOnly) {

    const apps = [...state.apps]
      .sort((a, b) => (b.audioActive ? 1 : 0) - (a.audioActive ? 1 : 0) || (b.pid ? 1 : 0) - (a.pid ? 1 : 0) || a.name.localeCompare(b.name))
      .filter((a) => a.name.toLowerCase().includes(q))
      .filter((a) => !isSelfApp(a.name))
      // 系统守护进程（arkaudiod 等非 .app 进程）默认隐藏；缺失标志（旧核）按应用保留
      .filter((a) => settings.showSystemProcesses || a.isApp !== false);
    // 「从文件系统添加」与系统进程开关是浏览态入口 —— 搜索/「全部」视图不出现
    const chrome = (!q && !rowsOnly) ? `
    <div class="pop-sys pop-sys-pick" data-action="app-pick" role="button" tabindex="0" title="${t('add.pickHint')}">
      <span>${t('add.notRunningHint')}</span>
      <b>+ ${t('common.add')}</b>
    </div>
    <div class="pop-sys" data-action="toggle-sys-procs" role="button" tabindex="0">
      <span>${t('add.showSystemProcs')}</span>
      <b>${settings.showSystemProcesses ? t('common.on') : t('common.off')}</b>
    </div>` : '';
    return `${chrome}
    ${apps.map((a) => {
      const node = d.nodes.find((n) => n.kind === 'application' && n.ref?.name === a.name);
      return popoverRow({
        icon: ICON.app + appIconImg(a.name, a.executablePath), name: a.name,
        meta: a.recording ? t('add.metaRecording') : a.audioActive ? t('add.metaPlaying') : a.pid ? t('add.metaRunning') : t('add.metaNotRunning'),
        state: !node ? 'add' : (node.params?.pinned ? 'unpin' : 'pin'),
        data: node
          ? { 'data-action': 'pin-row', 'data-ids': node.id }
          : { 'data-action': 'add-app', 'data-ref-name': esc(a.name) },
      });
    }).join('')}
    ${apps.length || q || rowsOnly ? '' : `<div class="pop-empty">${t('add.noApp')}</div>`}`;
  }

function addVCardRows(q, d, rowsOnly) {

    const cards = (state.physical.cards || []).filter((x) => x.name.toLowerCase().includes(q));
    const devNode = (c) => d.nodes.find((n) => n.kind === 'soundcard' && ((n.ref?.uid && c.uid && n.ref.uid === c.uid) || n.ref?.id === c.id));
    const devState = (nodes) => {
      if (!nodes.every(Boolean)) return { state: 'add', nodes: nodes.filter(Boolean) };
      return nodes.every((n) => n.params?.pinned)
        ? { state: 'unpin', nodes }
        : { state: 'pin', nodes };
    };
    const items = [];
    const vd = state.vdevices || { driver: false, devices: [] };
    // 搜索中隐藏创建表单（与设备 tab 指路条同策略：搜索态不打扰结果列表）
    if ((vd.canCreate === true || (vd.driver && vd.canCreate !== false)) && !q && !rowsOnly) {
      // 自动命名：预填一个可用名（虚拟声卡 / 虚拟声卡 2 / …），清空提交也回落到它 ——
      // 「一键创建」而不是「先想名字再创建」
      const suggested = suggestCardName();
      items.push(`
      <div class="vd-create">
        <div class="vd-form">
          <input class="vd-name" type="text" maxlength="48" value="${esc(suggested)}" placeholder="${t('sc.namePh')}" aria-label="${t('sc.namePh')}" />
          <select class="vd-ch" aria-label="${t('sc.channels')}">
            ${(state.platform === 'windows' ? Array.from({ length: 64 }, (_, i) => i + 1) : [2, 4, 6, 8, 16, 32, 64]).map((c) => `<option value="${c}" ${c === 2 ? 'selected' : ''}>${c} ${t('sc.chUnit')}</option>`).join('')}
          </select>
          <button class="btn sm" data-action="vdev-create">${ICON.plus} ${t('sc.create')}</button>
        </div>
        <div class="pop-hint">${t(vd.managementMode === 'service' ? 'sc.serviceManaged' : 'sc.createHint')}</div>
      </div>`);
    } else if (!q && !rowsOnly && !vd.driver) {
      items.push(`<div class="pop-hint">${t('sc.driverMissing')}</div>`);
    }
    for (const c of cards) {
      const { state: st, nodes } = devState([devNode(c)]);
      items.push(popoverRow({
        icon: ICON.wave, tint: 'var(--kind-soundcard, var(--kind-output))', name: c.name,
        // meta 只保留通道数与「默认」标记；managed 信息本就多余（可删按钮已区分托管卡），长 meta 会把名称挤截断
        meta: t('sc.rowMeta', { n: c.channels }) + (c.default ? ` · ${t('add.flagDefault')}` : ''),
        state: st,
        data: st === 'add'
          ? { 'data-action': 'add-card', 'data-ref-id': esc(c.id), 'data-ref-name': esc(c.name), 'data-uid': esc(c.uid || '') }
          : { 'data-action': 'pin-row', 'data-ids': nodes.map((n) => n.id).join(',') },
        // sonicanvas 管理的卡：行内直接删（创建/删除对称集中在添加弹层 —— 卡不在画布上
        // 时节点 × 不可达，否则设备没有任何删除入口）；非托管卡（BlackHole 等）不可删
        extra: c.managed ? `
          <button class="btn icon sm danger ghost pi-extra" data-action="vdev-del-row" data-uid="${esc(c.uid || '')}" data-name="${esc(c.name)}"
            title="${t('sc.deleteDevice')}" aria-label="${t('sc.deleteDevice')}">${tiny(ICON.trash, 13)}</button>` : '',
      }));
    }
    if (rowsOnly || q) return items.length ? items.join('') : '';
    return items.join('') || `<div class="pop-empty">${t('sc.tabEmpty')}</div>`;
  }

function addDeviceRows(q, d, rowsOnly) {
// 设备 tab：物理输出 / 输入分组列出（新建虚拟声卡不在此列 —— 创建属「虚拟声卡」tab，
// 底部只留一行文字入口指路，不再以设备行的形态混进物理列表）
// v4 单一形态：虚拟双向设备（声卡类）只在「虚拟声卡」tab 出合一节点，物理 tab 不再
// 列出其输入/输出侧（此前可从这里添加拆分 input 节点 —— 兼容入口随 v4 移除）
  const cardIds = new Set((state.physical.cards || []).flatMap((c) => [c.id, c.renderEndpointId, c.captureEndpointId].filter(Boolean)));
  const outs = state.physical.outputs.filter((x) => x.name.toLowerCase().includes(q) && !cardIds.has(x.id));
  const ins = state.physical.inputs.filter((x) => x.name.toLowerCase().includes(q) && !cardIds.has(x.id));
  const devNode = (refId) => d.nodes.find((n) => (n.kind === 'device' || n.kind === 'input') && n.ref?.id === refId);
  const devState = (nodes) => {
    if (!nodes.every(Boolean)) return { state: 'add', nodes: nodes.filter(Boolean) };
    return nodes.every((n) => n.params?.pinned)
      ? { state: 'unpin', nodes }
      : { state: 'pin', nodes };
  };
  const items = [];
  // 「设为默认」hover 按钮：仅非默认设备显示（默认徽标已在 meta）
  const setDefaultBtn = (dev, scope) => (dev.default || dev.canSetDefault === false ? '' : `
    <button class="btn icon sm ghost pi-extra pi-hover" data-action="set-default" data-hw-id="${esc(dev.hwId)}" data-scope="${scope}" data-name="${esc(dev.name)}"
      title="${t('add.setDefault')}" aria-label="${t('add.setDefault')}">${tiny(ICON.star, 13)}</button>`);
  if (outs.length) items.push(`<div class="pop-group"><span>${t('add.outGroup')}</span></div>`);
  for (const o of outs) {
    const { state: st, nodes } = devState([devNode(o.id)]);
    items.push(popoverRow({
      icon: ICON.speaker, name: o.name,
      // 分组头已标方向，行 meta 只留状态旗标（系统默认）—— 不再逐行重复「输出/输入」
      meta: o.default ? t('add.flagDefault') : '',
      state: st,
      data: st === 'add'
        ? { 'data-action': 'add-device', 'data-cap': 'out', 'data-ref-id': esc(o.id), 'data-ref-name': esc(o.name) }
        : { 'data-action': 'pin-row', 'data-ids': nodes.map((n) => n.id).join(',') },
      extra: setDefaultBtn(o, 'output'),
    }));
  }
  if (ins.length) items.push(`<div class="pop-group"><span>${t('add.inGroup')}</span></div>`);
  for (const i of ins) {
    const { state: st, nodes } = devState([devNode(i.id)]);
    items.push(popoverRow({
      icon: ICON.mic, name: i.name, meta: i.virtual ? t('add.flagVirtual') : '',
      state: st,
      data: st === 'add'
        ? { 'data-action': 'add-device', 'data-cap': 'in', 'data-ref-id': esc(i.id), 'data-ref-name': esc(i.name) }
        : { 'data-action': 'pin-row', 'data-ids': nodes.map((n) => n.id).join(',') },
      extra: setDefaultBtn(i, 'input'),
    }));
  }
  // 指路条（文字链接，非设备行）：驱动在才有得建；搜索过滤时不打扰结果列表
  if (!q && !rowsOnly && ((state.vdevices || {}).driver || state.vdevices?.canCreate === true)) {
    items.push(`<div class="pop-foot-hint" data-action="add-tab" data-tab="vcard" role="button" tabindex="0">${t('sc.deviceTabHint')}</div>`);
  }
  if (!items.length) return (q || rowsOnly) ? '' : `<div class="pop-empty">${t('add.noDevice')}</div>`;
  return items.join('');
}



/** 统一行模板：图标 + 名称/说明 + 右侧操作位（随 state 变化）。
 *  state ∈ add（固定到画布）| pin（已显示未固定 → 固定）| unpin（已固定 → 取消）| plus（插件添加） */
function popoverRow({ icon, tint, name, meta, state, data, extra = '' }) {
  const attrs = Object.entries(data).map(([k, v]) => `${k}="${v}"`).join(' ');
  const right = {
    add: `<span class="pi-act">${tiny(ICON.pin, 13)}<i>${t('add.actPin')}</i></span>`,
    pin: `<span class="pi-act accent">${tiny(ICON.pin, 13)}<i>${t('add.actPin')}</i></span>`,
    unpin: `<span class="pi-act ok">${tiny(ICON.pinOff, 13)}<i>${t('add.actPinned')}</i></span>`,
    plus: `<span class="pi-act">${tiny(ICON.plus, 13)}<i>${t('add.actAdd')}</i></span>`,
  }[state];
  const hint = {
    add: t('add.hintAdd'),
    pin: t('add.hintPin'),
    unpin: t('add.hintUnpin'),
    plus: t('add.hintPlus'),
  }[state];
  return `
  <div class="pop-item" ${attrs} data-state="${state}" role="button" tabindex="0" title="${esc(hint)}">
    <span class="pi-icon" ${tint ? `style="color:${tint}"` : ''}>${icon}</span>
    <span class="pi-name">${esc(name)}</span>
    <span class="pi-meta">${meta}</span>
    ${extra}
    ${right}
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

/** profile 快照更新后刷新弹层行（行内已带 固定/已固定 状态，重渲染即同步）。 */
function markPopoverAdded() {
  if (popover?.kind === 'add') refreshPopoverBody();
}

/* ---------------- events ---------------- */

/* click 分发表：data-action → 处理函数（el = 触发元素，p = 当前 profile，e = 事件）。
 * EARLY_ACTIONS：弹层/设置/权限等全局交互，不参与「点击弹层外自动关弹层」与 !p 拦截
 * （与原 if 链中位于 closePopover / if (!p) 之前的分支一一对应）。 */
const EARLY_ACTIONS = new Set([
  'open-profiles', 'open-topbar-menu', 'open-settings', 'close-settings', 'settings-tab', 'open-perms', 'close-perms',
  'reload-gui', 'set-theme', 'set-lang', 'ob-req', 'ob-settings', 'prf-new', 'prf-export',
  'prf-import', 'prf-select', 'prf-rename', 'template', 'add-tab', 'app-pick', 'pin-row',
  'add-card', 'vdev-create', 'vdev-del-row', 'vdev-del', 'add-device', 'add-app', 'add-plugin',
  'add-3p', 'add-midi', 'add-midiout', 'plugins-refresh', 'plug-params', 'set-default', 'toggle-sys-procs', 'shortcuts',
  'add-block', 'block-del-row', 'block-export-row', 'block-import',
  'plugin-retry', 'plugin-replace', 'plugin-replace-choice', 'open-notices',
]);
const ACTIONS = {
  'open-profiles': () => {
    if (popover?.kind === 'profile') closePopover();
    else openProfilePopover();
  },
  'open-topbar-menu': () => {
    if (popover?.kind === 'topbar') closePopover();
    else openTopbarMenu();
  },
  'open-settings': (el) => {
    const layer = $('#settings-layer');
    if (layer.getAttribute('aria-hidden') === 'false') closeSettings();
    else openSettings(el.dataset.section);
  },
  'close-settings': () => closeSettings(),
  'settings-tab': (el) => {
    settingsTab = el.dataset.tab || 'general';
    updateSettingsDom(true); // 只换内容：卡片壳不动，动画不重播
  },
  'open-perms': () => openPermsDialog(true),
  // × 与 Later 都是用户主动搁置：本会话不再自动弹（齿轮红点/设置入口仍在）
  'close-perms': () => { sessionStorage.setItem('sonicanvas-perms-later', '1'); closePermsDialog(); },
  'reload-gui': () => location.reload(),
  'shortcuts': () => openShortcutsDialog(),
  'open-notices': () => openNoticesDialog(),
  'set-theme': (el) => {
    settings.theme = el.dataset.theme;
    saveSettings();
    applyTheme();
    updateSettingsDom();
  },
  'set-lang': (el) => {
    settings.lang = el.dataset.lang;
    saveSettings();
    setLang(settings.lang);
    applyLang();
    render();
    updateSettingsDom();
  },
  'ob-req': (el) => requestPermission(el.dataset.kind),
  'ob-settings': async (el) => {
    const kind = el.dataset.kind;
    await doAction(async () => {
      await api('POST', '/api/permissions/open-settings', { kind });
      toast(t('toast.settingsOpened'));
    });
  },
  'prf-new': () => {
    if (popover?.kind === 'profile') renderProfilePopover('new');
  },
  'prf-export': async (el) => {
    const target = state.profiles.find((x) => x.id === el.dataset.id);
    if (!target) return;
    await doAction(async () => {
      const res = await fetch(`/api/profiles/${target.id}/export`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `sonicanvas-${target.name.replace(/[^\p{L}\p{N}_-]+/gu, '_')}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      toast(t('toast.exported', { name: esc(target.name) }));
    });
  },
  'prf-import': () => {
    // 导入配置：原生文件选择（sonicanvas 导出 JSON）→ POST 重建为新 Profile
    let input = $('#prf-import-input');
    if (!input) {
      input = document.createElement('input');
      input.type = 'file';
      input.id = 'prf-import-input';
      input.accept = 'application/json,.json';
      input.style.display = 'none';
      input.addEventListener('change', async () => {
        const file = input.files?.[0];
        input.value = '';
        if (!file) return;
        await doAction(async () => {
          const payload = JSON.parse(await file.text());
          const created = await api('POST', '/api/profiles/import', { profile: payload.profile || payload });
          state.selectedId = created.id;
          toast(t('toast.imported', { name: esc(created.name) }));
          await refreshProfiles();
          render();
        });
      });
      document.body.appendChild(input);
    }
    input.click();
  },
  'prf-select': (el) => {
    const row = el.closest('.pr-row');
    if (row && row.dataset.id !== state.selectedId) {
      state.selectedId = row.dataset.id;
      cancelSticky();
      render();
    }
    closePopover();
  },
  'prf-rename': (el) => {
    const row = el.closest('.pr-row');
    const target = state.profiles.find((x) => x.id === el.dataset.id);
    const nameEl = row?.querySelector('.pr-name');
    if (!target || !nameEl) return;
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'pr-name-input';
    input.value = target.name;
    nameEl.replaceWith(input);
    renaming = true;
    input.focus();
    input.select();
    const commit = async () => {
      renaming = false;
      const name = input.value.trim();
      if (name && name !== target.name) await doAction(() => api('PATCH', `/api/profiles/${target.id}`, { name }));
      if (popover?.kind === 'profile') renderProfilePopover('list');
      render();
    };
    input.addEventListener('blur', commit);
    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') input.blur();
      if (ev.key === 'Escape') { input.removeEventListener('blur', commit); renaming = false; renderProfilePopover('list'); render(); }
    });
  },
  'template': async (el) => { const tp = el.dataset.t; closePopover(); await applyTemplate(tp); },
  'add-tab': (el) => {
    if (!popover) return;
    state.addTab = el.dataset.tab;
    popSearch = '';
    const s = $('.pop-search', popover.el);
    if (s) s.value = '';
    renderPopover();
    if (state.addTab === 'midi') fetchMidiDevices(); // 硬件源懒加载（到位后原地刷新列表）
  },
  'app-pick': async (el, p) => {
    if (!popover) return;
    closePopover();
    toast(t('add.pickHint'));
    const res = await doAction(() => api('POST', '/api/apps/pick', {}));
    if (!res || res.canceled || !res.name || !p) return;
    await doAction(async () => {
      const cnt = p.nodes.filter((n) => n.kind === 'application' && n.x !== undefined).length;
      const spot = placeVisible(p, 36, 36 + cnt * 168);
      const node = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'application', app: res.name, ...(res.executablePath ? { executablePath: res.executablePath, platform: 'windows' } : {}), pinned: true, x: spot.x, y: spot.y });
      await ensureActive(p);
      await refreshProfiles();
      await autoWire(p.id, node);
    });
  },
  'pin-row': async (el, p) => {
    // 设备/应用弹层行的固定/取消固定（双向设备一次作用于两个节点）
    const ids = String(el.dataset.ids || '').split(',').filter(Boolean);
    const toPin = el.dataset.state === 'pin';
    await doAction(async () => {
      for (const id of ids) await api('PATCH', `/api/profiles/${p.id}/nodes/${id}`, { pinned: toPin });
      toast(toPin ? t('toast.pinned') : t('toast.unpinned'));
    });
    refreshPopoverBody();
  },
  'add-card': async (el, p) => {
    if (el.dataset.state !== 'add') return;
    await doAction(async () => {
      const laneY = 36 + p.nodes.filter((n) => (n.x ?? -1) >= LANE_X.out && (n.x ?? -1) < LANE_X.out + 240).length * LANE_H;
      const spot = placeVisible(p, LANE_X.out, laneY);
      const device = { id: el.dataset.refId, name: el.dataset.refName };
      if (el.dataset.uid) device.uid = el.dataset.uid;
      await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'soundcard', device, pinned: true, x: spot.x, y: spot.y });
      await ensureActive(p);
      await refreshProfiles();
      markPopoverAdded();
    });
  },
  'vdev-create': async (el) => {
    const row = el.closest('.vd-create');
    // 名称留空 → 用建议名（自动命名兜底，不再报错打断创建）
    const name = $('.vd-name', row)?.value?.trim() || suggestCardName();
    const channels = Number($('.vd-ch', row)?.value || 2);
    closePopover();
    await doAction(async () => {
      await api('POST', '/api/vdevices', { name, channels });
      toast(t('toast.vdevCreated', { name: `<code>${esc(name)}</code>`, n: channels }));
      await refreshProfiles();
      await onAmbientChange();
    });
  },
  'vdev-del-row': async (el) => {
    const uid = el.dataset.uid;
    const name = el.dataset.name || '';
    const okDel = await confirmModal({ title: t('sc.deleteDevice'), body: t('sc.deleteConfirm', { name: esc(name) }), confirmText: t('common.delete') });
    if (!okDel) return;
    await doAction(async () => {
      await api('DELETE', `/api/vdevices/${encodeURIComponent(uid)}`);
      toast(t('toast.vdevDeleted'));
      await refreshProfiles();
      await onAmbientChange();
    });
    refreshPopoverBody();
  },
  'vdev-del': async (el) => {
    const uid = el.dataset.uid;
    const okDel = await confirmModal({ title: t('sc.deleteDevice'), body: t('sc.deleteConfirm', { name: esc(el.dataset.node ? (selectedProfile()?.nodes.find((x) => x.id === el.dataset.node)?.ref?.name || '') : '') }), confirmText: t('common.delete') });
    if (!okDel) return;
    await doAction(async () => {
      await api('DELETE', `/api/vdevices/${encodeURIComponent(uid)}`);
      toast(t('toast.vdevDeleted'));
      await refreshProfiles();
      await onAmbientChange();
    });
  },
  'add-device': async (el, p) => {
    if (el.dataset.state !== 'add') return;
    const cap = el.dataset.cap;
    await doAction(async () => {
      const laneY = (lane) => 36 + p.nodes.filter((n) => (n.x ?? -1) >= lane && (n.x ?? -1) < lane + 240).length * LANE_H;
      if (cap === 'in') {
        const spot = placeVisible(p, LANE_X.source, laneY(LANE_X.source));
        await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'input', device: { id: el.dataset.refId, name: el.dataset.refName }, pinned: true, x: spot.x, y: spot.y });
        await ensureActive(p);
      } else {
        // 输出/输入两个方向在弹层里已是独立行（双向设备拆两节点），此处只处理单方向
        const spot = placeVisible(p, LANE_X.out, laneY(LANE_X.out));
        const node = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'device', device: { id: el.dataset.refId, name: el.dataset.refName }, pinned: true, x: spot.x, y: spot.y });
        await ensureActive(p);
        await refreshProfiles();
        await autoWire(p.id, node);
        markPopoverAdded();
        return;
      }
      await refreshProfiles();
      markPopoverAdded();
    });
  },
  // 设备行 hover 星标：切换系统默认输入/输出（徽标随 physical 刷新移动）
  'set-default': async (el) => {
    const hwId = hardwareId(el.dataset.hwId);
    const scope = el.dataset.scope === 'input' ? 'input' : 'output';
    const name = el.dataset.name || '';
    await doAction(async () => {
      await api('POST', '/api/system/default', { hwId, scope });
      toast(t('toast.setDefault', { dir: t(scope === 'input' ? 'add.metaIn' : 'add.metaOut'), name: `<code>${esc(name)}</code>` }));
      // onAmbientChange 有 500ms 节流 —— 这里直接刷新 physical 让默认徽标/按钮即时换位
      await api('GET', '/api/physical?refresh=1').then((x) => { state.physical = x; }).catch(() => {});
      refreshPopoverBody();
    });
  },
  // 应用 tab「显示系统进程」开关（本地设置，不入服务端同步键）
  'toggle-sys-procs': () => {
    settings.showSystemProcesses = !settings.showSystemProcesses;
    saveSettings();
    refreshPopoverBody();
  },
  'add-app': async (el, p) => {
    if (el.dataset.state !== 'add') return;
    await doAction(async () => {
      const cnt = p.nodes.filter((n) => n.kind === 'application' && n.x !== undefined).length;
      const spot = placeVisible(p, 36, 36 + cnt * 168);
      const node = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'application', app: el.dataset.refName, pinned: true, x: spot.x, y: spot.y });
      await ensureActive(p);
      await refreshProfiles();
      await autoWire(p.id, node);
    });
    markPopoverAdded();
  },
  'plugin-retry': async (el,p) => {
    try {await api('POST', `/api/profiles/${p.id}/nodes/${el.dataset.node}/plugin-retry`, {});closePopover();toast(t('plugin.retryStarted'));}catch(e){toast(e.message);}
  },
  'plugin-replace': async (el, p) => {
    const node = p?.nodes.find(n => n.id === el.dataset.node);
    if (node) await doAction(() => openPluginReplacement(node, el));
  },
  'plugin-replace-choice': async (el, p) => {
    if (!p) return;
    const node = el.dataset.node, plugin = JSON.parse(el.dataset.plugin);
    closePopover();
    await doAction(async () => {
      const base = `/api/profiles/${p.id}/nodes/${node}/plugin-replace`;
      const preview = await api('POST', `${base}/preview`, { plugin });
      const confirmed = await confirmModal({ title: t('plugin.replace'),
        body: `${esc(preview.node.ref.name)}<br>${t('plugin.replaceImpact', {keep:preview.retainedEdges,drop:preview.removedEdges.length})}<br>${t('plugin.replaceState')}`,
        confirmText: t('plugin.replace'), danger: preview.removedEdges.length > 0 });
      if (!confirmed) return;
      await api('POST', base, { plugin, expected:preview.expected });
      delete state.pluginGui[node];await refreshProfiles();toast(t('plugin.replaced'));
    });
  },
  'add-plugin': async (el, p) => {
    closePopover();
    await doAction(async () => {
      const idx = p.nodes.filter((n) => n.type === 'processor').length;
      const spot = placeVisible(p, 390, 36 + (idx % 3) * 210);
      const spec = { kind: el.dataset.kind, pinned: true, x: spot.x, y: spot.y };
      if (spec.kind === 'filter') spec.filterType = 'lowpass';
      // 分离器：档位落本机默认档（Intel Mac 仅 eco）。显式带上，节点记下的就是实际在跑的档位。
      if (spec.kind === 'separator') spec.sepPreset = sepDefault();
      const node = await api('POST', `/api/profiles/${p.id}/nodes`, spec);
      await ensureActive(p);
      toast(t('toast.addPlugin', { name: kindLabel(spec.kind) }));
      await refreshProfiles();
      await autoWire(p.id, node);
    });
  },
  'add-block': async (el, p) => {
    if (!p) return;
    closePopover();
    await doAction(async () => {
      const idx = p.nodes.filter((n) => n.type === 'processor').length;
      const spot = placeVisible(p, 390, 36 + (idx % 3) * 210);
      const node = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'block', blockId: el.dataset.id, pinned: true, x: spot.x, y: spot.y });
      await ensureActive(p);
      toast(t('block.added', { name: `<code>${esc(node.params?.name || '')}</code>` }));
      await refreshProfiles();
    });
  },
  'block-del-row': async (el, p, e) => {
    e.stopPropagation();
    const okDel = await confirmModal({ title: t('block.deleteLib'), body: esc(el.dataset.name || ''), confirmText: t('common.delete') });
    if (!okDel) return;
    await doAction(async () => {
      await api('DELETE', `/api/blocks/${encodeURIComponent(el.dataset.id)}`);
      await refreshProfiles();
      refreshPopoverBody();
    });
  },
  'block-export-row': async (el, p, e) => {
    e.stopPropagation();
    await doAction(async () => {
      const res = await fetch(`/api/blocks/${encodeURIComponent(el.dataset.id)}/export`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `sonicanvas-${(el.dataset.name || 'block').replace(/[^\p{L}\p{N}_-]+/gu, '_')}.scblock`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    });
  },
  'block-import': (el, p, e) => {
    e.stopPropagation();
    let input = $('#blk-import-input');
    if (!input) {
      input = document.createElement('input');
      input.type = 'file';
      input.id = 'blk-import-input';
      input.accept = '.scblock,application/json,.json';
      input.style.display = 'none';
      input.addEventListener('change', async () => {
        const file = input.files?.[0];
        input.value = '';
        if (!file) return;
        await doAction(async () => {
          const payload = JSON.parse(await file.text());
          const def = await api('POST', '/api/blocks/import', { block: payload.block || payload });
          toast(t('block.imported', { name: esc(def.name) }));
          await refreshProfiles();
          refreshPopoverBody();
        });
      });
      document.body.appendChild(input);
    }
    input.click();
  },
  'add-3p': async (el, p) => {
    closePopover();
    await doAction(async () => {
      const fmt = el.dataset.format || 'clap';
      const scanned = state.plugins?.plugins || [];
      const meta = scanned.find((x) => (x.format || 'clap') === fmt && (x.path || '') === (el.dataset.path || '') && x.id === el.dataset.id);
      if (!meta) throw new Error(t('add.clapUnavailable'));
      const idx = p.nodes.filter((n) => n.type === 'processor').length;
      const spot = placeVisible(p, 390, 36 + (idx % 3) * 210);
      // 不播种参数默认值：插件实例化即出厂状态（与 DAW 一致）。旧实现把扫描元数据的全部
      // default 灌回实例 —— Vital 等合成器的元数据 default 与真实 init 音色不符（部分参数
      // 标 0），几百个参数整表下发直接把琴拍成静音。卡片滑杆显示仍回退扫描默认，
      // 用户动过的参数才落 pluginParams（合并语义）。
      const node = await api('POST', `/api/profiles/${p.id}/nodes`, {
        kind: 'plugin', plugin: meta, pinned: true, x: spot.x, y: spot.y,
      });
      await ensureActive(p);
      toast(t('toast.addPlugin', { name: esc(meta.name) }));
      await refreshProfiles();
      await autoWire(p.id, node);
    });
  },
  'plugins-refresh': async (el, p, e) => {
    e.stopPropagation();
    await doAction(async () => {
      state.plugins = null;
      render();
      state.plugins = await api('GET', '/api/plugins?refresh=1');
      if (popover?.kind === 'add') refreshPopoverBody();
      render();
    });
  },
  'plug-params': (el, p) => {
    const node = p?.nodes.find((n) => n.id === el.dataset.node);
    if (node) openPluginParamsPopover(node, el);
  },
  // 插件原生界面开关：核进程弹独立原生窗口（插件自带 UI；AU 无自带时用系统通用面板）。
  // 简易卡片与原生界面并存 —— 卡片滑杆照常可用；核错误码翻译成本地化提示。
  'plug-native': (el, p) => togglePluginNative(el.dataset.node, p),
  // MIDI 设备/键盘上画布（硬件源恒可重复打开列表；同 ref 唯一由引擎保证）
  'add-midi': async (el, p) => {
    if (el.dataset.state !== 'plus') return;
    await doAction(async () => {
      const cnt = p.nodes.filter((n) => n.kind === 'midi').length;
      const spot = placeVisible(p, 36, 36 + cnt * 150);
      const spec = el.dataset.virtual === '1'
        ? { kind: 'midi', virtual: true, x: spot.x, y: spot.y }
        : { kind: 'midi', device: { id: el.dataset.id, name: el.dataset.name }, x: spot.x, y: spot.y };
      const node = await api('POST', `/api/profiles/${p.id}/nodes`, spec);
      await ensureActive(p);
      await refreshProfiles();
      await autoWire(p.id, node);
      markPopoverAdded();
    });
  },
  'add-midiout': async (el, p) => {
    if (el.dataset.state !== 'plus') return;
    await doAction(async () => {
      const cnt = p.nodes.filter((n) => n.kind === 'midiout').length;
      const spot = placeVisible(p, LANE_X.out, 36 + cnt * 150);
      const spec = el.dataset.virtual === '1'
        ? { kind: 'midiout', virtual: true, x: spot.x, y: spot.y }
        : { kind: 'midiout', device: { id: el.dataset.id, name: el.dataset.name }, x: spot.x, y: spot.y };
      await api('POST', `/api/profiles/${p.id}/nodes`, spec);
      await refreshProfiles();
      markPopoverAdded();
    });
  },
  // 键盘弹奏模式开关（键盘 MIDI 卡片）
  'midi-play': (el) => togglePlayMode(el.dataset.node),
  // 播放器：播放/停止（无文件时按钮 disabled 不达）
  'player-play': async (el, p) => {
    const node = p.nodes.find((x) => x.id === el.dataset.node);
    if (!node) return;
    await doAction(() => api('PATCH', `/api/profiles/${p.id}/nodes/${node.id}`, { on: !node.params.on }));
  },
  'player-loop': async (el, p) => {
    const node = p.nodes.find((x) => x.id === el.dataset.node);
    if (!node) return;
    await doAction(() => api('PATCH', `/api/profiles/${p.id}/nodes/${node.id}`, { loop: !node.params.loop }));
  },
  // 播放器选文件：原生对话框（daemon osascript）→ PATCH file（自动改卡片标题）
  'player-file': async (el, p) => {
    const nodeId = el.dataset.node;
    await doAction(async () => {
      const res = await api('POST', '/api/player/pick', {});
      if (!res || res.canceled || !res.path) return;
      await api('PATCH', `/api/profiles/${p.id}/nodes/${nodeId}`, { file: res.path }); // 文件名即卡片标题
    });
  },
  'open-add': async () => { await openAddPopover('#topbar-search'); },
  'toggle-active': async (el, p) => {
    await doAction(async () => {
      await api('PATCH', `/api/profiles/${p.id}`, { active: el.checked });
      quickTour.complete('activate');
      toast(el.checked ? t('profile.activeOn', { name: esc(p.name) }) : t('profile.activeOff', { name: esc(p.name) }));
    });
  },
  'delete-profile': async (el, p) => {
    const target = state.profiles.find((x) => x.id === el.dataset.id) || p;
    if (!target) return;
    const ok = await confirmModal({
      title: t('profile.delTitle', { name: target.name }),
      body: t('profile.delBody', { n: target.nodes.length, m: target.edges.length }),
    });
    if (ok) {
      await doAction(() => api('DELETE', `/api/profiles/${target.id}`));
      if (popover?.kind === 'profile') renderProfilePopover('list');
    }
  },
  'rm-node': async (el, p) => {
    const node = p.nodes.find((n) => n.id === el.dataset.node);
    await doAction(async () => {
      await api('DELETE', `/api/profiles/${p.id}/nodes/${el.dataset.node}`);
      toast(t('toast.nodeRemoved', { name: esc(nodeLabel(node)) }));
    });
  },
  'toggle-pin': async (el, p) => {
    const node = p.nodes.find((n) => n.id === el.dataset.node);
    if (!node) return;
    const pinned = !node.params?.pinned;
    await doAction(async () => {
      await api('PATCH', `/api/profiles/${p.id}/nodes/${node.id}`, { pinned });
      toast(pinned
        ? t('toast.nodePinned', { name: esc(nodeLabel(node)) })
        : t('toast.nodeUnpinned', { name: esc(nodeLabel(node)) }));
    });
  },
  'devmute': async (el) => {
    // 系统设备静音（node ↔ 系统设置双向同步）
    const hwId = hardwareId(el.dataset.hwid);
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
      toast(res.mute ? t('toast.devMuted') : t('toast.devUnmuted'));
    });
  },
  'orig': async (el, p) => {
    // 应用节点上层：默认输出开关（muteOriginal 翻转；与连线静音互不关联）
    const node = p.nodes.find((n) => n.id === el.dataset.node);
    if (node) {
      const prev = node.ref.muteOriginal === true;
      node.ref.muteOriginal = !prev; // 乐观更新（失败回滚）
      render();
      await doAction(() => api('PATCH', `/api/profiles/${p.id}/nodes/${node.id}`, { muteOriginal: node.ref.muteOriginal }),
        { rollback: () => { node.ref.muteOriginal = prev; render(); } });
    }
  },
  'mute': async (el, p) => {
    const node = p.nodes.find((n) => n.id === el.dataset.node);
    if (node) {
      const prev = !!node.params.muted;
      node.params.muted = !prev;
      render();
      await doAction(() => api('PATCH', `/api/profiles/${p.id}/nodes/${node.id}`, { muted: node.params.muted }),
        { rollback: () => { node.params.muted = prev; render(); } });
    }
  },
  'mono': async (el, p) => {
    const node = p.nodes.find((n) => n.id === el.dataset.node);
    if (node) {
      const prev = !!node.params.mono;
      node.params.mono = !prev;
      render();
      await doAction(() => api('PATCH', `/api/profiles/${p.id}/nodes/${node.id}`, { mono: node.params.mono }),
        { rollback: () => { node.params.mono = prev; render(); } });
    }
  },
  'demo-listen': async (el, p) => {
    // 空画布一键试听：信号发生器 → 默认输出设备，连线并播放（第一条通路的教学捷径）
    await doAction(async () => {
      const out = (state.physical.outputs || []).find((x) => !x.virtual);
      if (!out) throw new Error(t('canvas.demoNoOut'));
      const spot1 = placeVisible(p, 60, 60);
      const tone = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'tone', on: true, x: spot1.x, y: spot1.y });
      const spot2 = placeVisible(p, 420, 60);
      const outNode = await api('POST', `/api/profiles/${p.id}/nodes`, { kind: 'device', device: { id: out.id, name: out.name }, pinned: true, x: spot2.x, y: spot2.y });
      await connectAll(p.id, tone, outNode);
      await ensureActive(p, { silent: true }); // 试听本就为了出声：激活但不叠 toast（下方 toast 说明链路）
      toast(t('toast.demoListen'));
      await refreshProfiles();
    });
  },
  'tone-play': async (el, p) => {
    // 信号发生器播放开关：翻转 params.on → 图重编译（tone.start/source.stop 端点启停）
    const node = p?.nodes.find((x) => x.id === el.dataset.node);
    if (node) await doAction(() => api('PATCH', `/api/profiles/${p.id}/nodes/${node.id}`, { on: !node.params.on }));
  },
  'seq-play': async (el, p) => {
    // 音序器走带开关：核内音频时钟驱动步进；停止时悬留音符全关（核侧扫尾）
    const node = p?.nodes.find((x) => x.id === el.dataset.node);
    if (node) await doAction(() => api('PATCH', `/api/profiles/${p.id}/nodes/${node.id}`, { playing: !node.params.playing }));
  },
  'rec': async (el) => {
    const nodeId = el.dataset.node;
    const active = state.recordings.some((r) => r.nodeId === nodeId);
    if (active) {
      await doAction(async () => {
        const pad = (x) => String(x).padStart(2, '0');
        const d = new Date();
        const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
        const res = await api('POST', '/api/record/stop', { nodeId, file: `sonicanvas-${stamp}.wav` });
        state.recordings = state.recordings.filter((r) => r.nodeId !== nodeId);
        if (res?.wav?.error) throw new Error(`${res.wav.error} (${res.wav.file})`);
        if (res?.wav) {
          // 文件落点只有这里知道：保存成功值得一条（带文件名，可核查）
          const base = res.wav.file.split(/[\\/]/).pop();
          toast(t('rec.saved', { file: `<code title="${esc(res.wav.file)}">${esc(base)}</code>` }));
        }
      });
      render();
    } else {
      await doAction(async () => {
        await api('POST', '/api/record/start', { nodeId });
        // 按 nodeId 去重后追加：服务端先广播 SSE 再回 POST 响应 —— 权威条目可能已
        // 经 applyRecordings 进来，无脑 append 会同 nodeId 双条（状态栏「×2」假象）
        state.recordings = [...state.recordings.filter((r) => r.nodeId !== nodeId), { nodeId, ms: 0 }];
      });
      render();
    }
  },
  'rec-files': async (el) => {
    await openRecFilesPopover(el);
  },
  'rec-reveal': async (el) => {
    const file = el.dataset.file;
    closePopover();
    await doAction(async () => {
      await api('POST', '/api/record/reveal', { file });
    });
  },
};

document.addEventListener('click', async (e) => {
  // 连线悬停浮层的「静音/恢复」按钮（三类连线通用）：切换后浮层原地刷新，可连续操作
  const muteBtn = e.target.closest?.('[data-tip-mute]');
  if (muteBtn) {
    const info = hoverFlow;
    await toggleFlowMute(info);
    const hovered = $('.flow-g.hovered .flow-hit');
    if (hovered) activateFlow(hovered);
    else deactivateFlows({ immediate: true });
    return;
  }
  // 连线悬停浮层的「断开」按钮（绿线删除入口）
  const delBtn = e.target.closest?.('[data-tip-del]');
  if (delBtn) {
    const p = selectedProfile();
    const edge = p?.edges.find((x) => x.id === hoverFlow?.edgeId);
    deactivateFlows({ immediate: true });
    if (edge && p) await doAction(() => api('DELETE', `/api/profiles/${p.id}/edges/${edge.id}`));
    return;
  }

  const layer = e.target.closest('#popover-layer');
  if (layer && e.target === layer) {
    // 外部搜索面开着时点搜索框（被层覆盖，e.target 是层）：坐标落在框内 = 移光标继续输入，
    // 不关闭；点其余任何区域（画布/卡片/空白）一律关闭 —— 层点击不移焦，先让焦点离开
    // 搜索框，closePopover 才能清空文本、焦点也不滞留在框里
    if (popover?.externalSearch) {
      const r = $('#topbar-search')?.getBoundingClientRect();
      if (r && e.clientX >= r.left - 4 && e.clientX <= r.right + 4 && e.clientY >= r.top - 6 && e.clientY <= r.bottom + 6) return;
      $('#topbar-search-input')?.blur();
    }
    closePopover();
    return;
  }

  // 设置 modal：点击遮罩关闭
  const stLayer = e.target.closest('#settings-layer');
  if (stLayer && e.target === stLayer) { closeSettings(); return; }

  // 权限引导弹层：点击遮罩关闭
  const plLayer = e.target.closest('#perms-layer');
  if (plLayer && e.target === plLayer) { closePermsDialog(); return; }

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
  } else if (clickedPort && e.detail === 0) {
    // 键盘激活（Enter/Space 的合成 click：detail=0，无 pointerup 前奏）→ 进入
    // sticky 连接模式。旧实现 sticky 只在 pointerup 里建立，端口渲染成可聚焦的
    // 真 <button> 却对 Enter 毫无反应 —— 「点击-点击连线」对键盘用户不可用（audit F4）。
    stickyPort = clickedPort;
    stickyPort.classList.add('sticky');
    highlightCompatible(stickyPort);
    toast(t('toast.portSelected'));
    return;
  }

  // 点击连线 = 选中（与节点一致；Shift = 加选）。静音改走 双击 / 悬停浮层按钮 / 右键菜单
  // —— 裸单击不再改变音频状态（此前点一下就静音，选中和静音撞在同一手势上，直播场景误触即事故）。
  const hit = e.target.closest?.('.flow-hit');
  if (hit) {
    const g = hit.closest('.flow-g');
    if (g?.dataset.flowType === 'user') {
      if (e.shiftKey || e.metaKey || e.ctrlKey) toggleSelection('edges', g.dataset.edgeId);
      else setSelection({ nodes: new Set(), edges: new Set([g.dataset.edgeId]) });
    }
    // 系统流（vsys/live）不可选删：悬停浮层与右键菜单提供 静音/恢复
    return;
  }

  // 节点选中（点击卡片非交互区，Shift = 加选/减选）；点击画布空白取消选中。
  // headClickConsumed：header 上的单击已在节点拖拽的 pointerup 里处理过选中
  const card = e.target.closest?.('.card, .pnode');
  if (card && !headClickConsumed && !e.target.closest('button, input, select, [data-action], .port')) {
    if (e.shiftKey || e.metaKey || e.ctrlKey) toggleSelection('nodes', card.dataset.node);
    else setSelection({ nodes: new Set([card.dataset.node]), edges: new Set() });
    return;
  }
  if (!card && !marqueeConsumedClick && !e.target.closest?.('.flow-hit, .port, [data-action], #topbar, .popover, .modal, #flow-tip, #minimap, #status-bar')) {
    setSelection(null);
  }

  const el = e.target.closest('[data-action]');
  if (!el) return;
  const action = el.dataset.action;
  const p = selectedProfile();

  // 早段 action（弹层/设置/权限等全局交互）：跳过自动关弹层与 !p 拦截，直接分发
  if (EARLY_ACTIONS.has(action)) { await ACTIONS[action](el, p, e); return; }

  if (popover && !e.target.closest('.popover')) closePopover();

  if (!p && action !== 'open-add') return; // open-add 不依赖当前 profile（与原 if 链落点一致）

  const fn = ACTIONS[action];
  if (fn) await fn(el, p, e);
});

/** 最近录音弹层：列 recordings 目录新→旧前 20 条，点击行 = 在 Finder 中定位。 */
async function openRecFilesPopover(anchor) {
  let files = [];
  await doAction(async () => { files = await api('GET', '/api/record/files').catch(() => []); });
  openPopoverBase({
    anchor,
    selector: '[data-action=rec-files]',
    kind: 'recfiles',
    ariaLabel: t('rec.files'),
    render: (el) => {
      const sizeText = (n) => n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`;
      const timeText = (ms) => {
        const d = new Date(ms);
        const pad = (x) => String(x).padStart(2, '0');
        return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
      };
      el.innerHTML = `
        <div class="pop-head"><div class="pop-title">${ICON.folder} ${t('rec.files')}</div></div>
        <div class="pop-body">
          ${files.length ? files.map((f) => `
          <div class="pop-item" data-action="rec-reveal" data-file="${esc(f.file)}" role="button" tabindex="0" title="${esc(t('rec.reveal'))}">
            <span class="pi-icon">${ICON.rec}</span>
            <span class="pi-name"><b>${esc(f.name)}</b><div class="pi-meta">${timeText(f.mtime)} · ${sizeText(f.size)}</div></span>
            <span class="pi-add">${ICON.chev}</span>
          </div>`).join('') : `<div class="pop-empty">${t('rec.empty')}</div>`}
        </div>`;
    },
  });
}

/** 琥珀系统连线 / 上层开关：切换默认输出（muteOriginal）。与连线静音互不关联。 */
async function toggleOriginal(node) {
  const p = selectedProfile();
  if (!p || node.kind !== 'application') return;
  const off = node.ref.muteOriginal === true;
  await doAction(async () => {
    await api('PATCH', `/api/profiles/${p.id}/nodes/${node.id}`, { muteOriginal: off ? false : true });
    toast(off
      ? t('toast.origOn', { name: `<code>${esc(node.ref.name)}</code>` })
      : t('toast.origOff', { name: `<code>${esc(node.ref.name)}</code>` }));
  });
}

/* sliders：即时标签 + 去抖 PATCH */

/** 滑杆节流 PATCH：label/--fill 即时更新留在各分支，此处统一定时 → doAction(api)。
 *  节流语义（非纯尾沿去抖）：距上次发送 ≥ms 立即发，否则挂到 ms 边界发 —— 拖动全程
 *  每 ms 持续送出中间值（滤波频率/音量可听地跟手），停手后最后一次挂起即尾沿，最终值必达。
 *  旧实现每个 input 都重置 ms 定时器，拖动期间一个请求都不发，松手 ms 后才第一次生效。
 *  build(pid) 返回 { method?, url, body }；返回空则跳过本次写入（等价原来的 if (!p) return）。
 *  pid 在输入时捕获（原先在定时器内 selectedProfile()）——卡片随渲染重建，旧定时器触发时
 *  用户可能已切换 profile，PATCH 会打到错误配置；闭包锁定编辑时的 profile。 */
function debouncedPatch(el, ms, build, { rollback } = {}) {
  const pid = selectedProfile()?.id; // 输入时锁定 profile（见上方修复说明）
  clearTimeout(el._t);
  const wait = Math.max(0, (el._patchAt || 0) + ms - Date.now());
  el._t = setTimeout(async () => {
    el._patchAt = Date.now();
    const req = build(pid);
    if (!req) return;
    await doAction(() => api(req.method || 'PATCH', req.url, req.body), { rollback });
  }, wait);
}

/** 设备音量/静音乐观更新的失败回滚：以系统真实状态重建（拉一次 physical 快照）。 */
function refetchPhysical() {
  api('GET', '/api/physical?refresh=1').then((x) => { state.physical = x; render(); }).catch(() => {});
}

document.addEventListener('pointerdown', (e) => {
  if (e.target.matches('input[type="range"]')) interactingUntil = Date.now() + 800;
});
document.addEventListener('input', (e) => {
  const el = e.target;
  if (el.matches('input[type="range"]')) interactingUntil = Date.now() + 800;
  if (el.dataset.action === 'vdev-ch') {
    const uid = el.dataset.uid;
    const channels = Number(el.value);
    doAction(() => api('PATCH', `/api/vdevices/${encodeURIComponent(uid)}`, { channels }));
    return;
  }
  if (el.dataset.action === 'devvol') {
    // 系统设备音量：即时标签 + 乐观更新 + 去抖写入（系统侧回事件校准）
    const box = el.closest('.vol');
    const val = box && box.querySelector('.vol-val');
    if (val) val.textContent = el.value + '%';
    el.style.setProperty('--fill', el.value + '%');
    const hwId = hardwareId(el.dataset.hwid);
    const scope = el.dataset.scope;
    const entry = (scope === 'input' ? state.physical.inputs : state.physical.outputs)?.find((x) => x.hwId === hwId);
    if (entry) {
      if (scope === 'input') entry.inVolume = Number(el.value) / 100;
      else entry.outVolume = Number(el.value) / 100;
    }
    debouncedPatch(el, 180, () => ({ method: 'POST', url: '/api/devices/control', body: { hwId, scope, volume: Number(el.value) / 100 } }),
      { rollback: refetchPhysical });
    return;
  }
  if (el.dataset.action === 'plug-param') {
    // 插件参数滑杆：即时标签 + 去抖 PATCH（pluginParams 合并语义）
    const row = el.closest('.pp-row');
    const val = row && row.querySelector('.pp-val');
    const raw = Number(el.value);
    const stepped = Number(el.step) >= 1;
    if (val) val.textContent = stepped ? String(Math.round(raw)) : fmtParamVal(raw, ppMetaOf(el));
    const min = Number(el.min) || 0;
    const max = Number(el.max) || 1;
    el.style.setProperty('--fill', (max > min ? ((raw - min) / (max - min) * 100).toFixed(1) : 0) + '%');
    debouncedPatch(el, 200, (pid) => pid && { url: `/api/profiles/${pid}/nodes/${el.dataset.node}`, body: { pluginParams: { [el.dataset.param]: raw } } });
    return;
  }
  if (el.dataset.action === 'mixgain') {
    // 混音器输入音量：即时标签 + 去抖写入
    const row = el.closest('.mix-gain-row');
    const val = row && row.querySelector('.mg-v');
    if (val) val.textContent = el.value + '%';
    el.style.setProperty('--fill', el.value + '%');
    debouncedPatch(el, 140, (pid) => pid && { url: `/api/profiles/${pid}/nodes/${el.dataset.node}`, body: { inputGain: { port: Number(el.dataset.port), volume: Number(el.value) / 100 } } });
    return;
  }
  if (el.dataset.action === 'vol') {
    const box = el.closest('.vol');
    const val = box && box.querySelector('.vol-val');
    if (val) val.textContent = el.value + '%';
    el.style.setProperty('--fill', el.value + '%');
    debouncedPatch(el, 140, (pid) => pid && { url: `/api/profiles/${pid}/nodes/${el.dataset.node}`, body: { volume: Number(el.value) / 100 } });
    return;
  }
  if (el.dataset.action === 'filter-freq' || el.dataset.action === 'tone-freq') {
    // 频率滑杆为对数刻度：滑杆值（0..FREQ_STEPS）→ Hz；fill/拇指同源（tone 播放中变更经端点重启生效）。
    // 数值精确输入（fr-val 编辑框）经 dataset.exactFreq 旁路 —— 刻度步进不再吃掉键入精度。
    const hz = el.dataset.exactFreq !== undefined ? Number(el.dataset.exactFreq) : sliderToFreq(el.value);
    delete el.dataset.exactFreq;
    el.style.setProperty('--fill', `${(Number(el.value) / FREQ_STEPS * 100).toFixed(1)}%`);
    el.setAttribute('aria-valuetext', `${freqText(hz)}Hz`);
    const fr = el.closest('.filter-row');
    const val = fr && fr.querySelector('.fr-val');
    if (val) val.textContent = freqText(hz);
    debouncedPatch(el, 120, (pid) => pid && { url: `/api/profiles/${pid}/nodes/${el.dataset.node}`, body: { freq: hz } });
  }
  if (el.dataset.action === 'tone-amp') {
    // 信号发生器幅度（0..100% → 0..1）
    const v = Number(el.value);
    el.style.setProperty('--fill', `${v}%`);
    const row = el.closest('.vol');
    const val = row && row.querySelector('.vol-val');
    if (val) val.textContent = `${v}%`;
    debouncedPatch(el, 160, (pid) => pid && { url: `/api/profiles/${pid}/nodes/${el.dataset.node}`, body: { amp: v / 100 } });
  }
  if (el.dataset.action === 'seq-gate') {
    const v = Number(el.value);
    el.style.setProperty('--fill', `${v}%`);
    const val = el.closest('.seq-gate')?.querySelector('.sg-val');
    if (val) val.textContent = `${v}%`;
    debouncedPatch(el, 140, (pid) => pid && { url: `/api/profiles/${pid}/nodes/${el.dataset.node}`, body: { gate: v / 100 } });
    return;
  }
});

/* ---- 数值精确输入：点击滑杆旁的数值 → 原位输入框（Enter/失焦提交，Esc 取消） ---- */

/** 数值段与所属滑杆的换算：initial = 编辑框初值；parse(text) → 滑杆值字符串（null = 无效输入丢弃）。 */
function sliderForVal(span) {
  const host = span.closest('.vol, .mix-gain-row, .filter-row, .pp-row');
  const input = host?.querySelector('input[type="range"]');
  if (!input || input.disabled) return null;
  if (span.matches('.fr-val')) {
    // 频率段：编辑框里是 Hz（支持 1.2k 简写）。对数刻度整数步往返会吃掉精度
    //（键入 1000 → 步 447 → 解回 998）—— 精确值走 dataset.exactFreq 旁路，
    // 滑杆只取视觉最近步；tone-freq 处理器优先消费旁路值。
    return {
      input,
      initial: String(sliderToFreq(input.value)),
      parse: (txt) => {
        const s = String(txt).trim().toLowerCase();
        const m = s.match(/^([\d.]+)\s*k?(hz)?$/);
        if (!m) return null;
        const hz = parseFloat(m[1]) * (s.includes('k') ? 1000 : 1);
        if (!Number.isFinite(hz) || hz < 20 || hz > 20000) return null;
        input.dataset.exactFreq = String(Math.round(hz));
        return String(freqToSlider(hz));
      },
    };
  }
  // 插件参数段（原值域）与百分比段（.vol-val / .mg-v）：都按滑杆 min/max 钳制
  const min = Number(input.min) || 0;
  const max = Number(input.max) || 100;
  return {
    input,
    initial: String(input.value),
    parse: (txt) => {
      const v = parseFloat(String(txt).replace('%', '').replace(',', '.'));
      return Number.isFinite(v) ? String(Math.min(max, Math.max(min, v))) : null;
    },
  };
}

function beginValEdit(span) {
  const desc = sliderForVal(span);
  if (!desc || $('.val-input')) return;
  const ed = document.createElement('input');
  ed.type = 'text';
  ed.className = 'val-input';
  ed.inputMode = 'decimal';
  ed.value = desc.initial;
  ed.setAttribute('aria-label', desc.input.getAttribute('aria-label') || '');
  span.style.display = 'none';
  span.after(ed);
  renaming = true; // 编辑期间抑制重渲染（SSE 快照会清掉输入框）
  ed.focus();
  ed.select();
  let done = false;
  const finish = (commit) => {
    if (done) return;
    done = true;
    renaming = false;
    const next = commit ? desc.parse(ed.value) : null;
    ed.remove();
    span.style.display = '';
    // 频率旁路：键入的精确 Hz 与当前渲染值不同时，即使滑杆步进相同也要派发
    //（否则键入 1000 而滑杆已在 447 步（998Hz）时输入事件被同值判定吞掉）
    const exactDiffers = desc.input.dataset.exactFreq !== undefined
      && desc.input.dataset.action === 'tone-freq'
      && Number(desc.input.dataset.exactFreq) !== Math.round(sliderToFreq(desc.input.value));
    if (next !== null && next !== undefined && (next !== String(desc.input.value) || exactDiffers)) {
      if (next !== null && next !== undefined) desc.input.value = next;
      desc.input.dispatchEvent(new Event('input', { bubbles: true })); // 与拖动同一条更新/PATCH 路径
    }
    delete desc.input.dataset.exactFreq; // 输入事件未触发（映射同一步进）时旁路残留会污染下次拖动
    if (pendingRender) render(); // 编辑期间积压的快照立即补投
  };
  ed.addEventListener('blur', () => finish(true));
  ed.addEventListener('keydown', (ev) => {
    ev.stopPropagation(); // 不触发画布快捷键（Delete / ⌘D / M 等）
    if (ev.key === 'Enter') finish(true);
    if (ev.key === 'Escape') finish(false);
  });
}

document.addEventListener('click', (e) => {
  const span = e.target.closest?.('.vol-val, .mg-v, .fr-val, .pp-val');
  if (span) beginValEdit(span);
});

/* ⌥ + 拖动滑杆 = 0.1 步进微调（放开指针恢复原步进；方向键仍按原步进） */
document.addEventListener('pointerdown', (e) => {
  const r = e.target.matches?.('input[type="range"]') ? e.target : null;
  if (r && e.altKey && !r.dataset.stepPrev) {
    r.dataset.stepPrev = r.step || '1';
    r.step = '0.1';
  }
});
document.addEventListener('pointerup', () => {
  $$('input[type="range"][data-step-prev]').forEach((r) => {
    r.step = r.dataset.stepPrev;
    delete r.dataset.stepPrev;
  });
});

document.addEventListener('change', async (e) => {
  // 设置开关（本地即时生效 + 服务端同步多端）
  const setEl = e.target.closest('[data-set]');
  if (setEl) {
    settings[setEl.dataset.set] = setEl.checked;
    saveSettings();
    pushPreference(setEl.dataset.set, setEl.checked);
    if (setEl.dataset.set === 'meters' && settings.meters) startMeters();
    if (setEl.dataset.set === 'goalGuide' && !settings.goalGuide) clearAllGoals(); // 关闭引导：遗忘残留任务并隐藏 HUD
    if (String(setEl.dataset.set).startsWith('plugin')) {
      // 格式开关：目录经服务端偏好过滤 —— 重取并重渲染（分组即时显隐）
      state.plugins = null;
      render();
      api('GET', '/api/plugins').then((r) => { state.plugins = r; render(); }).catch(() => {});
    }
    return;
  }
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
  if (action === 'sep-preset') {
    const node = p.nodes.find((n) => n.id === el.closest('.pnode')?.dataset.node);
    if (node) await doAction(() => api('PATCH', `/api/profiles/${p.id}/nodes/${node.id}`, { sepPreset: el.value }));
    return;
  }
  if (action === 'seq-division') {
    await doAction(() => api('PATCH', `/api/profiles/${p.id}/nodes/${el.dataset.node}`, { division: Number(el.value) }));
    return;
  }
  if (action === 'seq-bpm') {
    const bpm = Math.round(Number(String(el.value).trim()));
    if (!Number.isFinite(bpm)) { render(); return; } // 非法输入：回滚显示
    await doAction(() => api('PATCH', `/api/profiles/${p.id}/nodes/${el.dataset.node}`, { bpm: Math.min(300, Math.max(30, bpm)) }));
    return;
  }
});

/* keyboard */
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (ctxMenu) { closeContextMenu(); return; }
    if (connectDrag) { clearConnect(); connectDrag = null; return; }
    if (stickyPort) { cancelSticky(); return; }
    if (popover) closePopover();
    const pl = $('#perms-layer');
    if (pl && pl.getAttribute('aria-hidden') === 'false') { closePermsDialog(); return; }
    const ob = $('#settings-layer');
    if (ob && ob.getAttribute('aria-hidden') === 'false') { closeSettings(); return; }
    const layer = $('#modal-layer');
    if (layer.getAttribute('aria-hidden') === 'false') layer.click();
    if (document.body.classList.contains('focus-mode')) toggleFocusMode(false);
    setSelection(null);
  }
  // 撤销/重做（⌘Z / ⇧⌘Z / ⌘Y）：服务端命令栈 —— 画布操作可逆（节点/连线增删改、
  // 移动、参数）。输入框内不劫持（文本编辑自带 undo）。SSE profiles 事件自动重渲染。
  if ((e.metaKey || e.ctrlKey) && !e.altKey && (e.key === 'z' || e.key === 'Z' || e.key === 'y' || e.key === 'Y')) {
    const t0 = e.target;
    if (t0 && (t0.matches?.('input, select, textarea') || t0.isContentEditable)) return;
    const redo = e.shiftKey || e.key === 'y' || e.key === 'Y';
    e.preventDefault();
    doAction(async () => { applyUndoDepths(await api('POST', redo ? '/api/redo' : '/api/undo')); });
    return;
  }
  // ⌘K 命令面板：全命令模糊过滤 + 键盘导航（输入框内不劫持）
  if ((e.metaKey || e.ctrlKey) && !e.altKey && (e.key === 'k' || e.key === 'K')) {
    const t0 = e.target;
    if (t0 && (t0.matches?.('input, select, textarea') || t0.isContentEditable)) return;
    e.preventDefault();
    openCommandPalette();
    return;
  }
  // 画布缩放：⌘+ / ⌘− 调整，⌘0 重置（输入框内不劫持）
  if ((e.metaKey || e.ctrlKey) && ['=', '+', '-', '_'].includes(e.key)) {
    const t0 = e.target;
    if (t0 && (t0.matches?.('input, select, textarea') || t0.isContentEditable)) return;
    e.preventDefault();
    setZoom(canvasZoom + (e.key === '-' || e.key === '_' ? -1 : 1) * ZOOM_STEP);
    return;
  }
  if ((e.metaKey || e.ctrlKey) && e.key === '0') {
    e.preventDefault();
    setZoom(1);
    return;
  }
  // ⌘1 适配窗口：全部节点收入视口（节点编辑器惯例）
  if ((e.metaKey || e.ctrlKey) && e.key === '1') {
    e.preventDefault();
    zoomToFit();
    return;
  }
  // ⌘A 全选（画布节点 + 用户连线；输入框内不劫持，保留文本全选）
  if ((e.metaKey || e.ctrlKey) && !e.altKey && (e.key === 'a' || e.key === 'A')) {
    const t0 = e.target;
    if (t0 && (t0.matches?.('input, select, textarea') || t0.isContentEditable)) return;
    if (popover) return;
    e.preventDefault();
    selectAllCanvas();
    return;
  }
  // M 静音/恢复所选（节点 + 连线批量）
  // F 专注模式：隐藏界面 chrome（顶栏/状态栏/FAB/缩放件/小地图/HUD），画布独占
  if ((e.key === 'f' || e.key === 'F') && !e.metaKey && !e.ctrlKey && !e.altKey) {
    const t0 = e.target;
    if (t0 && (t0.matches?.('input, select, textarea') || t0.isContentEditable)) return;
    if (popover || ctxMenu) return;
    e.preventDefault();
    toggleFocusMode();
    return;
  }
  if ((e.key === 'm' || e.key === 'M') && !e.metaKey && !e.ctrlKey && !e.altKey && hasSelection()) {
    const t0 = e.target;
    if (t0 && (t0.matches?.('input, select, textarea') || t0.isContentEditable)) return;
    if (popover) return;
    e.preventDefault();
    toggleSelectionMute();
    return;
  }
  // ? 或 ⌘/ 打开快捷键速查
  if ((e.key === '?' && !e.metaKey && !e.ctrlKey) || ((e.metaKey || e.ctrlKey) && e.key === '/')) {
    const t0 = e.target;
    if (t0 && (t0.matches?.('input, select, textarea') || t0.isContentEditable)) return;
    e.preventDefault();
    openShortcutsDialog();
    return;
  }
  // Delete/Backspace 删除选中的节点或连线（输入框/弹层内不触发）
  if ((e.key === 'Delete' || e.key === 'Backspace') && hasSelection()) {
    const t0 = e.target;
    if (t0 && (t0.matches?.('input, select, textarea') || t0.isContentEditable)) return;
    if (popover) return;
    e.preventDefault();
    deleteSelection();
  }
  // 方向键微移选中节点（1px，Shift = 10px；与拖拽同一持久化路径，600ms 内合并为一步撤销）
  if (!e.metaKey && !e.ctrlKey && !e.altKey && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
    const t0 = e.target;
    if (t0 && (t0.matches?.('input, select, textarea') || t0.isContentEditable)) return;
    if (popover || !selection.nodes.size) return; // 无选中不劫持（方向键保留给滚动）
    e.preventDefault();
    const step = e.shiftKey ? 10 : 1;
    const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
    const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
    nudgeSelection(dx, dy);
    return;
  }
  // ⌘D 复制选中节点（混音器/滤波器/录音机/插件可复制；设备/应用/声卡同 ref 唯一，不支持）
  if ((e.metaKey || e.ctrlKey) && !e.altKey && (e.key === 'd' || e.key === 'D')) {
    const t0 = e.target;
    if (t0 && (t0.matches?.('input, select, textarea') || t0.isContentEditable)) return;
    if (popover) return;
    e.preventDefault();
    duplicateSelection();
    return;
  }
  // ⌘F 节点搜索定位：过滤当前 Profile 节点 → Enter 居中并选中
  if ((e.metaKey || e.ctrlKey) && !e.altKey && (e.key === 'f' || e.key === 'F')) {
    const t0 = e.target;
    if (t0 && t0.matches?.('input, select, textarea') && !t0.closest('#node-search')) return;
    e.preventDefault();
    openNodeSearch();
    return;
  }
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('[role="button"]') && !e.target.matches('button,li')) {
    e.preventDefault();
    e.target.click();
  }
});

/* Profile 胶囊：点击展开下拉（切换 / 重命名 / 删除 / 新建）。
 * （曾支持双击胶囊名称直接重命名——但首次点击就会打开全屏下拉层，第二次点击落在
 *  backdrop 上只关弹层，双击实际不可达；重命名统一走下拉行的铅笔钮。） */

/** Profile 下拉：列表（dot/名称/规模 + 重命名/删除）+ 底部新建（模板）。 */
function openProfilePopover(view = 'list') {
  const anchor = $('#profile-select') || $('#profile-capsule');
  if (!anchor) return;
  openPopoverBase({
    anchor,
    selector: '#profile-select',
    kind: 'profile',
    ariaLabel: t('topbar.profilesAria'),
    render: (el) => renderProfilePopover(view, el),
  });
}

function renderProfilePopover(view, el = popover?.el) {
  if (!el) return;
  if (view === 'new') {
    const meta = {
      blank: [ICON.plus, 'tpl.blank.name', 'tpl.blank.desc', 'var(--text-2)'],
      podcast: [ICON.mic, 'tpl.podcast.name', 'tpl.podcast.desc', 'var(--kind-input)'],
      app: [ICON.app, 'tpl.app.name', 'tpl.app.desc', 'var(--kind-application)'],
      sys: [ICON.globe, 'tpl.sys.name', 'tpl.sys.desc', 'var(--kind-system)'],
    };
    el.innerHTML = `
      <div class="pop-head"><div class="pop-title">${ICON.plus} ${t('profile.new')}</div></div>
      <div class="pop-body">
        ${['blank', 'podcast', 'app', 'sys'].map((tp) => {
          const m = meta[tp];
          return `<div class="pop-item" data-action="template" data-t="${tp}" role="button" tabindex="0"><span class="pi-icon" style="color:${m[3]}">${m[0]}</span><span class="pi-name"><b>${t(m[1])}</b><div class="pi-meta">${t(m[2])}</div></span><span class="pi-add">${ICON.chev}</span></div>`;
        }).join('')}
      </div>`;
    return;
  }
  const rows = state.profiles
    .map((p) => `
      <div class="pr-row ${p.id === state.selectedId ? 'selected' : ''}" data-action="prf-select" data-id="${p.id}" role="button" tabindex="0"
        title="${esc(t('profile.rowTitle', { name: p.name, n: p.nodes.length, m: p.edges.length, active: isActive(p) ? t('profile.activeSuffix') : '' }))}">
        <span class="pp-dot ${isActive(p) ? 'on' : ''}"></span>
        <span class="pr-name">${esc(p.name)}</span>
        <span class="pr-meta">${t('profile.meta', { n: p.nodes.length, m: p.edges.length })}</span>
        <span class="pr-acts">
          <button class="btn icon ghost" data-action="prf-export" data-id="${p.id}" aria-label="${t('profile.export')}" title="${t('profile.export')}">${tiny(ICON.download, 13)}</button>
          <button class="btn icon ghost" data-action="prf-rename" data-id="${p.id}" aria-label="${t('profile.rename')}" title="${t('profile.rename')}">${tiny(ICON.pencil, 13)}</button>
          <button class="btn icon ghost danger" data-action="delete-profile" data-id="${p.id}" aria-label="${t('profile.delete')}" title="${t('profile.delete')}">${tiny(ICON.trash, 13)}</button>
        </span>
      </div>`)
    .join('');
  el.innerHTML = `
    <div class="pop-head"><div class="pop-title">${ICON.flow} ${t('profile.popTitle')}</div></div>
    <div class="pop-body">${rows || `<div class="pop-empty">${t('profile.empty')}</div>`}</div>
    <div class="pop-foot">
      <button class="btn sm block" data-action="prf-new">${ICON.plus} ${t('profile.new')}</button>
      <button class="btn sm block" data-action="prf-import">${ICON.upload} ${t('profile.import')}</button>
    </div>`;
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
    if (hadError || state.bootFailed) {
      hadError = false;
      try {
        await loadAll();
        await syncPreferences();
        state.bootFailed = false; // 服务恢复：失败页解除驻留，正常渲染
      } catch { /* 下次 hello 再试 */ }
      render();
      maybeStartQuickTour();
    }
  });
  es.addEventListener('profiles', (ev) => {
    state.pending = 0; // 服务端回证：同步点熄灭
    applySnapshot(JSON.parse(ev.data));
    ensureSelection();
    // 弹奏中的键盘 MIDI 节点被删（本端/他端）→ 退出弹奏模式（悬留音已随节点销毁）
    if (state.playMode && !selectedProfile()?.nodes.some((n) => n.id === state.playMode)) {
      heldKeys.clear();
      state.playMode = null;
    }
    render();
    api('GET', '/api/hardware').then((h) => {
      const faultsChanged = JSON.stringify(state.hardware?.sourceErrors || {}) !== JSON.stringify(h?.sourceErrors || {});
      state.hardware = h;
      if (faultsChanged) render();
      // 启动晚于插件失败：补齐降级直通徽标（SSE 只推变更，历史失败从 status 取）
      if (h?.pluginWarnings && Object.keys(h.pluginWarnings).length
        && !Object.keys(state.pluginErrors).length) {
        for (const [id, msg] of Object.entries(h.pluginWarnings)) state.pluginErrors[id] = msg;
        render();
      }
    }).catch(() => {});
    api('GET', '/api/system-audio').then((s2) => { state.sysAudio = s2; }).catch(() => {});
    markPopoverAdded();
  });
  es.addEventListener('hardware', (ev) => {
    const next = JSON.parse(ev.data);
    const faultsChanged = JSON.stringify(state.hardware?.sourceErrors || {}) !== JSON.stringify(next?.sourceErrors || {});
    state.hardware = next;
    if (faultsChanged) render(); else renderStatusBar();
    if ($('#settings-layer')?.getAttribute('aria-hidden') === 'false' && settingsTab === 'about') updateSettingsDom();
  });
  es.addEventListener('levels', (ev) => {
    state.levels = JSON.parse(ev.data);
    computeTargets();
    startMeters();
    applySeqPositions(state.levels.__seq); // 音序器步进高亮（随播放跑）
  });
  // 偏好多端同步：其他客户端改动即时应用（本端 PUT 的回声幂等，不重渲染）
  es.addEventListener('preferences', (ev) => {
    applyServerPrefs(JSON.parse(ev.data));
  });
  // 最近事件（环形缓冲）：设置「关于」页开着时实时追加
  es.addEventListener('event-log', (ev) => {
    state.eventLog.push(JSON.parse(ev.data));
    if (state.eventLog.length > 80) state.eventLog.shift();
    const layer = $('#settings-layer');
    if (layer?.getAttribute('aria-hidden') === 'false' && settingsTab === 'about') updateSettingsDom();
  });
  // 音频系统事件：应用播放/录音状态、设备/默认设备变化 —— 单一刷新入口（节流 500ms）
  es.addEventListener('apps', (ev) => {
    state.apps = JSON.parse(ev.data);
    onAmbientChange();
  });
  es.addEventListener('ambient', (ev) => {
    // 插件原生编辑器窗口状态（用户直接关窗/节点删除联动关窗）：即时复位按钮，不走 500ms 节流
    try {
      const info = JSON.parse(ev.data);
      if (info?.kind === 'plugin-gui') {
        if (info.open) state.pluginGui[info.key || info.nodeId] = true;
        else delete state.pluginGui[info.key || info.nodeId];
        render();
        return;
      }
      if (info?.kind === 'midi-devices') {
        fetchMidiDevices(); // MIDI 热插拔：列表 + 卡片在线状态刷新
        return;
      }
    } catch { /* 瞬态：按普通环境事件处理 */ }
    onAmbientChange();
  });
  // 插件加载失败（降级直通）→ toast + 节点徽标（ok:true 恢复时清徽标）
  es.addEventListener('plugin-status', (ev) => {
    try {
      const info = JSON.parse(ev.data);
      const p = selectedProfile();
      if (!p?.nodes.some((x) => x.id === info.nodeId)) return;
      if (info.ok) {
        delete state.pluginErrors[info.nodeId];
      } else {
        const key = info.nodeId + '|' + info.message;
        const now = Date.now();
        if (!pluginErrSeen) pluginErrSeen = new Map();
        if (now - (pluginErrSeen.get(key) || 0) < 8000) return;
        pluginErrSeen.set(key, now);
        if (pluginErrSeen.size > 40) pluginErrSeen.clear();
        state.pluginErrors[info.nodeId] = info.message;
        const n = p.nodes.find((x) => x.id === info.nodeId);
        toast(t('toast.pluginBypass', { node: n ? nodeLabel(n) : info.nodeId, msg: info.message }), { err: true });
      }
      render();
    } catch { /* 瞬态 */ }
  });
  // 核侧源/输出端点启动失败 → toast（同一节点同一原因 5s 只提示一次，避免重建风暴刷屏）
  es.addEventListener('source-error', (ev) => {
    try {
      const info = JSON.parse(ev.data);
      const key = info.nodeId + '|' + info.message;
      const now = Date.now();
      if (!sourceErrSeen) sourceErrSeen = new Map();
      if (now - (sourceErrSeen.get(key) || 0) < 5000) return;
      sourceErrSeen.set(key, now);
      if (sourceErrSeen.size > 40) sourceErrSeen.clear(); // 兜底防泄漏
      const n = selectedProfile()?.nodes.find((x) => x.id === info.nodeId);
      toast(t('toast.sourceError', { node: n ? nodeLabel(n) : info.nodeId, msg: info.message }), { err: true });
    } catch { /* 瞬态 */ }
  });
  // TCC 权限变化推送（服务端监视 tccd 落库）→ 红点/chip/引导层即时自愈
  es.addEventListener('perms', (ev) => {
    try { applyPermsPayload(JSON.parse(ev.data)); } catch { /* 瞬态 */ }
  });
  // 录音状态推送（record start/stop 广播）→ REC 徽标/计时（前端零轮询）
  es.addEventListener('recordings', (ev) => {
    try { applyRecordings(JSON.parse(ev.data)); } catch { /* 瞬态 */ }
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
      api('GET', '/api/vdevices').then((x) => { state.vdevices = x; }).catch(() => {}),
    ]);
    render(); // 自动节点由服务端 AutoLife 增删，profiles SSE 会带新图；这里刷新依赖 physical/apps 的红连线
  }, 500);
  ambientTimer.unref?.();
}

/* ---------------- 设置 modal（通用 / 权限授权 / 关于） ---------------- */

/** 需要引导的两项权限（macOS TCC）。 */
const PERMS = [
  { kind: 'mic', icon: ICON.mic },
  { kind: 'audioCapture', icon: ICON.wave },
];
const permName = (kind) => t(`perm.${kind}.name`);

/** 权限是否缺失（查询失败/不可用时不算 —— 不误打扰）。 */
function permsMissing() {
  const pm = state.perms;
  return !!(pm && pm.available && (pm.mic !== 'authorized' || pm.audioCapture !== 'authorized'));
}

let settingsTimer = null; // 权限弹层/设置弹层打开期间 3s 轮询（用户可能在系统设置里开启）
let permRequesting = null; // 正在等 TCC 弹窗应答的 kind
let settingsTab = 'general'; // 设置弹层当前 tab（general | plugins | about）

/** 弹层 Tab 焦点陷阱（与 popover 同款）：弹层内循环，不落到背景画布。 */
function trapFocusIn(layer) {
  layer.onkeydown = (e) => {
    if (e.key !== 'Tab') return;
    const focusables = $$('button, input, select, [tabindex]:not([tabindex="-1"])', layer)
      .filter((x) => !x.disabled && x.tabIndex >= 0);
    if (!focusables.length) return;
    const i = focusables.indexOf(document.activeElement);
    e.preventDefault();
    focusables[(i + (e.shiftKey ? -1 : 1) + focusables.length) % focusables.length].focus();
  };
}

/* 权限状态纯事件驱动（SSE 'perms'，applyPermsPayload 全处理）——3s 轮询已移除 */

/* 后台权限更新改为事件驱动：服务端监视 TCC 库 mtime（fs.watch / vnode 事件源被
 * macOS 隐私保护拒绝，唯一免费信号是 stat），变更时经 SSE 'perms' 事件推送 ——
 * GUI 零轮询；权限查询在常驻核内完成，零子进程 spawn。 */
async function refreshPermsOnce({ quiet = false } = {}) {
  if (permRequesting) return;
  const pm = await api('GET', '/api/permissions').catch(() => null);
  if (!pm || JSON.stringify(pm) === JSON.stringify(state.perms)) return;
  const wasMissing = permsMissing();
  state.perms = pm;
  renderMenuBadge();
  if (wasMissing && !permsMissing()) {
    if (!quiet) toast(t('toast.permsReady'));
    updatePermUI();
  }
}
function startPermsWatch() {
  // 兼容占位：loadAll 调用点保留；实际更新走 connectEvents 的 SSE 'perms' 监听
}
function applyPermsPayload(pm) {
  if (!pm || JSON.stringify(pm) === JSON.stringify(state.perms)) return;
  const wasMissing = permsMissing();
  state.perms = pm;
  renderMenuBadge();
  updatePermUI();
  if (wasMissing && !permsMissing()) toast(t('toast.permsReady'));
}

/** 权限状态变化后的定向刷新：设置弹层 chip + 权限弹层行（不重建无关 DOM）。 */
function updatePermUI() {
  const sl = $('#settings-layer');
  updateSettingsDom(); // chip/attention 态随权限变（弹层开着时局部刷新）
  const pl = $('#perms-layer');
  if (pl?.getAttribute('aria-hidden') === 'false') {
    const box = $('#perms-rows', pl);
    if (box) box.innerHTML = permRowsHtml();
    if (!permsMissing()) closePermsDialog(); // 全部就绪 → 引导完成自动收起
  }
}

// 兼容旧入口（a11y 流程曾按 section 定位）
function updatePermRows() { updatePermUI(); }

function openSettings(focusSection) {
  const layer = $('#settings-layer');
  if (!layer || layer.getAttribute('aria-hidden') === 'false') return;
  if (focusSection === 'perms') { openPermsDialog(); return; } // 权限已独立成引导弹层
  layer.setAttribute('aria-hidden', 'false');
  renderSettings();
  trapFocusIn(layer);
  const card = layer.querySelector('.settings-card');
  if (card) { card.setAttribute('tabindex', '-1'); card.focus({ preventScroll: true }); }
}

function closeSettings() {
  const layer = $('#settings-layer');
  layer.setAttribute('aria-hidden', 'true');
  layer.innerHTML = '';
  layer.onkeydown = null;
  $('#topbar-menu-btn')?.focus(); // 焦点回 ⋮（设置入口在其中；键盘流不断）
}

/* ---------------- 权限引导弹层（首用自动弹；独立于设置，单一目的减少干扰） ---------------- */

function openPermsDialog(fromSettings = false) {
  const layer = $('#perms-layer');
  if (!layer || layer.getAttribute('aria-hidden') === 'false') return;
  if (fromSettings) closeSettings(); // 从设置进来：不叠两层
  layer.setAttribute('aria-hidden', 'false');
  renderPermsDialog();
  trapFocusIn(layer);
  const card = layer.querySelector('.perms-card');
  if (card) { card.setAttribute('tabindex', '-1'); card.focus({ preventScroll: true }); }
}

function closePermsDialog() {
  const layer = $('#perms-layer');
  if (layer.getAttribute('aria-hidden') !== 'false') return;
  layer.setAttribute('aria-hidden', 'true');
  layer.innerHTML = '';
  layer.onkeydown = null;
  // 设置弹层还开着 → 轮询继续；否则引导收起即停
  if ($('#settings-layer').getAttribute('aria-hidden') === 'false') return;
  $('#topbar-menu-btn')?.focus();
}

function renderPermsDialog() {
  const layer = $('#perms-layer');
  if (!layer || layer.getAttribute('aria-hidden') === 'true') return;
  const hw = state.hardware || {};
  layer.innerHTML = `
    <div class="perms-card" role="dialog" aria-modal="true" aria-label="${t('perms.title')}">
      <div class="st-head">
        <h2>${ICON.shield} ${t('perms.title')}</h2>
        <button class="btn icon ghost" data-action="close-perms" aria-label="${t('common.close')}" title="${t('common.close')}">${tiny(ICON.x, 13)}</button>
      </div>
      <div class="perms-hero">
        <span class="big-ico">${tiny(ICON.shield, 22)}</span>
        <h2>${t('perms.leadTitle')}</h2>
      </div>
      <p class="perms-lead">${t('perms.lead')}</p>
      <div class="st-body">
        <div class="perm-list" id="perms-rows">${permRowsHtml()}</div>
        <p class="st-hint">${ICON.shield} ${t('settings.permsHint')}</p>
      </div>
      <div class="perms-foot">
        <button class="btn sm" data-action="close-perms">${t('perms.later')}</button>
        ${hw.available ? `<span class="st-desc">${t('perms.coreOk', { rate: hw.rate ?? '' })}</span>` : ''}
      </div>
    </div>`;
}

function permBadgeHtml(s) {
  if (s === 'authorized') return `<span class="perm-badge ok">${ICON.check} ${t('perm.authorized')}</span>`;
  if (s === 'denied') return `<span class="perm-badge no">${t('perm.denied')}</span>`;
  if (s === 'restricted') return `<span class="perm-badge no">${t('perm.restricted')}</span>`;
  return `<span class="perm-badge">${t('perm.unknown')}</span>`;
}

function permRowsHtml() {
  const pm = state.perms || {};
  if (pm.platform === 'windows') return `<div class="perm-row"><div class="perm-info"><b>Windows</b><div class="perm-desc">${t('windows.permissionHint')}</div></div><button class="btn sm" data-action="ob-settings" data-kind="mic">${t('perm.openSettings')}</button></div>`;
  return PERMS.map((P) => {
    const s = pm[P.kind] || 'unknown';
    const busy = permRequesting === P.kind;
    const granted = s === 'authorized';
    const denied = s === 'denied' || s === 'restricted';
    // 未授权恒有两条路：请求 TCC 弹窗（未决态）+ 打开系统设置（被拒态主入口 / 未决态逃生口 ——
    // 归责宿主曾被拒时系统会秒拒且不弹窗，用户需要能直达系统设置）
    const side = granted ? permBadgeHtml(s) : `
      ${permBadgeHtml(s)}
      ${busy
        ? `<button class="btn sm" disabled>${t('perm.waiting')}</button>
           <button class="btn sm ghost" data-action="ob-settings" data-kind="${P.kind}">${ICON.gear} ${t('perm.openSettings')}</button>`
        : `${denied ? '' : `<button class="btn sm primary" data-action="ob-req" data-kind="${P.kind}">${t('perm.grant')}</button>`}
           <button class="btn sm ${denied ? '' : 'ghost'}" data-action="ob-settings" data-kind="${P.kind}">${ICON.gear} ${t('perm.openSettings')}</button>`}`;
    return `
    <div class="perm-row ${granted ? 'granted' : ''}" data-kind="${P.kind}">
      <span class="perm-ico">${P.icon}</span>
      <div class="perm-info"><b>${t(`perm.${P.kind}.name`)}</b><div class="perm-desc">${t(`perm.${P.kind}.desc`)}</div></div>
      <div class="perm-side">${side}</div>
    </div>`;
  }).join('');
}

/** 通用区开关：key / 名称 / 描述（全部经 i18n）。
 *  selfNode 已移除：sonicanvas 自身节点恒不显示（无用户价值，少一个决策）。
 *  goalGuide：任务引导 HUD 总开关（HUD 上「不再引导」写入同一偏好）。 */
const SETTINGS_TOGGLES = [
  ['flowAnim', 'settings.flowAnim', 'settings.flowAnimDesc'],
  ['meters', 'settings.meters', 'settings.metersDesc'],
  ['goalGuide', 'settings.goalGuide', 'settings.goalGuideDesc'],
  ['allowDeleteActive', 'settings.deleteActive', 'settings.deleteActiveDesc'],
  ['autoOnboard', 'settings.autoOnboard', 'settings.autoOnboardDesc'],
];

/** 插件格式开关（服务端同步偏好；目录响应按此过滤，分组按此隐藏）。 */
const PLUGIN_FORMAT_TOGGLES = [
  ['pluginAu', 'settings.pluginAu'],
  ['pluginClap', 'settings.pluginClap'],
  ['pluginLv2', 'settings.pluginLv2'],
  ['pluginVst3', 'settings.pluginVst3'],
];

/** 分段选择行（主题 / 语言）：当前值高亮，点击即切换。 */
function segRowHtml({ nameKey, descKey, ariaKey, action, current, options }) {
  return `
  <div class="st-row plain">
    <span class="st-name">${t(nameKey)}<div class="st-desc">${t(descKey)}</div></span>
    <span class="seg" role="radiogroup" aria-label="${t(ariaKey)}">
      ${options.map(([v, label]) => `<button role="radio" aria-checked="${current === v}" class="${current === v ? 'active' : ''}" data-action="${action}" data-${action === 'set-theme' ? 'theme' : 'lang'}="${v}">${label}</button>`).join('')}
    </span>
  </div>`;
}

function settingsHeadHtml() {
  const missing = permsMissing();
  return `
        <h2>${ICON.gear} ${t('settings.title')}</h2>
        <button class="perm-chip ${missing ? 'missing' : 'ok'}" data-action="open-perms"
          title="${t('settings.permChipTitle')}" aria-label="${t('settings.permChipTitle')}">
          ${missing ? `${ICON.warn} ${t('settings.permsMissing')}` : `${ICON.check} ${t('settings.permsReady')}`}
        </button>
        <button class="btn icon ghost" data-action="close-settings" aria-label="${t('common.close')}" title="${t('common.close')}">${tiny(ICON.x, 13)}</button>`;
}

function settingsTabsHtml() {
  const tabs = [
    ['general', t('settings.tabGeneral')],
    ['plugins', t('settings.tabPlugins')],
    ['about', t('settings.tabAbout')],
  ];
  return tabs.map(([k, label]) =>
    `<button role="tab" aria-selected="${settingsTab === k}" class="${settingsTab === k ? 'active' : ''}" data-action="settings-tab" data-tab="${k}">${label}</button>`).join('');
}

function settingsBodyHtml() {
  const hw = state.hardware || {};
  if (settingsTab === 'plugins') {
    return `
        <section id="set-plugins">
          <h3>${t('settings.plugins')}</h3>
          ${PLUGIN_FORMAT_TOGGLES.map(([key, nameKey]) => `
          <label class="st-row" title="${t('settings.pluginDesc')}">
            <span class="st-name">${t(nameKey)}<div class="st-desc">${t('settings.pluginDesc')}</div></span>
            <span class="switch"><input type="checkbox" data-set="${key}" ${settings[key] ? 'checked' : ''} /><i></i></span>
          </label>`).join('')}
          <p class="st-hint">${ICON.knobs} ${t('settings.pluginsHint')}</p>
        </section>`;
  }
  if (settingsTab === 'about') {
    // 事件分类着色：失败（红）/ 自动节点增（绿前缀）删（灰删线感）/ 其他中性 —— 最近事件一眼可扫读
    const evClass = (msg) => /失败|error|stalled|exited/i.test(msg) ? 'ev-bad'
      : /autolife:\s*\+/.test(msg) ? 'ev-add'
      : /autolife:\s*-/.test(msg) ? 'ev-del' : '';
    const locale = settings.lang === 'zh' ? 'zh-CN' : 'en-US';
    const evRows = state.eventLog.slice(-14).reverse().map((e) => `
      <div class="ev-row ${evClass(e.msg)}"><span class="ev-time">${new Date(e.at).toLocaleTimeString(locale)}</span><span class="ev-msg">${esc(e.msg)}</span></div>`).join('');
    return `
        <section id="set-about">
          <h3>${t('settings.about')}</h3>
          <div class="st-kv"><span>${t('settings.version')}</span><code>v${esc(state.appVersion || '—')}</code></div>
          <div class="st-kv"><span>${t('settings.core')}</span><code>${hw.available ? (hw.started ? t('settings.coreRunning', { rate: hw.rate ?? '' }) : t('settings.coreIdle')) : t('settings.coreUnavailable')}${hw.version != null ? ` · ${t('settings.coreProto')} v${esc(String(hw.version))}` : ''}</code></div>
          <div class="st-kv"><span>${t('settings.service')}</span><code>${esc(location.origin)}</code></div>
          <div class="st-kv"><span>${t('settings.dataDir')}</span><code>${esc(state.dataDirectory || '~/Library/Application Support/sonicanvas')}</code></div>
          <div class="st-kv"><span>${t('settings.log')}</span><code>${esc(state.logDirectory || '~/Library/Application Support/sonicanvas/daemon.log')}</code></div>
          <div class="st-kv"><span>${t('about.license')}</span><code>MIT</code></div>
          <div class="st-row plain">
            <span class="st-name">${t('about.notices')}<div class="st-desc">${t('about.noticesDesc')}</div></span>
            <button class="btn sm" data-action="open-notices">${t('about.noticesBtn')}</button>
          </div>
          <div class="st-legal">
            <p>${t('about.use')}</p>
            <p>${t('about.privacy')}</p>
            <p>${t('about.terms')}</p>
            <p class="st-tm">${t('about.trademarks')}</p>
          </div>
          <div class="st-row plain">
            <span class="st-name">${t('settings.shortcutsRow')}<div class="st-desc">${t('settings.shortcutsDesc')}</div></span>
            <button class="btn sm" data-action="shortcuts">${tiny(ICON.keyboard, 13)} ${t('settings.shortcutsBtn')} <kbd style="font:10px var(--mono)">?</kbd></button>
          </div>
          <div class="st-events">
            <div class="micro-label">${t('settings.recentEvents')}<span class="ev-count">${state.eventLog.length}</span><button class="btn icon sm ghost ev-copy" data-action="events-copy" title="${t('settings.copyEvents')}" aria-label="${t('settings.copyEvents')}">${tiny(ICON.copy, 12)}</button></div>
            <div class="ev-scroll">${evRows || `<div class="ev-empty">${t('settings.noEvents')}</div>`}</div>
          </div>
          <div class="st-actions"><button class="btn sm" data-action="reload-gui">${t('settings.reload')}</button></div>
        </section>`;
  }
  return `
        <section id="set-general">
          ${segRowHtml({ nameKey: 'settings.theme', descKey: 'settings.themeDesc', ariaKey: 'settings.themeAria', action: 'set-theme', current: settings.theme, options: [['light', t('settings.light')], ['dark', t('settings.dark')], ['auto', t('settings.auto')]] })}
          ${segRowHtml({ nameKey: 'settings.language', descKey: 'settings.langDesc', ariaKey: 'settings.langAria', action: 'set-lang', current: settings.lang, options: [['zh', '中文'], ['en', 'English']] })}
          ${SETTINGS_TOGGLES.map(([key, nameKey, descKey]) => `
          <label class="st-row" title="${t(descKey)}">
            <span class="st-name">${t(nameKey)}<div class="st-desc">${t(descKey)}</div></span>
            <span class="switch"><input type="checkbox" data-set="${key}" ${settings[key] ? 'checked' : ''} /><i></i></span>
          </label>`).join('')}
        </section>`;
}

/** 整卡重建 —— 仅弹层打开时（带 pop-in 入场动画）。 */
function renderSettings() {
  const layer = $('#settings-layer');
  if (!layer || layer.getAttribute('aria-hidden') === 'true') return;
  layer.innerHTML = `
    <div class="settings-card" role="dialog" aria-modal="true" aria-label="${t('settings.title')}">
      <div class="st-head">${settingsHeadHtml()}</div>
      <div class="st-tabs" role="tablist" aria-label="${t('settings.title')}">${settingsTabsHtml()}</div>
      <div class="st-body">${settingsBodyHtml()}</div>
    </div>`;
}

/** 局部刷新（头部 chip / 页签 / 主体）—— 卡片壳不动：切 tab 弹窗主体不变、
 *  入场动画不重播（与添加弹层 refreshPopoverBody 同模式）。 */
function updateSettingsDom(focusTab = false) {
  const layer = $('#settings-layer');
  if (!layer || layer.getAttribute('aria-hidden') === 'true') return;
  const head = layer.querySelector('.st-head');
  if (head) head.innerHTML = settingsHeadHtml();
  const tabs = layer.querySelector('.st-tabs');
  if (tabs) tabs.innerHTML = settingsTabsHtml();
  const body = layer.querySelector('.st-body');
  if (body) body.innerHTML = settingsBodyHtml();
  if (focusTab) tabs?.querySelector('button.active')?.focus(); // 键盘流：焦点留在当前页签
}

/** 权限行刷新统一走 updatePermUI（兼容旧名）。 */

/** 发起授权请求。audioCapture 在 .app 内经壳进程消息桥请求（裸 helper 的 TCC 请求会被
 *  tccd 以无效签名身份拒绝弹窗）；其余/浏览器模式走 REST（由服务端 helper 触发）。 */
async function requestPermission(kind) {
  if (permRequesting) {
    // 另一项授权正在等系统弹窗应答（TCC 一次只出一张）：告知而不是无声吞掉点击
    toast(t('perm.waitingOther', { name: permName(permRequesting) }), { err: true });
    return;
  }
  const shell = window.webkit?.messageHandlers?.sonicanvasShell;
  if (kind === 'audioCapture' && shell) {
    permRequesting = kind;
    updatePermRows();
    shell.postMessage({ cmd: 'requestTapPermission' }); // 结果由 __shellPermResult 回调
    return;
  }
  permRequesting = kind;
  updatePermRows();
  try {
    const res = await api('POST', '/api/permissions/request', { kind });
    state.perms = { available: true, mic: res.mic, audioCapture: res.audioCapture };
    if (res.granted) {
      toast(t('toast.permGranted', { name: permName(kind) }));
    } else {
      const now = kind === 'mic' ? res.mic : res.audioCapture;
      if (now !== 'denied' && now !== 'restricted') {
        // 系统未弹授权窗（归责宿主的 mic 权限曾被拒 / ad-hoc 重签后 TCC 记录失配 —— 请求被秒拒）：
        // 引导用户直接去系统设置手动开启（下方行内也有「系统设置」按钮）
        toast(t('toast.permNoPrompt', { name: permName(kind) }), { err: true });
      } else {
        toast(t('toast.permDenied'), { err: true });
      }
    }
  } catch (err) {
    toast(esc(err.message), { err: true });
  }
  permRequesting = null;
  updatePermRows();
  renderMenuBadge();
}

/** 壳进程权限请求回调（WKWebView 消息桥返回）：刷新状态并提示。 */
window.__shellPermResult = async (granted) => {
  permRequesting = null;
  await refreshPerms();
  toast(granted ? t('toast.permGranted', { name: permName('audioCapture') }) : t('toast.permDenied'), { err: !granted });
  updatePermRows();
  renderMenuBadge();
};

async function refreshPerms() {
  const pm = await api('GET', '/api/permissions').catch(() => null);
  if (pm) state.perms = pm;
}

/** 首启自动授权链：从未询问过的权限依次替用户发起系统弹窗 —— 先麦克风（标准弹窗），
 *  应答落定后再系统音频录制（.app 内经壳进程请求 TCC，浏览器模式走 REST helper）。
 *  只对 notDetermined 项发起（已授权/已拒绝不打扰）；此前只有 tap.start 触发系统弹窗，
 *  全新安装的演示画布无应用节点 → 系统音频录制永远不会自动弹（只弹麦克风）。 */
async function autoRequestPerms() {
  if (state.perms?.mic === 'notDetermined') await requestPermission('mic');
  if (state.perms?.audioCapture !== 'notDetermined') return;
  // mic 弹窗可能等了很久才被应答 —— 期间用户点「稍后再说」= 不再打扰，链式弹窗到此为止
  if ($('#perms-layer')?.getAttribute('aria-hidden') !== 'false') return;
  await refreshPerms(); // mic 请求的响应只更新到该次结果；壳桥路径不更新状态，重拉确认仍是未决定
  if (state.perms?.audioCapture === 'notDetermined') requestPermission('audioCapture');
}

// Only the Windows shell owns the native file picker. The page sends a
// bounded request and receives a path after the user chooses a local file.
function pickWindowsAudio(command = 'pick-audio') {
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const bridge = window.chrome.webview;
    const receive = (event) => {
      if (event.data?.id !== id) return;
      bridge.removeEventListener('message', receive);
      clearTimeout(timer);
      resolve(event.data.result || { canceled: true });
    };
    const timer = setTimeout(() => {
      bridge.removeEventListener('message', receive);
      reject(new Error(t('player.pickTimeout')));
    }, 300000);
    bridge.addEventListener('message', receive);
    bridge.postMessage({ id, command });
  });
}

/* ---------------- boot ---------------- */

async function boot() {
  setLang(settings.lang);
  applyLang();
  applyTheme();
  // 统一标题栏（Sonicanvas.app 壳内）：壳已 fullSizeContentView + 透明标题栏，网页 topbar 即工具栏。
  // 探测壳消息桥 → 打 app-shell 标记（CSS 留红绿灯位/禁换行）。窗口拖拽/双击缩放已统一走
  // POST /api/shell/window（renderWinControls,desktopShell 驱动,arch-unify C3）,
  // 桥只保留 uiState（菜单数据源）与 requestTapPermission（TCC 归责）两个 mac 壳专属用途。
  const shell = window.webkit?.messageHandlers?.sonicanvasShell;
  // 命令入口无条件暴露（壳内 WKWebView evaluateJavaScript 调用；浏览器模式无人触发，
  // gui-test 借它直接驱动 handleShellCommand 断言菜单命令行为）
  window.__shellCommand = (cmd) => { handleShellCommand(cmd).catch(() => {}); };
  if (shell) {
    document.documentElement.classList.add('app-shell');
    window.__SONICANVAS_APP_SHELL__ = true;
  }
  saveSettings(); // 应用 no-meters class 等初始状态
  try {
    await loadAll();
    state.connected = true;
  } catch (err) {
    state.bootFailed = true; // render() 据此驻留失败页（SSE 重连成功后清除）
    $('#main').innerHTML = `<div class="empty"><div class="big">${t('boot.failTitle')}</div><div class="sub">${esc(err.message)}<br/><br/>${t('boot.failHint')}</div></div>`;
  }
  await syncPreferences(); // 服务端偏好覆盖本地缓存（失败静默沿用本地）
  api('PUT', '/api/preferences', { selfNode: false }).catch(() => {}); // 自身节点恒不显示：对齐服务端 AutoLife（一次性迁移）
  render();
  connectSSE();
  startMeters();
  // 画布缩放控件（顶栏内嵌，窄窗折叠为单钮）；重绘回调注入（zoom 模块不反向依赖画布）
  setZoomRedraw(() => { drawFlows(); updateMinimap(); quickTour.refresh(); });
  $('#minimap')?.addEventListener('pointerdown', minimapNavigate);
  // 顶栏居中搜索（添加入口，方案 A 真搜索框）：聚焦/输入即开添加弹层（外部搜索面模式，
  // 弹层内搜索行隐藏 —— 工具栏框是唯一搜索面，过滤词由这里驱动）。Enter 加第一个命中，
  // ↓ 进入结果列表，Esc 清空收起。详见 docs/uiux-polish.md §20 方案比选。
  const ts = $('#topbar-search-input');
  if (ts) {
    const openFromSearch = () => {
      if (popover?.kind === 'add' && popover.externalSearch) return;
      openAddPopover('#topbar-search', undefined, undefined, { externalSearch: true });
    };
    ts.addEventListener('focus', openFromSearch);
    ts.addEventListener('click', openFromSearch); // 已聚焦（Esc 后焦点弹回）时点击不触发 focus —— click 兜底重开
    ts.addEventListener('input', () => { openFromSearch(); if (popover?.externalSearch) { popSearch = ts.value; refreshPopoverBody(); } });
    ts.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        ts.value = ''; // closePopover 会把焦点还给本框（opener）而跳过清空 —— 这里手动清
        closePopover();
        return;
      }
      if (!popover?.externalSearch) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        $('.pop-item', popover.el)?.focus();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (ts.value.trim()) $('.pop-item', popover.el)?.click(); // 空词回车不误加列表首项
      }
    });
  }
  $('#undo-btn')?.addEventListener('click', () => doAction(async () => { applyUndoDepths(await api('POST', '/api/undo')); }));
  $('#redo-btn')?.addEventListener('click', () => doAction(async () => { applyUndoDepths(await api('POST', '/api/redo')); }));
  applyZoomDom();
  // 打开即检测：权限缺失 → 自动打开设置的权限分区（可在设置中关闭该行为）。
  // 用户点过「Later」的会话内不再自动弹（sessionStorage 记忆）—— 手动入口（齿轮红点）保留。
  if (permsMissing() && settings.autoOnboard && !sessionStorage.getItem('sonicanvas-perms-later')) {
    openPermsDialog(); // 首用引导：独立权限弹层（清晰、少干扰）
    autoRequestPerms(); // 未决定项依次自动弹系统授权窗：麦克风 → 系统音频录制
  }
  maybeStartQuickTour();
}


/* ================= Studio Console（方案 A）：状态栏 / 快捷键速查 =================
 * 设计论点：专业用户效率优先 —— 状态常驻可见（底部状态栏）、键盘操作一等公民
 * （? 速查）。检查器已移除：节点/连线信息画布自明（名称/端口/虚框/音量都在卡上），
 * 操作由节点头按钮、右键菜单与连线悬停浮层全覆盖 —— 面板只会遮挡画布。 */

/** 底部状态栏：连接 · 音频核 · Profile · 图规模 · 录音 —— 状态恒可见，不用猜。 */
function renderStatusBar() {
  const bar = $('#status-bar');
  if (!bar) return;
  bar.setAttribute('aria-hidden', 'false');
  const p = selectedProfile();
  const hw = state.hardware || {};
  const recN = (state.recordings || []).length;
  const nodeN = p ? visibleNodes(p).length : 0;
  const edgeN = p ? p.edges.length : 0;
  bar.innerHTML = [
    `<span class="sb-seg" title="${t('statusbar.connTitle')}"><span class="dot ${state.connected ? 'on' : 'err'}"></span>${state.connected ? t('statusbar.online') : t('statusbar.offline')}</span>`,
    `<span class="sb-seg" title="${esc(hw.error || t('statusbar.coreTitle'))}"><span class="dot ${hw.error ? 'err' : hw.started ? 'on' : hw.available ? 'warn' : ''}"></span>${hw.error ? esc(hw.error) : hw.started ? t('statusbar.coreRunning', { rate: hw.rate ?? '' }) : hw.available ? t('statusbar.coreIdle') : t('statusbar.coreOff')}</span>`,
    p
      ? `<span class="sb-seg sb-grow" title="${esc(p.name)}">${ICON.wave.replace('width="15"', 'width="11"').replace('height="15"', 'height="11"')} ${esc(p.name)} · ${isActive(p) ? t('statusbar.active') : t('statusbar.inactive')}</span>`
      : `<span class="sb-seg sb-grow">${t('statusbar.noProfile')}</span>`,
    p ? `<span class="sb-seg">${t('statusbar.graph', { n: nodeN, m: edgeN })}</span>` : '',
    recN ? `<span class="sb-seg sb-rec" title="${t('statusbar.recTitle')}"><span class="dot"></span>${t('statusbar.rec', { n: recN })}</span>` : '',
    `<button class="sb-seg sb-help" data-action="open-shortcuts" title="${t('shortcuts.title')}"><kbd>?</kbd> ${t('shortcuts.title')}</button>`,
  ].join('');
}

/* ================= Guided 层（方案 B 融合）：任务引导 HUD =================
 * 模板即任务：任务卡建图 → HUD 左上角常驻步骤清单，步骤按图状态自动打勾
 * （纯前端推导，不改服务端语义）。泳道表头不随融合引入 —— 自由画布不加空间限制。 */
const GOAL_KEY = 'sonicanvas-goal';
const goalStore = (() => { try { return JSON.parse(localStorage.getItem(GOAL_KEY) || '{}'); } catch { return {}; } })();
const saveGoals = () => { try { localStorage.setItem(GOAL_KEY, JSON.stringify(goalStore)); } catch { /* 隐私模式 */ } };
const getGoal = (pid) => goalStore[pid] || null;
function setGoal(pid, goalId) {
  if (!pid) return;
  // 全局「不再引导」：偏好关闭后不再挂任务（多端同步，设置里可恢复）
  if (goalId && settings.goalGuide === false) return;
  if (goalId) goalStore[pid] = goalId; else delete goalStore[pid];
  saveGoals();
}

/** 清空全部任务记忆（关闭引导时一并遗忘旧 Profile 的残留目标）。 */
function clearAllGoals() {
  for (const k of Object.keys(goalStore)) delete goalStore[k];
  saveGoals();
  renderGoalHud();
}

/** 步骤完成闩（持久）：纯推导会随实时状态回退（如「录一条」在停止录音后
 *  state.recordings 清空 → 完成态倒退回步骤清单）。「已达成」是既成事实，
 *  一旦打勾永久记忆（随「不再引导」一并清除）。 */
const latchKey = (pid, goalId, i) => `${pid}:latch`;
function stepLatched(pid, goalId, i) {
  const l = goalStore[latchKey(pid, goalId, i)];
  return !!l && !!l[`${goalId}:${i}`];
}
function latchStep(pid, goalId, i) {
  const k = latchKey(pid, goalId, i);
  const l = (goalStore[k] ||= {});
  if (!l[`${goalId}:${i}`]) { l[`${goalId}:${i}`] = true; saveGoals(); }
}

/** 目标步骤按图状态推导（done 都是纯函数；HUD 每 render 重算）。 */
const isAppRouteOutput = (node) => node.kind === 'device' || node.kind === 'soundcard';
const GOALS = {
  'route-app': {
    icon: () => ICON.app,
    labelKey: 'tpl.app.name',
    hintKey: 'goal.routeApp.hint',
    steps: [
      { key: 'goal.routeApp.s1', done: (p) => p.nodes.some((n) => n.kind === 'application') },
      { key: 'goal.routeApp.s2', done: (p) => p.nodes.some(isAppRouteOutput) },
      { key: 'goal.routeApp.s3', done: (p) => {
        const apps = new Set(p.nodes.filter((n) => n.kind === 'application').map((n) => n.id));
        const outputs = new Set(p.nodes.filter(isAppRouteOutput).map((n) => n.id));
        return p.edges.some((e) => !e.midi && apps.has(e.from.node) && outputs.has(e.to.node));
      } },
    ],
  },
  'obs-card': {
    icon: () => ICON.cast,
    labelKey: 'goal.obsCard',
    hintKey: 'goal.obsCard.hint',
    steps: [
      { key: 'goal.obsCard.s1', done: (p) => p.nodes.some((n) => n.kind === 'soundcard' || n.params?.capture || n.type === 'soundcard') },
      { key: 'goal.obsCard.s2', done: (p) => p.edges.some((e) => { const t2 = p.nodes.find((n) => n.id === e.to.node); return t2?.kind === 'soundcard' || t2?.type === 'soundcard'; }) },
    ],
  },
  'podcast': {
    icon: () => ICON.mic,
    labelKey: 'goal.podcast',
    hintKey: 'goal.podcast.hint',
    steps: [
      { key: 'goal.podcast.s1', done: (p) => p.nodes.some((n) => n.kind === 'input' || n.kind === 'application') },
      { key: 'goal.podcast.s2', done: (p) => p.nodes.some((n) => n.type === 'output' || n.kind === 'soundcard') },
      { key: 'goal.podcast.s3', done: (p) => { const mix = p.nodes.find((n) => n.kind === 'mixer'); return !!mix && p.edges.some((e) => e.to.node === mix.id) && p.edges.some((e) => e.from.node === mix.id); } },
    ],
  },
};

let hudCollapsed = false;

/** 任务 HUD：停靠画布左旁栏，跟随当前选中 Profile；全部步骤完成 → 完成态。 */
function renderGoalHud() {
  const hud = $('#goal-hud');
  if (!hud) return;
  const p = selectedProfile();
  const goalId = p ? getGoal(p.id) : null;
  const goal = goalId ? GOALS[goalId] : null;
  hud.classList.toggle('collapsed', hudCollapsed);
  if (!p || !goal || settings.goalGuide === false) { hud.hidden = true; return; }
  hud.hidden = false;
  const marks = goal.steps.map((st, i) => {
    const d = !!st.done(p) || stepLatched(p.id, goalId, i);
    if (d) latchStep(p.id, goalId, i); // 达成即闩住（不随实时状态回退）
    return d;
  });
  const doneN = marks.filter(Boolean).length;
  const allDone = doneN === marks.length;
  const currentIdx = marks.findIndex((m) => !m);
  const headHtml = `
    <div class="gh-head" data-action="goal-collapse" role="button" tabindex="0" title="${t('goal.collapseTitle')}">
      <span class="gh-ico">${tiny(goal.icon(), 15)}</span>
      <span class="gh-name">${t(goal.labelKey)}</span>
      <span class="gh-count">${doneN}/${marks.length}</span>
      <span class="gh-chev">${tiny(ICON.chevDown, 13)}</span>
    </div>`;
  if (allDone) {
    hud.innerHTML = `
      ${headHtml}
      <div class="gh-done">
        <span class="gh-tick">${tiny(ICON.check, 17)}</span>
        <div style="min-width:0">
          <div class="gh-done-name">${t('goal.doneTitle')}</div>
          <div class="gh-done-sub">${t(goal.hintKey)}</div>
        </div>
      </div>
      <div class="gh-foot"><span class="gh-hint">${t('goal.doneHint')}</span><span class="gh-acts"><button class="gh-skip" data-action="goal-never">${t('goal.neverAgain')}</button><button class="gh-skip" data-action="goal-skip">${t('goal.finish')}</button></span></div>`;
    return;
  }
  hud.innerHTML = `
    ${headHtml}
    <div class="gh-body">
      ${goal.steps.map((st, i) => `
      <div class="gh-step ${marks[i] ? 'done' : ''} ${i === currentIdx ? 'current' : ''}">
        <span class="gh-dot">${marks[i] ? tiny(ICON.check, 10) : i + 1}</span>
        <span>${t(st.key)}</span>
      </div>`).join('')}
    </div>
    <div class="gh-foot">
      <span class="gh-hint">${t('goal.stepN', { n: currentIdx + 1, total: marks.length })}</span>
      <span class="gh-acts"><button class="gh-skip" data-action="goal-never">${t('goal.neverAgain')}</button><button class="gh-skip" data-action="goal-skip">${t('goal.skip')}</button></span>
    </div>`;
}

Object.assign(ACTIONS, {
  'goal-collapse': () => { hudCollapsed = !hudCollapsed; renderGoalHud(); },
  // 复制最近事件到剪贴板（提 bug 时随附诊断线索）
  'events-copy': async () => {
    const locale = settings.lang === 'zh' ? 'zh-CN' : 'en-US';
    const text = state.eventLog.map((e) => `[${new Date(e.at).toLocaleTimeString(locale)}] ${e.msg}`).join('\n');
    if (!text) { toast(t('settings.noEvents')); return; }
    try {
      await navigator.clipboard.writeText(text);
      toast(t('settings.eventsCopied', { n: state.eventLog.length }));
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); toast(t('settings.eventsCopied', { n: state.eventLog.length })); }
      catch { toast(t('settings.copyFailed'), { err: true }); }
      ta.remove();
    }
  },
  'goal-skip': () => {
    const p = selectedProfile();
    if (p) setGoal(p.id, null);
    renderGoalHud();
  },
  // 全局「不再引导」：写入同步偏好（设置可恢复），并遗忘全部 Profile 的残留任务
  'goal-never': () => {
    settings.goalGuide = false;
    saveSettings();
    pushPreference('goalGuide', false);
    clearAllGoals();
    toast(t('goal.neverToast'));
  },
});

Object.assign(ACTIONS, {
  'open-shortcuts': () => openShortcutsDialog(),
});
EARLY_ACTIONS.add('open-shortcuts').add('close-shortcuts').add('events-copy');

function tourTargets(step) {
  const profile = selectedProfile();
  if (step === 'add' && !profile) {
    const blank = $('#main .blank-entry button');
    if (blank && visibleInViewport(blank)) return [{ highlight: blank, control: blank, copyKey: 'tour.blank' }];
  }
  if (step === 'wire') {
    const scroll = $('#canvas-scroll');
    if (!scroll || !profile) return [];
    const sources = new Set(profile.nodes.filter((node) => node.type === 'source').map((node) => node.id));
    const recorders = new Set(profile.nodes.filter((node) => node.kind === 'recorder').map((node) => node.id));
    const ports = $$('.port:not(.port-midi):not(.port-mod)', scroll).filter((port) => visibleInViewport(port, scroll));
    const inputs = ports.filter((port) => port.dataset.dir === 'in' && !recorders.has(port.dataset.node));
    for (const output of ports.filter((port) => port.dataset.dir === 'out' && sources.has(port.dataset.node))) {
      const input = inputs.find((port) => compatibleTarget(output, port) && !profile.edges.some((edge) =>
        edge.from.node === output.dataset.node && edge.from.ch === Number(output.dataset.ch)
        && edge.to.node === port.dataset.node && edge.to.ch === Number(port.dataset.ch)));
      if (input) return [output, input].map((port) => ({ highlight: port, control: port }));
    }
    return [];
  }
  const selectors = {
    add: ['#topbar-search', '#topbar-search-input'],
    activate: ['#profile-actions .switch', '#profile-actions input'],
    menu: ['#topbar-menu-btn', '#topbar-menu-btn'],
  };
  const [area, control] = selectors[step];
  const highlight = $(area);
  return highlight ? [{ highlight, control: $(control) }] : [];
}

const quickTour = createQuickTour({ targetsFor: tourTargets, onFinish: () => {
  cancelSticky();
  if (!settings.quickTourSeen) {
    settings.quickTourSeen = true;
    saveSettings();
    pushPreference('quickTourSeen', true);
  }
  if (!popover) $('#topbar-menu-btn')?.focus({ preventScroll: true });
} });

function maybeStartQuickTour() {
  if (!state.bootFailed && !settings.quickTourSeen) quickTour.start();
}

boot();
