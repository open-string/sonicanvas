import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/api/server.js';

const exec = promisify(execFile);
const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'wavway.js');

let server;
let home;
let env;
let base;

before(async () => {
  home = mkdtempSync(join(tmpdir(), 'wavway-cli-'));
  ({ server, url: base } = await startServer({ port: 0, home, webRoot: join(home, 'noweb'), useHardware: false }));
  env = { ...process.env, WAVWAY_URL: base, NO_COLOR: '1' };
});

after(async () => {
  await server.shutdown();
  rmSync(home, { recursive: true, force: true });
});

async function cli(args, { expectOk = true } = {}) {
  const { stdout, stderr } = await exec('node', [BIN, ...args], { env });
  if (expectOk && stderr.trim()) throw new Error(`unexpected stderr: ${stderr}`);
  return { stdout, stderr };
}

async function cliFails(args) {
  const res = await exec('node', [BIN, ...args], { env }).catch((e) => e);
  assert.notEqual(res.code, 0, `expected failure: ${args.join(' ')}\nstdout: ${res.stdout}`);
  return res;
}

test('help lists all command groups', async () => {
  const { stdout } = await cli(['help']);
  for (const kw of ['serve', 'status', 'device', 'source', 'output', 'monitor', 'physical', 'tone', 'tap', 'doctor']) {
    assert.ok(stdout.includes(kw), `help mentions ${kw}`);
  }
  assert.equal((await cli([])).stdout, stdout); // no args = help
});

test('status reports daemon + devices', async () => {
  const { stdout } = await cli(['status']);
  assert.match(stdout, /daemon: .*ok/);
  assert.match(stdout, /devices: \d+/);
  const json = JSON.parse((await cli(['status', '--json'])).stdout);
  assert.equal(json.ok, true);
  assert.ok(Array.isArray(json.devices));
});

test('device lifecycle: create -> list -> info -> rename -> on/off -> rm', async () => {
  const created = await cli(['device', 'create', 'CLI Mix', '--channels', '4']);
  assert.match(created.stdout, /created CLI Mix \(4ch\)/);

  const listed = await cli(['device', 'list']);
  assert.match(listed.stdout, /CLI Mix/);
  assert.match(listed.stdout, new RegExp('4'));

  const info = await cli(['device', 'info', 'CLI Mix']);
  assert.match(info.stdout, /CLI Mix/);
  assert.match(info.stdout, /\[on\]/);

  const jsonInfo = JSON.parse((await cli(['device', 'info', 'CLI Mix', '--json'])).stdout);
  assert.equal(jsonInfo.channels, 4);

  await cli(['device', 'rename', 'CLI Mix', 'Studio Mix']);
  assert.match((await cli(['device', 'info', 'Studio Mix'])).stdout, /Studio Mix/);

  await cli(['device', 'off', 'Studio Mix']);
  assert.match((await cli(['device', 'info', 'Studio Mix'])).stdout, /\[off\]/);
  await cli(['device', 'on', 'Studio Mix']);
  assert.match((await cli(['device', 'info', 'Studio Mix'])).stdout, /\[on\]/);

  const dry = await cli(['device', 'rm', 'Studio Mix']);
  assert.match(dry.stdout, /pass -y to confirm/);
  await cli(['device', 'rm', 'Studio Mix', '-y']);
  const after = JSON.parse((await cli(['device', 'list', '--json'])).stdout);
  assert.ok(!after.some((d) => d.name === 'Studio Mix'));
});

test('source add/list/set/rm for input, app and virtual kinds', async () => {
  const dev = JSON.parse((await cli(['device', 'create', 'Src CLI', '--json'])).stdout);
  const other = JSON.parse((await cli(['device', 'create', 'Other CLI', '--json'])).stdout);

  const phys = JSON.parse((await cli(['physical', '--json'])).stdout);
  await cli(['source', 'add', dev.id, '--input', phys.inputs[0].id]);
  await cli(['source', 'add', dev.id, '--app', 'Music', '--volume', '0.4']);
  await cli(['source', 'add', other.id, '--virtual', dev.name]);

  const sources = JSON.parse((await cli(['source', 'list', dev.id, '--json'])).stdout);
  assert.equal(sources.length, 2);
  assert.equal(sources[0].kind, 'input');
  assert.equal(sources[1].ref.name, 'Music');
  assert.equal(sources[1].volume, 0.4);

  const listed = await cli(['source', 'list', dev.id]);
  assert.match(listed.stdout, /\binput\b/);
  assert.match(listed.stdout, /Music/);

  await cli(['source', 'set', dev.id, '1', '--volume', '0.25', '--mono', '--no-passthru', '--map', '0,1']);
  const patched = JSON.parse((await cli(['source', 'list', dev.id, '--json'])).stdout);
  assert.equal(patched[0].volume, 0.25);
  assert.equal(patched[0].mono, true);
  assert.equal(patched[0].passThru, false);
  assert.deepEqual(patched[0].channelMap, [0, 1]);

  await cli(['source', 'set', dev.id, '1', '--stereo', '--passthru', '--unmute']);
  const unmono = JSON.parse((await cli(['source', 'list', dev.id, '--json'])).stdout);
  assert.equal(unmono[0].mono, false);
  assert.equal(unmono[0].passThru, true);

  await cli(['source', 'set', dev.id, '1', '--mute']);
  assert.match((await cli(['source', 'set', dev.id, '1', '--unmute'])).stdout, /mute=off/);

  await cli(['source', 'rm', dev.id, '2']);
  const afterRm = JSON.parse((await cli(['source', 'list', dev.id, '--json'])).stdout);
  assert.equal(afterRm.length, 1);

  await cli(['device', 'rm', other.id, '-y']);
  await cli(['device', 'rm', dev.id, '-y']);
});

