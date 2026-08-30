import { EventEmitter } from 'node:events';
import {
  CONFIG_VERSION,
  createProfile,
  createNode,
  createEdge,
  edgeKey,
  inPortCount,
  midiInCount,
  midiOutCount,
  outPortCount,
  pruneEdges,
  nodeKey,
  FILTER_TYPES,
  SEQ_STEPS,
  SEQ_DIVISIONS,
  SEQ_DIRECTIONS,
  SEQ_SCALES,
  normSeqStep,
  BLOCK_INNER_KINDS,
  deriveBlockPorts,
  defaultInputGains,
} from './model.js';
import { Store } from './store.js';
import { id as makeId } from './util.js';

/** 不改图拓扑、不需端点启停缓冲的「实时参数」——updateNode 的 patch 只含这些键时
 *  标记 fastSync（audiocore 缩短同步去抖，滑杆拖动可听地跟手）。tone 的 freq/amp
 *  虽走端点重启（tone.start 固化参数），但重启即时且正是拖动期望的效果。
 *  音序器参数全在 mix.set 节点负载里、核内按键采纳走带状态 —— 同为纯参数。 */
const FAST_SYNC_PARAMS = new Set(['volume', 'muted', 'freq', 'amp', 'filterType', 'inputGain', 'pluginParams', 'mono',
  'steps', 'step', 'bpm', 'division', 'gate', 'playing',
  'length', 'swing', 'direction', 'octave', 'scale', 'root']);

/**
 * 路由引擎 v4 —— 纯控制面。
 *
 * 所有 DSP（混音、滤波、录音、tone）都在 Swift 常驻核（ww-audio core）
 * 内执行；本类只负责：profile 图（节点 + 声道级连线）的事实源、
 * 校验（端口越界/成环/重复）、持久化与事件广播。
 *
 * v4 关键约束：
 *  - 全局同一时刻只有一个 Profile 生效（meta.activeProfileId；AudioCore 只编译它）
 *  - 同一 ref（设备 id / 应用名）在一个 profile 内唯一 —— 多客户端并发不会重复建节点
 *  - 节点带 origin（manual|auto）：auto 节点由服务端 AutoLife 按系统活动增删，
 *    用户一旦在 auto 节点上连线即「采纳」（置 pinned，永不自动移除）
 */
export class RoutingEngine extends EventEmitter {
  constructor({ home } = {}) {
    super();
    this.home = home;
    this.profiles = new Map();
    this.blocks = new Map(); // Block 库（id -> 定义），随 config 持久化
    this.meta = {};
    this.levels = {}; // profileId -> {nodes: {nodeId: {in, out}}}（由 audio core 回填）
    this.store = home ? new Store(home) : null;
    // `${profileId}|${nodeKey}` -> 删除时间戳。TTL 内自动生命周期不再重建该 ref；
    // 超时后若系统活动仍在（应用还在录音/播放）则恢复显示 —— 删除是即时的，不是永久的。
    this._userHidden = new Map();
    // 画布操作撤销（快照式）：仅用户发起的节点/连线变更经 captureUndo 入栈
    // （AutoLife 自动增删与服务端编排不入栈 —— ⌘Z 语义 = 撤销用户自己的操作）。
    // 600ms 内同 profile 的连续捕获合并为一步（Delete 批删 = N 个请求一次撤销）。
    this._undoStack = [];
    this._redoStack = [];

    if (this.store) {
      // v4：只加载当前版本 —— 旧版本（v1/v2/v3）直接报错，不做任何兼容变换
      //（历史兼容代码已彻底移除；升级前请用旧版本导出 Profile JSON 再导入）。
      const state = this.store.load();
      if (state && state.version !== CONFIG_VERSION) {
        throw new Error(`配置文件版本不兼容（v${state.version ?? '?'}，需要 v${CONFIG_VERSION}）：${this.store.file} —— 请删除该文件重新配置，或先用旧版本经 Profile 导出/导入迁移`);
      }
      if (state && Array.isArray(state.profiles)) {
        for (const p of state.profiles) {
          if (p && p.id && Array.isArray(p.nodes) && Array.isArray(p.edges)) this.profiles.set(p.id, p);
        }
        if (state.meta && typeof state.meta === 'object') this.meta = state.meta;
      }
      // Block 库（v14）：v4 顶层可选字段 —— 旧文件无此字段 = 空库，无兼容问题
      if (state && Array.isArray(state.blocks)) {
        for (const b of state.blocks) {
          if (b && b.id && b.name && Array.isArray(b.nodes) && Array.isArray(b.edges)) this.blocks.set(b.id, b);
        }
      }
    }

    this._saveTimer = null;
  }


  /* ---------------- 生效 Profile（全局唯一） ---------------- */

  get activeProfileId() {
    return this.meta.activeProfileId && this.profiles.has(this.meta.activeProfileId)
      ? this.meta.activeProfileId
      : null;
  }

  activeProfile() {
    return this.activeProfileId ? this.profiles.get(this.activeProfileId) : null;
  }

  activate(profileKey) {
    const profile = this._profile(profileKey);
    if (this.meta.activeProfileId === profile.id) return profile;
    this.setMeta('activeProfileId', profile.id);
    this._changed();
    return profile;
  }

  deactivate() {
    if (!this.meta.activeProfileId) return;
    this.setMeta('activeProfileId', null);
    this._changed();
  }

  /* ---------------- 用户偏好（多端同步；随 config.json 持久化） ---------------- */

