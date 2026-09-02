import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkBundledDriver, installBundledDriver, driverDigest, bundledDriverPath, DRIVER_NAME } from '../src/core/driver.js';
import { setupBundledDriver } from '../src/api/server.js';

/** 造一个假驱动 bundle（主二进制内容决定版本指纹）。 */
function mkDriver(root, bin) {
  const dir = join(root, DRIVER_NAME, 'Contents/MacOS');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SonicanvasVirtualAudio'), bin);
  return join(root, DRIVER_NAME);
}

test('checkBundledDriver：absent（源码树无随包驱动 → 开发模式 no-op）', () => {
  const root = mkdtempSync(join(tmpdir(), 'sc-drv-'));
  try {
    assert.equal(checkBundledDriver(root, join(root, 'hal')), 'absent');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('checkBundledDriver：current（已装同版）/ needs-install（缺失·异版·残缺）', () => {
  const root = mkdtempSync(join(tmpdir(), 'sc-drv-'));
  const hal = join(root, 'hal');
  try {
    mkDriver(root, 'BIN-v1');
    mkdirSync(hal, { recursive: true });
    assert.equal(checkBundledDriver(root, hal), 'needs-install', '系统未装');

    mkDriver(hal, 'BIN-v1');
    assert.equal(checkBundledDriver(root, hal), 'current', '同一二进制 = 已是最新');

    mkDriver(hal, 'BIN-v2');
    assert.equal(checkBundledDriver(root, hal), 'needs-install', '版本不一致（升级重装）');

    rmSync(join(hal, DRIVER_NAME), { recursive: true, force: true });
    mkdirSync(join(hal, DRIVER_NAME), { recursive: true }); // 残缺 bundle（无主二进制）→ 重装
    assert.equal(checkBundledDriver(root, hal), 'needs-install');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('driverDigest / bundledDriverPath：指纹随二进制内容变化', () => {
  const root = mkdtempSync(join(tmpdir(), 'sc-drv-'));
  try {
    const p = mkDriver(root, 'A');
    assert.equal(bundledDriverPath(root), p);
    assert.equal(driverDigest(p), driverDigest(p));
    const d1 = driverDigest(p);
    mkDriver(root, 'B');
    assert.notEqual(driverDigest(p), d1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('installBundledDriver：absent/current 幂等，不触发安装命令', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sc-drv-'));
  const hal = join(root, 'hal');
  let calls = 0;
  const run = async () => { calls++; return { code: 0, err: '' }; };
  try {
    // 开发模式：源码树无随包驱动 → no-op
    assert.equal((await installBundledDriver({ appRoot: root, halDir: hal, run })).status, 'absent');
    // 已装同版 → no-op
    mkDriver(root, 'v1');
    mkDriver(hal, 'v1');
    assert.equal((await installBundledDriver({ appRoot: root, halDir: hal, run })).status, 'current');
  } finally { rmSync(root, { recursive: true, force: true }); }
  assert.equal(calls, 0, 'absent/current 均不应弹出管理员安装');
});

test('installBundledDriver：needs-install → osascript 管理员安装（installed/canceled/failed）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sc-drv-'));
  const hal = join(root, 'hal');
  try {
    mkDriver(root, 'v1');
    mkdirSync(hal, { recursive: true });

    const seen = [];
    const mkRun = (code, err) => async (cmd, args) => {
      seen.push({ cmd, args });
      return { code, err };
    };

    // 成功安装：osascript 一条命令，脚本含源/目标路径与 killall coreaudiod
    const r1 = await installBundledDriver({ appRoot: root, halDir: hal, run: mkRun(0, '') });
    assert.equal(r1.status, 'installed');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].cmd, '/usr/bin/osascript');
    const script = seen[0].args[1];
    assert.match(script, /with administrator privileges/);
    assert.match(script, new RegExp(hal.replaceAll('/', '\\/')));
    assert.match(script, /killall coreaudiod/);
    assert.match(script, /cp -R/);

    // 用户取消管理员授权（osascript -128）
    const r2 = await installBundledDriver({ appRoot: root, halDir: hal, run: mkRun(1, 'Execution Error: User canceled. (-128)') });
    assert.equal(r2.status, 'canceled');

    // 其它失败
    const r3 = await installBundledDriver({ appRoot: root, halDir: hal, run: mkRun(1, 'cp: Permission denied') });
    assert.equal(r3.status, 'failed');
    assert.match(r3.error, /Permission denied/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

/* ---- setupBundledDriver：启动编排（每次启动比对；首启种子只在零 Profile 执行） ---- */

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const mkOpts = (over = {}) => ({
  appRoot: '/fake/app', hardware: {}, firstRunSeed: true,
  seedFirstRun: async () => {}, pushEvent: () => {},
  check: () => 'needs-install',
  install: async () => ({ status: 'installed' }),
  seedDelayMs: 5,
  ...over,
});

test('setupBundledDriver：老用户（已有 Profile）驱动缺失/版本更新 → 启动即安装，不播种', async () => {
  let installed = 0, seeded = 0;
  const r = await setupBundledDriver(mkOpts({
    engine: { profiles: { size: 9 } },
    seedFirstRun: async () => { seeded++; },
    install: async () => { installed++; return { status: 'installed' }; },
  }));
  assert.equal(r.status, 'install-started', '安装异步跑，不阻断 listen');
  await delay(30);
  assert.equal(installed, 1, '老用户启动即安装（曾锁死首启门：有 Profile 永远不装/不更新）');
  assert.equal(seeded, 0, '已有画布不动');
});

test('setupBundledDriver：全新安装（零 Profile）需装 → 装完缓一拍再播种', async () => {
  let installed = 0, seeded = 0;
  const r = await setupBundledDriver(mkOpts({
    engine: { profiles: { size: 0 } },
    seedFirstRun: async () => { seeded++; },
    install: async () => { installed++; return { status: 'installed' }; },
    seedDelayMs: 10,
  }));
  assert.equal(r.status, 'install-started');
  assert.equal(seeded, 0, '驱动未落定不播种（coreaudiod 恢复期）');
  await delay(50);
  assert.equal(installed, 1);
  assert.equal(seeded, 1, '装完缓一拍播种');
});

test('setupBundledDriver：current 不安装，零 Profile 直接播种；absent 同路径', async () => {
  let installed = 0, seeded = 0;
  const r = await setupBundledDriver(mkOpts({
    engine: { profiles: { size: 0 } },
    seedFirstRun: async () => { seeded++; },
    check: () => 'current',
    install: async () => { installed++; return { status: 'current' }; },
  }));
  assert.equal(r.status, 'current');
  assert.equal(installed, 0);
  assert.equal(seeded, 1, '已是最新 → 直接播种');
});

test('setupBundledDriver：安装失败不冒泡（事件日志兜底）；无硬件核整个跳过', async () => {
  let seeded = 0;
  const events = [];
  const r1 = await setupBundledDriver(mkOpts({
    engine: { profiles: { size: 3 } },
    seedFirstRun: async () => { seeded++; },
    pushEvent: (m) => events.push(m),
    install: async () => { throw new Error('boom'); },
  }));
  assert.equal(r1.status, 'install-started');
  await delay(30);
  assert.ok(events.some((m) => /驱动安装失败/.test(m)), '失败进事件日志');
  const r2 = await setupBundledDriver(mkOpts({
    hardware: null, engine: { profiles: { size: 0 } },
    seedFirstRun: async () => { seeded++; },
    check: () => 'needs-install',
  }));
  assert.equal(r2.status, 'skipped', '无音频核（测试/配置模式）不装驱动不播种');
  assert.equal(seeded, 0);
});
