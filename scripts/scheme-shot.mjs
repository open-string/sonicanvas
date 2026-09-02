#!/usr/bin/env node
/* scheme-shot — 生成 UI/UX 方案分支的评估截图（密闭 fake daemon + Playwright）。
 * 在各 uiux-* 方案分支上运行，输出该方案的深/浅主题全景 + 状态细节图，
 * 供三方案横向评估（docs/uiux-evaluation.md）取材。
 * 用法：SCHEME=a node scripts/scheme-shot.mjs  → docs/scheme-a-*.png
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const SCHEME = process.env.SCHEME || 'x';

function loadPlaywright() {
  const candidates = [process.env.PLAYWRIGHT_MODULE_DIR, join(ROOT, 'node_modules')].filter(Boolean);
  for (const dir of candidates) {
    try { return createRequire(join(dir, 'package.json'))('playwright'); } catch { /* 下一个 */ }
  }
  console.error('需要 playwright：npm i -D playwright && npx playwright install chromium');
  process.exit(2);
}

const { startServer } = await import(pathToFileURL(join(ROOT, 'src', 'api', 'server.js')).href);
const { PluginCatalog } = await import(pathToFileURL(join(ROOT, 'src', 'core', 'plugins.js')).href);

const REVERB = {
  path: '/Library/Audio/Plug-Ins/CLAP/DragonflyHallReverb.clap', format: 'clap',
  id: 'michaelwillis.dragonfly.hall', name: 'Hall Reverb', vendor: 'Dragonfly', version: '3.2.10',
  inChannels: 2, outChannels: 2, latency: 0,
  params: [
    { id: 0, name: 'Dry Level', module: '', min: 0, max: 100, default: 80, flags: 0 },
    { id: 1, name: 'Late Level', module: '', min: 0, max: 100, default: 20, flags: 0 },
  ],
};

const home = mkdtempSync(join(tmpdir(), 'sonicanvas-shot-'));
const HELPER = [process.execPath, join(ROOT, 'test', 'fixtures', 'fake-audio-helper.mjs')];
const catalog = new PluginCatalog({ helper: '/nonexistent', ttlMs: 60000 });
catalog._scan = async () => {
  const result = { plugins: [REVERB], scannedAt: Date.now(), error: null };
  catalog._cache = result;
  return result;
};
const { server, url, engine } = await startServer({
  port: 0, home, webRoot: join(ROOT, 'web'), helperCmd: HELPER, plugins: catalog, firstRunSeed: false,
});

const p = engine.addProfile({ name: 'Podcast', active: true });
const app = engine.addNode(p.id, { kind: 'application', app: 'Music', pinned: true, x: 60, y: 90 });
const mic = engine.addNode(p.id, { kind: 'input', device: { id: 'hw_fake_mic_in', name: 'USB Microphone' }, pinned: true, volume: 0.85, x: 60, y: 430 });
const mix = engine.addNode(p.id, { kind: 'mixer', name: 'Show Mix', inChannels: 2, pinned: true, x: 430, y: 240 });
const rev = engine.addNode(p.id, { kind: 'plugin', plugin: REVERB, pluginParams: { 0: 80, 1: 20 }, pinned: true, x: 790, y: 90 });
const rec = engine.addNode(p.id, { kind: 'recorder', name: 'Episode Recorder', inChannels: 2, pinned: true, x: 790, y: 480 });
const out = engine.addNode(p.id, { kind: 'device', device: { id: 'hw_fake_speakers_out', name: 'Studio Monitors' }, pinned: true, volume: 0.9, x: 1120, y: 240 });
engine.addEdge(p.id, { from: { node: app.id, ch: 0 }, to: { node: mix.id, ch: 0 } });
engine.addEdge(p.id, { from: { node: app.id, ch: 1 }, to: { node: mix.id, ch: 1 } });
engine.addEdge(p.id, { from: { node: mic.id, ch: 0 }, to: { node: mix.id, ch: 0 } });
engine.addEdge(p.id, { from: { node: mic.id, ch: 1 }, to: { node: mix.id, ch: 1 } });
engine.addEdge(p.id, { from: { node: mix.id, ch: 0 }, to: { node: rev.id, ch: 0 } });
engine.addEdge(p.id, { from: { node: rev.id, ch: 0 }, to: { node: out.id, ch: 0 } });
engine.addEdge(p.id, { from: { node: rev.id, ch: 1 }, to: { node: out.id, ch: 1 } });
engine.addEdge(p.id, { from: { node: mix.id, ch: 0 }, to: { node: rec.id, ch: 0 } });
engine.addEdge(p.id, { from: { node: mix.id, ch: 0 }, to: { node: rec.id, ch: 1 } });
engine.updatePreferences({ autoOnboard: false });
// 播放中的应用节点（FakeMusic）：展示 端口合并（红环徽标 + 红线锚同端口）与 AutoLife 自动上画布
const appN = engine.addNode(p.id, { kind: 'application', app: 'FakeMusic', pinned: true, x: 690, y: 560 });
void appN;

const { chromium } = loadPlaywright();
const browser = await chromium.launch({ headless: true });
const shots = [
  { lang: 'zh', theme: 'dark', file: `scheme-${SCHEME}-zh-dark.png` },
  { lang: 'zh', theme: 'light', file: `scheme-${SCHEME}-zh-light.png` },
];
for (const s of shots) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 820 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  await page.addInitScript(([l, th]) => {
    localStorage.setItem('sonicanvas-settings', JSON.stringify({ flowAnim: true, meters: true, autoOnboard: false, selfNode: false, theme: th, lang: l }));
  }, [s.lang, s.theme]);
  await page.goto(url, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1800); // 电平/流动动画就位
  await page.screenshot({ path: join(ROOT, 'docs', s.file) });
  // 第二张：选中混音器节点（触发选中态 / 检查器等上下文 UI）
  const card = page.locator('.pnode.kind-mixer');
  if (await card.count()) {
    await card.click({ position: { x: 60, y: 12 } });
    await page.waitForTimeout(600);
    await page.screenshot({ path: join(ROOT, 'docs', s.file.replace('.png', '-selected.png')) });
  }
  await ctx.close();
  console.log('→ docs/' + s.file);
}
await browser.close();
server.closeAllConnections?.();
await server.shutdown().catch(() => {});
rmSync(home, { recursive: true, force: true });
process.exit(0);
