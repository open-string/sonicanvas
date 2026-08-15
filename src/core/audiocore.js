import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { listApps } from './physical.js';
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
 *  - 周期调和应用 PID（应用源只记名字，重启后自动重新挂载 tap）
 *  - feeds core meters back into engine.levels (SSE/GUI unchanged)
 *  - forwards record/tone requests
 */
const APP_RECONCILE_MS = 3000;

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
      this.proc.on('close', (code) => this._onCoreExit(code));
      this.proc.on('error', reject);
      resolve();
    });
    this.started = true;
    const hello = await this.call('core.hello', {}, 10000);
    this.devices = hello.devices || [];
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
  _onCoreExit(code) {
    this.ready = false;
    this.started = false;
    this.coreSources.clear();
    this.coreOutputs.clear();
    this._activeRecs.clear();
    for (const p of this.pending.values()) p.reject(new Error(`core exited (${code})`));
    this.pending.clear();
    // 冻结的 levels 立即清空，GUI 不会显示幽灵电平
    this.engine.levels = {};
    this.engine.emit('levels', {});
    this.log(`core exited (${code}) — 1s 后自动重启`);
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
      this.scheduleSync();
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
    for (const [nodeId, buses] of Object.entries(this._meters.devices || {})) {
      const profileId = this._nodeProfiles.get(nodeId);
      if (!profileId) continue;
      const entry = ensure(profileId, nodeId);
      entry.in = Number(buses.device) || 0;
      entry.out = Number(buses.output) || 0;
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
      if (!this.proc || this.proc.exitCode !== null) return reject(new Error('core not running'));
      const id = ++this.seq;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`core call timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    });
  }

  /* ---------------- 应用 PID 调和（应用重启后自动恢复路由） ---------------- */

  /** 周期刷新应用 → pid 映射；变化时重新编译图（应用重启自动换 pid 重挂 tap）。 */
  async _reconcileApps() {
    let apps = [];
    try {
      apps = await listApps();
    } catch {
      return;
    }
    const next = new Map();
    for (const a of apps) if (a.pid) next.set(a.name, a.pid);
    this.appPids = next;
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
   */
  async syncGraph() {
    if (!this.ready) return;
    const needSources = new Map(); // nodeId -> {method, params}
    const needOutputs = new Map(); // hw:<id> -> {hwId, channels}
    const graph = { nodes: [], edges: [] };
    this._nodeProfiles.clear();

    for (const profile of this.engine.profiles.values()) {
      if (!profile.enabled) continue;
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
            // 配置只记应用名；pid 在每次图编译时按当前进程表解析（应用重启自动恢复）
            const pid = this.appPids.get(node.ref.name) ?? null;
            if (pid) {
              needSources.set(node.id, { method: 'tap.start', params: { key: node.id, pid, mute: node.ref.muteOriginal === true } });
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
        graph.edges.push({ from: { node: e.from.node, ch: e.from.ch }, to: { node: e.to.node, ch: e.to.ch } });
      }
    }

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
        await this.call(spec.method, spec.params);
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
        await this.call('output.start', { key, hwId: spec.hwId, channels: spec.channels });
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
    // 与 syncGraph 相同的编译逻辑（只读，不启动/停止端点）
    const g = { nodes: [], edges: [] };
    for (const profile of this.engine.profiles.values()) {
      if (!profile.enabled) continue;
      for (const node of profile.nodes) {
        const core = { key: node.id, kind: 'sink', channels: outPortCount(node), inChannels: inPortCount(node), gain: node.params.volume, muted: !!node.params.muted };
        if (node.type === 'source') {
          core.kind = 'source';
          core.source = node.id;
          core.mono = !!node.params.mono;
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
      for (const e of profile.edges) g.edges.push({ from: { node: e.from.node, ch: e.from.ch }, to: { node: e.to.node, ch: e.to.ch } });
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
    const out = await this._spawnGet(['default']);
    const m = out.match(/=\s*(\d+)/);
    const id = m ? Number(m[1]) : null;
    const dev = this.devices.find((d) => d.id === id) || null;
    return dev ? { id: dev.id, name: dev.name } : null;
  }

  async setSystemDefaultOutput(hwId) {
    const out = await this._spawnGet(['default', String(hwId)]);
    return /set to/.test(out);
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
