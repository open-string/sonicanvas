#!/usr/bin/env node
/* readme-shot — 生成 README 用的画布截图（密闭 fake daemon + 像样的节点命名）。
 * gui-test 的种子节点带 “Fake …” 名称（测试语义），直接截图观感像测试环境；
 * 这里用同一套密闭 harness 但换成真实场景命名（播客采集：应用 + 麦克风 → 混音 → 混响 → 录音/输出）。
 * 用法：node scripts/readme-shot.mjs   → docs/canvas-en-light.png
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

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

const { chromium } = loadPlaywright();
const browser = await chromium.launch({ headless: true });
const shots = [
  { lang: 'en', theme: 'light', file: 'canvas-en-light.png' },
  { lang: 'zh', theme: 'dark', file: 'canvas-zh-dark.png' },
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
  await ctx.close();
  console.log('→ docs/' + s.file);
}
await browser.close();
server.closeAllConnections?.();
await server.shutdown().catch(() => {});
rmSync(home, { recursive: true, force: true });
process.exit(0);
