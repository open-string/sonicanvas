#!/usr/bin/env node
/* gui-test — GUI 回归（密闭环境）：fake-audio-helper 起 daemon + Playwright 无头浏览器。
 *
 * 用法：npm run test:gui
 *       BASE=http://127.0.0.1:NNNN node scripts/gui-test.mjs   （连已运行的 daemon，不密闭起）
 *
 * 依赖：playwright 与 node fake helper（均为 devDependency —— 应用运行时零 Node 依赖）：
 *   1) 环境变量 PLAYWRIGHT_MODULE_DIR —— 含 playwright 包的 node_modules 目录
 *   2) 本仓库 node_modules（npm i -D playwright && npx playwright install chromium）
 * 浏览器二进制用 playwright 自带缓存（~/Library/Caches/ms-playwright）。
 * 断言：主题（dark/light/auto）、语言（zh/en）、音量行单行统一、连线渲染、
 *       设置弹层交互（切主题/语言 + 偏好服务端同步）、添加弹层、无页面 JS 错误。
 * 截图：gui-test-screenshots/latest/（供人工/视觉模型复核）。
 */
import { mkdtempSync, rmSync, mkdirSync, existsSync, writeFileSync, appendFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const SHOT_DIR = join(ROOT, 'gui-test-screenshots', 'latest');
mkdirSync(SHOT_DIR, { recursive: true });

const results = [];
let failed = 0;
let seedIdleAppId = null; // 种子：未播放应用节点（虚线用例）
let seedDemoProfileId = null;
const ok = (name, cond, extra = '') => {
  results.push(`${cond ? 'PASS' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failed++;
};

/* ---------------- 1. 定位 playwright ---------------- */
async function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_MODULE_DIR,
    join(ROOT, 'node_modules'),
  ].filter(Boolean);
  for (const dir of candidates) {
    try {
      return createRequire(join(dir, 'package.json'))('playwright');
    } catch { /* 尝试下一个 */ }
  }
  console.error('未找到 playwright。任选其一：');
  console.error('  1) npm i -D playwright && npx playwright install chromium');
  console.error('  2) PLAYWRIGHT_MODULE_DIR=/path/to/node_modules npm run test:gui');
  process.exit(2);
}

/* ---------------- 2. daemon：默认密闭起一个（BASE 则连已有） ---------------- */

let daemonUrl = process.env.BASE || null;
let cleanupServer = null;

/** 假插件元数据（GUI 插件 tab / 参数面板断言用；clap/au/lv2 三格式）。 */
const FAKE_PLUGIN = {
  path: '/fake/plugins/Gain.clap',
  format: 'clap',
  id: 'com.fake.gain',
  name: 'Fake Gain',
  vendor: 'FakeLabs',
  version: '1.2.3',
  inChannels: 2,
  outChannels: 2,
  latency: 64,
  params: [
    { id: 101, name: 'Gain', module: '', min: 0, max: 2, default: 1, flags: 0 },
    { id: 102, name: 'Mix', module: '', min: 0, max: 1, default: 0.5, flags: 0 },
  ],
};
const FAKE_VST3 = {
  path: '/fake/plugins/Reverb.vst3',
  format: 'vst3',
  id: '2046504473616c633172666400000000',
  name: 'Fake VST3 Reverb',
  vendor: 'FakeLabs',
  version: '1.0.0',
  inChannels: 2,
  outChannels: 2,
  latency: 0,
  params: [{ id: 2, name: 'Dry Level', module: '', min: 0, max: 100, default: 80, flags: 0 }],
};
const FAKE_AU = {
  path: '',
  format: 'au',
  id: 'aufx:lpas:appl',
  name: 'Fake AU Lowpass',
  vendor: 'Apple',
  version: '',
  inChannels: 2,
  outChannels: 2,
  latency: 0,
  params: [
    { id: 0, name: 'Cutoff Frequency', module: '', min: 10, max: 21829, default: 6900, flags: 0 },
  ],
};

if (!daemonUrl) {
  // 密闭环境：spawn 原生 Swift daemon（bin/sonicanvasd，缺失时现场构建）
  const home = mkdtempSync(join(tmpdir(), 'sonicanvas-gui-'));
  // Prevent legacy settings migration from copying the user's real profiles into this fixture.
  writeFileSync(join(home, 'config.json'), JSON.stringify({ version: 4, profiles: [], blocks: [], meta: {} }));
  const DAEMON_BIN = join(ROOT, 'bin', 'sonicanvasd');
  if (!existsSync(DAEMON_BIN)) {
    console.error('bin/sonicanvasd 不存在 — 先构建:npm run build:control');
    process.exit(2);
  }
  // 密闭插件目录:假扫描结果经 SONICANVAS_PLUGIN_SCAN_JSON 注入(不 spawn 真实扫描)
  const pluginsJson = join(home, 'fake-plugins.json');
  writeFileSync(pluginsJson, JSON.stringify({
    plugins: [FAKE_PLUGIN, FAKE_AU, FAKE_VST3, { ...FAKE_PLUGIN, id: 'com.fake.synth', name: 'Fake Synth', inChannels: 0 }],
  }));
  const daemonProc = spawn(DAEMON_BIN, ['serve', '--port', '0', '--no-seed'], {
    env: {
      ...process.env,
      SONICANVAS_HOME: home,
      SONICANVAS_AUDIO_HELPER: `${process.execPath} ${join(ROOT, 'test', 'fixtures', 'fake-audio-helper.mjs')}`,
      SONICANVAS_PLUGIN_SCAN_JSON: pluginsJson,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let urlFound = null;
  daemonProc.stdout.on('data', (d) => {
    const m = String(d).match(/listening on (http:\/\/[\d.]+:\d+)/);
    if (m) urlFound = m[1];
  });
  daemonProc.stderr.on('data', (d) => { try { appendFileSync(join(home, 'daemon.err'), d); } catch {} });
  daemonProc.on('exit', (code, sig) => { try { appendFileSync(join(home, 'daemon.err'), `\n== daemon exit ${code}/${sig} ==\n`); } catch {} });
  const startedAt = Date.now();
  while (!urlFound && Date.now() - startedAt < 20000) {
    await new Promise((r) => setTimeout(r, 100));
    if (daemonProc.exitCode !== null) { console.error('daemon 提前退出'); process.exit(2); }
  }
  if (!urlFound) { console.error('daemon 20s 内未就绪'); process.exit(2); }
  daemonUrl = urlFound;
  // REST 种子(密闭环境不用首启默认画布 — 会另建带 tone 的 Profile,干扰断言)
  await seedDemo(daemonUrl);
  // 密闭 fake helper 的权限态恒为“未授权”——关掉“自动打开权限引导”,
  // 否则每次加载页面都会按设计自动弹出设置弹层,遮挡画布断言
  await rest(daemonUrl, 'PUT', '/api/preferences', { autoOnboard: false, allowDeleteActive: true });
  await new Promise((r) => setTimeout(r, 300)); // 等偏好事件落地
  cleanupServer = async () => {
    daemonProc.kill('SIGTERM');
    rmSync(home, { recursive: true, force: true });
  };
}

/** REST 信封客户端({ok,data} → data)。 */
async function rest(base, method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || json?.ok === false) throw new Error(json?.error || `HTTP ${res.status}`);
  return json?.data ?? json;
}

/** 种子数据（REST /api/profiles/import —— 不经 withUndo，初始 undoDepth=0）：麦克风 → 混音器 → 输出 + 滤波器 → 录音机 + 未播放应用 → 混音器。 */
async function seedDemo(base) {
  const p = await rest(base, 'POST', '/api/profiles/import', { profile: {
    name: 'Demo',
    nodes: [
      { id: 'mic',  kind: 'input',  ref: { id: 'hw_fake_mic_in', name: 'Fake Mic (Input)' }, channels: 2, params: { volume: 0.85, pinned: true }, x: 60, y: 80 },
      { id: 'mix',  kind: 'mixer',  params: { name: 'Main Mix', pinned: true }, inChannels: 2, channels: 1, x: 420, y: 60 },
      { id: 'flt',  kind: 'filter', ref: { id: 'filter', name: '滤波器' }, channels: 2, params: { name: 'Low-pass', filterType: 'lowpass', pinned: true }, x: 420, y: 300 },
      { id: 'rec',  kind: 'recorder', ref: { id: 'recorder', name: '录音机' }, channels: 2, inChannels: 2, params: { name: 'Recorder', pinned: true }, x: 420, y: 540 },
      { id: 'out',  kind: 'device', ref: { id: 'hw_fake_speakers_out', name: 'Fake Speakers (Output)' }, channels: 2, params: { volume: 0.9, pinned: true }, x: 800, y: 80 },
      { id: 'idle', kind: 'application', ref: { id: 'app:IdleApp', name: 'IdleApp' }, channels: 2, params: { pinned: true }, x: 60, y: 540 },
      { id: 'plug', kind: 'plugin', ref: { id: 'clap:/fake/plugins/Gain.clap#com.fake.gain', format: 'clap', name: 'Fake Gain', path: '/fake/plugins/Gain.clap', pluginId: 'com.fake.gain', vendor: 'FakeLabs', version: '1.2.3' }, channels: 2, inChannels: 2, params: { name: 'Fake Gain', pinned: true, pluginParams: { 101: 1, 102: 0.5 } }, x: 420, y: 760 },
    ],
    edges: [
      { id: 'e1', from: { node: 'mic', ch: 0 }, to: { node: 'mix', ch: 0 } },
      { id: 'e2', from: { node: 'mix', ch: 0 }, to: { node: 'out', ch: 0 } },
      { id: 'e3', from: { node: 'mix', ch: 0 }, to: { node: 'flt', ch: 0 } },
      { id: 'e4', from: { node: 'flt', ch: 0 }, to: { node: 'rec', ch: 0 } },
      { id: 'e5', from: { node: 'idle', ch: 0 }, to: { node: 'mix', ch: 1 } }, // 未播放 → 虚线
      { id: 'e6', from: { node: 'mic', ch: 1 }, to: { node: 'plug', ch: 0 } }, // mic → 插件上游（有流）
      { id: 'e7', from: { node: 'plug', ch: 0 }, to: { node: 'mix', ch: 1 } }, // 插件进混音器
    ],
  } });
  await rest(base, 'POST', `/api/profiles/${p.id}/activate`);
  const full = await rest(base, 'GET', `/api/profiles/${p.id}`);
  seedDemoProfileId = p.id;
  const app = full.nodes.find((n) => n.kind === 'application');
  seedIdleAppId = app?.id ?? null;
}

/* ---------------- 3. 断言与截图 ---------------- */

const { chromium } = await loadPlaywright();
const browser = await chromium.launch({ headless: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/i.test(m.text())) errors.push('console: ' + m.text()); });

async function openWith({ lang, theme }) {
  await page.addInitScript(([l, th]) => {
    localStorage.setItem('sonicanvas-settings', JSON.stringify({ flowAnim: true, meters: true, autoOnboard: false, quickTourSeen: true, selfNode: false, theme: th, lang: l }));
  }, [lang, theme]);
  await page.goto(daemonUrl, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1200);
}

// ⋮ 更多选项菜单（缩放/适配/整理/快捷键/设置已收纳于此）：目标行可见（菜单已开）就直接点，
// 否则先开菜单。缩放行设计为不关菜单（可连续步进），其余行执行后关闭。
async function menuClick(sel) {
  const row = page.locator(sel);
  if (!(await row.isVisible().catch(() => false))) {
    await page.click('#topbar-menu-btn');
    await page.waitForTimeout(250);
  }
  await page.click(sel);
}

for (const [lang, theme] of [['zh', 'dark'], ['zh', 'light'], ['en', 'dark'], ['en', 'light']]) {
  await openWith({ lang, theme });
  const tag = `${lang}-${theme}`;
  const dataTheme = await page.evaluate(() => document.documentElement.dataset.theme);
  ok(`[${tag}] html data-theme`, dataTheme === theme, dataTheme);
  const bodyBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  ok(`[${tag}] body 背景`, theme === 'dark' ? bodyBg === 'rgb(8, 9, 13)' : bodyBg === 'rgb(236, 238, 242)', bodyBg);
  const addPh = (await page.locator('#topbar-search-input').getAttribute('placeholder'))?.trim();
  ok(`[${tag}] 添加搜索框 placeholder`, lang === 'zh' ? addPh === '添加节点、设备、应用…' : addPh === 'Add nodes, devices, apps…', addPh);
  const nodeCount = await page.locator('.card, .pnode').count();
  ok(`[${tag}] 画布节点数`, nodeCount >= 5, String(nodeCount));
  const volRows = await page.$$eval('.vol-row', (rows) => rows.map((r) => ({
    h: Math.round(r.getBoundingClientRect().height),
    sliders: r.querySelectorAll('input[type=range]').length,
    mutes: r.querySelectorAll('.mute-btn').length,
  })));
  const heights = new Set(volRows.map((r) => r.h));
  // 设备不支持音量时滑杆可缺省（如 Fake Mic inVolume=null），布局统一性看：单行、恰好 1 个静音钮
  ok(`[${tag}] 音量行单行统一`, volRows.length > 0 && volRows.every((r) => r.h <= 30 && r.sliders <= 1 && r.mutes === 1) && heights.size === 1,
    JSON.stringify(volRows));
  // 可达性：节点卡容器 = group 角色 + 名称标签（读屏可报节点）
  const a11y = await page.$$eval('.card, .pnode', (els) => els.map((el) => ({ role: el.getAttribute('role'), label: el.getAttribute('aria-label') })));
  ok(`[${tag}] 节点卡 group 角色 + aria-label`, a11y.length > 0 && a11y.every((x) => x.role === 'group' && !!x.label), JSON.stringify(a11y.find((x) => !x.label || x.role !== 'group') || 'all-ok'));
  const flowCount = await page.locator('.flow-g').count();
  ok(`[${tag}] 连线渲染`, flowCount >= 4, String(flowCount));
  // 种子数据走 engine 直加（不入撤销栈）：首次加载无用户操作 → undo/redo 双灰（深度由快照携带）
  ok(`[${tag}] 初始无可撤销（undo/redo 置灰）`, await page.evaluate(() =>
    document.getElementById('undo-btn')?.disabled === true && document.getElementById('redo-btn')?.disabled === true));
  await page.screenshot({ path: join(SHOT_DIR, `canvas-${tag}.png`) });
}

/* ---- 合并回归：真实 health 字段驱动桌面标题栏，双语页签不裁字 ---- */
for (const platform of ['macos', 'windows']) {
  const shellPage = await ctx.newPage();
  await shellPage.route('**/api/health', async route => {
    const response = await route.fetch();
    const body = await response.json();
    Object.assign(body.data, { platform, desktopShell: true });
    await route.fulfill({ response, json: body });
  });
  for (const lang of ['zh', 'en']) {
    await shellPage.addInitScript(lang => {
      localStorage.setItem('sonicanvas-settings', JSON.stringify({ lang, theme: 'dark', autoOnboard: false }));
    }, lang);
    await shellPage.setViewportSize({ width: 980, height: 760 });
    await shellPage.goto(daemonUrl, { waitUntil: 'networkidle' });
    const capsule = shellPage.locator('#profile-capsule');
    await capsule.waitFor({ state: 'visible' });
    ok(`[桌面·${platform}·${lang}] Profile 胶囊可见`, await capsule.isVisible());
    ok(`[桌面·${platform}·${lang}] 窗口按钮仅 Windows 显示`,
      await shellPage.locator('#win-controls').isVisible() === (platform === 'windows'));
    await shellPage.click('#topbar-search-input');
    await shellPage.locator('.seg [data-action="add-tab"]').first().waitFor();
    await shellPage.locator('.pop-add').evaluate(async el => {
      await Promise.all(el.getAnimations().map(animation => animation.finished));
    });
    const tabs = await shellPage.$$eval('.seg [data-action="add-tab"]', els => els.map(el => ({
      label: el.textContent.trim(), width: el.clientWidth, content: el.scrollWidth,
      height: el.clientHeight, contentHeight: el.scrollHeight,
    })));
    ok(`[桌面·${platform}·${lang}] 六个页签文字完整`, tabs.length === 6 && tabs.every(t =>
      t.width > 0 && t.content <= t.width + 1 && t.contentHeight <= t.height + 1), JSON.stringify(tabs));
    await shellPage.screenshot({ path: join(SHOT_DIR, `shell-${platform}-${lang}.png`) });
    await shellPage.keyboard.press('Escape');
    ok(`[桌面·${platform}·${lang}] Escape 关闭添加弹层`,
      !await shellPage.locator('.seg [data-action="add-tab"]').first().isVisible());
  }
  await shellPage.close();
}

/* ---- 本轮打磨回归：卡片宽度/材质统一 + 节点头统一 + 虚框=未固定 + 检查器状态行 ---- */
{
  const widths = await page.$$eval('.card, .pnode', (els) =>
    [...new Set(els.map((el) => Math.round(el.getBoundingClientRect().width)))]);
  ok('[统一] 节点卡宽度全类型一致（230）', widths.length === 1 && widths[0] === 230, widths.join(','));
  const bgP = await page.$eval('.pnode', (el) => getComputedStyle(el).backgroundColor);
  const bgC = await page.$eval('.card', (el) => getComputedStyle(el).backgroundColor);
  ok('[统一] 处理节点与源/输出卡同材质（同一面漆）', bgP === bgC, `${bgP} vs ${bgC}`);
  const heads = await page.$$eval('.card, .pnode', (els) => els.map((el) => ({
    pin: !!el.querySelector('.nh-pin'), close: !!el.querySelector('.nh-close'),
    pinnable: ['input', 'application', 'device', 'soundcard'].some((k) => el.classList.contains(`kind-${k}`)),
  })));
  ok('[节点头] 设备/应用 = pin + ×', heads.filter((s) => s.pinnable).every((s) => s.pin && s.close));
  ok('[节点头] 处理节点 = 仅 ×', heads.filter((s) => !s.pinnable).every((s) => !s.pin && s.close));
  ok('[节点头] × 移除入口全节点统一', heads.length > 0 && heads.every((s) => s.close));
  // 虚框 = 未固定（不分来源）：把带连线的麦克风节点取消固定 → 虚线边框；重新固定 → 实框
  const micId = await page.evaluate(async (pid) => {
    const snap = await (await fetch('/api/profiles')).json();
    return snap.data.profiles.find((p) => p.id === pid).nodes.find((n) => n.kind === 'input').id;
  }, seedDemoProfileId);
  const patchPinned = (val) => page.evaluate(async ([pid, nid, pinned]) => {
    await fetch(`/api/profiles/${pid}/nodes/${nid}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pinned }),
    });
  }, [seedDemoProfileId, micId, val]);
  await patchPinned(false);
  await page.waitForTimeout(800);
  const unpinned = page.locator('.card.unpinned');
  ok('[虚框] 未固定节点存在且虚线边框（不分来源）', (await unpinned.count()) >= 1
    && (await unpinned.first().evaluate((el) => getComputedStyle(el).borderTopStyle)) === 'dashed');
  await patchPinned(true);
  await page.waitForTimeout(600);
  ok('[虚框] 固定后实框（虚框可逆）', !(await page.evaluate(([id]) => {
    return document.querySelector(`.card[data-node="${id}"]`)?.classList.contains('unpinned') ?? true;
  }, [micId])));
  // 检查器已删除：点击节点仅选中高亮，右侧不再出面板（操作归节点头/右键菜单/悬停浮层）
  await page.locator('.card.kind-input .node-head').first().click();
  await page.waitForTimeout(400);
  ok('[检查器] 已移除（选中仅高亮，无面板）', (await page.locator('#inspector').count()) === 0
    && (await page.locator('.card.kind-input.selected').count()) >= 1);
  await page.keyboard.press('Escape');
}

