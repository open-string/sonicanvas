import { createServer as httpCreateServer } from 'node:http';
import { readFile, stat, mkdir } from 'node:fs/promises';
import { join, extname, normalize, dirname } from 'node:path';
import { writeWav } from '../core/wav.js';
import { RoutingEngine } from '../core/engine.js';
import { HardwareLoop, defaultHelperCmd } from '../core/hardware.js';
import { AudioCore } from '../core/audiocore.js';
import { listPhysical, listApps } from '../core/physical.js';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
};

const ROUTES = [
  ['GET', /^\/api\/health$/, (c) => ok({ ok: true, app: 'wavway', version: 1, devices: c.engine.devices.size })],
  ['GET', /^\/api\/devices$/, (c) => ok(c.engine.snapshot().devices)],
  ['POST', /^\/api\/devices$/, (c) => ok(c.engine.addDevice(c.body), 201)],
  ['GET', /^\/api\/devices\/([^/]+)$/, (c) => ok(c.device())],
  ['PATCH', /^\/api\/devices\/([^/]+)$/, (c) => ok(c.engine.updateDevice(c.params[0], c.body))],
  ['DELETE', /^\/api\/devices\/([^/]+)$/, (c) => ok(c.engine.removeDevice(c.params[0]))],
  ['POST', /^\/api\/devices\/([^/]+)\/sources$/, (c) => ok(c.engine.addSource(c.params[0], c.body), 201)],
  ['PATCH', /^\/api\/devices\/([^/]+)\/sources\/([^/]+)$/, (c) => ok(c.engine.updateSource(c.params[0], c.params[1], c.body))],
  ['DELETE', /^\/api\/devices\/([^/]+)\/sources\/([^/]+)$/, (c) => ok(c.engine.removeSource(c.params[0], c.params[1]))],
  ['POST', /^\/api\/devices\/([^/]+)\/outputs$/, (c) => ok(c.engine.addOutput(c.params[0], c.body), 201)],
  ['PATCH', /^\/api\/devices\/([^/]+)\/outputs\/([^/]+)$/, (c) => ok(c.engine.updateOutput(c.params[0], c.params[1], c.body))],
  ['DELETE', /^\/api\/devices\/([^/]+)\/outputs\/([^/]+)$/, (c) => ok(c.engine.removeOutput(c.params[0], c.params[1]))],
  ['PUT', /^\/api\/devices\/([^/]+)\/monitor$/, (c) => ok(c.engine.setMonitor(c.params[0], c.body))],
  ['GET', /^\/api\/physical$/, async (c) => ok(await listPhysical({ refresh: c.query.refresh === '1' }))],
  ['GET', /^\/api\/apps$/, async (c) => ok(await listApps())],
  ['POST', /^\/api\/audio\/tone$/, async (c) => {
    const { deviceId, sourceId, freq = 440, ms = 1000, amp = 0.9 } = c.body || {};
    if (!deviceId) throw new Error('deviceId is required');
    if (c.hardware?.tone) return ok(await c.hardware.tone(deviceId, { freq, ms, amp }));
    return ok(c.engine.tone(deviceId, { sourceId, freq, ms, amp }));
  }],
  ['GET', /^\/api\/audio\/tap\/([^/]+)$/, (c) => {
    if (c.hardware?.mode === 'core') {
      const d = c.engine.resolveDevice(c.params[0]);
      if (!d) throw new Error(`device not found: ${c.params[0]}`);
      const lv = c.engine.levels?.[d.id] || { sources: {} };
      const overall = lv.device || 0;
      const outOverall = lv.output || 0;
      const ch = Array.from({ length: d.channels }, () => overall);
      return ok({
        deviceId: d.id,
        frames: overall > 0 ? 4800 : 0,
        channels: d.channels,
        deviceBus: { rms: ch, peak: ch, overall, data: [] },
        outputBus: { rms: ch, peak: ch, overall: outOverall, data: [] },
        outputs: d.outputs.map((o) => ({ id: o.id, ref: o.ref, muted: o.muted, volume: o.volume, rms: o.muted ? 0 : outOverall * o.volume })),
        monitor: {
          deviceId: d.monitor.deviceId,
          muted: d.monitor.muted,
          volume: d.monitor.volume,
          rms: d.monitor.deviceId && !d.monitor.muted ? outOverall * d.monitor.volume : 0,
        },
        mode: 'core',
      });
    }
    return ok(c.engine.tap(c.params[0]));
  }],
  ['GET', /^\/api\/hardware$/, (c) => ok(c.hardware ? c.hardware.status() : { available: false, started: false })],
  ['GET', /^\/api\/system-audio$/, async (c) => ok(await systemAudioStatus(c.engine, c.hardware))],
  ['POST', /^\/api\/system-audio$/, async (c) => {
    const { action = 'on', deviceId } = c.body || {};
    if (!c.hardware || !c.hardware.available) throw new Error('hardware helper unavailable');
    if (action === 'on') {
      const loopback = c.hardware.findLoopbackDevice();
      if (!loopback) throw new Error('未找到虚拟环回设备（请安装 BlackHole: brew install blackhole-2ch）');
      const prev = await c.hardware.getSystemDefaultOutput();
      if (!c.engine.meta.systemAudioPrev && prev && prev.id !== loopback.id) {
        c.engine.meta.systemAudioPrev = prev;
      }
      const okSet = await c.hardware.setSystemDefaultOutput(loopback.id);
      c.engine.meta.systemAudioActive = true;
      c.engine.meta.systemAudioLoopback = { id: loopback.id, name: loopback.name };
      c.engine._changed();
      let wired = null;
      if (deviceId) {
        const device = c.engine.resolveDevice(deviceId);
        if (!device) throw new Error(`device not found: ${deviceId}`);
        const slugIn = 'hw_' + loopback.name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') + '_in';
        const slugOut = 'hw_' + loopback.name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') + '_out';
        if (!device.sources.some((x) => x.kind === 'input' && x.ref.id === slugIn)) {
          c.engine.addSource(device.id, { kind: 'input', device: { id: slugIn, name: `${loopback.name} (Input)` } });
        }
        const prevOut = c.engine.meta.systemAudioPrev;
        if (prevOut && !device.outputs.some((o) => o.ref.id === `hw_${prevOut.name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')}_out`)) {
          const outSlug = 'hw_' + prevOut.name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') + '_out';
          c.engine.addOutput(device.id, { device: { id: outSlug, name: `${prevOut.name} (Output)` } });
        }
        wired = { deviceId: device.id, source: slugIn, output: prevOut ? prevOut.name : null };
      }
      return ok({ active: okSet, loopback: { id: loopback.id, name: loopback.name }, previousOutput: c.engine.meta.systemAudioPrev, wired });
    }
    if (action === 'off') {
      const prev = c.engine.meta.systemAudioPrev;
      let restored = null;
      if (prev) {
        restored = await c.hardware.setSystemDefaultOutput(prev.id);
      }
      c.engine.meta.systemAudioActive = false;
      c.engine._changed();
      return ok({ active: false, restoredTo: restored ? prev : null });
    }
    throw new Error('action must be on or off');
  }],
  ['POST', /^\/api\/record\/start$/, async (c) => {
    if (c.hardware?.recordStart) {
      const r = await c.hardware.recordStart(c.body?.deviceId);
      return ok(r, 201);
    }
    return ok(c.engine.startRecording(c.body?.deviceId), 201);
  }],
  ['GET', /^\/api\/record\/status$/, (c) => ok(c.hardware?.recordingStatus ? c.hardware.recordingStatus() : c.engine.recordingStatus())],
  ['POST', /^\/api\/record\/stop$/, async (c) => {
    if (c.hardware?.recordStop) {
      const r = await c.hardware.recordStop(c.body?.deviceId);
      if (r.wav?.file) {
        const dest = r.wav.file;
        const named = c.body?.file
          ? c.body.file.startsWith('/') ? c.body.file : join(c.homeDir, 'recordings', c.body.file.endsWith('.wav') ? c.body.file : `${c.body.file}.wav`)
          : dest;
        if (named !== dest) {
          mkdir(dirname(named), { recursive: true });
          const { copyFileSync } = await import('node:fs');
          copyFileSync(dest, named);
          r.wav.file = named;
        }
      }
      return ok(r);
    }
    const { deviceId, file } = c.body || {};
    const rec = c.engine.stopRecording(deviceId);
    let wav = null;
    if (file) {
      const out = file.startsWith('/') ? file : join(c.homeDir, 'recordings', file.endsWith('.wav') ? file : `${file}.wav`);
      mkdir(dirname(out), { recursive: true });
      wav = writeWav(out, { channels: rec.channels, rate: c.engine.blockRate, frames: rec.frames, data: rec.data });
    }
    return ok({ id: rec.id, deviceId: rec.deviceId, channels: rec.channels, frames: rec.frames, ms: rec.ms, wav });
  }],
];

