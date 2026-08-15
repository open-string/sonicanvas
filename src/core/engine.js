import { EventEmitter } from 'node:events';
import { createDevice, createSource, createOutput, validateSourcePatch } from './model.js';
import { Store } from './store.js';
import { mixSourceIntoBus, makeBus, applyGain } from './mixer.js';
import { analyze, tone as makeTone, id as makeId, nowMs } from './util.js';

const HOLD_MS = 600;

/**
 * The routing engine: owns all virtual devices, runs the mixing pipeline,
 * exposes taps/levels for meters, persists configuration and emits events.
 */
export class RoutingEngine extends EventEmitter {
  constructor({ home, blockRate = 48000, tickMs = 100, autoTick = true } = {}) {
    super();
    this.home = home;
    this.blockRate = blockRate;
    this.tickMs = tickMs;
    this.devices = new Map();
    this.meta = {};
    this.pending = new Map(); // `${deviceId}::${sourceId}` -> {buffer, ts}
    this.taps = new Map(); // deviceId -> {deviceBus, outputBus, ts}
    this.levels = {}; // deviceId -> level snapshot
    this.store = home ? new Store(home) : null;

    if (this.store) {
      const state = this.store.load();
      for (const d of state.devices) {
        if (d && d.id && Array.isArray(d.sources) && Array.isArray(d.outputs)) {
          this.devices.set(d.id, d);
        }
      }
      if (state.meta && typeof state.meta === 'object') this.meta = state.meta;
    }

    this._saveTimer = null;
    this._timer = autoTick ? setInterval(() => this.tick(), this.tickMs) : null;
    if (this._timer) this._timer.unref?.();
  }

  /* ---------------- devices ---------------- */

  addDevice(spec = {}) {
    const device = createDevice(spec);
    this.devices.set(device.id, device);
    this._changed();
    return device;
  }

  updateDevice(deviceId, patch = {}) {
    const device = this._device(deviceId);
    if (patch.name !== undefined) {
      const n = String(patch.name).trim();
      if (!n) throw new Error('device name cannot be empty');
      device.name = n;
    }
    if (patch.channels !== undefined) {
      const ch = Math.round(Number(patch.channels));
      if (!Number.isInteger(ch) || ch < 1 || ch > 64) throw new Error('channels must be an integer between 1 and 64');
      device.channels = ch;
    }
    if (patch.enabled !== undefined) device.enabled = !!patch.enabled;
    device.updatedAt = Date.now();
    this._changed();
    return device;
  }

  removeDevice(deviceId) {
    const device = this._device(deviceId);
    this.devices.delete(device.id);
    // Drop sources in other devices that referenced this virtual device.
    for (const other of this.devices.values()) {
      const before = other.sources.length;
      other.sources = other.sources.filter((s) => !(s.kind === 'virtual-device' && s.ref.id === device.id));
      if (other.sources.length !== before) other.updatedAt = Date.now();
    }
    for (const key of [...this.pending.keys()]) {
      if (key.startsWith(`${device.id}::`)) this.pending.delete(key);
    }
    this.taps.delete(device.id);
    delete this.levels[device.id];
    this._changed();
    return { removed: device.id };
  }

  getDevice(key) {
    return this.devices.get(key) || null;
  }

  /** Resolve by exact id, id prefix, exact name (case-insensitive) or unique partial name. */
  resolveDevice(key) {
    if (!key) return null;
    if (this.devices.has(key)) return this.devices.get(key);
    const byPrefix = [...this.devices.values()].filter((d) => d.id.startsWith(key));
    if (byPrefix.length === 1) return byPrefix[0];
    const lower = String(key).toLowerCase();
    const byName = [...this.devices.values()].filter((d) => d.name.toLowerCase() === lower);
    if (byName.length === 1) return byName[0];
    const byPartial = [...this.devices.values()].filter((d) => d.name.toLowerCase().includes(lower));
    if (byPartial.length === 1) return byPartial[0];
    return null;
  }

