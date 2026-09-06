import Foundation

/// 声卡节点元数据同步(soundcards.js 同语义):按真实设备表刷新 soundcard 节点的
/// uid 与通道数(无连线时),幂等。返回是否有改动。
public func normalizeSoundcards(_ engine: RoutingEngine, _ devices: [JSONValue]) -> Bool {
    let cards = devices.filter { d in
        d["virtual"]?.boolValue == true && (d["inputs"]?.intValue ?? 0) > 0 && (d["outputs"]?.intValue ?? 0) > 0
    }
    if cards.isEmpty { return false }
    var changed = false
    engine.updateProfiles { profiles in
        for i in profiles.indices {
            var profileChanged = false
            for card in cards {
                let cardUid = card["uid"]?.stringValue
                let cardSlug = slugName(card["name"]?.stringValue ?? "")
                guard let idx = profiles[i].nodes.firstIndex(where: { n in
                    n.kind == "soundcard" && ((n.ref?.uid != nil && cardUid != nil && n.ref?.uid == cardUid)
                        || (n.ref?.id != nil && n.ref?.id == cardSlug))
                }) else { continue }
                let cardNode = profiles[i].nodes[idx]
                if let uid = cardUid, cardNode.ref?.uid != uid {
                    profiles[i].nodes[idx].ref?.uid = uid
                    profiles[i].nodes[idx].ref?.virtual = true
                    profileChanged = true
                }
                let wantCh = max(1, card["inputs"]?.intValue ?? cardNode.channels)
                let connected = profiles[i].edges.contains { $0.from.node == cardNode.id || $0.to.node == cardNode.id }
                if !connected && cardNode.channels != wantCh {
                    profiles[i].nodes[idx].channels = wantCh
                    profiles[i].nodes[idx].inChannels = wantCh
                    profileChanged = true
                }
            }
            if profileChanged {
                profiles[i].updatedAt = nowMs()
                changed = true
            }
        }
    }
    if changed { engine.emitChanged() }
    return changed
}

/// 从所有 Profile 删除引用某 uid 的声卡节点(虚拟声卡被删除时调用)。
public func removeSoundcardNodesByUid(_ engine: RoutingEngine, _ uid: String) -> Bool {
    var changed = false
    engine.updateProfiles { profiles in
        for i in profiles.indices {
            let hit = profiles[i].nodes.filter { $0.kind == "soundcard" && $0.ref?.uid == uid }
            if hit.isEmpty { continue }
            let ids = Set(hit.map(\.id))
            profiles[i].nodes.removeAll { ids.contains($0.id) }
            profiles[i].edges.removeAll { ids.contains($0.from.node) || ids.contains($0.to.node) }
            profiles[i].updatedAt = nowMs()
            changed = true
        }
    }
    if changed { engine.emitChanged() }
    return changed
}
