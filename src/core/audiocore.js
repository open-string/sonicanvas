import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { inPortCount, outPortCount } from './model.js';

/** 定位 Swift 助手二进制（项目 bin/ 或 SONICANVAS_AUDIO_HELPER 覆盖）。 */
export function defaultHelperCmd(root) {
  if (process.env.SONICANVAS_AUDIO_HELPER) return [process.env.SONICANVAS_AUDIO_HELPER];
  const path = join(root, 'bin', 'sc-audio');
  return existsSync(path) ? [path] : null;
}

/**
 * AudioCore — manages the resident Swift audio core (`sc-audio core`).
 *
 * All realtime audio (process taps, device capture, 10ms mixing, filters,
 * playback, WAV recording) happens inside the core; this client only:
 *  - 把「生效中的 Profile」图编译为 `mix.set`（compileGraph 单一编译器，
 *    tone 临时注入也走它 —— 不再有第二份图重建逻辑）
 *  - keeps source/output endpoints in sync（tap 并发挂载）
 *  - 调和应用 PID / 设备表 / 默认设备（全部核内查询，事件驱动）
 *  - feeds core meters back into engine.levels (SSE/GUI unchanged)
 *  - forwards record/tone requests
 */
const APP_RECONCILE_MS = 15000;

/** WebKit 宿主（Safari 等）的音频 IO 不在浏览器主进程，而在每窗口一个的
 *  com.apple.WebKit.GPU XPC 进程里 —— 主进程从不持有音频流。检测与 tap 捕获
 *  都必须归因到 GPU 进程（tap 主进程将一无所获）。见 mergeWebkitProxyApps。 */
const WEBKIT_GPU = 'com.apple.WebKit.GPU';
const isWebkitGpu = (a) => (a?.name || '') === WEBKIT_GPU || (a?.bundleId || '') === WEBKIT_GPU;

/** 把 WebKit GPU 进程的音频活动并入其宿主应用行（导出供单测）。
 *  - 多 GPU 实例（多窗口）：标志取或；pid 取「有活动」的实例（无则取第一个），
 *    同时有活动的多窗口只能 tap 其一（tap 语义本就按进程，多窗口共用主进程名）。
 *  - 设备信息按 id 去重合并（红线去向/来源归因用）。
 *  - 宿主主进程不在表里时原样返回（理论不发生，防御性保留）。 */
export function mergeWebkitProxyApps(rawApps) {
  const gpus = rawApps.filter(isWebkitGpu);
  if (!gpus.length) return rawApps;
  const host = rawApps.find((a) => !isWebkitGpu(a) && ((a?.bundleId || '') === 'com.apple.Safari' || (a?.name || '') === 'Safari'));
  if (!host) return rawApps;
  const dedupeById = (rows) => {
    const seen = new Set();
    return rows.filter((d) => (seen.has(d.id) ? false : (seen.add(d.id), true)));
  };
  const activeGpu = gpus.find((a) => a.playing || a.recording) || gpus[0];
  const merged = {
    ...host,
    pid: host.playing || host.recording ? host.pid : activeGpu.pid,
    playing: !!host.playing || gpus.some((a) => a.playing),
    recording: !!host.recording || gpus.some((a) => a.recording),
    audioActive: !!host.audioActive || gpus.some((a) => a.audioActive),
    inputDevices: [...new Set([...(host.inputDevices || []), ...gpus.flatMap((g) => g.inputDevices || [])])],
    outputDeviceInfo: dedupeById([...(host.outputDeviceInfo || []), ...gpus.flatMap((g) => g.outputDeviceInfo || [])]),
    inputDeviceInfo: dedupeById([...(host.inputDeviceInfo || []), ...gpus.flatMap((g) => g.inputDeviceInfo || [])]),
    proxied: true, // 音频来自 WebKit GPU 进程（GUI 不特别展示，调试用）
  };
  return rawApps.filter((a) => a !== host && !isWebkitGpu(a)).concat(merged);
}

/** 把 helper 音频进程并入其归责宿主应用行（导出供单测）。
 *  Chrome/Electron 多进程架构：音频出在「Google Chrome Helper」等工具进程，核按
 *  TCC 归责语义上报 hostPid/hostName/hostBundle（见 collectAudioProcesses）。归并后：
 *  - 名称/图标/isApp = 宿主应用（用户认知层）；
 *  - pid = 实际持有音频的活动进程（tap 语义按进程 —— tap 宿主主进程将一无所获，
 *    这也是同名多 helper 时「显示在播、电平却空」的根源：名->pid 映射命中静默行）；
 *  - 标志取或、设备信息按 id 去重合并（琥珀线去向/录音来源归因）；
 *  - aliases 保留被并入行的原始进程名 —— 旧配置按 helper 名固定的节点仍可解析 pid。 */
export function mergeHelperApps(rawApps) {
  const byHost = new Map(); // hostPid -> [helper rows]
  for (const a of rawApps) {
    if (a?.hostPid > 0 && a.hostName) {
      if (!byHost.has(a.hostPid)) byHost.set(a.hostPid, []);
      byHost.get(a.hostPid).push(a);
    }
  }
  if (!byHost.size) return rawApps;
  const dedupeById = (rows) => {
    const seen = new Set();
    return rows.filter((d) => (seen.has(d.id) ? false : (seen.add(d.id), true)));
  };
  const out = rawApps.filter((a) => !(a?.hostPid > 0 && a.hostName));
  for (const [hostPid, group] of byHost) {
    // 宿主主进程自己也持有音频客户端时（自身无 hostPid）一并吸收
    const hostIdx = out.findIndex((a) => a.pid === hostPid);
    const host = hostIdx >= 0 ? out.splice(hostIdx, 1)[0] : null;
    const rows = host ? [host, ...group] : group;
    const active = rows.find((a) => a.playing) || rows.find((a) => a.recording) || rows[0];
    const hostName = group[0].hostName;
    out.push({
      ...(host || {}),
      name: hostName,
      pid: active.pid,
      bundleId: host?.bundleId || group[0].bundleId || null,
      bundle: group[0].hostBundle || host?.bundle || '',
      isApp: true,
      playing: rows.some((a) => a.playing),
      recording: rows.some((a) => a.recording),
      audioActive: rows.some((a) => a.audioActive),
      inputDevices: [...new Set(rows.flatMap((a) => a.inputDevices || []))],
      outputDevices: [...new Set(rows.flatMap((a) => a.outputDevices || []))],
      inputDeviceInfo: dedupeById(rows.flatMap((a) => a.inputDeviceInfo || [])),
      outputDeviceInfo: dedupeById(rows.flatMap((a) => a.outputDeviceInfo || [])),
      proxied: true, // 音频来自 helper 进程（GUI 不特别展示，调试用）
      aliases: [...new Set(rows.map((a) => a.name).filter((n) => n && n !== hostName))],
    });
  }
  return out;
}

/** Block 编译期展开（compileGraph 前置的纯数据变换，导出供单测）：
 *  block 节点替换为 `blockId/internalId` 命名空间化的内部节点 + 内部线，外部线按端口
 *  映射改接内部目标；MIDI 入线扇出到全部内部 MIDI 入口。
 *  静音的 Block 不展开（内部端点/SEQ 全停，外部线落空即静默）。
 *  aliases 回填 `内部节点id -> {block, in?, out?}`（Block 卡电平 = 喂出口/入口节点的电平）。 */
