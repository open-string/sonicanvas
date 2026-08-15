import { id, clamp } from './util.js';

export const MAX_CHANNELS = 64;
export const CONFIG_VERSION = 2;

/** 节点类型：源（只有输出端口）/ 处理（输入+输出端口）/ 输出（只有输入端口）。 */
export const SOURCE_KINDS = ['input', 'application', 'system'];
export const PROCESSOR_KINDS = ['mixer', 'filter', 'virtual', 'recorder'];
export const OUTPUT_KINDS = ['device'];
export const NODE_KINDS = [...SOURCE_KINDS, ...PROCESSOR_KINDS, ...OUTPUT_KINDS];

export const KIND_TYPE = {
  input: 'source',
  application: 'source',
  system: 'source',
  mixer: 'processor',
  filter: 'processor',
  virtual: 'processor',
  recorder: 'processor',
  device: 'output',
};

export const KIND_LABEL = {
  input: '输入设备',
  application: '应用程序',
  system: '系统音频',
  mixer: '混音器',
  filter: '滤波器',
  virtual: '虚拟声卡',
  recorder: '录音机',
  device: '输出设备',
};

export const FILTER_TYPES = ['gain', 'lowpass', 'highpass'];

function channelsOk(ch, lo = 1) {
  const n = Math.round(Number(ch));
  return Number.isInteger(n) && n >= lo && n <= MAX_CHANNELS ? n : null;
}

/**
 * Profile — 一个音频路由配置集合（v2 模型）：节点 + 声道级连线。
 * 「虚拟设备」在 v2 中只是硬件层概念（BlackHole 等环回驱动），
 * 不再是配置单元。
 */
