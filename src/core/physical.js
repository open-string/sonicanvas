import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);

const CACHE_MS = 5000;
let cache = { ts: 0, inputs: null, outputs: null, cards: null };

/* ---------------- 应用包解析（“未运行应用”经文件选择上画布） ---------------- */

/** 读 .app 的可执行名（= CoreAudio 进程表里的应用名，路由按它绑定）。
 *  Info.plist 常为二进制 plist —— 用系统 plutil 转 raw；失败回退 bundle 文件名。 */
async function bundleExecutable(appPath) {
  try {
    const { stdout } = await run('plutil', ['-extract', 'CFBundleExecutable', 'raw', '-o', '-', join(appPath, 'Contents', 'Info.plist')], { timeout: 2000 });
    const name = stdout.trim();
    if (name && !name.includes('\n')) return name;
  } catch { /* 无 Info.plist / 解析失败 */ }
  return basename(appPath).replace(/\.app$/i, '');
}

/** 解析用户选择的 .app 路径 → {name, path}。校验绝对路径 + .app 后缀 + 存在。 */
export async function resolveAppBundle(rawPath) {
  const path = String(rawPath || '').trim().replace(/\/+$/, '');
  if (!path.startsWith('/') || !/\.app$/i.test(path)) throw new Error('请选择一个应用（.app）');
  const st = await stat(path).catch(() => null);
  if (!st?.isDirectory()) throw new Error(`应用不存在：${path}`);
  return { name: await bundleExecutable(path), path };
}

function slug(name, suffix) {
  // 保留 Unicode 字母/数字（中文设备名不再坍缩成 hw_ —— 两侧同一变换,匹配依然成立）
  return 'hw_' + String(name).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_|_$/g, '') + (suffix || '');
}

/** 设备是否为虚拟环回声卡形态（transport=virtual 且双向）。 */
export function isSoundcardDevice(d) {
  return !!(d.virtual && (d.inputs || 0) > 0 && (d.outputs || 0) > 0);
}

function nativeHelper() {
  if (process.env.SONICANVAS_AUDIO_HELPER) return process.env.SONICANVAS_AUDIO_HELPER;
  const bin = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'sc-audio');
  return existsSync(bin) ? bin : null;
}

/** hw-audio 设备 JSON（sc-audio list / core.devices 同构）→ GUI 设备表。
 *  虚拟双向设备不再拆两行走 inputs/outputs，而是单条进 cards（GUI 合一节点形态）。
 *  managed = sonicanvas 虚拟声卡驱动创建（SonicanvasVA_ uid 前缀，节点上可改通道数）。 */
export function mapNativeDevices(devices) {
  const inputs = [];
  const outputs = [];
  const cards = [];
  for (const d of devices) {
    const isVirtual = /blackhole|loopback|sonicanvas|weave|aggregate/i.test(d.name || '') || !!d.virtual;
    if (isSoundcardDevice(d)) {
      const managed = typeof d.uid === 'string' && d.uid.startsWith('SonicanvasVA_');
      cards.push({
        id: slug(d.name), hwId: d.id, uid: d.uid || null, name: d.name, kind: 'soundcard',
        virtual: true, managed,
        default: !!d.defaultOutput, running: !!(d.runningInput || d.runningOutput),
        channels: d.inputs || d.outputs || 2,
        inputMuted: !!d.inputMuted, outMuted: !!d.outMuted,
        inVolume: d.inVolume ?? null, outVolume: d.outVolume ?? null,
        hasInVolume: !!d.hasInVolume, hasOutVolume: !!d.hasOutVolume,
      });
      continue;
    }
    if ((d.inputs || 0) > 0) {
      inputs.push({ id: slug(d.name, '_in'), hwId: d.id, name: `${d.name} (Input)`, kind: 'input', virtual: isVirtual, default: !!d.defaultInput, running: !!d.runningInput, channels: d.inputs || 2, inputMuted: !!d.inputMuted, inVolume: d.inVolume ?? null });
    }
    if ((d.outputs || 0) > 0) {
      outputs.push({ id: slug(d.name, '_out'), hwId: d.id, name: `${d.name} (Output)`, kind: 'output', virtual: isVirtual, default: !!d.defaultOutput, running: !!d.runningOutput, channels: d.outputs || 2, outMuted: !!d.outMuted, outVolume: d.outVolume ?? null });
    }
  }
  return { inputs, outputs, cards };
}

/** Real CoreAudio device list via the native helper (bin/sc-audio list). */
async function detectNative() {
  const helper = nativeHelper();
  if (!helper) return null;
  try {
    const { stdout } = await run(helper, ['list'], { timeout: 5000 });
    const result = mapNativeDevices(JSON.parse(stdout));
    if (result.inputs.length === 0 && result.outputs.length === 0 && (result.cards || []).length === 0) return null;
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
    return { inputs: cache.inputs, outputs: cache.outputs, cards: cache.cards || [] };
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
  cache = { ts: Date.now(), inputs: result.inputs, outputs: result.outputs, cards: result.cards || [] };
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
