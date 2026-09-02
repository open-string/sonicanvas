// make-icon — 渲染 sonicanvas 应用图标（1024px PNG，CoreGraphics，无第三方依赖）
// 用法：swiftc -O scripts/make-icon.swift -o /tmp/make-icon && /tmp/make-icon out.png
// 样式与 GUI 品牌 favicon 一致：蓝底圆角方块 + 白色波形折线（微渐变提亮）。

import AppKit
import CoreGraphics

let size = 1024
let ctx = CGContext(data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: 0,
                    space: CGColorSpace(name: CGColorSpace.sRGB)!,
                    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!

// 画布坐标：下左原点。margin ~8%（系统图标惯例），圆角 ~22.5%
let m = CGFloat(size) * 0.08
let rect = CGRect(x: m, y: m, width: CGFloat(size) - 2 * m, height: CGFloat(size) - 2 * m)
let radius = rect.width * 0.225

// 底：垂直渐变（顶部略亮）
let colors = [
    CGColor(srgbRed: 0.38, green: 0.62, blue: 1.0, alpha: 1),
    CGColor(srgbRed: 0.26, green: 0.50, blue: 0.95, alpha: 1),
] as CFArray
let grad = CGGradient(colorsSpace: CGColorSpace(name: CGColorSpace.sRGB)!, colors: colors, locations: [0, 1])!
ctx.saveGState()
let path = CGPath(roundedRect: rect, cornerWidth: radius, cornerHeight: radius, transform: nil)
ctx.addPath(path); ctx.clip()
ctx.drawLinearGradient(grad, start: CGPoint(x: rect.midX, y: rect.maxY), end: CGPoint(x: rect.midX, y: rect.minY), options: [])

// 波形折线（favicon 32 视图坐标 → 等比映射，线宽 2.2/32）
// M8 16 h3 l2 -6 l3 12 l3 -9 l2 3 h3
func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
    CGPoint(x: rect.minX + x / 32 * rect.width, y: rect.minY + y / 32 * rect.height)
}
let wave = CGMutablePath()
wave.move(to: pt(8, 16))
wave.addLine(to: pt(11, 16))
wave.addLine(to: pt(13, 10))
wave.addLine(to: pt(16, 22))
wave.addLine(to: pt(19, 13))
wave.addLine(to: pt(21, 16))
wave.addLine(to: pt(24, 16))
ctx.addPath(wave)
ctx.setLineCap(.round)
ctx.setLineJoin(.round)
ctx.setLineWidth(2.4 / 32 * rect.width)
ctx.setStrokeColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 0.98))
ctx.strokePath()

// 顶部内高光（细白弧，增加立体感）
ctx.setBlendMode(.screen)
ctx.setStrokeColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 0.35))
ctx.setLineWidth(rect.width * 0.012)
let hl = rect.insetBy(dx: rect.width * 0.028, dy: rect.width * 0.028)
ctx.addPath(CGPath(roundedRect: hl, cornerWidth: radius * 0.85, cornerHeight: radius * 0.85, transform: nil))
ctx.replacePathWithStrokedPath()
let clipTop = CGMutablePath()
clipTop.addRect(CGRect(x: rect.minX, y: rect.midY, width: rect.width, height: rect.height / 2))
ctx.addPath(clipTop); ctx.clip()
ctx.strokePath()
ctx.setBlendMode(.normal)
ctx.restoreGState()

let img = ctx.makeImage()!
let rep = NSBitmapImageRep(cgImage: img)
let png = rep.representation(using: .png, properties: [:])!
let out = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "icon-1024.png"
try! png.write(to: URL(fileURLWithPath: out))
print("wrote \(out)")
