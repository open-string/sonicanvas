import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/api/server.js';

const exec = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const BIN = join(HERE, '..', 'bin', 'sonicanvas.js');
const HELPER = [process.execPath, join(HERE, 'fixtures', 'fake-audio-helper.mjs')];

let server;
let home;
let env;
let base;

before(async () => {
  home = mkdtempSync(join(tmpdir(), 'sonicanvas-cli-'));
  const wrapper = join(home, 'fake-helper.sh');
  writeFileSync(wrapper, `#!/bin/sh\nexec ${process.execPath} ${join(HERE, 'fixtures', 'fake-audio-helper.mjs')} "$@"\n`, { mode: 0o755 });
  process.env.SONICANVAS_AUDIO_HELPER = wrapper;
  ({ server, url: base } = await startServer({ port: 0, home, webRoot: join(home, 'noweb'), helperCmd: HELPER, autolife: false }));
  env = { ...process.env, SONICANVAS_URL: base, NO_COLOR: '1' };
});

after(async () => {
  server.closeAllConnections?.();
  await server.shutdown();
  rmSync(home, { recursive: true, force: true });
});

async function cli(args, { expectOk = true } = {}) {
  const { stdout, stderr } = await exec('node', [BIN, ...args], { env });
  if (expectOk && stderr.trim()) throw new Error(`unexpected stderr: ${stderr}\nstdout: ${stdout}`);
  return { stdout, stderr };
}

async function cliFails(args) {
  const res = await exec('node', [BIN, ...args], { env }).catch((e) => e);
  assert.notEqual(res.code, 0, `expected failure: ${args.join(' ')}\nstdout: ${res.stdout}`);
  return res;
}

test('help lists all command groups', async () => {
  const { stdout } = await cli(['help']);
  for (const kw of ['serve', 'status', 'profile', 'node', 'connect', 'disconnect', 'physical', 'debug', 'doctor', 'dsp-test']) {
    assert.ok(stdout.includes(kw), `help mentions ${kw}`);
  }
  assert.equal((await cli([])).stdout, stdout);
});

test('status reports daemon + profiles', async () => {
  const { stdout } = await cli(['status']);
  assert.match(stdout, /daemon: .*ok/);
  assert.match(stdout, /profiles: \d+/);
  const json = JSON.parse((await cli(['status', '--json'])).stdout);
  assert.equal(json.ok, true);
  assert.ok(Array.isArray(json.profiles));
});

test('profile lifecycle: create -> list -> info -> rename -> on/off -> rm', async () => {
  const created = await cli(['profile', 'create', 'CLI Mix']);
  assert.match(created.stdout, /created CLI Mix/);

  const listed = await cli(['profile', 'list']);
  assert.match(listed.stdout, /CLI Mix/);

  const info = await cli(['profile', 'info', 'CLI Mix']);
  assert.match(info.stdout, /CLI Mix/);
  assert.match(info.stdout, /no nodes/);

  await cli(['profile', 'rename', 'CLI Mix', 'Studio Mix']);
  assert.match((await cli(['profile', 'info', 'Studio Mix'])).stdout, /Studio Mix/);

  const on = await cli(['profile', 'on', 'Studio Mix']);
  assert.match(on.stdout, /生效中/);
  const jsonOn = JSON.parse((await cli(['status', '--json'])).stdout);
  assert.equal(jsonOn.activeProfileId, jsonOn.profiles.find((p) => p.name === 'Studio Mix').id, '全局唯一生效');
  const off = await cli(['profile', 'off', 'Studio Mix']);
  assert.match(off.stdout, /停止生效/);
  assert.equal(JSON.parse((await cli(['status', '--json'])).stdout).activeProfileId, null);

  const dry = await cli(['profile', 'rm', 'Studio Mix']);
  assert.match(dry.stdout, /pass -y to confirm/);
  await cli(['profile', 'rm', 'Studio Mix', '-y']);
  const after = JSON.parse((await cli(['profile', 'list', '--json'])).stdout);
  assert.ok(!after.some((p) => p.name === 'Studio Mix'));
});