  /* ---------------- sources ---------------- */

  addSource(deviceKey, spec = {}) {
    const device = this._device(deviceKey);
    const src = createSource(spec);
    if (src.kind === 'virtual-device') {
      const target = this.devices.get(src.ref.id);
      if (!target) throw new Error(`virtual device not found: ${src.ref.id}`);
      if (target.id === device.id) throw new Error('a device cannot use itself as a source');
      if (this._reaches(target.id, device.id)) {
        throw new Error('adding this source would create a feedback loop between virtual devices');
      }
      src.ref.name = target.name;
    }
    device.sources.push(src);
    device.updatedAt = Date.now();
    this._changed();
    return src;
  }

  updateSource(deviceKey, sourceKey, patch = {}) {
    const { device, source } = this._source(deviceKey, sourceKey);
    const merged = validateSourcePatch(source, patch, device.channels);
    Object.assign(source, merged);
    if (patch.muteOriginal !== undefined && source.kind === 'application') source.ref.muteOriginal = !!patch.muteOriginal;
    device.updatedAt = Date.now();
    this._changed();
    return source;
  }

  removeSource(deviceKey, sourceKey) {
    const { device, source } = this._source(deviceKey, sourceKey);
    device.sources = device.sources.filter((s) => s.id !== source.id);
    this.pending.delete(`${device.id}::${source.id}`);
    delete (this.levels[device.id]?.sources || {})[source.id];
    device.updatedAt = Date.now();
    this._changed();
    return { removed: source.id };
  }

  resolveSource(device, key) {
    if (!key) return null;
    const byId = device.sources.filter((s) => s.id.startsWith(key));
    if (byId.length === 1) return byId[0];
    const idx = Number(key);
    if (Number.isInteger(idx) && idx >= 1 && idx <= device.sources.length) {
      return device.sources[idx - 1];
    }
    const byName = device.sources.filter((s) => s.ref.name.toLowerCase() === String(key).toLowerCase());
    if (byName.length === 1) return byName[0];
    return null;
  }

  /* ---------------- outputs & monitor ---------------- */

  addOutput(deviceKey, spec = {}) {
    const device = this._device(deviceKey);
    const out = createOutput(spec);
    device.outputs.push(out);
    device.updatedAt = Date.now();
    this._changed();
    return out;
  }

  updateOutput(deviceKey, outputKey, patch = {}) {
    const { device, output } = this._output(deviceKey, outputKey);
    if (patch.volume !== undefined) output.volume = Math.min(1, Math.max(0, Number(patch.volume) || 0));
    if (patch.muted !== undefined) output.muted = !!patch.muted;
    device.updatedAt = Date.now();
    this._changed();
    return output;
  }

  removeOutput(deviceKey, outputKey) {
    const { device, output } = this._output(deviceKey, outputKey);
    device.outputs = device.outputs.filter((o) => o.id !== output.id);
    device.updatedAt = Date.now();
    this._changed();
    return { removed: output.id };
  }

  setMonitor(deviceKey, patch = {}) {
    const device = this._device(deviceKey);
    if (patch.deviceId !== undefined) device.monitor.deviceId = patch.deviceId || null;
    if (patch.volume !== undefined) device.monitor.volume = Math.min(1, Math.max(0, Number(patch.volume) || 0));
    if (patch.muted !== undefined) device.monitor.muted = !!patch.muted;
    device.updatedAt = Date.now();
    this._changed();
    return device.monitor;
  }

  /* ---------------- audio path ---------------- */

  /** Inject an interleaved buffer for one source (or every source of the device). */
  inject(deviceKey, { sourceId, buffer }) {
    const device = this._device(deviceKey);
    let targets;
    if (sourceId) {
      const source = this.resolveSource(device, sourceId);
      if (!source) throw new Error(`source not found: ${sourceId}`);
      targets = [source];
    } else {
      if (device.sources.length === 0) throw new Error('device has no sources; add a source first');
      targets = device.sources;
    }
    const ts = nowMs();
    for (const s of targets) this.pending.set(`${device.id}::${s.id}`, { buffer, ts });
    this.tick(); // process immediately so taps/meters reflect the new audio
    return { injected: targets.map((s) => s.id), frames: buffer.frames, channels: buffer.channels };
  }

