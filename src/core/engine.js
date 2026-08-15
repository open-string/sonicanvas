import { EventEmitter } from 'node:events';
import {
  CONFIG_VERSION,
  createProfile,
  createNode,
  createEdge,
  edgeKey,
  inPortCount,
  outPortCount,
  pruneEdges,
  migrateState,
  FILTER_TYPES,
} from './model.js';
import { Store } from './store.js';
import { id as makeId } from './util.js';

/**
 * 路由引擎 v3 —— 纯控制面。
 *
 * 所有 DSP（混音、滤波、录音、tone）都在 Swift 常驻核（ww-audio core）
 * 内执行；本类只负责：profile 图（节点 + 声道级连线）的事实源、
 * 校验（端口越界/成环/重复）、持久化与事件广播。
 * levels 由 AudioCore 从核 meters 回填（无核时为空 —— 仅配置模式）。
 */
export class RoutingEngine extends EventEmitter {
  constructor({ home } = {}) {
    super();
    this.home = home;
    this.profiles = new Map();
    this.meta = {};
    this.levels = {}; // profileId -> {nodes: {nodeId: {in, out}}}（由 audio core 回填）
    this.store = home ? new Store(home) : null;

    if (this.store) {
      const state = this.store.load();
      if ((state.version === CONFIG_VERSION || Array.isArray(state.profiles)) && Array.isArray(state.profiles)) {
        for (const p of state.profiles) {
          if (p && p.id && Array.isArray(p.nodes) && Array.isArray(p.edges)) this.profiles.set(p.id, p);
        }
        if (state.meta && typeof state.meta === 'object') this.meta = state.meta;
      } else if (Array.isArray(state.devices)) {
        // v1 配置（devices + sources + channelMap）一次性迁移为 profile 图
        const migrated = migrateState(state);
        for (const p of migrated.profiles) this.profiles.set(p.id, p);
        this.meta = migrated.meta;
      }
    }

    this._saveTimer = null;
  }

  /* ---------------- profiles ---------------- */

  addProfile(spec = {}) {
    const profile = createProfile(spec);
    this.profiles.set(profile.id, profile);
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
    if (patch.enabled !== undefined) profile.enabled = !!patch.enabled;
    profile.updatedAt = Date.now();
    this._changed();
    return profile;
  }

  removeProfile(profileKey) {
    const profile = this._profile(profileKey);
    this.profiles.delete(profile.id);
    delete this.levels[profile.id];
    this._changed();
    return { removed: profile.id };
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

  addNode(profileKey, spec = {}) {
    const profile = this._profile(profileKey);
    const node = createNode(spec);
    profile.nodes.push(node);
    profile.updatedAt = Date.now();
    this._changed();
    return node;
  }

  updateNode(profileKey, nodeKey, patch = {}) {
    const { profile, node } = this._node(profileKey, nodeKey);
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
    if (patch.x !== undefined) node.x = Math.round(Number(patch.x) || 0);
    if (patch.y !== undefined) node.y = Math.round(Number(patch.y) || 0);
    if (patch.channels !== undefined) {
      const ch = Math.round(Number(patch.channels));
      if (!Number.isInteger(ch) || ch < 1 || ch > 64) throw new Error('channels must be an integer between 1 and 64');
      node.channels = ch;
    }
    if (patch.inChannels !== undefined && node.type === 'processor') {
      const ch = Math.round(Number(patch.inChannels));
      if (!Number.isInteger(ch) || ch < 1 || ch > 64) throw new Error('inChannels must be an integer between 1 and 64');
      node.inChannels = ch;
    }
    if (patch.channels !== undefined || patch.inChannels !== undefined) pruneEdges(profile);
    profile.updatedAt = Date.now();
    this._changed();
    return node;
  }

  removeNode(profileKey, nodeKey) {
    const { profile, node } = this._node(profileKey, nodeKey);
    profile.nodes = profile.nodes.filter((n) => n.id !== node.id);
    profile.edges = profile.edges.filter((e) => e.from.node !== node.id && e.to.node !== node.id);
    delete (this.levels[profile.id]?.nodes || {})[node.id];
    profile.updatedAt = Date.now();
    this._changed();
    return { removed: node.id };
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
    if (outPortCount(from) === 0) throw new Error(`${from.kind} 节点没有输出端口`);
    if (inPortCount(to) === 0) throw new Error(`${to.kind} 节点没有输入端口`);
    if (edge.from.ch >= outPortCount(from)) throw new Error(`源端口越界: ${edge.from.ch}（共 ${outPortCount(from)} 个输出端口）`);
    if (edge.to.ch >= inPortCount(to)) throw new Error(`目标端口越界: ${edge.to.ch}（共 ${inPortCount(to)} 个输入端口）`);
    if (profile.edges.some((e) => edgeKey(e) === edgeKey(edge))) throw new Error('连线已存在');
    if (this._reaches(profile, edge.to.node, edge.from.node)) {
      throw new Error('adding this edge would create a feedback loop');
    }
    profile.edges.push(edge);
    profile.updatedAt = Date.now();
    this._changed();
    return edge;
  }

  removeEdge(profileKey, edgeSpec) {
    const profile = this._profile(profileKey);
    let target = null;
    if (typeof edgeSpec === 'string') {
      target = profile.edges.find((e) => e.id === edgeSpec || e.id.startsWith(edgeSpec));
    }
    if (!target && edgeSpec && edgeSpec.from && edgeSpec.to) {
      const key = edgeKey({ from: edgeSpec.from, to: edgeSpec.to });
      target = profile.edges.find((e) => edgeKey(e) === key);
    }
    if (!target) throw new Error(`edge not found: ${JSON.stringify(edgeSpec)}`);
    profile.edges = profile.edges.filter((e) => e.id !== target.id);
    profile.updatedAt = Date.now();
    this._changed();
    return { removed: target.id };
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
    return { version: CONFIG_VERSION, profiles: JSON.parse(JSON.stringify([...this.profiles.values()])), meta: JSON.parse(JSON.stringify(this.meta || {})) };
  }

  /* ---------------- internals ---------------- */

  /** True if `from` 经由现有连线可达 `to`（用于加边防环）。 */
  _reaches(profile, fromId, toId) {
    const adj = new Map();
    for (const e of profile.edges) {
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

  _node(profileKey, nodeKey) {
    const profile = this._profile(profileKey);
    const node = this.resolveNode(profile, nodeKey);
    if (!node) throw new Error(`node not found: ${nodeKey}`);
    return { profile, node };
  }

  _changed() {
    this.emit('profiles', this.snapshot());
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