test('node add（input/app/mixer/filter/recorder/output）+ set + rm', async () => {
  const p = JSON.parse((await cli(['profile', 'create', 'Src CLI', '--json'])).stdout);
  const phys = JSON.parse((await cli(['physical', '--json'])).stdout);

  await cli(['node', 'add', p.id, '--input', phys.inputs[0].id]);
  await cli(['node', 'add', p.id, '--app', 'Music', '--volume', '0.4']);
  await cli(['node', 'add', p.id, '--mixer', '--name', 'Bus']);
  await cli(['node', 'add', p.id, '--filter', '--type', 'lowpass', '--freq', '800']);
  await cli(['node', 'add', p.id, '--recorder']);
  await cli(['node', 'add', p.id, '--to', phys.outputs[0].id, '--volume', '0.6']);

  const nodes = JSON.parse((await cli(['node', 'list', p.id, '--json'])).stdout);
  assert.equal(nodes.length, 6);
  assert.equal(nodes[0].kind, 'input');
  assert.equal(nodes[1].ref.name, 'Music');
  assert.equal(nodes[1].params.volume, 0.4);
  assert.equal(nodes[3].params.filterType, 'lowpass');
  assert.equal(nodes[5].kind, 'device');
  assert.equal(nodes[5].params.volume, 0.6);

  const listed = await cli(['node', 'list', p.id]);
  assert.match(listed.stdout, /Music/);
  assert.match(listed.stdout, /lowpass|filter/);

  await cli(['node', 'set', p.id, '2', '--volume', '0.25', '--mute']);
  const patched = JSON.parse((await cli(['node', 'list', p.id, '--json'])).stdout);
  assert.equal(patched[1].params.volume, 0.25);
  assert.equal(patched[1].params.muted, true);

  await cli(['node', 'rm', p.id, '4']);
  const afterRm = JSON.parse((await cli(['node', 'list', p.id, '--json'])).stdout);
  assert.equal(afterRm.length, 5);
  await cli(['profile', 'rm', p.id, '-y']);
});

test('connect/disconnect：声道级与自动对齐（mixer 扇出单输出端口）', async () => {
  const p = JSON.parse((await cli(['profile', 'create', 'Conn CLI', '--json'])).stdout);
  const phys = JSON.parse((await cli(['physical', '--json'])).stdout);
  const src = JSON.parse((await cli(['node', 'add', p.id, '--input', phys.inputs[0].id, '--json'])).stdout);
  const mix = JSON.parse((await cli(['node', 'add', p.id, '--mixer', '--json'])).stdout);
  const out = JSON.parse((await cli(['node', 'add', p.id, '--to', phys.outputs[0].id, '--json'])).stdout);

  const auto = await cli(['connect', p.id, src.id, mix.id]);
  assert.match(auto.stdout, /2 edge/);

  // mixer 唯一输出端口（:0）；自动对齐时扇出到目标全部输入端口
  const ch = await cli(['connect', p.id, mix.id, out.id]);
  assert.match(ch.stdout, /2 edge/, 'mixer ch0 → 输出设备两路输入');

  const info0 = JSON.parse((await cli(['profile', 'info', p.id, '--json'])).stdout);
  assert.ok(info0.edges.every((e) => e.from.node !== mix.id || e.from.ch === 0), 'mixer 出边全部来自 ch0');

  const explicit = await cli(['connect', p.id, `${mix.id}:0`, `${out.id}:0`]).catch((e) => e);
  assert.ok(explicit.code !== 0 || /已存在/.test(explicit.stderr), '重复连线被拒');

  // 成环被拒（输出 → 混音器会构成环路，同时输出无输出端口）
  await cliFails(['connect', p.id, out.id, mix.id]);

  const disc = await cli(['disconnect', p.id, src.id, mix.id]);
  assert.match(disc.stdout, /2 edge/);
  let info = JSON.parse((await cli(['profile', 'info', p.id, '--json'])).stdout);
  assert.equal(info.edges.length, 2);

  await cli(['disconnect', p.id, mix.id, out.id]);
  info = JSON.parse((await cli(['profile', 'info', p.id, '--json'])).stdout);
  assert.equal(info.edges.length, 0);
  await cli(['profile', 'rm', p.id, '-y']);
});

test('physical and apps listing', async () => {
  const { stdout } = await cli(['physical']);
  assert.match(stdout, /inputs:/);
  assert.match(stdout, /outputs:/);
  const apps = (await cli(['apps'])).stdout.trim().split('\n');
  assert.ok(apps.length > 0);
});