  /** Generate and inject a test tone. Returns tone metadata. */
  tone(deviceKey, { sourceId, freq = 440, ms = 1000, amp = 0.9 } = {}) {
    const device = this._device(deviceKey);
    const channels = device.channels;
    const buffer = makeTone({ freq, ms, channels, rate: this.blockRate, amp });
    const res = this.inject(device.id, { sourceId, buffer });
    return { ...res, freq, ms, amp };
  }

  /**
   * Run one mixing pass. Devices are processed in dependency order so a
   * virtual device can be used as a source by another device.
   */
  tick() {
    this._tickCounter = (this._tickCounter || 0) + 1;
    const order = this._topoOrder();
    for (const device of order) {
      const activeInputs = [];
      const now = nowMs();
      // Real hardware (HardwareLoop) injects freshly captured PCM here.
      if (typeof this.audioFeeder === 'function') {
        try {
          for (const inj of this.audioFeeder() || []) {
            if (inj && inj.buffer && inj.buffer.frames > 0) {
              this.pending.set(`${inj.deviceId}::${inj.sourceId}`, { buffer: inj.buffer, ts: now });
            }
          }
        } catch (err) {
          this.emit('error', err);
        }
      }
      for (const source of device.sources) {
        let entry = this.pending.get(`${device.id}::${source.id}`);
        if (source.kind === 'virtual-device') {
          // Only consume the upstream bus if it was mixed in this very tick,
          // otherwise a silent upstream would keep replaying stale audio.
          const upstream = this.taps.get(source.ref.id);
          if (upstream && upstream.tickId === this._tickCounter && upstream.frames > 0) {
            entry = { buffer: { channels: upstream.channels, frames: upstream.frames, data: upstream.deviceBus }, ts: now };
          }
        }
        if (entry && now - entry.ts > HOLD_MS) {
          this.pending.delete(`${device.id}::${source.id}`);
          entry = null;
        }
        if (entry) activeInputs.push({ source, buffer: entry.buffer });
      }
      const frames = activeInputs.reduce((m, { buffer }) => Math.max(m, buffer.frames || 0), 0);
      const D = device.channels;
      const deviceBus = makeBus(D, frames);
      const outputBus = makeBus(D, frames);
      for (const { source, buffer } of activeInputs) {
        mixSourceIntoBus(deviceBus, D, Math.min(frames, buffer.frames), source, buffer);
        if (source.passThru) {
          mixSourceIntoBus(outputBus, D, Math.min(frames, buffer.frames), source, buffer);
        }
      }
      // Content serial: increments only when any input buffer object changed,
      // so playback/recording can skip re-consuming identical mixes.
      let changed = false;
      if (!this._lastInput) this._lastInput = new Map();
      if (!this._busSerial) this._busSerial = new Map();
      for (const { source, buffer } of activeInputs) {
        const key = `${device.id}::${source.id}`;
        if (this._lastInput.get(key) !== buffer) {
          this._lastInput.set(key, buffer);
          changed = true;
        }
      }
      const serial = (this._busSerial.get(device.id) || 0) + (changed ? 1 : 0);
      this._busSerial.set(device.id, serial);

      this.taps.set(device.id, { deviceBus, outputBus, ts: now, tickId: this._tickCounter, serial, frames, channels: D });
      this._updateLevels(device, activeInputs, { deviceBus, outputBus, frames });

      const rec = this.recorders?.get(device.id);
      if (rec && frames > 0) {
        // consume the device bus like a stream: record only unseen frames,
        // tracking content serials so identical mixes are not re-recorded
        if (rec.lastSerial !== serial) {
          rec.lastSerial = serial;
          rec.offset = 0;
        }
        if (rec.offset < frames) {
          const start = rec.offset * D;
          const end = frames * D;
          rec.chunks.push(new Float32Array(deviceBus.subarray(start, end)));
          rec.frames += frames - rec.offset;
          rec.offset = frames;
        }
      }
    }
    this._lastTickTs = nowMs();
    this.emit('afterTick');
    this.emit('levels', this.levelsSnapshot());
    return this.levelsSnapshot();
  }

