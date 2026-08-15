import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

/**
 * HardwareLoop — bridges real CoreAudio hardware to the routing engine.
 *
 * capture: spawns `<helper> capture <hwId> <ch> <rate>` per physical input
 *          used as a source; stdout f32le PCM is chunked and fed into the
 *          engine right before each tick (engine.audioFeeder hook).
 * play:    on each engine tick the freshly mixed output bus (plus monitor)
 *          is written to `<helper> play <hwId> <ch> <rate>` stdin, per
 *          physical output target, with per-output/monitor gain applied.
 */
export class HardwareLoop {
  constructor(engine, { helperCmd, rate = 48000, channels = 2, logger = () => {} } = {}) {
    this.engine = engine;
    this.helperCmd = helperCmd;
    this.rate = rate;
    this.channels = channels;
    this.log = logger;
    this.captures = new Map(); // hwKey -> { proc, acc: Float32Array[] frames, hwId, channels }
    this.players = new Map(); // hwKey -> { proc, hwId, channels }
    this.devices = []; // last helper list
    this.started = false;
    this.writePos = new Map(); // deviceId -> { bus: Float32Array ref, offsetFrames }
  }

  get available() {
    return this.helperCmd && existsSync(this.helperCmd[0]);
  }

  async list(force = false) {
    if (!this.available) return [];
    if (this.devices.length && !force) return this.devices;
    try {
      this.devices = await new Promise((resolve, reject) => {
        const proc = this.spawnHelper(['list'], ['ignore', 'pipe', 'ignore']);
        let out = '';
        proc.stdout.on('data', (d) => (out += d));
        proc.on('close', (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`helper list exited ${code}`))));
        proc.on('error', reject);
        setTimeout(() => reject(new Error('helper list timeout')), 5000);
      });
    } catch (err) {
      this.log(`hardware list failed: ${err.message}`);
      this.devices = [];
    }
    return this.devices;
  }

  async start() {
    if (this.started || !this.available) return !!this.available;
    await this.list(true);
    this.engine.audioFeeder = () => this.harvest();
    this.engine.on('afterTick', () => this.playOut());
    this.engine.on('devices', () => this.syncCaptures());
    this.syncCaptures();
    this.started = true;
    this.log(`hardware loop started: ${this.devices.length} coreaudio devices`);
    return true;
  }

  /** Spawn capture processes for every physical input referenced by an enabled device. */
  syncCaptures() {
    if (!this.started) return;
    const needed = new Map(); // captureKey -> { args: [mode, ...], channels }
    for (const device of this.engine.devices.values()) {
      if (!device.enabled) continue;
      for (const s of device.sources) {
        if (s.kind === 'input') {
          const hw = this.findInput(s.ref.id, s.ref.name);
          if (hw) {
            const ch = Math.min(Math.max(s.channels, 1), hw.inputs || s.channels || 2);
            needed.set(`in:${hw.id}`, { mode: 'capture', id: hw.id, channels: ch });
          }
        } else if (s.kind === 'application' && s.ref.pid) {
          const muteSrc = s.muteOriginal === undefined ? true : !!s.muteOriginal;
          needed.set(`app:${s.ref.pid}:${s.id}`, { mode: 'tap', id: s.ref.pid, channels: 2, muteSrc });
        }
      }
    }
    for (const key of [...this.captures.keys()]) {
      const want = needed.get(key);
      const have = this.captures.get(key);
      // taps pin mutedWhenTapped at spawn time — a mute change needs a restart
      const muteChanged = want && have && want.mode === 'tap' && want.muteSrc !== have.muteSrc;
      if (!want || muteChanged) {
        have.proc?.kill();
        this.captures.delete(key);
      }
    }
    for (const [key, spec] of needed) {
      if (!this.captures.has(key)) {
        this.spawnCapture(spec.id, spec.channels, key, spec.mode, spec.mode === 'tap' ? [spec.muteSrc === false ? '0' : '1'] : []);
      }
    }
  }

  static slugify(name) {
    return 'hw_' + name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
  }

  findInput(refId, refName) {
    const slugIn = (name) => HardwareLoop.slugify(name) + '_in';
    return this.devices.find(
      (d) => d.inputs > 0 && (slugIn(d.name) === refId || `${d.name} (Input)` === refName || d.name === refName)
    );
  }

  findOutput(refId, refName) {
    const slugOut = (name) => HardwareLoop.slugify(name) + '_out';
    return this.devices.find(
      (d) => d.outputs > 0 && (slugOut(d.name) === refId || `${d.name} (Output)` === refName || d.name === refName)
    );
  }

  spawnHelper(args, stdio) {
    return spawn(this.helperCmd[0], [...this.helperCmd.slice(1), ...args], { stdio });
  }

  spawnCapture(hwId, channels, key, mode = 'capture', extraArgs = []) {
    try {
      const hwIdNum = Number(hwId);
      const proc = this.spawnHelper([mode, String(hwIdNum), String(channels), String(this.rate), ...extraArgs], ['ignore', 'pipe', 'pipe']);
      const entry = { proc, acc: [], frames: 0, hwId: hwIdNum, mode, channels, err: '', muteSrc: extraArgs[0] !== '0' };
      proc.stdout.on('data', (chunk) => {
        const floats = new Float32Array(chunk.buffer, chunk.byteOffset, Math.floor(chunk.length / 4));
        entry.acc.push(floats);
        entry.frames += floats.length / channels;
        if (entry.frames > this.rate * 0.5) {
          // producer outruns engine ticks: drop the oldest chunk (overrun)
          const drop = entry.acc.shift();
          entry.frames -= drop.length / channels;
          entry.dropped = (entry.dropped || 0) + drop.length / channels;
        }
      });
      proc.stderr.on('data', (d) => (entry.err += d.toString()));
      proc.on('close', (code) => {
        if (this.captures.get(key)?.proc === proc) this.captures.delete(key);
        if (code && code !== 0 && this.started) this.log(`${mode} ${hwId} exited: ${code} ${entry.err}`);
      });
      this.captures.set(key, entry);
      this.log(`${mode} started: ${mode === 'tap' ? 'pid' : 'hw'} ${hwId} ${channels}ch`);
    } catch (err) {
      this.log(`capture spawn failed: ${err.message}`);
    }
  }

  /** Called synchronously by engine.tick() before mixing. */
  harvest() {
    const out = [];
    for (const [key, entry] of this.captures) {
      if (!entry.acc.length) continue;
      const total = entry.acc.reduce((n, a) => n + a.length, 0);
      const merged = new Float32Array(total);
      let off = 0;
      for (const a of entry.acc) {
        merged.set(a, off);
        off += a.length;
      }
      entry.acc = [];
      entry.frames = 0;
      const buffer = { channels: entry.channels, frames: total / entry.channels, data: merged };
      const hwId = entry.hwId;
      for (const device of this.engine.devices.values()) {
        if (!device.enabled) continue;
        for (const s of device.sources) {
          if (entry.mode === 'tap') {
            if (s.kind === 'application' && s.ref.pid === hwId) out.push({ deviceId: device.id, sourceId: s.id, buffer });
          } else if (s.kind === 'input') {
            const hw = this.findInput(s.ref.id, s.ref.name);
            if (hw && hw.id === hwId) out.push({ deviceId: device.id, sourceId: s.id, buffer });
          }
        }
      }
    }
    return out;
  }

  /** Called after each engine tick: write freshly mixed audio to output players. */
  playOut() {
    const sinks = new Map(); // hwKey -> { entry, mix: Float32Array, channels, frames }
    const addSink = (hw, channels, frames) => {
      if (!hw) return null;
      const key = `out:${hw.id}`;
      if (!sinks.has(key)) {
        if (!this.players.has(key)) this.spawnPlayer(hw.id, channels, key);
        const entry = this.players.get(key);
        if (!entry) return null;
        sinks.set(key, { entry, mix: new Float32Array(frames * channels), channels, frames });
      }
      return sinks.get(key);
    };

    for (const device of this.engine.devices.values()) {
      if (!device.enabled) continue;
      const tap = this.engine.taps.get(device.id);
      if (!tap || tap.frames === 0 || !tap.outputBus) continue;
      const D = device.channels;

      // dedup by content serial: replaying an unchanged mix sounds like a stutter
      let pos = this.writePos.get(device.id);
      if (!pos || pos.serial !== tap.serial) pos = { serial: tap.serial, offsetFrames: 0 };
      if (pos.offsetFrames >= tap.frames) {
        this.writePos.set(device.id, pos);
        continue;
      }

      for (const o of device.outputs) {
        if (o.muted) continue;
        const hw = this.findOutput(o.ref.id, o.ref.name);
        const sink = addSink(hw, D, tap.frames);
        if (!sink) continue;
        const g = o.volume;
        for (let i = pos.offsetFrames * D; i < tap.frames * D; i++) sink.mix[i] += tap.outputBus[i] * g;
      }
      if (device.monitor.deviceId && !device.monitor.muted) {
        const hw = this.findOutput(device.monitor.deviceId, device.monitor.deviceId);
        const sink = addSink(hw, D, tap.frames);
        if (sink) {
          const g = device.monitor.volume;
          for (let i = pos.offsetFrames * D; i < tap.frames * D; i++) sink.mix[i] += tap.outputBus[i] * g;
        }
      }
      pos.offsetFrames = tap.frames;
      this.writePos.set(device.id, pos);
    }

    for (const { entry, mix } of sinks.values()) {
      if (!entry.proc.stdin.writable) continue;
      if (entry.proc.stdin.writableLength > 2 * 1024 * 1024) {
        entry.skipped = (entry.skipped || 0) + 1; // overrun: player can't keep up
        continue;
      }
      const buf = Buffer.from(mix.buffer, mix.byteOffset, mix.byteLength);
      entry.proc.stdin.write(buf);
      entry.written = (entry.written || 0) + mix.length;
    }
  }

  spawnPlayer(hwId, channels, key) {
    try {
      const proc = this.spawnHelper(['play', String(hwId), String(channels), String(this.rate)], ['pipe', 'ignore', 'pipe']);
      const entry = { proc, hwId, channels, written: 0, err: '' };
      proc.stderr.on('data', (d) => (entry.err += d.toString()));
      proc.on('close', () => {
        if (this.players.get(key)?.proc === proc) this.players.delete(key);
      });
      this.players.set(key, entry);
      this.log(`player started: hw ${hwId} ${channels}ch`);
    } catch (err) {
      this.log(`player spawn failed: ${err.message}`);
    }
  }

  status() {
    return {
      available: !!this.available,
      started: this.started,
      rate: this.rate,
      coreaudioDevices: this.devices.map((d) => ({ id: d.id, name: d.name, inputs: d.inputs, outputs: d.outputs })),
      captures: [...this.captures.values()].map((c) => ({
        hwId: c.hwId,
        mode: c.mode || 'capture',
        channels: c.channels,
        overrunFrames: Math.round(c.dropped || 0),
        error: c.err.trim(),
      })),
      players: [...this.players.entries()].map(([k, p]) => ({
        hwId: p.hwId,
        channels: p.channels,
        samplesWritten: p.written,
        skippedTicks: p.skipped || 0,
        error: p.err.trim(),
      })),
    };
  }

  /* ------------- system-default-output control (for system audio capture) ------------- */

  _spawnGet(args) {
    return new Promise((resolve, reject) => {
      const proc = this.spawnHelper(args, ['ignore', 'pipe', 'ignore']);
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

  /** A virtual loopback device (inputs>0 and outputs>0), e.g. BlackHole. */
  findLoopbackDevice() {
    return (
      this.devices.find((d) => d.inputs > 0 && d.outputs > 0 && /blackhole/i.test(d.name || '')) ||
      this.devices.find((d) => d.inputs > 0 && d.outputs > 0 && /loopback|wavway/i.test(d.name || '')) ||
      this.devices.find((d) => d.inputs > 0 && d.outputs > 0 && /virtual/i.test(d.name || '')) ||
      null
    );
  }

  stop() {
    for (const c of this.captures.values()) c.proc?.kill();
    for (const p of this.players.values()) p.proc?.kill();
    this.captures.clear();
    this.players.clear();
    this.started = false;
  }
}

export function defaultHelperCmd(root) {
  const path = `${root}/bin/ww-audio`;
  return existsSync(path) ? [path] : null;
}

export function newId(prefix) {
  return `${prefix}_${randomBytes(5).toString('hex')}`;
}
