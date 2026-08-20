/**
 * legacy-migrate — v1/v2 → v3 一次性迁移（离线工具，非常驻运行时）。
 *
 * 迁移链已从 model.js / engine.js 移除：运行时只加载当前版本（CONFIG_VERSION），
 * 旧格式配置在引擎构造时直接报错并指向 `wavway migrate-config`；本模块只被
 * 该 CLI 命令与迁移测试引用。升级动作 = 读 config.json → 迁移 → 原子写回。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CONFIG_VERSION,
  MAX_CHANNELS,
  createProfile,
  createNode,
  createEdge,
  pruneEdges,
} from './model.js';
import { Store } from './store.js';

/* ---------------- v1 (devices) → v3 迁移 ---------------- */

/**
 * 旧模型：device{sources(channelMap), outputs, monitor}。
 * 迁移为 profile 图：每个 source/output 变成节点，channelMap / monitor 变成声道级连线，
 * 并插入一个 mixer 节点承担原设备总线。
 */
export function migrateDevice(device) {
  const profile = createProfile({ name: device.name });
  profile.id = device.id; // 保持 id 稳定
  const D = Math.min(device.channels || 2, MAX_CHANNELS);
  const mixer = createNode({ kind: 'mixer', name: `${device.name} 总线`, inChannels: D });
  profile.nodes.push(mixer);

  for (const s of device.sources || []) {
    if (s.kind === 'virtual-device') continue; // 旧嵌套语义已由设备拆分承担
    const kind = s.kind === 'application' ? 'application' : 'input';
    const spec = {
      kind,
      channels: Math.min(s.channels || 2, MAX_CHANNELS),
      volume: s.volume,
      muted: s.muted,
      mono: s.mono,
    };
    if (kind === 'application') {
      spec.app = s.ref?.name;
      if (s.ref?.muteOriginal !== undefined) spec.muteOriginal = s.ref.muteOriginal;
    } else {
      spec.device = { id: s.ref?.id, name: s.ref?.name };
    }
    let node;
    try {
      node = createNode(spec);
    } catch {
      continue;
    }
    profile.nodes.push(node);
    const map = s.channelMap && s.channelMap.length ? s.channelMap : null;
    for (let c = 0; c < node.channels; c++) {
      const dc = map ? map[c] : c < D ? c : -1;
      if (dc >= 0 && dc < D) {
        profile.edges.push(createEdge({ from: { node: node.id, ch: c }, to: { node: mixer.id, ch: dc } }));
      }
    }
  }

  const wireOutput = (ref, params) => {
    const out = createNode({ kind: 'device', channels: D, device: ref, volume: params.volume, muted: params.muted });
    profile.nodes.push(out);
    profile.edges.push(createEdge({ from: { node: mixer.id, ch: 0 }, to: { node: out.id, ch: 0 } }));
  };
  for (const o of device.outputs || []) wireOutput({ id: o.ref?.id, name: o.ref?.name }, { volume: o.volume, muted: o.muted });
  const mon = device.monitor;
  if (mon && mon.deviceId) wireOutput({ id: mon.deviceId, name: mon.deviceId }, { volume: mon.volume, muted: mon.muted });

  profile.updatedAt = Date.now();
  return profile;
}

/* ---------------- v2 → v3 迁移 ---------------- */

/**
 * v2 profile → v3：
 *  - virtual 节点 → device 输出节点（播放侧；采集侧由使用方按需再建 input 节点）
 *  - device 且 params.capture（双向设备）→ 拆成 device（播放）+ input（采集）两个节点，
 *    原指向 capture 输出端口的连线改指 input 节点
 *  - mixer 统一为单输出端口（多出的出边被裁剪；inputGains 补齐）
 *  - edge.muted 字段补默认
 */