  processNow() {
    return this.tick();
  }

  tap(deviceKey) {
    const device = this._device(deviceKey);
    const t = this.taps.get(device.id);
    const toArr = (bus, D, frames) =>
      t && frames > 0 ? Array.from(bus.slice(0, frames * D)) : [];
    const frames = t ? t.frames : 0;
    const D = device.channels;
    const deviceAnalysis = t && frames > 0 ? analyze({ channels: D, frames, data: t.deviceBus }) : { rms: [], peak: [], overall: 0 };
    const outputAnalysis = t && frames > 0 ? analyze({ channels: D, frames, data: t.outputBus }) : { rms: [], peak: [], overall: 0 };
    return {
      deviceId: device.id,
      frames,
      channels: D,
      deviceBus: { rms: deviceAnalysis.rms, peak: deviceAnalysis.peak, overall: deviceAnalysis.overall, data: toArr(t?.deviceBus, D, frames) },
      outputBus: { rms: outputAnalysis.rms, peak: outputAnalysis.peak, overall: outputAnalysis.overall, data: toArr(t?.outputBus, D, frames) },
      outputs: device.outputs.map((o) => ({
        id: o.id,
        ref: o.ref,
        muted: o.muted,
        volume: o.volume,
        rms: o.muted ? 0 : outputAnalysis.overall * o.volume,
      })),
      monitor: {
        deviceId: device.monitor.deviceId,
        muted: device.monitor.muted,
        volume: device.monitor.volume,
        rms: device.monitor.deviceId && !device.monitor.muted ? outputAnalysis.overall * device.monitor.volume : 0,
      },
    };
  }

  levelsSnapshot() {
    return JSON.parse(JSON.stringify(this.levels));
  }

  /* ---------------- recording to WAV ---------------- */

  startRecording(deviceKey) {
    const device = this._device(deviceKey);
    if (!this.recorders) this.recorders = new Map();
    if (this.recorders.has(device.id)) throw new Error('recording already in progress for this device');
    const rec = { id: `rec_${Date.now().toString(36)}`, channels: device.channels, chunks: [], frames: 0, startedAt: Date.now() };
    this.recorders.set(device.id, rec);
    return { id: rec.id, deviceId: device.id, channels: rec.channels };
  }

  stopRecording(deviceKey) {
    const device = this._device(deviceKey);
    const rec = this.recorders?.get(device.id);
    if (!rec) throw new Error('no recording in progress for this device');
    this.recorders.delete(device.id);
    const total = rec.chunks.reduce((n, c) => n + c.length, 0);
    const data = new Float32Array(total);
    let off = 0;
    for (const c of rec.chunks) {
      data.set(c, off);
      off += c.length;
    }
    return { id: rec.id, deviceId: device.id, channels: rec.channels, frames: rec.frames, data, ms: Date.now() - rec.startedAt };
  }

  recordingStatus() {
    const out = [];
    for (const [deviceId, rec] of this.recorders || []) {
      out.push({ id: rec.id, deviceId, channels: rec.channels, frames: rec.frames, ms: Date.now() - rec.startedAt });
    }
    return out;
  }

  snapshot() {
    return { devices: JSON.parse(JSON.stringify([...this.devices.values()])), meta: JSON.parse(JSON.stringify(this.meta || {})) };
  }

  /* ---------------- internals ---------------- */

