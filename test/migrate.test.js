import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RoutingEngine } from '../src/core/engine.js';
import { migrateDevice, migrateProfileV2, migrateConfigFile, detectConfigVersion } from '../src/core/legacy-migrate.js';

/* v1/v2 → v3 一次性迁移（迁移链已从运行时移除，常驻在 legacy-migrate.js 仅工具可达）：
 * 迁移语义（v1 channelMap/monitor、v2 virtual/capture 拆分）+ 工具往返 + 引擎拒绝旧格式。 */

function tempHome() {
  return mkdtempSync(join(tmpdir(), 'wavway-mig-'));
}

const V1_CONFIG = {
  version: 1,
  devices: [
    {
      id: 'vd_legacy', name: 'Legacy Mix', channels: 2, enabled: true,
      sources: [
        { id: 'src_mic', kind: 'input', ref: { id: 'hw_mic', name: 'Mic' }, channels: 2, volume: 0.5, muted: false, mono: false, channelMap: [1, -1] },
        { id: 'src_app', kind: 'application', ref: { id: 'app:Music', name: 'Music', muteOriginal: true }, channels: 2, volume: 1, muted: false, mono: false },
        { id: 'src_vd', kind: 'virtual-device', ref: { id: 'vd_x', name: 'Other' }, channels: 2, volume: 1, muted: false, mono: false },
      ],
      outputs: [{ id: 'out_1', ref: { id: 'hw_spk', name: 'Speakers' }, volume: 0.8, muted: false }],
      monitor: { deviceId: 'hw_hp', volume: 0.6, muted: false },
    },
  ],
  meta: { systemAudioActive: false },
};

const V2_CONFIG = {
  version: 2,
  profiles: [
    { id: 'prf_a', name: 'A', enabled: false, nodes: [], edges: [], createdAt: 1, updatedAt: 1 },
    { id: 'prf_b', name: 'B', enabled: true, nodes: [], edges: [], createdAt: 1, updatedAt: 1 },
  ],
  meta: {},
};

test('migrate: v1 device（channelMap/monitor）→ v3 profile 图（mixer 单输出）', () => {
  const p = migrateDevice(V1_CONFIG.devices[0]);
  assert.equal(p.id, 'vd_legacy', 'profile id 保持稳定');
  const mixers = p.nodes.filter((n) => n.kind === 'mixer');
  assert.equal(mixers.length, 1);
  assert.equal(mixers[0].channels, 1, '迁移后 mixer 单输出端口');
  assert.equal(p.nodes.filter((n) => n.kind === 'input').length, 1);
  const apps = p.nodes.filter((n) => n.kind === 'application');
  assert.equal(apps.length, 1);
  assert.equal(apps[0].ref.muteOriginal, true);
  assert.equal(p.nodes.filter((n) => n.kind === 'device').length, 2, '输出 + 监听各一个输出节点');
  const micEdges = p.edges.filter((e) => e.from.node === p.nodes.find((n) => n.kind === 'input').id);
  assert.equal(micEdges.length, 1); // channelMap [1,-1]: ch0 → mixer in1，ch1 断开
  assert.equal(micEdges[0].to.ch, 1);
});

