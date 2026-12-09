#!/usr/bin/env node
/* readme-shot — 生成 README 用的画布截图：docs/media/canvas-{en,zh}-{light,dark}.png（2880×1640）。
 * 与 gui-test 同一套密闭环境（bin/sonicanvasd + fake-audio-helper + 注入的插件扫描结果），
 * 但换成真实场景命名（播客采集：远程嘉宾 + 麦克风 → 混音 → 混响 → 监听 / 录音），中英文各用本语言的节点名。
 * 截图里不出现任何真实产品的名称或图标：音源用通用的“远程嘉宾”应用节点，取不到图标时界面回退为通用图形。
 * 用法：npm run build:control && node scripts/readme-shot.mjs
 * 依赖 playwright（或 playwright-core）：本仓库 node_modules，或 PLAYWRIGHT_MODULE_DIR 指向含它的 node_modules；
 * CHROMIUM 可指定浏览器可执行文件。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const OUT = join(ROOT, 'docs', 'media');

function loadPlaywright() {
  const dirs = [process.env.PLAYWRIGHT_MODULE_DIR, join(ROOT, 'node_modules')].filter(Boolean);
  for (const dir of dirs) for (const name of ['playwright', 'playwright-core']) {
    try { return createRequire(join(dir, 'package.json'))(name); } catch { /* 下一个 */ }
  }
  console.error('需要 playwright：npm i -D playwright && npx playwright install chromium（或设置 PLAYWRIGHT_MODULE_DIR）');
  process.exit(2);
}

const REVERB = {
  path: '/Library/Audio/Plug-Ins/CLAP/DragonflyHallReverb.clap', format: 'clap',
  id: 'michaelwillis.dragonfly.hall', name: 'Hall Reverb', vendor: 'Dragonfly', version: '3.2.10',
  inChannels: 2, outChannels: 2, latency: 0,
  params: [
    { id: 0, name: 'Dry Level', module: '', min: 0, max: 100, default: 80, flags: 0 },
    { id: 1, name: 'Late Level', module: '', min: 0, max: 100, default: 20, flags: 0 },
  ],
};

const NAMES = {
  en: { profile: 'Podcast', app: 'Remote Guest', mic: 'USB Microphone', mix: 'Show Mix', rec: 'Episode Recorder', out: 'Studio Monitors' },
  zh: { profile: '播客', app: '远程嘉宾', mic: 'USB 麦克风', mix: '节目混音', rec: '节目录音', out: '监听音箱' },
};

/** REST 信封客户端（{ok,data} → data）。 */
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