export async function __systemAudioStatus(engine, hardware) {
  return systemAudioStatus(engine, hardware);
}

async function systemAudioStatus(engine, hardware) {
  if (!hardware || !hardware.available) return { supported: false, active: false };
  const loopback = hardware.findLoopbackDevice();
  const current = await hardware.getSystemDefaultOutput().catch(() => null);
  return {
    supported: !!loopback,
    active: !!(engine.meta?.systemAudioActive && current && loopback && current.id === loopback.id),
    loopback: loopback ? { id: loopback.id, name: loopback.name } : null,
    currentDefaultOutput: current,
    previousOutput: engine.meta?.systemAudioPrev || null,
  };
}

function ok(data, status = 200) {
  return { status, body: JSON.stringify(data) };
}

function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function fail(err, status) {
  const code = status || (/not found/.test(err.message) ? 404 : 400);
  return { status: code, body: JSON.stringify({ error: err.message }) };
}

export function createApiServer({ engine, webRoot, hardware, homeDir }) {
  const sseClients = new Set();

  engine.on('devices', (snapshot) => broadcast('devices', snapshot));
  engine.on('levels', (levels) => broadcast('levels', levels));

  function broadcast(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) res.write(payload);
  }

  const server = httpCreateServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,PUT,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }

    if (path === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(`event: hello\ndata: ${JSON.stringify({ ok: true })}\n\n`);
      sseClients.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 15000);
      req.on('close', () => {
        clearInterval(ping);
        sseClients.delete(res);
      });
      return;
    }

    if (path.startsWith('/api/')) {
      let body = null;
      if (req.method === 'POST' || req.method === 'PATCH' || req.method === 'PUT') {
        const chunks = [];
        let size = 0;
        try {
          for await (const chunk of req) {
            size += chunk.length;
            if (size > 10 * 1024 * 1024) throw new Error('body too large');
            chunks.push(chunk);
          }
          body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null') : null;
        } catch (err) {
          respond(res, fail(new Error(`invalid JSON body: ${err.message}`)));
          return;
        }
      }
      const ctx = {
        engine,
        body,
        hardware,
        homeDir,
        query: url.searchParams,
        params: null,
        device() {
          const key = safeDecode(this.params[0]);
          const d = engine.resolveDevice(key);
          if (!d) throw new Error(`device not found: ${key}`);
          return d;
        },
      };
      for (const [method, re, handler] of ROUTES) {
        const m = path.match(re);
        if (m && req.method === method) {
          ctx.params = m.slice(1).map(safeDecode);
          try {
            const result = await handler(ctx);
            respond(res, result);
          } catch (err) {
            respond(res, fail(err));
          }
          return;
        }
      }
      respond(res, fail(new Error(`no route: ${req.method} ${path}`), 404));
      return;
    }

    // static GUI
    try {
      const rel = path === '/' ? 'index.html' : normalize(path).replace(/^(\.\.[/\\])+/, '').replace(/^\/+/, '');
      const file = join(webRoot, rel);
      if (!file.startsWith(webRoot)) throw new Error('forbidden');
      const data = await readFile(file);
      res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
      res.end(data);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    }
  });

  server.engine = engine;
  server.hardware = hardware || null;
  server.shutdown = async () => {
    for (const res of sseClients) res.end();
    sseClients.clear();
    hardware?.stop();
    engine.stop();
    await new Promise((resolve) => server.close(resolve));
  };
  return server;
}

function respond(res, result) {
  res.writeHead(result.status, { 'Content-Type': 'application/json' });
  res.end(result.body);
}

/** Convenience: create engine + server bound to a port. */
export async function startServer({ port = 7788, host = '127.0.0.1', home, webRoot, useHardware = true, helperCmd }) {
  const engine = new RoutingEngine({ home });
  const root = webRoot || new URL('../../web/', import.meta.url).pathname;
  const cmd = helperCmd || defaultHelperCmd(new URL('../..', import.meta.url).pathname);
  let hardware = null;
  if (useHardware && cmd) {
    const core = new AudioCore(engine, { helperCmd: cmd, logger: (m) => console.log(`[audio-core] ${m}`) });
    try {
      const ok = await core.start();
      if (ok) hardware = core;
    } catch (err) {
      core.stop();
    }
    if (!hardware) {
      hardware = new HardwareLoop(engine, { helperCmd: cmd });
      await hardware.start();
    }
  }
  const server = createApiServer({ engine, webRoot: root, hardware, homeDir: home });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  return { server, engine, port: server.address().port, url: `http://${host}:${server.address().port}` };
}
