#!/usr/bin/env node
/* Stub CoreAudio helper for hermetic tests.
 *   list                        -> fixture device JSON
 *   processes                   -> fixture process list (per-app tap emulation)
 *   default [id]                -> get/set fake system default output (file-backed)
 *   capture <id> <ch> <rate>    -> streams a 440Hz sine as f32le on stdout
 *   tap <pid> <ch> <rate>       -> same sine stream
 *   play <id> <ch> <rate>       -> consumes stdin, appends byte count to $FAKE_PLAY_LOG
 *   core                        -> resident core protocol v2 (nodes/edges mix.set)
 */
import { appendFileSync, readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname as pdirname } from 'node:path';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const mode = args[0];

const DEVICES = [
  { id: 50, name: 'Fake Mic', inputs: 2, outputs: 0, defaultInput: true, defaultOutput: false, runningInput: true, runningOutput: false, inputMuted: false, outMuted: false, inVolume: null, outVolume: null },
  { id: 51, name: 'Fake Speakers', inputs: 0, outputs: 2, defaultInput: false, defaultOutput: true, runningInput: false, runningOutput: true, inputMuted: false, outMuted: false, inVolume: null, outVolume: 0.8 },
  { id: 52, name: 'BlackHole Fake', inputs: 2, outputs: 2, defaultInput: false, defaultOutput: false, runningInput: false, runningOutput: false, inputMuted: false, outMuted: false, inVolume: 1, outVolume: 1 },
  { id: 53, name: 'SonicanvasVA Fake Card', inputs: 6, outputs: 6, defaultInput: false, defaultOutput: false, runningInput: false, runningOutput: false, inputMuted: false, outMuted: false, inVolume: 1, outVolume: 1, virtual: true, uid: 'SonicanvasVA_FAKEUID0001_UID' },
  { id: 54, name: 'Loopback Fake', inputs: 2, outputs: 2, defaultInput: false, defaultOutput: false, runningInput: false, runningOutput: false, inputMuted: false, outMuted: false, inVolume: 1, outVolume: 1, virtual: true, uid: 'FakeLoopback_UID' }, // 非托管虚拟卡（无 SonicanvasVA uid → 不可删）
];
const PROCESSES = [
  // bundle 指向真实系统应用：/api/apps/icon 端到端测试（icns → iconutil 提取链路密闭可跑）
  { pid: 4242, name: 'FakeMusic', audioActive: true, playing: true, recording: false, isApp: true, devices: [51], inputDevices: [], outputDevices: [51], inputDeviceInfo: [], outputDeviceInfo: [{ id: 51, name: 'Fake Speakers', channels: 2, rate: 48000 }], bundleId: 'com.fake.music', bundle: '/System/Applications/Calculator.app' },
  { pid: 4243, name: 'FakeCall', audioActive: true, playing: false, recording: true, isApp: false, devices: [50], inputDevices: [50], outputDevices: [], inputDeviceInfo: [{ id: 50, name: 'Fake Mic', channels: 2, rate: 48000 }], outputDeviceInfo: [], bundleId: null },
  // sonicanvas 自身模块（常驻核，播放+录音中）—— 必须被过滤，不作为应用显示
  { pid: 9999, name: 'sc-audio', audioActive: true, playing: true, recording: true, devices: [50, 51, 52], inputDevices: [50], outputDevices: [51], inputDeviceInfo: [{ id: 50, name: 'Fake Mic', channels: 2, rate: 48000 }], outputDeviceInfo: [{ id: 51, name: 'Fake Speakers', channels: 2, rate: 48000 }], bundleId: null },
];

function streamSine(channels, rate) {
  let phase = 0;
  const BLOCK = Math.floor((rate / 10) * channels); // 100ms blocks
  const timer = setInterval(() => {
    const buf = Buffer.allocUnsafe(BLOCK * 4);
    for (let i = 0; i < BLOCK; i++) {
      phase += (2 * Math.PI * 440) / rate;
      buf.writeFloatLE(Math.sin(phase) * 0.5, i * 4);
    }
    process.stdout.write(buf);
  }, 100);
  timer.unref?.();
  process.on('SIGTERM', () => process.exit(0));
  setInterval(() => {}, 1000); // keep alive
}

