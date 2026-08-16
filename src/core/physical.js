import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join, dirname, basename } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);

const CACHE_MS = 5000;
let cache = { ts: 0, inputs: null, outputs: null };

/* ---------------- 已安装应用（文件系统扫描，供“未运行应用”上画布） ---------------- */

const INSTALLED_CACHE_MS = 60_000;
let installedCache = { ts: 0, apps: null };

/** 读 .app 的可执行名（= CoreAudio 进程表里的应用名，路由按它绑定）。
 *  Info.plist 常为二进制 plist —— 用系统 plutil 转 raw；失败回退 bundle 文件名。 */
async function bundleExecutable(appPath, fallback) {
  try {
    const { stdout } = await run('plutil', ['-extract', 'CFBundleExecutable', 'raw', '-o', '-', join(appPath, 'Contents', 'Info.plist')], { timeout: 2000 });
    const name = stdout.trim();
    if (name && !name.includes('\n')) return name;
  } catch { /* 无 Info.plist / 解析失败 */ }
  return basename(appPath).replace(/\.app$/i, '');
}

/** 扫描 /Applications 与 ~/Applications 下的 .app：[{name, path}]，按名排序去重。
 *  结果缓存 60s（每应用一次 plutil，首次扫描数秒）。 */
export async function listInstalledApps() {
  if (installedCache.apps && Date.now() - installedCache.ts < INSTALLED_CACHE_MS) return installedCache.apps;
  const dirs = ['/Applications', join(homedir(), 'Applications')];
  const paths = [];
  for (const dir of dirs) {
    let entries;
    try { entries = await readdir(dir); } catch { continue; }
    for (const e of entries) if (e.endsWith('.app')) paths.push(join(dir, e));
  }
  const names = await Promise.all(paths.map(async (p) => ({ name: await bundleExecutable(p), path: p })));
  const seen = new Set();
  const apps = names
    .filter((a) => a.name && !seen.has(a.name) && seen.add(a.name))
    .sort((a, b) => a.name.localeCompare(b.name));
  installedCache = { ts: Date.now(), apps };
  return apps;
}

function slug(name, suffix) {
  return 'hw_' + name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') + (suffix || '');
}

function nativeHelper() {
  if (process.env.WAVWAY_AUDIO_HELPER) return process.env.WAVWAY_AUDIO_HELPER;
  const bin = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'ww-audio');
  return existsSync(bin) ? bin : null;
}

/** hw-audio 设备 JSON（ww-audio list / core.devices 同构）→ GUI 设备表。 */
export function mapNativeDevices(devices) {
  const inputs = [];
  const outputs = [];
  for (const d of devices) {
    const isVirtual = /blackhole|loopback|wavway|weave|aggregate/i.test(d.name || '');
    if ((d.inputs || 0) > 0) {
      inputs.push({ id: slug(d.name, '_in'), hwId: d.id, name: `${d.name} (Input)`, kind: 'input', virtual: isVirtual, default: !!d.defaultInput, running: !!d.runningInput, channels: d.inputs || 2, inputMuted: !!d.inputMuted, inVolume: d.inVolume ?? null });
    }
    if ((d.outputs || 0) > 0) {
      outputs.push({ id: slug(d.name, '_out'), hwId: d.id, name: `${d.name} (Output)`, kind: 'output', virtual: isVirtual, default: !!d.defaultOutput, running: !!d.runningOutput, channels: d.outputs || 2, outMuted: !!d.outMuted, outVolume: d.outVolume ?? null });
    }
  }
  return { inputs, outputs };
}

/** Real CoreAudio device list via the native helper (bin/ww-audio list). */
async function detectNative() {
  const helper = nativeHelper();
  if (!helper) return null;
  try {
    const { stdout } = await run(helper, ['list'], { timeout: 5000 });
    const result = mapNativeDevices(JSON.parse(stdout));
    if (result.inputs.length === 0 && result.outputs.length === 0) return null;
    return result;
  } catch {
    return null;
  }
}

/**
 * List physical audio hardware. 常驻核在线时优先核内查询（零子进程），
 * 否则 spawn 一次性 helper；两者都不可用 → 空表（仅配置模式，UI 明示）。
 * 不再有 system_profiler / 假设备回退 —— 半功能节点比没有更糟。
 */
export async function listPhysical({ refresh = false, hardware = null } = {}) {
  if (!refresh && cache.inputs && Date.now() - cache.ts < CACHE_MS) {
    return { inputs: cache.inputs, outputs: cache.outputs };
  }
  let result = null;
  // 常驻核在线：核内设备表优先（零子进程，且与核实际状态一致 —— 一次性 list 可能
  // 失败/过期，且与核看到的设备不一致会导致 GUI 节点解析失败、连线误判为无流）
  if (hardware?.devices?.length) result = mapNativeDevices(hardware.devices);
  if (!result && refresh && hardware?.devicesList) {
    result = await hardware.devicesList().then(mapNativeDevices).catch(() => null);
  }
  if (!result) result = await detectNative();
  if (!result) result = { inputs: [], outputs: [] };
  cache = { ts: Date.now(), inputs: result.inputs, outputs: result.outputs };
  return result;
}

/** List applications usable as per-app tap sources（核内查询 core.processes，
 *  无核 → 空表：仅配置模式下没有可靠的播放/录音状态）。 */
export async function listApps(hardware = null) {
  if (hardware?.processesList) {
    const fromCore = await hardware.processesList().catch(() => null);
    if (fromCore && fromCore.length > 0) return fromCore;
  }
  return [];
}
