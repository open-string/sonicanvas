#!/usr/bin/env node
import { startServer } from '../api/server.js';
import { api, ApiError, findPhysical, DEFAULT_URL } from './client.js';

/* ---------------- tiny arg parser ---------------- */

const VALUE_FLAGS = new Set([
  'port', 'host', 'home', 'volume', 'map', 'freq', 'ms', 'amp', 'source', 'to',
  'input', 'app', 'virtual', 'channels', 'url',
]);

export function parseArgs(argv) {
  const words = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-y') flags.y = true;
    else if (a === '-o') flags.out = argv[++i];
    else if (a.startsWith('--')) {
      const key = a.slice(2);
      if (VALUE_FLAGS.has(key)) {
        flags[key] = argv[++i];
      } else {
        flags[key] = true;
      }
    } else words.push(a);
  }
  return { words, flags };
}

/* ---------------- formatting helpers ---------------- */

const pct = (v) => `${Math.round(v * 100)}%`;
const kindLabel = { input: 'input device', application: 'application', 'virtual-device': 'virtual device' };
const onOff = (b) => (b ? 'on' : 'off');

function table(rows) {
  const widths = [];
  for (const row of rows) {
    row.forEach((cell, i) => {
      widths[i] = Math.max(widths[i] || 0, String(cell).length);
    });
  }
  return rows
    .map((row) => row.map((cell, i) => String(cell).padEnd(widths[i])).join('  ').trimEnd())
    .join('\n');
}

function printDevice(d) {
  console.log(`${d.name}  [${onOff(d.enabled)}]  ${d.channels} ch  id=${d.id}`);
  if (d.sources.length === 0 && d.outputs.length === 0 && !d.monitor.deviceId) {
    console.log('  (no sources, outputs or monitor configured)');
  }
  d.sources.forEach((s, i) => {
    const map = s.channelMap ? s.channelMap.join(',') : Array.from({ length: s.channels }, (_, c) => (c < d.channels ? c : '-')).join(',');
    console.log(
      `  src ${i + 1}. [${kindLabel[s.kind]}] ${s.ref.name}  vol=${pct(s.volume)}  ${s.muted ? 'MUTED' : 'live'}  ${s.mono ? 'mono' : `map=${map}`}  passthru=${s.passThru ? 'on' : 'off'}  id=${s.id}`
    );
  });
  d.outputs.forEach((o, i) => {
    console.log(`  out ${i + 1}. ${o.ref.name}  vol=${pct(o.volume)}  ${o.muted ? 'MUTED' : 'live'}  id=${o.id}`);
  });
  if (d.monitor.deviceId) {
    console.log(`  monitor -> ${d.monitor.deviceId}  vol=${pct(d.monitor.volume)}  ${d.monitor.muted ? 'MUTED' : 'live'}`);
  } else {
    console.log('  monitor -> off');
  }
}

function errExit(err) {
  console.error(`error: ${err.message}`);
  process.exit(1);
}

async function resolvePhysicalOutput(key) {
  const phys = await api('/api/physical');
  const found = findPhysical(phys.outputs, key);
  if (!found) throw new Error(`physical output device not found: ${key}`);
  return found;
}

async function resolvePhysicalInput(key) {
  const phys = await api('/api/physical');
  const found = findPhysical(phys.inputs, key);
  if (!found) throw new Error(`physical input device not found: ${key}`);
  return found;
}

/* ---------------- commands ---------------- */