/* ---- 交互：设置 modal（切主题/语言 + 偏好服务端同步） ---- */
await openWith({ lang: 'zh', theme: 'dark' });
await menuClick('#menu-settings');
await page.waitForTimeout(400);
ok('[设置] 主题+语言分段控件（通用 tab 默认）', (await page.locator('.st-row .seg').count()) === 2);
ok('[设置] 三页签（通用/插件/关于）', (await page.locator('.st-tabs [data-action="settings-tab"]').count()) === 3);
ok('[设置] 权限状态 chip（未授权=警示态）', /missing/.test(await page.locator('.perm-chip').getAttribute('class')));
ok('[设置] selfNode 项已移除（通用 tab 5 开关，含 goalGuide）', (await page.locator('#set-general .switch input').count()) === 5
  && (await page.locator('#set-general [data-set="selfNode"]').count()) === 0
  && (await page.locator('#set-general [data-set="goalGuide"]').count()) === 1);
await page.screenshot({ path: join(SHOT_DIR, 'settings-zh-dark.png') });
await page.click('.st-row .seg [data-action="set-theme"][data-theme="light"]');
await page.waitForTimeout(500);
ok('[交互] 设置切换主题 → light', (await page.evaluate(() => document.documentElement.dataset.theme)) === 'light');
// 偏好开关 → PUT /api/preferences（多端同步落服务端；默认 true，点击后应变 false）
await page.click('.st-row:has([data-set="meters"]) [data-set="meters"]');
await page.waitForTimeout(600);
const prefs = await page.evaluate(() => fetch('/api/preferences').then((r) => r.json()).then((j) => j.data));
ok('[偏好] meters 开关同步到服务端', prefs.meters === false, JSON.stringify(prefs));
await page.click('.st-row:has([data-set="meters"]) [data-set="meters"]'); // 还原
await page.waitForTimeout(400);
await page.click('.st-row .seg [data-action="set-lang"][data-lang="en"]');
await page.waitForTimeout(500);
ok('[交互] 切语言 → placeholder', (await page.locator('#topbar-search-input').getAttribute('placeholder'))?.trim() === 'Add nodes, devices, apps…');
await page.screenshot({ path: join(SHOT_DIR, 'settings-en-light.png') });
// 默认节点名本地化（服务端 KIND_LABEL 中文落库）：英文 UI 下画布内置处理器卡
// 显示英文标签而非中文默认名（用户 rename 过的除外 —— 落库名不命中默认表）

/* ---- 设置：插件 tab（四格式开关）+ 定高（切 tab 尺寸不变）+ 权限引导独立弹层 ---- */
const hGeneral = await page.$eval('.settings-card', (el) => el.offsetHeight);
await page.$eval('.settings-card', (el) => el.setAttribute('data-shell', '1')); // 打标记：验证切 tab 不重建卡片壳
await page.click('.st-tabs [data-action="settings-tab"][data-tab="plugins"]');
await page.waitForTimeout(300);
ok('[设置] 切 tab 卡片壳不重建（同一 DOM 节点）', (await page.locator('.settings-card[data-shell="1"]').count()) === 1);
const hPlugins = await page.$eval('.settings-card', (el) => el.offsetHeight);
ok('[设置] 插件 tab 四格式开关', (await page.locator('section#set-plugins [data-set^="plugin"]').count()) === 4);
ok('[设置] 切 tab 弹层高度不变', hGeneral === hPlugins, `${hGeneral} vs ${hPlugins}`);
await page.screenshot({ path: join(SHOT_DIR, 'settings-plugins.png') });
await page.click('.st-tabs [data-action="settings-tab"][data-tab="about"]');
await page.waitForTimeout(300);
const hAbout = await page.$eval('.settings-card', (el) => el.offsetHeight);
ok('[设置] 关于 tab 版本行', (await page.locator('#set-about .st-kv').count()) >= 4);
// 最近事件（密闭 env autolife 有 ±节点日志）：至少一条事件行（时间 + 消息）
ok('[设置] 最近事件分区（环形缓冲回看）', (await page.locator('#set-about .ev-row').count()) >= 1
  && (await page.locator('#set-about .st-events .micro-label').count()) === 1,
  String(await page.locator('#set-about .ev-row').count()));
// 复制事件按钮：剪贴板获得时间线文本（诊断随提 bug 附上）
await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: daemonUrl });
await page.click('#set-about .ev-copy');
await page.waitForTimeout(400);
const clip = await page.evaluate(() => navigator.clipboard.readText().catch(() => ''));
ok('[设置] 复制事件到剪贴板', /\[\d{1,2}:\d{2}:\d{2}/.test(clip) && /(autolife|audio core)/.test(clip), clip.slice(0, 60));
ok('[设置] 三 tab 高度全等（定高 + 滚动）', hGeneral === hPlugins && hPlugins === hAbout, `${hGeneral}/${hPlugins}/${hAbout}`);
// 权限 chip → 独立引导弹层（设置关闭、单一目的）
await page.click('.st-tabs [data-action="settings-tab"][data-tab="general"]');
await page.waitForTimeout(200);
await page.click('.perm-chip');
await page.waitForTimeout(500);
ok('[权限] chip 打开独立引导弹层', (await page.locator('#perms-layer .perms-card').count()) === 1
  && (await page.locator('#settings-layer[aria-hidden="true"]').count()) === 1);
ok('[权限] 引导文案 + 稍后再说 + 授权按钮', (await page.locator('#perms-layer .perms-lead').count()) === 1
  && /Later/.test(await page.locator('.perms-foot [data-action="close-perms"]').innerText())
  && (await page.locator('[data-action="ob-req"]').count()) >= 1);
ok('[权限] 未决态双通道（授权 + 系统设置）', (await page.locator('#perms-layer [data-action="ob-settings"]').count()) >= 1);
await page.screenshot({ path: join(SHOT_DIR, 'perms-dialog.png') });
await page.click('#perms-layer .perms-foot [data-action="close-perms"]');
await page.waitForTimeout(300);
ok('[权限] 关闭引导（稍后再说）', (await page.locator('#perms-layer[aria-hidden="true"]').count()) === 1);
await page.keyboard.press('Escape'); // 清理：关设置弹层
{
  // 服务端默认名中文落库 → 英文 UI 画布显示英文标签。加到画布当前显示的 Profile
  //（顶部胶囊名 → API 查 id；pinned 防 AutoLife 回收 auto 节点），等 SSE 渲染后断言。
  const made = await page.evaluate(async () => {
    const pillName = document.querySelector('#profile-select')?.textContent?.trim();
    const snap = await (await fetch('/api/profiles')).json();
    const p = snap.data.profiles.find((x) => x.name === pillName) || snap.data.profiles[0];
    const r = await fetch(`/api/profiles/${p.id}/nodes`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'mixer', pinned: true }) });
    const j = await r.json();
    return { pid: p.id, id: j.data?.id, stored: j.data?.params?.name };
  });
  await page.waitForTimeout(900);
  const enLabel = await page.evaluate((id) => document.querySelector(`.pnode[data-node="${id}"] .node-title`)?.textContent?.trim(), made.id);
  ok('[i18n] 新建混音器英文名（默认名不落中文）', enLabel === 'Mixer', `stored=${JSON.stringify(made?.stored)} shown=${JSON.stringify(enLabel)}`);
  if (made?.id) await page.evaluate(({ pid, id }) => fetch(`/api/profiles/${pid}/nodes/${id}`, { method: 'DELETE' }).catch(() => {}), { pid: made.pid, id: made.id });
}

/* ---- 添加弹层 ---- */
await page.keyboard.press('Escape');
await page.waitForTimeout(300);
await page.click('#topbar-search-input');
await page.waitForTimeout(400);
const tabs = await page.locator('.seg [data-action="add-tab"]').allTextContents();
ok('[弹层] 全部+五分类页签（搜索框入口：全部/物理设备/虚拟声卡/应用/插件/MIDI）', tabs.length === 6 && tabs.join().includes('All') && tabs.join().includes('Physical') && tabs.join().includes('MIDI'), tabs.join('|'));

/* ---- MIDI tab：键盘虚拟设备 + 假硬件源 + 上画布 ---- */
await page.click('.seg [data-action="add-tab"][data-tab="midi"]');
await page.waitForTimeout(500); // 硬件源懒加载（fetchMidiDevices → 原地刷新）
const midiRows = (await page.locator('.pop-item .pi-name').allTextContents()).join(',');
ok('[MIDI] 键盘虚拟设备 + 硬件源列表', midiRows.includes('Keyboard MIDI') && midiRows.includes('Fake MIDI Keys'), midiRows);
await page.click('[data-action="add-midi"][data-virtual="1"]');
await page.waitForTimeout(800);
ok('[MIDI] 键盘 MIDI 节点上画布（MIDI 出端口 + 弹奏按钮）',
  (await page.locator('.card.kind-midi').count()) === 1
  && (await page.locator('.card.kind-midi .port-midi').count()) === 1
  && (await page.locator('[data-action="midi-play"]').count()) === 1);

await page.click('.seg [data-action="add-tab"][data-tab="plugin"]');
await page.waitForTimeout(300);
const pluginNames = await page.locator('.pop-item .pi-name').allTextContents();
ok('[弹层] 插件列表', pluginNames.join(',').includes('Mixer'), pluginNames.join(','));
await page.screenshot({ path: join(SHOT_DIR, 'add-plugins-en-light.png' )});

/* ---- 插件（多格式）：AU/CLAP 分组 + 乐器隐藏 + 添加上画布 + 参数面板 ---- */
const groupTexts = (await page.locator('.pop-group').allTextContents()).join(' | ');
ok('[插件] AU 分组头', /AU plugins \(system\)/i.test(groupTexts), groupTexts);
ok('[插件] CLAP 分组头', /CLAP/i.test(groupTexts), groupTexts);
const clapRow = page.locator('[data-action="add-3p"][data-format="clap"]');
ok('[插件] 第三方插件行', (await clapRow.count()) === 1 && (await clapRow.innerText()).includes('Fake Gain'));
const auRow = page.locator('[data-action="add-3p"][data-format="au"]');
ok('[插件] AU 插件行', (await auRow.count()) === 1 && (await auRow.innerText()).includes('Fake AU Lowpass'));
const vst3Row = page.locator('[data-action="add-3p"][data-format="vst3"]');
ok('[插件] VST3 插件行', (await vst3Row.count()) === 1 && (await vst3Row.innerText()).includes('Fake VST3 Reverb'));
ok('[插件] LV2 空组提示', /No LV2 plugins found/.test((await page.locator('.pop-empty').allTextContents()).join(' ')));
ok('[插件] 乐器（0 输入）被隐藏', !(await page.locator('[data-action="add-3p"]').allTextContents()).join('').includes('Synth'));
ok('[插件] 隐藏计数提示（无输入且无 MIDI 的异类）', /1 plugins hidden/.test((await page.locator('.pop-hint').allTextContents()).join(' ')));
await clapRow.click();
await page.waitForTimeout(900);
const plugCard = await page.locator('.pnode.kind-plugin').count();
ok('[插件] 点击添加 → 插件节点上画布', plugCard >= 2, String(plugCard)); // 种子 1 + 新增 1
ok('[插件] 节点卡无「厂商 · N 进 N 出」副标（通道数看端口端点）', (await page.locator('.pnode.kind-plugin .pnode-sub').count()) === 0);
// 参数面板：按钮打开 → 滑杆行 → 拖动 → PATCH 落到引擎
await page.locator('.pnode.kind-plugin [data-action="plug-params"]').first().click();
await page.waitForTimeout(500);
const ppRows = await page.locator('.popover .pp-row').count();
ok('[插件] 参数面板滑杆行', ppRows === 2, String(ppRows));
await page.screenshot({ path: join(SHOT_DIR, 'plugin-params.png') });
const slider = page.locator('.popover .pp-row input[type="range"]').first();
await slider.focus();
const plugNodeRes = await page.evaluate(async () => {
  const snap = await (await fetch('/api/profiles')).json();
  const p = snap.data.profiles.find((x) => x.nodes.some((n) => n.kind === 'plugin'));
  return p.nodes.filter((n) => n.kind === 'plugin').map((n) => ({ id: n.id, params: n.params.pluginParams }));
});
const targetNode = plugNodeRes[0]; // 参数面板开在 DOM 第一个插件节点（=种子节点）上
const before101 = targetNode.params['101'];
// fill() 对 range 无效：直接设值 + 派发 input（与真实拖拽同一事件路径 → 去抖 PATCH）
await slider.evaluate((el) => {
  el.value = '1.5';
  el.dispatchEvent(new Event('input', { bubbles: true }));
});
await page.waitForTimeout(900); // 去抖 PATCH + SSE
const after101 = await page.evaluate(async (nid) => {
  const snap = await (await fetch('/api/profiles')).json();
  const p = snap.data.profiles.find((x) => x.nodes.some((n) => n.id === nid));
  return p.nodes.find((n) => n.id === nid).params.pluginParams;
}, targetNode.id);
ok('[插件] 参数滑杆 → PATCH 落库', Number(after101['101']) === 1.5, JSON.stringify({ before: before101, after: after101 }));
await page.keyboard.press('Escape');
await page.waitForTimeout(300);

