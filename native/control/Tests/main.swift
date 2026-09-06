import Foundation
import SonicanvasKit

// sonicanvas-tests —— 控制面回归(取代 node --test 套件;运行时零 Node 依赖,
// 仅假音频核桩与 Playwright GUI 回归作为 dev 工具链使用 node)。

registerCoreTests()
registerMergeAppsTests()
registerUndoTests()
registerExchangeTests()
registerPlacementTests()
registerPluginModelTests()
registerDriverTests()
registerAutolifeTests()
registerSysrouteStubTests()
registerHardwareTests()
registerApiTests()
registerDspTests()

var passed = 0
let start = Date()
let only = ProcessInfo.processInfo.environment["ONLY"]
for (name, fn) in allTests {
    if let only, !name.contains(only) { continue }
    currentTest = name
    do {
        try fn()
        passed += 1
        print("✔ \(name)")
    } catch {
        failures += 1
        print("✖ \(name)\n    \(error)")
    }
}
let ms = Int(Date().timeIntervalSince(start) * 1000)
print("\n\(passed) passed, \(failures) failed (\(allTests.count) tests, \(ms)ms)")
exit(failures == 0 ? 0 : 1)