  /** 服务端同步的偏好键（布尔）。主题/语言是客户端观感，不在此列。
   *  selfNode 保留接受（旧客户端兼容）但 GUI 已恒过滤并启动推 false。 */
  static PREFERENCE_KEYS = ['flowAnim', 'meters', 'selfNode', 'autoOnboard', 'goalGuide', 'allowDeleteActive',
    'pluginClap', 'pluginAu', 'pluginLv2', 'pluginVst3'];
  /** 偏好默认值 —— 必须与 GUI localStorage 默认一致，否则服务端空值会反向覆盖客户端。 */
  static PREFERENCE_DEFAULTS = { flowAnim: true, meters: true, selfNode: false, autoOnboard: true, goalGuide: true, allowDeleteActive: false,
    pluginClap: true, pluginAu: true, pluginLv2: true, pluginVst3: true };
  /** 撤销历史上限（每步一个 profile 深拷贝，均 KB 级）。 */
  static UNDO_LIMIT = 50;

  /** meta 持久化字段白名单（v4：跨模块写 meta 一律经 setMeta —— 拼写漂移在写入时暴露，
   *  而不是静默落库成无人消费的死字段）。 */
  static META_KEYS = [
    'activeProfileId',          // engine：生效 Profile
    'preferences',              // engine：服务端同步偏好
    'systemAudioActive',        // server(sysroute)：系统音频捕获进行中
    'systemAudioPrev',          //   切换前的原默认输出（off 恢复）
    'systemAudioLoopVol',       //   环回设备原音量（off 恢复）
    'systemAudioPrevProfileId', //   切换前的生效 Profile（off 恢复）
    'systemAudioProfileId',     //   sysroute 激活的 Profile
    'inputFeedPrev',            // audiocore：送音模式历史遗留的原默认输入
  ];

  setMeta(key, value) {
    if (!RoutingEngine.META_KEYS.includes(key)) {
      throw new Error(`unknown meta key "${key}"（白名单见 RoutingEngine.META_KEYS）`);
    }
    this.meta[key] = value;
    return value;
  }

  deleteMeta(key) {
    if (!RoutingEngine.META_KEYS.includes(key)) {
      throw new Error(`unknown meta key "${key}"（白名单见 RoutingEngine.META_KEYS）`);
    }
    delete this.meta[key];
  }

  getPreferences() {
    const stored = this.meta.preferences || {};
    const prefs = {};
    for (const k of RoutingEngine.PREFERENCE_KEYS) {
      prefs[k] = typeof stored[k] === 'boolean' ? stored[k] : RoutingEngine.PREFERENCE_DEFAULTS[k];
    }
    return prefs;
  }

  updatePreferences(patch = {}) {
    const cur = this.meta.preferences || {};
    for (const k of RoutingEngine.PREFERENCE_KEYS) {
      if (patch[k] !== undefined) cur[k] = patch[k] === true;
    }
    this.setMeta('preferences', cur);
    this._changed(); // 持久化 + 图快照事件（幂等，安全）
    this.emit('preferences', this.getPreferences());
    return this.getPreferences();
  }

  /* ---------------- profiles ---------------- */

  addProfile(spec = {}) {
    const profile = createProfile(spec);
    this.profiles.set(profile.id, profile);
    if (spec.active) this.meta.activeProfileId = profile.id;
    this._changed();
    return profile;
  }

  updateProfile(profileKey, patch = {}) {
    const profile = this._profile(profileKey);
    if (patch.name !== undefined) {
      const n = String(patch.name).trim();
      if (!n) throw new Error('profile name cannot be empty');
      profile.name = n;
    }
    profile.updatedAt = Date.now();
    if (patch.active !== undefined) {
      if (patch.active) this.meta.activeProfileId = profile.id;
      else if (this.meta.activeProfileId === profile.id) this.meta.activeProfileId = null;
    }
    this._changed();
    return profile;
  }

  removeProfile(profileKey) {
    const profile = this._profile(profileKey);
    this.profiles.delete(profile.id);
    delete this.levels[profile.id];
    if (this.meta.activeProfileId === profile.id) this.meta.activeProfileId = null;
    this._changed();
    return { removed: profile.id };
  }

