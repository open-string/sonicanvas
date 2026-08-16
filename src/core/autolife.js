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
 * 回收规则：活动停止即移除未采纳的 auto 节点；用户在其上连线 = 采纳
 * （engine.addEdge 置 pinned）；用户手动删除的 ref 本会话不再自动重建
 * （engine._userHidden）。
 */
const RECONCILE_MS = 5000;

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
    const apps = this.core.appList || [];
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
        // 只在生效 Profile 上添加自动节点；未生效 Profile 上的遗留 auto 节点统一回收
        const desired = isActive ? this._desired(profile) : new Map();
        const existing = new Map(profile.nodes.map((n) => [nodeKey(n), n]));

        // 1) 缺失的自动节点（用户删除过的 ref 跳过）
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
            this.engine.addNode(profile.id, { ...body, origin: 'auto', y: this._laneY(profile, _lane ?? 36) });
            this.log(`autolife: + ${key}`);
          } catch (err) {
            if (!/已存在/.test(err.message)) this.log(`autolife add ${key}: ${err.message}`);
          }
        }

        // 2) 活动停止/未生效的自动节点回收（pinned=用户采纳，永不回收）
        for (const node of [...profile.nodes]) {
          if (node.params?.origin !== 'auto' || node.params?.pinned) continue;
          const key = nodeKey(node);
          if (desired.has(key)) continue;
          if (this.engine.isUserHidden(profile.id, key)) continue;
          try {
            this.engine.removeNode(profile.id, node.id, { source: 'auto' });
            this.log(`autolife: - ${key}`);
          } catch (err) {
            this.log(`autolife remove ${key}: ${err.message}`);
          }
        }
      }
    } finally {
      this._running = false;
    }
  }
}