test('tone + tap 端到端（经 fake 音频核；需生效中）', async () => {
  const p = JSON.parse((await cli(['profile', 'create', 'Tap CLI', '--json'])).stdout);
  const phys = JSON.parse((await cli(['physical', '--json'])).stdout);
  const src = JSON.parse((await cli(['node', 'add', p.id, '--input', phys.inputs[0].id, '--json'])).stdout);
  const out = JSON.parse((await cli(['node', 'add', p.id, '--to', phys.outputs[0].id, '--json'])).stdout);
  await cli(['connect', p.id, src.id, out.id]);
  await cli(['profile', 'on', p.id]);

  const tone = await cli(['debug', 'tone', p.id, '--freq', '1000', '--ms', '400']);
  assert.match(tone.stdout, /tone 1000Hz \/ 400ms/);

  await new Promise((r) => setTimeout(r, 500));
  const tap = JSON.parse((await cli(['debug', 'tap', p.id, '--json'])).stdout);
  assert.ok(tap.nodes[src.id].out > 0.05, '源电平 > 0');
  assert.ok(tap.nodes[out.id].in > 0.05, '输出节点输入电平 > 0');

  const human = await cli(['debug', 'tap', p.id]);
  assert.match(human.stdout, /out=/);
  await cli(['profile', 'rm', p.id, '-y']);
});

test('record：recorder 节点录制并保存 WAV（需生效中）', async () => {
  const p = JSON.parse((await cli(['profile', 'create', 'Rec CLI', '--json'])).stdout);
  const phys = JSON.parse((await cli(['physical', '--json'])).stdout);
  const src = JSON.parse((await cli(['node', 'add', p.id, '--input', phys.inputs[0].id, '--json'])).stdout);
  const rec = JSON.parse((await cli(['node', 'add', p.id, '--recorder', '--json'])).stdout);
  await cli(['connect', p.id, src.id, rec.id]);
  await cli(['profile', 'on', p.id]);
  const res = await cli(['debug', 'record', p.id, rec.id, '--ms', '700', '-o', 'cli-rec.wav']);
  assert.match(res.stdout, /saved .*cli-rec\.wav/);
  await cli(['profile', 'rm', p.id, '-y']);
});

test('doctor passes all end-to-end checks', async () => {
  const { stdout } = await cli(['doctor']);
  assert.match(stdout, /ALL CHECKS PASSED/);
  assert.ok(!stdout.includes('✖'), stdout);
});

test('errors: unknown profile, bad flags, unreachable daemon, unknown command', async () => {
  const e1 = await cliFails(['profile', 'info', 'nope']);
  assert.match(e1.stderr, /not found/);

  const e2 = await cliFails(['node', 'add', 'nope', '--app', 'X']);
  assert.match(e2.stderr, /not found/);

  const e3 = await cliFails(['connect', 'nope', 'a', 'b']);
  assert.match(e3.stderr, /not found/);

  const e4 = await cliFails(['bogus-command']);
  assert.match(e4.stderr, /unknown command/);

  const e5 = await cliFails(['device', 'list']); // v1 命令组提示已移除：同 unknown command
  assert.match(e5.stderr, /unknown command/);

  const e6 = await exec('node', [BIN, 'status'], { env: { ...env, SONICANVAS_URL: 'http://127.0.0.1:1' } }).catch((e) => e);
  assert.notEqual(e6.code, 0);
  assert.match(e6.stderr, /sonicanvas serve/);
});

test('graph 输出音频流拓扑图（profile 图 + 系统实时归因）', async () => {
  const p = await api2(['profile', 'create', 'GraphView', '--json']);
  const { stdout } = await cli(['graph']);
  assert.ok(stdout.includes('GraphView'), '含 profile 段');
  assert.ok(stdout.includes('系统实时'), '含系统实时段');
  assert.match(stdout, /FakeCall \(pid 4243\) 录音 ← Fake Mic · 2ch @ 48000Hz/, '录音来源归因行');
  assert.match(stdout, /FakeMusic \(pid 4242\) 播放 → Fake Speakers/, '播放去向行');
  const json = JSON.parse((await cli(['graph', '--json'])).stdout);
  assert.ok(Array.isArray(json.profiles) && json.profiles.length >= 1);
  assert.ok(json.apps.some((a) => a.name === 'FakeCall' && a.recording));
  const scoped = await cli(['graph', 'GraphView']);
  assert.ok(scoped.stdout.includes('GraphView') && !scoped.stdout.includes('HW Pass'));
  await cli(['profile', 'rm', 'GraphView', '-y']);
});

async function api2(args) {
  const { stdout } = await cli(args);
  return stdout ? JSON.parse(stdout) : null;
}