/** Resident core protocol v2: node/edge graph, per-node meters, per-node records. */
async function runFakeCore() {
  const readline = await import('node:readline');
  const rl = readline.createInterface({ input: process.stdin });
  const sources = new Map(); // key -> params
  const outputs = new Map(); // key -> params
  const records = new Map(); // key -> {file, channels, startedAt}
  const openGuis = new Set(); // 插件原生编辑器「已开窗」的节点键（plugin.gui.open/close）
  const midiNotes = []; // midi.note 递送记录（graph.midi 路由命中才收）
  const mutedInputs = new Set(); // device.inputMute / device.control 维护的输入静音设备
  const devState = new Map(); // device.control 维护的音量/静音（`${id}:${scope}` -> {volume, mute}）
  let graph = { nodes: [], edges: [] };
  const vadevices = () => DEVICES.filter((d) => d.virtual && typeof d.uid === 'string' && d.uid.startsWith('SonicanvasVA_')).map((d) => ({ uid: d.uid, name: d.name, channels: d.inputs, id: d.id }));
  const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
  const respond = (id, result, error) => (error ? emit({ id, ok: false, error }) : emit({ id, ok: true, result }));

  // meters: 0.35 rms 沿连线传播（源节点激活 → 下游 in/out 激活）。
  // 形状与真实核一致：{rms, ch[]}（ch = 每通道 RMS，2ch 常驻）。
  setInterval(() => {
    const srcs = {};
    const devs = {};
    const active = new Set();
    for (const n of graph.nodes) {
      if (n.kind === 'source' && n.source && sources.has(n.source) && !n.muted) {
        srcs[n.key] = { rms: 0.35, ch: [0.35, 0.35] };
        active.add(n.key);
      }
    }
    // 按拓扑传播：重复直到不再变化（图很小）
    for (let i = 0; i < graph.nodes.length; i++) {
      for (const n of graph.nodes) {
        if (active.has(n.key) || n.muted) continue;
        const fed = graph.edges.some((e) => e.to.node === n.key && active.has(e.from.node));
        if (fed) active.add(n.key);
      }
    }
    for (const n of graph.nodes) {
      const isSource = n.kind === 'source';
      const outActive = active.has(n.key);
      const inActive = !isSource && graph.edges.some((e) => e.to.node === n.key && active.has(e.from.node));
      const lvl = (on) => (on ? { rms: 0.35, ch: [0.35, 0.35] } : { rms: 0, ch: [0, 0] });
      devs[n.key] = {
        device: lvl(inActive),
        output: lvl(n.kind === 'recorder' ? false : outActive),
      };
    }
    emit({ event: 'meters', data: { sources: srcs, devices: devs } });
  }, 100).unref();

  rl.on('line', (line) => {
    let req;
    try { req = JSON.parse(line); } catch { return; }
    const { id, method } = req;
    const params = req.params || {};
    switch (method) {
      case 'core.hello': {
        // $FAKE_SEPARATOR_PRESETS=eco[,…] → 带分离器档位能力（真核在 Intel Mac 上只开放 eco；首项为默认档；不设 = 不上报）
        const sep = (process.env.FAKE_SEPARATOR_PRESETS || '').split(',').filter(Boolean);
        respond(id, { pid: process.pid, version: 3, rate: 48000, devices: DEVICES, defaults: { input: 50, output: 51 },
          ...(sep.length ? { separator: { presets: sep, default: sep[0] } } : {}) });
        break;
      }
      case 'core.processes':
        respond(id, { processes: PROCESSES });
        break;
      case 'core.devices': {
        // inputMuted / 音量由 device.* 维护（快照返回）
        const snapshot = DEVICES.map((d) => {
          const inCtl = devState.get(`${d.id}:input`) || {};
          const outCtl = devState.get(`${d.id}:output`) || {};
          const inputMuted = mutedInputs.has(d.id) || !!inCtl.mute;
          return { ...d, inputMuted, outMuted: !!outCtl.mute, inVolume: d.inVolume === null ? null : (inCtl.volume ?? d.inVolume), outVolume: d.outVolume === null ? null : (outCtl.volume ?? d.outVolume) };
        });
        respond(id, { devices: snapshot });
        break;
      }
      case 'device.control': {
        const hwId = Number(params.hwId);
        const dev = DEVICES.find((d) => d.id === hwId);
        const scope = params.scope === 'input' ? 'input' : 'output';
        if (!dev || (scope === 'input' ? dev.inputs : dev.outputs) === 0) return respond(id, null, 'device not found');
        const st = devState.get(`${hwId}:${scope}`) || {};
        if (params.volume !== undefined) {
          const base = scope === 'input' ? dev.inVolume : dev.outVolume;
          if (base === null) return respond(id, null, 'device volume not supported');
          st.volume = Math.max(0, Math.min(1, Number(params.volume)));
        }
        if (params.mute !== undefined) {
          st.mute = !!params.mute;
          if (scope === 'input' && params.mute) mutedInputs.add(hwId);
          if (scope === 'input' && !params.mute) mutedInputs.delete(hwId);
        }
        devState.set(`${hwId}:${scope}`, st);
        const base = scope === 'input' ? dev.inVolume : dev.outVolume;
        respond(id, { hwId, volume: st.volume ?? base, mute: st.mute ?? false });
        break;
      }
      case 'device.inputMute': {
        const hwId = Number(params.hwId);
        const dev = DEVICES.find((d) => d.id === hwId);
        if (!dev || dev.inputs === 0) return respond(id, null, 'device input mute not supported');
        if (params.mute === false) mutedInputs.delete(hwId); else mutedInputs.add(hwId);
        respond(id, { hwId, inputMuted: mutedInputs.has(hwId) });
        break;
      }
      case 'system.setDefault': {
        // 默认输入/输出切换：翻转 DEVICES 的 defaultInput/defaultOutput 徽标并广播 defaults.changed
        const hwId = Number(params.hwId);
        const scope = params.scope === 'input' ? 'input' : 'output';
        const dev = DEVICES.find((d) => d.id === hwId);
        if (!dev || (scope === 'input' ? dev.inputs : dev.outputs) === 0) return respond(id, null, 'device not found');
        for (const d of DEVICES) {
          if (scope === 'input') d.defaultInput = d.id === hwId; else d.defaultOutput = d.id === hwId;
        }
        emit({ event: 'defaults.changed', data: { input: DEVICES.find((d) => d.defaultInput)?.id ?? 0, output: DEVICES.find((d) => d.defaultOutput)?.id ?? 0 } });
        respond(id, { hwId, scope });
        break;
      }
      case 'tap.start':
      case 'capture.start':
      case 'player.start':
      case 'tone.start':
        sources.set(params.key, params);
        emit({ event: 'log', data: { msg: `${method} ${params.key}` } });
        respond(id, { key: params.key });
        break;
      case 'source.stop':
        sources.delete(params.key);
        respond(id, { key: params.key });
        break;
      case 'output.start':
        outputs.set(params.key, params);
        respond(id, { key: params.key });
        break;
      case 'output.stop':
        outputs.delete(params.key);
        respond(id, { key: params.key });
        break;
      case 'mix.set':
        graph = params;
        respond(id, { nodes: graph.nodes.length });
        break;
      case 'va.list':
        respond(id, { devices: vadevices() });
        break;
      case 'va.create': {
        const name = String(params.name || '').trim();
        const ch = Math.round(Number(params.channels || 2));
        if (!name || !Number.isInteger(ch) || ch < 1 || ch > 64) return respond(id, null, 'invalid name/channels');
        if (vadevices().length >= 16) return respond(id, null, 'driver rejected create (limit reached?)');
        const uid = `SonicanvasVA_${Date.now().toString(16)}${Math.floor(Math.random() * 0xfffff).toString(16).padStart(5, '0')}_UID`;
        DEVICES.push({ id: 100 + DEVICES.length, name, inputs: ch, outputs: ch, defaultInput: false, defaultOutput: false, runningInput: false, runningOutput: false, inputMuted: false, outMuted: false, inVolume: 1, outVolume: 1, virtual: true, uid });
        emit({ event: 'devices.changed', data: { devices: DEVICES } });
        respond(id, { uid, name, channels: ch, id: DEVICES[DEVICES.length - 1].id });
        break;
      }
      case 'va.update': {
        const dev = DEVICES.find((d) => d.uid === params.uid);
        if (!dev) return respond(id, null, 'driver rejected update');
        if (params.channels !== undefined) {
          const ch = Math.round(Number(params.channels));
          if (!Number.isInteger(ch) || ch < 1 || ch > 64) return respond(id, null, 'driver rejected update');
          dev.inputs = ch; dev.outputs = ch;
        }
        if (params.name) dev.name = String(params.name);
        emit({ event: 'devices.changed', data: { devices: DEVICES } });
        respond(id, { uid: dev.uid, name: dev.name, channels: dev.inputs, id: dev.id, inputs: dev.inputs, outputs: dev.outputs });
        break;
      }
      case 'va.remove': {
        const idx = DEVICES.findIndex((d) => d.uid === params.uid);
        if (idx === -1) return respond(id, null, 'driver rejected remove');
        DEVICES.splice(idx, 1);
        emit({ event: 'devices.changed', data: { devices: DEVICES } });
        respond(id, { uid: params.uid });
        break;
      }
      case 'core.perms':
        respond(id, { mic: 'notDetermined', audioCapture: 'notDetermined' });
        break;
      case 'midi.list':
        respond(id, { devices: [{ id: 777001, name: 'Fake MIDI Keys' }], destinations: [{ id: 888001, name: 'Fake Synth Out' }] });
        break;
      case 'midi.note': {
        // 与真核同语义：graph.midi 路由表按节点键查目标（乐器插件键）
        const entry = (graph.midi || []).find((m) => m.key === params.key);
        const delivered = !!(entry && ((entry.targets && entry.targets.length) || (entry.outs && entry.outs.length)));
        if (delivered) midiNotes.push({ key: params.key, status: params.status, data1: params.data1, data2: params.data2 });
        respond(id, { delivered });
        break;
      }
      case 'plugin.gui.open':
        // 假核视角：图里有该键的 plugin 节点 = 实例已加载 → 「窗口已开」；否则按真核报未加载
        if (!(graph.nodes || []).some((n) => n.key === params.key && n.kind === 'plugin')) {
          respond(id, null, 'plugin instance not loaded');
        } else {
          openGuis.add(params.key);
          respond(id, { key: params.key, open: true });
        }
        break;
      case 'plugin.gui.close':
        if (openGuis.delete(params.key)) emit({ event: 'plugin.gui', data: { key: params.key, open: false } });
        respond(id, { key: params.key, open: false });
        break;
      case 'record.start':
        records.set(params.key, { file: params.file, channels: params.channels || 2, startedAt: Date.now() });
        respond(id, { key: params.key });
        break;
      case 'record.stop': {
        const rec = records.get(params.key);
        records.delete(params.key);
        if (!rec) return respond(id, null, 'no such recording');
        const ms = Date.now() - rec.startedAt;
        const frames = Math.max(4800, Math.round((ms / 1000) * 48000));
        const ch = rec.channels;
        const dataBytes = frames * ch * 2;
        const buf = Buffer.alloc(44 + dataBytes);
        buf.write('RIFF', 0); buf.writeUInt32LE(36 + dataBytes, 4); buf.write('WAVE', 8);
        buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20);
        buf.writeUInt16LE(ch, 22); buf.writeUInt32LE(48000, 24); buf.writeUInt32LE(48000 * ch * 2, 28);
        buf.writeUInt16LE(ch * 2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(dataBytes, 40);
        for (let i = 0; i < frames * ch; i++) buf.writeInt16LE(Math.round(Math.sin((i % 48000) / 48000 * 2 * Math.PI * 440) * 0.5 * 32767), 44 + i * 2);
        mkdirSync(pdirname(rec.file), { recursive: true });
        writeFileSync(rec.file, buf);
        respond(id, { file: rec.file, frames, ms });
        break;
      }
      case 'core.shutdown':
        respond(id, {});
        process.exit(0);
      default:
        respond(id, null, `unknown method ${method}`);
    }
  });
  rl.on('close', () => process.exit(0));
  return;
}

