import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RoutingEngine } from '../src/core/engine.js';
import { tone, analyze } from '../src/core/util.js';
import { mixSourceIntoBus, makeBus } from '../src/core/mixer.js';
import { effectiveMap } from '../src/core/model.js';

function buf(channels, frames, fill) {
  const data = new Float32Array(frames * channels);
  if (typeof fill === 'function') {
    for (let f = 0; f < frames; f++) for (let c = 0; c < channels; c++) data[f * channels + c] = fill(f, c);
  } else if (typeof fill === 'number') data.fill(fill);
  return { channels, frames, data };
}

function tempHome() {
  return mkdtempSync(join(tmpdir(), 'wavway-test-'));
}

/* ---------------- mixer math ---------------- */

test('mixer: identity stereo pass-through', () => {
  const D = 2, frames = 4;
  const src = { channels: 2, volume: 1, muted: false, mono: false, channelMap: null };
  const input = buf(2, frames, (f, c) => (c === 0 ? 0.5 : -0.25));
  const bus = makeBus(D, frames);
  mixSourceIntoBus(bus, D, frames, src, input);
  assert.deepEqual(Array.from(bus), [0.5, -0.25, 0.5, -0.25, 0.5, -0.25, 0.5, -0.25]);
});

test('mixer: volume scales signal, mute kills it', () => {
  const D = 1, frames = 3;
  const bus = makeBus(D, frames);
  mixSourceIntoBus(bus, D, frames, { channels: 1, volume: 0.5, muted: false, mono: false, channelMap: null }, buf(1, frames, 0.8));
  assert.ok(Math.abs(bus[0] - 0.4) < 1e-6);
  const bus2 = makeBus(D, frames);
  mixSourceIntoBus(bus2, D, frames, { channels: 1, volume: 1, muted: true, mono: false, channelMap: null }, buf(1, frames, 0.8));
  assert.deepEqual(Array.from(bus2), [0, 0, 0]);
});

test('mixer: channel map routes source ch0 -> device ch1 and drops ch1', () => {
  const D = 2, frames = 2;
  const bus = makeBus(D, frames);
  mixSourceIntoBus(bus, D, frames,
    { channels: 2, volume: 1, muted: false, mono: false, channelMap: [1, -1] },
    buf(2, frames, (f, c) => (c === 0 ? 0.3 : 0.9)));
  // device ch0 silent, device ch1 carries source ch0
  const got = Array.from(bus);
  assert.ok(Math.abs(got[1] - 0.3) < 1e-6 && Math.abs(got[3] - 0.3) < 1e-6);
  assert.equal(got[0], 0);
  assert.equal(got[2], 0);
});

test('mixer: mono averages channels and duplicates to mapped device channels', () => {
  const D = 2, frames = 1;
  const bus = makeBus(D, frames);
  mixSourceIntoBus(bus, D, frames,
    { channels: 2, volume: 1, muted: false, mono: true, channelMap: null },
    buf(2, frames, (f, c) => (c === 0 ? 1 : 0.5)));
  assert.deepEqual(Array.from(bus), [0.75, 0.75]);
});

test('mixer: multiple sources sum (mixing board behaviour)', () => {
  const D = 1, frames = 1;
  const bus = makeBus(D, frames);
  mixSourceIntoBus(bus, D, frames, { channels: 1, volume: 1, muted: false, mono: false, channelMap: null }, buf(1, 1, 0.25));
  mixSourceIntoBus(bus, D, frames, { channels: 1, volume: 0.5, muted: false, mono: false, channelMap: null }, buf(1, 1, 0.5));
  assert.ok(Math.abs(bus[0] - 0.5) < 1e-6);
});

test('mixer: channels beyond device channels are dropped via identity map', () => {
  const map = effectiveMap({ channels: 6, mono: false, channelMap: null }, 2);
  assert.deepEqual(map, [0, 1, -1, -1, -1, -1]);
});

/* ---------------- engine: device + source CRUD ---------------- */

