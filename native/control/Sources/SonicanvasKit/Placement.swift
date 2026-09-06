import Foundation

// 画布落位纯几何 —— 与 web/lib/place.js 共用同一算法语义(服务端按类型估尺寸)。

public let NODE_GAP = 14.0

public func estW(_ kind: String?) -> Double { kind == "seq" ? 258 : 230 }
public func estH(_ kind: String?, inChannels: Int = 2) -> Double {
    switch kind {
    case "application": return 230
    case "mixer": return 150 + Double(max(2, inChannels)) * 26
    case "recorder": return 140
    case "filter": return 170
    case "seq": return 240
    default: return 160
    }
}

public struct Rect { public var x, y, w, h: Double; public init(x: Double, y: Double, w: Double, h: Double) { self.x = x; self.y = y; self.w = w; self.h = h } }

public func rectsOverlapGap(_ a: Rect, _ b: Rect) -> Bool {
    a.x < b.x + b.w + NODE_GAP && b.x < a.x + a.w + NODE_GAP
        && a.y < b.y + b.h + NODE_GAP && b.y < a.y + a.h + NODE_GAP
}

public struct Spot { public var x, y: Double }

/// 从 (x,y) 起找不与 others 重叠的落位(先向下逐档,再左右换列)。
public func findFreeSpot(_ x: Double, _ y: Double, _ others: [Rect], size: (w: Double, h: Double) = (230, 200)) -> Spot {
    let freeAt: (Double, Double) -> Bool = { px, py in
        px >= 0 && py >= 0 && !others.contains { rectsOverlapGap(Rect(x: px, y: py, w: size.w, h: size.h), $0) }
    }
    if freeAt(x, y) { return Spot(x: x, y: y) }
    var d = 40.0
    while d <= 4000 {
        let candidates = [
            (x, y + d),
            (x + size.w + NODE_GAP + 220, y + max(0, d - 40)),
            (x - size.w - NODE_GAP - 220, y + max(0, d - 40)),
        ]
        for c in candidates where freeAt(c.0, c.1) {
            return Spot(x: c.0.rounded(), y: c.1.rounded())
        }
        d += 40
    }
    return Spot(x: x, y: y + 4000)
}

/// 服务端侧包装:节点表 → 矩形表(按类型估尺寸)后落位(placement.js freeSpot)。
public func freeSpot(_ nodes: [Node], _ x: Double, _ y: Double, size: (w: Double, h: Double) = (230, 200)) -> Spot {
    let others = nodes.map { n in
        Rect(x: Double(n.x ?? 0), y: Double(n.y ?? 0),
             w: estW(n.kind), h: estH(n.kind, inChannels: n.inChannels))
    }
    return findFreeSpot(x, y, others, size: size)
}
