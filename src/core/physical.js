import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);

const CACHE_MS = 5000;
let cache = { ts: 0, inputs: null, outputs: null };

const FALLBACK_INPUTS = [
  { id: 'hw_mic_builtin', name: 'Built-in Microphone', kind: 'input', virtual: false },
  { id: 'hw_linein', name: 'Line In', kind: 'input', virtual: false },
];
const FALLBACK_OUTPUTS = [
  { id: 'hw_out_builtin', name: 'Built-in Output', kind: 'output', virtual: false },
  { id: 'hw_headphones', name: 'Headphones', kind: 'output', virtual: false },
];
const FALLBACK_APPS = ['Safari', 'Google Chrome', 'Music', 'QuickTime Player', 'Spotify', 'Zoom', 'Discord'];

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

/** Real CoreAudio device list via the native helper (bin/ww-audio). */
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

function parseHelperEnvList() {
  return null; // reserved
}

async function detectMac() {
  const { stdout } = await run('system_profiler', ['SPAudioDataType', '-json'], { timeout: 8000 });
  const parsed = JSON.parse(stdout);
  const items = parsed?.SPAudioDataType?.[0]?._items || [];
  const inputs = [];
  const outputs = [];
  for (const item of items) {
    const name = item._name || 'Unknown Device';
    const lower = name.toLowerCase();
    const isInput = /microphone|mic|input|camera|capture/.test(lower);
    const isOutput = /speaker|output|display|headphone|monitor/.test(lower);
    const isVirtual = /blackhole|loopback|wavway|virtual|aggregate/.test(lower);
    const id = slug(name);
    if (isInput || (!isInput && !isOutput)) inputs.push({ id: `${id}_in`, name: `${name} (Input)`, kind: 'input', virtual: isVirtual });
    if (isOutput || (!isInput && !isOutput)) outputs.push({ id: `${id}_out`, name: `${name} (Output)`, kind: 'output', virtual: isVirtual });
  }
  return { inputs, outputs };
}

/** List physical audio hardware. 常驻核在线时优先核内查询（零子进程），
 *  否则 spawn native helper，再退 system_profiler，最后内置默认。 */
export async function listPhysical({ refresh = false, hardware = null } = {}) {
  if (!refresh && cache.inputs && Date.now() - cache.ts < CACHE_MS) {
    return { inputs: cache.inputs, outputs: cache.outputs };
  }
  let result = null;
  if (refresh && hardware?.devicesList) {
    result = await hardware.devicesList().then(mapNativeDevices).catch(() => null);
  }
  if (!result) result = await detectNative();
  if (!result) {
    try {
      if (process.platform === 'darwin') result = await detectMac();
    } catch {
      /* fall through to defaults */
    }
  }
  if (!result || (result.inputs.length === 0 && result.outputs.length === 0)) {
    result = { inputs: FALLBACK_INPUTS, outputs: FALLBACK_OUTPUTS };
  }
  cache = { ts: Date.now(), inputs: result.inputs, outputs: result.outputs };
  return result;
}

/** List applications usable as per-app tap sources. 常驻核在线时核内查询
 *  （core.processes，零子进程），否则 spawn helper，再退 ps。 */
export async function listApps(hardware = null) {
  if (hardware?.processesList) {
    const fromCore = await hardware.processesList().catch(() => null);
    if (fromCore && fromCore.length > 0) return fromCore;
  }
  if (process.platform === 'darwin') {
    try {
      const helper = nativeHelper();
      if (helper) {
        const { stdout } = await run(helper, ['processes'], { timeout: 5000 });
        const list = JSON.parse(stdout);
        const apps = list
          .filter((p) => p.pid > 0 && p.name && /\.(app|dylib)$|^[A-Z]/.test(p.name) && !p.name.startsWith('com.apple.'))
          .map((p) => ({ name: p.name, pid: p.pid, audioActive: !!p.audioActive, playing: !!p.playing, recording: !!p.recording, devices: p.devices || [], inputDevices: p.inputDevices || [], bundleId: p.bundleId || null }));
        if (apps.length > 0) return apps;
      }
    } catch {
      /* fall through to ps */
    }
    try {
      const { stdout } = await run('ps', ['-Ao', 'pid,comm'], { timeout: 5000 });
      const apps = new Map();
      for (const line of stdout.split('\n')) {
        const m = line.match(/^\s*(\d+)\s+(.*\.app\/Contents\/MacOS\/([^/]+))\s*$/);
        if (!m) continue;
        const pid = Number(m[1]);
        const name = m[3];
        if (!apps.has(name)) apps.set(name, pid);
      }
      if (apps.size > 0) return [...apps.entries()].map(([name, pid]) => ({ name, pid, audioActive: false }));
    } catch {
      /* fall through */
    }
  }
  return FALLBACK_APPS.map((name) => ({ name, pid: null, audioActive: false }));
}
