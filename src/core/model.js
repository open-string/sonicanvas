import { id, clamp } from './util.js';

export const MAX_CHANNELS = 64;
export const CONFIG_VERSION = 4;

/** 节点类型：源（只有输出端口）/ 处理（输入+输出端口）/ 输出（只有输入端口）/
 * 声卡（输入+输出端口 —— 虚拟双向设备合一节点）。 */
export const SOURCE_KINDS = ['input', 'application', 'system', 'tone', 'midi', 'player', 'seq'];
export const PROCESSOR_KINDS = ['mixer', 'filter', 'recorder', 'plugin', 'block'];
export const PLUGIN_FORMATS = ['clap', 'au', 'lv2', 'vst3'];
export const OUTPUT_KINDS = ['device', 'midiout'];
export const SOUNDCARD_KINDS = ['soundcard'];
export const NODE_KINDS = [...SOURCE_KINDS, ...PROCESSOR_KINDS, ...OUTPUT_KINDS, ...SOUNDCARD_KINDS];

export const KIND_TYPE = {
  input: 'source',
  application: 'source',
  system: 'source',
  tone: 'source',
  midi: 'source', // MIDI 源：无音频端口，1 个 MIDI 输出端口（连乐器插件）
  player: 'source', // 文件播放器（wav/mp3/m4a/flac… CoreAudio 可解码的都行）
  seq: 'source', // 步进音序器：无音频端口，1 个 MIDI 输出端口（音频时钟驱动）
  midiout: 'output', // MIDI 输出：wavway 虚拟源（其他 App 可见）或硬件 destination；无音频端口
  mixer: 'processor',
  filter: 'processor',
  recorder: 'processor',
  plugin: 'processor',
  block: 'processor', // 自定义 Block：内嵌子图定义，端口从定义推导，编译期展开
  device: 'output',
  soundcard: 'soundcard',
};

export const KIND_LABEL = {
  input: '输入设备',
  application: '应用程序',
  system: '系统音频',
  tone: '信号发生器',
  midi: 'MIDI 设备',
  player: '播放器',
  seq: '音序器',
  midiout: 'MIDI 输出',
  mixer: '混音器',
  filter: '滤波器',
  recorder: '录音机',
  plugin: '音频插件',
  block: 'Block',
  device: '输出设备',
  soundcard: '声卡',
};

export const FILTER_TYPES = ['gain', 'lowpass', 'highpass'];
export const SEQ_STEPS = 16;
export const SEQ_DIVISIONS = [1, 2, 3, 4, 6, 8]; // 每拍步数：1=1/4、2=1/8、3=1/8T、4=1/16、6=1/16T、8=1/32
export const SEQ_DIRECTIONS = ['fwd', 'rev', 'pingpong', 'random']; // 走向：正 / 反 / 往返 / 随机
/** 音阶锁定表（相对根音的音级集合；chromatic = 不锁定）。驱动端向下吸附到最近音级。 */
export const SEQ_SCALES = {
  chromatic: null,
  major: [0, 2, 4, 5, 7, 9, 11],
  minor: [0, 2, 3, 5, 7, 8, 10],
  dorian: [0, 2, 3, 5, 7, 9, 10],
  mixolydian: [0, 2, 4, 5, 7, 9, 10],
  pentaMajor: [0, 2, 4, 7, 9],
  pentaMinor: [0, 3, 5, 7, 10],
  blues: [0, 3, 5, 6, 7, 10],
};
/** 单步字段清洗（创建与 PATCH 共用）：{on, note, vel, ratchet, prob, tie}。 */
export function normSeqStep(raw) {
  const clampI = (v, lo, hi, def) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def; };
  const probN = Number(raw?.prob);
  return {
    on: raw?.on === true,
    note: clampI(raw?.note, 0, 127, 60),
    vel: clampI(raw?.vel, 1, 127, 100),
    ratchet: clampI(raw?.ratchet, 1, 4, 1), // 连打：步内等分重触发次数
    prob: Number.isFinite(probN) ? Math.min(1, Math.max(0, probN)) : 1, // 触发概率
    tie: raw?.tie === true, // 连音：延续到下一发声步（同音高不重触发 = 长音）
  };
}

/** Block 内部允许的节点种类（设备/应用/系统源/MIDI 设备/录音机是全局资源或语义含糊；
 *  Block 嵌套 v1 不开）。 */
export const BLOCK_INNER_KINDS = ['mixer', 'filter', 'plugin', 'tone', 'player', 'seq'];

/** 节点默认输入增益（mixer 每输入端口一条音量）。 */
export const defaultInputGains = (n) => new Array(Math.max(1, n)).fill(1);

