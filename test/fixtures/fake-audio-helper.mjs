#!/usr/bin/env node
/* Stub CoreAudio helper for hermetic tests.
 *   list                        -> fixture device JSON
 *   default [id]                -> get/set fake system default output (file-backed)
 *   capture <id> <ch> <rate>    -> streams a 440Hz sine as f32le on stdout
 *   tap <pid> <ch> <rate>       -> same sine stream (per-app tap emulation)
 *   play <id> <ch> <rate>       -> consumes stdin, appends byte count to $FAKE_PLAY_LOG
 */
import { appendFileSync, readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname as pdirname } from 'node:path';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const mode = args[0];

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

async function runFakeCore() {
  const readline = await import('node:readline');
  const rl = readline.createInterface({ input: process.stdin });
  const sources = new Map(); // key -> params
  const outputs = new Map(); // key -> params
  const records = new Map(); // key -> {file, channels, startedAt}
  let graph = { devices: [] };
  const devices = [
    { id: 50, name: 'Fake Mic', inputs: 2, outputs: 0 },
    { id: 51, name: 'Fake Speakers', inputs: 0, outputs: 2 },
    { id: 52, name: 'BlackHole Fake', inputs: 2, outputs: 2 },
  ];
  const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
  const respond = (id, result, error) => error ? emit({ id, ok: false, error }) : emit({ id, ok: true, result });

  // meters: any graphed live source reads 0.35 rms
  setInterval(() => {
    const srcs = {};
    const devs = {};
    for (const d of graph.devices) {
      let any = false;
      for (const s of d.sources) {
        if (s.muted || !sources.has(s.source)) continue;
        srcs[s.source] = 0.35;
        any = true;
      }
      devs[d.key] = { device: any ? 0.35 : 0, output: any && d.sources.some((s) => s.passthru && !s.muted && sources.has(s.source)) ? 0.35 : 0 };
    }
    emit({ event: 'meters', data: { sources: srcs, devices: devs } });
  }, 100).unref();

  rl.on('line', (line) => {
    let req;
    try { req = JSON.parse(line); } catch { return; }
    const { id, method } = req;
    const params = req.params || {};
    switch (method) {
      case 'core.hello':
        respond(id, { pid: process.pid, version: 2, rate: 48000, devices });
        break;
      case 'tap.start':
      case 'capture.start':
        sources.set(params.key, params);
        emit({ event: 'log', data: { msg: `${method} ${params.key}` } });
        respond(id, { key: params.key });
        break;
      case 'tone.start':
        sources.set(params.key, params);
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
        respond(id, { devices: graph.devices.length });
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
  if (mode === 'list') {
    process.stdout.write(
      JSON.stringify([
        { id: 50, name: 'Fake Mic', inputs: 2, outputs: 0, defaultInput: true, defaultOutput: false },
        { id: 51, name: 'Fake Speakers', inputs: 0, outputs: 2, defaultInput: false, defaultOutput: true },
        { id: 52, name: 'BlackHole Fake', inputs: 2, outputs: 2, defaultInput: false, defaultOutput: false },
      ])
    );
    return;
  }

  if (mode === 'default') {
    const file = join(tmpdir(), 'ww-fake-default-output');
    if (args[1]) {
      writeFileSync(file, args[1]);
      console.log(`default output set to ${args[1]}`);
    } else {
      const cur = existsSync(file) ? readFileSync(file, 'utf8').trim() : '51';
      console.log(`default output = ${cur}`);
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
