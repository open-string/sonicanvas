#!/usr/bin/env node
/* interact — 用户视角交互体验：拖拽节点、端口连线、框选、Profile 切换、模板、滑杆。
 * 用法: node scripts/interact.mjs <scenario>
 */
import { mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const SHOT = join(ROOT, 'gui-test-screenshots', 'explore');
mkdirSync(SHOT, { recursive: true });

const pw = createRequire(join(process.env.HOME || '', 'lab', 'weave', 'node_modules', 'package.json'))('playwright');
const { chromium } = pw;
const BASE = process.env.BASE || 'http://127.0.0.1:17788';
const name = process.argv[2] || 'all';
let n = 0;
const errors = [];

const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })).newPage();
page.on('console', m => { if (m.type() === 'error') errors.push(`[console] ${m.text()}`); });
page.on('pageerror', e => errors.push(`[pageerror] ${e.message}`));
const shot = async (label) => { const f = join(SHOT, `i-${name}-${String(++n).padStart(2, '0')}-${label}.png`); await page.screenshot({ path: f }); console.log('📸', f); };
const log = (...a) => console.log(...a);
const nodeBox = async (sel) => page.locator(sel).boundingBox();
const sleep = ms => page.waitForTimeout(ms);

const S = {
  /* 拖动 QQMusic 节点到 External Headphones 上 → 观察挤开 */
  async dragnudge(c) {
    await c.page.goto(c.BASE); await c.sleep(2000);
    const q = await c.nodeBox('.card:has-text("QQMusic")');
    const h = await c.nodeBox('.card:has-text("External Headphones")');
    if (!q || !h) return c.log('节点缺失', !!q, !!h);
    c.log('QQMusic', q.x, q.y, '→ Headphones', h.x, h.y);
    await c.page.mouse.move(q.x + 60, q.y + 12);
    await c.page.mouse.down();
    await c.page.mouse.move(h.x + 40, h.y + 40, { steps: 12 });
    await c.sleep(300);
    await c.shot('drag-over-target');
    await c.page.mouse.up();
    await c.sleep(600);
    await c.shot('drop-nudge-result');
    const nodes = await c.page.$$eval('.card, .pnode', els => els.map(e => ({ t: e.querySelector('.node-title,.pnode-title')?.textContent, l: e.style.left, tp: e.style.top })));
    c.log('结果布局:', JSON.stringify(nodes));
  },
  /* 框选多个节点后拖动整组 */
  async marquee(c) {
    await c.page.goto(c.BASE); await c.sleep(2000);
    await c.page.mouse.move(20, 200); await c.page.mouse.down();
    await c.page.mouse.move(1400, 620, { steps: 10 });
    await c.sleep(200);
    await c.shot('marquee-box');
    await c.page.mouse.up();
    await c.sleep(400);
    await c.shot('marquee-selected');
    const sel = await c.page.$$eval('.card.selected, .pnode.selected', els => els.map(e => e.querySelector('.node-title,.pnode-title')?.textContent));
    c.log('选中:', sel.join(','), `(${sel.length} 个)`);
  },
  /* Profile 胶囊：切换到另一 profile */
  async profile(c) {
    await c.page.goto(c.BASE); await c.sleep(2000);
    await c.page.click('#profile-capsule');
    await c.sleep(500);
    await c.shot('profile-menu');
  },
  /* 端口连线：QQMusic out1 → MacBook Speakers in（先删已有？直接连） */
  async connect(c) {
    await c.page.goto(c.BASE); await c.sleep(2000);
    const ports = await c.page.$$eval('.port', els => els.map(e => ({ node: e.dataset.node?.slice(0, 8), dir: e.dataset.dir, ch: e.dataset.ch, r: e.getBoundingClientRect().toJSON() })));
    c.log('端口数:', ports.length);
    const out = ports.find(p => p.dir === 'out' && p.node === 'nd_bf6d6');
    const inn = ports.find(p => p.dir === 'in' && p.node === 'nd_30736');
    if (!out || !inn) return c.log('端口缺失', JSON.stringify({ out: !!out, inn: !!inn }));
    await c.page.mouse.move(out.r.x + out.r.width / 2, out.r.y + out.r.height / 2);
    await c.page.mouse.down();
    await c.page.mouse.move(inn.r.x + inn.r.width / 2, inn.r.y + inn.r.height / 2, { steps: 15 });
    await c.sleep(250);
    await c.shot('connect-dragging');
    await c.page.mouse.up();
    await c.sleep(800);
    await c.shot('connect-done');
    const flows = await c.page.$$eval('#flow-svg g', gs => gs.map(g => g.getAttribute('aria-label')));
    c.log('连线:', JSON.stringify(flows, null, 1));
  },
  /* 音量滑杆 + 静音按钮 */
  async volume(c) {
    await c.page.goto(c.BASE); await c.sleep(2000);
    const sl = c.page.locator('.card:has-text("QQMusic") input[type=range]').first();
    if (!await sl.count()) return c.log('无滑杆');
    const box = await sl.boundingBox();
    await c.page.mouse.click(box.x + box.width * 0.2, box.y + box.height / 2);
    await c.sleep(600);
    await c.shot('volume-set-20');
    const pct = await c.page.locator('.card:has-text("QQMusic")').first().textContent();
    c.log('QQMusic 卡片文本:', pct?.replace(/\s+/g, ' ').slice(0, 120));
  },
  /* 主题切换（设置 → 深色） */
  async theme(c) {
    await c.page.goto(c.BASE); await c.sleep(1500);
    await c.page.click('#topbar-menu-btn'); await c.sleep(300);
    await c.page.click('#menu-settings');
    await c.sleep(500);
    await c.shot('settings');
    await c.page.click('#settings-layer [data-action=set-theme][data-theme=dark]').catch(e => c.log('主题按钮点击失败', e.message.split('\n')[0]));
    await c.sleep(600);
    await c.shot('theme-dark');
    await c.page.keyboard.press('Escape');
  },
/* 模板新建 profile */
  async template(c) {
    await c.page.goto(c.BASE); await c.sleep(2000);
    await c.page.click('#profile-capsule'); await c.sleep(500);
    await c.sleep(400);
    const newBtn = await c.page.$('.popover [data-action=prf-new], .popover .pop-foot button');
    if (!newBtn) { await c.shot('profile-menu-open'); const rows = await c.page.$$eval('.popover .pr-row', els => els.map(e => e.textContent.replace(/\s+/g,' ').trim())); c.log('rows:', JSON.stringify(rows)); return; }
    await newBtn.click(); await c.sleep(500);
    await c.shot('template-list');
    const card = await c.page.$('.popover .pop-item[data-action=template]');
    if (card) { await card.click(); await c.sleep(1500); await c.shot('template-applied'); const nodes = await c.page.$$eval('.card,.pnode', els => els.length); c.log('新 profile 节点数:', nodes); }
  },
  /* 录音机 REC 体验：点击录音机节点的 REC */
  async rec(c) {
    await c.page.goto(c.BASE); await c.sleep(2000);
    const btn = await c.page.$('.pnode:has-text("录音机") [data-action=rec], .pnode:has-text("录音机") .rec-btn, .pnode.kind-recorder button');
    if (!btn) return c.log('无 REC 按钮');
    await btn.click(); await c.sleep(1200);
    await c.shot('recording');
    const txt = await c.page.evaluate(() => document.querySelector('.pnode.kind-recorder')?.textContent?.replace(/\s+/g,' '));
    c.log('录音机卡片:', txt);
    await btn.click(); await c.sleep(800);
    await c.shot('rec-stopped');
  },
  /* 边删除：悬停用户连线找断开按钮 */
  async edgeDel(c) {
    await c.page.goto(c.BASE); await c.sleep(2000);
    const hit = await c.page.$('.flow-hit');
    if (!hit) return c.log('无可删除连线');
    const bb = await hit.boundingBox();
    await c.page.mouse.move(bb.x + bb.width/2, bb.y + bb.height/2);
    await c.sleep(500);
    await c.shot('edge-hover');
    const del = await c.page.$('#flow-tip .tip-del');
    c.log('断开按钮:', !!del);
    if (del) { await del.click(); await c.sleep(600); await c.shot('edge-deleted'); }
  },
  /* en 语言下整体 UI */
  async en(c) {
    await c.page.goto(c.BASE); await c.sleep(1500);
    await c.page.click('#topbar-menu-btn'); await c.sleep(300);
    await c.page.click('#menu-settings'); await c.sleep(400);
    await c.page.click('#settings-layer [data-action=set-lang][data-lang=en]').catch(e=>c.log('lang btn fail', e.message.split('\n')[0]));
    await c.sleep(600);
    await c.page.keyboard.press('Escape'); await c.sleep(300);
    await c.shot('en-canvas');
    const addPh = await c.page.getAttribute('#topbar-search-input', 'placeholder');
    c.log('添加搜索框 placeholder:', addPh);
  },
};

const keys = name === 'all' ? Object.keys(S) : [name];
for (const k of keys) {
  log(`\n===== 场景 ${k} =====`);
  try { await S[k]({ page, shot, log, sleep: ms => page.waitForTimeout(ms), nodeBox, BASE }); }
  catch (e) { log('异常:', e.message); await shot(`${k}-exception`); }
}
if (errors.length) { log('\n页面错误:'); errors.slice(0, 15).forEach(e => log(' ', e)); }
else log('\n无页面 JS 错误');
await browser.close();
/* 追加场景在 S 定义外无法生效 — 占位 */