function channelsOk(ch, lo = 1) {
  const n = Math.round(Number(ch));
  return Number.isInteger(n) && n >= lo && n <= MAX_CHANNELS ? n : null;
}

/**
 * Profile — 一个音频路由配置集合（v3 模型）：节点 + 声道级连线。
 * 全局同一时刻只有一个 Profile 生效（engine.meta.activeProfileId）。
 */
export function createProfile({ name } = {}) {
  const n = String(name || '').trim();
  if (!n) throw new Error('profile name is required');
  return {
    id: id('prf'),
    name: n,
    nodes: [],
    edges: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

/**
 * 图节点。端口不落盘：源节点有 `channels` 个输出端口，
 * 处理节点有 `inChannels` 个输入端口 + `channels` 个输出端口
 * （recorder 无输出端口；mixer 恒 1 个输出端口 —— 全部输入混到单输出），
 * 输出节点有 `channels` 个输入端口。
 * 双向设备（环回等）在 v3 拆为两个节点：kind=input（采集侧）+ kind=device（播放侧）。
 */
export function createNode(spec = {}) {
  const kind = spec.kind;
  if (!NODE_KINDS.includes(kind)) throw new Error(`node kind must be one of ${NODE_KINDS.join(', ')}`);
  const type = KIND_TYPE[kind];
  const pluginSpec = kind === 'plugin' ? (spec.plugin || spec.ref) : null;
  const pluginFormat = kind === 'plugin' ? pluginSpec?.format : null;
  if (kind === 'plugin') {
    // v4：format 必填（不再回退 clap —— 兼容缺省已随 v4 清除）
    if (!PLUGIN_FORMATS.includes(pluginFormat)) {
      throw new Error(`plugin node requires format ∈ ${PLUGIN_FORMATS.join('/')}`);
    }
    if (!pluginSpec.id || (pluginFormat !== 'au' && !pluginSpec.path)) {
      throw new Error(`plugin node requires plugin {${pluginFormat === 'au' ? 'id' : 'path, id'}}`);
    }
  }

  // Block：内嵌子图定义（deriveBlockPorts 的产物），端口数从定义来
  const blockDef = kind === 'block' ? spec.block : null;
  if (kind === 'block') {
    if (!blockDef || !Array.isArray(blockDef.nodes) || !Array.isArray(blockDef.edges)
      || !Array.isArray(blockDef.inputs) || !Array.isArray(blockDef.outputs)) {
      throw new Error('block node requires an embedded definition {name, nodes, edges, inputs, outputs}');
    }
    for (const n of blockDef.nodes) {
      if (!BLOCK_INNER_KINDS.includes(n.kind)) throw new Error(`Block 内不允许 ${n.kind} 节点（仅 ${BLOCK_INNER_KINDS.join('/')}）`);
    }
  }

  // mixer：全部输入端口混到唯一输出端口（单声道总线）；midi/seq：无音频端口
  const ZERO_CH_KINDS = ['midi', 'midiout', 'seq'];
  const ch = kind === 'mixer'
    ? (spec.channels === undefined || Number(spec.channels) === 1 ? 1 : null)
    : ZERO_CH_KINDS.includes(kind) ? 0
    : kind === 'block' ? Math.min(blockDef.outputs.length, 8)
    : channelsOk(spec.channels ?? (kind === 'plugin' ? (pluginSpec.outChannels ?? 2) : 2));
  if (ch === null || (ch === 0 && !ZERO_CH_KINDS.includes(kind) && kind !== 'block')) throw new Error(kind === 'mixer' ? 'mixer 输出端口恒为 1（全部输入混到单输出）' : `channels must be an integer between 1 and ${MAX_CHANNELS}`);
  let inChannels = 0;
  if (type === 'soundcard') {
    // 声卡节点：输入（播放侧）与输出（采集侧）端口数相同 = 设备通道数
    inChannels = ch;
  } else if (kind === 'block') {
    inChannels = Math.min(blockDef.inputs.length, 8);
  } else if (kind === 'plugin' && Number(spec.inChannels ?? pluginSpec.inChannels) === 0) {
    inChannels = 0; // 乐器插件（合成器/采样器）：无音频输入端口，声音由 MIDI 连线驱动
  } else if (type === 'processor') {
    // 滤波器按声道逐一处理，输入声道数固定等于输出声道数；插件端口数来自扫描元数据
    inChannels = channelsOk(kind === 'filter' ? ch : (spec.inChannels ?? (kind === 'mixer' ? 2 : (kind === 'plugin' ? (pluginSpec.inChannels ?? ch) : ch))));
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
  } else if (kind === 'soundcard') {
    // 双向声卡（虚拟环回等）：ref.id = 设备基础 slug（无 _in/_out 后缀）；
    // wavway 管理的虚拟声卡带稳定 uid（驱动重配/核重启后按 uid 重联）。
    const dev = spec.device || spec.ref;
    if (!dev) throw new Error('soundcard node requires a device (id or name)');
    ref = typeof dev === 'string' ? { id: dev, name: spec.name || dev } : { id: dev.id, name: dev.name };
    if (dev.uid) ref.uid = dev.uid;
    ref.virtual = true;
  } else if (kind === 'application') {
    const app = spec.app || spec.ref?.name || spec.name;
    if (!app) throw new Error('application node requires an app name');
    ref = { id: `app:${app}`, name: app };
    // 红色系统连线（应用原声）静音开关；节点静音只影响 wavway 路由副本
    if (spec.muteOriginal !== undefined) ref.muteOriginal = !!spec.muteOriginal;
  } else if (kind === 'system') {
    ref = spec.ref && spec.ref.id ? { ...spec.ref } : { id: 'system', name: '系统音频' };
  } else if (kind === 'tone') {
    // 信号发生器（常驻测试音源）：freq/amp/on 在 params；ref 仅承载显示名
    ref = { id: 'tone', name: spec.name || KIND_LABEL.tone };
  } else if (kind === 'seq') {
    // 步进音序器：steps/bpm/division/gate/playing 在 params；ref 仅承载显示名
    ref = { id: 'seq', name: spec.name || KIND_LABEL.seq };
  } else if (kind === 'player') {
    // 文件播放器：file/loop/on 在 params；ref.name 跟随文件名（选文件时 updateNode 同步）
    const f = spec.file ? String(spec.file) : null;
    ref = { id: 'player', name: spec.name || (f ? f.split('/').pop() : KIND_LABEL.player) };
  } else if (kind === 'midiout') {
    // MIDI 输出：virtual = wavway 对外虚拟源（DAW 的输入列表可见）；否则 destination uniqueID
    const dev = spec.device || spec.ref;
    if (spec.virtual === true || dev?.id === 'virtual' || dev?.virtual === true) {
      ref = { id: 'virtual', name: spec.name || dev?.name || 'wavway MIDI 输出', virtual: true };
    } else {
      if (!dev || dev.id === undefined || dev.id === null) throw new Error('midiout node requires a device {id, name} or virtual:true');
      ref = { id: String(dev.id), name: dev.name || String(dev.id) };
    }
  } else if (kind === 'midi') {
    // MIDI 源：硬件设备（ref.id = CoreMIDI uniqueID）或键盘虚拟设备（ref.id = 'keyboard'）
    const dev = spec.device || spec.ref;
    if (spec.virtual === true || dev?.id === 'keyboard' || dev?.virtual === true) {
      ref = { id: 'keyboard', name: spec.name || dev?.name || '键盘 MIDI', virtual: true };
    } else {
      if (!dev || dev.id === undefined || dev.id === null) throw new Error('midi node requires a device {id, name} or virtual:true');
      ref = { id: String(dev.id), name: dev.name || String(dev.id) };
    }
  } else if (kind === 'plugin') {
    // 第三方插件（clap/au/lv2）：ref 记格式身份（核内按格式实例化）。
    // AU 身份 = 组件描述三元组（无路径）；CLAP/LV2 = 路径 + 插件 id/URI。
    // 同一插件可放多个节点（身份不按 ref 唯一 —— 与 mixer 同规则）。
    ref = {
      id: pluginFormat === 'au' ? `au:${pluginSpec.id}` : `${pluginFormat}:${pluginSpec.path}#${pluginSpec.id}`,
      format: pluginFormat,
      name: spec.name || pluginSpec.name || pluginSpec.id,
      path: pluginSpec.path || '',
      pluginId: pluginSpec.id,
      vendor: pluginSpec.vendor || '',
      version: pluginSpec.version || '',
    };
    if (pluginSpec.notes) ref.notes = true; // 乐器能力（扫描元数据）：卡片出 MIDI 输入端口
  }

  const params = {
    volume: clamp(spec.volume ?? 1, 0, 1),
    muted: !!spec.muted,
  };
  // 节点来源：manual=用户添加（默认常驻画布）；auto=服务端按系统活动自动上下画布
  // （未 pin 且无连线的节点由 AutoLife 宽限回收 —— 设备/应用「自动显示」语义）
  params.origin = spec.origin === 'auto' ? 'auto' : 'manual';
  if (spec.pinned !== undefined) params.pinned = !!spec.pinned;
  else if (params.origin === 'manual') params.pinned = true; // 手动添加默认常驻
  if (kind === 'filter') {
    params.filterType = FILTER_TYPES.includes(spec.filterType) ? spec.filterType : 'gain';
    params.freq = clamp(spec.freq ?? 1000, 20, 20000);
  }
  if (kind === 'tone') {
    params.freq = clamp(spec.freq ?? 440, 20, 20000); // 频率 Hz（对数刻度调节）
    params.amp = clamp(spec.amp ?? 0.85, 0, 1); // 幅度 0..1
    params.on = spec.on === true; // 播放开关：off = 端点不启动（静音但保留接线）
  }
  if (kind === 'player') {
    params.file = spec.file ? String(spec.file) : null; // 音频文件路径（未选 = 不可播放）
    params.loop = spec.loop === true;
    params.on = spec.on === true && !!params.file;
  }
  if (kind === 'seq') {
    // 16 步 × {on, note, vel, ratchet, prob, tie}；音频时钟驱动（driveMix 采样计数），事件落块边界
    const raw = Array.isArray(spec.steps) ? spec.steps : [];
    params.steps = Array.from({ length: SEQ_STEPS }, (_, i) => normSeqStep(raw[i]));
    params.bpm = clamp(Math.round(Number(spec.bpm ?? 120)) || 120, 30, 300);
    params.division = SEQ_DIVISIONS.includes(Number(spec.division)) ? Number(spec.division) : 4; // 每拍步数（4 = 1/16）
    params.gate = clamp(spec.gate ?? 0.6, 0.05, 1); // 门长（步长比例）
    params.playing = spec.playing === true;
    params.length = clamp(Math.round(Number(spec.length ?? SEQ_STEPS)) || SEQ_STEPS, 1, SEQ_STEPS); // 走带步数（1..16）
    params.swing = clamp(Number(spec.swing ?? 0) || 0, 0, 0.6); // 摇摆：反拍步延后（步长比例）
    params.direction = SEQ_DIRECTIONS.includes(spec.direction) ? spec.direction : 'fwd';
    params.octave = clamp(Math.round(Number(spec.octave ?? 0)) || 0, -3, 3); // 全局八度移调
    params.scale = Object.hasOwn(SEQ_SCALES, spec.scale) ? spec.scale : 'chromatic'; // 音阶锁定
    params.root = clamp(Math.round(Number(spec.root ?? 0)) || 0, 0, 11); // 根音（0=C）
  }
  if (kind === 'mixer' || kind === 'filter' || kind === 'recorder' || kind === 'plugin' || kind === 'block') {
    params.name = String(spec.name || (kind === 'plugin' ? ref.name : kind === 'block' ? (blockDef.name || KIND_LABEL.block) : KIND_LABEL[kind])).trim();
  }
  if (kind === 'plugin') {
    // 插件参数值表：{paramId(字符串): number}。默认值集合由 GUI 从扫描元数据带入。
    params.pluginParams = {};
    const src = spec.pluginParams || {};
    for (const [k, v] of Object.entries(src)) {
      const n = Number(v);
      if (Number.isFinite(n)) params.pluginParams[k] = n;
    }
  }
  if (kind === 'mixer') {
    // 每个输入端口一条音量（0..1）；长度不足自动补齐
    const gains = Array.isArray(spec.inputGains) ? spec.inputGains.map((g) => clamp(Number(g), 0, 1)) : [];
    while (gains.length < inChannels) gains.push(1);
    params.inputGains = gains.slice(0, inChannels);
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
  if (kind === 'block') {
    // 内嵌定义副本（自包含：删库不坏图、导出 profile 自带）
    node.block = JSON.parse(JSON.stringify(blockDef));
    node.ref = { id: 'block', name: params.name };
  }
  // 统一自由画布：所有节点类型都可携带画布坐标（源默认左区、处理中区、输出右区由 GUI 兜底）
  if (spec.x !== undefined) node.x = Math.round(Number(spec.x) || 0);
  if (spec.y !== undefined) node.y = Math.round(Number(spec.y) || 0);
  return node;
}

export function outPortCount(node) {
  if (node.kind === 'midi' || node.kind === 'seq') return 0; // 无音频端口（MIDI 端口另计，见 midiOutCount）
  if (node.type === 'source' || node.type === 'soundcard') return node.channels;
  if (node.type === 'processor') return node.kind === 'recorder' ? 0 : node.channels; // mixer 恒为 1
  return 0; // 输出节点只有输入端口
}

export function inPortCount(node) {
  if (node.type === 'output' || node.type === 'soundcard') return node.channels;
  if (node.type === 'processor') return node.inChannels;
  if (node.kind === 'application') return node.inChannels || 2; // 应用可接收送音（录音）
  return 0; // 其余源节点只有输出端口
}

/** MIDI 端口（与音频端口独立编号空间；连线经 edge.midi 标记）。 */
export function midiOutCount(node) {
  return node.kind === 'midi' || node.kind === 'seq' ? 1 : 0;
}

export function midiInCount(node) {
  // 乐器插件（收音符）、MIDI 输出节点、带 MIDI 入口的 Block 有 MIDI 输入端口
  if (node.kind === 'block') return (node.block?.midiIns?.length || 0) > 0 ? 1 : 0;
  return (node.kind === 'plugin' && node.ref?.notes) || node.kind === 'midiout' ? 1 : 0;
}

/** 节点的业务键（同 ref 唯一性约束 / 自动节点生命周期跟踪用）。 */
export function nodeKey(node) {
  if (!node) return '?';
  return node.kind === 'application' ? `application|${node.ref?.name}` : `${node.kind}|${node.ref?.id}`;
}

/**
 * 连线：from = 上游节点的输出端口（声道），to = 下游节点的输入端口（声道）。
 * 多条连线进入同一输入端口时求和 —— 这就是混音。
 * muted=true 时编译期跳过该连线（等效音量归零）。
 */
export function createEdge({ from, to, muted, midi } = {}) {
  if (!from || !to || !from.node || !to.node) throw new Error('edge requires from:{node,ch} and to:{node,ch}');
  if (midi) { from.ch = 0; to.ch = 0; } // MIDI 连线：两端各 1 个 MIDI 端口，声道恒 0
  for (const end of [from, to]) {
    const ch = Math.round(Number(end.ch));
    if (!Number.isInteger(ch) || ch < 0 || ch >= MAX_CHANNELS) throw new Error('edge channel must be a non-negative integer');
    end.ch = ch;
  }
  if (from.node === to.node) throw new Error('cannot connect a node to itself');
  const edge = { id: id('ed'), from: { node: from.node, ch: from.ch }, to: { node: to.node, ch: to.ch } };
  if (midi) edge.midi = true;
  if (muted !== undefined) edge.muted = !!muted;
  return edge;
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
    if (!f || !t) return false;
    if (e.midi) return midiOutCount(f) > 0 && midiInCount(t) > 0;
    return e.from.ch < outPortCount(f) && e.to.ch < inPortCount(t);
  });
}
/* ---------------- 自定义 Block（v14）：子图抽象 ---------------- */

/** 从内部子图自动推导 Block 端口（音频 + MIDI 两种线全覆盖）：
 *  - 音频入 = 内部节点未被内部线喂的音频入端口（按 y/x/ch 排序，上限 8）
 *  - 音频出 = 未被内部消费的音频出端口（上限 8）
 *  - MIDI 入 = 内部乐器/SEQ… 的 MIDI 入没有内部喂线时（Block 侧合并为 1 个端口，扇出到全部）
 */
export function deriveBlockPorts(nodes, edges) {
  const audio = edges.filter((e) => !e.midi);
  const fedIn = new Set(audio.map((e) => `${e.to.node}:${e.to.ch}`));
  const consumedOut = new Set(audio.map((e) => `${e.from.node}:${e.from.ch}`));
  const midiFed = new Set(edges.filter((e) => e.midi).map((e) => e.to.node));
  const sorted = [...nodes].sort((a, b) => (a.y ?? 0) - (b.y ?? 0) || (a.x ?? 0) - (b.x ?? 0));
  const inputs = [];
  const outputs = [];
  for (const n of sorted) {
    for (let c = 0; c < inPortCount(n); c++) if (!fedIn.has(`${n.id}:${c}`)) inputs.push({ node: n.id, ch: c });
    for (let c = 0; c < outPortCount(n); c++) if (!consumedOut.has(`${n.id}:${c}`)) outputs.push({ node: n.id, ch: c });
  }
  const midiIns = sorted.filter((n) => midiInCount(n) > 0 && !midiFed.has(n.id)).map((n) => ({ node: n.id }));
  return { inputs: inputs.slice(0, 8), outputs: outputs.slice(0, 8), midiIns };
}

/* v1/v2 → v3 迁移已移至 src/core/legacy-migrate.js（一次性工具 wavway migrate-config；
 * 运行时只加载当前版本，旧格式在引擎构造时报错指路）。 */