/* ---- 信号发生器（tone 节点）：内置行上画布 → freq/amp 滑杆 → 播放开关 PATCH 落库 ---- */
await page.click('#topbar-search-input');
await page.waitForTimeout(400);
await page.click('.seg [data-action="add-tab"][data-tab="plugin"]');
await page.waitForTimeout(300);
await page.locator('[data-action="add-plugin"][data-kind="tone"]').click();
await page.waitForTimeout(900);
{
  const toneCard = page.locator('.card.kind-tone');
  ok('[tone] 信号发生器上画布（freq/amp 滑杆 + 双出端口 + 播放钮）',
    (await toneCard.count()) === 1
    && (await toneCard.locator('[data-action="tone-freq"]').count()) === 1
    && (await toneCard.locator('[data-action="tone-amp"]').count()) === 1
    && (await toneCard.locator('.ports.pr-out .port').count()) === 2
    && (await toneCard.locator('[data-action="tone-play"]').count()) === 1);
  await toneCard.locator('[data-action="tone-play"]').click();
  await page.waitForTimeout(800);
  const toneState = await page.evaluate(async () => {
    const snap = await (await fetch('/api/profiles')).json();
    for (const p of snap.data.profiles) {
      const n = p.nodes.find((x) => x.kind === 'tone');
      if (n) return { on: n.params.on, freq: n.params.freq, amp: n.params.amp };
    }
    return null;
  });
  ok('[tone] 播放开关 PATCH 落库（on=true，freq/amp 默认 440/0.85）',
    !!toneState && toneState.on === true && toneState.freq === 440 && toneState.amp === 0.85, JSON.stringify(toneState));
  // 连线流动（computeLive 源节点分支）：tone 播放中其连线应实线（此前 player/seq 缺分支恒虚线）。
  // tone 刚添加未接线 → 先接一个输出/声卡端点再断言。
  {
    const toneWired = await page.evaluate(async () => {
      const snap = await (await fetch('/api/profiles')).json();
      for (const p of snap.data.profiles) {
        const tone = p.nodes.find((x) => x.kind === 'tone');
        if (!tone) continue;
        const sink = p.nodes.find((x) => x.type === 'output' || x.type === 'soundcard' || x.kind === 'recorder');
        if (!sink) return 'no-sink';
        const r = await fetch(`/api/profiles/${p.id}/edges`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ from: { node: tone.id, ch: 0 }, to: { node: sink.id, ch: 0 } }) });
        return r.ok ? 'wired' : 'post-failed';
      }
      return 'no-tone';
    });
    await page.waitForTimeout(700);
    const toneWire = await page.evaluate(() => {
      const toneNode = document.querySelector('.card.kind-tone')?.dataset.node;
      const g = [...document.querySelectorAll('#flow-svg > g')].find((x) => x.dataset.from === toneNode);
      return g ? getComputedStyle(g.querySelector('.flow-path')).strokeDasharray : 'no-wire';
    });
    ok('[tone] 播放中连线实线（computeLive 源节点分支）', toneWired === 'wired' && toneWire === 'none', `${toneWired}/${toneWire}`);
  }
  // 数值精确输入：点 .fr-val 键入 1000 → 落库精确 1000（对数刻度步进不得吃掉精度）
  {
    await page.locator('.card.kind-tone .fr-val').click();
    await page.waitForTimeout(300);
    const ed = page.locator('.card.kind-tone input.val-input');
    await ed.fill('1000');
    await ed.press('Enter');
    await page.waitForTimeout(800);
    const freqState = await page.evaluate(async () => {
      const snap = await (await fetch('/api/profiles')).json();
      for (const p of snap.data.profiles) {
        const n = p.nodes.find((x) => x.kind === 'tone');
        if (n) return n.params.freq;
      }
      return null;
    });
    ok('[tone] 键入精确频率落库（1000 不被刻度量化成 998）', freqState === 1000, String(freqState));
  }
  await page.screenshot({ path: join(SHOT_DIR, 'tone-node.png') });
  await toneCard.locator('[data-action="tone-play"]').click(); // 还原（off）
  await page.waitForTimeout(600);
  // 自清理：删除本块添加的 tone（节点随边删除）—— 残留会让后续「虚线仅限无数据配置」断言误报
  await page.evaluate(async () => {
    const snap = await (await fetch('/api/profiles')).json();
    for (const p of snap.data.profiles) {
      for (const n of p.nodes.filter((x) => x.kind === 'tone' && x.params?.origin === 'manual')) {
        await fetch(`/api/profiles/${p.id}/nodes/${n.id}`, { method: 'DELETE' }).catch(() => {});
      }
    }
  });
  await page.waitForTimeout(600);
}

/* 应用 tab：系统声音捕获入口已移除；未运行应用可从文件系统添加 */
/* （参数面板占用了唯一弹层位——Escape 后重开添加弹层再切 tab） */
await page.click('#topbar-search-input');
await page.waitForTimeout(400);
await page.click('.seg [data-action="add-tab"][data-tab="app"]');
await page.waitForTimeout(400);
const bodyText = await page.locator('.popover').innerText();
ok('[弹层·应用] 无系统声音捕获入口', !/system audio|系统声音/i.test(bodyText), bodyText.slice(0, 60).replace(/\n/g, ' '));
ok('[弹层·应用] 有未运行应用入口', /not running/i.test(bodyText));
await page.screenshot({ path: join(SHOT_DIR, 'add-app-tab-en-light.png') });
// 文件选择：拦截 /api/apps/pick（headless 无法弹真对话框），返回固定应用
await page.route('**/api/apps/pick', async (route) => {
  await route.fulfill({ json: { ok: true, data: { name: 'PickedApp', path: '/Applications/PickedApp.app' } } });
});
const nodesBefore = await page.locator('.card, .pnode').count();
await page.click('[data-action="app-pick"]');
await page.waitForTimeout(1200);
const nodesAfter = await page.locator('.card, .pnode').count();
const addedCard = await page.locator('.card.kind-application:has-text("PickedApp")').count();
ok('[弹层·应用] 文件选择添加未运行应用上画布', nodesAfter === nodesBefore + 1 && addedCard >= 1, `${nodesBefore}->${nodesAfter}`);
await page.unroute('**/api/apps/pick');

/* ---- 虚拟声卡（soundcard 合一节点）：设备 tab 创建表单 → 上画布 → 双侧端口 → 通道数切换 ---- */
await page.keyboard.press('Escape');
await page.waitForTimeout(300);
await page.click('#topbar-search-input');
await page.waitForTimeout(400);
await page.click('.seg [data-action="add-tab"][data-tab="device"]');
await page.waitForTimeout(400);
/* 本轮打磨：设备 tab 只列物理设备（输出/输入分组头），新建虚拟声卡不再以设备行混入 */
ok('[设备 tab] 输出/输入分组头', (await page.locator('.pop-body .pop-group').count()) === 2
  && /(output devices|输出设备)/i.test(await page.locator('.pop-body .pop-group').first().innerText())
  && /(input devices|输入设备)/i.test(await page.locator('.pop-body .pop-group').nth(1).innerText()));
ok('[设备 tab] 无「新建虚拟声卡」设备行', (await page.locator('.pop-item').filter({ hasText: /New sonicanvas virtual device|新建 sonicanvas 虚拟声卡/ }).count()) === 0);
ok('[设备 tab] 底部指路条（驱动在）', (await page.locator('.pop-foot-hint').count()) === 1);
await page.click('.pop-foot-hint'); // 指路条 → 切到虚拟声卡 tab
await page.waitForTimeout(400);
ok('[设备 tab] 指路条切到虚拟声卡 tab', (await page.locator('.seg [data-action="add-tab"][data-tab="vcard"].active').count()) === 1);
await page.waitForTimeout(200);
ok('[声卡] 独立 tab：创建表单（fake 驱动在）', (await page.locator('.vd-form').count()) === 1);
ok('[声卡] 已有卡单行（soundcard 形态，不拆两行）', (await page.locator('[data-action="add-card"]').count()) >= 1,
  (await page.locator('[data-action="add-card"] .pi-name').allTextContents()).join(','));
// 管理卡行内删除钮（创建/删除对称）；非托管卡（BlackHole 等）不可删
ok('[声卡] 管理卡行内删除钮', (await page.locator('[data-action="vdev-del-row"]').count()) >= 1,
  `rows=${await page.locator('[data-action="vdev-del-row"]').count()}`);
{
  const nonManaged = await page.$$eval('[data-action="add-card"], [data-action="pin-row"]', (els) =>
    els.filter((e) => !e.querySelector('.pi-extra')).map((e) => e.querySelector('.pi-name')?.textContent?.trim()));
  ok('[声卡] 非托管卡无删除钮', nonManaged.length > 0, nonManaged.slice(0, 3).join(','));
}
await page.screenshot({ path: join(SHOT_DIR, 'add-vdevices-en-light.png') });
/* 自动命名：表单预填建议名；清空直接创建 → 用建议名（不再报错打断） */
const suggestedName = await page.inputValue('.vd-name');
ok('[声卡] 创建表单预填自动名', !!suggestedName && suggestedName.trim().length > 0, suggestedName);
await page.locator('.vd-name').fill('');
await page.locator('[data-action="vdev-create"]').click();
await page.waitForTimeout(1500);
const autoCard = page.locator(`.card.kind-soundcard`).filter({ hasText: suggestedName });
ok('[声卡] 清空名称 → 自动命名创建成功', (await autoCard.count()) === 1, suggestedName);
await page.evaluate(async (name) => {
  const r = await (await fetch('/api/vdevices')).json();
  const hit = (r.data.devices || []).find((d) => d.name === name);
  if (hit) await fetch(`/api/vdevices/${encodeURIComponent(hit.uid)}`, { method: 'DELETE' });
}, suggestedName);
await page.waitForTimeout(900);
ok('[声卡] 自动命名卡清理', (await autoCard.count()) === 0);
await page.click('#topbar-search-input');
await page.waitForTimeout(400);
await page.click('.seg [data-action="add-tab"][data-tab="vcard"]');
await page.waitForTimeout(400);
await page.locator('.vd-name').fill('GUI Test Card');
await page.locator('.vd-ch').selectOption('4');
await page.locator('[data-action="vdev-create"]').click();
await page.waitForTimeout(1500); // 驱动建卡 → devices.changed → SSE → 创建接口自动上画布
const scCount = await page.locator('.card.kind-soundcard').count();
const guiCard = page.locator('.card.kind-soundcard:has-text("GUI Test Card")');
ok('[声卡] 创建后合一节点自动上画布', scCount >= 1 && (await guiCard.count()) === 1, `cards=${scCount}`);
ok('[声卡] 双侧端口（入=播放 / 出=采集）',
  (await guiCard.locator('.ports.pr-in .port').count()) === 4 && (await guiCard.locator('.ports.pr-out .port').count()) === 4,
  `in=${await guiCard.locator('.ports.pr-in .port').count()} out=${await guiCard.locator('.ports.pr-out .port').count()}`);
ok('[声卡] 通道数控件 + 双侧电平条',
  (await guiCard.locator('select[data-action="vdev-ch"]').count()) === 1
  && (await guiCard.locator('.sc-meter').count()) === 2);
await page.screenshot({ path: join(SHOT_DIR, 'soundcard-node.png') });
// 通道数切换：节点 select → PATCH /api/vdevices → 节点端口同步（8）
await guiCard.locator('select[data-action="vdev-ch"]').selectOption('8');
await page.waitForTimeout(1200);
const scNodeAfter = await page.evaluate(async () => {
  const snap = await (await fetch('/api/profiles')).json();
  for (const p of snap.data.profiles) {
    const n = p.nodes.find((x) => x.kind === 'soundcard' && /GUI Test Card/.test(x.ref?.name || ''));
    if (n) return { channels: n.channels, inChannels: n.inChannels };
  }
  return null;
});
ok('[声卡] 通道数切换 → 节点端口同步', scNodeAfter && scNodeAfter.channels === 8 && scNodeAfter.inChannels === 8, JSON.stringify(scNodeAfter));
// 紧凑端口网格（>8 通道）：16 通道 → .ports.compact 4 列圆点（64 通道不再撑出巨型卡片）
await guiCard.locator('select[data-action="vdev-ch"]').selectOption('16');
await page.waitForTimeout(1200);
const compactInfo = await guiCard.evaluate((el) => {
  const inP = el.querySelector('.ports.pr-in');
  return { compact: inP?.classList.contains('compact'), n: inP?.querySelectorAll('.port').length };
});
ok('[声卡] >8 通道端口紧凑网格（16 圆点全渲染）', compactInfo.compact === true && compactInfo.n === 16, JSON.stringify(compactInfo));
await page.screenshot({ path: join(SHOT_DIR, 'soundcard-compact-ports.png') });
await guiCard.locator('select[data-action="vdev-ch"]').selectOption('8'); // 还原，后续用例不受影响
await page.waitForTimeout(900);
// 清理：API 删除虚拟声卡 → 画布节点一并移除
const deleted = await page.evaluate(async () => {
  const r = await (await fetch('/api/vdevices')).json();
  const hit = (r.data.devices || []).find((d) => d.name === 'GUI Test Card');
  if (!hit) return false;
  const del = await (await fetch(`/api/vdevices/${encodeURIComponent(hit.uid)}`, { method: 'DELETE' })).json();
  return !!del.ok;
});
await page.waitForTimeout(900);
ok('[声卡] 删除虚拟声卡 → 节点移除', deleted && (await page.locator('.card.kind-soundcard:has-text("GUI Test Card")').count()) === 0, `deleted=${deleted}`);

/* ---- 静音行为统一：节点静音后卡片不变灰、有流连线保持实线、静音同色变浅 ---- */
await openWith({ lang: 'zh', theme: 'dark' });
await page.click('.pnode .mute-btn >> nth=0'); // 滤波器节点静音
await page.waitForTimeout(700);
const mutedOp = await page.$eval('.pnode.muted', (el) => getComputedStyle(el).opacity);
ok('[交互] 静音后节点不变灰', mutedOp === '1', mutedOp);
const dashedInfo = await page.$$eval('.flow-g', (gs) => gs.map((g) => ({ from: g.dataset.from, dash: getComputedStyle(g.querySelector('.flow-path')).strokeDasharray })));
const badDashed = dashedInfo.filter((d) => d.dash !== 'none' && d.from !== seedIdleAppId);
ok('[交互] 静音后有流连线仍实线（虚线仅限无数据配置）', badDashed.length === 0, JSON.stringify(badDashed));
const grayLines = await page.locator('.flow-g.line-muted').count();
ok('[交互] 源静音的连线变浅（line-muted）', grayLines >= 1, String(grayLines));
const fadedOp = await page.$eval('.flow-g.line-muted .flow-path', (el) => getComputedStyle(el).opacity);
ok('[交互] 静音连线同色变浅（opacity<1）', parseFloat(fadedOp) < 0.7, fadedOp);
await page.click('.pnode .mute-btn >> nth=0'); // 还原
await page.waitForTimeout(400);

