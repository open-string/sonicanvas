#!/usr/bin/env node
/* polish-shot — 打磨轮取证截图（docs/uiux/polish-*.png）：
 * 顶栏编辑簇与缩放条分离 / 应用节点端口合并（红环+红线同端口）/ 任务启动页 /
 * 常见空态任务入口 / HUD 进度与庆祝态。密闭 fake daemon + Playwright。
 * 主题切换用「全新页面」——同一页面叠加 addInitScript 的注册顺序不可靠。 */
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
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
const home = mkdtempSync(join(tmpdir(), 'sc-polish-'));
const { server, url, engine } = await startServer({
  port: 0, home, webRoot: join(ROOT, 'web'),
  helperCmd: [process.execPath, join(ROOT, 'test', 'fixtures', 'fake-audio-helper.mjs')],
});
engine.updatePreferences({ autoOnboard: false, allowDeleteActive: true });

const { chromium } = loadPlaywright();
const browser = await chromium.launch({ headless: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 820 }, deviceScaleFactor: 2 });
let page = await ctx.newPage();
const openWith = async (lang, theme) => {
  await page.addInitScript(([l, th]) => {
    localStorage.setItem('sonicanvas-settings', JSON.stringify({ flowAnim: true, meters: true, autoOnboard: false, selfNode: false, theme: th, lang: l }));
    localStorage.removeItem('sonicanvas-goal');
  }, [lang, theme]);
};
const shot = (name) => page.screenshot({ path: join(OUT, name) });

// ---- 1. 任务启动页（无 Profile hero）----
await openWith('zh', 'light');
const p0 = engine.addProfile({ name: 'Demo', active: true });
engine.addNode(p0.id, { kind: 'mixer', pinned: true, x: 60, y: 60 });
await page.goto(url, { waitUntil: 'networkidle' });
await page.waitForTimeout(1200);
await page.evaluate(async () => {
  const snap = await (await fetch('/api/profiles')).json();
  for (const x of snap.data.profiles) await fetch(`/api/profiles/${x.id}`, { method: 'DELETE' });
});
await page.waitForTimeout(900);
await shot('polish-hero-light.png');

// ---- 2. 常见空态（canvas-empty：启动页变体 = 一键试听 + 三任务卡）----
await page.evaluate(async () => {
  await fetch('/api/profiles', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Profile 1', active: true }) });
});
await page.waitForTimeout(900);
await shot('polish-canvas-tasks-light.png');

// ---- 3. 工作台全景（深色）：顶栏编辑簇分离 + 端口合并（播放中应用卡红环+红线锚同端口）----
await page.close();
page = await ctx.newPage();
await openWith('zh', 'dark');
await page.goto(url, { waitUntil: 'networkidle' });
await page.waitForTimeout(1200);
await page.evaluate(async () => {
  const snap = await (await fetch('/api/profiles')).json();
  const p = snap.data.profiles[0];
  await fetch(`/api/profiles/${p.id}/nodes`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind: 'input', device: { id: 'hw_fake_mic_in', name: 'Fake Mic' }, pinned: true, x: 40, y: 60 }) });
  await fetch(`/api/profiles/${p.id}/nodes`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind: 'mixer', name: 'Main Mix', pinned: true, x: 420, y: 60 }) });
  await fetch(`/api/profiles/${p.id}/nodes`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind: 'device', device: { id: 'hw_fake_speakers_out', name: 'Speakers' }, pinned: true, x: 800, y: 60 }) });
  const snap0 = await (await fetch('/api/profiles')).json();
  const p0 = snap0.data.profiles[0];
  const nid = (k) => p0.nodes.find((n) => n.kind === k)?.id;
  for (const [f, t] of [['input', 'mixer'], ['mixer', 'device']]) {
    await fetch(`/api/profiles/${p0.id}/edges`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: { node: nid(f), ch: 0 }, to: { node: nid(t), ch: 0 } }) });
    await fetch(`/api/profiles/${p0.id}/edges`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: { node: nid(f), ch: 1 }, to: { node: nid(t), ch: 1 } }) }).catch(() => {}); // 单出端口节点 ch1 越界属预期
  }
});
await page.waitForTimeout(1400); // AutoLife 上 FakeMusic（播放中 → 端口合并红环 + 红线）
await shot('polish-workspace-dark.png');

// ---- 4. HUD 进度态：新建空 Profile → 点「录制应用」任务卡（建录音机 + 弹应用选择）→ Escape ----
// → 画布 = 录音机 + AutoLife 上的 FakeMusic（无连线）→ HUD 进度未完
await page.evaluate(async () => {
  await fetch('/api/profiles', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: '录音任务', active: true }) });
});
await page.waitForTimeout(600);
await page.click('#profile-select');
await page.waitForTimeout(300);
await page.locator('.pr-row', { hasText: '录音任务' }).click({ force: true });
await page.waitForTimeout(700);
const pill = page.locator('.canvas-empty .template-card', { hasText: '录制应用' });
await pill.click({ timeout: 2500 }).catch(async () => {
  // 输了竞速（AutoLife 已往新 Profile 放节点 → 空态不在）：清空后抢在下一跳前再点
  await page.evaluate(async () => {
    const snap = await (await fetch('/api/profiles')).json();
    const p = snap.data.profiles.find((x) => x.name === '录音任务');
    for (const n of p.nodes) await fetch(`/api/profiles/${p.id}/nodes/${n.id}`, { method: 'DELETE' });
  });
  await pill.click({ timeout: 3000 });
});
await page.waitForTimeout(1000);
await page.keyboard.press('Escape');
await page.waitForTimeout(600);
await shot('polish-hud-progress-dark.png');

await browser.close();
server.closeAllConnections?.();
await server.shutdown().catch(() => {});
rmSync(home, { recursive: true, force: true });
console.log('→ docs/uiux/polish-*.png');
process.exit(0);
