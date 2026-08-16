import { nodeKey } from './model.js';

/**
 * AutoLife — 自动节点生命周期（服务端裁决，GUI 只渲染）。
 *
 * 依据音频核的系统状态（应用播放/录音、录音来源声卡、播放去向设备、默认输出），
 * 在「生效中的 Profile」上自动增删节点（有音频流的节点都要上画布）：
 *   - 正在发声/录音的应用          → application 节点（origin=auto）
 *   - 录音应用正在使用的声卡        → input 节点（origin=auto，含环回）
 *   - 播放应用的全部播放去向设备    → device 节点（origin=auto）
 *   - 有应用发声时的系统默认输出    → device 节点（origin=auto，红色原声连线的兜底落点）
 *
 * 生命周期规则（v10.4 统一）：
 *   - 设备/应用节点（手动或自动来源一致）：未 pin 且无连线时，存在 ⇔ 活动存在（desired）——
 *     活动在 → 保留（含停用配置，正在被使用的节点不因停用而消失）；活动停止 → 立即移除。
 *   - pinned / 有连线 = 采纳，永不自动移除；插件节点（mixer/filter/recorder）手动管理。
 *   - 自动添加仍只在生效 Profile；回收对所有 Profile 一致。
 *   - 用户手动删除的 ref 本会话不再自动重建（engine._userHidden）。
 */
const RECONCILE_MS = 5000;
const NODE_GAP = 14; // 节点间呼吸间距（与 GUI placeFree 同源语义）

/** 节点尺寸估计（服务端无 DOM，按类型估；与 GUI nodeSize 一致）。 */
const estW = (n) => (n.type === 'processor' ? 216 : 230);
const estH = (n) => n.kind === 'application' ? 230 : n.kind === 'mixer' ? 150 + (n.inChannels || 2) * 26
  : n.kind === 'recorder' ? 140 : n.kind === 'filter' ? 170 : 160;
const rectsOverlapGap = (a, b) =>
  a.x < b.x + b.w + NODE_GAP && b.x < a.x + a.w + NODE_GAP && a.y < b.y + b.h + NODE_GAP && b.y < a.y + a.h + NODE_GAP;

/** 自动节点落位：期望泳道位置被占（高度不一/手动拖动过的节点都可能挡路）时扫描空位，
 *  不覆盖既有节点 —— 与 GUI 的 placeFree/findFreeSpot 同一套算法。 */
function freeSpot(profile, x, y) {
  const size = { w: 230, h: 200 };
  const others = profile.nodes.map((n) => ({ x: n.x ?? 0, y: n.y ?? 0, w: estW(n), h: estH(n) }));
  const freeAt = (px, py) => px >= 0 && py >= 0 && !others.some((o) => rectsOverlapGap({ x: px, y: py, ...size }, o));
  if (freeAt(x, y)) return { x, y };
  for (let d = 40; d <= 4000; d += 40) {
    for (const c of [
      { x, y: y + d },
      { x: x + size.w + NODE_GAP + 220, y: y + Math.max(0, d - 40) },
      { x: x - size.w - NODE_GAP - 220, y: y + Math.max(0, d - 40) },
    ]) {
      if (freeAt(c.x, c.y)) return { x: Math.round(c.x), y: Math.round(c.y) };
    }
  }
  return { x, y: y + 4000 };
}
/** wavway 自身进程（node / ww-audio / Wavway 壳）—— 与 GUI 的 SELF_APP_RE 同源；
 *  偏好 selfNode=false（默认）时 AutoLife 也不为其建自动节点。 */
const SELF_APP_RE = /^(wavway|ww-audio|node)$/i;

export class AutoLife {
  constructor(engine, core, { logger = () => {} } = {}) {
    this.engine = engine;
    this.core = core; // AudioCore（可能为 null —— 仅配置模式，自动生命周期停用）
    this.log = logger;
    this._timer = null;
    this._pending = false;
    this._running = false;
  }

  start() {
    if (!this.core || this._timer) return;
    this.engine.on('apps', () => this.schedule());
    this.engine.on('ambient', () => this.schedule());
    this._timer = setInterval(() => this.schedule(), RECONCILE_MS);
    this._timer.unref?.();
  }