export function migrateProfileV2(profile) {
  const addNode = (spec) => {
    const n = createNode(spec);
    profile.nodes.push(n);
    return n;
  };
  for (const node of [...profile.nodes]) {
    if (node.kind === 'virtual') {
      const idx = profile.nodes.indexOf(node);
      profile.nodes.splice(idx, 1);
      addNode({
        kind: 'device',
        device: node.ref?.id ? node.ref : { id: 'hw_loopback_out', name: '虚拟声卡' },
        channels: node.channels,
        volume: node.params?.volume,
        muted: node.params?.muted,
        name: node.params?.name,
        x: node.x,
        y: node.y,
      });
      continue;
    }
    if (node.kind === 'device' && node.params?.capture) {
      const capRef = node.params.captureRef || { id: String(node.ref?.id || '').replace(/_out$/, '_in'), name: node.ref?.name };
      const inNode = addNode({
        kind: 'input',
        device: capRef,
        channels: node.params.captureChannels || 2,
        volume: node.params.volume,
        muted: node.params.muted,
        x: (node.x ?? 390) - 240,
        y: node.y,
      });
      node.params = {
        volume: node.params.volume ?? 1,
        muted: !!node.params.muted,
        origin: node.params.origin === 'auto' ? 'auto' : 'manual',
        ...(node.params.pinned !== undefined ? { pinned: !!node.params.pinned } : {}),
      };
      // 指向双向设备 capture 出端口的连线 → 改指新 input 节点
      for (const e of profile.edges) {
        if (e.from.node === node.id) e.from = { node: inNode.id, ch: e.from.ch };
      }
    }
    if (node.kind === 'mixer') {
      node.channels = 1;
      if (node.type === 'processor') {
        const n = Math.max(1, node.inChannels || 2);
        const gains = Array.isArray(node.params?.inputGains) ? [...node.params.inputGains] : [];
        while (gains.length < n) gains.push(1);
        node.params.inputGains = gains.slice(0, n);
      }
    }
    if (!node.params) node.params = { volume: 1, muted: false, origin: 'manual' };
    if (node.params.origin !== 'auto') node.params.origin = 'manual';
    // 历史数据归一：manual 节点默认常驻（否则会被 AutoLife 宽限回收）
    if (node.params.origin === 'manual' && node.params.pinned === undefined) node.params.pinned = true;
  }
  pruneEdges(profile);
  return profile;
}

export function migrateState(state) {
  const out = { version: CONFIG_VERSION, profiles: [], meta: state.meta && typeof state.meta === 'object' ? state.meta : {} };
  if (Array.isArray(state.devices)) {
    for (const d of state.devices) {
      if (d && d.id && Array.isArray(d.sources)) out.profiles.push(migrateDevice(d));
    }
    return out;
  }
  for (const p of state.profiles || []) {
    if (p && p.id && Array.isArray(p.nodes) && Array.isArray(p.edges)) out.profiles.push(migrateProfileV2(p));
  }
  return out;
}

/* ---------------- 一次性升级工具（wavway migrate-config） ---------------- */

/** 探测配置版本：'v1'（devices 数组）/ 'v2'（profiles 但 version 非 v3）/ 'v3' / 'empty'。 */
export function detectConfigVersion(state) {
  if (Array.isArray(state.devices) && state.devices.length > 0) return 'v1';
  if (Array.isArray(state.profiles) && state.profiles.length > 0 && state.version !== CONFIG_VERSION) return 'v2';
  if (state.version === CONFIG_VERSION) return 'v3';
  return 'empty';
}

/**
 * 升级 <home>/config.json 到当前版本（原子写回）。
 * 返回 {status: 'current'|'empty'|'migrated', from, profiles, nodes, edges, activeProfileId}。
 * dryRun 只报告不写回。
 */
export function migrateConfigFile(home, { dryRun = false } = {}) {
  const store = new Store(home);
  const state = store.load();
  // Store 对缺失/损坏文件回退 {version:2, profiles:[]} —— 直接读原文件区分「真 v2」与「空」
  let raw = null;
  try {
    raw = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
  } catch { /* 文件不存在或损坏 → empty */ }
  const version = raw ? detectConfigVersion(raw) : 'empty';
  if (version === 'v3' || version === 'empty') {
    return { status: version === 'v3' ? 'current' : 'empty', from: version, profiles: (raw?.profiles || []).length };
  }
  const migrated = migrateState(raw);
  // v2 enabled 字段 → 首个 enabled Profile 成为生效 Profile（原引擎自动迁移语义）
  if (!migrated.meta.activeProfileId) {
    const firstEnabled = (raw.profiles || []).find((p) => p && p.enabled !== false);
    if (firstEnabled) migrated.meta.activeProfileId = firstEnabled.id;
  }
  const summary = {
    status: 'migrated',
    from: version,
    profiles: migrated.profiles.length,
    nodes: migrated.profiles.reduce((n, p) => n + p.nodes.length, 0),
    edges: migrated.profiles.reduce((n, p) => n + p.edges.length, 0),
    activeProfileId: migrated.meta.activeProfileId || null,
  };
  if (!dryRun) store.save(migrated);
  return summary;
}
