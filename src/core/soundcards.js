import { AudioCore } from './audiocore.js';
import { pruneEdges } from './model.js';

/**
 * 声卡节点归一化（虚拟双向设备 input+device 拆分节点 → soundcard 合一节点）。
 *
 * 依据**真实设备表**（core devices，含 virtual/inputs/outputs/uid）判定哪些设备是
 * 虚拟环回声卡 —— 纯模型层无法可靠判定（名字启发式会误伤 USB 声卡）。规则：
 *   - 设备 transport=virtual 且同时有输入+输出流 → 声卡形态
 *   - 同一设备的 input（ref.id = `<base>_in`）与 device（ref.id = `<base>_out`）
 *     两个节点合并为一个 soundcard 节点（保留 device 节点 id —— 播放侧连线不动；
 *     input 节点的出边改挂到合并节点）
 *   - 只有一侧节点（另一侧从未上画布）也转换为 soundcard 形态
 *   - 已是 soundcard 的节点刷新 ref（uid / 设备名同步；通道数跟随设备实际值，
 *     仅在无连线时更新 —— 有连线说明用户在用当前端口布局）
 *
 * 幂等：再次运行无变化。返回是否有改动（调用方决定是否触发持久化事件）。
 */
export function normalizeSoundcards(engine, devices) {
  const cards = (devices || []).filter((d) => d.virtual && (d.inputs || 0) > 0 && (d.outputs || 0) > 0);
  if (!cards.length) return false;
  let changed = false;

  for (const profile of engine.profiles.values()) {
    let profileChanged = false;
    for (const card of cards) {
      const base = AudioCore.slug(card.name);
      if (!base || base === 'hw_') continue;
      const refBase = `${base}`;
      const inId = `${base}_in`;
      const outId = `${base}_out`;

      const inNode = profile.nodes.find((n) => n.kind === 'input' && n.ref?.id === inId);
      const outNode = profile.nodes.find((n) => n.kind === 'device' && n.ref?.id === outId);
      let cardNode = profile.nodes.find((n) => n.kind === 'soundcard' && (n.ref?.id === refBase || (n.ref?.uid && n.ref.uid === card.uid)));

      if (!inNode && !outNode && !cardNode) continue;

      if (!cardNode) {
        // 以播放侧（device）为骨架合并；只有采集侧时以 input 节点为骨架
        const skeleton = outNode || inNode;
        cardNode = skeleton;
        cardNode.kind = 'soundcard';
        cardNode.type = 'soundcard';
        cardNode.ref = {
          id: refBase,
          name: card.name,
          virtual: true,
          ...(card.uid ? { uid: card.uid } : {}),
        };
        // 声卡两侧端口数一致：跟随设备实际输入通道数（与采集端口一致）
        cardNode.channels = Math.max(1, card.inputs || skeleton.channels);
        cardNode.inChannels = cardNode.channels;
        profileChanged = true;
      } else {
        // 已是声卡节点：刷新 ref 元数据（uid 跟随设备；名字不强推 —— 用户可能改过名）
        if (card.uid && cardNode.ref?.uid !== card.uid) {
          cardNode.ref = { ...cardNode.ref, uid: card.uid, virtual: true };
          profileChanged = true;
        }
        const wantCh = Math.max(1, card.inputs || cardNode.channels);
        if (!profile.edges.some((e) => e.from.node === cardNode.id || e.to.node === cardNode.id) && cardNode.channels !== wantCh) {
          cardNode.channels = wantCh;
          cardNode.inChannels = wantCh;
          profileChanged = true;
        }
      }

      // 合并另一侧：input 节点的出边转挂到声卡节点后删除
      const other = cardNode === outNode ? inNode : (cardNode === inNode ? outNode : (inNode || outNode));
      if (other && other !== cardNode) {
        for (const e of profile.edges) {
          if (e.from.node === other.id) e.from = { ...e.from, node: cardNode.id };
          if (e.to.node === other.id) e.to = { ...e.to, node: cardNode.id };
        }
        profile.nodes = profile.nodes.filter((n) => n.id !== other.id);
        profileChanged = true;
      }
    }
    if (profileChanged) {
      pruneEdges(profile);
      profile.updatedAt = Date.now();
      changed = true;
    }
  }
  if (changed) engine._changed();
  return changed;
}

/** 从所有 Profile 删除引用某 uid 的声卡节点（虚拟声卡被删除时调用）。 */
export function removeSoundcardNodesByUid(engine, uid) {
  let changed = false;
  for (const profile of engine.profiles.values()) {
    const hit = profile.nodes.filter((n) => n.kind === 'soundcard' && n.ref?.uid === uid);
    if (!hit.length) continue;
    const ids = new Set(hit.map((n) => n.id));
    profile.nodes = profile.nodes.filter((n) => !ids.has(n.id));
    profile.edges = profile.edges.filter((e) => !ids.has(e.from.node) && !ids.has(e.to.node));
    profile.updatedAt = Date.now();
    changed = true;
  }
  if (changed) engine._changed();
  return changed;
}