  /** 导入 Profile（导出 JSON 重建为新 Profile）：全部节点/连线逐个经 createNode /
   *  createEdge 重建（id 重新生成防跨库冲突；重名自动加序号后缀）。
   *  旧实现浅拷贝直通 —— 非法 kind、缺失 params、越界声道数、任意大的 edge.ch 全都
   *  绕过校验落盘，激活后 compileGraph 抛错触发看门狗杀核 → 重启再编译同一张畸形图
   *  → 无限崩溃循环，且重启 daemon 也不恢复（audit B1）。手改过的导出 JSON、跨版本
   *  旧文件、别人分享的配置都可能中招。非法项丢弃（不整单拒绝 —— 局部损坏仍可导入
   *  其余部分）；位置/参数/pin 状态原样保留。
   *  入参形如 {name, nodes[], edges[]}（nodes 需带 id/kind，edges 需带 from/to）。 */
  importProfile(spec = {}) {
    if (!spec || !Array.isArray(spec.nodes) || !Array.isArray(spec.edges)) {
      throw new Error('invalid profile payload: expect {name?, nodes[], edges[]}');
    }
    if (spec.nodes.length > 200 || spec.edges.length > 2000) {
      throw new Error('profile too large: max 200 nodes / 2000 edges');
    }
    const idMap = new Map();
    const nodes = [];
    for (const raw of spec.nodes) {
      const n = raw && typeof raw === 'object' ? raw : {};
      if (typeof n.id !== 'string' || !n.kind) continue;
      try {
        const isDevice = n.kind === 'input' || n.kind === 'device' || n.kind === 'soundcard';
        if (isDevice && !n.ref?.id && !n.ref?.name) throw new Error('device node without ref');
        const built = createNode({
          kind: n.kind,
          channels: n.channels,
          inChannels: n.inChannels,
          name: n.params?.name || n.ref?.name,
          volume: n.params?.volume,
          muted: n.params?.muted,
          origin: n.params?.origin,
          pinned: n.params?.pinned,
          filterType: n.params?.filterType,
          freq: n.params?.freq, // filter 与 tone 共用字段名
          amp: n.params?.amp,
          on: n.params?.on,
          pluginParams: n.params?.pluginParams,
          inputGains: n.params?.inputGains,
          muteOriginal: n.ref?.muteOriginal,
          steps: n.params?.steps, // seq
          bpm: n.params?.bpm,
          division: n.params?.division,
          gate: n.params?.gate,
          playing: n.params?.playing,
          length: n.params?.length, // seq 走带步数
          swing: n.params?.swing,
          direction: n.params?.direction,
          octave: n.params?.octave,
          scale: n.params?.scale,
          root: n.params?.root,
          block: n.kind === 'block' ? n.block : undefined,
          x: n.x,
          y: n.y,
          device: isDevice || n.kind === 'midi' ? { id: n.ref?.id, name: n.ref?.name, ...(n.ref?.uid ? { uid: n.ref.uid } : {}) } : undefined,
          virtual: n.kind === 'midi' ? n.ref?.virtual === true || n.ref?.id === 'keyboard' : undefined,
          app: n.kind === 'application' ? n.ref?.name : undefined,
          ref: n.kind === 'system' ? n.ref : undefined,
          plugin: n.kind === 'plugin'
            ? { format: n.ref?.format, path: n.ref?.path, id: n.ref?.pluginId, name: n.ref?.name,
                vendor: n.ref?.vendor, version: n.ref?.version, inChannels: n.inChannels, outChannels: n.channels,
                ...(n.ref?.notes ? { notes: true } : {}) }
            : undefined,
        });
        if (n.params?.mono !== undefined && built.type === 'source') built.params.mono = !!n.params.mono;
        idMap.set(n.id, built.id);
        nodes.push(built);
      } catch {
        /* 非法节点丢弃 */
      }
    }
    if (spec.nodes.length > 0 && nodes.length === 0) {
      throw new Error('no valid nodes in profile payload');
    }
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const seenEdges = new Set();
    const draft = { nodes, edges: [] };
    for (const raw of spec.edges) {
      try {
        const e = raw && typeof raw === 'object' ? raw : {};
        const edge = createEdge({
          from: { node: idMap.get(e.from?.node), ch: e.from?.ch },
          to: { node: idMap.get(e.to?.node), ch: e.to?.ch },
          muted: e.muted,
          midi: e.midi === true,
        });
        const from = byId.get(edge.from.node);
        const to = byId.get(edge.to.node);
        if (!from || !to) continue;
        if (edge.midi) {
          if (midiOutCount(from) === 0 || midiInCount(to) === 0) continue; // midi 线端点类型校验（端口越界不适用）
        } else if (edge.from.ch >= outPortCount(from) || edge.to.ch >= inPortCount(to)) continue;
        const key = edgeKey(edge);
        if (seenEdges.has(key)) continue;
        // 环校验与 addEdge 同规则（静音边不参与 —— 解除静音时 updateEdge 再查）
        if (!edge.muted && this._reaches(draft, edge.to.node, edge.from.node)) continue;
        seenEdges.add(key);
        draft.edges.push(edge);
      } catch {
        /* 非法连线丢弃 */
      }
    }
    const edges = draft.edges;
    let name = String(spec.name || 'Imported').trim() || 'Imported';
    const names = new Set([...this.profiles.values()].map((p) => p.name));
    if (names.has(name)) {
      let i = 2;
      while (names.has(`${name} ${i}`)) i++;
      name = `${name} ${i}`;
    }
    const profile = { id: makeId('prf'), name, nodes, edges, createdAt: Date.now(), updatedAt: Date.now() };
    this.profiles.set(profile.id, profile);
    this._changed();
    return profile;
  }

  getProfile(key) {
    return this.profiles.get(key) || null;
  }

  /** 按 id、id 前缀、名称（忽略大小写）或唯一部分名称解析。 */
  resolveProfile(key) {
    if (!key) return null;
    if (this.profiles.has(key)) return this.profiles.get(key);
    const byPrefix = [...this.profiles.values()].filter((p) => p.id.startsWith(key));
    if (byPrefix.length === 1) return byPrefix[0];
    const lower = String(key).toLowerCase();
    const byName = [...this.profiles.values()].filter((p) => p.name.toLowerCase() === lower);
    if (byName.length === 1) return byName[0];
    const byPartial = [...this.profiles.values()].filter((p) => p.name.toLowerCase().includes(lower));
    if (byPartial.length === 1) return byPartial[0];
    return null;
  }

  /* ---------------- nodes ---------------- */

  /** 同 ref 唯一：同一设备（id）/ 应用（名）在本 profile 内不能重复建节点。
   *  仅约束 ref 承载身份的源/输出节点 —— 处理节点（mixer 等）可并存多个。 */
  _assertNodeUnique(profile, node) {
    if (!['input', 'device', 'application', 'soundcard'].includes(node.kind)) return;
    const key = nodeKey(node);
    for (const other of profile.nodes) {
      if (other.id !== node.id && other.kind === node.kind && nodeKey(other) === key) {
        throw new Error(`节点已存在：${node.ref?.name || node.kind}（同设备/应用的节点不能重复添加）`);
      }
    }
  }