export function expandBlocks(profile, aliases = new Map()) {
  if (!profile.nodes.some((n) => n.kind === 'block')) return { nodes: profile.nodes, edges: profile.edges };
  const nodes = [];
  const edges = [];
  const inMap = new Map(); // `${blockId}:${ch}` -> {node, ch}（命名空间化后）
  const outMap = new Map();
  const midiInMap = new Map(); // blockId -> [内部乐器 id]
  const blockIds = new Set();
  for (const n of profile.nodes) {
    if (n.kind !== 'block') { nodes.push(n); continue; }
    blockIds.add(n.id);
    if (n.params.muted) continue;
    const def = n.block || {};
    const ns = (id) => `${n.id}/${id}`;
    for (const inner of def.nodes || []) {
      const clone = JSON.parse(JSON.stringify(inner));
      clone.id = ns(inner.id);
      nodes.push(clone);
    }
    for (const e of def.edges || []) {
      const clone = JSON.parse(JSON.stringify(e));
      clone.from = { ...clone.from, node: ns(e.from.node) };
      clone.to = { ...clone.to, node: ns(e.to.node) };
      edges.push(clone);
    }
    (def.inputs || []).forEach((p, i) => inMap.set(`${n.id}:${i}`, { node: ns(p.node), ch: p.ch }));
    (def.outputs || []).forEach((p, i) => outMap.set(`${n.id}:${i}`, { node: ns(p.node), ch: p.ch }));
    midiInMap.set(n.id, (def.midiIns || []).map((p) => ns(p.node)));
    for (const p of def.outputs || []) {
      const a = aliases.get(ns(p.node)) || { block: n.id };
      a.out = true;
      aliases.set(ns(p.node), a);
    }
    for (const p of def.inputs || []) {
      const a = aliases.get(ns(p.node)) || { block: n.id };
      a.in = true;
      aliases.set(ns(p.node), a);
    }
  }
  for (const e of profile.edges) {
    let from = { ...e.from };
    let to = { ...e.to };
    if (blockIds.has(from.node)) {
      if (e.midi) continue; // Block 无 MIDI 出口
      const m = outMap.get(`${from.node}:${from.ch}`);
      if (!m) continue;
      from = { node: m.node, ch: m.ch };
    }
    if (blockIds.has(to.node)) {
      if (e.midi) {
        // MIDI 入线扇出到全部内部 MIDI 入口（Block 侧是单个合并端口）
        for (const tgt of midiInMap.get(to.node) || []) {
          edges.push({ ...e, from, to: { node: tgt, ch: 0 } });
        }
        continue;
      }
      const m = inMap.get(`${to.node}:${to.ch}`);
      if (!m) continue;
      to = { node: m.node, ch: m.ch };
    }
    edges.push({ ...e, from, to });
  }
  return { nodes, edges };
}

export class AudioCore {
  constructor(engine, { helperCmd, logger = () => {} } = {}) {
    this.mode = 'core';
    this.engine = engine;
    this.helperCmd = helperCmd;
    this.log = logger;
    this.proc = null;
    this.seq = 0;
    this.pending = new Map(); // id -> {resolve, reject, timer}
    this.devices = [];
    this.coreSources = new Map(); // key -> {kind, pid?, hwId?, params}
    this._syncFails = 0; // 连续全量同步失败计数（≥3 触发杀核重启的看门狗）
    this.coreOutputs = new Map(); // key -> {hwId, channels}
    this.ready = false;
    this._syncTimer = null;
    this._syncDue = 0; // 挂起同步的到期时刻（更早的 fastSync 请求会提前重挂定时器）
    this._reconcileTimer = null;
    this._meters = { sources: {}, devices: {} };
    this._nodeProfiles = new Map(); // nodeId -> profileId（meters 归属）
    this.appPids = new Map(); // 应用名 -> 当前 pid
    this._resolvedPids = new Map(); // 应用节点 id -> 已挂载 pid
    this._activeRecs = new Map(); // nodeId -> {key, startedAt}
    this.defaults = null; // {input, output} 硬件 id（hello + defaults.changed 事件维护）
    this.coreVersion = null; // 核协议版本（core.hello 上报）
    this.appListAt = 0; // appList 最后更新时间（/api/apps 缓存判断）
    // 插件断路器（audit P6）：运行时插件与核同进程，确定性崩溃的插件会把
    // 「退避重启 + 重发同一张图」变成无限崩溃循环。连续快速崩溃且图里有插件时，
    // 后续编译把插件节点降级直通（core.plugin 不下发 —— 核侧 pluginInst 为 nil
    // 即直通），先恢复音频；用户改动图中插件集合后自动解除重试。
    this._coreStartAt = 0;
    this._rapidCrashes = 0;
    this.pluginQuarantine = false;
    this._quarantineSig = '';
  }

  get available() {
    return !!(this.helperCmd && existsSync(this.helperCmd[0]));
  }