  stop() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
  }

  /** 合并短时间内的多次触发（音量拖动等连发事件不逐个跑全量裁决）。 */
  schedule() {
    if (!this.core?.ready) return;
    if (this._pending) return;
    this._pending = true;
    setTimeout(() => {
      this._pending = false;
      this.reconcile().catch((err) => this.log(`autolife error: ${err.message}`));
    }, 400).unref?.();
  }

  /** 输入表条目（设备 hwId → GUI 侧 input ref）。 */
  _inputEntry(hwId) {
    const slug = (name) => 'hw_' + String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') + '_in';
    const d = this.core.devices.find((x) => x.id === hwId);
    if (!d || !(d.inputs > 0)) return null;
    return { id: slug(d.name), hwId: d.id, name: `${d.name} (Input)`, channels: d.inputs || 2, virtual: /blackhole|loopback|wavway|weave|aggregate/i.test(d.name || '') };
  }

  /** 正在被外部进程使用的物理输入设备（running 且非本核采集、非环回/自建聚合）。
   *  这些设备有真实音频流（即使无录音归因），应上画布且不因未采纳/停用而消失。 */
  _runningInputs() {
    const captured = new Set();
    for (const s of (this.core.coreSources?.values() || [])) {
      if (s.method === 'capture.start') captured.add(Number(s.params?.hwId));
    }
    const out = [];
    for (const d of (this.core.devices || [])) {
      if (!((d.inputs || 0) > 0) || !d.runningInput) continue;
      if (captured.has(Number(d.id))) continue;
      if ((d.outputs || 0) > 0) continue; // 双向设备 = 虚拟驱动形态（WeMeet/Teams/BlackHole…），避免驱动常驻噪声
      const entry = this._inputEntry(Number(d.id));
      if (entry && !entry.virtual) out.push(entry);
    }
    return out;
  }

  _outputEntry(hwId) {
    const slug = (name) => 'hw_' + String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') + '_out';
    const d = this.core.devices.find((x) => x.id === hwId);
    if (!d || !(d.outputs > 0)) return null;
    return { id: slug(d.name), hwId: d.id, name: `${d.name} (Output)`, channels: d.outputs || 2 };
  }

  /** 计算当前应存在的自动节点集合：key → 添加 spec。
   *  有音频流的节点都要上画布：播放应用 → 其全部播放去向设备；录音应用 → 其全部
   *  录音来源声卡（含环回——送音/sysroute 场景音频流确实存在）；有播放时的默认输出。 */
  _desired(profile) {
    const desired = new Map();
    // 偏好 selfNode=false（默认）：wavway 自身进程不上画布（与 GUI 过滤同源）
    const showSelf = this.engine.getPreferences?.().selfNode === true;
    const apps = (this.core.appList || []).filter((a) => showSelf || !SELF_APP_RE.test(String(a.name || '').trim()));
    const anyPlaying = apps.some((a) => a.playing);
    for (const a of apps) {
      if (!(a.audioActive || a.recording)) continue;
      const srcInfo = a.recording ? ((a.inputDeviceInfo || [])[0] ?? null) : null;
      const lane = a.recording ? 390 : 36; // 录音应用居中：左输入设备 → 中应用送音 → 右输出
      desired.set(`application|${a.name}`, {
        kind: 'application', app: a.name, inChannels: srcInfo?.channels || 2, x: lane, _lane: lane,
      });
      if (a.recording) {
        // 录音来源只认进程设备列表（CoreAudio 'pdv#'）
        const realHw = (a.inputDevices || []).map(Number);
        for (const info of (a.inputDeviceInfo || []).slice(0, 4)) {
          if (!realHw.includes(Number(info.id))) continue;
          const entry = this._inputEntry(Number(info.id));
          if (!entry) continue;
          desired.set(`input|${entry.id}`, {
            kind: 'input', device: { id: entry.id, name: entry.name }, channels: entry.channels, x: 36, _lane: 36,
          });
        }
      }
      if (a.playing) {
        // 播放去向设备全部上画布（不只默认输出 —— 红色原声连线按实际去向绘制）
        for (const info of (a.outputDeviceInfo || []).slice(0, 4)) {
          const entry = this._outputEntry(Number(info.id));
          if (!entry) continue;
          desired.set(`device|${entry.id}`, {
            kind: 'device', device: { id: entry.id, name: entry.name }, channels: entry.channels, x: 780, _lane: 780,
          });
        }
      }
    }
    if (anyPlaying && this.core.defaults?.output != null) {
      const entry = this._outputEntry(this.core.defaults.output);
      if (entry) {
        desired.set(`device|${entry.id}`, {
          kind: 'device', device: { id: entry.id, name: entry.name }, channels: entry.channels, x: 780, _lane: 780,
        });
      }
    }
    // 正在被外部进程使用的输入设备（无录音归因也算 —— 有音频流即上画布）
    for (const entry of this._runningInputs()) {
      if (!desired.has(`input|${entry.id}`)) {
        desired.set(`input|${entry.id}`, {
          kind: 'input', device: { id: entry.id, name: entry.name }, channels: entry.channels, x: 36, _lane: 36,
        });
      }
    }
    return desired;
  }

  /** 泳道下一个可用 y：水平带（约一张卡宽）内有节点的都算同泳道，向下堆叠避免重叠。 */
  _laneY(profile, laneX) {
    const ys = profile.nodes.filter((n) => (n.x ?? -1) >= laneX && (n.x ?? -1) < laneX + 240).map((n) => n.y ?? 0);
    return ys.length ? Math.max(...ys) + 172 : 36;
  }

  async reconcile() {
    if (this._running || !this.core?.ready) return;
    this._running = true;
    try {
      const activeId = this.engine.activeProfileId;
      for (const profile of this.engine.profiles.values()) {
        const isActive = profile.id === activeId;
        // 系统活动（desired）与 Profile 无关：自动节点的存在 ⇔ 活动存在。
        // 添加只发生在生效 Profile；回收（活动停止）对所有 Profile 一致 ——
        // 停用配置上正在使用的节点因仍在 desired 中而保留。
        const desired = this._desired(profile);
        const existing = new Map(profile.nodes.map((n) => [nodeKey(n), n]));

        // 1) 添加缺失的自动节点（仅生效 Profile；用户删除记忆优先）
        if (isActive) {
          for (const [key, spec] of desired) {
            if (existing.has(key)) {
              // 录音来源通道数变化 → 同步端口数（无连线时 pruneEdges 安全）
              const node = existing.get(key);
              if (spec.kind === 'input' && spec.channels && node.channels !== spec.channels
                && !profile.edges.some((e) => e.from.node === node.id || e.to.node === node.id)) {
                try {
                  this.engine.updateNode(profile.id, node.id, { channels: spec.channels });
                } catch { /* 并发改动竞态：下一轮再试 */ }
              }
              continue;
            }
            if (this.engine.isUserHidden(profile.id, key)) continue;
            try {
              const { _lane, ...body } = spec;
              const lane = _lane ?? 36;
              const spot = freeSpot(profile, body.x ?? lane, this._laneY(profile, lane));
              this.engine.addNode(profile.id, { ...body, x: spot.x, y: spot.y, origin: 'auto' });
              this.log(`autolife: + ${key}`);
            } catch (err) {
              if (!/已存在/.test(err.message)) this.log(`autolife add ${key}: ${err.message}`);
            }
          }
        }

        // 2) 回收：未 pin 且无连线的设备/应用节点（手动与自动来源一致）—— 活动停止立即移除；
        //    pinned / 有连线（采纳）/ 插件节点永不自动移除。
        for (const node of [...profile.nodes]) {
          if (node.type === 'processor') continue;
          if (node.params?.pinned) continue;
          if (profile.edges.some((e) => e.from.node === node.id || e.to.node === node.id)) continue;
          const key = nodeKey(node);
          if (desired.has(key)) continue; // 活动仍在 —— 保留（含停用配置）
          if (this.engine.isUserHidden(profile.id, key)) continue; // 用户刚删过：不重复动
          try {
            this.engine.removeNode(profile.id, node.id, { source: 'auto' });
            this.log(`autolife: - ${key}（未固定无连线，活动不在）`);
          } catch (err) { this.log(`autolife remove ${key}: ${err.message}`); }
        }
      }
    } finally {
      this._running = false;
    }
  }
}