test('output add/list/set/rm and monitor', async () => {
  const dev = JSON.parse((await cli(['device', 'create', 'Out CLI', '--json'])).stdout);
  const phys = JSON.parse((await cli(['physical', '--json'])).stdout);
  const hw = phys.outputs[0];

  await cli(['output', 'add', dev.id, '--to', hw.id, '--volume', '0.6']);
  const outputs = JSON.parse((await cli(['output', 'list', dev.id, '--json'])).stdout);
  assert.equal(outputs.length, 1);
  assert.equal(outputs[0].volume, 0.6);

  const listed = await cli(['output', 'list', dev.id]);
  assert.ok(listed.stdout.includes(hw.name), `output list shows ${hw.name}`);

  await cli(['output', 'set', dev.id, '1', '--volume', '0.9']);
  await cli(['output', 'set', dev.id, '1', '--mute']);
  const muted = JSON.parse((await cli(['output', 'list', dev.id, '--json'])).stdout);
  assert.equal(muted[0].muted, true);
  assert.equal(muted[0].volume, 0.9);
  await cli(['output', 'set', dev.id, '1', '--unmute']);

  await cli(['monitor', dev.id, '--to', hw.id, '--volume', '0.5']);
  const mon = await cli(['monitor', dev.id]);
  assert.match(mon.stdout, /monitor: .*(hw_|out)/i);
  assert.match(mon.stdout, /50%/);

  await cli(['monitor', dev.id, '--off']);
  assert.match((await cli(['monitor', dev.id])).stdout, /monitor: off/);

  await cli(['output', 'rm', dev.id, '1']);
  assert.match((await cli(['output', 'list', dev.id])).stdout, /no outputs/);
  await cli(['device', 'rm', dev.id, '-y']);
});

test('physical and apps listing', async () => {
  const { stdout } = await cli(['physical']);
  assert.match(stdout, /inputs:/);
  assert.match(stdout, /outputs:/);
  const apps = (await cli(['apps'])).stdout.trim().split('\n');
  assert.ok(apps.length > 0);
});

test('tone + tap end-to-end via CLI', async () => {
  const dev = JSON.parse((await cli(['device', 'create', 'Tap CLI', '--json'])).stdout);
  await cli(['source', 'add', dev.id, '--app', 'Music']);
  const phys = JSON.parse((await cli(['physical', '--json'])).stdout);
  await cli(['output', 'add', dev.id, '--to', phys.outputs[0].id]);
  await cli(['monitor', dev.id, '--to', phys.outputs[0].id]);

  const tone = await cli(['tone', dev.id, '--freq', '1000', '--ms', '150']);
  assert.match(tone.stdout, /tone 1000Hz \/ 150ms/);
  assert.match(tone.stdout, /frames mixed/);

  const tap = JSON.parse((await cli(['tap', dev.id, '--json'])).stdout);
  assert.ok(tap.deviceBus.overall > 0.05);
  assert.ok(tap.outputs[0].rms > 0.05);
  assert.ok(tap.monitor.rms > 0.05);

  const human = await cli(['tap', dev.id]);
  assert.match(human.stdout, /device bus : rms=/);
  assert.match(human.stdout, /output bus : rms=/);

  await cli(['device', 'rm', dev.id, '-y']);
});

test('doctor passes all end-to-end checks', async () => {
  const { stdout } = await cli(['doctor']);
  assert.match(stdout, /ALL CHECKS PASSED/);
  assert.ok(!stdout.includes('✖'), stdout);
});

test('errors: unknown device, bad flags, unreachable daemon', async () => {
  const e1 = await cliFails(['device', 'info', 'nope']);
  assert.match(e1.stderr, /not found/);

  const e2 = await cliFails(['source', 'add', 'nope', '--app', 'X']);
  assert.match(e2.stderr, /not found/);

  const e3 = await cliFails(['source', 'set', 'nope', '1', '--volume', '1']);
  assert.match(e3.stderr, /not found/);

  const e4 = await cliFails(['device', 'create', 'x', '--channels', 'abc']);
  assert.match(e4.stderr, /channels/);

  const e5 = await cliFails(['bogus-command']);
  assert.match(e5.stderr, /unknown command/);

  const e6 = await exec('node', [BIN, 'status'], { env: { ...env, WAVWAY_URL: 'http://127.0.0.1:1' } }).catch((e) => e);
  assert.notEqual(e6.code, 0);
  assert.match(e6.stderr, /wavway serve/);
});
