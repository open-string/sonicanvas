import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

/**
 * AudioCore — manages the resident Swift audio core (`ww-audio core`).
 *
 * All realtime audio (process taps, device capture, 10ms mixing, playback,
 * WAV recording) happens inside the core; this client only:
 *  - translates the wavway routing graph into `mix.set`
 *  - keeps source/output endpoints in sync
 *  - feeds core meters back into engine.levels (SSE/GUI unchanged)
 *  - forwards record/tone requests
 */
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
    this.coreSources = new Map(); // key -> {kind, pid?, hwId?}
    this.coreOutputs = new Map(); // key -> {hwId, channels}
    this.ready = false;
    this._syncTimer = null;
    this._meters = { sources: {}, devices: {} };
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
      this.proc.on('close', (code) => {
        this.ready = false;
        this.started = false;
        for (const p of this.pending.values()) p.reject(new Error(`core exited (${code})`));
        this.pending.clear();
        this.log(`core exited (${code})`);
      });
      this.proc.on('error', reject);
      resolve();
    });
    this.started = true;
    const hello = await this.call('core.hello', {}, 10000);
    this.devices = hello.devices || [];
    this.ready = true;
    this.engine.on('devices', () => this.scheduleSync());
    this.scheduleSync();
    this.log(`audio core ready: ${this.devices.length} devices`);
    return true;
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

  /** Map core meters (key = deviceId/sourceId, output key = hw:<id>) back to engine levels. */
  _pushLevels() {
    const levels = {};
    const outSum = {};
    for (const [key, rms] of Object.entries(this._meters.sources || {})) {
      const [devId, srcId] = key.split('/');
      if (!devId || srcId === undefined) continue;
      (levels[devId] ??= { sources: {} }).sources[srcId] = Number(rms) || 0;
    }
    for (const [devId, buses] of Object.entries(this._meters.devices || {})) {
      (levels[devId] ??= { sources: {} });
      levels[devId].device = Number(buses.device) || 0;
      levels[devId].output = Number(buses.output) || 0;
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

  async syncGraph() {
    if (!this.ready) return;
    const needSources = new Map(); // key -> {method, params}
    const needOutputs = new Map(); // hw:<id> -> params
    const graph = { devices: [] };

    for (const device of this.engine.devices.values()) {
      const devEntry = {
        key: device.id,
        channels: device.channels,
        sources: [],
        outputs: [],
        monitor: null,
      };
      if (device.enabled) {
        for (const s of device.sources) {
          const key = `${device.id}/${s.id}`;
          if (s.kind === 'input') {
            const hw = this.findInput(s.ref.id, s.ref.name);
            if (hw) needSources.set(key, { method: 'capture.start', params: { key, hwId: hw.id, channels: Math.min(s.channels, hw.inputs || s.channels) } });
          } else if (s.kind === 'application' && s.ref.pid) {
            needSources.set(key, {
              method: 'tap.start',
              params: { key, pid: s.ref.pid, mute: s.ref.muteOriginal !== false },
            });
          }
          if (needSources.has(key) || s.kind === 'virtual-device') {
            devEntry.sources.push({
              source: key,
              gain: s.volume,
              muted: s.muted,
              mono: s.mono,
              passthru: s.passThru,
              map: Array.isArray(s.channelMap) ? s.channelMap : null,
            });
          }
        }
        // outputs + monitor fan out to per-hardware output endpoints
        const outTargets = [];
        for (const o of device.outputs) {
          const hw = this.findOutput(o.ref.id, o.ref.name);
          if (!hw) continue;
          const ok = `hw:${hw.id}`;
          needOutputs.set(ok, { hwId: hw.id, channels: device.channels });
          outTargets.push({ target: ok, gain: o.volume, muted: o.muted });
        }
        devEntry.outputs = outTargets;
        if (device.monitor.deviceId) {
          const hw = this.findOutput(device.monitor.deviceId, device.monitor.deviceId);
          if (hw) {
            const ok = `hw:${hw.id}`;
            needOutputs.set(ok, { hwId: hw.id, channels: device.channels });
            devEntry.monitor = { target: ok, gain: device.monitor.volume, muted: device.monitor.muted };
          }
        }
      }
      graph.devices.push(devEntry);
    }

    // stop sources that are no longer needed, and taps whose mute config changed
    // (mutedWhenTapped is fixed at tap creation — changing it requires a restart)
    for (const key of [...this.coreSources.keys()]) {
      if (key.startsWith('tone:')) continue;
      const want = needSources.get(key);
      const have = this.coreSources.get(key);
      const muteChanged = want && have && want.params.mute !== have.params.mute;
      if (!want || muteChanged) {
        this.coreSources.delete(key);
        this.call('source.stop', { key }).catch(() => {});
      }
    }
    // start new sources
    for (const [key, spec] of needSources) {
      if (this.coreSources.has(key)) continue;
      try {
        await this.call(spec.method, spec.params);
        this.coreSources.set(key, spec);
      } catch (err) {
        this.log(`source ${key} failed: ${err.message}`);
      }
    }
    // outputs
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

  async tone(deviceKey, { freq = 440, ms = 1500, amp = 0.85 } = {}) {
    const device = this.engine.resolveDevice(deviceKey);
    if (!device) throw new Error(`device not found: ${deviceKey}`);
    const key = `tone:${Date.now()}`;
    // attach the tone as a temporary graph source on the target device
    const graph = await this.currentGraphWithExtraSource(device, key, amp);
    await this.call('tone.start', { key, freq, amp });
    await this.call('mix.set', graph);
    setTimeout(() => {
      this.call('source.stop', { key }).catch(() => {});
      this.scheduleSync(); // restore the canonical graph
    }, ms).unref?.();
    return { injected: key, freq, ms, amp };
  }

  async currentGraphWithExtraSource(device, toneKey, amp) {
    // rebuild the canonical graph, then append the tone source to one device
    const build = async () => {
      const g = { devices: [] };
      for (const d of this.engine.devices.values()) {
        const entry = { key: d.id, channels: d.channels, sources: [], outputs: [], monitor: null };
        if (d.enabled) {
          for (const s of d.sources) {
            const key = `${d.id}/${s.id}`;
            if (this.coreSources.has(key)) {
              entry.sources.push({ source: key, gain: s.volume, muted: s.muted, mono: s.mono, passthru: s.passThru, map: s.channelMap || null });
            }
          }
          for (const o of d.outputs) {
            const hw = this.findOutput(o.ref.id, o.ref.name);
            if (hw) entry.outputs.push({ target: `hw:${hw.id}`, gain: o.volume, muted: o.muted });
          }
          if (d.monitor.deviceId) {
            const hw = this.findOutput(d.monitor.deviceId, d.monitor.deviceId);
            if (hw) entry.monitor = { target: `hw:${hw.id}`, gain: d.monitor.volume, muted: d.monitor.muted };
          }
        }
        g.devices.push(entry);
      }
      return g;
    };
    const g = await build();
    const entry = g.devices.find((d) => d.key === device.id);
    if (entry) entry.sources.push({ source: toneKey, gain: amp, muted: false, mono: false, passthru: true, map: null });
    return g;
  }

  async recordStart(deviceKey) {
    const device = this.engine.resolveDevice(deviceKey);
    if (!device) throw new Error(`device not found: ${deviceKey}`);
    const key = `rec:${device.id}`;
    if (this._activeRec === key) throw new Error('recording already in progress for this device');
    this._activeRec = key;
    const file = `/tmp/wavway-rec-${Date.now()}.wav`;
    this._recStartedAt = Date.now();
    await this.call('record.start', { key, device: device.id, bus: 'device', file, channels: device.channels });
    return { id: key, deviceId: device.id, channels: device.channels, file };
  }

  recordingStatus() {
    if (!this._activeRec) return [];
    const device = this.engine.resolveDevice(this._activeRec.split(':')[1]);
    if (!device) return [];
    const started = this._recStartedAt || Date.now();
    return [{ id: this._activeRec, deviceId: device.id, channels: device.channels, frames: Math.round(((Date.now() - started) / 1000) * 48000), ms: Date.now() - started }];
  }

  async recordStop(deviceKey) {
    const device = this.engine.resolveDevice(deviceKey);
    if (!device) throw new Error(`device not found: ${deviceKey}`);
    const key = this._activeRec;
    if (!key) throw new Error('no recording in progress for this device');
    this._activeRec = null;
    const res = await this.call('record.stop', { key });
    return { id: key, deviceId: device.id, frames: res.frames, ms: res.ms, wav: { file: res.file, frames: res.frames, ms: res.ms, channels: device.channels, rate: 48000 } };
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

  findLoopbackDevice() {
    return (
      this.devices.find((d) => d.inputs > 0 && d.outputs > 0 && /blackhole/i.test(d.name || '')) ||
      this.devices.find((d) => d.inputs > 0 && d.outputs > 0 && /loopback|wavway/i.test(d.name || '')) ||
      this.devices.find((d) => d.inputs > 0 && d.outputs > 0 && /virtual/i.test(d.name || '')) ||
      null
    );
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
    this.proc?.kill();
    this.started = false;
  }
}
