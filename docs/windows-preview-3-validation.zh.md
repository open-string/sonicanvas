# Windows Preview 3：交付与验证记录

日期：2026-09-15。此构建用于首轮 Windows 设备实测，**完整 Mac 功能对齐尚未完成**。

## 下载与启动

- [构建及下载入口](https://github.com/open-string/sonicanvas/actions/runs/34948579268)：在 Artifacts 中选择 `sonicanvas-windows-preview-3-x64`。
- GitHub 的下载文件是外层归档，解压后取出 `sonicanvas-windows-preview.3-x64.zip`，再完整解压。
- Windows 11 x64 上双击 `Sonicanvas.exe`；已附带 .NET 运行时。如缺少 WebView2，按包内说明安装微软运行时。
- [应用测试步骤](../windows/WINDOWS-TEST-GUIDE.md)；[自研驱动测试步骤](../windows/driver/WINDOWS-DRIVER-TEST.md)。

| 项目 | 交付值 |
|---|---|
| 产品版本 | `1.1.0-windows-preview.3` |
| 开发分支 | `codex/windows-migration` |
| 二进制对应源码 | `369974a60e8c8bb8e4f4204bb47a764f6a578780` |
| 应用 ZIP 大小 | 63,116,183 字节 |
| ZIP 内已校验文件 | 455 个，另含校验清单本身 |
| 构建来源 | Windows x64 主机构建；干净源码 |
| SDK | .NET 10.0.401；Windows SDK/WDK NuGet 10.0.26100.6584 |
| 驱动 | 自有 PortCls/WaveRT 固定双声道线缆，独立测试签名 |
| 第三方虚拟声卡 | 无 VB-CABLE 依赖 |

应用 ZIP 的 SHA-256：

```text
75f4180579c9aff52578fb3ae5d3446473bd397df8d4b78585175d5a52e0df49
```

源码与验证说明在后续文档提交中继续维护；上面的提交号始终指本次交付二进制，不能用后续文档提交号替代。测试包中 `BUILD-INFO.json` 与 `driver/DRIVER-BUILD-INFO.json` 的源码提交一致。

## 已完成的验证

### Windows 原生应用

使用最终打包目录内的 WinForms/WebView2 程序、控制服务和 Windows C++ 音频核心。CI 的专用 `--smoke-test` 模式使用独立配置目录：

1. 创建真实原生窗口，加载画布，确认音频核心在线。
2. 调用原生“设置”菜单，确认设置弹层显示。
3. 调用原生“新建配置”菜单；从画布添加信号发生器和录音机。
4. 验证两条声道连线，使用画布播放、REC 和停止按钮。
5. 检查生成的 RIFF/WAV 文件头、帧数、双声道样本及电平；读取最近录音列表。
6. 关闭窗口，确认控制服务正常退出。

录音结果：**58,560 帧，1.22 秒，48 kHz，双声道 PCM16**；左右样本一致，RMS 0.6011162536，峰值 0.8500061035。结果、截图和真实 WAV 在同一运行的 `sonicanvas-windows-ui-evidence` artifact 中。

这组测试由程序测试模式操作真实菜单和页面控件；没有人工鼠标/键盘、原生文件对话框或物理声卡验收。CI 主机为 Windows Server 2022 build 20348，WebView2 153.0.4234.32；不能据此宣称所有 Windows 11 设备已经验证。

### 音频、控制与文件

- Windows MSVC 原生构建，8 项 CTest 通过；13 个无效 CLI 请求均被拒绝。
- Windows Media Foundation 实际解码 44.1 kHz 单声道文件，转换成 48 kHz 双声道，通过图内增益后录成 WAV。
- 源信号输入电平在静音后仍显示，输出电平为零。
- HTTP → 原生 DSP → WAV：增益自动化、错误编辑回滚、核心崩溃重启、删除录音节点时收尾、带活动 SSE/录音时正常退出。
- Windows/macOS/Linux 控制面与 HTTP/SSE 集成通过。430 个 Mac 模型请求、358 个声道端口数对照一致。
- 可移植传输、WAV、并发 PCM 队列、DSP 的 4 组 ASan/UBSan 测试通过。

### 自研驱动

- 自有 `.sys` 的 WDK 编译、静态分析、链接和 INF 校验为 **0 警告、0 错误**。
- Inf2Cat 验证 Windows 11 22H2/24H2 目标；`.sys` 和 `.cat` 使用本次临时测试证书签名。
- 驱动与应用来自同一源码提交；测试证书公钥、指纹和过期日随包提供，私钥未分发。
- 包含显式安装/列举/卸载工具；普通应用启动不会自动安装驱动或更改启动策略。

**CI 没有加载内核驱动。** 驱动的真实转送、多个录音客户端、安装卸载、休眠、Verifier、HVCI 和正式签名仍需完成。测试签名不等于微软发行签名。

## Windows 测试优先级

1. 不安装驱动，先验证测试音监听、单应用隔离录音、麦克风、混音/滤波、文件播放、配置和最近录音。
2. 在独立准备的 Windows x64 测试环境加载自研驱动，验证 Sonicanvas Send → Sonicanvas Microphone → OBS，并运行包内 `validate_cable.py`。
3. 保存 Windows 版本、设备型号、诊断 JSON 和短 WAV。不能把驱动“安装命令成功”当作设备已启动或转送成功。

## 仍需对齐的产品能力

MIDI/音序器、CLAP/VST3/LV2 宿主及编辑器、AU 配置替换流程、原声接管/系统默认路由恢复、动态虚拟声卡及声道管理、多设备时钟漂移、自动节点生命周期、长录音分段、休眠恢复、托盘、正式安装更新与发布签名。

以上继续属于用户要求的完整迁移目标。逐项真源与状态见 [功能对齐表](../windows/parity.md)，详细架构及单应用捕获/虚拟声卡原理见 [迁移方案](windows-migration-plan.zh.md)。