test('engine: device CRUD, resolve by prefix and name', () => {
  const e = new RoutingEngine({});
  const d = e.addDevice({ name: 'Podcast Mix', channels: 4 });
  assert.equal(d.channels, 4);
  assert.equal(e.resolveDevice('Podcast mix').id, d.id);
  assert.equal(e.resolveDevice(d.id.slice(0, 8)).id, d.id);
  e.updateDevice(d.id, { name: 'Show Mix', channels: 8, enabled: false });
  assert.equal(e.getDevice(d.id).name, 'Show Mix');
  assert.equal(e.getDevice(d.id).channels, 8);
  assert.equal(e.getDevice(d.id).enabled, false);
  e.removeDevice(d.id);
  assert.equal(e.getDevice(d.id), null);
  assert.throws(() => e.addDevice({ name: '' }), /name/);
  assert.throws(() => e.addDevice({ name: 'x', channels: 100 }), /channels/);
});

test('engine: source CRUD with volume/mute/mono/map/passthru patches', () => {
  const e = new RoutingEngine({});
  const d = e.addDevice({ name: 'D' });
  const s = e.addSource(d.id, { kind: 'input', device: { id: 'hw_mic', name: 'Mic' }, channels: 2 });
  e.updateSource(d.id, s.id, { volume: 0.3, mono: true, passThru: false, channelMap: [0, 1] });
  const got = e.getDevice(d.id).sources[0];
  assert.equal(got.volume, 0.3);
  assert.equal(got.mono, true);
  assert.equal(got.passThru, false);
  e.updateSource(d.id, s.id, { channelMap: [1, -1] });
  assert.deepEqual(e.getDevice(d.id).sources[0].channelMap, [1, -1]);
  e.removeSource(d.id, s.id);
  assert.equal(e.getDevice(d.id).sources.length, 0);
  assert.throws(() => e.addSource(d.id, { kind: 'bogus' }), /kind/);
});

test('engine: outputs and monitor', () => {
  const e = new RoutingEngine({});
  const d = e.addDevice({ name: 'D' });
  const o = e.addOutput(d.id, { device: { id: 'hw_out', name: 'Speakers' }, volume: 0.8 });
  e.updateOutput(d.id, o.id, { volume: 0.1, muted: true });
  assert.equal(e.getDevice(d.id).outputs[0].muted, true);
  e.removeOutput(d.id, o.id);
  assert.equal(e.getDevice(d.id).outputs.length, 0);
  const m = e.setMonitor(d.id, { deviceId: 'hw_out', volume: 0.5, muted: true });
  assert.deepEqual(m, { deviceId: 'hw_out', volume: 0.5, muted: true });
  e.setMonitor(d.id, { deviceId: null });
  assert.equal(e.getDevice(d.id).monitor.deviceId, null);
});

/* ---------------- engine: audio path ---------------- */

test('engine: tone injection flows to device bus, output bus and monitor', () => {
  const e = new RoutingEngine({});
  const d = e.addDevice({ name: 'Live', channels: 2 });
  e.addSource(d.id, { kind: 'input', device: { id: 'hw_mic', name: 'Mic' } });
  e.addOutput(d.id, { device: { id: 'hw_spk', name: 'Speakers' }, volume: 1 });
  e.setMonitor(d.id, { deviceId: 'hw_spk', volume: 1 });
  e.tone(d.id, { freq: 1000, ms: 200, amp: 0.8 });
  e.processNow();
  const tap = e.tap(d.id);
  assert.ok(tap.frames > 0);
  const expectedRms = analyze(tone({ freq: 1000, ms: 200, channels: 2, amp: 0.8 })).overall;
  assert.ok(Math.abs(tap.deviceBus.overall - expectedRms) < 1e-4, `device bus rms ${tap.deviceBus.overall} ~= ${expectedRms}`);
  assert.ok(Math.abs(tap.outputBus.overall - expectedRms) < 1e-4);
  assert.ok(tap.outputs[0].rms > 0.1);
  assert.ok(tap.monitor.rms > 0.1);
  const levels = e.levelsSnapshot();
  assert.ok(levels[d.id].device > 0.1);
  assert.ok(levels[d.id].sources[Object.keys(levels[d.id].sources)[0]] > 0.1);
});

test('engine: passThru=false keeps device bus hot but output bus silent', () => {
  const e = new RoutingEngine({});
  const d = e.addDevice({ name: 'Rec Only' });
  const s = e.addSource(d.id, { kind: 'input', device: { id: 'hw_mic', name: 'Mic' }, passThru: false });
  e.tone(d.id, { sourceId: s.id, ms: 100 });
  e.processNow();
  const tap = e.tap(d.id);
  assert.ok(tap.deviceBus.overall > 0.1);
  assert.equal(tap.outputBus.overall, 0);
  assert.equal(tap.monitor.rms, 0); // no monitor device set anyway
});