test('migrate: v2 → v3（virtual→device、双向 capture 拆分、mixer 单输出）', () => {
  const v2 = {
    id: 'prf_x', name: 'V2', enabled: true, createdAt: 1, updatedAt: 2,
    nodes: [
      { id: 'nd_app', type: 'source', kind: 'application', ref: { id: 'app:Music', name: 'Music' }, channels: 2, inChannels: 2, params: { volume: 1, muted: false } },
      { id: 'nd_virt', type: 'processor', kind: 'virtual', ref: { id: 'hw_blackhole_out', name: 'BH (Output)' }, channels: 2, inChannels: 2, params: { volume: 1, muted: false, name: 'Loop' } },
      { id: 'nd_dev', type: 'output', kind: 'device', ref: { id: 'hw_blackhole_out', name: 'BH (Output)' }, channels: 2, inChannels: 0, params: { volume: 1, muted: false, capture: true, captureChannels: 2, captureRef: { id: 'hw_blackhole_in', name: 'BH (Input)' } } },
      { id: 'nd_mix', type: 'processor', kind: 'mixer', ref: null, channels: 2, inChannels: 2, params: { volume: 1, muted: false, name: 'M' } },
    ],
    edges: [
      { id: 'ed_1', from: { node: 'nd_app', ch: 0 }, to: { node: 'nd_virt', ch: 0 } },
      { id: 'ed_2', from: { node: 'nd_dev', ch: 0 }, to: { node: 'nd_mix', ch: 0 } },
      { id: 'ed_3', from: { node: 'nd_mix', ch: 1 }, to: { node: 'nd_dev', ch: 0 } },
    ],
  };
  const p = migrateProfileV2(JSON.parse(JSON.stringify(v2)));
  assert.equal(p.nodes.filter((n) => n.kind === 'virtual').length, 0);
  assert.equal(p.nodes.filter((n) => n.kind === 'device').length, 2, 'virtual→device + 原 device 播放侧');
  const capIn = p.nodes.find((n) => n.kind === 'input');
  assert.ok(capIn && capIn.ref.id === 'hw_blackhole_in', '双向设备拆出采集 input 节点');
  const mix = p.nodes.find((n) => n.kind === 'mixer');
  assert.equal(mix.channels, 1);
  assert.deepEqual(mix.params.inputGains, [1, 1]);
  const rewired = p.edges.find((e) => e.from.node === capIn.id);
  assert.ok(rewired && rewired.to.node === 'nd_mix');
  assert.ok(!p.edges.some((e) => e.from.node === 'nd_mix' && e.from.ch === 1));
});

test('工具：v1 config.json → migrate-config 写回 v3 → 引擎可加载', () => {
  const home = tempHome();
  writeFileSync(join(home, 'config.json'), JSON.stringify(V1_CONFIG));
  // 引擎拒绝旧格式（迁移链已移出运行时）
  assert.throws(() => new RoutingEngine({ home }), /migrate-config/);
  const res = migrateConfigFile(home);
  assert.equal(res.status, 'migrated');
  assert.equal(res.from, 'v1');
  assert.equal(res.profiles, 1);
  const saved = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
  assert.equal(saved.version, 3);
  // 升级后引擎正常加载
  const e = new RoutingEngine({ home });
  assert.ok(e.resolveProfile('Legacy Mix'), 'v1 设备迁移为 profile 并可加载');
  assert.equal(e.snapshot().version, 3);
  e.stop();
  rmSync(home, { recursive: true, force: true });
});

test('工具：v2 config（enabled 字段）→ 首个 enabled 成为生效 Profile；dry-run 不写回', () => {
  const home = tempHome();
  writeFileSync(join(home, 'config.json'), JSON.stringify(V2_CONFIG));
  assert.throws(() => new RoutingEngine({ home }), /migrate-config/);
  const dry = migrateConfigFile(home, { dryRun: true });
  assert.equal(dry.status, 'migrated');
  assert.equal(dry.activeProfileId, 'prf_b');
  const untouched = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
  assert.equal(untouched.version, 2, 'dry-run 未写回');
  migrateConfigFile(home);
  const e = new RoutingEngine({ home });
  assert.equal(e.activeProfileId, 'prf_b', '首个 enabled 迁移为 activeProfileId');
  e.stop();
  rmSync(home, { recursive: true, force: true });
});

test('工具：已是当前版本 / 空目录 → 无需迁移（不误伤）', () => {
  const home = tempHome();
  assert.equal(migrateConfigFile(home).status, 'empty', '无 config.json → empty');
  const e = new RoutingEngine({ home }); // 空目录引擎正常启动（全新安装路径）
  const p = e.addProfile({ name: 'Fresh', active: true });
  e.addNode(p.id, { kind: 'mixer' });
  e.flushSync();
  e.stop();
  assert.equal(migrateConfigFile(home).status, 'current', 'v3 → current，不重写');
  assert.equal(detectConfigVersion({ version: 3, profiles: [] }), 'v3');
  assert.equal(detectConfigVersion({ version: 1, devices: [1] }), 'v1');
  assert.equal(detectConfigVersion({ version: 2, profiles: [{}] }), 'v2');
  rmSync(home, { recursive: true, force: true });
});
