#!/usr/bin/env node
/* explore — 用户视角体验脚本：连真实 daemon（BASE，默认 17788），Playwright 驱动。
 * 用法: node scripts/explore.mjs <scenario-name>
 * 场景写在下方 SCENARIOS 表；截图输出 gui-test-screenshots/explore/。
 * 收集页面 console 错误 / 页面异常，末尾汇总。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const SHOT = join(ROOT, 'gui-test-screenshots', 'explore');
mkdirSync(SHOT, { recursive: true });

async function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_MODULE_DIR,
    join(ROOT, 'node_modules'),
    join(process.env.HOME || '', 'lab', 'weave', 'node_modules'),
  ].filter(Boolean);
  for (const dir of candidates) {
    try { return createRequire(join(dir, 'package.json'))('playwright'); } catch {}
  }
  console.error('playwright 未找到'); process.exit(2);
}
const { chromium } = await loadPlaywright();
const BASE = process.env.BASE || 'http://127.0.0.1:17788';
const name = process.argv[2] || 'shot';
let shotN = 0;
const errors = [];

const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })).newPage();
page.on('console', m => { if (m.type() === 'error') errors.push(`[console] ${m.text()}`); });
page.on('pageerror', e => errors.push(`[pageerror] ${e.message}`));

const shot = async (label) => {
  const f = join(SHOT, `${name}-${String(++shotN).padStart(2, '0')}-${label}.png`);
  await page.screenshot({ path: f });
  console.log(`📸 ${f}`);
};
const log = (...a) => console.log(...a);

/* 惰性注入的辅助（每次需要时由场景显式调用；均为只读或用户操作模拟） */
const ctx = { page, shot, log, errors, BASE, ROOT };

const SCENARIOS = {
  /* 首屏 + 画布全览 */
  async overview(c) {
    await c.page.goto(c.BASE);
    await c.page.waitForLoadState('domcontentloaded');
    await c.page.waitForTimeout(2500);
    await c.shot('first-load');
    // 画布信息
    const nodes = await c.page.$$eval('.card, .pnode', els => els.map(e => ({
      id: e.dataset.node, cls: e.className,
      text: e.querySelector('.node-title, .pnode-title')?.textContent,
      left: e.style.left, top: e.style.top,
    })));
    c.log('节点:', JSON.stringify(nodes, null, 1));
    await c.shot('canvas');
  },
  /* 设置弹层 */
  async settings(c) {
    await c.page.goto(c.BASE);
    await c.page.waitForTimeout(1500);
    await c.page.click('#btn-settings, [data-test=settings], .gear, header button[title*=设置], header button[aria-label*=设置]').catch(async e => {
      // 兜底：头部最后一个按钮
      await c.page.click('header .right button:last-child');
    });
    await c.page.waitForTimeout(600);
    await c.shot('settings-open');
    await c.page.keyboard.press('Escape');
    await c.shot('settings-closed');
  },
  /* 添加弹层三分类 */
  async add(c) {
    await c.page.goto(c.BASE);
    await c.page.waitForTimeout(1500);
    await c.page.click('#topbar-search-input').catch(() => {});
    await c.page.waitForTimeout(600);
    await c.shot('add-popover');
    for (const tab of ['应用', '插件']) {
      await c.page.click(`.popover [role=tab]:has-text("${tab}")`).catch(e => c.log(`tab ${tab} 点击失败`, e.message));
      await c.page.waitForTimeout(400);
      await c.shot(`add-tab-${tab}`);
    }
  },
  /* 体验:音量滑杆 + 静音 */
  async volume(c) {
    await c.page.goto(c.BASE);
    await c.page.waitForTimeout(2000);
    const slider = await c.page.$('.node .vol input[type=range], .node input[type=range]');
    if (!slider) { c.log('未找到音量滑杆'); return; }
    const box = await slider.boundingBox();
    await c.page.mouse.click(box.x + box.width * 0.3, box.y + box.height / 2);
    await c.page.waitForTimeout(800);
    await c.shot('volume-30');
  },
};

const fn = SCENARIOS[name];
if (!fn) { console.error(`未知场景 ${name}；可用: ${Object.keys(SCENARIOS).join(', ')}`); process.exit(2); }
try {
  await fn(ctx);
} catch (e) {
  console.error('场景异常:', e.message);
  await shot('exception');
} finally {
  if (errors.length) { console.log('\n页面错误:'); errors.slice(0, 20).forEach(e => console.log(' ', e)); }
  else console.log('\n无页面 JS 错误');
  writeFileSync(join(SHOT, `${name}-errors.json`), JSON.stringify(errors, null, 1));
  await browser.close();
}