/** 起一个密闭 daemon，返回 { url, stop }。 */
async function startDaemon() {
  const bin = join(ROOT, 'bin', 'sonicanvasd');
  if (!existsSync(bin)) { console.error('bin/sonicanvasd 不存在 — 先构建：npm run build:control'); process.exit(2); }
  const home = mkdtempSync(join(tmpdir(), 'sonicanvas-shot-'));
  const plugins = join(home, 'fake-plugins.json');
  writeFileSync(plugins, JSON.stringify({ plugins: [REVERB] }));
  // --no-autolife：不让 fake helper 里正在发声的 FakeMusic / FakeCall 自动上画布
  const proc = spawn(bin, ['serve', '--port', '0', '--no-seed', '--no-autolife'], {
    env: {
      ...process.env,
      SONICANVAS_HOME: home,
      SONICANVAS_AUDIO_HELPER: `${process.execPath} ${join(ROOT, 'test', 'fixtures', 'fake-audio-helper.mjs')}`,
      SONICANVAS_PLUGIN_SCAN_JSON: plugins,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let url = null;
  proc.stdout.on('data', (d) => { url ??= String(d).match(/listening on (http:\/\/[\d.]+:\d+)/)?.[1] ?? null; });
  for (const t0 = Date.now(); !url && Date.now() - t0 < 20000;) {
    await new Promise((r) => setTimeout(r, 100));
    if (proc.exitCode !== null) { console.error('daemon 提前退出'); process.exit(2); }
  }
  if (!url) { console.error('daemon 20s 内未就绪'); process.exit(2); }
  // daemon 不理会 SIGTERM：等一会儿，仍在就 SIGKILL（fake helper 随之退出）
  const stop = async () => {
    const exited = new Promise((r) => proc.once('exit', r));
    proc.kill('SIGTERM');
    const t = setTimeout(() => proc.kill('SIGKILL'), 1500);
    await exited;
    clearTimeout(t);
    rmSync(home, { recursive: true, force: true });
  };
  return { url, stop };
}

/** 播客场景：远程嘉宾（会议软件里的通话音频，未播放，虚线）+ 麦克风 → 混音 → 混响 → 监听；混音 → 录音。
 * 应用名故意不对应任何真实应用，daemon 取不到图标，卡片显示通用应用图形。 */
async function seed(base, n) {
  const p = await rest(base, 'POST', '/api/profiles/import', { profile: {
    name: n.profile,
    nodes: [
      { id: 'app', kind: 'application', ref: { id: `app:${n.app}`, name: n.app }, channels: 2, params: { pinned: true }, x: 60, y: 90 },
      { id: 'mic', kind: 'input', ref: { id: 'hw_fake_mic_in', name: n.mic }, channels: 2, params: { volume: 0.85, pinned: true }, x: 60, y: 430 },
      { id: 'mix', kind: 'mixer', params: { name: n.mix, pinned: true }, inChannels: 2, channels: 1, x: 430, y: 240 },
      { id: 'rev', kind: 'plugin', ref: { id: `clap:${REVERB.path}#${REVERB.id}`, format: 'clap', name: REVERB.name, path: REVERB.path, pluginId: REVERB.id, vendor: REVERB.vendor, version: REVERB.version }, channels: 2, inChannels: 2, params: { name: REVERB.name, pinned: true, pluginParams: { 0: 80, 1: 20 } }, x: 790, y: 90 },
      { id: 'rec', kind: 'recorder', ref: { id: 'recorder', name: n.rec }, channels: 2, inChannels: 2, params: { name: n.rec, pinned: true }, x: 790, y: 480 },
      { id: 'out', kind: 'device', ref: { id: 'hw_fake_speakers_out', name: n.out }, channels: 2, params: { volume: 0.9, pinned: true }, x: 1120, y: 240 },
    ],
    edges: [
      ['app', 0, 'mix', 0], ['app', 1, 'mix', 1], ['mic', 0, 'mix', 0], ['mic', 1, 'mix', 1],
      ['mix', 0, 'rev', 0], ['rev', 0, 'out', 0], ['rev', 1, 'out', 1], ['mix', 0, 'rec', 0], ['mix', 0, 'rec', 1],
    ].map(([a, ac, b, bc], i) => ({ id: `e${i}`, from: { node: a, ch: ac }, to: { node: b, ch: bc } })),
  } });
  await rest(base, 'POST', `/api/profiles/${p.id}/activate`);
  await rest(base, 'PUT', '/api/preferences', { autoOnboard: false });
  await new Promise((r) => setTimeout(r, 300)); // 等偏好事件落地
}

mkdirSync(OUT, { recursive: true });
const { chromium } = loadPlaywright();
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM || undefined });
for (const lang of ['en', 'zh']) {
  const daemon = await startDaemon();
  try {
    await seed(daemon.url, NAMES[lang]);
    for (const theme of ['light', 'dark']) {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 820 }, deviceScaleFactor: 2 });
      const page = await ctx.newPage();
      await page.addInitScript(([l, th]) => {
        localStorage.setItem('sonicanvas-settings', JSON.stringify({ flowAnim: true, meters: true, autoOnboard: false, quickTourSeen: true, selfNode: false, theme: th, lang: l }));
      }, [lang, theme]);
      // 不等 networkidle：SSE 与电平轮询让网络一直忙
      await page.goto(daemon.url, { waitUntil: 'load' });
      await page.waitForFunction(() => document.querySelectorAll('.node-title').length >= 6, null, { timeout: 15000 });
      await page.waitForTimeout(2500); // 电平/流动动画就位
      const file = `canvas-${lang}-${theme}.png`;
      await page.screenshot({ path: join(OUT, file) });
      await ctx.close();
      console.log('→ docs/media/' + file);
    }
  } finally {
    await daemon.stop();
  }
}
await browser.close();
process.exit(0);
