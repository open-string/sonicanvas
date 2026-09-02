#!/usr/bin/env node
/* hud-dock-shot — 视觉取证：引导 HUD 停靠左旁栏后，画布左上 (36,0) 原点节点（AutoLife
 * 左泳道起点）与展开 HUD 同屏互不遮挡。密闭 fake daemon + Playwright，一次性脚本。
 * 用法：node scripts/hud-dock-shot.mjs  → gui-test-screenshots/hud-dock-check.png */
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

const { chromium } = loadPlaywright();
const { startServer } = await import(pathToFileURL(join(ROOT, 'src', 'api', 'server.js')).href);

const home = mkdtempSync(join(tmpdir(), 'hud-shot-'));
const HELPER = [process.execPath, join(ROOT, 'test', 'fixtures', 'fake-audio-helper.mjs')];
const { server, url, engine } = await startServer({
  port: 0, home, webRoot: join(ROOT, 'web'), helperCmd: HELPER,
  firstRunSeed: false,
});
engine.updatePreferences({ autoOnboard: false, allowDeleteActive: true });
const p = engine.addProfile({ name: 'HUD 停靠验证', active: true });
// 复现原遮挡场景：左泳道顶点 (36,0) 的节点（AutoLife 放置原点）+ 目标清单挂 record-app（三步未完成 → HUD 展开）
engine.addNode(p.id, { kind: 'mixer', name: '左泳道顶点 (36,0)', pinned: true, x: 36, y: 0 });
engine.addNode(p.id, { kind: 'recorder', name: '录音机', inChannels: 2, pinned: true, x: 420, y: 60 });

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1360, height: 800 } });
await page.goto(url + '/');
await page.evaluate((pid) => {
  localStorage.setItem('sonicanvas-goal', JSON.stringify({ [pid]: 'record-app' }));
  localStorage.setItem('sonicanvas-settings', JSON.stringify({ flowAnim: true, meters: true, autoOnboard: false, selfNode: false, theme: 'light', lang: 'zh' }));
}, p.id);
await page.reload();
await page.waitForSelector('#goal-hud:not([hidden])', { timeout: 5000 });
await page.waitForSelector('.pnode, .card', { timeout: 5000 });
await page.waitForTimeout(600); // 等 HUD 步进/节点卡渲染稳定

const overlap = await page.evaluate(() => {
  const hud = document.getElementById('goal-hud');
  const a = hud.getBoundingClientRect();
  return [...document.querySelectorAll('.card, .pnode')].some((el) => {
    const b = el.getBoundingClientRect();
    return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
  });
});
const out = join(ROOT, 'gui-test-screenshots', 'hud-dock-check.png');
await page.screenshot({ path: out });
console.log(`HUD 与节点重叠: ${overlap}（期望 false）\n截图: ${out}`);

await browser.close();
server.closeAllConnections?.();
await server.shutdown().catch(() => {});
rmSync(home, { recursive: true, force: true });
process.exit(overlap ? 1 : 0);
