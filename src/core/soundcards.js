import { AudioCore } from './audiocore.js';

/**
 * 声卡节点元数据同步（v4：虚拟双向设备在模型里只有 soundcard 合一节点一种形态，
 * 拆分节点（input+device）的历史兼容合并代码已随 v4 移除 —— 添加入口只出声卡节点）。
 *
 * 依据真实设备表（core devices，含 virtual/inputs/outputs/uid）刷新已存在的
 * soundcard 节点：
 *   - uid 跟随设备（驱动重配/核重启后按 uid 重联）
 *   - 通道数跟随设备实际输入通道（仅在无连线时更新 —— 有连线说明用户在用当前端口布局）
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
      const cardNode = profile.nodes.find((n) => n.kind === 'soundcard' && ((n.ref?.uid && card.uid && n.ref.uid === card.uid)
        || (n.ref?.id && n.ref.id === AudioCore.slug(card.name))));
      if (!cardNode) continue;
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
    if (profileChanged) {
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
