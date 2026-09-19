#!/usr/bin/env node
/* ux-explore — UI/UX 打磨轮体验取证（密闭 fake daemon + Playwright）。
 * 覆盖本轮改动面：节点卡宽度/风格、添加弹层（设备/虚拟声卡/应用）、
 * 虚框（未固定）节点、检查器、设置通用 tab。
 * 用法：node scripts/ux-explore.mjs [prefix]  → docs/uiux/<prefix>-*.png + 控制台量测 */
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const PREFIX = process.argv[2] || 'exp';
const THEME = process.env.THEME || 'dark';
const LANG = process.env.LANG_ || 'zh';
const VW = Number(process.env.VW || 1440);
const OUT = join(ROOT, 'docs', 'uiux');
mkdirSync(OUT, { recursive: true });

function loadPlaywright() {
  for (const dir of [process.env.PLAYWRIGHT_MODULE_DIR, join(ROOT, 'node_modules')]) {
    if (!dir) continue;
    try { return createRequire(join(dir, 'package.json'))('playwright'); } catch { /* 下一个 */ }
  }
  console.error('需要 playwright');
  process.exit(2);
}

const { startServer } = await import(pathToFileURL(join(ROOT, 'src', 'api', 'server.js')).href);
const { PluginCatalog } = await import(pathToFileURL(join(ROOT, 'src', 'core', 'plugins.js')).href);
const home = mkdtempSync(join(tmpdir(), 'sc-uxexp-'));
const HELPER = [process.execPath, join(ROOT, 'test', 'fixtures', 'fake-audio-helper.mjs')];
const catalog = new PluginCatalog({ helper: '/nonexistent', ttlMs: 60000 });
catalog._scan = async () => {
  const result = { plugins: [{
    format: 'clap', id: 'com.fake.eq', name: 'Fake EQ', vendor: 'Fake Vendor', path: '/fake.eq.clap',
    inChannels: 2, outChannels: 2, params: [{ id: 101, name: 'Gain', min: 0, max: 1, default: 0.5, flags: 0 }],
  }], scannedAt: Date.now(), error: null };
  catalog._cache = result;
  return result;
};
const FAKE_PLUGIN = (await catalog._scan()).plugins[0];
const { server, url, engine } = await startServer({
  port: 0, home, webRoot: join(ROOT, 'web'), helperCmd: HELPER, plugins: catalog,
  firstRunSeed: false,
});
engine.updatePreferences({ autoOnboard: false, allowDeleteActive: true });

/* 画布：覆盖全部节点形态 + 一枚未固定（虚框）应用节点 */
const p = engine.addProfile({ name: 'Demo', active: true });
const mic = engine.addNode(p.id, { kind: 'input', device: { id: 'hw_fake_mic_in', name: 'Fake Mic (Input)' }, pinned: true, volume: 0.85, x: 60, y: 80 });
const mix = engine.addNode(p.id, { kind: 'mixer', name: 'Main Mix', pinned: true, x: 420, y: 60 });
const flt = engine.addNode(p.id, { kind: 'filter', name: 'Low-pass', filterType: 'lowpass', pinned: true, x: 420, y: 320 });
const rec = engine.addNode(p.id, { kind: 'recorder', name: 'Recorder', inChannels: 2, pinned: true, x: 420, y: 560 });
const out = engine.addNode(p.id, { kind: 'device', device: { id: 'hw_fake_speakers_out', name: 'Fake Speakers (Output)' }, pinned: true, volume: 0.9, x: 820, y: 80 });
const app = engine.addNode(p.id, { kind: 'application', app: 'FakeMusic', pinned: true, x: 60, y: 340 });
const autoApp = engine.addNode(p.id, { kind: 'application', app: 'AutoPlayer', origin: 'auto', x: 60, y: 600 }); // 未固定 → 虚框
engine.addNode(p.id, { kind: 'tone', name: 'Signal Generator', pinned: true, x: 820, y: 360 });
const plug = engine.addNode(p.id, { kind: 'plugin', plugin: FAKE_PLUGIN, pluginParams: { 101: 0.5 }, pinned: true, x: 820, y: 580 });
engine.addEdge(p.id, { from: { node: mic.id, ch: 0 }, to: { node: mix.id, ch: 0 } });
engine.addEdge(p.id, { from: { node: app.id, ch: 0 }, to: { node: mix.id, ch: 1 } });
engine.addEdge(p.id, { from: { node: mix.id, ch: 0 }, to: { node: out.id, ch: 0 } });
engine.addEdge(p.id, { from: { node: mix.id, ch: 0 }, to: { node: flt.id, ch: 0 } });
engine.addEdge(p.id, { from: { node: flt.id, ch: 0 }, to: { node: rec.id, ch: 0 } });
engine.addEdge(p.id, { from: { node: plug.id, ch: 0 }, to: { node: mix.id, ch: 1 } });