test('engine: per-output volume scales the output level', () => {
  const e = new RoutingEngine({});
  const d = e.addDevice({ name: 'Vol' });
  e.addSource(d.id, { kind: 'input', device: { id: 'hw_mic', name: 'Mic' } });
  e.addOutput(d.id, { device: { id: 'hw_a', name: 'A' }, volume: 1 });
  e.addOutput(d.id, { device: { id: 'hw_b', name: 'B' }, volume: 0.25 });
  e.tone(d.id, { ms: 100 });
  e.processNow();
  const tap = e.tap(d.id);
  const [a, b] = tap.outputs;
  assert.ok(Math.abs(a.rms * 0.25 - b.rms) < 1e-4);
  e.updateOutput(d.id, '2', { muted: true });
  e.processNow();
  assert.equal(e.tap(d.id).outputs[1].rms, 0);
});

test('engine: nested virtual devices mix downstream; cycles rejected', () => {
  const e = new RoutingEngine({});
  const upstream = e.addDevice({ name: 'Up', channels: 2 });
  e.addSource(upstream.id, { kind: 'input', device: { id: 'hw_mic', name: 'Mic' } });
  const downstream = e.addDevice({ name: 'Down', channels: 2 });
  e.addSource(downstream.id, { kind: 'virtual-device', virtualDevice: upstream.id });
  e.tone(upstream.id, { ms: 100, amp: 0.5 });
  e.processNow();
  const tap = e.tap(downstream.id);
  assert.ok(tap.frames > 0, 'downstream sees frames from upstream device bus');
  assert.ok(tap.deviceBus.overall > 0.1);

  // A -> B, then B -> A must fail
  assert.throws(() => e.addSource(upstream.id, { kind: 'virtual-device', virtualDevice: downstream.id }), /feedback loop/);
  // self source rejected
  assert.throws(() => e.addSource(downstream.id, { kind: 'virtual-device', virtualDevice: downstream.id }), /itself/);
  // deleting upstream removes the dangling source
  e.removeDevice(upstream.id);
  assert.equal(e.getDevice(downstream.id).sources.length, 0);
});

test('engine: deleting a device cleans up state', () => {
  const e = new RoutingEngine({});
  const d = e.addDevice({ name: 'X' });
  const s = e.addSource(d.id, { kind: 'input', device: { id: 'hw_mic', name: 'Mic' } });
  e.tone(d.id, { sourceId: s.id, ms: 50 });
  e.processNow();
  e.removeDevice(d.id);
  assert.equal(e.taps.size, 0);
  assert.equal(e.levelsSnapshot()[d.id], undefined);
  assert.equal(e.pending.size, 0);
});

/* ---------------- persistence ---------------- */

test('engine: devices persist across restart', async () => {
  const home = tempHome();
  {
    const e = new RoutingEngine({ home });
    const d = e.addDevice({ name: 'Persistent', channels: 6 });
    e.addSource(d.id, { kind: 'application', app: 'Music', volume: 0.4 });
    e.addOutput(d.id, { device: { id: 'hw_out', name: 'Speakers' } });
    e.setMonitor(d.id, { deviceId: 'hw_out' });
    e.updateDevice(d.id, { enabled: false });
    e.flushSync();
    e.stop();
  }
  {
    const e = new RoutingEngine({ home });
    const d = e.resolveDevice('Persistent');
    assert.ok(d, 'device survived restart');
    assert.equal(d.channels, 6);
    assert.equal(d.enabled, false);
    assert.equal(d.sources[0].ref.name, 'Music');
    assert.equal(d.sources[0].volume, 0.4);
    assert.equal(d.outputs[0].ref.id, 'hw_out');
    assert.equal(d.monitor.deviceId, 'hw_out');
  }
  rmSync(home, { recursive: true, force: true });
});

test('engine: mutation events emitted', () => {
  const e = new RoutingEngine({});
  let events = 0;
  e.on('devices', () => events++);
  e.addDevice({ name: 'E' });
  assert.ok(events >= 1);
});