async function main() {
  if (mode === 'core') { await runFakeCore(); return; }
  if (mode === 'perm-status') {
    // 密闭环境权限态恒为未决定（授权按钮可见）；真实协议见 native/sc-audio.swift
    console.log(JSON.stringify({ mic: 'notDetermined', audioCapture: 'notDetermined' }));
    return;
  }
  if (mode === 'list') {
    process.stdout.write(JSON.stringify(DEVICES));
    return;
  }
  if (mode === 'processes') {
    process.stdout.write(JSON.stringify(PROCESSES));
    return;
  }

  if (mode === 'default' || mode === 'default-input') {
    const file = mode === 'default'
      ? join(tmpdir(), 'sc-fake-default-output')
      : join(tmpdir(), 'sc-fake-default-input');
    if (args[1]) {
      writeFileSync(file, args[1]);
      console.log(`${mode} set to ${args[1]}`);
    } else {
      const cur = existsSync(file) ? readFileSync(file, 'utf8').trim() : mode === 'default' ? '51' : '50';
      console.log(`${mode} = ${cur}`);
    }
    return;
  }

  if (mode === 'capture' || mode === 'tap') {
    const ch = Number(args[2]) || 2;
    const rate = Number(args[3]) || 48000;
    streamSine(ch, rate);
    return;
  }

  if (mode === 'play') {
    let bytes = 0;
    process.stdin.on('data', (d) => {
      bytes += d.length;
    });
    const flush = () => {
      if (process.env.FAKE_PLAY_LOG) appendFileSync(process.env.FAKE_PLAY_LOG, `${process.pid}:${bytes}\n`);
    };
    process.stdin.on('end', () => {
      flush();
      process.exit(0);
    });
    process.on('SIGTERM', () => {
      flush();
      process.exit(0);
    });
    setInterval(() => {}, 1000);
    return;
  }

  process.stderr.write(`fake helper: unknown mode ${mode}\n`);
  process.exit(2);
}

main().catch((err) => {
  process.stderr.write(`fake helper: ${err.stack}\n`);
  process.exit(1);
});
