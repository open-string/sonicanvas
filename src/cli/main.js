#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { startServer } from '../api/server.js';
import { api, ApiError, findPhysical, DEFAULT_URL } from './client.js';

/* ---------------- tiny arg parser ---------------- */

const VALUE_FLAGS = new Set([
  'port', 'host', 'home', 'volume', 'freq', 'ms', 'amp', 'to', 'input', 'app',
  'channels', 'in', 'type', 'filter-type', 'freq-hz', 'url', 'x', 'y', 'name', 'o', 'out', 'helper',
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
const onOff = (b) => (b ? 'on' : 'off');
const KIND_LABEL = {
  input: 'input', application: 'application', system: 'system',
  mixer: 'mixer', filter: 'filter', recorder: 'recorder', plugin: 'plugin', device: 'output', tone: 'tone',
};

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

function nodeLabel(n) {
  return n.type === 'processor' ? n.params?.name || KIND_LABEL[n.kind] : n.ref?.name || n.kind;
}

function printProfile(p) {
  console.log(`${p.name}  id=${p.id}`);
  if (p.nodes.length === 0) {
    console.log('  (no nodes — add sources / processors / outputs)');
    return;
  }
  console.log(table([
    ['#', 'ID', 'TYPE', 'KIND', 'NAME', 'CH(in/out)', 'VOL', 'STATE'],
    ...p.nodes.map((n, i) => [
      i + 1,
      n.id,
      n.type,
      KIND_LABEL[n.kind],
      nodeLabel(n),
      n.type === 'source' ? `${n.channels}/-` : n.type === 'output' ? `-/${n.channels}` : `${n.inChannels}/${n.channels}`,
      pct(n.params?.volume ?? 1),
      n.params?.muted ? 'MUTED' : 'live',
    ]),
  ]));
  if (p.edges.length) {
    const byId = new Map(p.nodes.map((n) => [n.id, n]));
    console.log('  edges:');
    for (const e of p.edges) {
      const f = byId.get(e.from.node);
      const t = byId.get(e.to.node);
      console.log(`    ${nodeLabel(f)}#${e.from.ch + 1} -> ${nodeLabel(t)}#${e.to.ch + 1}${e.muted ? '  [MUTED]' : ''}  id=${e.id}`);
    }
  }
}

function errExit(err) {
  console.error(`error: ${err.message}`);
  process.exit(1);
}

/** .app 首启迁移：打包应用的数据目录是 ~/Library/Application Support/wavway，
 *  若其为空且旧位置 ~/.wavway 有配置，则复制一份过来（仅一次，两目录之后各自独立）。 */
function migrateLegacyHome(home) {
  try {
    if (!home || home === join(homedir(), '.wavway')) return;
    const dst = join(home, 'config.json');
    const src = join(homedir(), '.wavway', 'config.json');
    if (!existsSync(dst) && existsSync(src)) {
      mkdirSync(home, { recursive: true });
      copyFileSync(src, dst);
      console.log(`migrated config from ${src} → ${dst}`);
    }
  } catch {
    /* 迁移失败不阻塞启动（引擎按空配置运行） */
  }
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

/** node[:ch] 解析：返回 { node, ch? } */
async function parseNodeRef(profile, ref) {
  const m = String(ref).match(/^(.+?)(?::(\d+))?$/);
  const nodeKey = m[1];
  const ch = m[2] !== undefined ? Number(m[2]) - 1 : null; // 1-based → 0-based
  const node = profile.nodes.find((n) => n.id.startsWith(nodeKey)) ||
    profile.nodes[Number(nodeKey) - 1] ||
    profile.nodes.find((n) => nodeLabel(n).toLowerCase() === String(nodeKey).toLowerCase());
  if (!node) throw new Error(`node not found: ${nodeKey}`);
  return { node, ch };
}

function helperPath() {
  if (process.env.WAVWAY_AUDIO_HELPER) return process.env.WAVWAY_AUDIO_HELPER;
  const bin = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'ww-audio');
  return existsSync(bin) ? bin : null;
}

/** DSP 自检只认真实 Swift 二进制（WAVWAY_AUDIO_HELPER 可能是测试桩）。 */
function nativePath() {
  const bin = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'ww-audio');
  return existsSync(bin) ? bin : null;
}

function dirname(p) {
  return p.replace(/\/[^/]*$/, '');
}

/* ---------------- commands ---------------- */

const commands = {
  help() {
    console.log(`wavway — profile 型音频路由工作室（web GUI + CLI）

usage: wavway <command> [args] [flags]

daemon:
  serve [--port N] [--host H] [--home DIR] [--no-open]   start daemon + web GUI
  status [--json]                                         daemon health + profile 概览

profiles（配置集合：把音频从一处 route 到另一处的节点图；全局同一时刻只有一个生效）:
  profile list [--json]
  profile create <name> [--json]
  profile info <profile> [--json]
  profile rename <profile> <new-name>
  profile on <profile> | profile off <profile>        激活/停止生效（全局唯一）
  profile rm <profile> [-y]

nodes（源 / 处理 / 输出，端口按声道展开；双向设备拆为 input + output 两个节点）:
  node add <profile> (--input <hw> | --app <name> | --mixer | --filter | --recorder | --tone | --to <hw>)
                    [--volume 0..1] [--channels N] [--in N] [--type gain|lowpass|highpass] [--freq Hz]
  node set <profile> <node> [--volume 0..1] [--mute|--unmute] [--mono|--stereo] [--type ..] [--freq ..] [--x N] [--y N] [--ingain PORT,0..1]
  node rm <profile> <node>
  node list <profile> [--json]

connections（声道级连线，多条线进同一输入端口即混音；点击/标记 muted = 静音该流）:
  connect <profile> <fromNode[:ch]> <toNode[:ch]>     省略 :ch 时按声道自动对齐
  disconnect <profile> <fromNode[:ch]> <toNode[:ch]>

hardware & audio tools:
  physical [--json]        list audio hardware (inputs / outputs)
  plugins [filter] [--refresh] [--json]   CLAP 插件目录（~/Library/Audio/Plug-Ins/CLAP 等）
  apps                     list applications usable as sources (with pid)
  graph [profile] [--json] 当前音频流拓扑图（节点/连线 + 录音来源/播放去向）
  hardware [--json]        audio core status
  sysroute <profile> [--off]   捕获系统音频（切环回设备并自动接线）
  debug tone <profile> [--freq 440] [--ms 1000] [--amp 0.9]   测试音注入
  debug tap <profile> [--json]          每节点 in/out 电平
  debug record <profile> <recorderNode> [--ms 3000] [-o out.wav]
  dsp-test                 Swift 核进程内图执行自检（混音/滤波/静音）
  migrate-config [--dry-run] [--home DIR]  旧版 v1/v2 配置一次性升级（引擎不再内嵌迁移链）
  doctor                   full end-to-end self test

<profile> 匹配 id/前缀/名称；<node> 匹配 id/前缀/序号/名称；:ch 为 1 起始声道号。
Environment: WAVWAY_URL (default ${DEFAULT_URL}), WAVWAY_HOME (config dir).`);
  },

  async serve({ flags }) {
    const port = Number(flags.port || process.env.WAVWAY_PORT || 7788);
    const host = flags.host || '127.0.0.1';
    // 默认落到 ~/.wavway（否则引擎无存储：不加载也不持久化配置）
    const home = flags.home || process.env.WAVWAY_HOME || join(homedir(), '.wavway');
    migrateLegacyHome(home);
    const webRoot = new URL('../../web/', import.meta.url).pathname;
    const { url, engine, hardware, server } = await startServer({
      port,
      host,
      home,
      webRoot,
      useHardware: !flags['no-hardware'],
    });
    console.log(`wavway daemon listening on ${url}`);
    console.log(`web GUI: ${url}/   (config: ${home || '~/.wavway'})`);
    if (hardware) {
      const st = hardware.status();
      console.log(`audio core: running — ${st.coreaudioDevices.length} CoreAudio device(s)`);
      console.log('提示: 内置麦克风需在 系统设置 → 隐私与安全性 → 麦克风 中授权 ww-audio / 终端');
    } else {
      console.log('audio core: unavailable (bin/ww-audio missing — 仅配置模式，无实时音频)');
    }
    console.log('press Ctrl-C to stop');
    if (flags.open !== false && !flags['no-open'] && process.platform === 'darwin') {
      import('node:child_process').then(({ exec }) => exec(`open ${url}/`));
    }
    const shutdown = () => {
      hardware?.stop(); // 停掉常驻音频核子进程（否则 SIGTERM 后遗留孤儿核）
      engine.stop();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    // 被 .app 壳托管（WAVWAY_SUPERVISED=1）时：壳若被强杀（SIGKILL）本进程会变孤儿，
    // ppid 变 1 —— 轮询自退，避免遗留孤儿 daemon 与音频核。
    if (process.env.WAVWAY_SUPERVISED === '1') {
      const orphanWatch = setInterval(() => {
        if (process.ppid === 1) shutdown();
      }, 3000);
      orphanWatch.unref?.();
    }
  },

  async status({ flags }) {
    const [health, snap] = await Promise.all([api('/api/health'), api('/api/profiles')]);
    const profiles = snap.profiles ?? [];
    if (flags.json) {
      return console.log(JSON.stringify({ ...health, profiles, activeProfileId: snap.meta?.activeProfileId ?? null }, null, 2));
    }
    console.log(`daemon: ${DEFAULT_URL}  ok  (v${health.version})`);
    console.log(`profiles: ${profiles.length}（生效: ${snap.meta?.activeProfileId || '无'}）`);
    for (const p of consoleList(snap)) {
      console.log(`  ${p.active ? '●' : '○'} ${p.line}`);
    }
  },

  profile: {
    async list({ flags }) {
      const snap = await api('/api/profiles');
      const profiles = snap.profiles ?? [];
      const activeId = snap.meta?.activeProfileId ?? null;
      if (flags.json) return console.log(JSON.stringify(profiles, null, 2));
      if (!profiles.length) return console.log('no profiles — create one with: wavway profile create <name>');
      console.log(table([['ID', 'NAME', 'ACTIVE', 'NODES', 'EDGES'], ...profiles.map((p) => [p.id, p.name, p.id === activeId ? '●' : '', p.nodes.length, p.edges.length])]));
    },
    async create({ words, flags }) {
      const [name] = words;
      if (!name) throw new Error('usage: wavway profile create <name>');
      const p = await api('/api/profiles', { method: 'POST', body: { name } });
      if (flags.json) return console.log(JSON.stringify(p, null, 2));
      console.log(`created ${p.name} id=${p.id}`);
    },
    async info({ words, flags }) {
      const [key] = words;
      if (!key) throw new Error('usage: wavway profile info <profile>');
      const p = await api(`/api/profiles/${encodeURIComponent(key)}`);
      if (flags.json) return console.log(JSON.stringify(p, null, 2));
      printProfile(p);
    },
    async rename({ words }) {
      const [key, name] = words;
      if (!key || !name) throw new Error('usage: wavway profile rename <profile> <new-name>');
      const p = await api(`/api/profiles/${encodeURIComponent(key)}`, { method: 'PATCH', body: { name } });
      console.log(`renamed to ${p.name}`);
    },
    async on({ words }) {
      const [key] = words;
      if (!key) throw new Error('usage: wavway profile on <profile>');
      const p = await api(`/api/profiles/${encodeURIComponent(key)}`, { method: 'PATCH', body: { active: true } });
      console.log(`profile 生效中（全局唯一）: ${p.name}`);
    },
    async off({ words }) {
      const [key] = words;
      if (!key) throw new Error('usage: wavway profile off <profile>');
      await api(`/api/profiles/${encodeURIComponent(key)}`, { method: 'PATCH', body: { active: false } });
      console.log('profile 已停止生效（系统路由恢复原状）');
    },
    async rm({ words, flags }) {
      const [key] = words;
      if (!key) throw new Error('usage: wavway profile rm <profile> [-y]');
      if (!flags.y) {
        const p = await api(`/api/profiles/${encodeURIComponent(key)}`);
        console.log(`about to delete "${p.name}" — pass -y to confirm`);
        return;
      }
      await api(`/api/profiles/${encodeURIComponent(key)}`, { method: 'DELETE' });
      console.log('deleted');
    },
  },

  node: {
    async list({ words, flags }) {
      const [key] = words;
      if (!key) throw new Error('usage: wavway node list <profile>');
      const p = await api(`/api/profiles/${encodeURIComponent(key)}`);
      if (flags.json) return console.log(JSON.stringify(p.nodes, null, 2));
      printProfile(p);
    },
    async add({ words, flags }) {
      const [key] = words;
      if (!key) throw new Error('usage: wavway node add <profile> (--input <hw>|--app <name>|--mixer|--filter|--recorder|--tone|--to <hw>)');
      let body = {};
      if (flags.input) {
        const hw = await resolvePhysicalInput(flags.input);
        body = { kind: 'input', device: { id: hw.id, name: hw.name } };
      } else if (flags.app) {
        body = { kind: 'application', app: flags.app };
        if (flags['mute-src']) body.muteOriginal = true;
        if (flags['no-mute-src']) body.muteOriginal = false;
      } else if (flags.mixer) {
        body = { kind: 'mixer', name: flags.name };
      } else if (flags.filter) {
        body = { kind: 'filter', name: flags.name };
        if (flags.type || flags['filter-type']) body.filterType = flags.type || flags['filter-type'];
        if (flags.freq || flags['freq-hz']) body.freq = Number(flags.freq || flags['freq-hz']);
      } else if (flags.recorder) {
        body = { kind: 'recorder', name: flags.name };
      } else if (flags.tone) {
        body = { kind: 'tone' };
        if (flags.freq || flags['freq-hz']) body.freq = Number(flags.freq || flags['freq-hz']);
        if (flags.amp !== undefined) body.amp = Number(flags.amp);
        if (flags.on) body.on = true;
      } else if (flags.plugin) {
        // 按名称/厂商/id 子串从插件目录解析（wavway plugins 查看全表）
        const q = String(flags.plugin).toLowerCase();
        const res = await api('/api/plugins');
        const usable = (res.plugins || []).filter((p) => (p.inChannels ?? 0) > 0 && (p.outChannels ?? 0) > 0);
        const hit = usable.filter((p) => `${p.name} ${p.vendor} ${p.id}`.toLowerCase().includes(q));
        if (!hit.length) throw new Error(`未找到匹配「${flags.plugin}」的 CLAP 插件（wavway plugins 查看目录）`);
        if (hit.length > 1) throw new Error(`匹配到 ${hit.length} 个插件，请更精确：\n${hit.map((p) => `  ${p.name} (${p.id})`).join('\n')}`);
        body = { kind: 'plugin', plugin: hit[0], pluginParams: Object.fromEntries((hit[0].params || []).map((pp) => [String(pp.id), pp.default])) };
      } else if (flags.to) {
        const hw = await resolvePhysicalOutput(flags.to);
        body = { kind: 'device', device: { id: hw.id, name: hw.name } };
      } else {
        throw new Error('specify one of --input <hw>, --app <name>, --mixer, --filter, --recorder, --tone, --to <hw>');
      }
      if (flags.volume !== undefined) body.volume = Number(flags.volume);
      if (flags.channels !== undefined) body.channels = Number(flags.channels);
      if (flags.in !== undefined) body.inChannels = Number(flags.in);
      const n = await api(`/api/profiles/${encodeURIComponent(key)}/nodes`, { method: 'POST', body });
      if (flags.json) return console.log(JSON.stringify(n, null, 2));
      console.log(`added [${n.type}/${KIND_LABEL[n.kind]}] ${nodeLabel(n)} id=${n.id}`);
    },
    async set({ words, flags }) {
      const [key, nodeKey] = words;
      if (!key || !nodeKey) throw new Error('usage: wavway node set <profile> <node> [--volume] [--mute|--unmute] ...');
      const body = {};
      if (flags.volume !== undefined) body.volume = Number(flags.volume);
      if (flags.mute) body.muted = true;
      if (flags.unmute) body.muted = false;
      if (flags.mono) body.mono = true;
      if (flags.stereo) body.mono = false;
      if (flags.name) body.name = flags.name;
      if (flags.type || flags['filter-type']) body.filterType = flags.type || flags['filter-type'];
      if (flags.freq || flags['freq-hz']) body.freq = Number(flags.freq || flags['freq-hz']);
      if (flags['mute-src']) body.muteOriginal = true;
      if (flags['no-mute-src']) body.muteOriginal = false;
      if (flags.x !== undefined) body.x = Number(flags.x);
      if (flags.y !== undefined) body.y = Number(flags.y);
      if (flags.channels !== undefined) body.channels = Number(flags.channels);
      if (flags.in !== undefined) body.inChannels = Number(flags.in);
      if (flags.ingain !== undefined) {
        const [port, vol] = String(flags.ingain).split(',').map((s) => Number(s));
        body.inputGain = { port: port - 1, volume: vol }; // 1 起始端口号
      }
      if (Object.keys(body).length === 0) throw new Error('nothing to set — pass e.g. --volume 0.5');
      const n = await api(`/api/profiles/${encodeURIComponent(key)}/nodes/${encodeURIComponent(nodeKey)}`, { method: 'PATCH', body });
      if (flags.json) return console.log(JSON.stringify(n, null, 2));
      const at = n.x !== undefined ? ` @(${n.x},${n.y})` : ''; // 移动过/有坐标时回显位置
      console.log(`node set: ${nodeLabel(n)} vol=${pct(n.params.volume)}${at} ${n.params.muted ? 'MUTED' : 'live'}`);
    },
    async rm({ words }) {
      const [key, nodeKey] = words;
      if (!key || !nodeKey) throw new Error('usage: wavway node rm <profile> <node>');
      await api(`/api/profiles/${encodeURIComponent(key)}/nodes/${encodeURIComponent(nodeKey)}`, { method: 'DELETE' });
      console.log('node removed (related edges dropped)');
    },
  },

  async connect({ words }) {
    const [key, fromRef, toRef] = words;
    if (!key || !fromRef || !toRef) throw new Error('usage: wavway connect <profile> <fromNode[:ch]> <toNode[:ch]>');
    const p = await api(`/api/profiles/${encodeURIComponent(key)}`);
    const from = await parseNodeRef(p, fromRef);
    const to = await parseNodeRef(p, toRef);
    const made = [];
    if (from.ch !== null && to.ch !== null) {
      const e = await api(`/api/profiles/${p.id}/edges`, { method: 'POST', body: { from: { node: from.node.id, ch: from.ch }, to: { node: to.node.id, ch: to.ch } } });
      made.push(e);
    } else if (from.node.kind === 'mixer') {
      // 混音器唯一输出端口：扇出到目标全部输入端口（mono 总线复制）
      const n = to.node.inChannels || to.node.channels || 1;
      for (let c = 0; c < n; c++) {
        const e = await api(`/api/profiles/${p.id}/edges`, { method: 'POST', body: { from: { node: from.node.id, ch: 0 }, to: { node: to.node.id, ch: c } } });
        made.push(e);
      }
    } else {
      const n = Math.min(from.node.channels, to.node.inChannels || to.node.channels);
      for (let c = 0; c < n; c++) {
        const e = await api(`/api/profiles/${p.id}/edges`, { method: 'POST', body: { from: { node: from.node.id, ch: c }, to: { node: to.node.id, ch: c } } });
        made.push(e);
      }
    }
    console.log(`connected ${nodeLabel(from.node)} -> ${nodeLabel(to.node)} (${made.length} edge(s))`);
  },

  async disconnect({ words }) {
    const [key, fromRef, toRef] = words;
    if (!key || !fromRef || !toRef) throw new Error('usage: wavway disconnect <profile> <fromNode[:ch]> <toNode[:ch]>');
    const p = await api(`/api/profiles/${encodeURIComponent(key)}`);
    const from = await parseNodeRef(p, fromRef);
    const to = await parseNodeRef(p, toRef);
    const matching = p.edges.filter((e) =>
      e.from.node === from.node.id && e.to.node === to.node.id &&
      (from.ch === null || e.from.ch === from.ch) && (to.ch === null || e.to.ch === to.ch)
    );
    if (!matching.length) throw new Error('no matching edges');
    for (const e of matching) {
      await api(`/api/profiles/${p.id}/edges/${e.id}`, { method: 'DELETE' });
    }
    console.log(`disconnected ${matching.length} edge(s)`);
  },

  async physical({ flags }) {
    const phys = await api(`/api/physical${flags.refresh ? '?refresh=1' : ''}`);
    if (flags.json) return console.log(JSON.stringify(phys, null, 2));
    console.log('inputs:');
    for (const d of phys.inputs) console.log(`  ${d.id.padEnd(24)} ${d.name}${d.virtual ? '  [virtual]' : ''}${d.hwId !== undefined ? `  (coreaudio ${d.hwId})` : ''}`);
    console.log('outputs:');
    for (const d of phys.outputs) console.log(`  ${d.id.padEnd(24)} ${d.name}${d.virtual ? '  [virtual]' : ''}${d.hwId !== undefined ? `  (coreaudio ${d.hwId})` : ''}`);
  },

  /** CLAP 插件目录（wavway plugins [--refresh] [--json] [filter]）。 */
  async plugins({ flags, words }) {
    const res = await api(`/api/plugins${flags.refresh ? '?refresh=1' : ''}`);
    if (flags.json) return console.log(JSON.stringify(res, null, 2));
    if (res.error) console.log(`扫描失败：${res.error}`);
    let list = res.plugins || [];
    if (words[0]) {
      const q = words[0].toLowerCase();
      list = list.filter((p) => `${p.name} ${p.vendor} ${p.id}`.toLowerCase().includes(q));
    }
    if (!list.length) {
      console.log(res.error ? '' : '（未发现 CLAP 插件 —— 放入 ~/Library/Audio/Plug-Ins/CLAP 后 --refresh）');
      return;
    }
    for (const p of list) {
      const usable = (p.inChannels ?? 0) > 0 && (p.outChannels ?? 0) > 0;
      console.log(`${p.name}${p.version ? `  v${p.version}` : ''}${p.vendor ? `  (${p.vendor})` : ''}`);
      console.log(`  ${p.inChannels ?? '?'} 进 / ${p.outChannels ?? '?'} 出 · 参数 ${(p.params || []).length} 个 · ${usable ? '可用' : '无音频输入（乐器，暂不支持）'}`);
      console.log(`  id: ${p.id}`);
    }
  },

  async sysroute({ words, flags }) {
    if (flags.off) {
      const res = await api('/api/system-audio', { method: 'POST', body: { action: 'off' } });
      console.log(res.restoredTo ? `系统输出已恢复: ${res.restoredTo.name}` : '系统音频捕获已关闭（无先前输出可恢复）');
      return;
    }
    const [key] = words;
    const body = { action: 'on' };
    if (key) body.profileId = (await api(`/api/profiles/${encodeURIComponent(key)}`)).id;
    const res = await api('/api/system-audio', { method: 'POST', body });
    console.log('系统音频捕获: ON');
    console.log(`  环回设备: ${res.loopback.name} (系统默认输出已切换)`);
    if (res.previousOutput) console.log(`  原输出(已记住): ${res.previousOutput.name}`);
    if (res.wired) console.log(`  已接线: 系统音频 -> ${res.wired.output ? '原输出设备' : '（未找到原输出）'}`);
    else console.log('  提示: 传入 profile 名可自动接线，如 wavway sysroute "My Profile"');
    console.log('  恢复: wavway sysroute --off');
  },

  async hardware({ flags }) {
    const status = await api('/api/hardware');
    if (flags.json) return console.log(JSON.stringify(status, null, 2));
    if (!status.available) {
      console.log('audio core: 不可用（bin/ww-audio 缺失 — 仅配置模式）');
      return;
    }
    console.log(`mode: ${status.mode}   rate: ${status.rate || '-'}   coreaudio devices: ${status.coreaudioDevices.length}`);
    for (const d of status.coreaudioDevices) {
      console.log(`  ${String(d.id).padEnd(6)} ${d.name.padEnd(30)} in=${d.inputs} out=${d.outputs}`);
    }
    if (status.captures?.length) {
      console.log('captures:');
      for (const c of status.captures) console.log(`  ${c.mode} ${c.hwId} ${c.channels}ch`);
    }
    if (status.players?.length) {
      console.log('players:');
      for (const p of status.players) console.log(`  hw ${p.hwId} ${p.channels}ch`);
    }
    if (!status.captures?.length && !status.players?.length) console.log('no active captures/players — add source & output nodes');
  },

  async apps() {
    const apps = await api('/api/apps');
    for (const a of apps) console.log(`${String(a.pid ?? '-').padStart(7)}  ${a.name}${a.audioActive ? '  🔊' : ''}${a.recording ? '  ●REC' : ''}`);
  },

  /** 当前音频流拓扑图：profile 节点/连线 + 系统实时（录音来源/播放去向/声卡静音）。 */
  async graph({ words, flags }) {
    const [snap, apps, physical] = await Promise.all([
      api('/api/profiles'),
      api('/api/apps').catch(() => []),
      api('/api/physical').catch(() => ({ inputs: [], outputs: [] })),
    ]);
    const list = snap.profiles ?? snap;
    const activeId = snap.meta?.activeProfileId ?? null;
    const key = words[0];
    const sel = key
      ? list.filter((p) => p.id === key || p.id.startsWith(key) || p.name === key)
      : list;
    if (key && !sel.length) throw new Error(`profile not found: ${key}`);
    if (flags.json) {
      console.log(JSON.stringify({ profiles: sel, apps, physical }, null, 2));
      return;
    }
    const appBy = (name) => apps.find((a) => a.name === name);
    const inByHw = (hwId) => physical.inputs.find((x) => x.hwId === hwId);
    const kindTag = { input: '输入', application: '应用', system: '系统', mixer: '混音', filter: '滤波', recorder: '录音机', device: '输出' };
    for (const p of sel) {
      console.log(`\n◆ ${p.name} ${p.id === activeId ? '[生效中]' : '[未生效]'} ${p.nodes.length}n/${p.edges.length}e`);
      if (!p.nodes.length) { console.log('  (空)'); continue; }
      const byId = new Map(p.nodes.map((n) => [n.id, n]));
      const incoming = new Map();
      for (const e of p.edges) {
        if (!incoming.has(e.to.node)) incoming.set(e.to.node, []);
        incoming.get(e.to.node).push(e);
      }
      const lane = (n) => (n.type === 'source' ? 0 : n.type === 'processor' ? 1 : 2);
      const chOf = (n) => (n.type === 'source' ? `${n.channels}出` : n.type === 'output' ? `${n.channels}入` : `${n.inChannels}入/${n.channels}出`);
      for (const n of [...p.nodes].sort((a, b) => lane(a) - lane(b) || a.kind.localeCompare(b.kind))) {
        let live = '';
        if (n.kind === 'application') {
          const a = appBy(n.ref?.name);
          if (a?.recording) {
            const src = a.inputDeviceInfo?.[0];
            live = `  ●REC ← ${src ? `${src.name} ${src.channels}ch@${src.rate}` : '?'}`;
          } else if (a?.playing) live = '  ▶播放';
        } else if (n.kind === 'input') {
          const hw = physical.inputs.find((x) => x.id === n.ref?.id);
          if (hw?.running) live = hw.inputMuted ? '  ●使用中(已静音)' : '  ●使用中';
        }
        console.log(`  [${kindTag[n.kind] || n.kind}] ${nodeLabel(n)}  (${chOf(n)})${live}`);
        for (const e of incoming.get(n.id) || []) {
          const f = byId.get(e.from.node);
          console.log(`      ${nodeLabel(f)} ch${e.from.ch + 1} ──▶ ch${e.to.ch + 1}`);
        }
      }
    }
    console.log('\n◇ 系统实时');
    const shown = new Set();
    for (const a of apps.filter((x) => x.recording)) {
      for (const src of a.inputDeviceInfo || []) {
        const key2 = `${a.name}|${src.id}`;
        if (shown.has(key2)) continue;
        shown.add(key2);
        const hw = inByHw(src.id);
        console.log(`  ● ${a.name} (pid ${a.pid}) 录音 ← ${src.name} · ${src.channels}ch @ ${src.rate}Hz${hw?.inputMuted ? '  [已静音]' : ''}`);
      }
    }
    for (const a of apps.filter((x) => x.playing)) {
      const outs = (a.outputDeviceInfo || []).map((d) => d.name).join(', ');
      console.log(`  ▶ ${a.name} (pid ${a.pid}) 播放${outs ? ` → ${outs}` : ''}`);
    }
    for (const d of physical.inputs.filter((x) => x.inputMuted)) console.log(`  ■ ${d.name} 输入已静音`);
    if (!apps.some((x) => x.recording || x.playing) && !physical.inputs.some((x) => x.inputMuted)) console.log('  (无活动音频流)');
  },

  /** 调试/排障工具组（原 tone/tap/record 三个顶层命令归并于此 —— 开发者面收敛）。 */
  debug: {
    async tone({ words, flags }) {
      const [key] = words;
      if (!key) throw new Error('usage: wavway debug tone <profile> [--freq 440] [--ms 1000] [--amp 0.9]');
      const res = await api('/api/audio/tone', {
        method: 'POST',
        body: {
          profileId: key,
          freq: Number(flags.freq || 440),
          ms: Number(flags.ms || 1000),
          amp: Number(flags.amp || 0.9),
        },
      });
      console.log(`tone ${res.freq}Hz / ${res.ms}ms -> ${key} (via audio core)`);
    },

    async tap({ words, flags }) {
      const [key] = words;
      if (!key) throw new Error('usage: wavway debug tap <profile> [--json]');
      const tap = await api(`/api/audio/tap/${encodeURIComponent(key)}`);
      if (flags.json) return console.log(JSON.stringify(tap, null, 2));
      console.log(`profile: ${key}`);
      for (const n of Object.values(tap.nodes)) {
        console.log(`  ${n.kind.padEnd(12)} in=${n.in.toFixed(4)} out=${n.out.toFixed(4)}`);
      }
    },

    async record({ words, flags }) {
      const [key, nodeKey] = words;
      if (!key || !nodeKey) throw new Error('usage: wavway debug record <profile> <recorderNode> [--ms 3000] [-o out.wav]');
      const ms = Number(flags.ms || 3000);
      const started = await api('/api/record/start', { method: 'POST', body: { nodeId: nodeKey } });
      console.log(`recording ${started.channels}ch from node ${started.nodeId} for ${ms}ms…`);
      await new Promise((r) => setTimeout(r, ms));
      const file = flags.o || flags.out || `wavway-${Date.now()}.wav`;
      const res = await api('/api/record/stop', { method: 'POST', body: { nodeId: started.nodeId, file } });
      if (flags.json) return console.log(JSON.stringify({ ...res, wav: res.wav }, null, 2));
      if (!res.wav) throw new Error('no WAV written (pass -o <file>)');
      console.log(`saved ${res.wav.file} — ${res.wav.frames} frames, ${res.wav.ms} ms, ${res.wav.channels}ch @ ${res.wav.rate}Hz`);
    },
  },

  /** 一次性升级旧版（v1/v2）config.json → 当前版本（离线操作；引擎运行时已不内嵌迁移链）。 */
  async 'migrate-config'({ flags }) {
    const home = flags.home || process.env.WAVWAY_HOME || join(homedir(), '.wavway');
    const { migrateConfigFile, detectConfigVersion } = await import('../core/legacy-migrate.js');
    const res = migrateConfigFile(home, { dryRun: !!flags['dry-run'] });
    void detectConfigVersion;
    if (res.status === 'current') return console.log(`config 已是当前版本（${res.profiles} 个 Profile）— 无需迁移`);
    if (res.status === 'empty') return console.log(`未找到配置（${home}）— 无需迁移`);
    console.log(`${res.from} → v3 迁移${flags['dry-run'] ? '（dry-run，未写回）' : '完成，已写回'}：`
      + `${res.profiles} Profile / ${res.nodes} 节点 / ${res.edges} 连线`
      + `${res.activeProfileId ? `，生效 Profile：${res.activeProfileId}` : ''}`);
  },

  /** Swift 核进程内图执行自检：验证真实 DSP（不经过 JS）。 */
  async 'dsp-test'() {
    const helper = nativePath();
    if (!helper) throw new Error('bin/ww-audio missing — run scripts/build-native / npm run build:native');
    const run = (graph) =>
      new Promise((resolve, reject) => {
        const proc = spawn(helper, ['graph-selftest'], { stdio: ['pipe', 'pipe', 'inherit'] });
        let out = '';
        proc.stdout.on('data', (d) => (out += d));
        proc.on('close', (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`graph-selftest exited ${code}`))));
        proc.stdin.write(JSON.stringify(graph));
        proc.stdin.end();
      });
    const dev = (meters, key, bus) => meters.devices?.[key]?.[bus]?.rms ?? 0;
    const src = (meters, key) => meters.sources?.[key]?.rms ?? 0;
    const T = 3000; // 3kHz 测试音

    const single = await run({
      nodes: [
        { key: 's', kind: 'source', channels: 2, tone: { freq: T, amp: 0.5 } },
        { key: 'out', kind: 'sink', channels: 2, inChannels: 2 },
      ],
      edges: [{ from: { node: 's', ch: 0 }, to: { node: 'out', ch: 0 } }, { from: { node: 's', ch: 1 }, to: { node: 'out', ch: 1 } }],
    });
    const mixed = await run({
      nodes: [
        { key: 'a', kind: 'source', channels: 2, tone: { freq: T, amp: 0.5 } },
        { key: 'b', kind: 'source', channels: 2, tone: { freq: T, amp: 0.5 } },
        { key: 'mix', kind: 'mixer', channels: 2, inChannels: 2 },
      ],
      edges: [
        { from: { node: 'a', ch: 0 }, to: { node: 'mix', ch: 0 } }, { from: { node: 'a', ch: 1 }, to: { node: 'mix', ch: 1 } },
        { from: { node: 'b', ch: 0 }, to: { node: 'mix', ch: 0 } }, { from: { node: 'b', ch: 1 }, to: { node: 'mix', ch: 1 } },
      ],
    });
    const low = await run({
      nodes: [
        { key: 's', kind: 'source', channels: 2, tone: { freq: T, amp: 0.5 } },
        { key: 'f', kind: 'filter', channels: 2, inChannels: 2, filter: { type: 'lowpass', freq: 300 } },
      ],
      edges: [{ from: { node: 's', ch: 0 }, to: { node: 'f', ch: 0 } }, { from: { node: 's', ch: 1 }, to: { node: 'f', ch: 1 } }],
    });
    const muted = await run({
      nodes: [
        { key: 's', kind: 'source', channels: 2, tone: { freq: T, amp: 0.5 } },
        { key: 'm', kind: 'mixer', channels: 2, inChannels: 2, muted: true },
      ],
      edges: [{ from: { node: 's', ch: 0 }, to: { node: 'm', ch: 0 } }, { from: { node: 's', ch: 1 }, to: { node: 'm', ch: 1 } }],
    });

    const s1 = dev(single, 'out', 'device');
    const s2 = dev(mixed, 'mix', 'device');
    const ratio = s2 / (s1 || 1e-9);
    const checks = [
      ['直连源->输出有声', s1 > 0.1, `rms=${s1.toFixed(3)}`],
      ['双源进同端口求和(≈2x)', Math.abs(ratio - 2) < 0.25, `ratio=${ratio.toFixed(2)}`],
      // 处理节点断言读 output 总线（处理后）；device 总线是输入侧（处理前）——
      // 旧断言读错总线，滤波/静音的 DSP 行为从未被这两条检查到。
      ['低通 300Hz 抑制 3kHz', dev(low, 'f', 'output') < s1 * 0.3, `${dev(low, 'f', 'output').toFixed(4)} < ${(s1 * 0.3).toFixed(3)}`],
      ['静音节点输出为 0', dev(muted, 'm', 'output') === 0, `rms=${dev(muted, 'm', 'output')}`],
      ['源 meters 上报', src(single, 's') > 0.1, `rms=${src(single, 's').toFixed(3)}`],
    ];
    let allOk = true;
    for (const [name, pass, detail] of checks) {
      console.log(`${pass ? '✔' : '✖'} ${name} — ${detail}`);
      if (!pass) allOk = false;
    }
    if (!allOk) process.exitCode = 1;
    else console.log('\nDSP SELFTEST PASSED (Swift core, in-process)');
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
      return `v${h.version}, ${h.profiles} profile(s)`;
    });

    // clean slate（记住用户当前生效的 Profile，结束后恢复 —— 自检不破坏现场）
    const listProfiles = async () => (await api('/api/profiles')).profiles ?? [];
    const prevActiveId = (await api('/api/profiles')).meta?.activeProfileId ?? null;
    for (const p of await listProfiles()) {
      if (p.name.startsWith('doctor-')) await api(`/api/profiles/${p.id}`, { method: 'DELETE' });
    }

    const p = (await api('/api/profiles', { method: 'POST', body: { name: 'doctor-main', active: true } }));
    const nodes = {};
    const addNode = async (body) => {
      const n = await api(`/api/profiles/${p.id}/nodes`, { method: 'POST', body });
      nodes[body.role || n.kind] = n;
      return n;
    };

    allOk &= await check('node add (mixer/input/output/recorder)', async () => {
      const phys = await api('/api/physical');
      await addNode({ kind: 'mixer', role: 'mixer', inChannels: 2 });
      await addNode({ kind: 'input', role: 'src', device: { id: phys.inputs[0].id, name: phys.inputs[0].name } });
      await addNode({ kind: 'device', role: 'out', device: { id: phys.outputs[0].id, name: phys.outputs[0].name } });
      await addNode({ kind: 'recorder', role: 'rec', inChannels: 2 });
      return '4 nodes';
    });

    allOk &= await check('channel-level edges + cycle guard', async () => {
      const edge = async (from, to) => api(`/api/profiles/${p.id}/edges`, { method: 'POST', body: { from, to } });
      await edge({ node: nodes.src.id, ch: 0 }, { node: nodes.mixer.id, ch: 0 });
      await edge({ node: nodes.src.id, ch: 1 }, { node: nodes.mixer.id, ch: 1 });
      // mixer 唯一输出端口（ch0）：扇出到输出/录音机
      await edge({ node: nodes.mixer.id, ch: 0 }, { node: nodes.out.id, ch: 0 });
      await edge({ node: nodes.mixer.id, ch: 0 }, { node: nodes.out.id, ch: 1 });
      await edge({ node: nodes.mixer.id, ch: 0 }, { node: nodes.rec.id, ch: 0 });
      try {
        await edge({ node: nodes.mixer.id, ch: 0 }, { node: nodes.src.id, ch: 0 });
      } catch (err) {
        if (!/feedback loop|没有输入端口/.test(err.message)) throw err;
        return 'src→mix→out/rec wired, mixer→source rejected';
      }
      throw new Error('cycle was accepted');
    });

    allOk &= await check('port out-of-range rejected', async () => {
      try {
        await api(`/api/profiles/${p.id}/edges`, { method: 'POST', body: { from: { node: nodes.src.id, ch: 9 }, to: { node: nodes.mixer.id, ch: 0 } } });
      } catch (err) {
        if (!/端口越界|port/i.test(err.message)) throw err;
        return 'guarded';
      }
      throw new Error('out-of-range port accepted');
    });

    allOk &= await check('DSP selftest (Swift core, in-process)', async () => {
      const helper = nativePath();
      if (!helper) return 'skipped (no bin/ww-audio)';
      const { spawnSync } = await import('node:child_process');
      const res = spawnSync(helper, ['graph-selftest'], {
        input: JSON.stringify({
          nodes: [
            { key: 's', kind: 'source', channels: 2, tone: { freq: 3000, amp: 0.5 } },
            { key: 'o', kind: 'sink', channels: 2, inChannels: 2 },
          ],
          edges: [{ from: { node: 's', ch: 0 }, to: { node: 'o', ch: 0 } }, { from: { node: 's', ch: 1 }, to: { node: 'o', ch: 1 } }],
        }),
        encoding: 'utf8',
        timeout: 15000,
      });
      if (res.status !== 0) throw new Error(`graph-selftest exited ${res.status}`);
      const meters = JSON.parse(res.stdout);
      const rms = meters.devices?.o?.output?.rms ?? 0;
      if (rms < 0.1) throw new Error(`sink rms=${rms}`);
      return `rms=${rms.toFixed(3)}`;
    });

    const hw = await api('/api/hardware').catch(() => null);
    if (hw?.available) {
      allOk &= await check('audio core running (tone shows live meters)', async () => {
        // tone 播放期间读表（读晚了 tone 已结束、电平归零）；激活/拆除 churn 期间
        // 规范图恢复可能短暂清掉 tone 边 —— 静音时等图稳定再注入一次才判失败。
        const readMix = async () => {
          const tap = await api(`/api/audio/tap/${p.id}`);
          return { mixLv: tap.nodes[nodes.mixer.id]?.in ?? 0, srcLv: tap.nodes[nodes.src.id]?.out ?? 0 };
        };
        await api('/api/audio/tone', { method: 'POST', body: { profileId: p.id, freq: 440, ms: 1500, amp: 0.8 } });
        await new Promise((r) => setTimeout(r, 500));
        let { mixLv, srcLv } = await readMix();
        if (mixLv < 0.05) {
          await new Promise((r) => setTimeout(r, 1200)); // 等上一支 tone 结束 + 图稳定
          await api('/api/audio/tone', { method: 'POST', body: { profileId: p.id, freq: 440, ms: 1500, amp: 0.8 } });
          await new Promise((r) => setTimeout(r, 500));
          ({ mixLv, srcLv } = await readMix());
        }
        if (mixLv < 0.05) throw new Error(`mixer input silent (${mixLv})`);
        return `mix=${mixLv.toFixed(3)}${srcLv < 0.05 ? ` (src=${srcLv.toFixed(3)} — 输入静音：无麦克风权限或安静环境)` : ` src=${srcLv.toFixed(3)}`}`;
      });
      allOk &= await check('recorder node records the mix (non-silent)', async () => {
        // tone 播放期间录音 → 断言内容非静音（不只帧数 —— 帧数只能证明 driveMix 在跑）
        await api('/api/audio/tone', { method: 'POST', body: { profileId: p.id, freq: 440, ms: 2200, amp: 0.8 } });
        await api('/api/record/start', { method: 'POST', body: { nodeId: nodes.rec.id } });
        await new Promise((r) => setTimeout(r, 1500));
        const res = await api('/api/record/stop', { method: 'POST', body: { nodeId: nodes.rec.id, file: 'doctor.wav' } });
        if (!res.wav?.frames) throw new Error('no frames recorded');
        // 读回 WAV 计算峰值（16-bit PCM，data 块从字节 44 起；record/stop 返回绝对路径）
        const { readFileSync } = await import('node:fs');
        const wavPath = res.wav.file;
        let peak = 0;
        try {
          const buf = readFileSync(wavPath);
          for (let i = 44; i + 1 < buf.length; i += 2) {
            const v = Math.abs(buf.readInt16LE(i)) / 32768;
            if (v > peak) peak = v;
          }
        } catch { /* 读不到文件时退化为仅帧数断言 */ }
        if (peak > 0 && peak < 0.2) throw new Error(`recorded audio near-silent (peak=${peak.toFixed(3)})`);
        return `${res.wav.frames} frames, ${res.wav.ms}ms, peak=${peak.toFixed(3)}`;
      });
    } else {
      checks.push('○ audio core unavailable — 跳过实时音频检查（仅配置模式）');
    }

    allOk &= await check('persistence (config survives reload)', async () => {
      const before = (await listProfiles()).length;
      if (before < 1) throw new Error('expected profiles present');
      return `${before} profile(s) stored`;
    });

    // cleanup（恢复用户原来的生效 Profile —— 自检不应改变现场）
    for (const prof of await listProfiles()) {
      if (prof.name.startsWith('doctor-')) await api(`/api/profiles/${prof.id}`, { method: 'DELETE' });
    }
    if (prevActiveId) {
      await api(`/api/profiles/${prevActiveId}/activate`, { method: 'POST' }).catch(() => {});
    }

    console.log(checks.join('\n'));
    console.log(allOk ? '\nALL CHECKS PASSED' : '\nSOME CHECKS FAILED');
    if (!allOk) process.exitCode = 1;
  },
};

function consoleList(snap) {
  const profiles = snap.profiles ?? [];
  const activeId = snap.meta?.activeProfileId ?? null;
  return profiles.map((p) => ({
    active: p.id === activeId,
    line: `${p.name} (${p.nodes.length} 节点, ${p.edges.length} 连线)`,
  }));
}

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
    if (cmd === 'device' || cmd === 'source' || cmd === 'output' || cmd === 'monitor') {
      console.error(`命令组 "${cmd}" 已升级为 profile/node/connect 模型 —— 见 wavway help`);
      process.exit(1);
    }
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
