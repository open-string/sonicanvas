import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { inPortCount, outPortCount } from './model.js';

/** 定位 Swift 助手二进制（项目 bin/ 或 WAVWAY_AUDIO_HELPER 覆盖）。 */
export function defaultHelperCmd(root) {
  if (process.env.WAVWAY_AUDIO_HELPER) return [process.env.WAVWAY_AUDIO_HELPER];
  const path = join(root, 'bin', 'ww-audio');
  return existsSync(path) ? [path] : null;
}

/**
 * AudioCore — manages the resident Swift audio core (`ww-audio core`).
 *
 * All realtime audio (process taps, device capture, 10ms mixing, filters,
 * playback, WAV recording) happens inside the core; this client only:
 *  - translates the wavway node/edge graph into `mix.set` (v2 协议)
 *  - keeps source/output endpoints in sync
 *  - 调和应用 PID / 设备表 / 默认设备（全部核内查询 core.processes / core.devices，
 *    事件驱动为主 —— 不再周期 spawn ww-audio 子进程连 HAL）
 *  - feeds core meters back into engine.levels (SSE/GUI unchanged)
 *  - forwards record/tone requests
 */
const APP_RECONCILE_MS = 15000;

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
    this.coreOutputs = new Map(); // key -> {hwId, channels}
    this.ready = false;
    this._syncTimer = null;
    this._reconcileTimer = null;
    this._meters = { sources: {}, devices: {} };
    this._nodeProfiles = new Map(); // nodeId -> profileId（meters 归属）
    this.appPids = new Map(); // 应用名 -> 当前 pid
    this._resolvedPids = new Map(); // 应用节点 id -> 已挂载 pid
    this._activeRecs = new Map(); // nodeId -> {key, startedAt}
    this.defaults = null; // {input, output} 硬件 id（hello + defaults.changed 维护）
    this.appListAt = 0; // appList 最后更新时间（/api/apps 缓存判断）
  }

  get available() {
    return !!(this.helperCmd && existsSync(this.helperCmd[0]));
  }

  async start() {
    if (this.started || !this.available) return this.available;
    await new Promise((resolve, reject) => {
      this.proc = spawn(this.helperCmd[0], [...this.helperCmd.slice(1), 'core'], { stdio: ['pipe', 'pipe', 'pipe'] });
      let buf = '';
      this.proc.stdout.on('data', (d) => {
        buf += d;
        let nl;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (line) this._onMessage(line);
        }
      });
      this.proc.stderr.on('data', (d) => this.log(`core: ${d.toString().trim().split('\n').pop()}`));
      this.proc.stdin.on('error', () => {}); // close 竞态窗口的异步 EPIPE 由 call() 拒绝处理
      this.proc.on('close', (code, signal) => this._onCoreExit(code, signal));
      this.proc.on('error', reject);
      resolve();
    });
    this.started = true;
    const hello = await this.call('core.hello', {}, 10000);
    this.devices = hello.devices || [];
    this.defaults = hello.defaults || null;
    this.corePid = hello.pid || null; // 音频核自身 —— 进程表里过滤掉（它永远在录音/播放）
    this.ready = true;
    if (!this._wired) {
      // 图变更 → 重新编译（进程生命周期内只挂一次，重启监督不会重复注册）
      this._wired = true;
      this.engine.on('profiles', () => this.scheduleSync());
      this._reconcileTimer = setInterval(() => this._reconcileApps(), APP_RECONCILE_MS);
      this._reconcileTimer.unref?.();
    }
    await this._reconcileApps();
    this.scheduleSync();
    this.log(`audio core ready: ${this.devices.length} devices`);
    return true;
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
      this.defaults = { input: data?.input, output: data?.output };
      this.engine.emit('ambient', { kind: 'defaults', input: data?.input, output: data?.output });
    } else if (event === 'source.ended') {
      this.log(`core source ended: ${data?.key} (${data?.reason})`);
      this.coreSources.delete(data?.key);
    } else if (event === 'log') {
      this.log(`core: ${data?.msg}`);
    }
  }

  /** core meters（sources[nodeId]、devices[nodeId]={device,output}）→ engine.levels。 */
  _pushLevels() {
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
      entry.in = Number(buses.device) || 0;
      entry.out = Number(buses.output) || 0;
    }
    for (const [nodeId, buses] of appIns) {
      const profileId = this._nodeProfiles.get(nodeId);
      if (!profileId) continue;
      ensure(profileId, nodeId.slice(0, -3)).in = Number(buses.device) || 0;
    }
    for (const [nodeId, rms] of Object.entries(this._meters.sources || {})) {
      const profileId = this._nodeProfiles.get(nodeId);
      if (!profileId) continue;
      ensure(profileId, nodeId).out = Number(rms) || 0;
    }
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

  /** 声卡输入静音（该设备全部录音进程生效）。核内执行并回填设备缓存。 */
  async setDeviceInputMute(hwId, mute) {
    if (!this.ready) throw new Error('audio core not running');
    const res = await this.call('device.inputMute', { hwId, mute }, 5000);
    const dev = this.devices.find((d) => d.id === hwId);
    if (dev) dev.inputMuted = !!res.inputMuted;
    this.engine.emit('ambient', { kind: 'deviceMute', hwId, inputMuted: !!res.inputMuted });
    return { hwId, inputMuted: !!res.inputMuted };
  }

  /** 系统设备音量/静音（node 控件 ↔ 系统设置双向同步的写入侧）。 */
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

  /** 应用表落地：pid/playing/recording 映射 + 图中应用节点的 pid 变化检测。 */
  applyApps(rawApps) {
    const apps = rawApps.filter((a) => a.pid > 0 && a.name && a.pid !== this.corePid && !/^com\.apple\./.test(a.name || ''));
    const next = new Map();
    const info = new Map(); // 应用名 -> {pid, playing, recording}（录音-only 应用无输出可 tap）
    for (const a of apps) {
      next.set(a.name, a.pid);
      info.set(a.name, { pid: a.pid, playing: !!a.playing, recording: !!a.recording });
    }
    this.appPids = next;
    this.appInfo = info;
    this.appList = apps.map((a) => ({
      name: a.name, pid: a.pid, audioActive: !!a.audioActive,
      playing: !!a.playing, recording: !!a.recording,
      devices: a.devices || [], inputDevices: a.inputDevices || [],
      inputDeviceInfo: a.inputDeviceInfo || [], outputDeviceInfo: a.outputDeviceInfo || [],
      bundleId: a.bundleId || null,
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

  scheduleSync() {
    if (this._syncTimer) return;
    this._syncTimer = setTimeout(() => {
      this._syncTimer = null;
      this.syncGraph().catch((err) => this.log(`sync error: ${err.message}`));
    }, 150);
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
    } finally {
      this._syncing = false;
      if (this._syncQueued) {
        this._syncQueued = false;
        this.scheduleSync();
      }
    }
  }

  static slug(name) {
    return 'hw_' + name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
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
      this.devices.find((d) => d.inputs > 0 && d.outputs > 0 && /blackhole/i.test(d.name || '')) ||
      this.devices.find((d) => d.inputs > 0 && d.outputs > 0 && /loopback|wavway/i.test(d.name || '')) ||
      this.devices.find((d) => d.inputs > 0 && d.outputs > 0 && /virtual/i.test(d.name || '')) ||
      null
    );
  }

  /**
   * 把 profile 图编译为 core mix.set v2：
   *   nodes: [{key, kind, channels, inChannels, gain, muted, source?, target?, filter?, mono?}]
   *   edges: [{from:{node,ch}, to:{node,ch}}]
   * kind ∈ source | mixer | filter | virtual | sink | recorder
   * 应用节点的输入边（送音给录音中的应用）重定向到 `<appId>/in` 隐藏 sink，
   * 该 sink 播放到环回设备，配合系统默认输入切换完成注入。
   */
  async _syncGraphInner() {
    if (!this.ready) return;
    const needSources = new Map(); // nodeId -> {method, params}
    const needOutputs = new Map(); // hw:<id> -> {hwId, channels}
    const graph = { nodes: [], edges: [] };
    this._nodeProfiles.clear();
    const appInTargets = new Set(); // 有输入边的应用节点 / 双向设备节点 id（编译为 /in 播放 sink）

    for (const profile of this.engine.profiles.values()) {
      if (!profile.enabled) continue;
      const byId = new Map(profile.nodes.map((n) => [n.id, n]));
      for (const e of profile.edges) {
        const to = byId.get(e.to.node);
        if (to && (to.kind === 'application' || (to.kind === 'device' && to.params?.capture))) appInTargets.add(to.id);
      }
      for (const node of profile.nodes) {
        this._nodeProfiles.set(node.id, profile.id);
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
          if (node.kind === 'application') {
            // 配置只记应用名；pid 在每次图编译时按当前进程表解析（应用重启自动恢复）。
            // 只录音不播放的应用没有输出流可 tap —— 跳过（否则 tap.start 必然超时并拖慢整个同步）
            // 节点静音 = 同时静音原声（mutedWhenTapped），wavway 路由副本本身也由 gain=0 静音
            const pid = this.appPids.get(node.ref.name) ?? null;
            const info = this.appInfo?.get(node.ref.name);
            const tapEligible = !info || info.playing || !info.recording;
            if (pid && tapEligible) {
              needSources.set(node.id, { method: 'tap.start', params: { key: node.id, pid, mute: node.ref.muteOriginal === true || !!node.params.muted } });
            }
            if (appInTargets.has(node.id)) {
              // 送音 sink：播放到环回设备（配合默认输入切换，录音应用由此收到）
              const loop = this.findLoopbackDevice();
              if (loop) {
                const ok = `hw:${loop.id}`;
                if (!needOutputs.has(ok)) needOutputs.set(ok, { hwId: loop.id, channels: 2 });
                graph.nodes.push({ key: `${node.id}/in`, kind: 'sink', channels: 2, inChannels: 2, gain: 1, muted: false, target: ok });
                this._nodeProfiles.set(`${node.id}/in`, profile.id); // meters 归并到应用节点的 in 电平
              }
            }
          } else {
            // input / system（system 的 ref 指向环回输入设备）
            const hw = this.findInput(node.ref?.id, node.ref?.name);
            if (hw) needSources.set(node.id, { method: 'capture.start', params: { key: node.id, hwId: hw.id, channels: Math.min(node.channels, hw.inputs || node.channels) } });
          }
        } else if (node.kind === 'mixer') {
          core.kind = 'mixer';
        } else if (node.kind === 'filter') {
          core.kind = 'filter';
          core.filter = { type: node.params.filterType || 'gain', freq: Math.round(node.params.freq || 1000) };
        } else if (node.kind === 'virtual') {
          core.kind = 'virtual';
          const hw = (node.ref && (this.findOutput(node.ref.id, node.ref.name) || this.findOutput(node.ref.id, node.ref.id))) || this.findLoopbackDevice();
          if (hw) {
            const ok = `hw:${hw.id}`;
            if (!needOutputs.has(ok)) needOutputs.set(ok, { hwId: hw.id, channels: node.channels });
            core.target = ok;
          }
        } else if (node.kind === 'recorder') {
          core.kind = 'recorder';
        } else if (node.kind === 'device' && node.params?.capture) {
          // 双向设备（如 BlackHole）：输出端口 = 采集输入流；输入端口（入边）经 /in sink 播放
          const capId = node.params.captureRef?.id || node.ref?.id?.replace(/_out$/, '_in');
          const hwIn = this.findInput(capId, node.params.captureRef?.name || node.ref?.name);
          core.kind = 'source';
          core.source = node.id;
          core.channels = node.params.captureChannels || 2;
          if (hwIn) {
            needSources.set(node.id, {
              method: 'capture.start',
              params: { key: node.id, hwId: hwIn.id, channels: Math.min(core.channels, hwIn.inputs || core.channels) },
            });
          }
          if (appInTargets.has(node.id)) {
            const hw = this.findOutput(node.ref?.id, node.ref?.name);
            if (hw) {
              const ok = `hw:${hw.id}`;
              if (!needOutputs.has(ok)) needOutputs.set(ok, { hwId: hw.id, channels: node.channels });
              graph.nodes.push({ key: `${node.id}/in`, kind: 'sink', channels: node.channels, inChannels: node.channels, gain: 1, muted: false, target: ok });
              this._nodeProfiles.set(`${node.id}/in`, profile.id);
            }
          }
        } else {
          core.kind = 'sink'; // 输出设备节点（含监听）
          const hw = this.findOutput(node.ref?.id, node.ref?.name);
          if (hw) {
            const ok = `hw:${hw.id}`;
            if (!needOutputs.has(ok)) needOutputs.set(ok, { hwId: hw.id, channels: node.channels });
            core.target = ok;
          }
        }
        graph.nodes.push(core);
      }
      for (const e of profile.edges) {
        const to = byId.get(e.to.node);
        const toKey = to && appInTargets.has(to.id) && (to.kind === 'application' || to.kind === 'device') ? `${to.id}/in` : e.to.node;
        graph.edges.push({ from: { node: e.from.node, ch: e.from.ch }, to: { node: toKey, ch: e.to.ch } });
      }
    }

    // 送音开/关：存在指向「正在录音的应用」输入端口的连线时切换系统默认输入
    // （双向设备的 /in 是直接播放，不需要）。应用停止录音 → processes.changed 事件
    // 触发重编译 → 自动恢复默认输入，避免录音结束后系统输入被长期占在环回上。
    const appFeedActive = [...appInTargets].some((id) => {
      const found = this.engine.findNode(id);
      if (found?.node?.kind !== 'application') return false;
      return !!this.appInfo?.get(found.node.ref?.name)?.recording;
    });
    await this._manageDefaultInput(appFeedActive).catch((err) => this.log(`default-input manage: ${err.message}`));

    // 停掉不再需要的源；tap 的 mute 策略/pid 变化需重启端点
    for (const key of [...this.coreSources.keys()]) {
      if (key.startsWith('tone:')) continue;
      const want = needSources.get(key);
      const have = this.coreSources.get(key);
      const muteChanged = want && have && want.params.mute !== have.params.mute;
      const pidChanged = want && have && want.params.pid !== undefined && want.params.pid !== have.params.pid;
      if (!want || muteChanged || pidChanged) {
        this.coreSources.delete(key);
        this.call('source.stop', { key }).catch(() => {});
      }
    }
    for (const [key, spec] of needSources) {
      if (this.coreSources.has(key)) continue;
      try {
        await this.call(spec.method, spec.params, 3000);
        this.coreSources.set(key, spec);
      } catch (err) {
        this.log(`source ${key} failed: ${err.message}`);
      }
    }
    for (const key of [...this.coreOutputs.keys()]) {
      if (!needOutputs.has(key)) {
        this.coreOutputs.delete(key);
        this.call('output.stop', { key }).catch(() => {});
      }
    }
    for (const [key, spec] of needOutputs) {
      if (this.coreOutputs.has(key)) continue;
      try {
        await this.call('output.start', { key, hwId: spec.hwId, channels: spec.channels }, 3000);
        spec.since = Date.now();
        this.coreOutputs.set(key, spec);
      } catch (err) {
        this.log(`output ${key} failed: ${err.message}`);
      }
    }
    await this.call('mix.set', graph);
  }

  /* ---------------- one-shot helpers ---------------- */

  async tone(profileKey, { freq = 440, ms = 1500, amp = 0.85 } = {}) {
    const profile = this.engine.resolveProfile(profileKey);
    if (!profile) throw new Error(`profile not found: ${profileKey}`);
    // 找到源节点喂入的下游节点（无源则报错，与引擎语义一致）
    const consumers = new Set();
    for (const e of profile.edges) {
      const from = profile.nodes.find((n) => n.id === e.from.node);
      if (from && from.type === 'source') consumers.add(e.to.node);
    }
    if (!consumers.size) throw new Error('profile has no wired sources; add a source and connect it first');
    const key = `tone:${Date.now()}`;
    const g = await this._currentGraph();
    g.nodes.push({ key, kind: 'source', channels: 2, inChannels: 0, gain: amp, muted: false, mono: false });
    for (const nodeId of consumers) {
      const target = g.nodes.find((n) => n.key === nodeId);
      const inCh = target ? target.inChannels : 2;
      for (let c = 0; c < Math.min(2, inCh); c++) g.edges.push({ from: { node: key, ch: c }, to: { node: nodeId, ch: c } });
    }
    await this.call('tone.start', { key, freq, amp });
    await this.call('mix.set', g);
    setTimeout(() => {
      this.call('source.stop', { key }).catch(() => {});
      this.scheduleSync(); // restore the canonical graph
    }, ms).unref?.();
    return { injected: key, freq, ms, amp };
  }

  /** 重建当前规范图（tone 等临时改写用）。 */
  async _currentGraph() {
    const g = { nodes: [], edges: [] };
    for (const profile of this.engine.profiles.values()) {
      if (!profile.enabled) continue;
      const byId = new Map(profile.nodes.map((n) => [n.id, n]));
      const appIn = new Set(profile.edges.filter((e) => byId.get(e.to.node)?.kind === 'application').map((e) => e.to.node));
      for (const node of profile.nodes) {
        const core = { key: node.id, kind: 'sink', channels: outPortCount(node), inChannels: inPortCount(node), gain: node.params.volume, muted: !!node.params.muted };
        if (node.type === 'source') {
          core.kind = 'source';
          core.source = node.id;
          core.mono = !!node.params.mono;
          if (node.kind === 'application' && appIn.has(node.id)) {
            const loop = this.findLoopbackDevice();
            if (loop) {
              g.nodes.push({ key: `${node.id}/in`, kind: 'sink', channels: 2, inChannels: 2, gain: 1, muted: false, target: `hw:${loop.id}` });
            }
          }
        } else if (node.kind === 'mixer') core.kind = 'mixer';
        else if (node.kind === 'filter') {
          core.kind = 'filter';
          core.filter = { type: node.params.filterType || 'gain', freq: Math.round(node.params.freq || 1000) };
        } else if (node.kind === 'virtual') core.kind = 'virtual';
        else if (node.kind === 'recorder') core.kind = 'recorder';
        if (node.kind === 'device' || node.kind === 'virtual') {
          const hw = this.findOutput(node.ref?.id, node.ref?.name) || (node.kind === 'virtual' ? this.findLoopbackDevice() : null);
          if (hw) core.target = `hw:${hw.id}`;
        }
        g.nodes.push(core);
      }
      for (const e of profile.edges) {
        const to = byId.get(e.to.node);
        const toKey = to && to.kind === 'application' && appIn.has(to.id) ? `${to.id}/in` : e.to.node;
        g.edges.push({ from: { node: e.from.node, ch: e.from.ch }, to: { node: toKey, ch: e.to.ch } });
      }
    }
    return g;
  }

  async recordStart(nodeKey) {
    const found = this.engine.findNode(nodeKey);
    if (!found) throw new Error(`node not found: ${nodeKey}`);
    if (found.node.kind !== 'recorder') throw new Error('只有录音机节点可以录音');
    if (this._activeRecs.has(found.node.id)) throw new Error('recording already in progress for this node');
    const key = `rec:${found.node.id}`;
    const file = `/tmp/wavway-rec-${Date.now()}.wav`;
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
      proc.stdout.on('data', (d) => (out += d));
      proc.on('close', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(`helper ${args[0]} exited ${code}`))));
      proc.on('error', reject);
      setTimeout(() => reject(new Error('helper timeout')), 4000);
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
   * （使用默认输入录音的应用随之录制 wavway 送入的音频）；全部断开或录音结束后恢复。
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
        this.engine.meta.inputFeedPrev = this._defInputPrev;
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
        this.engine.meta.inputFeedPrev = null;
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
            this.engine.meta.inputFeedPrev = null;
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
      rate: 48000,
      coreaudioDevices: this.devices.map((d) => ({ id: d.id, name: d.name, inputs: d.inputs, outputs: d.outputs })),
      captures: [...this.coreSources.entries()].map(([key, spec]) => ({
        key,
        mode: spec.method === 'tap.start' ? 'tap' : 'capture',
        hwId: spec.params.pid ?? spec.params.hwId,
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