export function createProfile({ name } = {}) {
  const n = String(name || '').trim();
  if (!n) throw new Error('profile name is required');
  return {
    id: id('prf'),
    name: n,
    enabled: true,
    nodes: [],
    edges: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

/**
 * 图节点。端口不落盘：源节点有 `channels` 个输出端口，
 * 处理节点有 `inChannels` 个输入端口 + `channels` 个输出端口
 * （recorder 无输出端口），输出节点有 `channels` 个输入端口。
 */
export function createNode(spec = {}) {
  const kind = spec.kind;
  if (!NODE_KINDS.includes(kind)) throw new Error(`node kind must be one of ${NODE_KINDS.join(', ')}`);
  const type = KIND_TYPE[kind];

  const ch = channelsOk(spec.channels ?? 2);
  if (!ch) throw new Error(`channels must be an integer between 1 and ${MAX_CHANNELS}`);
  let inChannels = 0;
  if (type === 'processor') {
    // 滤波器按声道逐一处理，输入声道数固定等于输出声道数
    inChannels = channelsOk(kind === 'filter' ? ch : (spec.inChannels ?? ch));
    if (!inChannels) throw new Error(`inChannels must be an integer between 1 and ${MAX_CHANNELS}`);
  } else if (kind === 'application') {
    // 应用节点常驻输入端口：连线进入 = 送音给正在录音的应用（经虚拟输入设备）
    inChannels = 2;
  }

  let ref = null;
  if (kind === 'input' || kind === 'device') {
    const dev = spec.device || spec.ref;
    if (!dev) throw new Error(`${kind} node requires a device (id or name)`);
    ref = typeof dev === 'string' ? { id: dev, name: spec.name || dev } : { id: dev.id, name: dev.name };
  } else if (kind === 'application') {
    const app = spec.app || spec.ref?.name || spec.name;
    if (!app) throw new Error('application node requires an app name');
    ref = { id: `app:${app}`, name: app };
    // 默认保留原应用播放（不改变系统现有路由）
    if (spec.muteOriginal !== undefined) ref.muteOriginal = !!spec.muteOriginal;
  } else if (kind === 'system') {
    ref = spec.ref && spec.ref.id ? { ...spec.ref } : { id: 'system', name: '系统音频' };
  } else if (kind === 'virtual') {
    const dev = spec.device || spec.ref;
    ref = typeof dev === 'string' ? { id: dev, name: spec.name || dev } : dev ? { id: dev.id, name: dev.name } : null;
  }

  const params = {
    volume: clamp(spec.volume ?? 1, 0, 1),
    muted: !!spec.muted,
  };
  // 手动添加的节点带 pinned：GUI 的自动隐藏逻辑永不移除
  if (spec.pinned !== undefined) params.pinned = !!spec.pinned;
  if (kind === 'filter') {
    params.filterType = FILTER_TYPES.includes(spec.filterType) ? spec.filterType : 'gain';
    params.freq = clamp(spec.freq ?? 1000, 20, 20000);
  }
  if (kind === 'device' && spec.capture) {
    // 双向设备（如 BlackHole 环回）：输入端口接收播放，输出端口提供采集流
    params.capture = true;
    params.captureChannels = channelsOk(spec.captureChannels ?? 2) || 2;
    const capRef = spec.captureDevice || spec.captureRef;
    params.captureRef = typeof capRef === 'string' ? { id: capRef } : capRef ? { id: capRef.id, name: capRef.name } : null;
  }
  if (kind === 'mixer' || kind === 'filter' || kind === 'virtual' || kind === 'recorder') {
    params.name = String(spec.name || KIND_LABEL[kind]).trim();
  }

  const node = {
    id: id('nd'),
    type,
    kind,
    ref,
    channels: ch,
    inChannels,
    params,
    createdAt: Date.now(),
  };
  // 统一自由画布：所有节点类型都可携带画布坐标（源默认左区、处理中区、输出右区由 GUI 兜底）
  if (spec.x !== undefined) node.x = Math.round(Number(spec.x) || 0);
  if (spec.y !== undefined) node.y = Math.round(Number(spec.y) || 0);
  return node;
}

export function outPortCount(node) {
  if (node.type === 'source') return node.channels;
  if (node.type === 'processor') return node.kind === 'recorder' ? 0 : node.channels;
  if (node.type === 'output' && node.kind === 'device' && node.params?.capture) {
    return node.params.captureChannels || 2; // 双向设备的采集输出端口
  }
  return 0; // 其余输出节点只有输入端口
}

export function inPortCount(node) {
  if (node.type === 'output') return node.channels;
  if (node.type === 'processor') return node.inChannels;
  if (node.kind === 'application') return node.inChannels || 2; // 应用可接收送音（录音）；旧存量 inChannels=0 也兜底
  return 0; // 其余源节点只有输出端口
}

/**
 * 连线：from = 上游节点的输出端口（声道），to = 下游节点的输入端口（声道）。
 * 多条连线进入同一输入端口时求和 —— 这就是混音。
 */
export function createEdge({ from, to } = {}) {
  if (!from || !to || !from.node || !to.node) throw new Error('edge requires from:{node,ch} and to:{node,ch}');
  for (const end of [from, to]) {
    const ch = Math.round(Number(end.ch));
    if (!Number.isInteger(ch) || ch < 0 || ch >= MAX_CHANNELS) throw new Error('edge channel must be a non-negative integer');
    end.ch = ch;
  }
  if (from.node === to.node) throw new Error('cannot connect a node to itself');
  return { id: id('ed'), from: { node: from.node, ch: from.ch }, to: { node: to.node, ch: to.ch } };
}

export function edgeKey(edge) {
  return `${edge.from.node}:${edge.from.ch}->${edge.to.node}:${edge.to.ch}`;
}

/** 节点删除/声道变化后，丢弃引用不存在端口的连线。 */
export function pruneEdges(profile) {
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  profile.edges = profile.edges.filter((e) => {
    const f = byId.get(e.from.node);
    const t = byId.get(e.to.node);
    return f && t && e.from.ch < outPortCount(f) && e.to.ch < inPortCount(t);
  });
}

/* ---------------- v1 (devices) → v2 (profiles) 迁移 ---------------- */

/**
 * 旧模型：device{sources(channelMap), outputs, monitor}。
 * 新模型：每个 source/output 变成节点，channelMap / monitor 变成声道级连线，
 * 并插入一个 mixer 节点承担原设备总线。virtual-device 源无法迁移（丢弃）。
 */
export function migrateDevice(device) {
  const profile = createProfile({ name: device.name });
  profile.id = device.id; // 保持 id 稳定
  profile.enabled = device.enabled !== false;
  const D = Math.min(device.channels || 2, MAX_CHANNELS);
  const mixer = createNode({ kind: 'mixer', channels: D, inChannels: D, name: `${device.name} 总线` });
  profile.nodes.push(mixer);

  for (const s of device.sources || []) {
    if (s.kind === 'virtual-device') continue; // 旧嵌套语义在 v2 中由虚拟声卡承担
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
    for (let c = 0; c < D; c++) {
      profile.edges.push(createEdge({ from: { node: mixer.id, ch: c }, to: { node: out.id, ch: c } }));
    }
  };
  for (const o of device.outputs || []) wireOutput({ id: o.ref?.id, name: o.ref?.name }, { volume: o.volume, muted: o.muted });
  const mon = device.monitor;
  if (mon && mon.deviceId) wireOutput({ id: mon.deviceId, name: mon.deviceId }, { volume: mon.volume, muted: mon.muted });

  profile.updatedAt = Date.now();
  return profile;
}

export function migrateState(state) {
  const out = { version: CONFIG_VERSION, profiles: [], meta: state.meta && typeof state.meta === 'object' ? state.meta : {} };
  for (const d of state.devices || []) {
    if (d && d.id && Array.isArray(d.sources)) out.profiles.push(migrateDevice(d));
  }
  return out;
}