  addNode(profileKey, spec = {}) {
    const profile = this._profile(profileKey);
    const node = createNode(spec);
    this._assertNodeUnique(profile, node);
    profile.nodes.push(node);
    profile.updatedAt = Date.now();
    this._changed();
    return node;
  }

  updateNode(profileKey, nodeKey_, patch = {}) {
    const { profile, node } = this._node(profileKey, nodeKey_);
    const p = node.params;
    if (patch.volume !== undefined) p.volume = Math.min(1, Math.max(0, Number(patch.volume) || 0));
    if (patch.muted !== undefined) p.muted = !!patch.muted;
    if (patch.pinned !== undefined) p.pinned = !!patch.pinned;
    if (patch.mono !== undefined && node.type === 'source') p.mono = !!patch.mono;
    if (patch.name !== undefined) {
      const n = String(patch.name).trim();
      if (!n) throw new Error('node name cannot be empty');
      if (node.type === 'processor') p.name = n;
      else node.ref = { ...(node.ref || {}), name: n };
    }
    if (patch.muteOriginal !== undefined && node.kind === 'application') node.ref.muteOriginal = !!patch.muteOriginal;
    if (patch.filterType !== undefined && node.kind === 'filter') {
      if (!FILTER_TYPES.includes(patch.filterType)) throw new Error(`filterType must be one of ${FILTER_TYPES.join(', ')}`);
      p.filterType = patch.filterType;
    }
    if (patch.freq !== undefined && node.kind === 'filter') {
      p.freq = Math.min(20000, Math.max(20, Number(patch.freq) || 20));
    }
    if (patch.freq !== undefined && node.kind === 'tone') {
      p.freq = Math.min(20000, Math.max(20, Number(patch.freq) || 20));
    }
    if (patch.amp !== undefined && node.kind === 'tone') {
      p.amp = Math.min(1, Math.max(0, Number(patch.amp) || 0));
    }
    if (node.kind === 'seq') {
      if (patch.step !== undefined) {
        // 单步更新（GUI 点格子/拖音高/步菜单）：{i, on?, note?, vel?, ratchet?, prob?, tie?} —— 只改给到的字段
        const i = Math.round(Number(patch.step.i));
        if (!Number.isInteger(i) || i < 0 || i >= SEQ_STEPS) throw new Error(`step.i out of range: ${patch.step.i}`);
        const s = p.steps[i];
        const merged = normSeqStep({ ...s, ...patch.step });
        for (const k of ['on', 'note', 'vel', 'ratchet', 'prob', 'tie']) {
          if (patch.step[k] !== undefined) s[k] = merged[k];
        }
      }
      if (patch.steps !== undefined) {
        if (!Array.isArray(patch.steps)) throw new Error('steps must be an array of {on, note, vel?, ratchet?, prob?, tie?}');
        p.steps = Array.from({ length: SEQ_STEPS }, (_, i) => normSeqStep(patch.steps[i]));
      }
      if (patch.bpm !== undefined) p.bpm = Math.min(300, Math.max(30, Math.round(Number(patch.bpm)) || 30));
      if (patch.division !== undefined) {
        if (!SEQ_DIVISIONS.includes(Number(patch.division))) throw new Error(`division must be one of ${SEQ_DIVISIONS.join(', ')}（每拍步数）`);
        p.division = Number(patch.division);
      }
      if (patch.gate !== undefined) p.gate = Math.min(1, Math.max(0.05, Number(patch.gate) || 0.05));
      if (patch.playing !== undefined) p.playing = !!patch.playing;
      if (patch.length !== undefined) p.length = Math.min(SEQ_STEPS, Math.max(1, Math.round(Number(patch.length)) || 1));
      if (patch.swing !== undefined) p.swing = Math.min(0.6, Math.max(0, Number(patch.swing) || 0));
      if (patch.direction !== undefined) {
        if (!SEQ_DIRECTIONS.includes(patch.direction)) throw new Error(`direction must be one of ${SEQ_DIRECTIONS.join(', ')}`);
        p.direction = patch.direction;
      }
      if (patch.octave !== undefined) p.octave = Math.min(3, Math.max(-3, Math.round(Number(patch.octave)) || 0));
      if (patch.scale !== undefined) {
        if (!Object.hasOwn(SEQ_SCALES, patch.scale)) throw new Error(`scale must be one of ${Object.keys(SEQ_SCALES).join(', ')}`);
        p.scale = patch.scale;
      }
      if (patch.root !== undefined) p.root = Math.min(11, Math.max(0, Math.round(Number(patch.root)) || 0));
    }
    if (patch.on !== undefined && (node.kind === 'tone' || node.kind === 'player')) {
      p.on = !!patch.on && (node.kind !== 'player' || !!p.file); // 播放开关 → 端点启停；播放器无文件不可开
    }
    if (patch.file !== undefined && node.kind === 'player') {
      p.file = patch.file === null ? null : String(patch.file);
      if (!p.file) p.on = false;
      else node.ref = { ...(node.ref || {}), name: p.file.split('/').pop() }; // 卡片标题 = 文件名
    }
    if (patch.loop !== undefined && node.kind === 'player') {
      p.loop = !!patch.loop; // 播放中变更经端点重启生效（playerChanged 分支）
    }
    if (patch.pluginParams !== undefined && node.kind === 'plugin') {
      // 合并式更新：{paramId: value}（value 有限数；未知 id 由核侧按插件元数据忽略/钳制）
      const next = { ...(p.pluginParams || {}) };
      const entries = patch.pluginParams;
      if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
        throw new Error('pluginParams must be an object of {paramId: number}');
      }
      for (const [k, v] of Object.entries(entries)) {
        const n = Number(v);
        if (!Number.isFinite(n)) throw new Error(`pluginParams[${k}] must be a finite number`);
        next[k] = n;
      }
      p.pluginParams = next;
    }
    if (patch.x !== undefined) node.x = Math.round(Number(patch.x) || 0);
    if (patch.y !== undefined) node.y = Math.round(Number(patch.y) || 0);
    if (patch.channels !== undefined && node.kind !== 'mixer') {
      const ch = Math.round(Number(patch.channels));
      if (!Number.isInteger(ch) || ch < 1 || ch > 64) throw new Error('channels must be an integer between 1 and 64');
      node.channels = ch;
      if (node.kind === 'soundcard') node.inChannels = ch; // 声卡两侧端口数恒一致
    }
    if (patch.inChannels !== undefined && node.type === 'processor') {
      const ch = Math.round(Number(patch.inChannels));
      if (!Number.isInteger(ch) || ch < 1 || ch > 64) throw new Error('inChannels must be an integer between 1 and 64');
      node.inChannels = ch;
      if (node.kind === 'mixer') p.inputGains = defaultInputGains(ch).map((_, i) => p.inputGains?.[i] ?? 1);
    }
    if (patch.inputGain !== undefined && node.kind === 'mixer') {
      // 单输入端口音量：{port, volume}
      const port = Math.round(Number(patch.inputGain.port));
      const v = Math.min(1, Math.max(0, Number(patch.inputGain.volume)));
      if (!Number.isInteger(port) || port < 0 || port >= node.inChannels) throw new Error(`inputGain.port out of range: ${port}`);
      if (!Array.isArray(p.inputGains)) p.inputGains = defaultInputGains(node.inChannels);
      p.inputGains[port] = v;
    }
    if (patch.channels !== undefined || patch.inChannels !== undefined) pruneEdges(profile);
    profile.updatedAt = Date.now();
    // 纯参数变更（滑杆拖动：音量/滤波频率/增益……）不改图拓扑、不启停端点 ——
    // 标记 fastSync 让 audiocore 用短去抖同步（拖 LPF 从「松手后 ~350ms 生效」
    // 降到跟手），拓扑变更仍走默认去抖合并突发
    const keys = Object.keys(patch);
    const fastSync = keys.length > 0 && keys.every((k) => FAST_SYNC_PARAMS.has(k));
    this._changed(fastSync ? { fastSync } : undefined);
    return node;
  }

  /**
   * 删除节点。source='user'（REST/CLI）时登记 userHidden（带时间戳，TTL 见
   * isUserHidden）—— 刚删除的节点不会被自动生命周期立即复活；source='auto'
   * （AutoLife 回收）不登记。
   */
  removeNode(profileKey, nodeKey_, { source = 'user' } = {}) {
    const { profile, node } = this._node(profileKey, nodeKey_);
    profile.nodes = profile.nodes.filter((n) => n.id !== node.id);
    profile.edges = profile.edges.filter((e) => e.from.node !== node.id && e.to.node !== node.id);
    delete (this.levels[profile.id]?.nodes || {})[node.id];
    if (source === 'user') this._userHidden.set(`${profile.id}|${nodeKey(node)}`, Date.now());
    profile.updatedAt = Date.now();
    this._changed();
    return { removed: node.id };
  }

  /** 用户删除记忆是否仍在有效期（默认 60s：删除后短期内不复活，活动仍在则之后恢复）。 */
  isUserHidden(profileId, key, ttlMs = 60000) {
    const ts = this._userHidden.get(`${profileId}|${key}`);
    if (ts === undefined) return false;
    if (Date.now() - ts >= ttlMs) {
      this._userHidden.delete(`${profileId}|${key}`);
      return false;
    }
    return true;
  }

  resolveNode(profile, key) {
    if (!key) return null;
    const byId = profile.nodes.filter((n) => n.id.startsWith(key));
    if (byId.length === 1) return byId[0];
    const idx = Number(key);
    if (Number.isInteger(idx) && idx >= 1 && idx <= profile.nodes.length) return profile.nodes[idx - 1];
    const byName = profile.nodes.filter((n) => {
      const label = n.type === 'processor' ? n.params?.name : n.ref?.name;
      return label && label.toLowerCase() === String(key).toLowerCase();
    });
    if (byName.length === 1) return byName[0];
    return null;
  }

  /** 全局查找节点（录音等跨 profile 操作用）。 */
  findNode(nodeId) {
    for (const profile of this.profiles.values()) {
      const node = profile.nodes.find((n) => n.id === nodeId);
      if (node) return { profile, node };
    }
    return null;
  }

  /* ---------------- edges（声道级连线） ---------------- */

  addEdge(profileKey, spec = {}) {
    const profile = this._profile(profileKey);
    const edge = createEdge(spec);
    const byId = new Map(profile.nodes.map((n) => [n.id, n]));
    const from = byId.get(edge.from.node);
    const to = byId.get(edge.to.node);
    if (!from) throw new Error(`node not found: ${edge.from.node}`);
    if (!to) throw new Error(`node not found: ${edge.to.node}`);
    if (to.kind === 'application') {
      // 直连送音不可实现：macOS 无进程音频注入 API，喂给录音应用只能经环回虚拟设备
      // 中转（实际信号路径与直连线不符）—— 拒绝建立该连线
      throw new Error(`无法直接向应用「${to.ref?.name || to.id}」的采集端送数据：系统不支持进程音频注入（经环回虚拟设备中转与直连语义不符）`);
    }
    if (edge.midi || midiOutCount(from) > 0) {
      // MIDI 连线：midi/seq 源 → 乐器插件（各 1 个 MIDI 端口；从 midi 类节点拉出恒为 MIDI 语义）。
      // 环不可能（midi/seq 节点无输入端口），端口越界检查无意义 —— 只查端点类型与重复。
      if (midiOutCount(from) === 0) throw new Error('MIDI 连线的源必须是 MIDI 设备或音序器节点');
      if (midiInCount(to) === 0) throw new Error(`「${to.params?.name || to.ref?.name || to.kind}」不接收 MIDI（只有乐器插件有 MIDI 输入端口）`);
      edge.midi = true;
      if (profile.edges.some((e) => e.midi && e.from.node === edge.from.node && e.to.node === edge.to.node)) throw new Error('连线已存在');
    } else {
      if (outPortCount(from) === 0) throw new Error(`${from.kind} 节点没有输出端口`);
      if (inPortCount(to) === 0) throw new Error(`${to.kind} 节点没有输入端口`);
      if (edge.from.ch >= outPortCount(from)) throw new Error(`源端口越界: ${edge.from.ch}（共 ${outPortCount(from)} 个输出端口）`);
      if (edge.to.ch >= inPortCount(to)) throw new Error(`目标端口越界: ${edge.to.ch}（共 ${inPortCount(to)} 个输入端口）`);
      if (profile.edges.some((e) => edgeKey(e) === edgeKey(edge))) throw new Error('连线已存在');
      if (this._reaches(profile, edge.to.node, edge.from.node)) {
        throw new Error('adding this edge would create a feedback loop');
      }
    }
    profile.edges.push(edge);
    // 用户在自动节点上连线 = 采纳：置 pinned，自动生命周期不再回收
    for (const n of [from, to]) {
      if (n.params?.origin === 'auto') {
        n.params.pinned = true;
        this._userHidden.delete(`${profile.id}|${nodeKey(n)}`);
      }
    }
    profile.updatedAt = Date.now();
    this._changed();
    return edge;
  }

  /** 连线属性更新：muted（点击连线 静音/恢复）；mod 线另支持 invert（反相）。 */
  updateEdge(profileKey, edgeKey_, patch = {}) {
    const profile = this._profile(profileKey);
    const target = this._findEdge(profile, edgeKey_);
    if (!target) throw new Error(`edge not found: ${JSON.stringify(edgeKey_)}`);
    if (patch.muted !== undefined) {
      const unmuting = target.muted === true && !patch.muted;
      if (unmuting) {
        // 解除静音 = 加一条活跃边：重跑可达性检测。成环检测有意忽略静音边
        // （加边时放行），不重查的话「静音 A→B → 连 B→A → 取消静音」就把反馈环
        // 编进音频核（可能啸叫），打破引擎「拒绝成环」的不变量（audit B2）。
        const others = { edges: profile.edges.filter((e) => e !== target) };
        if (this._reaches(others, target.to.node, target.from.node)) {
          throw new Error('unmuting this edge would create a feedback loop');
        }
      }
      target.muted = !!patch.muted;
    }
    profile.updatedAt = Date.now();
    this._changed();
    return target;
  }

  removeEdge(profileKey, edgeSpec) {
    const profile = this._profile(profileKey);
    const target = this._findEdge(profile, edgeSpec);
    if (!target) throw new Error(`edge not found: ${JSON.stringify(edgeSpec)}`);
    profile.edges = profile.edges.filter((e) => e.id !== target.id);
    profile.updatedAt = Date.now();
    this._changed();
    return { removed: target.id };
  }

  _findEdge(profile, edgeSpec) {
    if (typeof edgeSpec === 'string') {
      return profile.edges.find((e) => e.id === edgeSpec || e.id.startsWith(edgeSpec)) || null;
    }
    if (edgeSpec && edgeSpec.from && edgeSpec.to) {
      const key = edgeKey({ from: edgeSpec.from, to: edgeSpec.to });
      return profile.edges.find((e) => edgeKey(e) === key) || null;
    }
    return null;
  }

  /* ---------------- undo / redo（画布操作可逆化，快照式） ---------------- */

  /** 用户发起的图变更前调用：压入该 profile 当前态的深拷贝。
   *  返回入栈后的栈深（供变更失败时 discardUndoAbove 回退）。 */
  captureUndo(profileKey) {
    const profile = this._profile(profileKey);
    const top = this._undoStack[this._undoStack.length - 1];
    if (top && top.profileId === profile.id && Date.now() - top.at < 600) {
      top.at = Date.now(); // 窗口顺延：批删期间的连续请求持续合并为一步
      return this._undoStack.length;
    }
    const redoBackup = this._redoStack.splice(0); // 新用户操作使 redo 失效（失败时经 discard 恢复）
    this._undoStack.push({ profileId: profile.id, snap: this._cloneProfile(profile), at: Date.now(), redoBackup });
    if (this._undoStack.length > RoutingEngine.UNDO_LIMIT) this._undoStack.shift();
    return this._undoStack.length;
  }

  undoDepth() { return this._undoStack.length; }
  redoDepth() { return this._redoStack.length; }

  /** 变更抛错时回退栈（含恢复被清空的 redo）—— 失败的操作不应消耗撤销历史。 */
  discardUndoAbove(depth) {
    while (this._undoStack.length > depth) {
      const entry = this._undoStack.pop();
      if (entry.redoBackup && entry.redoBackup.length) this._redoStack = entry.redoBackup;
    }
  }

  _cloneProfile(p) { return JSON.parse(JSON.stringify(p)); }

  /** 撤销最近一步用户操作（跨 profile 全局历史）。恢复是整 profile 快照回放：
   *  级联删边、pruneEdges、采纳置 pinned 等联动全部随之还原；期间 AutoLife 的
   *  自动增删若被一并回退，下轮 reconcile 会按活动自行补回（自愈）。 */
  undo() {
    const entry = this._undoStack.pop();
    if (!entry) return { undone: false };
    const cur = this.profiles.get(entry.profileId);
    if (!cur) return this.undo(); // profile 已删：该步作废，继续弹
    this._redoStack.push({ profileId: entry.profileId, snap: this._cloneProfile(cur) });
    this._restoreProfile(entry.profileId, entry.snap);
    return { undone: true, profileId: entry.profileId };
  }

  redo() {
    const entry = this._redoStack.pop();
    if (!entry) return { redone: false };
    const cur = this.profiles.get(entry.profileId);
    if (!cur) return this.redo();
    this._undoStack.push({ profileId: entry.profileId, snap: this._cloneProfile(cur), at: 0, redoBackup: [] });
    this._restoreProfile(entry.profileId, entry.snap);
    return { redone: true, profileId: entry.profileId };
  }

  _restoreProfile(profileId, snap) {
    this.profiles.set(profileId, snap);
    this._changed(); // SSE 广播 + 持久化（GUI 收 profiles 事件自动重渲染）
  }

  /* ---------------- levels（由 audio core 回填） ---------------- */

  levelsSnapshot() {
    return JSON.parse(JSON.stringify(this.levels));
  }

  /** 供 GUI/调试：从 levels 派生每个节点的 in/out RMS。 */
  tap(profileKey) {
    const profile = this._profile(profileKey);
    const lv = this.levels[profile.id]?.nodes || {};
    const nodes = {};
    for (const node of profile.nodes) {
      const e = lv[node.id] || { in: 0, out: 0 };
      nodes[node.id] = { id: node.id, kind: node.kind, in: e.in || 0, out: e.out || 0 };
    }
    return { profileId: profile.id, nodes };
  }

  snapshot() {
    return {
      version: CONFIG_VERSION,
      profiles: JSON.parse(JSON.stringify([...this.profiles.values()])),
      meta: JSON.parse(JSON.stringify(this.meta || {})),
      blocks: JSON.parse(JSON.stringify([...this.blocks.values()])),
    };
  }

  /* ---------------- Block 库（v14）：子图抽象 ---------------- */

  listBlocks() {
    return [...this.blocks.values()].map((b) => ({
      id: b.id, name: b.name, nodes: b.nodes.length,
      inputs: b.inputs.length, outputs: b.outputs.length,
      midiIns: (b.midiIns || []).length,
      createdAt: b.createdAt,
    }));
  }

  getBlockDef(id) {
    return this.blocks.get(id) || null;
  }

  /** 画布多选 → 存为 Block：抽取所选节点与两端都在选择内的连线（三种线全收），
   *  坐标归一到 0 基准，端口自动推导。定义入库并返回。 */
  saveBlockFromSelection(profileKey, nodeIds, name) {
    const profile = this._profile(profileKey);
    const n = String(name || '').trim();
    if (!n) throw new Error('Block 名称不能为空');
    const ids = [...new Set(nodeIds || [])];
    if (!ids.length) throw new Error('至少选择一个节点');
    const nodes = [];
    for (const id of ids) {
      const node = profile.nodes.find((x) => x.id === id);
      if (!node) throw new Error(`node not found: ${id}`);
      if (!BLOCK_INNER_KINDS.includes(node.kind)) {
        throw new Error(`「${node.params?.name || node.ref?.name || node.kind}」不能进入 Block（仅 ${BLOCK_INNER_KINDS.join('/')}；设备/应用/MIDI 设备是全局资源，Block v1 不嵌套）`);
      }
      nodes.push(JSON.parse(JSON.stringify(node)));
    }
    const idSet = new Set(ids);
    const edges = profile.edges
      .filter((e) => idSet.has(e.from.node) && idSet.has(e.to.node))
      .map((e) => JSON.parse(JSON.stringify(e)));
    // 坐标归一（解散/子画布编辑的相对布局基准）
    const minX = Math.min(...nodes.map((x) => x.x ?? 0));
    const minY = Math.min(...nodes.map((x) => x.y ?? 0));
    for (const node of nodes) {
      node.x = (node.x ?? 0) - minX;
      node.y = (node.y ?? 0) - minY;
      delete node.params.origin; // 库内定义与画布生命周期无关
      delete node.params.pinned;
    }
    const ports = deriveBlockPorts(nodes, edges);
    const def = { id: makeId('blk'), name: n, nodes, edges, ...ports, createdAt: Date.now() };
    this.blocks.set(def.id, def);
    this._changed();
    return def;
  }

  /** 导入 Block 定义（.wwblock JSON）：校验结构与 kinds，端口重推导（不信任外来端口表），
   *  id 重生成、重名加序号。 */
  importBlockDef(spec = {}) {
    if (!spec || !Array.isArray(spec.nodes) || !Array.isArray(spec.edges)) {
      throw new Error('invalid block payload: expect {name, nodes[], edges[]}');
    }
    if (spec.nodes.length > 50 || spec.edges.length > 500) throw new Error('block too large: max 50 nodes / 500 edges');
    for (const node of spec.nodes) {
      if (!node || typeof node.id !== 'string' || !BLOCK_INNER_KINDS.includes(node.kind)) {
        throw new Error(`Block 内不允许 ${node?.kind ?? '?'} 节点`);
      }
    }
    const nodes = JSON.parse(JSON.stringify(spec.nodes));
    const nodeIds = new Set(nodes.map((x) => x.id));
    const edges = JSON.parse(JSON.stringify(spec.edges.filter((e) => e?.from?.node && e?.to?.node && nodeIds.has(e.from.node) && nodeIds.has(e.to.node))));
    const ports = deriveBlockPorts(nodes, edges);
    let name = String(spec.name || 'Block').trim() || 'Block';
    const names = new Set([...this.blocks.values()].map((b) => b.name));
    if (names.has(name)) {
      let i = 2;
      while (names.has(`${name} ${i}`)) i++;
      name = `${name} ${i}`;
    }
    const def = { id: makeId('blk'), name, nodes, edges, ...ports, createdAt: Date.now() };
    this.blocks.set(def.id, def);
    this._changed();
    return def;
  }

  removeBlock(id) {
    if (!this.blocks.has(id)) throw new Error(`block not found: ${id}`);
    this.blocks.delete(id);
    this._changed(); // 已放置的实例内嵌定义副本，不受删库影响（自包含）
    return { removed: id };
  }

  /** 库 → 画布：实例节点内嵌定义副本（自包含）。 */
  placeBlock(profileKey, blockId, { x, y } = {}) {
    const def = this.blocks.get(blockId);
    if (!def) throw new Error(`block not found: ${blockId}`);
    return this.addNode(profileKey, { kind: 'block', block: def, x, y });
  }

  /** 解散 Block 回画布（v1 编辑路径：解散 → 改 → 重存）：内部节点以新 id 落回画布
   *  （位置 = Block 位置 + 归一坐标），内部线全数重建，外部线按端口映射改接。 */
  dissolveBlock(profileKey, nodeKey_) {
    const { profile, node } = this._node(profileKey, nodeKey_);
    if (node.kind !== 'block') throw new Error('只有 Block 节点可以解散');
    const def = node.block || { nodes: [], edges: [], inputs: [], outputs: [], midiIns: [] };
    const idMap = new Map();
    const placed = [];
    for (const inner of def.nodes) {
      const clone = JSON.parse(JSON.stringify(inner));
      clone.id = makeId('nd');
      clone.params.origin = 'manual';
      clone.params.pinned = true;
      clone.x = (node.x ?? 0) + (inner.x ?? 0);
      clone.y = (node.y ?? 0) + (inner.y ?? 0);
      idMap.set(inner.id, clone.id);
      placed.push(clone);
    }
    const newEdges = [];
    for (const e of def.edges) {
      const clone = JSON.parse(JSON.stringify(e));
      clone.id = makeId('ed');
      clone.from.node = idMap.get(e.from.node);
      clone.to.node = idMap.get(e.to.node);
      newEdges.push(clone);
    }
    // 外部线改接（与编译期展开同映射规则）
    const port = (list, i) => (list[i] ? { node: idMap.get(list[i].node), ch: list[i].ch ?? 0 } : null);
    for (const e of profile.edges) {
      if (e.from.node !== node.id && e.to.node !== node.id) continue;
      const clone = JSON.parse(JSON.stringify(e));
      clone.id = makeId('ed');
      if (e.from.node === node.id) {
        if (e.midi) continue; // Block 无 MIDI 出口
        const m = port(def.outputs, e.from.ch);
        if (!m) continue;
        clone.from = m;
      }
      if (e.to.node === node.id) {
        if (e.midi) {
          for (const mi of def.midiIns || []) {
            const fan = JSON.parse(JSON.stringify(clone));
            fan.id = makeId('ed');
            fan.to = { node: idMap.get(mi.node), ch: 0 };
            newEdges.push(fan);
          }
          continue;
        }
        const m = port(def.inputs, e.to.ch);
        if (!m) continue;
        clone.to = { node: m.node, ch: m.ch };
      }
      newEdges.push(clone);
    }
    profile.nodes = profile.nodes.filter((x) => x.id !== node.id).concat(placed);
    profile.edges = profile.edges.filter((e) => e.from.node !== node.id && e.to.node !== node.id).concat(newEdges);
    profile.updatedAt = Date.now();
    this._changed();
    return { removed: node.id, nodes: placed.map((x) => x.id) };
  }

  /* ---------------- internals ---------------- */


  /** True if `from` 经由现有连线可达 `to`（用于加边防环）。 */
  _reaches(profile, fromId, toId) {
    const adj = new Map();
    for (const e of profile.edges) {
      if (e.muted) continue; // 静音边不参与环判定（编译期已被跳过）
      if (!adj.has(e.from.node)) adj.set(e.from.node, []);
      adj.get(e.from.node).push(e.to.node);
    }
    const seen = new Set();
    const stack = [fromId];
    while (stack.length) {
      const cur = stack.pop();
      if (cur === toId) return true;
      if (seen.has(cur)) continue;
      seen.add(cur);
      for (const next of adj.get(cur) || []) stack.push(next);
    }
    return false;
  }

  _profile(key) {
    const profile = this.resolveProfile(key);
    if (!profile) throw new Error(`profile not found: ${key}`);
    return profile;
  }

  _node(profileKey, nodeKey_) {
    const profile = this._profile(profileKey);
    const node = this.resolveNode(profile, nodeKey_);
    if (!node) throw new Error(`node not found: ${nodeKey_}`);
    return { profile, node };
  }

  _changed(meta) {
    this.emit('profiles', this.snapshot(), meta);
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
    this.flushSync();
  }
}

export { makeId };