  _updateLevels(device, activeInputs, buses) {
    const prev = this.levels[device.id] || { sources: {} };
    const sources = {};
    const activeIds = new Set(activeInputs.map((a) => a.source.id));
    for (const source of device.sources) {
      const prevRms = prev.sources?.[source.id] ?? 0;
      let rms = prevRms * 0.55;
      const hit = activeInputs.find((a) => a.source.id === source.id);
      if (hit) {
        const gain = source.muted ? 0 : source.volume;
        const a = analyze(hit.buffer);
        rms = a.overall * gain;
      }
      sources[source.id] = Number(rms.toFixed(5));
    }
    for (const id of Object.keys(prev.sources || {})) {
      if (!activeIds.has(id) && !sources[id]) sources[id] = 0;
    }
    const busA = buses.frames > 0 ? analyze({ channels: device.channels, frames: buses.frames, data: buses.deviceBus }) : { overall: 0, rms: [] };
    const outA = buses.frames > 0 ? analyze({ channels: device.channels, frames: buses.frames, data: buses.outputBus }) : { overall: 0, rms: [] };
    this.levels[device.id] = {
      sources,
      device: Number((prev.device ? Math.max(busA.overall, prev.device * 0.55) : busA.overall).toFixed(5)),
      output: Number((prev.output ? Math.max(outA.overall, prev.output * 0.55) : outA.overall).toFixed(5)),
      // per-channel rms (capped) for L/R meters in the GUI
      channels: (busA.rms || []).slice(0, 8).map((v) => Number(v.toFixed(4))),
      outChannels: (outA.rms || []).slice(0, 8).map((v) => Number(v.toFixed(4))),
      ts: nowMs(),
    };
  }

  /** True if `from` device graph reaches `to` via virtual-device sources. */
  _reaches(fromId, toId) {
    const seen = new Set();
    const stack = [fromId];
    while (stack.length) {
      const cur = stack.pop();
      if (cur === toId) return true;
      if (seen.has(cur)) continue;
      seen.add(cur);
      const dev = this.devices.get(cur);
      if (!dev) continue;
      for (const s of dev.sources) if (s.kind === 'virtual-device') stack.push(s.ref.id);
    }
    return false;
  }

  _topoOrder() {
    const order = [];
    const state = new Map(); // id -> 'visiting' | 'done'
    const visit = (device) => {
      if (!device || state.get(device.id) === 'done') return;
      if (state.get(device.id) === 'visiting') return; // cycle guard (prevented at add time)
      state.set(device.id, 'visiting');
      for (const s of device.sources) {
        if (s.kind === 'virtual-device') visit(this.devices.get(s.ref.id));
      }
      state.set(device.id, 'done');
      order.push(device);
    };
    for (const d of this.devices.values()) visit(d);
    return order;
  }

  _device(key) {
    const device = this.resolveDevice(key);
    if (!device) throw new Error(`device not found: ${key}`);
    return device;
  }

  _source(deviceKey, sourceKey) {
    const device = this._device(deviceKey);
    const source = this.resolveSource(device, sourceKey);
    if (!source) throw new Error(`source not found: ${sourceKey}`);
    return { device, source };
  }

  _output(deviceKey, outputKey) {
    const device = this._device(deviceKey);
    const byId = device.outputs.filter((o) => o.id.startsWith(outputKey));
    const idx = Number(outputKey);
    const byIndex = Number.isInteger(idx) && idx >= 1 && idx <= device.outputs.length ? [device.outputs[idx - 1]] : [];
    const output = byId.length === 1 ? byId[0] : byIndex[0];
    if (!output) throw new Error(`output not found: ${outputKey}`);
    return { device, output };
  }

  _changed() {
    this.emit('devices', this.snapshot());
    this._scheduleSave();
  }

  _scheduleSave() {
    if (!this.store) return;
    if (this._saveTimer) clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.store.save(this.snapshot());
    }, 120);
    this._saveTimer.unref?.();
  }

  flushSync() {
    if (!this.store) return;
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    this.store.save(this.snapshot());
  }

  stop() {
    if (this._timer) clearInterval(this._timer);
    this.flushSync();
  }
}

export { makeId };