  async start() {
    if (this.started || !this.available) return this.available;
    await new Promise((resolve, reject) => {
      this.proc = spawn(this.helperCmd[0], [...this.helperCmd.slice(1), 'core'], { stdio: ['pipe', 'pipe', 'pipe'] });
      // StringDecoder：`buf += d` 会把每个 chunk 各自按 utf8 解码再拼接 —— 多字节字符
      // （中文设备名）恰好拆在两个 chunk 边界时解成替换符，整行 JSON 静默丢弃；
      // 最坏是较大的 core.hello 被拆包损坏导致握手超时、整机进「仅配置模式」。
      const decoder = new StringDecoder('utf8');
      let buf = '';
      this.proc.stdout.on('data', (d) => {
        buf += decoder.write(d);
        let nl;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (line) this._onMessage(line);
        }
        if (buf.length > 8 * 1024 * 1024) buf = ''; // 防御：无换行的失控行不吃满内存
      });
      this.proc.stderr.on('data', (d) => this.log(`core: ${d.toString().trim().split('\n').pop()}`));
      this.proc.stdin.on('error', () => {}); // close 竞态窗口的异步 EPIPE 由 call() 拒绝处理
      this.proc.on('close', (code, signal) => this._onCoreExit(code, signal));
      this.proc.on('error', reject);
      resolve();
    });
    this.started = true;
    this._coreStartAt = Date.now();
    const hello = await this.call('core.hello', {}, 10000);
    this.devices = hello.devices || [];
    this.defaults = hello.defaults || null;
    this.corePid = hello.pid || null; // 音频核自身 —— 进程表里过滤掉（它永远在录音/播放）
    this.coreVersion = hello.version ?? null; // 核协议版本（设置「关于」展示）
    this.ready = true;
    if (!this._wired) {
      // 图变更 → 重新编译（进程生命周期内只挂一次，重启监督不会重复注册）
      this._wired = true;
      // fastSync（纯参数变更，engine.updateNode 标记）走 30ms 短去抖 —— 拖滑杆跟手
      this.engine.on('profiles', (_snap, meta) => this.scheduleSync(meta?.fastSync ? 30 : 150));
      this._reconcileTimer = setInterval(() => this._reconcileApps(), APP_RECONCILE_MS);
      this._reconcileTimer.unref?.();
    }
    await this._reconcileApps();
    this.scheduleSync();
    this.log(`audio core ready: ${this.devices.length} devices`);
    return true;
  }

  /** 生效图中插件节点的身份签名（断路器按它判断用户是否改动过插件集合）。 */
  _pluginSignature() {
    const profile = this.engine.activeProfile?.();
    if (!profile) return '';
    return profile.nodes
      .filter((n) => n.kind === 'plugin')
      .map((n) => `${n.ref?.format}|${n.ref?.path || ''}#${n.ref?.pluginId}`)
      .sort()
      .join(';');
  }

  /** 核退出：清理僵尸端点状态，带退避自动重启（图会完整重编译）。 */
  _onCoreExit(code, signal) {
    this.ready = false;
    this.started = false;
    this.coreSources.clear();
    this.coreOutputs.clear();
    this._activeRecs.clear();
    for (const p of this.pending.values()) p.reject(new Error(`core exited (${code}/${signal})`));
    this.pending.clear();
    // 插件断路器：30s 内的退出算快速崩溃；连续 2 次且图里有插件 → 降级直通恢复音频。
    // 看门狗 SIGKILL 的自杀重启不计入（那是核无响应，不是插件崩溃）。
    const uptime = this._coreStartAt ? Date.now() - this._coreStartAt : Infinity;
    if (signal !== 'SIGKILL' && uptime < 30000) {
      this._rapidCrashes += 1;
      const sig = this._pluginSignature();
      if (this._rapidCrashes >= 2 && sig && !this.pluginQuarantine) {
        this.pluginQuarantine = true;
        this._quarantineSig = sig;
        this.log(`core crashed ${this._rapidCrashes}x rapidly with plugins in graph — bypassing plugins (edit the graph's plugins to retry)`);
        this.engine.emit('ambient', { kind: 'plugin-quarantine', active: true });
      }
    } else if (uptime >= 30000) {
      this._rapidCrashes = 0;
    }
    // 冻结的 levels 立即清空，GUI 不会显示幽灵电平
    this.engine.levels = {};
    this.engine.emit('levels', {});
    this.log(`core exited (${code}/${signal}) — 1s 后自动重启`);
    const restart = async (delay) => {
      await new Promise((r) => setTimeout(r, delay));
      if (this._stopped) return;
      try {
        const ok = await this.start();
        if (ok) {
          this.log('audio core restarted');
          return;
        }
      } catch {
        /* 重启失败继续退避 */
      }
      if (!this._stopped) restart(Math.min(delay * 2, 10000));
    };
    restart(1000);
  }

  _onMessage(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.id !== undefined && (msg.ok !== undefined || msg.error)) {
      const p = this.pending.get(msg.id);
      if (p) {
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(String(msg.error)));
        else p.resolve(msg.result || {});
      }
      return;
    }
    this._onEvent(msg);
  }

  _onEvent(msg) {
    const { event, data } = msg;
    if (event === 'meters') {
      this._meters = data || {};
      this._pushLevels();
    } else if (event === 'devices.changed') {
      this.devices = (data && data.devices) || [];
      this.engine.emit('ambient', { kind: 'devices' });
      this.scheduleSync();
    } else if (event === 'processes.changed') {
      // 音频系统事件：应用播放/录音状态变化 —— 即时更新 pid/playing 映射并通知 GUI
      this.applyApps((data && data.processes) || []);
      this.engine.emit('apps', this.appList || []);
      this.scheduleSync();
    } else if (event === 'defaults.changed') {
      const prevOutput = this.defaults?.output;
      this.defaults = { input: data?.input, output: data?.output };
      this.engine.emit('ambient', { kind: 'defaults', input: data?.input, output: data?.output });
      // tap 的私有聚合以「创建时的默认输出」为 master；默认输出切换（AirPods 最典型）
      // 后旧 master 可能失效 → IOProc 停摆、这一路永久无声（audit C8）。主动按新
      // 默认输出重建全部 tap（缝隙远好过永久静音）。
      if (prevOutput !== undefined && data?.output !== undefined && data.output !== prevOutput) {
        this._restartTapSources('default-output-changed');
      }
    } else if (event === 'player.ended') {
      // 文件播完（非循环）：端点已自然终止 —— 回写 on=false（SSE → 卡片按钮复位）
      const key = data?.key;
      this.coreSources.delete(key);
      const profileId = key && this._nodeProfiles.get(key);
      if (profileId) {
        try { this.engine.updateNode(profileId, key, { on: false }); } catch { /* 节点已删 */ }
      }
    } else if (event === 'midi.devices') {
      // MIDI 热插拔：重同步（路由表里离线设备接通/拔掉的断开）+ GUI 列表刷新
      this.scheduleSync();
      this.engine.emit('ambient', { kind: 'midi-devices' });
    } else if (event === 'plugin.gui') {
      // 插件原生编辑器窗口状态（用户关窗/节点删除联动）→ SSE ambient → GUI 按钮复位
      this.engine.emit('ambient', { kind: 'plugin-gui', key: data?.key, open: !!data?.open });
    } else if (event === 'plugin.param') {
      // 原生编辑器参数编辑回流（VST3 performEdit）：合并落库（拖旋钮可达百赫兹）
      this._queuePluginParamPersist(data);
    } else if (event === 'source.ended') {
      this.log(`core source ended: ${data?.key} (${data?.reason})`);
      this.coreSources.delete(data?.key);
    } else if (event === 'source.stalled') {
      // 核侧健康监测：tap 连续 3s 零回调（聚合 master 失效）→ 重建该 tap
      this.log(`core source stalled: ${data?.key} (idle ${data?.idleSec}s) — rebuilding tap`);
      const key = data?.key;
      if (key && this.coreSources.has(key)) {
        this.coreSources.delete(key);
        this.call('source.stop', { key }).catch(() => {});
        const t = setTimeout(() => this.scheduleSync(), 300); // 等旧聚合拆除
        t.unref?.();
      }
    } else if (event === 'log') {
      this.log(`core: ${data?.msg}`);
    }
  }

  /** core meters → engine.levels。
   *  核形状：sources:{key:{rms,ch[]}}、devices:{key:{device:{rms,ch}, output:{rms,ch}}}；
   *  ch = 每通道 RMS（GUI 电平条与通道挂钩：只连左通道时右通道条不动）。兼容旧标量形状。 */
  _pushLevels() {
    const busVal = (b) => (b && typeof b === 'object' ? Number(b.rms) || 0 : Number(b) || 0);
    const busCh = (b) => (b && Array.isArray(b.ch) ? b.ch.map((x) => Number(x) || 0) : []);
    const levels = {};
    const ensure = (profileId, nodeId) => {
      const p = (levels[profileId] ??= { nodes: {} });
      return (p.nodes[nodeId] ??= { in: 0, out: 0, inCh: [], outCh: [] });
    };
    const devices = Object.entries(this._meters.devices || {});
    // 先处理普通节点，再合并 `/in` 送音 sink，避免主节点 device=0 覆盖送音电平
    const appIns = [];
    for (const [nodeId, buses] of devices) {
      if (nodeId.endsWith('/in')) {
        appIns.push([nodeId, buses]);
        continue;
      }
      const profileId = this._nodeProfiles.get(nodeId);
      if (!profileId) continue;
      const entry = ensure(profileId, nodeId);
      entry.in = busVal(buses.device);
      entry.out = busVal(buses.output);
      entry.inCh = busCh(buses.device);
      entry.outCh = busCh(buses.output);
    }
    for (const [nodeId, buses] of appIns) {
      const profileId = this._nodeProfiles.get(nodeId);
      if (!profileId) continue;
      const entry = ensure(profileId, nodeId.slice(0, -3));
      entry.in = busVal(buses.device);
      entry.inCh = busCh(buses.device);
    }
    for (const [nodeId, rms] of Object.entries(this._meters.sources || {})) {
      const profileId = this._nodeProfiles.get(nodeId);
      if (!profileId) continue;
      const entry = ensure(profileId, nodeId);
      entry.out = busVal(rms);
      entry.outCh = busCh(rms);
    }
    // Block 卡电平 = 内部喂出口/入口节点的电平（编译期展开时记的别名，此处按总线合并）
    if (this._blockAliases?.size) {
      const chMax = (dst, src) => src.map((v, i) => Math.max(v, dst[i] || 0));
      for (const [nsId, alias] of this._blockAliases) {
        const profileId = this._nodeProfiles.get(nsId);
        const src = profileId && levels[profileId]?.nodes?.[nsId];
        if (!src) continue;
        const entry = ensure(profileId, alias.block);
        if (alias.out) {
          entry.out = Math.max(entry.out, src.out);
          entry.outCh = chMax(entry.outCh, src.outCh);
        }
        if (alias.in) {
          entry.in = Math.max(entry.in, src.in);
          entry.inCh = chMax(entry.inCh, src.inCh);
        }
      }
    }
    // 被动输入电平（设备被外部录音）：{hwId:{rms,ch}} —— GUI 输入设备节点能量条
    if (this._meters.ambient) levels.__ambient = this._meters.ambient;
    // 音序器播放位置（GUI 步进高亮）：{nodeId:{step,playing}}
    if (this._meters.seq) levels.__seq = this._meters.seq;
    this.engine.levels = levels;
    this.engine.emit('levels', levels);
  }

  call(method, params = {}, timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      const dead = !this.proc || this.proc.exitCode !== null || this.proc.signalCode !== null || !this.proc.stdin.writable;
      if (dead) return reject(new Error('core not running'));
      const id = ++this.seq;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`core call timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.proc.stdin.write(JSON.stringify({ id, method, params }) + '\n');
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new Error(`core not running (${err.code || err.message})`));
      }
    });
  }

  /* ---------------- 应用 PID 调和（应用重启后自动恢复路由） ---------------- */

  /** 刷新应用 → pid 映射（核内查询 core.processes，零子进程）。事件驱动为主，此处兜底。 */
  async _reconcileApps() {
    let procs;
    try {
      const res = await this.call('core.processes', {}, 10000);
      procs = res.processes || [];
    } catch {
      return;
    }
    this.applyApps(procs);
  }

  /** /api/apps 等的数据源：缓存新鲜则直接用，否则核内查一次并落地。 */
  async processesList(maxAgeMs = 3000) {
    if (this.appListAt && Date.now() - this.appListAt < maxAgeMs) return this.appList || [];
    if (!this.ready) return null;
    try {
      await this._reconcileApps();
    } catch {
      /* fall through to cache */
    }
    return this.appList || [];
  }

  /** /api/physical 刷新源：核内设备全量信息（含占用/默认/输入静音标志）。 */
  async devicesList() {
    if (!this.ready) return null;
    try {
      const res = await this.call('core.devices', {}, 8000);
      if (Array.isArray(res.devices) && res.devices.length) this.devices = res.devices;
      return this.devices;
    } catch {
      return null;
    }
  }

  /** 系统设备音量/静音（node 控件 ↔ 系统设置双向同步的写入侧）。
   *  scope=input 的 mute 即声卡输入静音（该设备全部录音进程生效）。 */
  async setDeviceControl(hwId, scope, { volume, mute } = {}) {
    if (!this.ready) throw new Error('audio core not running');
    const res = await this.call('device.control', { hwId, scope, volume, mute }, 5000);
    const dev = this.devices.find((d) => d.id === hwId);
    if (dev) {
      if (volume !== undefined && res.volume != null) {
        if (scope === 'input') dev.inVolume = res.volume; else dev.outVolume = res.volume;
      }
      if (mute !== undefined && res.mute != null) {
        if (scope === 'input') dev.inputMuted = res.mute; else dev.outMuted = res.mute;
      }
    }
    this.engine.emit('ambient', { kind: 'deviceControl', hwId, scope });
    return res;
  }

  /** 系统默认输入/输出设备切换（GUI 设备行「设为默认」）。
   *  真实核随后用 defaults.changed 事件校准缓存；这里先写透，GUI 立即刷新徽标。 */
  async setDefaultDevice(hwId, scope) {
    if (!this.ready) throw new Error('audio core not running');
    const res = await this.call('system.setDefault', { hwId, scope }, 5000);
    if (this.defaults) this.defaults = { ...this.defaults, [scope]: hwId };
    const dev = this.devices.find((d) => d.id === hwId);
    if (dev) {
      if (scope === 'input') this.devices.forEach((d) => { d.defaultInput = d.id === hwId; });
      else this.devices.forEach((d) => { d.defaultOutput = d.id === hwId; });
    }
    this.engine.emit('ambient', { kind: 'defaults', input: this.defaults?.input, output: this.defaults?.output });
    return res;
  }

  /** 应用表落地：pid/playing/recording 映射 + 图中应用节点的 pid 变化检测。
   *  sonicanvas 自身模块（sc-audio 常驻核/一次性助手，含其他 daemon 实例）不作为应用显示。
   *  注意：核进程表里每进程的 `devices`（hwId 数组）为 v5 遗留冗余字段 ——
   *  归因已统一走 inputDeviceInfo/outputDeviceInfo（含通道/采样率），此处不透传；
   *  仅 CLI graph 兼容路径可能引用，标 deprecated，勿在新代码中使用。 */
  applyApps(rawApps) {
    // Safari 的音频在 WebKit GPU 进程（见 mergeWebkitProxyApps）——先归并再过滤，
    // 否则 /^com\.apple\./ 噪音过滤会把 GPU 行丢掉，Safari 播放不可见。
    // 再做通用归责宿主归并（mergeHelperApps）：Chrome/Electron 的「XX Helper」并入宿主应用。
    // 自过滤分两段：sc-audio/自身核按「原始行」滤（归并后名字会变成宿主，如 Terminal/sonicanvas，
    // 原始名就丢了）；sonicanvas 家族名按「归并后」滤（壳的 WebKit GPU 行归并后才叫 sonicanvas，
    // 旧的 com.apple.* 名过滤对它已不生效）。多实例（如已安装的 Sonicanvas.app 与 repo 开发实例
    // 并存）也一并覆盖 —— 任何 sonicanvas 家族进程恒不作为应用出现。
    const rawFiltered = rawApps.filter((a) => a && a.pid > 0 && a.pid !== this.corePid && (a.name || '') !== 'sc-audio');
    const apps = mergeHelperApps(mergeWebkitProxyApps(rawFiltered)).filter((a) => a.name && !/^(sonicanvas|sc-audio|node)$/i.test(a.name) && !/^com\.apple\./.test(a.name || ''));
    const next = new Map();
    const info = new Map(); // 应用名 -> {pid, playing, recording}（录音-only 应用无输出可 tap）
    for (const a of apps) {
      // 同名多行（归并后仍可能：同名进程多实例）：有音频活动的行优先 —— 名->pid 命中
      // 静默行会让 tap 落到不出声的进程（显示在播、电平却空）
      const prev = info.get(a.name);
      if (prev && (prev.playing || prev.recording) && !(a.playing || a.recording)) continue;
      next.set(a.name, a.pid);
      info.set(a.name, { pid: a.pid, playing: !!a.playing, recording: !!a.recording });
    }
    // 别名兜底：归并前的原始进程名（如「Google Chrome Helper」）也可解析到同一 pid ——
    // 旧配置里按 helper 名固定的应用节点升级后仍有 tap/电平/播放态
    for (const a of apps) {
      for (const alias of a.aliases || []) {
        if (next.has(alias)) continue;
        next.set(alias, a.pid);
        info.set(alias, { pid: a.pid, playing: !!a.playing, recording: !!a.recording });
      }
    }
    this.appPids = next;
    this.appInfo = info;
    this.appList = apps.map((a) => ({
      name: a.name, pid: a.pid, audioActive: !!a.audioActive,
      playing: !!a.playing, recording: !!a.recording,
      inputDevices: a.inputDevices || [],
      inputDeviceInfo: a.inputDeviceInfo || [], outputDeviceInfo: a.outputDeviceInfo || [],
      bundleId: a.bundleId || null,
      bundle: a.bundle || null, // .app 路径（核内 NSRunningApplication）—— /api/apps/icon 解析源
      isApp: a.isApp !== false, // 缺失（旧核）按 true 透传 —— GUI 应用 tab 只滤掉明确的系统进程
    }));
    this.appListAt = Date.now();
    let changed = false;
    for (const profile of this.engine.profiles.values()) {
      for (const node of profile.nodes) {
        if (node.kind !== 'application') continue;
        const pid = next.get(node.ref.name) ?? null;
        if (pid !== (this._resolvedPids.get(node.id) ?? null)) {
          this._resolvedPids.set(node.id, pid);
          changed = true;
        }
        if (pid && pid !== node.ref.pid) node.ref.pid = pid; // 仅供显示；配置语义只认应用名
      }
    }
    if (changed) {
      this.log('app pid map changed — resyncing graph');
      this.scheduleSync();
    }
  }

  /* ---------------- graph sync ---------------- */

  /** 重建全部 tap 源（默认输出切换后聚合 master 可能失效）。 */
  _restartTapSources(reason) {
    let any = false;
    for (const [key, spec] of [...this.coreSources]) {
      if (spec.method !== 'tap.start') continue;
      any = true;
      this.coreSources.delete(key);
      this.call('source.stop', { key }).catch(() => {});
    }
    if (any) {
      this.log(`rebuilding tap sources (${reason})`);
      // 给 coreaudiod 留旧 aggregate/tap 的异步拆除缓冲（同 _syncGraphInner 的 250ms 语义）
      const t = setTimeout(() => this.scheduleSync(), 300);
      t.unref?.();
    }
  }

  /** 去抖同步：默认 150ms 合并突发（多步图操作只编译一次）。纯参数变更（滑杆拖动）
   *  传短延迟 —— 已挂起的定时器若更晚则提前重挂，绝不推迟已挂起的触发。 */
  scheduleSync(delayMs = 150) {
    const due = Date.now() + delayMs;
    if (this._syncTimer) {
      if (due >= this._syncDue) return; // 已有同样早/更早的触发在路上
      clearTimeout(this._syncTimer);
    }
    this._syncDue = due;
    this._syncTimer = setTimeout(() => {
      this._syncTimer = null;
      this.syncGraph().catch((err) => this.log(`sync error: ${err.message}`));
    }, delayMs);
    this._syncTimer.unref?.();
  }

  /** 互斥执行：并发触发时置 _syncQueued，本轮结束后再跑一次（防默认输入切换/端点启停竞态）。 */
  async syncGraph() {
    if (this._syncing) {
      this._syncQueued = true;
      return;
    }
    this._syncing = true;
    try {
      await this._syncGraphInner();
      this._syncFails = 0;
    } catch (err) {
      if (err.deterministic) {
        // 编译期确定性错误：杀核重启无济于事（重启后还是同一张图），只记日志等图变更
        this.log(`graph compile error (not counted for watchdog): ${err.message}`);
      } else {
        // 核命令持续超时 = 核线程死锁（实测切图偶发：capture/tap.start 卡住后所有命令无响应）。
        // 连续 3 轮全量同步失败 → 杀核走既有退避重启（_onCoreExit），比永久瘫痪强。
        this._syncFails = (this._syncFails || 0) + 1;
        this.log(`sync error (${this._syncFails}): ${err.message}`);
        if (this._syncFails >= 3 && this.proc && !this._stopped) {
          this.log('core unresponsive — killing for restart');
          this._syncFails = 0;
          this.proc.kill('SIGKILL');
        }
      }
    } finally {
      this._syncing = false;
      if (this._syncQueued) {
        this._syncQueued = false;
        this.scheduleSync();
      }
    }
  }

  static slug(name) {
    return 'hw_' + String(name).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_|_$/g, '');
  }

  findInput(refId, refName) {
    const s = AudioCore.slug(refName || '') + '_in';
    return (
      this.devices.find((d) => d.inputs > 0 && AudioCore.slug(d.name) + '_in' === refId) ||
      this.devices.find((d) => d.inputs > 0 && (AudioCore.slug(d.name) + '_in' === s || d.name === refName))
    );
  }

  findOutput(refId, refName) {
    return (
      this.devices.find((d) => d.outputs > 0 && AudioCore.slug(d.name) + '_out' === refId) ||
      this.devices.find((d) => d.outputs > 0 && (AudioCore.slug(d.name) + '_out' === AudioCore.slug(refName || '') + '_out' || d.name === refName))
    );
  }

  findLoopbackDevice() {
    return (
      this.devices.find((d) => d.inputs > 0 && d.outputs > 0 && typeof d.uid === 'string' && d.uid.startsWith('SonicanvasVA_')) ||
      this.devices.find((d) => d.inputs > 0 && d.outputs > 0 && /blackhole/i.test(d.name || '')) ||
      this.devices.find((d) => d.inputs > 0 && d.outputs > 0 && /loopback|sonicanvas/i.test(d.name || '')) ||
      this.devices.find((d) => d.inputs > 0 && d.outputs > 0 && /virtual/i.test(d.name || '')) ||
      null
    );
  }

  /** 声卡节点 → 双向设备（sonicanvas 虚拟声卡按稳定 uid 优先，其次名字 slug）。 */
  findCard(refId, refName, refUid) {
    if (refUid) {
      const byUid = this.devices.find((d) => d.uid && d.uid === refUid && d.inputs > 0 && d.outputs > 0);
      if (byUid) return byUid;
    }
    return (
      this.devices.find((d) => d.inputs > 0 && d.outputs > 0 && AudioCore.slug(d.name) === refId) ||
      this.devices.find((d) => d.inputs > 0 && d.outputs > 0 && AudioCore.slug(d.name) === AudioCore.slug(refName || '')) ||
      null
    );
  }

  /* ---------------- 虚拟声卡驱动（SonicanvasVirtualAudio HAL 插件） ---------------- */

  /** 驱动是否在（core.va.list 能通 = 插件已加载）。 */
  async vaAvailable() {
    if (!this.ready) return false;
    try { await this.call('va.list', {}, 5000); return true; } catch { return false; }
  }

  async vaList() {
    if (!this.ready) throw new Error('audio core not running');
    const res = await this.call('va.list', {}, 8000);
    return res.devices || [];
  }

  async vaCreate({ name, channels }) {
    if (!this.ready) throw new Error('audio core not running');
    return this.call('va.create', { name, channels }, 15000);
  }

  async vaUpdate(uid, { channels, name } = {}) {
    if (!this.ready) throw new Error('audio core not running');
    return this.call('va.update', { uid, channels, name }, 15000);
  }

  async vaRemove(uid) {
    if (!this.ready) throw new Error('audio core not running');
    return this.call('va.remove', { uid }, 15000);
  }

  /** 设备端点静默停止（不触发重编译）。resync=true 时随后按当前图重建。
   *  虚拟声卡重配置（改通道数）前必须先停端点：带活跃 IOProc 重配会触发
   *  HAL 客户端侧死锁（AudioDeviceCreateIOProcID 卡 HALB_Mutex，实测采样定位）。 */
  stopDeviceEndpoints(hwId, { resync = false } = {}) {
    for (const [key, spec] of [...this.coreSources]) {
      if (Number(spec.params?.hwId) === Number(hwId)) {
        this.coreSources.delete(key);
        this.call('source.stop', { key }).catch(() => {});
      }
    }
    for (const [key, spec] of [...this.coreOutputs]) {
      if (Number(spec.hwId) === Number(hwId)) {
        this.coreOutputs.delete(key);
        this.call('output.stop', { key }).catch(() => {});
      }
    }
    if (resync) this.scheduleSync();
  }

  /** 设备重配置后强制重建其端点（通道数变化会打断已建立的 IOProc）。 */
  restartDeviceEndpoints(hwId) {
    this.stopDeviceEndpoints(hwId, { resync: true });
  }

  /** 静默停端点并等待拆除完成（HAL 端点拆除异步 —— 立即重配仍可能竞态）。 */
  async quiesceDevice(hwId) {
    this.stopDeviceEndpoints(hwId);
    await new Promise((r) => setTimeout(r, 350));
  }

  /**
   * 单一图编译器：把「生效中的 Profile」编译为 core mix.set v2。
   *   nodes: [{key, kind, channels, inChannels, gain, muted, inputGains?, source?, target?, filter?, mono?}]
   *   edges: [{from:{node,ch}, to:{node,ch}}]   （muted 边编译期跳过 —— 等效静音该连线）
   * kind ∈ source | mixer | filter | sink | recorder
   * （v6.5 起不再支持向应用节点送音：macOS 无进程音频注入，直连不可实现，
   *  指向应用输入端的连线在引擎层被拒绝。）
   */
  compileGraph() {
    const needSources = new Map(); // nodeId -> {method, params}
    const needOutputs = new Map(); // hw:<id> -> {hwId, channels}
    const graph = { nodes: [], edges: [], midi: [] };
    this._nodeProfiles.clear();
    this._blockAliases = new Map(); // 展开的内部节点 id -> {block: 块节点 id, bus: 'in'|'out'}（电平合并）

    const profile = this.engine.activeProfile();
    if (!profile) return { profile: null, needSources, needOutputs, graph };

    // Block 编译期展开（纯数据变换）：block 节点替换为命名空间化的内部节点+内部线，
    // 外部线按端口映射改接内部目标 —— 核完全无感知（插件宿主/PDC/MIDI/调制全部复用）
    const { nodes: allNodes, edges: allEdges } = expandBlocks(profile, this._blockAliases);

    // MIDI 路由目标解析（midi 与 seq 共用）：未静音 midi 连线 → 乐器插件 targets + midiout outs
    const byId = new Map(allNodes.map((n) => [n.id, n]));
    const midiRoutes = (node) => {
      const targets = [];
      const outs = [];
      if (!node.params.muted) {
        for (const e of allEdges) {
          if (!e.midi || e.muted || e.from.node !== node.id) continue;
          const to = byId.get(e.to.node);
          if (!to) continue;
          if (to.kind === 'midiout') {
            if (!to.params.muted) outs.push(String(to.ref?.id ?? ''));
          } else {
            targets.push(e.to.node);
          }
        }
      }
      return { targets, outs };
    };

    for (const node of allNodes) {
      this._nodeProfiles.set(node.id, profile.id);
      if (node.kind === 'midiout') continue; // MIDI 输出：无音频端口，路由在 midi 节点侧汇集
      if (node.kind === 'midi') {
        // MIDI 源：不进音频节点表（无音频端口）。节点静音 = 全空（硬件源断开、键盘注入丢弃，接线保留）。
        const { targets, outs } = midiRoutes(node);
        graph.midi.push({ key: node.id, id: String(node.ref?.id ?? ''), targets, outs });
        continue;
      }
      if (node.kind === 'seq') {
        // 步进音序器：进音频节点表（driveMix 音频时钟驱动步进），路由目标随节点负载下发
        const { targets, outs } = midiRoutes(node);
        graph.nodes.push({
          key: node.id, kind: 'seq', channels: 1, inChannels: 0,
          gain: 1, muted: !!node.params.muted,
          seq: {
            bpm: node.params.bpm, division: node.params.division, gate: node.params.gate,
            playing: !!node.params.playing && !node.params.muted,
            steps: (node.params.steps || []).map((s) => [s.on ? 1 : 0, s.note]),
          },
          seqTargets: targets, seqOuts: outs,
        });
        continue;
      }
      const core = {
        key: node.id,
        kind: 'sink',
        channels: outPortCount(node),
        inChannels: inPortCount(node),
        gain: node.params.volume,
        muted: !!node.params.muted,
      };
      if (node.type === 'source') {
        core.kind = 'source';
        core.source = node.id; // 核端源键 = 节点 id（driveMix 据此拉流）
        core.mono = !!node.params.mono;
        if (node.kind === 'tone') {
          // 信号发生器（常驻测试音源）：tone.start 端点按节点 id 启动（与临时注入同机制）；
          // off = 端点不启动（图内 source 引用空端点 = 静音，接线保留）
          if (node.params.on) {
            needSources.set(node.id, { method: 'tone.start', params: { key: node.id, freq: Math.round(node.params.freq || 440), amp: node.params.amp ?? 0.85 } });
          }
        } else if (node.kind === 'player') {
          // 文件播放器：on 且已选文件才启动端点（与 tone 同机制；file/loop 变更重启端点）
          if (node.params.on && node.params.file) {
            needSources.set(node.id, { method: 'player.start', params: { key: node.id, file: node.params.file, loop: !!node.params.loop } });
          }
        } else if (node.kind === 'application') {
          // 配置只记应用名；pid 在每次图编译时按当前进程表解析（应用重启自动恢复）。
          // 只录音不播放的应用没有输出流可 tap —— 跳过（否则 tap.start 必然超时并拖慢整个同步）。
          // 原输出（上层开关）= muteOriginal：关 = 静音应用自身播放；节点静音只管 sonicanvas 副本（互不关联）
          const pid = this.appPids.get(node.ref.name) ?? null;
          const info = this.appInfo?.get(node.ref.name);
          const tapEligible = !info || info.playing || !info.recording;
          if (pid && tapEligible) {
            needSources.set(node.id, { method: 'tap.start', params: { key: node.id, pid, mute: node.ref.muteOriginal === true } });
          }
        } else {
          // input / system（system 的 ref 指向环回输入设备）
          const hw = this.findInput(node.ref?.id, node.ref?.name);
          if (hw) needSources.set(node.id, { method: 'capture.start', params: { key: node.id, hwId: hw.id, channels: Math.min(node.channels, hw.inputs || node.channels) } });
        }
      } else if (node.kind === 'mixer') {
        core.kind = 'mixer';
        core.inputGains = node.params.inputGains || []; // 每输入端口一条音量（Swift 核求和时应用）
      } else if (node.kind === 'filter') {
        core.kind = 'filter';
        core.filter = { type: node.params.filterType || 'gain', freq: Math.round(node.params.freq || 1000) };
      } else if (node.kind === 'plugin') {
        // 第三方插件（clap/au/lv2/vst3）：核内按格式实例化（按节点键采纳复用）。
        // v4：ref.format 必填（模型层已校验）
        core.kind = 'plugin';
        if (!this.pluginQuarantine) {
          // 断路器降级：core.plugin 不下发 → 核侧 pluginInst 为 nil，节点直通（带增益）
          core.plugin = { format: node.ref?.format, path: node.ref?.path || '', id: node.ref?.pluginId };
          core.pluginParams = node.params.pluginParams || {};
        }
      } else if (node.kind === 'recorder') {
        core.kind = 'recorder';
      } else if (node.kind === 'soundcard') {
        // 双向声卡：采集端点（capture.start，出侧拉流）+ 播放端点（hw:<id>，入侧扇出）
        core.kind = 'soundcard';
        core.source = node.id;
        core.mono = false;
        const hw = this.findCard(node.ref?.id, node.ref?.name, node.ref?.uid);
        if (hw) {
          needSources.set(node.id, { method: 'capture.start', params: { key: node.id, hwId: hw.id, channels: Math.min(node.channels, hw.inputs || node.channels) } });
          const ok = `hw:${hw.id}`;
          if (!needOutputs.has(ok)) needOutputs.set(ok, { hwId: hw.id, channels: node.channels });
          core.target = ok;
        }
      } else {
        core.kind = 'sink'; // 输出设备节点（v3：双向设备已拆分为独立 input 节点，这里只有播放侧）
        // 透传总线 = 输入通道数。此前误用 outPortCount(=0) → 核内钳到 1，
        // pushToOutput 只送声道 0 —— 图路由到输出设备时右声道恒静音（存量 bug）
        core.channels = inPortCount(node);
        const hw = this.findOutput(node.ref?.id, node.ref?.name);
        if (hw) {
          const ok = `hw:${hw.id}`;
          if (!needOutputs.has(ok)) needOutputs.set(ok, { hwId: hw.id, channels: node.channels });
          core.target = ok;
        }
      }
      graph.nodes.push(core);
    }
    for (const e of allEdges) {
      if (e.muted || e.midi) continue; // midi 连线走 graph.midi 路由表，不是音频边
      graph.edges.push({ from: { node: e.from.node, ch: e.from.ch }, to: { node: e.to.node, ch: e.to.ch } });
    }
    return { profile, needSources, needOutputs, graph };
  }

  async _syncGraphInner() {
    if (!this.ready) return;
    // 断路器解除：用户改动了图中的插件集合（换插件/删节点）→ 按新集合正常重试
    if (this.pluginQuarantine && this._pluginSignature() !== this._quarantineSig) {
      this.pluginQuarantine = false;
      this._quarantineSig = '';
      this._rapidCrashes = 0;
      this.log('plugin set changed — quarantine lifted, retrying plugins');
      this.engine.emit('ambient', { kind: 'plugin-quarantine', active: false });
    }
    let compiled;
    try {
      compiled = this.compileGraph();
    } catch (err) {
      // 编译期错误是确定性的（图数据问题）：标记后由 syncGraph 只记日志、不计入
      // 「核无响应」看门狗 —— 反复杀核重启解决不了一张编译不过的图
      err.deterministic = true;
      throw err;
    }
    const { needSources, needOutputs, graph } = compiled;

    // 送音已禁用（直连不可实现）；_manageDefaultInput(false) 仅负责恢复历史遗留的
    // 默认输入占用（上次进程送音未正常关闭时从持久化 meta 恢复原设备）
    await this._manageDefaultInput(false).catch((err) => this.log(`default-input manage: ${err.message}`));

    // 停掉不再需要的源；tap 的 mute 策略/pid 变化、capture 通道数变化需重启端点。
    // tap 重建必须给 coreaudiod 留拆除缓冲（旧 aggregate/tap 销毁是异步的）：立即重建
    // 实测偶发进入持续静音态 —— 应用照常发声、tap 流全 0，直到下一次重建。
    const restartTaps = new Set();
    for (const key of [...this.coreSources.keys()]) {
      if (key.startsWith('tone:')) continue;
      const want = needSources.get(key);
      const have = this.coreSources.get(key);
      const muteChanged = want && have && want.params.mute !== have.params.mute;
      const pidChanged = want && have && want.params.pid !== undefined && want.params.pid !== have.params.pid;
      const chChanged = want && have && want.params.channels !== undefined && want.params.channels !== have.params.channels;
      // tone 源的 freq/amp 变更须重启端点（端点参数在 tone.start 时固化）
      const toneChanged = want && have && (want.params.freq !== have.params.freq || want.params.amp !== have.params.amp);
      // player 的 file/loop 变更同样固化在端点启动参数里 —— 重启生效
      const playerChanged = want && have && (want.params.file !== have.params.file || want.params.loop !== have.params.loop);
      if (!want || muteChanged || pidChanged || chChanged || toneChanged || playerChanged) {
        this.coreSources.delete(key);
        this.call('source.stop', { key }).catch(() => {});
        if (want?.method === 'tap.start') restartTaps.add(key);
      }
    }
    // tap/capture 并发挂载（串行最坏 3s×N —— 多应用源冷启动太慢）
    await Promise.all([...needSources.entries()].map(async ([key, spec]) => {
      if (this.coreSources.has(key)) return;
      if (restartTaps.has(key)) await new Promise((r) => setTimeout(r, 250)); // 等旧 tap 拆除完成
      try {
        await this.call(spec.method, spec.params, 3000);
        this.coreSources.set(key, spec);
      } catch (err) {
        this.log(`source ${key} failed: ${err.message}`);
        // 结构化上报：GUI toast 提示（此前只进日志/事件列表，用户按了播放却无声时无任何反馈）
        this.engine.emit('source-error', { nodeId: key, message: err.message });
      }
    }));
    for (const key of [...this.coreOutputs.keys()]) {
      const have = this.coreOutputs.get(key);
      const want = needOutputs.get(key);
      const chChanged = want && have && want.channels !== have.channels;
      if (!want || chChanged) {
        this.coreOutputs.delete(key);
        this.call('output.stop', { key }).catch(() => {});
      }
    }
    await Promise.all([...needOutputs.entries()].map(async ([key, spec]) => {
      if (this.coreOutputs.has(key)) return;
      try {
        await this.call('output.start', { key, hwId: spec.hwId, channels: spec.channels }, 3000);
        spec.since = Date.now();
        this.coreOutputs.set(key, spec);
      } catch (err) {
        this.log(`output ${key} failed: ${err.message}`);
        this.engine.emit('source-error', { nodeId: key, message: err.message, output: true });
      }
    }));
    await this._mixSetWithWarnings(graph);
  }

  /** mix.set + 插件加载失败警告 → 逐节点结构化事件（GUI toast + 节点徽标）。
   *  降级直通此前只进日志：用户加了效果器却听不出效果，无任何界面提示。 */
  async _mixSetWithWarnings(graph) {
    const res = await this.call('mix.set', graph);
    const warned = new Set((res?.warnings || []).map((w) => String(w)));
    const prev = this._pluginWarned || new Set();
    for (const w of warned) if (!prev.has(w)) {
      const idx = w.indexOf(': ');
      const nodeId = idx > 0 ? w.slice(0, idx) : w;
      this.engine.emit('plugin-status', { nodeId, ok: false, message: idx > 0 ? w.slice(idx + 2) : w });
    }
    for (const w of prev) if (!warned.has(w)) {
      const idx = w.indexOf(': ');
      this.engine.emit('plugin-status', { nodeId: idx > 0 ? w.slice(0, idx) : w, ok: true });
    }
    this._pluginWarned = warned;
    return res;
  }

  /* ---------------- MIDI ---------------- */

  /** MIDI 输入源 + 输出目的地列表（CoreMIDI：uniqueID + 显示名）。 */
  async midiList() {
    if (!this.ready) return { devices: [], destinations: [] };
    const res = await this.call('midi.list', {}, 5000);
    return { devices: res.devices || [], destinations: res.destinations || [] };
  }

  /** 键盘虚拟 MIDI 注入：按 midi 节点键把音符送进核内路由表。 */
  async midiNote(nodeId, { on = true, note = 60, velocity = 100, channel = 0 } = {}) {
    if (!this.ready) throw new Error('audio core not running');
    const status = (on ? 0x90 : 0x80) | (channel & 0x0f);
    return this.call('midi.note', {
      key: nodeId, status,
      data1: Math.max(0, Math.min(127, Math.round(note))),
      data2: Math.max(0, Math.min(127, Math.round(velocity))),
    }, 5000);
  }

  /* ---------------- 插件原生界面 ---------------- */

  /** 打开/关闭插件原生编辑器（核进程的独立窗口；卡片与原生界面并存）。 */
  async pluginGui(nodeId, open) {
    if (!this.ready) throw new Error('audio core not running');
    return this.call(open ? 'plugin.gui.open' : 'plugin.gui.close', { key: nodeId }, 10000);
  }

  /** 原生编辑器参数回流（核 plugin.param 事件；拖旋钮可达百赫兹）：按节点合并 150ms
   *  落一次 updateNode —— 持久化到 pluginParams + 卡片滑杆经 SSE 同步。写库触发的
   *  mix.set 会把同值再 queueParams 一遍（影子比对跳过，幂等不打断音频）。 */
  _queuePluginParamPersist(data) {
    const key = data?.key;
    const value = Number(data?.value);
    if (!key || data?.id === undefined || !Number.isFinite(value)) return;
    if (!this._pluginEditBuf) this._pluginEditBuf = new Map();
    let entry = this._pluginEditBuf.get(key);
    if (!entry) {
      entry = { params: {}, timer: null };
      this._pluginEditBuf.set(key, entry);
    }
    entry.params[String(data.id)] = value;
    if (entry.timer) return; // 已挂 flush —— 后续编辑并进同一批
    entry.timer = setTimeout(() => {
      this._pluginEditBuf.delete(key);
      const profileId = this._nodeProfiles.get(key);
      if (!profileId) return; // 节点已不在生效图（编辑与删除竞态）：丢弃
      try {
        this.engine.updateNode(profileId, key, { pluginParams: entry.params });
      } catch (err) {
        this.log(`plugin param persist failed (${key}): ${err.message}`);
      }
    }, 150);
    entry.timer.unref?.();
  }

  /* ---------------- one-shot helpers ---------------- */

  /** 向生效 Profile 的下游注入测试音（临时节点进同一编译器产物，结束后恢复规范图）。 */
  async tone(profileKey, { freq = 440, ms = 1500, amp = 0.85 } = {}) {
    const resolved = this.engine.resolveProfile(profileKey);
    if (!resolved) throw new Error(`profile not found: ${profileKey}`);
    if (resolved.id !== this.engine.activeProfileId) throw new Error('只有生效中的 Profile 能注入测试音（先 sonicanvas profile on）');
    const { graph } = this.compileGraph();
    const consumers = new Set();
    for (const e of graph.edges) consumers.add(e.to.node);
    const candidates = [...consumers].filter((id) => graph.nodes.some((n) => n.key === id));
    if (!candidates.length) throw new Error('profile has no wired inputs; connect a source first');
    const key = `tone:${Date.now()}`;
    graph.nodes.push({ key, kind: 'source', source: key, channels: 2, inChannels: 0, gain: amp, muted: false, mono: false });
    for (const nodeId of candidates) {
      const target = graph.nodes.find((n) => n.key === nodeId);
      const inCh = target ? target.inChannels : 2;
      for (let c = 0; c < Math.min(2, inCh); c++) graph.edges.push({ from: { node: key, ch: c }, to: { node: nodeId, ch: c } });
    }
    await this.call('tone.start', { key, freq, amp });
    await this._mixSetWithWarnings(graph);
    setTimeout(() => {
      this.call('source.stop', { key }).catch(() => {});
      this.scheduleSync(); // restore the canonical graph
    }, ms).unref?.();
    return { injected: key, freq, ms, amp };
  }

  async recordStart(nodeKey) {
    const found = this.engine.findNode(nodeKey);
    if (!found) throw new Error(`node not found: ${nodeKey}`);
    if (found.node.kind !== 'recorder') throw new Error('只有录音机节点可以录音');
    if (found.profile.id !== this.engine.activeProfileId) throw new Error('只有生效中的 Profile 能录音（先 sonicanvas profile on）');
    if (this._activeRecs.has(found.node.id)) throw new Error('recording already in progress for this node');
    const key = `rec:${found.node.id}`;
    const file = `/tmp/sonicanvas-rec-${Date.now()}.wav`;
    this._activeRecs.set(found.node.id, { key, startedAt: Date.now() });
    await this.call('record.start', { key, device: found.node.id, bus: 'device', file, channels: found.node.inChannels });
    return { id: key, nodeId: found.node.id, profileId: found.profile.id, channels: found.node.inChannels, file };
  }

  recordingStatus() {
    return [...this._activeRecs.entries()].map(([nodeId, r]) => ({
      id: r.key,
      nodeId,
      channels: this.engine.findNode(nodeId)?.node.inChannels || 2,
      frames: Math.round(((Date.now() - r.startedAt) / 1000) * 48000),
      ms: Date.now() - r.startedAt,
    }));
  }

  async recordStop(nodeKey) {
    const found = this.engine.findNode(nodeKey);
    if (!found) throw new Error(`node not found: ${nodeKey}`);
    const rec = this._activeRecs.get(found.node.id);
    if (!rec) throw new Error('no recording in progress for this node');
    this._activeRecs.delete(found.node.id);
    const res = await this.call('record.stop', { key: rec.key });
    return {
      id: rec.key,
      nodeId: found.node.id,
      profileId: found.profile.id,
      frames: res.frames,
      ms: res.ms,
      wav: { file: res.file, frames: res.frames, ms: res.ms, channels: found.node.inChannels, rate: 48000 },
    };
  }

  /* system default output control (sysroute) reusing the one-shot helper */

  _spawnGet(args) {
    return new Promise((resolve, reject) => {
      const proc = spawn(this.helperCmd[0], [...this.helperCmd.slice(1), ...args], { stdio: ['ignore', 'pipe', 'ignore'] });
      let out = '';
      let settled = false;
      const timer = setTimeout(() => {
        proc.kill('SIGKILL'); // 超时不杀会把 sc-audio 留成孤儿进程
        if (!settled) { settled = true; reject(new Error('helper timeout')); }
      }, 4000);
      proc.stdout.on('data', (d) => (out += d));
      proc.on('close', (code) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        if (code === 0) resolve(out.trim());
        else reject(new Error(`helper ${args[0]} exited ${code}`));
      });
      proc.on('error', (e) => {
        clearTimeout(timer);
        if (!settled) { settled = true; reject(e); }
      });
    });
  }

  async getSystemDefaultOutput() {
    // 核内跟踪的默认设备（hello + defaults.changed 事件维护）—— 避免 spawn 子进程
    if (this.ready && this.defaults?.output != null) {
      const dev = this.devices.find((d) => d.id === this.defaults.output) || null;
      if (dev) return { id: dev.id, name: dev.name };
    }
    const out = await this._spawnGet(['default']);
    const m = out.match(/=\s*(\d+)/);
    const id = m ? Number(m[1]) : null;
    const dev = this.devices.find((d) => d.id === id) || null;
    return dev ? { id: dev.id, name: dev.name } : null;
  }

  async setSystemDefaultOutput(hwId) {
    const out = await this._spawnGet(['default', String(hwId)]);
    const okSet = /set to/.test(out);
    // 写透缓存：真实核随后会用 defaults.changed 事件校准
    if (okSet && this.defaults) this.defaults = { ...this.defaults, output: hwId };
    return okSet;
  }

  async getSystemDefaultInput() {
    if (this.ready && this.defaults?.input != null) {
      const dev = this.devices.find((d) => d.id === this.defaults.input) || null;
      if (dev) return { id: dev.id, name: dev.name };
    }
    const out = await this._spawnGet(['default-input']);
    const m = out.match(/=\s*(\d+)/);
    const id = m ? Number(m[1]) : null;
    const dev = this.devices.find((d) => d.id === id) || null;
    return dev ? { id: dev.id, name: dev.name } : null;
  }

  async setSystemDefaultInput(hwId) {
    const out = await this._spawnGet(['default-input', String(hwId)]);
    const okSet = /set to/.test(out);
    if (okSet && this.defaults) this.defaults = { ...this.defaults, input: hwId };
    return okSet;
  }

  /**
   * 应用送音模式：存在指向「正在录音的应用」输入端口的连线时，把系统默认输入切到环回设备
   * （使用默认输入录音的应用随之录制 sonicanvas 送入的音频）；全部断开或录音结束后恢复。
   * 另处理守护重启遗留：上次进程切了默认输入但没来得及恢复 → 从持久化 meta 恢复。
   */
  async _manageDefaultInput(active) {
    const loop = this.findLoopbackDevice();
    if (active && !this._defInputOn) {
      if (!loop) return;
      const prev = await this.getSystemDefaultInput();
      if (prev && prev.id !== loop.id) {
        this._defInputPrev = prev;
      } else if (!this._defInputPrev && this.engine.meta?.inputFeedPrev) {
        // daemon 重启场景：当前默认输入已是环回（上次进程所设），从持久化恢复原值
        const saved = this.engine.meta.inputFeedPrev;
        const dev = this.devices.find((d) => d.id === saved.id);
        if (dev) this._defInputPrev = { id: dev.id, name: dev.name };
      }
      if (this._defInputPrev && this.engine.meta?.inputFeedPrev?.id !== this._defInputPrev.id) {
        this.engine.setMeta('inputFeedPrev', this._defInputPrev);
        this.engine._changed();
      }
      const okSet = await this.setSystemDefaultInput(loop.id);
      this._defInputOn = true;
      this.log(`default input -> loopback ${loop.name}（送音给录音应用）prev=${this._defInputPrev ? this._defInputPrev.name : '无'}`);
    } else if (!active && this._defInputOn) {
      const prev = this._defInputPrev;
      if (prev) await this.setSystemDefaultInput(prev.id);
      this._defInputOn = false;
      this._defInputPrev = null;
      if (this.engine.meta?.inputFeedPrev) {
        this.engine.setMeta('inputFeedPrev', null);
        this.engine._changed();
      }
      this.log(prev ? `default input 恢复 -> ${prev.name}` : '送音模式关闭');
    } else if (!active && !this._defInputOn && loop) {
      // 冷启动遗留：上次进程送音未正常关闭（默认输入仍指环回），从持久化恢复原设备
      const saved = this.engine.meta?.inputFeedPrev;
      if (saved && this.defaults?.input === loop.id) {
        const dev = this.devices.find((d) => d.id === saved.id);
        if (dev && dev.id !== loop.id) {
          const ok = await this.setSystemDefaultInput(dev.id);
          if (ok) {
            this.engine.setMeta('inputFeedPrev', null);
            this.engine._changed();
            this.log(`default input 恢复 -> ${dev.name}（上次送音遗留）`);
          }
        }
      }
    }
  }

  status() {
    return {
      mode: 'core',
      available: this.available,
      started: !!this.started,
      version: this.coreVersion,
      rate: 48000,
      pluginWarnings: Object.fromEntries(this._pluginWarned?.size
        ? [...this._pluginWarned].map((w) => {
            const i = w.indexOf(': ');
            return [i > 0 ? w.slice(0, i) : w, i > 0 ? w.slice(i + 2) : w];
          })
        : []),
      coreaudioDevices: this.devices.map((d) => ({ id: d.id, name: d.name, inputs: d.inputs, outputs: d.outputs })),
      captures: [...this.coreSources.entries()].map(([key, spec]) => ({
        key,
        mode: spec.method === 'tap.start' ? 'tap' : 'capture',
        pid: spec.params.pid ?? null,
        hwId: spec.params.hwId ?? null,
        channels: spec.params.channels || 2,
        mute: !!spec.params.mute,
      })),
      players: [...this.coreOutputs.entries()].map(([key, spec]) => ({
        key,
        hwId: spec.hwId,
        channels: spec.channels,
        samplesWritten: Math.round(((Date.now() - (spec.since || Date.now())) / 1000) * 48000) * 2,
      })),
    };
  }

  stop() {
    this._stopped = true;
    clearInterval(this._reconcileTimer);
    this.proc?.kill();
    this.started = false;
  }
}