/* 一张 sonicanvas 虚拟声卡（fake 驱动支持；helper 冷启动可能慢，轮询等待） */
let hasDriver = false;
for (let i = 0; i < 20; i++) {
  const vd = await (await fetch(`${url}/api/vdevices`)).json();
  hasDriver = !!vd?.data?.driver;
  if (hasDriver) break;
  await new Promise((r) => setTimeout(r, 500));
}
if (hasDriver) {
  const cr = await fetch(`${url}/api/vdevices`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Studio Loopback', channels: 2 }) });
  await cr.json().catch(() => {});
  await new Promise((r) => setTimeout(r, 300));
}

const { chromium } = loadPlaywright();
const browser = await chromium.launch({ headless: true });
const ctx = await browser.newContext({ viewport: { width: VW, height: 820 }, deviceScaleFactor: 2 });
const page = await ctx.newPage();
await page.addInitScript(([th, lg]) => {
  localStorage.setItem('sonicanvas-settings', JSON.stringify({ flowAnim: true, meters: true, autoOnboard: false, theme: th, lang: lg }));
  localStorage.removeItem('sonicanvas-goal');
}, [THEME, LANG]);
await page.goto(url, { waitUntil: 'networkidle' });
await page.waitForTimeout(1200);
const shot = (name) => page.screenshot({ path: join(OUT, `${PREFIX}-${name}.png`) });

/* 量测：卡片 vs 处理节点宽度 */
const widths = await page.$$eval('.card, .pnode', (els) => {
  const m = {};
  for (const el of els) {
    const key = el.classList.contains('pnode') ? `pnode(${el.dataset.node?.slice(0, 4)})` : `card-${[...el.classList].find((c) => c.startsWith('kind-'))}`;
    (m[key] ||= new Set()).add(Math.round(el.getBoundingClientRect().width));
  }
  return Object.fromEntries(Object.entries(m).map(([k, v]) => [k, [...v].join(',')]));
});
console.log('节点宽度量测:', JSON.stringify(widths, null, 2));

await shot('workspace');
/* 选中 mixer（检查器已删：仅选中高亮） */
await page.click('.pnode.kind-mixer .node-head');
await page.waitForTimeout(500);
await shot('selected');
await page.keyboard.press('Escape');

/* 添加弹层三个 tab */
await page.click('#topbar-search-input');
await page.waitForTimeout(400);
await shot('add-device');
await page.click('[data-action="add-tab"][data-tab="vcard"]');
await page.waitForTimeout(300);
await shot('add-vcard');
await page.click('[data-action="add-tab"][data-tab="app"]');
await page.waitForTimeout(300);
await shot('add-app');
await page.keyboard.press('Escape');

/* 设置通用 tab（经顶栏 ⋮ 菜单） */
await page.click('#topbar-menu-btn');
await page.waitForTimeout(300);
await page.click('#menu-settings');
await page.waitForTimeout(400);
await shot('settings');
await page.keyboard.press('Escape');
await page.waitForTimeout(300);

/* 运行态：录音机开始录音 + 信号发生器播放 → 卡片运行态外观 */
await page.evaluate(async () => {
  const snap = await (await fetch('/api/profiles')).json();
  const p = snap.data.profiles[0];
  const rec = p.nodes.find((n) => n.kind === 'recorder');
  const tone = p.nodes.find((n) => n.kind === 'tone');
  await fetch('/api/record/start', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ nodeId: rec.id }) }).catch(() => {});
  await fetch(`/api/profiles/${p.id}/nodes/${tone.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ on: true }) }).catch(() => {});
}).catch(() => {});
await page.waitForTimeout(1500);
await shot('running');

/* 快捷键速查 + ⌘F 搜索 + Profile 弹层 */
await page.click('#topbar-menu-btn');
await page.waitForTimeout(300);
await page.click('#menu-shortcuts');
await page.waitForTimeout(400);
await shot('shortcuts');
await page.keyboard.press('Escape');
await page.waitForTimeout(300);
await page.keyboard.press('Meta+f');
await page.waitForTimeout(400);
await page.keyboard.type('fake');
await page.waitForTimeout(400);
await shot('search');
await page.keyboard.press('Escape');
await page.waitForTimeout(200);
await page.click('#profile-capsule .pc-btn, #profile-actions [data-action="open-profiles"]').catch(() => {});
await page.waitForTimeout(400);
await shot('profiles');
await page.keyboard.press('Escape');
await page.waitForTimeout(300);

/* 连线 tooltip（悬停用户绿线）+ 权限弹层 + 录音文件弹层（浅色走查重点） */
const hit = page.locator('.flow-g[data-flow-type="user"] .flow-hit').first();
if (await hit.count()) {
  await hit.scrollIntoViewIfNeeded();
  await hit.hover();
  await page.waitForTimeout(500);
  await shot('flow-tip');
}
await page.click('#topbar-menu-btn');
await page.waitForTimeout(300);
await page.click('#menu-settings');
await page.waitForTimeout(300);
await page.click('.perm-chip');
await page.waitForTimeout(400);
await shot('perms');
await page.keyboard.press('Escape');
await page.keyboard.press('Escape');
await page.waitForTimeout(300);
await page.evaluate(async () => {
  const snap = await (await fetch('/api/profiles')).json();
  const p = snap.data.profiles.find((x) => x.nodes.some((n) => n.kind === 'recorder'));
  window.__recId = p?.nodes.find((n) => n.kind === 'recorder')?.id;
});
const recBtn = page.locator('.pnode.kind-recorder [data-action="rec-files"]');
if (await recBtn.count()) { await recBtn.first().click(); await page.waitForTimeout(500); await shot('rec-files'); await page.keyboard.press('Escape'); }

/* 量测：自动（虚框）节点 */
const dashed = await page.$$eval('.unpinned', (els) => els.map((e) => e.dataset.node));
console.log('虚框节点:', JSON.stringify(dashed), 'driver:', hasDriver);

console.log('URL:', url);
await browser.close();
await server.closeAllConnections?.();
await server.shutdown().catch(() => {});
rmSync(home, { recursive: true, force: true });
console.log(`done → docs/uiux/${PREFIX}-*.png`);