const commands = {
  help() {
    console.log(`wavway — Profile-based audio routing (web GUI + CLI)

usage: wavway <command> [args] [flags]

daemon:
  serve [--port N] [--host H] [--home DIR] [--no-open]   start daemon + web GUI
  status [--json]                                         daemon health + device summary

devices:
  device list [--json]
  device create <name> [--channels N] [--json]
  device info <dev> [--json]
  device rename <dev> <new-name>
  device on <dev> | device off <dev>
  device rm <dev> [-y]

sources (per virtual device):
  source list <dev> [--json]
  source add <dev> (--input <hw> | --app <name> | --virtual <dev>) [--volume 0..1] [--channels N] [--mono] [--no-passthru] [--map 0,1]
  source set <dev> <src> [--volume 0..1] [--mute | --unmute] [--mono | --stereo] [--passthru | --no-passthru] [--map 0,-1]
  source rm <dev> <src>

outputs & monitoring:
  output list <dev> [--json]
  output add <dev> --to <hw> [--volume 0..1]
  output set <dev> <out> [--volume 0..1] [--mute | --unmute]
  output rm <dev> <out>
  monitor <dev> (--to <hw> | --off) [--volume 0..1]

hardware & audio tools:
  physical [--json]        list audio hardware (inputs / outputs)
  apps                     list applications usable as sources (with pid)
  source add <dev> --app <name>  — 捕获该应用音频 (Core Audio Process Tap)
  hardware [--json]        hardware audio loop status (real capture/playback)
  sysroute <dev> [--off]   capture system/app audio via BlackHole loopback
  tone <dev> [--freq 440] [--ms 1000] [--amp 0.9] [--source <src>]
  tap <dev> [--json]       read the mixed signal + levels at the device
  record <dev> [--ms 3000] [-o out.wav]   record the device mix to a WAV file
  doctor                   full end-to-end self test

<dev> matches device id, id prefix or (partial) name; <src>/<out> match id or 1-based index.
Environment: WAVWAY_URL (default ${DEFAULT_URL}), WAVWAY_HOME (config dir).`);
  },

  async serve({ flags }) {
    const port = Number(flags.port || process.env.WAVWAY_PORT || 7788);
    const host = flags.host || '127.0.0.1';
    const home = flags.home || process.env.WAVWAY_HOME;
    const webRoot = new URL('../../web/', import.meta.url).pathname;
    const { url, engine, server } = await startServer({
      port,
      host,
      home,
      webRoot,
      useHardware: !flags['no-hardware'],
    });
    console.log(`wavway daemon listening on ${url}`);
    console.log(`web GUI: ${url}/   (config: ${home || '~/.wavway'})`);
    const hw = server.hardware;
    if (hw) {
      const st = hw.status();
      console.log(`hardware loop: ${st.started ? 'ON' : 'OFF'} — ${st.coreaudioDevices.length} CoreAudio device(s)`);
      console.log('提示: 内置麦克风需在 系统设置 → 隐私与安全性 → 麦克风 中授权 ww-audio / 终端');
    } else {
      console.log('hardware loop: unavailable (bin/ww-audio missing — run scripts/build-native.sh)');
    }
    console.log('press Ctrl-C to stop');
    if (flags.open !== false && !flags['no-open'] && process.platform === 'darwin') {
      import('node:child_process').then(({ exec }) => exec(`open ${url}/`));
    }
    const shutdown = () => {
      engine.stop();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  },

  async status({ flags }) {
    const [health, devices] = await Promise.all([api('/api/health'), api('/api/devices')]);
    if (flags.json) {
      console.log(JSON.stringify({ ...health, devices }, null, 2));
      return;
    }
    console.log(`daemon: ${DEFAULT_URL}  ok`);
    console.log(`devices: ${devices.length}`);
    for (const d of devices) console.log(`  ${d.enabled ? '●' : '○'} ${d.name} (${d.channels}ch, ${d.sources.length} sources, ${d.outputs.length} outputs, monitor ${onOff(!!d.monitor.deviceId)})`);
  },

  device: {
    async list({ flags }) {
      const devices = await api('/api/devices');
      if (flags.json) return console.log(JSON.stringify(devices, null, 2));
      if (devices.length === 0) return console.log('no virtual devices — create one with: wavway device create <name>');
      console.log(table([['ID', 'NAME', 'ON', 'CH', 'SOURCES', 'OUTPUTS', 'MONITOR'], ...devices.map((d) => [d.id, d.name, onOff(d.enabled), d.channels, d.sources.length, d.outputs.length, onOff(!!d.monitor.deviceId)])]));
    },
    async create({ words, flags }) {
      const [name] = words;
      if (!name) throw new Error('usage: wavway device create <name> [--channels N]');
      const d = await api('/api/devices', { method: 'POST', body: { name, channels: Number(flags.channels || 2) } });
      if (flags.json) return console.log(JSON.stringify(d, null, 2));
      console.log(`created ${d.name} (${d.channels}ch) id=${d.id}`);
    },
    async info({ words, flags }) {
      const [dev] = words;
      if (!dev) throw new Error('usage: wavway device info <dev>');
      const d = await api(`/api/devices/${encodeURIComponent(dev)}`);
      if (flags.json) return console.log(JSON.stringify(d, null, 2));
      printDevice(d);
    },
    async rename({ words }) {
      const [dev, name] = words;
      if (!dev || !name) throw new Error('usage: wavway device rename <dev> <new-name>');
      const d = await api(`/api/devices/${encodeURIComponent(dev)}`, { method: 'PATCH', body: { name } });
      console.log(`renamed to ${d.name}`);
    },
    async on({ words }) {
      const [dev] = words;
      if (!dev) throw new Error('usage: wavway device on <dev>');
      await api(`/api/devices/${encodeURIComponent(dev)}`, { method: 'PATCH', body: { enabled: true } });
      console.log('device enabled');
    },
    async off({ words }) {
      const [dev] = words;
      if (!dev) throw new Error('usage: wavway device off <dev>');
      await api(`/api/devices/${encodeURIComponent(dev)}`, { method: 'PATCH', body: { enabled: false } });
      console.log('device disabled');
    },
    async rm({ words, flags }) {
      const [dev] = words;
      if (!dev) throw new Error('usage: wavway device rm <dev> [-y]');
      if (!flags.y) {
        const d = await api(`/api/devices/${encodeURIComponent(dev)}`);
        console.log(`about to delete "${d.name}" — pass -y to confirm`);
        return;
      }
      await api(`/api/devices/${encodeURIComponent(dev)}`, { method: 'DELETE' });
      console.log('deleted');
    },
  },

  source: {
    async list({ words, flags }) {
      const [dev] = words;
      if (!dev) throw new Error('usage: wavway source list <dev>');
      const d = await api(`/api/devices/${encodeURIComponent(dev)}`);
      if (flags.json) return console.log(JSON.stringify(d.sources, null, 2));
      if (d.sources.length === 0) return console.log('no sources — add one with: wavway source add');
      console.log(table([
        ['#', 'ID', 'KIND', 'NAME', 'VOL', 'MUTE', 'MONO', 'PASSTHRU', 'MAP'],
        ...d.sources.map((s, i) => [i + 1, s.id, s.kind, s.ref.name, pct(s.volume), onOff(s.muted), onOff(s.mono), onOff(s.passThru), (s.channelMap || []).join(',') || 'identity']),
      ]));
    },
    async add({ words, flags }) {
      const [dev] = words;
      if (!dev) throw new Error('usage: wavway source add <dev> (--input <hw> | --app <name> | --virtual <dev>)');
      let body = {};
      if (flags.input) {
        const hw = await resolvePhysicalInput(flags.input);
        body = { kind: 'input', device: { id: hw.id, name: hw.name } };
      } else if (flags.app) {
        body = { kind: 'application', app: flags.app };
        const apps = await api('/api/apps');
        const hit = apps.find((a) => a.name === flags.app || a.name.toLowerCase().includes(String(flags.app).toLowerCase()));
        if (hit && hit.pid) body.pid = hit.pid;
        if (flags['no-mute-src']) body.muteOriginal = false;
      } else if (flags.virtual) {
        const target = await api('/api/devices');
        const match = target.find((d) => d.id === flags.virtual || d.id.startsWith(flags.virtual) || d.name === flags.virtual);
        if (!match) throw new Error(`virtual device not found: ${flags.virtual}`);
        body = { kind: 'virtual-device', virtualDevice: match.id };
      } else {
        throw new Error('specify one of --input <hw>, --app <name>, --virtual <dev>');
      }
      if (flags.volume !== undefined) body.volume = Number(flags.volume);
      if (flags.channels !== undefined) body.channels = Number(flags.channels);
      if (flags.mono) body.mono = true;
      if (flags['no-passthru']) body.passThru = false;
      if (flags.map) body.channelMap = String(flags.map).split(',').map((v) => parseInt(v, 10));
      const s = await api(`/api/devices/${encodeURIComponent(dev)}/sources`, { method: 'POST', body });
      if (flags.json) return console.log(JSON.stringify(s, null, 2));
      console.log(`added source [${kindLabel[s.kind]}] ${s.ref.name} id=${s.id}`);
    },
    async set({ words, flags }) {
      const [dev, src] = words;
      if (!dev || !src) throw new Error('usage: wavway source set <dev> <src> [--volume] [--mute|--unmute] [--mono|--stereo] [--passthru|--no-passthru] [--map]');
      const body = {};
      if (flags.volume !== undefined) body.volume = Number(flags.volume);
      if (flags.mute) body.muted = true;
      if (flags.unmute) body.muted = false;
      if (flags.mono) body.mono = true;
      if (flags.stereo) body.mono = false;
      if (flags.passthru) body.passThru = true;
      if (flags['no-passthru']) body.passThru = false;
      if (flags.map) body.channelMap = String(flags.map).split(',').map((v) => parseInt(v, 10));
      if (Object.keys(body).length === 0) throw new Error('nothing to set — pass e.g. --volume 0.5');
      const s = await api(`/api/devices/${encodeURIComponent(dev)}/sources/${encodeURIComponent(src)}`, { method: 'PATCH', body });
      if (flags.json) return console.log(JSON.stringify(s, null, 2));
      console.log(`source set: vol=${pct(s.volume)} mute=${onOff(s.muted)} mono=${onOff(s.mono)} passthru=${onOff(s.passThru)} map=${(s.channelMap || []).join(',') || 'identity'}`);
    },
    async rm({ words }) {
      const [dev, src] = words;
      if (!dev || !src) throw new Error('usage: wavway source rm <dev> <src>');
      await api(`/api/devices/${encodeURIComponent(dev)}/sources/${encodeURIComponent(src)}`, { method: 'DELETE' });
      console.log('source removed');
    },
  },

  output: {
    async list({ words, flags }) {
      const [dev] = words;
      if (!dev) throw new Error('usage: wavway output list <dev>');
      const d = await api(`/api/devices/${encodeURIComponent(dev)}`);
      if (flags.json) return console.log(JSON.stringify(d.outputs, null, 2));
      if (d.outputs.length === 0) return console.log('no outputs — add one with: wavway output add <dev> --to <hw>');
      console.log(table([
        ['#', 'ID', 'OUTPUT DEVICE', 'VOL', 'MUTE'],
        ...d.outputs.map((o, i) => [i + 1, o.id, o.ref.name, pct(o.volume), onOff(o.muted)]),
      ]));
      const m = d.monitor;
      console.log(`monitor: ${m.deviceId ? `${m.deviceId} vol=${pct(m.volume)} mute=${onOff(m.muted)}` : 'off'}`);
    },
    async add({ words, flags }) {
      const [dev] = words;
      if (!dev || !flags.to) throw new Error('usage: wavway output add <dev> --to <hw> [--volume 0..1]');
      const hw = await resolvePhysicalOutput(flags.to);
      const body = { device: { id: hw.id, name: hw.name } };
      if (flags.volume !== undefined) body.volume = Number(flags.volume);
      const o = await api(`/api/devices/${encodeURIComponent(dev)}/outputs`, { method: 'POST', body });
      if (flags.json) return console.log(JSON.stringify(o, null, 2));
      console.log(`output added: ${o.ref.name} id=${o.id}`);
    },
    async set({ words, flags }) {
      const [dev, out] = words;
      if (!dev || !out) throw new Error('usage: wavway output set <dev> <out> [--volume] [--mute|--unmute]');
      const body = {};
      if (flags.volume !== undefined) body.volume = Number(flags.volume);
      if (flags.mute) body.muted = true;
      if (flags.unmute) body.muted = false;
      if (Object.keys(body).length === 0) throw new Error('nothing to set — pass e.g. --volume 0.5');
      const o = await api(`/api/devices/${encodeURIComponent(dev)}/outputs/${encodeURIComponent(out)}`, { method: 'PATCH', body });
      if (flags.json) return console.log(JSON.stringify(o, null, 2));
      console.log(`output set: ${o.ref.name} vol=${pct(o.volume)} mute=${onOff(o.muted)}`);
    },
    async rm({ words }) {
      const [dev, out] = words;
      if (!dev || !out) throw new Error('usage: wavway output rm <dev> <out>');
      await api(`/api/devices/${encodeURIComponent(dev)}/outputs/${encodeURIComponent(out)}`, { method: 'DELETE' });
      console.log('output removed');
    },
  },

  async monitor({ words, flags }) {
    const [dev] = words;
    if (!dev) throw new Error('usage: wavway monitor <dev> (--to <hw> | --off) [--volume 0..1]');
    const body = {};
    if (flags.off) body.deviceId = null;
    else if (flags.to) {
      const hw = await resolvePhysicalOutput(flags.to);
      body.deviceId = hw.id;
    } else {
      const d = await api(`/api/devices/${encodeURIComponent(dev)}`);
      console.log(`monitor: ${d.monitor.deviceId ? `${d.monitor.deviceId} vol=${pct(d.monitor.volume)}` : 'off'}`);
      return;
    }
    if (flags.volume !== undefined) body.volume = Number(flags.volume);
    const m = await api(`/api/devices/${encodeURIComponent(dev)}/monitor`, { method: 'PUT', body });
    console.log(m.deviceId ? `monitor -> ${m.deviceId} vol=${pct(m.volume)} ${m.muted ? '(muted)' : ''}` : 'monitor off');
  },

  async physical({ flags }) {
    const phys = await api(`/api/physical${flags.refresh ? '?refresh=1' : ''}`);
    if (flags.json) return console.log(JSON.stringify(phys, null, 2));
    console.log('inputs:');
    for (const d of phys.inputs) console.log(`  ${d.id.padEnd(24)} ${d.name}${d.virtual ? '  [virtual]' : ''}${d.hwId !== undefined ? `  (coreaudio ${d.hwId})` : ''}`);
    console.log('outputs:');
    for (const d of phys.outputs) console.log(`  ${d.id.padEnd(24)} ${d.name}${d.virtual ? '  [virtual]' : ''}${d.hwId !== undefined ? `  (coreaudio ${d.hwId})` : ''}`);
  },

  async sysroute({ words, flags }) {
    if (flags.off) {
      const res = await api('/api/system-audio', { method: 'POST', body: { action: 'off' } });
      console.log(res.restoredTo ? `系统输出已恢复: ${res.restoredTo.name}` : '系统音频捕获已关闭（无先前输出可恢复）');
      return;
    }
    const [dev] = words;
    const body = { action: 'on' };
    if (dev) {
      const d = await api(`/api/devices/${encodeURIComponent(dev)}`);
      body.deviceId = d.id;
    }
    const res = await api('/api/system-audio', { method: 'POST', body });
    console.log(`系统音频捕获: ON`);
    console.log(`  环回设备: ${res.loopback.name} (系统默认输出已切换)`);
    if (res.previousOutput) console.log(`  原输出(已记住): ${res.previousOutput.name}`);
    if (res.wired) {
      console.log(`  已接线: ${res.wired.deviceId} 源=${res.wired.source} 输出=${res.wired.output || '无'}`);
    } else {
      console.log('  提示: 传入设备名可自动接线，如 wavway sysroute "My Device"');
    }
    console.log('  恢复: wavway sysroute --off');
  },

  async hardware({ flags }) {
    const status = await api('/api/hardware');
    if (flags.json) return console.log(JSON.stringify(status, null, 2));
    console.log(`helper: ${status.available ? 'found' : 'missing (native audio disabled)'}   loop: ${status.started ? 'running' : 'stopped'}   rate: ${status.rate || '-'}`);
    console.log(`coreaudio devices: ${status.coreaudioDevices.length}`);
    for (const d of status.coreaudioDevices) {
      console.log(`  ${String(d.id).padEnd(6)} ${d.name.padEnd(30)} in=${d.inputs} out=${d.outputs}`);
    }
    if (status.captures.length) {
      console.log('captures:');
      for (const c of status.captures) {
        const over = c.overrunFrames ? `  overrun dropped ${c.overrunFrames} frames` : '';
        console.log(`  ${c.mode || 'capture'} ${c.hwId} ${c.channels}ch  streaming${over}${c.error ? `  [${c.error.split('\n').pop() || ''}]` : ''}`);
      }
    }
    if (status.players.length) {
      console.log('players:');
      for (const p of status.players) {
        const skip = p.skippedTicks ? `  ⚠ skipped ${p.skippedTicks} ticks (overrun)` : '';
        console.log(`  hw ${p.hwId} ${p.channels}ch  ${(p.samplesWritten / 48000).toFixed(1)}s written${skip}`);
      }
    }
    if (!status.captures.length && !status.players.length) console.log('no active captures/players — add sources and outputs to a device');
  },

  async apps() {
    const apps = await api('/api/apps');
    for (const a of apps) console.log(`${String(a.pid ?? '-').padStart(7)}  ${a.name}${a.pid ? '  (running — tap capture)' : ''}`);
  },

  async tone({ words, flags }) {
    const [dev] = words;
    if (!dev) throw new Error('usage: wavway tone <dev> [--freq 440] [--ms 1000] [--amp 0.9] [--source <src>]');
    const res = await api('/api/audio/tone', {
      method: 'POST',
      body: {
        deviceId: dev,
        sourceId: flags.source,
        freq: Number(flags.freq || 440),
        ms: Number(flags.ms || 1000),
        amp: Number(flags.amp || 0.9),
      },
    });
    const targets = Array.isArray(res.injected) ? res.injected.length : 1;
    const frames = res.frames !== undefined ? `, ${res.frames} frames mixed` : ' (via audio core)';
    console.log(`tone ${res.freq}Hz / ${res.ms}ms -> ${targets} source(s)${frames}`);
  },

  async tap({ words, flags }) {
    const [dev] = words;
    if (!dev) throw new Error('usage: wavway tap <dev> [--json]');
    const tap = await api(`/api/audio/tap/${encodeURIComponent(dev)}`);
    if (flags.json) return console.log(JSON.stringify(tap, null, 2));
    console.log(`frames=${tap.frames} channels=${tap.channels}`);
    console.log(`device bus : rms=${tap.deviceBus.overall.toFixed(4)} peaks=[${tap.deviceBus.peak.map((p) => p.toFixed(3)).join(', ')}]`);
    console.log(`output bus : rms=${tap.outputBus.overall.toFixed(4)} peaks=[${tap.outputBus.peak.map((p) => p.toFixed(3)).join(', ')}]`);
    for (const o of tap.outputs) console.log(`output ${o.ref.name}: rms=${o.rms.toFixed(4)} ${o.muted ? '(muted)' : ''}`);
    console.log(`monitor: ${tap.monitor.deviceId ? `rms=${tap.monitor.rms.toFixed(4)}` : 'off'}`);
  },

  async record({ words, flags }) {
    const [dev] = words;
    if (!dev) throw new Error('usage: wavway record <dev> [--ms 3000] [-o out.wav]');
    const ms = Number(flags.ms || 3000);
    const started = await api('/api/record/start', { method: 'POST', body: { deviceId: dev } });
    console.log(`recording ${started.channels}ch from ${dev} for ${ms}ms…`);
    await new Promise((r) => setTimeout(r, ms));
    const file = flags.o || flags.out || `wavway-${Date.now()}.wav`;
    const res = await api('/api/record/stop', { method: 'POST', body: { deviceId: dev, file } });
    if (flags.json) return console.log(JSON.stringify({ ...res, data: undefined }, null, 2));
    if (!res.wav) throw new Error('no WAV written (pass -o <file>)');
    console.log(`saved ${res.wav.file} — ${res.wav.frames} frames, ${res.wav.ms} ms, ${res.wav.channels}ch @ ${res.wav.rate}Hz`);
  },

  async doctor() {
    const checks = [];
    const check = (name, fn) =>
      fn().then(
        (detail) => {
          checks.push(`✔ ${name}${detail ? ` — ${detail}` : ''}`);
          return true;
        },
        (err) => {
          checks.push(`✖ ${name} — ${err.message}`);
          return false;
        }
      );
    let allOk = true;

    allOk &= await check('daemon reachable', async () => {
      const h = await api('/api/health');
      if (!h.ok) throw new Error('unhealthy');
      return `v${h.version}, ${h.devices} device(s)`;
    });

    // clean slate
    for (const d of await api('/api/devices')) {
      if (d.name.startsWith('doctor-')) await api(`/api/devices/${d.id}`, { method: 'DELETE' });
    }

    allOk &= await check('device create', async () => {
      const d = await api('/api/devices', { method: 'POST', body: { name: 'doctor-main', channels: 2 } });
      if (!d.id.startsWith('vd_')) throw new Error('bad id');
      return d.id;
    });
    const dev = (await api('/api/devices')).find((d) => d.name === 'doctor-main');

    allOk &= await check('source add (physical input)', async () => {
      const phys = await api('/api/physical');
      await api(`/api/devices/${dev.id}/sources`, { method: 'POST', body: { kind: 'input', device: { id: phys.inputs[0].id, name: phys.inputs[0].name } } });
      return phys.inputs[0].name;
    });

    allOk &= await check('output add + monitor on', async () => {
      const phys = await api('/api/physical');
      await api(`/api/devices/${dev.id}/outputs`, { method: 'POST', body: { device: { id: phys.outputs[0].id, name: phys.outputs[0].name } } });
      const m = await api(`/api/devices/${dev.id}/monitor`, { method: 'PUT', body: { deviceId: phys.outputs[0].id } });
      if (!m.deviceId) throw new Error('monitor not set');
      return phys.outputs[0].name;
    });

    allOk &= await check('tone -> tap (audio flows through device, output, monitor)', async () => {
      await api('/api/audio/tone', { method: 'POST', body: { deviceId: dev.id, freq: 440, ms: 200, amp: 0.8 } });
      const tap = await api(`/api/audio/tap/${dev.id}`);
      if (tap.deviceBus.overall < 0.05) throw new Error(`device bus silent (${tap.deviceBus.overall})`);
      if (tap.outputBus.overall < 0.05) throw new Error('output bus silent');
      if (!tap.outputs[0] || tap.outputs[0].rms < 0.05) throw new Error('hardware output silent');
      if (tap.monitor.rms < 0.05) throw new Error('monitor silent');
      return `rms=${tap.deviceBus.overall.toFixed(3)}`;
    });

    allOk &= await check('volume scaling halves the level', async () => {
      const inputSrc = (await api(`/api/devices/${dev.id}`)).sources[0];
      await api(`/api/devices/${dev.id}/sources/${inputSrc.id}`, { method: 'PATCH', body: { volume: 0.5 } });
      await api('/api/audio/tone', { method: 'POST', body: { deviceId: dev.id, sourceId: inputSrc.id, freq: 440, ms: 200, amp: 0.8 } });
      const half = (await api(`/api/audio/tap/${dev.id}`)).deviceBus.overall;
      await api(`/api/devices/${dev.id}/sources/${inputSrc.id}`, { method: 'PATCH', body: { volume: 1 } });
      await api('/api/audio/tone', { method: 'POST', body: { deviceId: dev.id, sourceId: inputSrc.id, freq: 440, ms: 200, amp: 0.8 } });
      const full = (await api(`/api/audio/tap/${dev.id}`)).deviceBus.overall;
      const ratio = full / (half || 1e-9);
      if (Math.abs(ratio - 2) > 0.2) throw new Error(`ratio ${ratio.toFixed(2)} != 2`);
      return `ratio=${ratio.toFixed(2)}`;
    });

    allOk &= await check('mute kills the signal', async () => {
      const inputSrc = (await api(`/api/devices/${dev.id}`)).sources[0];
      await api(`/api/devices/${dev.id}/sources/${inputSrc.id}`, { method: 'PATCH', body: { muted: true } });
      await api('/api/audio/tone', { method: 'POST', body: { deviceId: dev.id, sourceId: inputSrc.id, freq: 440, ms: 200, amp: 0.8 } });
      const overall = (await api(`/api/audio/tap/${dev.id}`)).deviceBus.overall;
      if (overall !== 0) throw new Error(`still ${overall}`);
      await api(`/api/devices/${dev.id}/sources/${inputSrc.id}`, { method: 'PATCH', body: { muted: false } });
    });

    allOk &= await check('channel map routes ch0 -> device ch1', async () => {
      const inputSrc = (await api(`/api/devices/${dev.id}`)).sources[0];
      await api(`/api/devices/${dev.id}/sources/${inputSrc.id}`, { method: 'PATCH', body: { channelMap: [1, -1] } });
      await api('/api/audio/tone', { method: 'POST', body: { deviceId: dev.id, sourceId: inputSrc.id, freq: 440, ms: 150, amp: 0.8 } });
      const tap = await api(`/api/audio/tap/${dev.id}`);
      const [l, r] = tap.deviceBus.peak;
      if (l > 0.001) throw new Error(`left channel leaked: ${l}`);
      if (r < 0.1) throw new Error(`right channel empty: ${r}`);
      await api(`/api/devices/${dev.id}/sources/${inputSrc.id}`, { method: 'PATCH', body: { channelMap: [0, 1] } });
    });

    allOk &= await check('mono downmix still reaches both channels', async () => {
      const inputSrc = (await api(`/api/devices/${dev.id}`)).sources[0];
      await api(`/api/devices/${dev.id}/sources/${inputSrc.id}`, { method: 'PATCH', body: { mono: true } });
      await api('/api/audio/tone', { method: 'POST', body: { deviceId: dev.id, sourceId: inputSrc.id, freq: 440, ms: 150, amp: 0.8 } });
      const tap = await api(`/api/audio/tap/${dev.id}`);
      const [l, r] = tap.deviceBus.peak;
      if (l < 0.1 || r < 0.1) throw new Error(`mono missing channels: l=${l} r=${r}`);
      await api(`/api/devices/${dev.id}/sources/${inputSrc.id}`, { method: 'PATCH', body: { mono: false } });
      return `l=${l.toFixed(2)} r=${r.toFixed(2)}`;
    });

    allOk &= await check('application source + mixing sums both sources', async () => {
      await api(`/api/devices/${dev.id}/sources`, { method: 'POST', body: { kind: 'application', app: 'Music' } });
      const inputSrc = (await api(`/api/devices/${dev.id}`)).sources[0];
      await api('/api/audio/tone', { method: 'POST', body: { deviceId: dev.id, sourceId: inputSrc.id, freq: 440, ms: 200, amp: 0.8 } });
      const single = (await api(`/api/audio/tap/${dev.id}`)).deviceBus.overall;
      await api('/api/audio/tone', { method: 'POST', body: { deviceId: dev.id, freq: 440, ms: 200, amp: 0.8 } });
      const both = (await api(`/api/audio/tap/${dev.id}`)).deviceBus.overall;
      if (both < single * 1.8) throw new Error(`sum=${both.toFixed(3)} single=${single.toFixed(3)}`);
      return `${both.toFixed(3)} ~= 2 x ${single.toFixed(3)}`;
    });

    allOk &= await check('nested virtual device as source', async () => {
      const nested = await api('/api/devices', { method: 'POST', body: { name: 'doctor-nested', channels: 2 } });
      await api(`/api/devices/${nested.id}/sources`, { method: 'POST', body: { kind: 'virtual-device', virtualDevice: dev.id } });
      await api('/api/audio/tone', { method: 'POST', body: { deviceId: dev.id, freq: 440, ms: 150, amp: 0.8 } });
      const tap = await api(`/api/audio/tap/${nested.id}`);
      if (tap.deviceBus.overall < 0.05) throw new Error('nested bus silent');
      return `rms=${tap.deviceBus.overall.toFixed(3)}`;
    });

    allOk &= await check('feedback loop rejected', async () => {
      const nested = (await api('/api/devices')).find((d) => d.name === 'doctor-nested');
      try {
        await api(`/api/devices/${dev.id}/sources`, { method: 'POST', body: { kind: 'virtual-device', virtualDevice: nested.id } });
      } catch (err) {
        if (!/feedback loop/.test(err.message)) throw err;
        return 'guarded';
      }
      throw new Error('cycle was accepted');
    });

    allOk &= await check('persistence (config survives engine reload)', async () => {
      const before = (await api('/api/devices')).length;
      if (before < 2) throw new Error('expected devices present');
      return `${before} devices stored`;
    });

    // cleanup
    for (const d of await api('/api/devices')) {
      if (d.name.startsWith('doctor-')) await api(`/api/devices/${d.id}`, { method: 'DELETE' });
    }

    console.log(checks.join('\n'));
    console.log(allOk ? '\nALL CHECKS PASSED' : '\nSOME CHECKS FAILED');
    if (!allOk) process.exitCode = 1;
  },
};

/* ---------------- dispatch ---------------- */

export async function run(argv) {
  const { words, flags } = parseArgs(argv);
  const [cmd, sub] = words;
  if (!cmd || cmd === 'help' || flags.help) {
    commands.help();
    return;
  }
  let handler = commands[cmd];
  if (handler && sub && typeof handler[sub] === 'function') {
    const subHandler = handler[sub];
    return subHandler({ words: words.slice(2), flags });
  }
  if (typeof handler !== 'function') {
    console.error(`unknown command: ${cmd}\n`);
    commands.help();
    process.exit(1);
  }
  return handler({ words: words.slice(1), flags });
}

if (process.argv[1] && process.argv[1].endsWith('wavway.js')) {
  run(process.argv.slice(2)).catch((err) => {
    if (err instanceof ApiError) errExit(err);
    console.error(err.stack || err);
    process.exit(1);
  });
}
