import { nodeKey } from './model.js';
import { freeSpot as freeSpotImpl } from './placement.js';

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
 *   - 用户手动删除的 ref 60s 内不自动重建（engine._userHidden TTL，README 同义）；
 *     超时后活动仍在则恢复自动管理（自动节点重新上画布）。
 */
const RECONCILE_MS = 5000;
const freeSpot = (profile, x, y) => freeSpotImpl(profile.nodes, x, y);
/** sonicanvas 自身进程（node / sc-audio / Sonicanvas 壳）—— 与 GUI 的 SELF_APP_RE 同源；
 *  偏好 selfNode=false（默认）时 AutoLife 也不为其建自动节点。 */
const SELF_APP_RE = /^(sonicanvas|sc-audio|node)$/i;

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
    const slug = (name) => 'hw_' + String(name || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_|_$/g, '') + '_in';
    const d = this.core.devices.find((x) => x.id === hwId);
    if (!d || !(d.inputs > 0)) return null;
    return { id: slug(d.name), hwId: d.id, name: `${d.name} (Input)`, channels: d.inputs || 2, virtual: /blackhole|loopback|sonicanvas|weave|aggregate/i.test(d.name || '') || !!d.virtual };
  }

  /** 声卡条目（虚拟双向设备 → soundcard 节点 ref）。虚拟环回不再拆两侧节点。 */
  _cardEntry(hwId) {
    const base = (name) => 'hw_' + String(name || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_|_$/g, '');
    const d = this.core.devices.find((x) => x.id === hwId);
    if (!d || !d.virtual || !(d.inputs > 0) || !(d.outputs > 0)) return null;
    return { id: base(d.name), hwId: d.id, uid: d.uid || null, name: d.name, channels: d.inputs || 2 };
  }

  /** 正在被外部进程使用的物理输入设备（running 且非本核采集、非环回/自建聚合）。
   *  这些设备有真实音频流（即使无录音归因），应上画布且不因未采纳/停用而消失。
   *  本核 capture 里属于「Auto 管理的未固定输入节点」的要排除在 captured 之外：
   *  那类 capture 是核为本节点开计量端点的结果，不是用户占用——若照算，会出现
   *  「设备运行 → 加节点 → 核捕获 → 排除 → 移除 → 捕获停 → 设备仍运行 → 再加」
   *  的无限闪烁（实测 MacBook 内置麦克风被系统侧持续持有时）。 */
  _runningInputs() {
    const autoInputIds = new Set();
    for (const profile of this.engine.profiles.values()) {
      for (const n of profile.nodes) {
        if (n.kind === 'input' && !n.params?.pinned) autoInputIds.add(n.id);
      }
    }
    const captured = new Set();
    for (const s of (this.core.coreSources?.values() || [])) {
      if (s.method === 'capture.start' && !autoInputIds.has(String(s.params?.key || ''))) {
        captured.add(Number(s.params?.hwId));
      }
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
    const slug = (name) => 'hw_' + String(name || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_|_$/g, '') + '_out';
    const d = this.core.devices.find((x) => x.id === hwId);
    if (!d || !(d.outputs > 0)) return null;
    return { id: slug(d.name), hwId: d.id, name: `${d.name} (Output)`, channels: d.outputs || 2 };
  }

  /** 计算当前应存在的自动节点集合：key → 添加 spec。
   *  有音频流的节点都要上画布：播放应用 → 其全部播放去向设备；录音应用 → 其全部
   *  录音来源声卡（含环回——送音/sysroute 场景音频流确实存在）；有播放时的默认输出。 */
  _desired(profile) {
    const desired = new Map();
    // 偏好 selfNode=false（默认）：sonicanvas 自身进程不上画布（与 GUI 过滤同源）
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
        // 录音来源只认进程设备列表（CoreAudio 'pdv#'）；虚拟双向设备 = 声卡节点
        const realHw = (a.inputDevices || []).map(Number);
        for (const info of (a.inputDeviceInfo || []).slice(0, 4)) {
          if (!realHw.includes(Number(info.id))) continue;
          const card = this._cardEntry(Number(info.id));
          if (card) {
            desired.set(`soundcard|${card.id}`, {
              kind: 'soundcard', device: { id: card.id, name: card.name, uid: card.uid || undefined },
              channels: card.channels, x: 780, _lane: 780,
            });
            continue;
          }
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
          const card = this._cardEntry(Number(info.id));
          if (card) {
            desired.set(`soundcard|${card.id}`, {
              kind: 'soundcard', device: { id: card.id, name: card.name, uid: card.uid || undefined },
              channels: card.channels, x: 780, _lane: 780,
            });
            continue;
          }
          const entry = this._outputEntry(Number(info.id));
          if (!entry) continue;
          desired.set(`device|${entry.id}`, {
            kind: 'device', device: { id: entry.id, name: entry.name }, channels: entry.channels, x: 780, _lane: 780,
          });
        }
      }
    }
    if (anyPlaying && this.core.defaults?.output != null) {
      const card = this._cardEntry(this.core.defaults.output);
      if (card) {
        desired.set(`soundcard|${card.id}`, {
          kind: 'soundcard', device: { id: card.id, name: card.name, uid: card.uid || undefined },
          channels: card.channels, x: 780, _lane: 780,
        });
      } else {
        const entry = this._outputEntry(this.core.defaults.output);
        if (entry) {
          desired.set(`device|${entry.id}`, {
            kind: 'device', device: { id: entry.id, name: entry.name }, channels: entry.channels, x: 780, _lane: 780,
          });
        }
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
    // Profile 被删光但仍有音频活动 → 自动补建一个 Profile 承载动态节点（不激活：
    // 激活即改变系统路由，违背「删除 = 全部还原」的预期；画布仍动态响应系统活动）。
    // 静默系统不补建 —— 空画布由 GUI 引导新建。
    if (this.engine.profiles.size === 0 && this._desired(null).size > 0) {
      const created = this.engine.addProfile({ name: 'Profile 1', autolife: true });
      this.log(`autolife: + profile ${created.name}（无 Profile 时承载动态节点，未激活）`);
    }
    for (const profile of this.engine.profiles.values()) {
      const isActive = profile.id === activeId;
      // 系统活动（desired）与 Profile 无关：自动节点的存在 ⇔ 活动存在。
      // 添加发生在生效 Profile；无生效 Profile 且仅剩唯一一个时，autolife 补建的图
      // 或有内容的图（用户建好后手动停用）继续呈现动态节点 —— 画布始终反映系统实时
      // 活动；不激活 = 不路由。全新空白图例外：用户新建未生效的配置保持干净启动页
      //（GUI 在首次落节点/连线时自动激活），不往里铺系统节点。
      // 回收（活动停止）对所有 Profile 一致 —— 停用配置上正在使用的节点因仍在 desired 中而保留。
      const canAdd = isActive
        || (activeId == null && this.engine.profiles.size === 1 && (profile.autolife || profile.nodes.length > 0));
      const desired = this._desired(profile);
      const existing = new Map(profile.nodes.map((n) => [nodeKey(n), n]));

      // 1) 添加缺失的自动节点（生效或唯一未生效 Profile；用户删除记忆优先）
      if (canAdd) {
          for (const [key, spec] of desired) {
            if (existing.has(key)) {
              // 录音来源/声卡通道数变化 → 同步端口数（无连线时 pruneEdges 安全）
              const node = existing.get(key);
              if ((spec.kind === 'input' || spec.kind === 'soundcard') && spec.channels && node.channels !== spec.channels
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
        //    pinned / 有连线（采纳）/ 插件节点永不自动移除。tone/system 是非活动驱动的
        //    常驻源（信号发生器 / sysroute 系统源），不参与活动回收。
        for (const node of [...profile.nodes]) {
          if (node.type === 'processor' || node.kind === 'tone' || node.kind === 'system') continue;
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