/* 未播放应用的连线：正常颜色虚线（连接配置）；mute 后同色变浅 */
const idlePath = page.locator(`.flow-g[data-from="${seedIdleAppId}"] .flow-path`);
const idleInfo = await idlePath.evaluate((el) => ({ dash: getComputedStyle(el).strokeDasharray, stroke: getComputedStyle(el).stroke, op: getComputedStyle(el).opacity }));
ok('[交互] 未播放应用连线 = 正常颜色虚线', idleInfo.dash !== 'none' && idleInfo.stroke === 'rgb(61, 220, 132)' && idleInfo.op === '1', JSON.stringify(idleInfo));
await page.evaluate(([pid, nid]) => fetch(`/api/profiles/${pid}/nodes/${nid}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ muted: true }) }), [seedDemoProfileId, seedIdleAppId]);
await page.waitForTimeout(900); // SSE 重渲染
const idleMuted = await page.locator(`.flow-g[data-from="${seedIdleAppId}"]`).evaluate((el) => el.classList.contains('line-muted'));
const idleOp2 = await idlePath.evaluate((el) => getComputedStyle(el).opacity);
ok('[交互] 未播放应用 mute 后虚线变浅', idleMuted && parseFloat(idleOp2) < 0.7, `${idleMuted} ${idleOp2}`);

/* ---- F 专注模式：chrome 隐藏/恢复 + 提示胶囊 ---- */
{
  await openWith({ lang: 'zh', theme: 'dark' });
  await page.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', bubbles: true })));
  await page.waitForTimeout(400);
  ok('[focus] F 进入专注模式（chrome 隐藏 + 提示胶囊）', (await page.evaluate(() => document.body.classList.contains('focus-mode')))
    && (await page.evaluate(() => getComputedStyle(document.getElementById('topbar')).display)) === 'none'
    && (await page.locator('#focus-hint').count()) === 1);
  await page.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', bubbles: true })));
  await page.waitForTimeout(400);
  ok('[focus] 再按 F 恢复（chrome 回归、胶囊移除）', (await page.evaluate(() => !document.body.classList.contains('focus-mode')))
    && (await page.evaluate(() => getComputedStyle(document.getElementById('topbar')).display)) !== 'none'
    && (await page.locator('#focus-hint').count()) === 0);
}

/* ---- ⌘K 命令面板：打开 → 过滤 → Enter 执行（主题切换闭环） ---- */
{
  await openWith({ lang: 'en', theme: 'light' });
  await page.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true, cancelable: true })));
  await page.waitForTimeout(400);
  ok('[cmdk] ⌘K 打开面板（输入框聚焦）', (await page.locator('.cmdk-input').count()) === 1
    && await page.evaluate(() => document.activeElement?.classList.contains('cmdk-input')));
  await page.locator('.cmdk-input').fill('theme');
  await page.waitForTimeout(300);
  const rowsFiltered = await page.locator('.cmdk-row').allTextContents();
  ok('[cmdk] 过滤（theme → 恰好 3 条主题命令）', rowsFiltered.length === 3, JSON.stringify(rowsFiltered));
  await page.locator('.cmdk-row').first().click(); // Theme: Light
  await page.waitForTimeout(400);
  ok('[cmdk] Enter/点击执行后面板关闭', (await page.locator('.cmdk').count()) === 0);
  // 再开：过滤 dark → Enter → 主题变 dark（执行路径验证）
  await page.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true, cancelable: true })));
  await page.waitForTimeout(300);
  await page.locator('.cmdk-input').fill('dark');
  await page.waitForTimeout(300);
  await page.locator('.cmdk-input').press('Enter');
  await page.waitForTimeout(400);
  const theme = await page.evaluate(() => document.documentElement.dataset.theme);
  ok('[cmdk] 过滤 dark → Enter 执行切主题', theme === 'dark', theme);
  await page.evaluate(() => { /* 还原 light */ });
  await page.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true, cancelable: true })));
  await page.waitForTimeout(300);
  await page.locator('.cmdk-input').fill('light');
  await page.waitForTimeout(300);
  await page.locator('.cmdk-input').press('Enter');
  await page.waitForTimeout(400);
}

/* ---- 节点重命名（双击标题）：改名落库（自定义名存 params.name；头部已有 pin+× 双钮不误触） ---- */
{
  const seed = await page.evaluate(async () => {
    const snap = await (await fetch('/api/profiles')).json();
    const p = snap.data.profiles.find((x) => x.nodes.some((n) => n.kind === 'mixer'));
    return { pid: p.id, name: p.nodes.find((n) => n.kind === 'mixer')?.params?.name };
  });
  const mixerCard = page.locator('.pnode.kind-mixer').first();
  await mixerCard.locator('.node-title').dblclick();
  await page.waitForTimeout(250);
  const inputShown = (await page.locator('.pnode-title-input').count()) === 1;
  const newName = `Mix ${Date.now() % 10000}`;
  await page.locator('.pnode-title-input').fill(newName);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(900);
  const stored = await page.evaluate(async (pid) => {
    const snap = await (await fetch('/api/profiles')).json();
    return snap.data.profiles.find((x) => x.id === pid)?.nodes.find((n) => n.kind === 'mixer')?.params?.name;
  }, seed.pid);
  ok('[重命名] 双击标题改名落库（params.name）', inputShown && stored === newName, `${seed.name} -> ${stored}`);
}

/* ---- 用户流程补覆盖：弹层重命名 + 删除生效中 Profile（确认流；自包含临时 Profile，不碰 Demo）。
 *  全程 DOM 点击驱动：前序用例可能残留打开的浮层，指针点击会被 popover-layer 拦截。 ---- */
{
  const flow = await page.evaluate(async () => {
    const out = {};
    const prev = (await (await fetch('/api/profiles')).json()).data.meta.activeProfileId;
    await fetch('/api/profiles', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'FlowTmp', active: true }) });
    await new Promise((r) => setTimeout(r, 700)); // SSE：胶囊/弹层切到 FlowTmp
    document.querySelector('#profile-select')?.click(); // 打开配置下拉（DOM 点击，不被浮层拦截）
    await new Promise((r) => setTimeout(r, 400));
    const row = [...document.querySelectorAll('.pr-row')].find((r) => r.querySelector('.pr-name')?.textContent === 'FlowTmp');
    if (!row) return { step: 'row', prev, pop: document.querySelector('#popover-layer .popover')?.className, rows: [...document.querySelectorAll('.pr-row .pr-name')].map((x) => x.textContent), html: document.querySelector('#popover-layer .pop-body')?.innerHTML.slice(0, 260) };
    if (!row.querySelector('[data-action="prf-rename"]')) return { step: 'rename-btn', html: row.innerHTML.slice(0, 260), prev };
    row.querySelector('[data-action="prf-rename"]').click();
    await new Promise((r) => setTimeout(r, 250));
    const input = document.querySelector('#popover-layer .pr-name-input');
    if (!input) return { step: 'input', prev, html: document.querySelector('#popover-layer .pop-body')?.innerHTML.slice(0, 260) };
    input.value = 'Renamed Profile';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await new Promise((r) => setTimeout(r, 900));
    const snap1 = await (await fetch('/api/profiles')).json();
    out.renamed = snap1.data.profiles.some((x) => x.name === 'Renamed Profile');
    const row2 = [...document.querySelectorAll('.pr-row')].find((r) => r.querySelector('.pr-name')?.textContent === 'Renamed Profile');
    const delBtn = row2?.querySelector('[data-action="delete-profile"]');
    if (!delBtn) return { step: 'del-btn', rows: [...document.querySelectorAll('.pr-row .pr-name')].map((x) => x.textContent), prev };
    delBtn.click();
    await new Promise((r) => setTimeout(r, 300));
    out.modal = !!document.querySelector('#modal-layer .modal');
    document.querySelector('#modal-layer [data-m="ok"]')?.click();
    await new Promise((r) => setTimeout(r, 900));
    const snap2 = await (await fetch('/api/profiles')).json();
    out.deleted = !snap2.data.profiles.some((x) => x.name === 'Renamed Profile');
    if (prev) await fetch(`/api/profiles/${prev}/activate`, { method: 'POST' });
    document.body.click(); // 关闭配置弹层（不关会拦截后续所有指针点击）
    return out;
  });
  ok('[配置] 弹层重命名落库', flow.renamed === true, JSON.stringify(flow));
  ok('[配置] 删除确认弹窗 + 生效 Profile 删除', flow.modal === true && flow.deleted === true, JSON.stringify(flow));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(700); // 激活还原 + 弹层关闭后的 SSE 重渲染
}

/* ---- 删除守卫：默认（allowDeleteActive=false）删除使用中节点 → 错误 toast + 节点保留 ---- */
{
  await page.evaluate(() => fetch('/api/preferences', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ allowDeleteActive: false }),
  }));
  await page.waitForTimeout(600);
  const recCard = page.locator('.card.kind-application:has(.rec-badge)');
  if ((await recCard.count()) === 0) { ok('[守卫] 默认拒绝删除使用中应用（错误 toast + 节点保留）', false, '无录音中应用卡'); }
  else {
  const before = await page.locator('.card.kind-application').count();
  await recCard.first().locator('.nh-close').click();
  await page.waitForTimeout(700);
  const after = await page.locator('.card.kind-application').count();
  const errToast = await page.locator('.toast.err').count();
  ok('[守卫] 默认拒绝删除使用中应用（错误 toast + 节点保留）', before >= 1 && after === before && errToast >= 1,
    `nodes=${before}->${after} toast=${errToast}`);
  }
  // 恢复：测试骨架依赖可删（后续批删等用例）
  await page.evaluate(() => fetch('/api/preferences', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ allowDeleteActive: true }),
  }));
  await page.waitForTimeout(500);
}

/* ---- 原有：静音按钮切换 ---- */
await page.click('.card .mute-btn >> nth=0');
await page.waitForTimeout(600);
ok('[交互] 静音切换', (await page.locator('.vol-row .mute-btn.toggled').count()) >= 1);
const devMutedLines = await page.locator('.flow-g.line-muted').count();
ok('[交互] 设备系统静音 → 连线变浅', devMutedLines >= 1, String(devMutedLines));
await page.click('.vol-row .mute-btn.toggled >> nth=0');
await page.waitForTimeout(400);

/* ---- 画布占位与多选：新增不重叠 / 拖放挤开 / 框选批删 ---- */
await openWith({ lang: 'zh', theme: 'dark' });
const cvOverlaps = () => page.$$eval('.card, .pnode', (els) => {
  const rs = els.map((el) => { const r = el.getBoundingClientRect(); return { id: el.dataset.node, x: r.left, y: r.top, w: r.width, h: r.height }; });
  const bad = [];
  for (let i = 0; i < rs.length; i++) for (let j = i + 1; j < rs.length; j++) {
    const a = rs[i], b = rs[j];
    if (a.x < b.x + b.w - 6 && b.x < a.x + a.w - 6 && a.y < b.y + b.h - 6 && b.y < a.y + a.h - 6) bad.push([a.id, b.id]);
  }
  return bad;
});
// 连加两个同类插件（默认落点相同）→ 第二个应被放到空位
for (let k = 0; k < 2; k++) {
  await page.click('#topbar-search-input');
  await page.waitForTimeout(400);
  await page.click('.seg [data-action="add-tab"][data-tab="plugin"]');
  await page.waitForTimeout(250);
  await page.locator('.pop-item').first().click();
  await page.waitForTimeout(900);
}
ok('[占位] 新增节点不重叠', (await cvOverlaps()).length === 0, JSON.stringify(await cvOverlaps()));

// 拖一个节点压到另一个节点上 → 被压节点被挤开且无重叠
const cvDomOrder = await page.$$eval('.card, .pnode', (els) => els.map((el) => el.dataset.node)); // DOM 序（前两个会被下面框选批删，不能动）
const cvBefore = await page.$$eval('.card, .pnode', (els) => els
  .map((el) => ({ id: el.dataset.node, x: parseFloat(el.style.left) || 0, y: parseFloat(el.style.top) || 0 }))
  .sort((a, b) => a.x - b.x));
const dragNode = async (id, tx, ty) => {
  const bb = await page.locator(`[data-node="${id}"] .node-head`).boundingBox();
  await page.mouse.move(bb.x + bb.width * 0.5, bb.y + bb.height * 0.5);
  await page.mouse.down();
  await page.mouse.move(bb.x + bb.width * 0.5 + (tx), bb.y + bb.height * 0.5 + (ty), { steps: 10 });
  await page.mouse.up();
  await page.waitForTimeout(700);
};
// 拖拽源必须从头部的非按钮区域起拖（应用自动节点头部有「原输出」等按钮，落在按钮上 = 点击而非拖拽，
// 画布布局随 placeVisible 的视口落点非确定 —— 既有抖动）；且 a0/b0 避开 DOM 序前两个节点
//（它们随后被框选批删用例按位置取框，移动会改变框选范围 → 级联假失败）
await page.evaluate(() => { document.querySelector('#canvas-scroll').scrollTop = 0; }); // 拖拽目标回视口
await page.waitForTimeout(200);
const cands = cvBefore.filter((n) => !cvDomOrder.slice(0, 2).includes(n.id));
const draggables = await page.evaluate((ids) => ids.filter((id) => {
  const el = document.querySelector(`[data-node="${id}"] .node-head`);
  if (!el) return false;
  const r = el.getBoundingClientRect();
  if (r.top < 0 || r.bottom > innerHeight) return false;
  const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
  return !!hit && !hit.closest('button') && !!hit.closest(`[data-node="${id}"]`);
}), cands.map((n) => n.id));
const a0 = cands.find((n) => n.id === draggables[0]);
const b0 = cands.find((n) => n.id !== a0.id);
await dragNode(a0.id, b0.x - a0.x + 20, b0.y - a0.y + 20);
const cvAfter1 = await page.$$eval('.card, .pnode', (els) => els.map((el) => ({ id: el.dataset.node, x: parseFloat(el.style.left) || 0, y: parseFloat(el.style.top) || 0 })));
const bAfter = cvAfter1.find((n) => n.id === b0.id);
ok('[挤开] 被压节点被推开', bAfter.x !== b0.x || bAfter.y !== b0.y, `(${b0.x},${b0.y})->(${bAfter.x},${bAfter.y})`);
ok('[挤开] 推开后仍无重叠', (await cvOverlaps()).length === 0, JSON.stringify(await cvOverlaps()));

// 框选多个节点 → Delete 批删
const cvGroup = await page.$$eval('.card, .pnode', (els) => {
  const rs = els.map((el) => { const r = el.getBoundingClientRect(); return { id: el.dataset.node, x0: r.left, y0: r.top, x1: r.right, y1: r.bottom }; });
  const two = rs.slice(0, 2);
  const u = two.reduce((acc, r) => ({
    x0: Math.min(acc.x0, r.x0), y0: Math.min(acc.y0, r.y0), x1: Math.max(acc.x1, r.x1), y1: Math.max(acc.y1, r.y1),
  }), { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity });
  return u;
});
// 框选起点钳制进画布可视区：上一步拖拽的边缘自动滚动有惯性，scrollTop 可能尚未归零
//（实测漂移 26~78px），未钳制时起点会落进顶栏 → 框选从未开始（级联假失败）
const cvRect = await page.$eval('#canvas-scroll', (el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y }; });
const mqX0 = Math.max(cvGroup.x0 - 15, cvRect.x + 24);
const mqY0 = Math.max(cvGroup.y0 - 15, cvRect.y + 24);
await page.mouse.move(mqX0, mqY0);
await page.mouse.down();
await page.mouse.move(cvGroup.x1 + 15, cvGroup.y1 + 15, { steps: 8 });
await page.mouse.up();
await page.waitForTimeout(500);
const selCount = await page.locator('.card.selected, .pnode.selected').count();
ok('[框选] 多选节点', selCount >= 2, String(selCount));
const cvTotalBefore = await page.locator('.card, .pnode').count();
await page.keyboard.press('Delete');
await page.waitForTimeout(1200);
const cvTotalAfter = await page.locator('.card, .pnode').count();
ok('[框选] Delete 批删', cvTotalAfter === cvTotalBefore - selCount, `${cvTotalBefore}->${cvTotalAfter}`);
// 撤销/重做：批删（600ms 合并）= 一步；⌘Z 整批恢复、⇧⌘Z 重做回删（净状态不变不污染后续用例）
await page.keyboard.press('Meta+z');
await page.waitForTimeout(900);
const cvUndone = await page.locator('.card, .pnode').count();
ok('[撤销] ⌘Z 批删整批恢复（一步）', cvUndone === cvTotalBefore, `${cvTotalAfter}->${cvUndone}`);
await page.keyboard.press('Meta+Shift+z');
await page.waitForTimeout(900);
const cvRedone = await page.locator('.card, .pnode').count();
ok('[撤销] ⇧⌘Z 重做回删', cvRedone === cvTotalAfter, String(cvRedone));

// 键盘补齐：方向键微移 / ⌘D 复制 / ⌘F 搜索定位
{
  const first = page.locator('.pnode, .card').first();
  await first.locator('.node-head').click();
  await page.waitForTimeout(250);
  const before = await first.evaluate((el) => ({ x: parseFloat(el.style.left), y: parseFloat(el.style.top) }));
  await page.keyboard.press('Shift+ArrowRight');
  await page.keyboard.press('ArrowDown');
  await page.waitForTimeout(600);
  const after = await first.evaluate((el) => ({ x: parseFloat(el.style.left), y: parseFloat(el.style.top) }));
  ok('[键盘] 方向键微移选中节点（Shift=10px / 普通=1px）',
    after.x - before.x === 10 && after.y - before.y === 1, `d=(${after.x - before.x},${after.y - before.y})`);
  const procBefore = await page.locator('.pnode').count();
  await page.keyboard.press('Meta+d');
  await page.waitForTimeout(900);
  const procAfter = await page.locator('.pnode').count();
  ok('[键盘] ⌘D 复制处理器节点（+1 且选中副本）',
    procAfter === procBefore + 1 && (await page.locator('.pnode.selected').count()) === 1, `${procBefore}->${procAfter}`);
  await page.keyboard.press('Meta+z'); // 撤销复制（保持净状态）
  await page.waitForTimeout(800);
  await page.keyboard.press('Escape'); // 清选中
  // ⌘F 搜索定位
  await page.keyboard.press('Meta+f');
  await page.waitForTimeout(300);
  const searchDisplay = await page.evaluate(() => document.getElementById('node-search')?.style.display);
  ok('[搜索] ⌘F 打开搜索面板', searchDisplay === 'block', String(searchDisplay));
  const label = (await page.locator('.pnode .node-title').first().textContent() || '').trim();
  await page.keyboard.type(label.slice(0, 3));
  await page.waitForTimeout(250);
  const rows = await page.locator('.ns-row').count();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(800);
  const selOne = await page.locator('.card.selected, .pnode.selected').count();
  ok('[搜索] 过滤 + Enter 定位并选中', rows >= 1 && selOne === 1, `rows=${rows} sel=${selOne}`);
  await page.keyboard.press('Escape');
}
// Profile 导出/导入入口（胶囊下拉：行内导出钮 + 底部导入）
{
  await page.click('#profile-select');
  await page.waitForTimeout(300);
  ok('[配置] 导出/导入入口（行内导出 + 底部导入）',
    (await page.locator('[data-action="prf-export"]').count()) >= 1
    && (await page.locator('[data-action="prf-import"]').count()) === 1);
  await page.keyboard.press('Escape');
}

// 新建配置（模板 blank）：创建不激活（干净启动页）+ 画布/胶囊跟随；首次建图动作才生效
{
  const prev = await page.evaluate(async () => {
    const d = (await (await fetch('/api/profiles')).json()).data;
    return { active: d.meta.activeProfileId, ids: d.profiles.map((p) => p.id) };
  });
  await page.click('#profile-select');
  await page.waitForTimeout(300);
  await page.click('[data-action="prf-new"]');
  await page.waitForTimeout(300);
  await page.click('.popover [data-action="template"][data-t="blank"]');
  await page.waitForTimeout(900); // POST + SSE 广播 + 重渲染
  const r = await page.evaluate(async (ids) => {
    const d = (await (await fetch('/api/profiles')).json()).data;
    const created = d.profiles.find((p) => !ids.includes(p.id));
    return {
      id: created?.id, name: created?.name,
      active: d.meta.activeProfileId,
      capsuleName: document.querySelector('#profile-select .pc-name')?.innerText || '',
      dotOn: !!document.querySelector('#profile-select .pp-dot.on'),
      emptyHint: !!document.querySelector('.canvas-empty .template-card'),
    };
  }, prev.ids);
  ok('[新建] 创建不自动激活（干净启动页，AutoLife 不铺节点）',
    !!r.id && r.active !== r.id && r.emptyHint, JSON.stringify({ active: r.active, id: r.id, emptyHint: r.emptyHint }));
  ok('[新建] 胶囊跟随新配置（名称跟随；未生效无绿点）', !!r.id && r.capsuleName === r.name && !r.dotOn, `capsule=${r.capsuleName} name=${r.name} dot=${r.dotOn}`);
  // 首次建图动作（一键试听）→ 自动生效
  await page.click('[data-action="demo-listen"]');
  await page.waitForTimeout(900);
  const live = await page.evaluate(async (id) => {
    const d = (await (await fetch('/api/profiles')).json()).data;
    return { active: d.meta.activeProfileId, nodes: d.profiles.find((p) => p.id === id)?.nodes.length ?? 0 };
  }, r.id);
  ok('[新建] 首次建图动作自动生效（试听后 active + 节点落库）',
    live.active === r.id && live.nodes >= 2, JSON.stringify(live));
  await page.evaluate(async ([pid, back]) => {
    await fetch(`/api/profiles/${pid}`, { method: 'DELETE' });
    if (back && back !== pid) await fetch(`/api/profiles/${back}/activate`, { method: 'POST' });
  }, [r.id, prev.active]);
}

/* ---- 连线选中强化 + 新增落在可视区 ---- */
await page.evaluate(() => { document.querySelector('#canvas-scroll').scrollTop = 600; });
await page.waitForTimeout(300);
await page.click('#topbar-search-input');
await page.waitForTimeout(400);
await page.click('.seg [data-action="add-tab"][data-tab="plugin"]');
await page.waitForTimeout(250);
await page.locator('.pop-item').nth(1).click(); // 滤波器（避免与之前添加的混音器同名混淆）
await page.waitForTimeout(900);
const inView = await page.evaluate(() => {
  const sc = document.querySelector('#canvas-scroll');
  const r = sc.getBoundingClientRect();
  const els = [...document.querySelectorAll('.card, .pnode')];
  const el = els[els.length - 1]; // 新增节点在 DOM 末尾
  const b = el.getBoundingClientRect();
  return { inside: b.top >= r.top - 4 && b.bottom <= r.bottom + 4 && b.left >= r.left - 4 && b.right <= r.right + 4, name: el.dataset.node, top: Math.round(b.top), viewTop: Math.round(r.top), viewBottom: Math.round(r.bottom) };
});
ok('[落位] 新增节点出现在当前可视区', inView.inside, JSON.stringify(inView));
// Shift 点线加选 → 选中 = 强调蓝 + 4px（与静音变淡彻底区分；静音+选中保持半透明蓝）
// flow 层随电平推送高频重建，且系统默认流（vsys 红线）可能与用户线交叉压盖（既有抖动，
// 布局随拖拽时序非确定）——先滚入视区，再按当前视口坐标探测「命中自身」的路径点直接点击
const flowHit = page.locator('.flow-g[data-flow-type="user"] .flow-hit').first();
await flowHit.scrollIntoViewIfNeeded();
await page.keyboard.down('Shift');
for (let attempt = 0; attempt < 6; attempt++) {
  if (await page.$('.flow-g.selected')) break;
  const pt = await flowHit.evaluate((el) => {
    const ctm = el.getScreenCTM();
    const L = el.getTotalLength();
    for (const f of [0.5, 0.3, 0.7, 0.15, 0.85]) {
      const p = el.getPointAtLength(L * f).matrixTransform(ctm);
      const hit = document.elementFromPoint(p.x, p.y);
      if (hit === el || el.contains(hit)) return { x: p.x, y: p.y };
    }
    return null;
  }).catch(() => null);
  if (pt) await page.mouse.click(pt.x, pt.y);
  await page.waitForTimeout(300);
}
await page.keyboard.up('Shift');
await page.waitForTimeout(300);
const selInfo = await page.$eval('.flow-g.selected', (g) => {
  const el = g.querySelector('.flow-path');
  const cs = getComputedStyle(el);
  return { w: cs.strokeWidth, stroke: cs.stroke, op: cs.opacity, mutedSel: g.classList.contains('line-muted') };
});
ok('[选中] 连线选中加粗明显', parseFloat(selInfo.w) >= 4, selInfo.w);
ok('[选中] 选中线变强调色（与普通绿线一眼区分）', ['rgb(255, 171, 64)', 'rgb(199, 119, 0)'].includes(selInfo.stroke), selInfo.stroke);
ok('[选中] 静音+选中保持半透明（两个状态同时可读）', selInfo.mutedSel ? parseFloat(selInfo.op) < 1 : true, JSON.stringify(selInfo));
await page.keyboard.press('Escape');

/* ---- v10.5：录音机「最近录音」弹层（recordings 目录列表 + Finder 定位入口） ---- */
{
  // 密闭环境无历史录音：验证 API 与弹层（空态）；越界 reveal 必须被拒
  const files = await page.evaluate(async () => {
    const r = await fetch('/api/record/files');
    const j = await r.json();
    return j.data;
  });
  ok('[录音] 最近录音 API 可用（数组）', Array.isArray(files), `${files.length} 条`);
  await page.click('.pnode.kind-recorder [data-action=rec-files]');
  await page.waitForTimeout(600);
  const recItems = await page.$$eval('.popover .pop-item, .popover .pop-empty', els => els.length);
  ok('[录音] 弹层渲染（空态或列表）', recItems >= 1, `${recItems} 行`);
  await page.keyboard.press('Escape');
  // 越界 reveal 被拒
  const bad = await page.evaluate(async () => {
    const r = await fetch('/api/record/reveal', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ file: '/etc/passwd' }) });
    return r.status;
  });
  ok('[录音] 路径穿越被拒（400）', bad === 400, String(bad));
}

/* ---- v10.6：画布缩放（控件 + 拖拽跟手 + 重置） ---- */
{
  ok('[缩放] ⋮ 菜单入口存在', !!(await page.$('#topbar-menu-btn')));
  await menuClick('#menu-zoom-in');
  await page.waitForTimeout(300);
  let zl = (await page.textContent('#menu-zoom-level')).trim();
  let tf = await page.$eval('#field', el => el.style.transform);
  ok('[缩放] 放大到 110%', zl === '110%' && tf === 'scale(1.1)', `${zl} ${tf}`);
  // 70% 下拖拽：内容位移 = 视口位移 / 0.7。长流程会把节点推到画布深处（此前的
  // 「回滚顶部」假设目标卡在顶端已被挤开用例污染）—— 改为把目标卡滚入视口再拖，
  // 渲染竞态（renderMain 重建清掉滚动位置）用有界重试兜住。
  await menuClick('#menu-zoom-out'); await menuClick('#menu-zoom-out'); await menuClick('#menu-zoom-out');
  await page.waitForTimeout(300);
  await page.keyboard.press('Escape'); // 清掉长流程可能残留的选中/弹层状态
  await page.waitForTimeout(150);
  let dX = 0, dY = 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    const card = page.locator('.card, .pnode').first();
    await card.scrollIntoViewIfNeeded();
    await page.waitForTimeout(120);
    const box0 = await card.boundingBox();
    const hit = await page.evaluate(({ x, y }) => {
      const el = document.elementFromPoint(x, y);
      return el ? !!el.closest('[data-drag]') : false;
    }, { x: box0.x + 40, y: box0.y + 10 });
    if (!hit) continue; // 渲染竞态：滚动被重建清掉 → 重滚
    const before = await card.evaluate(el => ({ l: parseFloat(el.style.left), t: parseFloat(el.style.top) }));
    await page.mouse.move(box0.x + 40, box0.y + 10);
    await page.mouse.down();
    await page.mouse.move(box0.x + 110, box0.y + 45, { steps: 6 }); // 视口位移 (70,35)
    await page.mouse.up();
    await page.waitForTimeout(400);
    const after = await card.evaluate(el => ({ l: parseFloat(el.style.left), t: parseFloat(el.style.top) }));
    dX = after.l - before.l; dY = after.t - before.t;
    if (dX !== 0 || dY !== 0) break; // 拖拽已生效（值是否精确=zoom 由下方断言判）
  }
  ok('[缩放] 拖拽跟手（内容位移=视口/zoom）', Math.abs(dX - 100) < 14 && Math.abs(dY - 50) < 14, `dx=${dX.toFixed(0)}(≈100) dy=${dY.toFixed(0)}(≈50)`);
  await menuClick('#menu-zoom-level'); // 重置
  await page.waitForTimeout(300);
  tf = await page.$eval('#field', el => el.style.transform);
  zl = (await page.textContent('#menu-zoom-level')).trim();
  ok('[缩放] 重置 100%', zl === '100%' && tf === '', `${zl} '${tf}'`);
  // audit F1 回归：#field 必须 transform-origin: 0 0。默认的 50% 50% 会让缩放从
  // 视口中心发生 —— 放大后左上角内容被推到负坐标（scrollLeft 不能为负）永久不可达。
  // 断言：a) transform-origin 落在左上角；b) 放大到 160% 后，滚动到 (0,0) 时
  // 内容坐标 (0,0) 附近的点渲染在滚动容器原点（不在视口外）。
  {
    const origin = await page.$eval('#field', (el) => getComputedStyle(el).transformOrigin);
    ok('[缩放] transform-origin 在左上角', /^0px 0px/.test(origin), origin);
    for (let i = 0; i < 6; i++) await menuClick('#menu-zoom-in'); // 100% → 160%
    await page.waitForTimeout(300);
    const reach = await page.evaluate(() => {
      const sc = document.querySelector('#canvas-scroll');
      const field = document.querySelector('#field');
      sc.scrollLeft = 0; sc.scrollTop = 0;
      const sr = sc.getBoundingClientRect();
      const fr = field.getBoundingClientRect();
      // 原点在 0,0 时：scroll(0,0) 下 field 左上角与滚动容器左上角重合（≈0 偏差）；
      // 原点在中心时：field 左上角被推到容器外左上方（明显为负）
      return { dx: fr.left - sr.left, dy: fr.top - sr.top };
    });
    ok('[缩放] 放大后左上角内容仍可滚动到达', Math.abs(reach.dx) < 2 && Math.abs(reach.dy) < 2,
      `dx=${reach.dx.toFixed(1)} dy=${reach.dy.toFixed(1)}（原点错在中心时为大负值）`);
    await menuClick('#menu-zoom-level'); // 复位 100%
    await page.waitForTimeout(200);
  }
  await page.keyboard.press('Escape'); // 缩放行设计为不关菜单 —— 显式关掉，别挡住后续点击
  await page.waitForTimeout(200);

// v4 批：undo/redo 按钮（左下工具条）+ 胶囊同步点 + 色弱冗余编码（系统流恒粗 1px 圆头）
ok('[编辑] 撤销/重做按钮', (await page.locator('#undo-btn').count()) === 1 && (await page.locator('#redo-btn').count()) === 1);
ok('[编辑] 编辑簇在顶栏（缩放已入 ⋮ 菜单）', (await page.locator('#topbar #edit-widget #undo-btn').count()) === 1
  && (await page.locator('#topbar-menu-btn').count()) === 1, '编辑簇或 ⋮ 缺失则失败');
// 撤销栈深驱动置灰：前面用例已经过 route 级增删（app-pick 等入栈）→ undo 应亮起
ok('[编辑] 有操作后 undo 可用（未置灰）', await page.evaluate(() =>
  document.getElementById('undo-btn')?.disabled === false));
ok('[编辑] Profile 胶囊内同步状态点', (await page.locator('#profile-capsule .sync-dot').count()) === 1);
{
  const widths = await page.$$eval('.flow-path', (els) => els.slice(0, 40).map((el) => {
    const cs = getComputedStyle(el);
    const cls = el.getAttribute('class') || '';
    return { sys: /flow-(vsys|live)/.test(cls), w: parseFloat(cs.strokeWidth), cap: cs.strokeLinecap };
  }));
  const sys = widths.filter((x) => x.sys);
  const user = widths.filter((x) => !x.sys);
  {
    // 端口合并：播放中的应用卡 = 单一出端口列 + 系统流红环徽标；data-origport 已消失
    const appCard = page.locator('.card.kind-application').first();
    const merged = {
      sysOn: (await page.locator('.card.kind-application .app-ports.sys-on').count()) >= 1,
      outPorts: await appCard.locator('.ports.pr-out .port').count(),
      origPortGone: (await page.locator('[data-origport]').count()) === 0,
      ring: await page.locator('.card.kind-application .app-ports.sys-on .port .pd').first().evaluate((el) => getComputedStyle(el).boxShadow.includes('240, 78, 94') || getComputedStyle(el).boxShadow.includes('f04e5e') || getComputedStyle(el).boxShadow !== 'none'),
      redFlow: (await page.locator('.flow-g[data-flow-type="vsys"] .flow-path').count()) >= 1,
    };
    ok('[端口合并] 应用节点单一出端口列（红环徽标 + 红线锚定同端口）',
      merged.sysOn && merged.outPorts >= 2 && merged.origPortGone && merged.ring && merged.redFlow, JSON.stringify(merged));
  }
ok('[色弱] 系统流恒粗 1px 且圆头（冗余编码不依赖颜色）',
    sys.length > 0 && user.length > 0 && sys.every((x) => x.w >= 3 && x.cap === 'round') && user.every((x) => x.w < 3),
    `sys=${sys.length}@${sys[0] && sys[0].w}/${sys[0] && sys[0].cap} user=${user.length}@${user[0] && user[0].w}`);
}
// 空画布一键试听：新建空 Profile → 引导按钮 → tone(on)+输出+连线落库
{
  await page.evaluate(async () => {
    await fetch('/api/profiles', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'EmptyDemo' }) });
  });
  await page.click('#profile-select');
  await page.waitForTimeout(300);
  await page.locator('.pr-row', { hasText: 'EmptyDemo' }).click({ force: true }); // 选中即重渲染关弹层，actionability 重试会自我干扰
  await page.waitForTimeout(700);
  const btn = page.locator('[data-action="demo-listen"]');
  ok('[引导] 空画布一键试听按钮', (await btn.count()) === 1);
  ok('[任务] 空画布唯一任务入口（启动页三任务卡）', (await page.locator('.canvas-empty .template-card').count()) === 3
    && (await page.locator('.canvas-empty .ce-task').count()) === 0);
  const appTask = await page.locator('.canvas-empty .template-card[data-t="app"]').innerText();
  ok('[应用路由] 中文任务卡引导选择输出', appTask.includes('路由应用音频') && appTask.includes('虚拟声卡') && !/QQMusic|Chrome|录音/i.test(appTask));
  ok('[图例] 空画布微型连线图例', (await page.locator('.canvas-empty .ce-legend .lg-line').count()) === 2);
  // 帮助面板「连线语言」图例（五维编码显性化）
  await menuClick('#menu-shortcuts');
  await page.waitForTimeout(400);
  ok('[图例] 帮助面板连线语言分组 + 4 条样本', (await page.locator('.modal.shortcuts .sk-group h4', { hasText: /连线语言|Link language/ }).count()) === 1
    && (await page.locator('.modal.shortcuts .lg-line').count()) === 4
    && (await page.locator('.modal.shortcuts .lg-card').count()) === 1);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  // 任务卡 → 建图 + HUD 接管（步骤按图状态自动打勾）
  await page.locator('.canvas-empty .template-card', { hasText: '播客' }).click();
  await page.waitForTimeout(1200);
  await page.waitForSelector('#goal-hud .gh-done', { timeout: 5000 }).catch(() => {});
  const hud = await page.evaluate(async () => {
    const snap = await (await fetch('/api/profiles')).json();
    // 任务卡 = 模板语义：新建独立 Profile（播客图：输入+混音+输出）；
    // 建图即三步全勾 → HUD 直接进完成庆祝态（.gh-done，无步骤行）
    const p = snap.data.profiles.find((x) => x.id === snap.data.meta.activeProfileId); // 播客任务刚激活
    const el = document.getElementById('goal-hud');
    const kinds = new Set((p?.nodes || []).map((n) => n.kind));
    return { nodes: (p?.nodes.length ?? 0) >= 3, hasGraph: kinds.has('mixer') && kinds.has('input') && kinds.has('device'),
      selected: p ? snap.data.meta.activeProfileId === p.id : false,
      hudVisible: !el?.hidden, done: !!el?.querySelector('.gh-done'),
      count: el?.querySelector('.gh-count')?.textContent ?? '' };
  });
  ok('[任务] 任务建图 + HUD 接管（播客：新 Profile 3 节点、生效、三步即成 → 庆祝态）',
    hud.nodes && hud.hasGraph && hud.selected && hud.hudVisible && hud.done && hud.count === '3/3', JSON.stringify(hud));
  // HUD（展开/庆祝态）不遮挡任何节点 —— HUD 停靠画布左旁栏，不占画布坐标域
  const hudOverlap = await page.evaluate(() => {
    const hud = document.getElementById('goal-hud');
    if (!hud || hud.hidden) return false;
    const a = hud.getBoundingClientRect();
    return [...document.querySelectorAll('.card, .pnode')].some((el) => {
      const b = el.getBoundingClientRect();
      return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
    });
  });
  ok('[任务] HUD 不遮挡任何节点（停靠左旁栏，不覆盖画布）', !hudOverlap);
  // AutoLife 左泳道放置原点 (x=36,y=0) 直落节点 —— HUD 悬浮画布时代这里必被盖住（服务端
  // 不知道客户端 HUD），停靠后结构性不遮挡；同时验证停靠不改画布坐标语义
  const laneTop = await page.evaluate(async () => {
    const snap = await (await fetch('/api/profiles')).json();
    const p = snap.data.profiles.find((x) => x.id === snap.data.meta.activeProfileId);
    if (!p) return { err: 'no active profile' };
    const res = await (await fetch(`/api/profiles/${p.id}/nodes`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'mixer', name: 'lane-top', x: 36, y: 0 }),
    })).json();
    const nd = res?.data ?? res;
    await new Promise((r) => setTimeout(r, 500)); // 等 SSE 增量渲染出卡片
    const hud = document.getElementById('goal-hud');
    const a = hud.getBoundingClientRect();
    const hit = [...document.querySelectorAll('.card, .pnode')].find((el) => {
      const b = el.getBoundingClientRect();
      return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
    });
    if (nd?.id) await fetch(`/api/profiles/${p.id}/nodes/${nd.id}`, { method: 'DELETE' });
    return { hit: !!hit };
  });
  ok('[任务] AutoLife 左泳道原点节点(36,0)不被 HUD 遮挡', !laneTop.err && !laneTop.hit, JSON.stringify(laneTop));
  // 折叠交互
  await page.locator('.gh-head').click();
  await page.waitForTimeout(300);
  ok('[任务] HUD 可折叠', (await page.locator('#goal-hud.collapsed').count()) === 1);
  // 全局「不再引导」：HUD 上一键关闭 → HUD 隐藏 + 偏好同步服务端；设置里可恢复
  await page.locator('.gh-head').click(); // 重新展开（foot 在折叠态不可见）
  await page.waitForTimeout(200);
  ok('[任务] 不再引导按钮（庆祝态 foot）', (await page.locator('#goal-hud [data-action="goal-never"]').count()) === 1);
  await page.click('#goal-hud [data-action="goal-never"]');
  await page.waitForTimeout(700);
  ok('[任务] 不再引导 → HUD 隐藏', await page.evaluate(() => document.getElementById('goal-hud')?.hidden === true));
  const ggPref = await page.evaluate(() => fetch('/api/preferences').then((r) => r.json()).then((j) => j.data.goalGuide));
  ok('[任务] goalGuide 偏好已同步服务端（false）', ggPref === false);
  // 恢复开启（设置通用 tab），后续用例与 HUD 相关断言不受影响
  await menuClick('#menu-settings');
  await page.waitForTimeout(400);
  await page.click('.st-row:has([data-set="goalGuide"]) [data-set="goalGuide"]');
  await page.waitForTimeout(600);
  const ggBack = await page.evaluate(() => fetch('/api/preferences').then((r) => r.json()).then((j) => j.data.goalGuide));
  ok('[任务] 设置恢复 goalGuide（true）', ggBack === true);
  ok('[任务] 恢复后 HUD 保持隐藏（无残留任务）', await page.evaluate(() => document.getElementById('goal-hud')?.hidden === true));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  // 清理任务痕迹：删 EmptyDemo 重建（后续 minimap/一键试听断言需要空画布）
  await page.evaluate(async () => {
    const snap = await (await fetch('/api/profiles')).json();
    // 清理：删任务 Profile 与 EmptyDemo（保留 Demo），再重建空 EmptyDemo
    for (const x of snap.data.profiles) {
      if (x.name !== 'Demo' && x.name !== 'EmptyDemo') await fetch(`/api/profiles/${x.id}`, { method: 'DELETE' });
    }
    const ed = snap.data.profiles.find((x) => x.name === 'EmptyDemo');
    if (ed) await fetch(`/api/profiles/${ed.id}`, { method: 'DELETE' });
    await fetch('/api/profiles', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'EmptyDemo' }) });
    const d = snap.data.profiles.find((x) => x.name === 'Demo');
    if (d) await fetch(`/api/profiles/${d.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ active: true }) });
  });
  await page.waitForTimeout(500);
  // 重建后重选 EmptyDemo（删除使选中态弹回 Demo，画布需回到空态供后续断言）
  await page.click('#profile-select');
  await page.waitForTimeout(300);
  await page.locator('.pr-row', { hasText: 'EmptyDemo' }).click({ force: true });
  await page.waitForTimeout(800);
  ok('[minimap] 空画布隐藏', (await page.evaluate(() => document.getElementById('minimap').style.display)) === 'none');
  await btn.click();
  await page.waitForTimeout(1100);
  // minimap 显隐：全部节点在视野内 → 隐藏（全可见时概览无信息量）
  {
    const hiddenWhenVisible = await page.evaluate(() => document.getElementById('minimap').style.display);
    ok('[minimap] 全部节点可见时隐藏', hiddenWhenVisible === 'none', hiddenWhenVisible);
    // 制造水平溢出（节点 PATCH 到远处）→ 出视野后显示；节点矩形/连线/视口框齐备
    await page.evaluate(async () => {
      const snap = await (await fetch('/api/profiles')).json();
      const ep = snap.data.profiles.find((x) => x.name === 'EmptyDemo');
      const tone = ep.nodes.find((n) => n.kind === 'tone');
      await fetch(`/api/profiles/${ep.id}/nodes/${tone.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ x: 2200, y: 60 }) });
    });
    await page.waitForTimeout(900);
    {
      const mm = await page.evaluate(() => {
        const el = document.getElementById('minimap');
        return { display: el.style.display, nodes: el.querySelectorAll('.mm-node').length,
          lines: el.querySelectorAll('line').length, view: !!el.querySelector('.mm-view') };
      });
      // 节点数容忍 AutoLife：demo-listen 已激活本图（有内容）→ 正在播放的假应用/设备
      // 会按 v14.2 语义自动上画布（慢机器上先于断言到达）。断言核心：矩形/连线/视口框齐备。
      ok('[minimap] 节点出视野后显示（节点矩形+连线+视口框）',
        mm.display === 'block' && mm.nodes >= 2 && mm.lines >= 2 && mm.view, JSON.stringify(mm));
    }
    // 联动断言用相对位移：节点落点随 placeVisible 的视口位置非确定（内容原点 x0 不固定），
    // 绝对阈值 vx>10 会因此假失败 —— 改为「滚 260 → 视口框同步右移」
    await page.evaluate(() => { document.querySelector('#canvas-scroll').scrollLeft = 0; });
    await page.waitForTimeout(400);
    const vx0 = await page.$eval('#minimap .mm-view', (el) => parseFloat(el.getAttribute('x')));
    await page.evaluate(() => { document.querySelector('#canvas-scroll').scrollLeft = 260; });
    await page.waitForTimeout(400);
    const vx = await page.$eval('#minimap .mm-view', (el) => parseFloat(el.getAttribute('x')));
    ok('[minimap] 视口框随画布滚动联动', vx > vx0 + 5, `x=${vx0} -> ${vx}`);
    // 点击跳转：点 minimap 左上角 → 画布滚回内容区（scrollLeft 减小）
    const before = await page.evaluate(() => document.querySelector('#canvas-scroll').scrollLeft);
    const bb = await page.locator('#minimap').boundingBox();
    await page.mouse.click(bb.x + 14, bb.y + 14);
    await page.waitForTimeout(400);
    const after = await page.evaluate(() => document.querySelector('#canvas-scroll').scrollLeft);
    ok('[minimap] 点击跳转画布', after < before, `${before} -> ${after}`);
  }
  // 状态栏帮助入口：? 键盘快捷键 可点击直达帮助面板（原来只是静态文字）
  await page.click('#status-bar .sb-help');
  await page.waitForTimeout(300);
  ok('[帮助] 状态栏 ? 入口打开帮助面板', (await page.locator('#modal-layer[aria-hidden="false"] .modal.shortcuts').count()) === 1);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  const demo = await page.evaluate(async () => {
    const snap = await (await fetch('/api/profiles')).json();
    const p = snap.data.profiles.find((x) => x.name === 'EmptyDemo');
    return { nodes: p.nodes.length, edges: p.edges.length,
      toneOn: p.nodes.find((n) => n.kind === 'tone')?.params?.on === true,
      hasOut: p.nodes.some((n) => n.kind === 'device') };
  });
  // AutoLife 容忍：激活后有内容的图会自动呈现正在运行的应用/设备（v14.2 语义），
  // 慢机器上先于本断言到达 —— 核心断言：试听链路（tone 开 + 输出 + 连线）已落库。
  ok('[引导] 一键试听落库（tone(on)+输出+连线）', demo.nodes >= 2 && demo.edges >= 2 && demo.toneOn && demo.hasOut, JSON.stringify(demo));
  // 清理：删试验 Profile，回到 Demo（净状态）
  await page.evaluate(async () => {
    const snap = await (await fetch('/api/profiles')).json();
    const ed = snap.data.profiles.find((x) => x.name === 'EmptyDemo');
    if (ed) await fetch(`/api/profiles/${ed.id}`, { method: 'DELETE' });
  });
  await page.click('#profile-select');
  await page.waitForTimeout(300);
  await page.locator('.pr-row', { hasText: 'Demo' }).first().click({ force: true });
  await page.waitForTimeout(700);
}
}

/* ---- v10.5：节点标题两行显示（长设备名不再截断） ---- */
{
  const trunc = await page.$$eval('.card .node-title, .pnode .node-title', els =>
    els.filter(e => e.scrollHeight > e.clientHeight + 2).length);
  ok('[标题] 长名称不截断', trunc === 0, `overflow ${trunc}`);
}
await page.evaluate(() => { document.querySelector('#canvas-scroll').scrollTop = 0; });

/* ---- 停用配置：节点不变灰；用户连线 = 正常颜色虚线（无流待命，未编译进核） ---- */
await page.evaluate(async () => {
  await fetch('/api/profiles', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Idle2' }) });
  const j = await (await fetch('/api/profiles')).json();
  const idle = j.data.profiles.find((p) => p.name === 'Idle2');
  await fetch(`/api/profiles/${idle.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ active: true }) });
});
await page.waitForTimeout(900); // SSE：Demo 变为未生效
await page.click('#profile-select');
await page.waitForTimeout(300);
await page.locator('.pr-row', { hasText: 'Demo' }).first().click({ force: true });
await page.waitForTimeout(800);
const offOpacity = await page.$eval('.card', (el) => getComputedStyle(el).opacity);
ok('[停用] 节点不变灰', offOpacity === '1', offOpacity);
const offLines = await page.$$eval('.flow-g', (gs) => gs.map((g) => {
  const path = g.querySelector('.flow-path');
  return { type: g.dataset.flowType, dash: getComputedStyle(path).strokeDasharray, stroke: getComputedStyle(path).stroke, op: getComputedStyle(path).opacity };
}));
const userOff = offLines.filter((l) => l.type === 'user');
ok('[停用] 用户连线虚线待命（正常颜色）', userOff.length > 0 && userOff.every((l) => l.dash !== 'none' && l.stroke === 'rgb(61, 220, 132)'), JSON.stringify(userOff.slice(0, 2)));
await page.evaluate(async () => {
  const j = await (await fetch('/api/profiles')).json();
  const demo = j.data.profiles.find((p) => p.name === 'Demo');
  const idle = j.data.profiles.find((p) => p.name === 'Idle2');
  await fetch(`/api/profiles/${demo.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ active: true }) });
  await fetch(`/api/profiles/${idle.id}`, { method: 'DELETE' });
});
await page.waitForTimeout(900); // SSE：Demo 恢复生效

/* ---- 多端同步：第二个页面（本地 meters=false 起步）实时应用第一页的偏好改动 ---- */
await page.evaluate(() => fetch('/api/preferences', {
  method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ meters: false }),
})); // 服务端先置 false（页面经 SSE 同步为关）
await page.waitForTimeout(600);
const page2 = await ctx.newPage();
await page2.addInitScript(() => {
  localStorage.setItem('sonicanvas-settings', JSON.stringify({ flowAnim: true, meters: false, autoOnboard: false, selfNode: false, theme: 'dark', lang: 'zh' }));
});
await page2.goto(daemonUrl, { waitUntil: 'networkidle' });
await page2.waitForTimeout(900);
const before = await page2.evaluate(() => document.body.classList.contains('no-meters'));
await menuClick('#menu-settings');
await page.waitForTimeout(300);
await page.click('.st-row:has([data-set="meters"]) [data-set="meters"]'); // 开（PUT + SSE 广播）
await page.waitForTimeout(1500);
const after = await page2.evaluate(() => document.body.classList.contains('no-meters'));
ok('[多端] 偏好 SSE 同步（第二页电平条显隐跟随）', before === true && after === false, `before=${before} after=${after}`);
// 跨页「不再引导」：第二页选中专用 Profile（HUD 显示）→ 第一页关 goalGuide → 第二页 HUD 跟随隐藏
{
  const prevActive = await page2.evaluate(async () => (await (await fetch('/api/profiles')).json()).data.meta.activeProfileId);
  await page2.evaluate(async () => {
    const mk = await (await fetch('/api/profiles', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'GoalSync' }) })).json();
    await fetch(`/api/profiles/${mk.data.id}/activate`, { method: 'POST' });
    localStorage.setItem('sonicanvas-goal', JSON.stringify({ [mk.data.id]: 'podcast' }));
    window.__goalSyncPid = mk.data.id;
  });
  await page2.reload({ waitUntil: 'networkidle' });
  await page2.waitForTimeout(900);
  const hudOn = await page2.evaluate(() => !document.getElementById('goal-hud')?.hidden);
  await page.evaluate(() => fetch('/api/preferences', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ goalGuide: false }),
  }));
  await page2.waitForTimeout(800);
  const hudOff = await page2.evaluate(() => document.getElementById('goal-hud')?.hidden);
  ok('[多端] 跨页 goalGuide 同步（第二页 HUD 跟随隐藏）', hudOn === true && hudOff === true, `on=${hudOn} off=${hudOff}`);
  await page.evaluate(() => fetch('/api/preferences', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ goalGuide: true }),
  }));
  await page.waitForTimeout(400);
  await page2.evaluate(async (prev) => {
    const snap = await (await fetch('/api/profiles')).json();
    const g = snap.data.profiles.find((x) => x.name === 'GoalSync');
    if (g) await fetch(`/api/profiles/${g.id}`, { method: 'DELETE' });
    if (prev && prev !== g?.id) await fetch(`/api/profiles/${prev}/activate`, { method: 'POST' });
  }, prevActive);
  await page.waitForTimeout(500);
}
await page.click('.st-row:has([data-set="meters"]) [data-set="meters"]'); // 还原
await page.click('.st-row:has([data-set="meters"]) [data-set="meters"]'); // 还原
await page.waitForTimeout(400);
await page.keyboard.press('Escape');
await page2.close();

/* ---- 壳命令：菜单 Profile 切换 = 激活 + 画布跟随（曾只激活不换画布） ---- */
{
  const r = await page.evaluate(async () => {
    const prevActive = (await (await fetch('/api/profiles')).json()).data.meta.activeProfileId;
    const mk = await (await fetch('/api/profiles', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'ShellSwitch' }) })).json();
    const pid = mk.data.id;
    await fetch(`/api/profiles/${pid}/nodes`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'tone' }) });
    window.__shellCommand(`activate:${pid}`);
    await new Promise((res) => setTimeout(res, 700));
    const snap = await (await fetch('/api/profiles')).json();
    const out = { id: pid, active: snap.data.meta.activeProfileId, canvasTone: document.querySelectorAll('.card.kind-tone').length };
    // 还原：删测试 profile、激活回原 profile
    await fetch(`/api/profiles/${pid}`, { method: 'DELETE' });
    if (prevActive && prevActive !== pid) await fetch(`/api/profiles/${prevActive}/activate`, { method: 'POST' });
    return out;
  });
  ok('[壳命令] 菜单 activate:Profile → 激活且画布跟随切换', r.active === r.id && r.canvasTone === 1, JSON.stringify(r));
}

/* ---- 壳命令：菜单「新建 Profile」→ 画布立即切到新空 Profile ——
        SSE 竞态回归（广播可能先于 POST 应答到达，届时 selectedId 还是旧值，
        缺少补位 render 时胶囊已切、画布停在旧 Profile） ---- */
{
  const r = await page.evaluate(async () => {
    const snap0 = (await (await fetch('/api/profiles')).json()).data;
    const prevActive = snap0.meta.activeProfileId;
    // 前置：建一个带节点的 Profile 并切过去（画布上有它的 tone 卡）
    const mk = await (await fetch('/api/profiles', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'ShellNewSrc' }) })).json();
    const pid = mk.data.id;
    await fetch(`/api/profiles/${pid}/nodes`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'tone' }) });
    window.__shellCommand(`activate:${pid}`);
    await new Promise((res) => setTimeout(res, 600));
    const beforeNode = document.querySelectorAll('.card.kind-tone').length;
    // 被测动作：菜单 新建 Profile
    window.__shellCommand('new-profile');
    await new Promise((res) => setTimeout(res, 900));
    const snap1 = (await (await fetch('/api/profiles')).json()).data;
    const lastId = snap1.profiles[snap1.profiles.length - 1].id;
    const ids0 = new Set(snap0.profiles.map((p) => p.id)); // 按 id 集合判新：数量差会被无关变更（如 AutoLife 补建）干扰
    const out = {
      beforeNode,
      afterNode: document.querySelectorAll('.card.kind-tone').length,
      emptyPage: !!document.querySelector('.canvas-empty, #main .empty'),
      created: snap1.profiles.some((p) => !ids0.has(p.id)),
      activeUntouched: snap1.meta.activeProfileId === pid, // 创建不激活：首次落节点时 ensureActive
    };
    await fetch(`/api/profiles/${lastId}`, { method: 'DELETE' });
    await fetch(`/api/profiles/${pid}`, { method: 'DELETE' });
    if (prevActive && prevActive !== pid) await fetch(`/api/profiles/${prevActive}/activate`, { method: 'POST' });
    return out;
  });
  ok('[壳命令] 菜单 新建 Profile → 画布切到新空 Profile（创建不激活）',
    r.beforeNode === 1 && r.afterNode === 0 && r.emptyPage && r.created && r.activeUntouched, JSON.stringify(r));
}

/* ---- v13 交互升级：点线=选中（不静音）/ 双击=静音 / 悬停浮层双按钮 / 右键菜单 /
        一键整理 / 适配缩放（⌘1）/ 快捷键速查 / 数值直改 / 滑杆双击复位 /
        电平悬停 dBFS / 语义缩放（compact）/ 系统流琥珀色 ---- */
await openWith({ lang: 'zh', theme: 'dark' });
{
  const hitPointOf = (loc) => loc.evaluate((el) => {
    const ctm = el.getScreenCTM();
    const L = el.getTotalLength();
    for (const f of [0.5, 0.3, 0.7, 0.15, 0.85]) {
      const p = el.getPointAtLength(L * f).matrixTransform(ctm);
      const hit = document.elementFromPoint(p.x, p.y);
      if (hit === el || el.contains(hit)) return { x: p.x, y: p.y };
    }
    return null;
  }).catch(() => null);
  const edgeMutedById = (eid) => page.evaluate(async (id) => {
    const j = await (await fetch('/api/profiles')).json();
    for (const p of j.data.profiles) {
      const e = p.edges.find((x) => x.id === id);
      if (e) return !!e.muted;
    }
    return null;
  }, eid);

  // 1) 点击连线 = 只选中，不静音（旧行为：单击即静音 —— 误触事故源）
  const flowHit = page.locator('.flow-g[data-flow-type="user"] .flow-hit').first();
  await flowHit.scrollIntoViewIfNeeded();
  let pt = null;
  for (let attempt = 0; attempt < 6 && !(await page.$('.flow-g.selected')); attempt++) {
    pt = await hitPointOf(flowHit);
    if (pt) await page.mouse.click(pt.x, pt.y);
    await page.waitForTimeout(250);
  }
  const selEdgeId = await page.$eval('.flow-g.selected', (g) => g.dataset.edgeId).catch(() => null);
  ok('[连线] 单击 = 选中', !!selEdgeId, String(selEdgeId));
  await page.waitForTimeout(500);
  ok('[连线] 单击不再触发静音', selEdgeId && (await edgeMutedById(selEdgeId)) === false, String(await edgeMutedById(selEdgeId)));

  // 2) 悬停浮层：静音 + 断开双按钮（用户连线）
  if (pt) {
    await page.mouse.move(pt.x, pt.y);
    await page.waitForTimeout(300);
    ok('[连线] 悬停浮层含 静音+断开 按钮',
      (await page.locator('#flow-tip [data-tip-mute]').count()) === 1
      && (await page.locator('#flow-tip [data-tip-del]').count()) === 1);
  } else ok('[连线] 悬停浮层含 静音+断开 按钮', false, '未取得命中点');

  // 3) 双击连线 = 静音；再双击 = 恢复（API 落库验证）
  if (pt && selEdgeId) {
    await page.mouse.dblclick(pt.x, pt.y);
    await page.waitForTimeout(800);
    const mutedOn = await edgeMutedById(selEdgeId);
    await page.mouse.dblclick(pt.x, pt.y);
    await page.waitForTimeout(800);
    const mutedOff = await edgeMutedById(selEdgeId);
    ok('[连线] 双击静音 / 再双击恢复', mutedOn === true && mutedOff === false, `on=${mutedOn} off=${mutedOff}`);
  } else ok('[连线] 双击静音 / 再双击恢复', false, '未取得命中点');
  await page.keyboard.press('Escape');

  // 4) 系统流配色：琥珀（红只留给录音/削波）；密闭环境无系统流线则跳过
  const sysStrokes = await page.$$eval('.flow-path.flow-vsys, .flow-path.flow-live', (els) => els.map((e) => getComputedStyle(e).stroke));
  ok('[配色] 系统默认流为琥珀色', sysStrokes.length === 0 || sysStrokes.every((s) => s === 'rgb(240, 161, 62)'),
    sysStrokes[0] || 'no sys lines');

  // 5) 右键菜单：节点菜单（含删除项）与画布菜单（含整理/适配），Esc 关闭
  await page.locator('.pnode.kind-filter .node-head').first().click({ button: 'right' });
  await page.waitForTimeout(250);
  const nodeMenuItems = await page.locator('.ctx-menu .cm-item').count();
  ok('[右键] 节点菜单（≥4 项）', nodeMenuItems >= 4, String(nodeMenuItems));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  ok('[右键] Esc 关闭菜单', (await page.locator('.ctx-menu').count()) === 0);
  const blank = await page.evaluate(() => {
    const sc = document.querySelector('#canvas-scroll');
    const r = sc.getBoundingClientRect();
    for (let y = r.top + 40; y < r.bottom - 40; y += 60) {
      for (let x = r.left + 40; x < r.right - 40; x += 80) {
        const el = document.elementFromPoint(x, y);
        if (el && (el.id === 'field' || el.id === 'canvas-scroll')) return { x, y };
      }
    }
    return null;
  });
  if (blank) {
    await page.mouse.click(blank.x, blank.y, { button: 'right' });
    await page.waitForTimeout(250);
    const labels = (await page.locator('.ctx-menu .cm-item').allTextContents()).join('|');
    ok('[右键] 画布菜单（添加/整理/适配/全选/快捷键）',
      labels.includes('自动整理') && labels.includes('适配窗口') && labels.includes('在这里添加节点'), labels);
    await page.keyboard.press('Escape');
  } else ok('[右键] 画布菜单（添加/整理/适配/全选/快捷键）', false, '找不到空白点');

  // 6) 一键整理：布局变化且持久化（服务端节点坐标改变）
  const posSnapshot = () => page.evaluate(async () => {
    const j = await (await fetch('/api/profiles')).json();
    return j.data.profiles.map((p) => p.nodes.map((n) => `${n.id}:${n.x},${n.y}`).join('|')).join('#');
  });
  const posBefore = await posSnapshot();
  await menuClick('#menu-arrange');
  await page.waitForTimeout(1400);
  const posAfter = await posSnapshot();
  ok('[整理] 一键整理改变并持久化布局', posBefore !== posAfter);
  const overlapsAfterArrange = await cvOverlaps();
  ok('[整理] 整理后节点无重叠', overlapsAfterArrange.length === 0, JSON.stringify(overlapsAfterArrange));

  // 7) 适配窗口：缩放标签与 transform 一致，全部节点落在视口内
  await menuClick('#menu-zoom-fit');
  await page.waitForTimeout(400);
  await page.click('#topbar-menu-btn'); // fit 行会关菜单：重开读取倍率标签
  await page.waitForTimeout(250);
  // fit 是异步动画：节点有时在判定瞬间仍压视口边（历史闪烁）—— 短轮询等它稳定
  let fit = null;
  for (let i = 0; i < 6; i++) {
    fit = await page.evaluate(() => {
      const label = document.querySelector('#menu-zoom-level')?.textContent.trim() ?? '';
      const tf = document.querySelector('#field').style.transform;
      const z = tf ? parseFloat(tf.replace('scale(', '')) : 1;
      const sc = document.querySelector('#canvas-scroll').getBoundingClientRect();
      const out = [...document.querySelectorAll('.card, .pnode')].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.left < sc.left - 6 || r.right > sc.right + 6 || r.top < sc.top - 6 || r.bottom > sc.bottom + 6;
      }).length;
      return { label, z, out };
    });
    if (fit.label === `${Math.round(fit.z * 100)}%` && fit.out === 0) break;
    await page.waitForTimeout(250);
  }
  ok('[适配] ⌘1/按钮：标签与倍率一致且节点全部入视口', fit.label === `${Math.round(fit.z * 100)}%` && fit.out === 0, JSON.stringify(fit));
  await page.click('#menu-zoom-level'); // 复位 100%：fit 落到 ≤0.65 会进 zoom-compact 藏细节行，后续用例看不见
  await page.waitForTimeout(300);
  await page.keyboard.press('Escape'); // 关菜单（层 z-60 盖住 ⋮，Playwright 点不到按钮；Esc 等效）

  // 8) 快捷键速查：? 打开、Esc 关闭
  await page.keyboard.press('?');
  await page.waitForTimeout(300);
  ok('[速查] ? 打开快捷键面板', (await page.locator('.modal.shortcuts').count()) === 1);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  ok('[速查] Esc 关闭', (await page.locator('#modal-layer[aria-hidden="true"]').count()) === 1);

  // 9) 数值直改：点击滤波器音量数值 → 输入 37 回车 → API volume=0.37
  const fNode = await page.$eval('.pnode.kind-filter', (el) => el.dataset.node);
  await page.click(`.pnode[data-node="${fNode}"] .vol-val`);
  await page.waitForTimeout(200);
  ok('[数值] 点击数值出现输入框', (await page.locator('.val-input').count()) === 1);
  await page.fill('.val-input', '37');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(900);
  const vol37 = await page.evaluate(async (nid) => {
    const j = await (await fetch('/api/profiles')).json();
    for (const p of j.data.profiles) { const n = p.nodes.find((x) => x.id === nid); if (n) return n.params.volume; }
    return null;
  }, fNode);
  ok('[数值] 输入 37 回车 → volume=0.37 落库', Math.abs((vol37 ?? 0) - 0.37) < 0.001, String(vol37));

  // 10) 滑杆双击 = 恢复默认（音量回 100%）
  await page.dblclick(`.pnode[data-node="${fNode}"] .vol-row input[type="range"]`);
  await page.waitForTimeout(900);
  const volReset = await page.evaluate(async (nid) => {
    const j = await (await fetch('/api/profiles')).json();
    for (const p of j.data.profiles) { const n = p.nodes.find((x) => x.id === nid); if (n) return n.params.volume; }
    return null;
  }, fNode);
  ok('[数值] 双击滑杆恢复默认 100%', Math.abs((volReset ?? 0) - 1) < 0.001, String(volReset));

  // 11) 电平悬停：实时 dBFS 读数浮层（先确保 meters 偏好开启 —— 上文多端用例把它留在 false）
  await page.evaluate(() => fetch('/api/preferences', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ meters: true }),
  }));
  await page.waitForTimeout(800);
  await page.hover('.card-meter');
  await page.waitForTimeout(400);
  const meterTip = await page.locator('#meter-tip').textContent().catch(() => '');
  ok('[电平] 悬停出 dBFS 读数', /dBFS/.test(meterTip || ''), meterTip || '(无)');
  await page.mouse.move(4, 4);

  // 12) 语义缩放：≤65% 卡片收起控件（vol-row 隐藏），复位恢复
  await menuClick('#menu-zoom-level'); // 100%
  for (let i = 0; i < 4; i++) await menuClick('#menu-zoom-out'); // → 60%
  await page.waitForTimeout(300);
  const compact = await page.evaluate(() => document.querySelector('#field').classList.contains('zoom-compact'));
  const volHidden = await page.$eval(`.pnode[data-node="${fNode}"] .vol-row`, (el) => el.offsetParent === null).catch(() => null);
  ok('[缩放] ≤65% 进入紧凑模式（控件收起）', compact === true && volHidden === true, `compact=${compact} volHidden=${volHidden}`);
  await menuClick('#menu-zoom-level');
  await page.waitForTimeout(300);
  ok('[缩放] 复位退出紧凑模式', (await page.evaluate(() => document.querySelector('#field').classList.contains('zoom-compact'))) === false);
}

/* ---- 应用真实图标：运行中应用（核 bundle → daemon 提取 → <img>）；未知应用回退通用图形 ---- */
{
  // FakeMusic 的 bundle 指向 Calculator.app（fixture）；无 icns 的环境按设计跳过加载断言
  const CALC_ICNS = existsSync('/System/Applications/Calculator.app/Contents/Resources/AppIcon.icns');
  await openWith({ lang: 'zh', theme: 'dark' });
  let musicIcon = null;
  for (let i = 0; i < 10 && !musicIcon; i++) {
    musicIcon = await page.$('.card.kind-application:has-text("FakeMusic") .card-icon.app-icon-loaded img.app-icon');
    if (!musicIcon) await page.waitForTimeout(400);
  }
  if (CALC_ICNS) {
    const w = musicIcon ? await musicIcon.evaluate((el) => el.naturalWidth) : 0;
    ok('[图标] 运行中应用卡片显示真实应用图标', !!musicIcon && w >= 64, `naturalWidth=${w}`);
  } else ok('[图标] 运行中应用卡片显示真实应用图标（无 icns 环境跳过）', true, 'skip');
  // IdleApp 不在进程表：404 → img 自移除、无 loaded 类，通用图形保留
  await page.waitForTimeout(600);
  const idle = await page.$eval('.card.kind-application:has-text("IdleApp") .card-icon', (el) => ({
    imgs: el.querySelectorAll('img').length,
    svg: !!el.querySelector('svg'),
    loaded: el.classList.contains('app-icon-loaded'),
  }));
  ok('[图标] 未知应用回退通用图形（img 自移除）', idle.imgs === 0 && idle.svg && !idle.loaded, JSON.stringify(idle));
  // 添加弹层应用行同样叠真实图标
  await page.click('#topbar-search-input');
  await page.waitForTimeout(400);
  await page.click('.seg [data-action="add-tab"][data-tab="app"]');
  await page.waitForTimeout(1000);
  if (CALC_ICNS) {
    ok('[图标] 添加弹层应用行显示真实图标', !!(await page.$('.pop-item .pi-icon.app-icon-loaded img.app-icon')));
  } else ok('[图标] 添加弹层应用行显示真实图标（无 icns 环境跳过）', true, 'skip');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
}

/* ---- 统一标题栏（浏览器模式）：无壳标记、44px 单行、无红绿灯留位 ---- */
{
  const isShell = await page.evaluate(() => document.documentElement.classList.contains('app-shell'));
  ok('[标题栏] 浏览器模式无 app-shell 标记（壳内才启用统一标题栏）', isShell === false, `app-shell=${isShell}`);
  const bar = await page.evaluate(() => {
    const el = document.querySelector('#topbar');
    const brand = el.querySelector('.brand').getBoundingClientRect();
    const btn = el.querySelector('#topbar-menu-btn').getBoundingClientRect();
    return { h: getComputedStyle(el).minHeight, overlap: brand.top < btn.bottom - 2 && btn.top < brand.bottom - 2, padL: getComputedStyle(el).paddingLeft };
  });
  ok('[标题栏] 44px 统一高度', bar.h === '44px', bar.h);
  ok('[标题栏] brand 与右侧按钮同行（单行布局）', bar.overlap === true); // 44px 下不同高元素 top 天然有差 → 改判垂直区间重叠
  ok('[标题栏] 浏览器模式无红绿灯留位', bar.padL === '16px', bar.padL);
}

/* ---- v14 SEQ：音序器上画布 + 步进开关 + 走带控制 ---- */
{
  await page.click('#topbar-search-input');
  await page.waitForTimeout(300);
  await page.click('.seg [data-action="add-tab"][data-tab="midi"]');
  await page.waitForTimeout(500);
  ok('[SEQ] MIDI tab 有音序器行', (await page.locator('.pop-item .pi-name').allTextContents()).join(',').includes('音序器'));
  await page.click('[data-action="add-plugin"][data-kind="seq"]');
  await page.waitForTimeout(700);
  ok('[SEQ] 音序器卡片（16 步网格 + MIDI 出端口 + 走带控制）',
    (await page.locator('.card.kind-seq').count()) === 1
    && (await page.locator('.card.kind-seq .seq-step').count()) === 16
    && (await page.locator('.card.kind-seq .port-midi[data-dir="out"]').count()) === 1
    && (await page.locator('.card.kind-seq [data-action="seq-play"]').count()) === 1
    && (await page.locator('.card.kind-seq .seq-bpm').count()) === 1);
  // 单击步进开关 → PATCH 落库（step 合并语义）
  await page.click('.card.kind-seq .seq-step[data-i="2"]');
  await page.waitForTimeout(700);
  const seqState = await page.evaluate(async () => {
    const r = await fetch('/api/profiles').then((x) => x.json());
    const p = r.data.profiles.find((x) => x.nodes.some((n) => n.kind === 'seq'));
    const n = p.nodes.find((x) => x.kind === 'seq');
    return { on: n.params.steps[2].on, others: n.params.steps.filter((s) => s.on).length };
  });
  ok('[SEQ] 单击步进开关落库', seqState.on === true && seqState.others === 1, JSON.stringify(seqState));
  ok('[SEQ] 步进视觉开启', (await page.locator('.card.kind-seq .seq-step.on').count()) === 1);
  // 播放开关 PATCH
  await page.click('.card.kind-seq [data-action="seq-play"]');
  await page.waitForTimeout(700);
  const playing = await page.evaluate(async () => {
    const r = await fetch('/api/profiles').then((x) => x.json());
    const p = r.data.profiles.find((x) => x.nodes.some((n) => n.kind === 'seq'));
    return p.nodes.find((x) => x.kind === 'seq').params.playing;
  });
  ok('[SEQ] 播放开关落库', playing === true);
  await page.screenshot({ path: join(SHOT_DIR, 'seq-card.png') });
}

/* ---- v14 Block：多选存块 → 库 → 实例上画布 → 解散 ---- */
{
  // 素材：API 建两个无连线处理节点（mixer 2入1出 + filter 2入2出 → 块 4 入 / 3 出）
  const blk = await page.evaluate(async () => {
    const prof = (await fetch('/api/profiles').then((x) => x.json())).data;
    const pid = prof.meta.activeProfileId || prof.profiles[0].id;
    const mk = (body) => fetch(`/api/profiles/${pid}/nodes`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((x) => x.json()).then((x) => x.data);
    // x 取 700：视口 1440 时居中滚动后远离右侧检查器（fixed 面板 ~右 272px）；y 放到既有内容下方保证纵向可滚
    const a = await mk({ kind: 'mixer', name: 'BlkMix', x: 700, y: 620 });
    const b = await mk({ kind: 'filter', name: 'BlkFlt', filterType: 'lowpass', x: 700, y: 900 });
    return { a: a.id, b: b.id };
  });
  await page.waitForTimeout(700); // SSE 渲染
  // 选中节点会滑出右侧检查器（固定面板）；先滚到视口中央再点，避免目标节点落在面板底下被拦截
  const centerClick = async (sel, opts) => {
    await page.$eval(sel, (el) => el.scrollIntoView({ block: 'center', inline: 'center' }));
    await page.waitForTimeout(120);
    await page.click(sel, opts);
  };
  await centerClick(`.pnode[data-node="${blk.a}"]`, { position: { x: 14, y: 16 } });
  await page.waitForTimeout(150);
  await centerClick(`.pnode[data-node="${blk.b}"]`, { position: { x: 14, y: 16 }, modifiers: ['Shift'] });
  await page.waitForTimeout(150);
  await centerClick(`.pnode[data-node="${blk.a}"]`, { position: { x: 14, y: 16 }, button: 'right' });
  await page.waitForTimeout(300);
  const menuItems = (await page.locator('.ctx-menu .cm-item').allTextContents()).join(',');
  ok('[Block] 多选右键出「存为 Block…」', menuItems.includes('存为 Block'), menuItems);
  await page.click('.ctx-menu .cm-item:has-text("存为 Block")');
  await page.waitForTimeout(300);
  ok('[Block] 命名弹窗', (await page.locator('#modal-layer .pm-input').count()) === 1);
  await page.fill('#modal-layer .pm-input', 'My Chain');
  await page.click('#modal-layer [data-m="ok"]');
  await page.waitForTimeout(700);
  // 库列表（添加弹层 · 处理 tab）
  await page.click('#topbar-search-input');
  await page.waitForTimeout(300);
  await page.click('.seg [data-action="add-tab"][data-tab="plugin"]');
  await page.waitForTimeout(300);
  const blockRow = page.locator('[data-action="add-block"]');
  ok('[Block] 库分组出新块（含端口计数）', (await blockRow.count()) === 1 && (await blockRow.innerText()).includes('My Chain'),
    await page.locator('.pop-group').allTextContents().then((x) => x.join('|')));
  await blockRow.click();
  await page.waitForTimeout(800);
  const blockPorts = await page.evaluate(() => {
    const el = document.querySelector('.pnode.kind-block');
    return el && {
      inPorts: el.querySelectorAll('.port.dir-in:not(.port-midi):not(.port-mod)').length,
      outPorts: el.querySelectorAll('.port.dir-out:not(.port-midi):not(.port-mod)').length,
    };
  });
  ok('[Block] 实例卡上画布（端口从定义推导：4 入 / 3 出）',
    !!blockPorts && blockPorts.inPorts === 4 && blockPorts.outPorts === 3, JSON.stringify(blockPorts));
  await page.screenshot({ path: join(SHOT_DIR, 'block-card.png') });
  // 解散：右键 → 内部节点回画布（mixer 与 filter 各 +1）
  const before = await page.evaluate(() => ({
    mixers: document.querySelectorAll('.pnode.kind-mixer').length,
    filters: document.querySelectorAll('.pnode.kind-filter').length,
  }));
  await centerClick('.pnode.kind-block', { button: 'right' });
  await page.waitForTimeout(300);
  await page.click('.ctx-menu .cm-item:has-text("解散")');
  await page.waitForTimeout(800);
  const after = await page.evaluate(() => ({
    blocks: document.querySelectorAll('.pnode.kind-block').length,
    mixers: document.querySelectorAll('.pnode.kind-mixer').length,
    filters: document.querySelectorAll('.pnode.kind-filter').length,
  }));
  ok('[Block] 解散回画布（块消失，内部节点 +1）',
    after.blocks === 0 && after.mixers === before.mixers + 1 && after.filters === before.filters + 1,
    JSON.stringify({ before, after }));
}

// 应用路由模板从选应用开始，拉线到虚拟声卡后完成任务。
if (cleanupServer) {
  const routeContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-US' });
  await routeContext.addInitScript(() => localStorage.setItem('sonicanvas-settings', JSON.stringify({ quickTourSeen: true })));
  const routePage = await routeContext.newPage();
  routePage.on('pageerror', (error) => errors.push('App routing: ' + error.message));
  await routePage.goto(daemonUrl);
  await routePage.locator('#profile-select').click();
  await routePage.locator('.popover [data-action="prf-new"]').click();
  await routePage.locator('.popover [data-t="app"]', { hasText: 'Route app audio' }).click();
  const appChoice = routePage.locator('[data-action="add-app"][data-ref-name="FakeMusic"]');
  await appChoice.waitFor();
  const snap = await rest(daemonUrl, 'GET', '/api/profiles');
  const profile = snap.profiles.find((p) => p.name === 'Route app audio');
  ok('[应用路由] 打开应用选择器，新配置为空且未启用', !!profile && profile.nodes.length === 0 && snap.meta.activeProfileId !== profile.id);
  await appChoice.click();
  await routePage.locator('.kind-application', { hasText: 'FakeMusic' }).first().waitFor();
  await routePage.locator('.popover [data-tab="vcard"]').click();
  await routePage.locator('[data-action="add-card"][data-ref-name="Loopback Fake"]').click();
  await routePage.keyboard.press('Escape');
  const appPort = routePage.locator('.kind-application', { hasText: 'FakeMusic' }).locator('.port[data-dir="out"][data-ch="0"]');
  const cardPort = routePage.locator('.kind-soundcard', { hasText: 'Loopback Fake' }).locator('.port[data-dir="in"][data-ch="0"]');
  await appPort.click();
  await cardPort.click();
  await routePage.locator('#goal-hud .gh-done').waitFor({ timeout: 5000 });
  const saved = await rest(daemonUrl, 'GET', `/api/profiles/${profile.id}`);
  const app = saved.nodes.find((node) => node.kind === 'application' && node.ref?.name === 'FakeMusic');
  const card = saved.nodes.find((node) => node.kind === 'soundcard' && node.ref?.name === 'Loopback Fake');
  ok('[应用路由] 连到选定声卡后完成引导', !!app && !!card && saved.edges.some((edge) => edge.from.node === app.id && edge.to.node === card.id) && saved.nodes.every((node) => node.kind !== 'recorder'));
  await routeContext.close();
}

// 独立首用会话：前面的用例都绕过引导。这里只操作密闭 daemon。
if (cleanupServer) {
  await seedDemo(daemonUrl);
  await rest(daemonUrl, 'PUT', '/api/preferences', { quickTourSeen: false, autoOnboard: true });
  const tourContext = await browser.newContext({ viewport: { width: 1080, height: 720 }, locale: 'en-US' });
  const tourPage = await tourContext.newPage();
  tourPage.on('pageerror', (error) => errors.push('Quick Tour: ' + error.message));
  await tourPage.route('**/api/permissions', (route) => route.fulfill({
    json: { ok: true, data: { available: true, mic: 'denied', audioCapture: 'denied' } },
  }));
  await tourPage.goto(daemonUrl);
  await tourPage.locator('#perms-layer').waitFor({ state: 'visible' });
  const tour = tourPage.locator('#quick-tour');
  ok('[Quick Tour] 先处理权限，界面引导不挡权限弹层', !(await tour.isVisible()));
  await tourPage.locator('.perms-foot [data-action="close-perms"]').click();
  await tour.waitFor({ state: 'visible' });
  await tourPage.screenshot({ path: join(SHOT_DIR, 'quick-tour.png') });
  ok('[Quick Tour] 首次打开从添加节点开始', (await tour.locator('h2').textContent()) === 'Add audio nodes');
  await tourPage.locator('#topbar-search-input').click();
  await tourPage.locator('#popover-layer').waitFor({ state: 'visible' });
  await tour.waitFor({ state: 'hidden' });
  await tourPage.keyboard.press('Escape');
  await tour.waitFor({ state: 'visible' });
  ok('[Quick Tour] 使用真实搜索控件后进入连线步骤', (await tour.locator('h2').textContent()) === 'Connect audio ports');
  const ports = await tourPage.locator('.port').evaluateAll((items) => items.flatMap((port) => {
    const r = port.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    return document.elementFromPoint(x, y)?.closest('.port') === port ? [{ x, y, dir: port.dataset.dir }] : [];
  }));
  ok('[Quick Tour] 两个聚光端口可交互，其余端口被遮罩', ports.length === 2);
  const output = ports.find((port) => port.dir === 'out');
  const input = ports.find((port) => port.dir === 'in');
  if (output && input) {
    await tourPage.mouse.move(output.x, output.y);
    await tourPage.mouse.down();
    await tourPage.mouse.move(input.x, input.y, { steps: 12 });
    await tourPage.mouse.up();
    await tour.getByRole('heading', { name: 'Control the current profile' }).waitFor();
  } else {
    await tour.locator('.qt-next').click();
  }
  const next = tour.locator('.qt-next');
  await tourPage.locator('#profile-actions input').click();
  await tour.getByRole('heading', { name: 'Find the tour again' }).waitFor();
  ok('[Quick Tour] 操作配置开关后进入最后一步', true);
  await next.click();
  await tour.waitFor({ state: 'hidden' });
  await tourPage.waitForFunction(async () => (await (await fetch('/api/preferences')).json()).data?.quickTourSeen === true);
  await rest(daemonUrl, 'PUT', '/api/preferences', { autoOnboard: false });
  const secondContext = await browser.newContext({ locale: 'en-US' });
  const secondPage = await secondContext.newPage();
  await secondPage.goto(daemonUrl);
  await secondPage.locator('#field').waitFor();
  ok('[Quick Tour] 完成后新会话不再自动显示', !(await secondPage.locator('#quick-tour').isVisible()));
  await secondPage.locator('#topbar-menu-btn').click();
  await secondPage.locator('#menu-quick-tour').click();
  await secondPage.getByRole('heading', { name: 'Add audio nodes' }).waitFor();
  await secondPage.keyboard.press('Tab');
  ok('[Quick Tour] 可从菜单重开，键盘可到跳过按钮', await secondPage.evaluate(() => document.activeElement.matches('.qt-skip')));
  await secondPage.keyboard.press('Escape');
  await secondPage.locator('#quick-tour').waitFor({ state: 'hidden' });
  await secondContext.close();
  await tourContext.close();
}

// 守卫拒绝（删除使用中节点被服务端拒）会经 doAction 产生一条预期的 console.error（完整栈 + 上报为设计）——豁免
const realErrors = errors.filter((e) => !/不能删除；可在设置中开启/.test(e));
ok('[全局] 无页面 JS 错误', realErrors.length === 0,
  realErrors.slice(0, 3).join(' | ') + (realErrors.length === 0 && errors.length ? `（豁免 ${errors.length} 条预期守卫日志）` : ''));
await browser.close();
await cleanupServer?.();
console.log(results.join('\n'));
console.log(`\n${failed ? `${failed} FAILED` : 'ALL PASS'} — 截图: ${SHOT_DIR}`);
process.exit(failed ? 1 : 0);
