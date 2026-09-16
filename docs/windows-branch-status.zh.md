# Windows 分支当前状态

更新日期：2026-09-16。

发布分支：[codex/windows-preview-5](https://github.com/open-string/sonicanvas/tree/codex/windows-preview-5)。从 `codex/windows-migration` 的 `943f7d454821347b016b9e676e942d013111f0e4` 创建，保留已有 Windows 实现和安装包构建流程。

## 已跑通的功能

**根据本次用户测试反馈，Windows 版本已跑通应用声音获取和绝大部分应用层功能，可以继续进行 Windows 预览测试。**

这条结论来自对先前预览版的用户反馈，不代表本次 Win10 兼容性已验收。具体测试机、应用列表、设备型号和逐项结果尚未记录，因此不据此将所有硬件与兼容性检查标记为通过。此前的 [应用自动化验证](windows-preview-5-validation.zh.md) 和 [安装包验收](windows-preview-5-installer.zh.md) 保留各自的测试日期与范围。

| 部分 | 当前状态 |
| --- | --- |
| 应用声音获取、绝大部分应用层功能 | 用户反馈已跑通；复制模式的单应用取音无需安装虚拟声卡驱动 |
| 应用、插件宿主、录音、CLI、安装与卸载 | 已有自动化验证和安装包验收记录；具体覆盖范围见上述记录 |
| 虚拟声卡、依赖虚拟声卡的原声接管 | 自研驱动及应用侧实现已包含，需准备驱动测试签名环境并完成实际装载与传音验收 |
| 不同厂商插件、物理 MIDI、多设备时钟校正等 | 保留针对具体插件、硬件、系统版本及长时间运行的兼容性验收 |

## 虚拟声卡为什么还需要测试环境

Windows 虚拟声卡采用 **Sonicanvas 自研 WaveRT 内核驱动**，不使用 VB-CABLE。应用安装成功与内核驱动成功装载是两个独立步骤；普通的应用取音成功，也不能代替虚拟声卡在 OBS、DAW 等客户端中的传音验收。

当前包提供测试签名驱动和公开测试证书，尚未提供微软发行签名。测试机需要按照 [驱动测试指南](../windows/driver/WINDOWS-DRIVER-TEST.md) 准备证书信任及测试签名启动环境，并结合其 Secure Boot、BitLocker 和内存完整性设置检查驱动装载条件。建议使用专门的 Windows 测试机或可恢复的测试虚拟机。

环境准备好后，按指南以管理员权限安装驱动，确认设备已启动、没有设备管理器错误，再验证虚拟卡创建/删除、多声道传音和原声接管。安装器不会自动改变上述系统设置。准备环境前，可继续测试不依赖驱动的应用取音、录音和插件功能。

## 安装与后续验收

- [下载 Preview 7 单文件 EXE 安装包](windows-preview-7-validation.zh.md)：包含应用与驱动测试材料。
- [Windows 使用与测试指南](../windows/WINDOWS-TEST-GUIDE.md)。
- [自研驱动测试环境及验收步骤](../windows/driver/WINDOWS-DRIVER-TEST.md)。
- [功能对齐与兼容性检查表](../windows/parity.md)：早期记录中的“待测”应结合本页最新反馈阅读；未有逐项证据的检查仍保留待验收状态。

Preview 6 将安装器与自研 WaveRT 0.5.0.0 的最低系统同步调整为 Windows 10 22H2 x64（build 19045），加入实际取音探测、设备管理服务和正式签名包构建检查。Windows Server CI 不替代 Win10 与 Win11 实机验收；当前仍是测试签名驱动。工程范围和正式发布所需材料见 [正式版推进说明](windows-release-readiness.zh.md)。

Preview 7 共用主程序与 MIDI 子进程的运行库并移除开发用 API 文档，保留功能与自包含部署。应用、驱动、安装器各自的源码提交、哈希和体积对比见 [Preview 7 交付记录](windows-preview-7-validation.zh.md)；旧安装包不会因分支更新而自动变更。
