# Windows 分支当前状态

更新日期：2026-09-16。

发布分支：[codex/windows-preview-5](https://github.com/open-string/sonicanvas/tree/codex/windows-preview-5)。当前交付为 **Preview 8**，支持目标为 Windows 10 22H2 x64（19045）及 Windows 11 x64。

## 当前方案

- Windows 虚拟音频改为集成 **VB-CABLE by VB-Audio**，保留原始基础版包与官方安装流程；不要求自研驱动测试签名环境。
- 自研驱动保留到独立项目 [sonicanvas-windows-driver](https://github.com/open-string/sonicanvas-windows-driver)，拥有自己的构建、测试和测试签名工具。
- 主应用不再动态创建/删除系统声卡。原声接管与向其他软件输出需要各自独立的线；基础版只有一根线，额外线须单独获得许可。
- 复制模式的单应用声音获取不依赖 VB-CABLE；MIDI、插件、录音与共享运行时精简保留。

## 已跑通的范围

**用户在先前预览版反馈：应用声音获取和绝大部分应用层功能已跑通。** 该反馈没有记录测试机版本及逐项结果，不代表本次 VB-CABLE 集成或 Win10 兼容性已经验收。

Preview 8 的控制层、Windows 原生音频/插件测试、真实桌面 UI、录音及安装/升级/卸载回归已通过 CI。
CI 没有安装 VB-CABLE 内核驱动，仍需在实际 Win10/Win11 验证安装、重启、传音、接管/恢复、多客户端与睡眠。
预览版的应用和安装器尚无自己的正式发布者签名。

## 下载与后续验收

- [Preview 8 安装包、哈希及完整验证记录](windows-preview-8-validation.zh.md)。
- [VB-CABLE 用户流程、许可与分发说明](../windows/vbcable/README.zh.md)。
- [Windows 测试指南](../windows/WINDOWS-TEST-GUIDE.md)。
- [功能对齐表](../windows/parity.md)。

此前 Preview 5–7 的测试签名驱动交付记录是历史版本；旧下载包不会随分支更新自动改变。
