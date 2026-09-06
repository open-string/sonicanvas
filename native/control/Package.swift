// swift-tools-version:6.0
// Sonicanvas 控制面(Swift)— 取代原 Node 控制面(src/)。
// 语言模式固定 5:移植自单线程事件循环语义的 Node 代码,严格并发检查按 5 宽松处理。
import PackageDescription

let package = Package(
    name: "sonicanvas-control",
    platforms: [.macOS(.v13)],
    targets: [
        .target(
            name: "SonicanvasKit",
            path: "Sources/SonicanvasKit"
        ),
        .executableTarget(
            name: "sonicanvasd",
            dependencies: ["SonicanvasKit"],
            path: "Sources/sonicanvasd"
        ),
        .executableTarget(
            name: "sonicanvas",
            dependencies: ["SonicanvasKit"],
            path: "Sources/sonicanvas"
        ),
        // 无 Xcode 环境(CLT 无 XCTest/Swift Testing):自研轻量断言运行器
        .executableTarget(
            name: "sonicanvas-tests",
            dependencies: ["SonicanvasKit"],
            path: "Tests"
        ),
    ],
    swiftLanguageModes: [.v5]
)
