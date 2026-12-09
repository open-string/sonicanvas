# Sonicanvas

![platform](https://img.shields.io/badge/platform-macOS%2013%2B-000000?logo=apple&logoColor=white)
![license](https://img.shields.io/badge/license-MIT-green)
[![tests](https://github.com/xiongyihui/sonicanvas/actions/workflows/test.yml/badge.svg)](https://github.com/xiongyihui/sonicanvas/actions/workflows/test.yml)
![ui](https://img.shields.io/badge/UI-%E4%B8%AD%E6%96%87%20%7C%20English-blue)

**开源的 macOS 音频路由工作室**：设备、应用、混音器、效果器、录音机都是一张画布上的节点，连线就是声道级的音频通路——播客分轨录制、直播加混响、给 OBS 一块虚拟声卡、单独抓某个应用的声音、把系统音频引去任何地方……丰富的音频场景，拖几根线就搭出来。

[English README →](README.md)

## Windows 预览版

Windows 10 22H2（build 19045）/ Windows 11 x64 预览版位于 [codex/windows-preview-5](https://github.com/open-string/sonicanvas/tree/codex/windows-preview-5)，从 `codex/windows-migration` 分支创建。**根据 2026 年 9 月 16 日对先前预览版的用户测试反馈，应用声音获取和绝大部分应用层功能已经跑通。** 该反馈不代表本次 Win10 兼容性已验收。 反馈范围与剩余验收见 [分支当前状态](docs/windows-branch-status.zh.md)。

Windows 虚拟声卡已改为集成 **VB-Audio 的 VB-CABLE**。随包保留基础版原始 ZIP 与官方安装入口，已有设备直接复用，**不需要驱动测试签名环境**。VB-CABLE 是独立的专有捐赠软件，许可与捐赠入口会明确展示。按 VB-Audio 的要求注明：来源 www.vb-cable.com，VB-CABLE is a donationware, all participations are welcome.；详见 [集成与许可说明](windows/vbcable/README.zh.md)。

原自研 WaveRT 驱动已拆到独立项目 [sonicanvas-windows-driver](https://github.com/open-string/sonicanvas-windows-driver) 保留。基础版提供一根音频线，原声接管和处理后对外输出须用不同的线；Windows 主应用不再提供动态创建声卡。Preview 8 保留 .NET/MIDI 共享运行时的无损精简。应用自身签名和 Windows 10/11 实机音频验收仍是正式发布条件。

下载见 [Preview 8 单文件 EXE 安装包与验证记录](docs/windows-preview-8-validation.zh.md)，使用步骤见 [Windows 测试指南](windows/WINDOWS-TEST-GUIDE.md)，逐项对齐见 [功能对齐表](windows/parity.md)。以下功能概览介绍 macOS 版本。

![画布](docs/canvas-zh-dark.png)
*绿色实线 = 正在流动的音频；每个节点自带音量与实时电平*

## 它能做什么

- **按应用捕获**：单独抓某个应用的音频（会议、浏览器、音乐播放器……），应用照常出声、其他不受影响；应用重启后自动重新挂接
- **系统音频捕获**：一键把系统输出切到 sonicanvas 虚拟声卡——自动创建专用卡，无需安装 BlackHole
- **虚拟声卡**：在 GUI 里直接创建/删除，每块 2–64 声道、最多 16 块，OBS、DAW、会议软件都能直接选用
- **效果器**：Apple 自带 20+ 个 AU 效果器（混响、EQ、延迟……）零安装即用；另支持 CLAP / LV2 / VST3
- **内置处理器**：混音器（每路独立音量）、滤波器、WAV 录音机、信号发生器（测试音）
- **自动画布**：正在发声/录音的应用和涉及的声卡自动出现、活动停止自动让位；多 Profile 一键切换；⌘Z 全程可撤销
- **实时可视化**：连线随真实音频流动，电平表带削波提示，静音一眼可辨
- **中文 / English 界面，浅色 / 深色 / 跟随系统主题**

## 系统要求

- macOS 13+（按应用捕获需 macOS 14.2+）
- 两项系统权限，首次启动会自动弹窗引导：**麦克风**、**屏幕与系统音频录制**

## 安装

从 [GitHub Releases](https://github.com/xiongyihui/sonicanvas/releases/latest) 下载 DMG，按机型选：

| 安装包 | 机型 |
|---|---|
| [`Sonicanvas_1.1.0_arm64.dmg`](https://github.com/xiongyihui/sonicanvas/releases/latest/download/Sonicanvas_1.1.0_arm64.dmg) | Apple 芯片（M1 及以后） |
| [`Sonicanvas_1.1.0_x86_64.dmg`](https://github.com/xiongyihui/sonicanvas/releases/latest/download/Sonicanvas_1.1.0_x86_64.dmg) | Intel 芯片 |

> 不确定机型：苹果菜单 →「关于本机」，显示「芯片」即 Apple 芯片。新版本发布后文件名会带新版本号，从 [Releases 页面](https://github.com/xiongyihui/sonicanvas/releases/latest)取最新即可。

打开 DMG，把 Sonicanvas.app 拖入「应用程序」即可。安装包完全自包含、零依赖，数据存放在 `~/Library/Application Support/sonicanvas`。

> **首次打开被拦？** 安装包为 ad-hoc 签名（暂未公证）：
> - **macOS 15 及以后**：先双击打开一次（会被拦下）→ 系统设置 → 隐私与安全性 → 点**仍要打开**
> - **macOS 13–14**：右键 App →「打开」→「打开」

首次启动会自动完成三件事：**安装虚拟声卡驱动**（弹一次管理员密码，取消不影响其他功能）、**请求权限**（逐项允许即可）、**生成演示画布**（信号发生器 + 录音机 + 预连线，点 ▶ 即可试音）。

## 快速上手

| 想要 | 操作 |
|---|---|
| 只录某个应用的声音 | 播放中的 App 自动出现在画布 → 从它的端口拉线到录音机 → 点 REC |
| 给一条流加效果 | 应用 → 添加节点 · 插件 · AU 混响 → 输出设备，在「参数」面板调干湿 |
| 给 OBS 一块虚拟声卡 | 新建虚拟声卡（选声道数）→ 把流连到声卡播放侧 → OBS 里选它作输入源 |

## 画布速查

- **连线**：从一个端口拖到另一个端口；多条线进同一输入口 = 自动混音；成环会被拒绝
- **线的颜色**：**绿** = 你连的线（点击静音/恢复）；**红** = 系统真实通路（不可删，点击切换）；实线 = 有声音，虚线 = 待命
- **常用键**：⌘K 命令面板 · ⌘F 搜索定位 · ⌘D 复制节点 · ⌘Z / ⇧⌘Z 撤销重做 · F 专注模式 · ⌘+滚轮缩放 · 右下角小地图导航

## 效果器插件

AU 自动枚举无需安装；CLAP / LV2 / VST3 放入 `~/Library/Audio/Plug-Ins/<格式>`（或统一放 `~/.sonicanvas/plugins`），在「添加节点 · 插件」里浏览上画布，参数滑杆实时生效。插件扫描在隔离子进程进行，第三方插件崩溃不影响主程序。实测可用：Apple AU 全系、[Dragonfly Reverb](https://github.com/michaelwillis/dragonfly-reverb)、[Airwindows Consolidated](https://github.com/baconpaul/airwin2rack) 等。

## 浏览器与 CLI

除 App 外，daemon 模式可让任意浏览器访问同一画布：

```bash
npm run serve            # daemon + GUI → http://127.0.0.1:7788
```

全部功能均有命令行对应，`sonicanvas --help` 查看。

## 隐私

全本地运行，无遥测、无账号；音频样本全程不离开本机。架构细节见 [architecture.md](architecture.md)。

## 已知限制

- 按应用捕获只覆盖**应用进程**：`afplay` 等裸命令行工具无法捕获
- 不支持**向应用送音**（macOS 没有这个 API）：给录音应用喂音请经虚拟声卡中转，已自动化此路径
- 乐器类（MIDI）插件暂不支持
- 安装包暂未公证（ad-hoc 签名），首次打开需按上文放行
- 旧版本（< 1.0）配置文件不兼容：升级前先用旧版导出 Profile JSON，再在新版导入

## 参与开发

见 [CONTRIBUTING.md](CONTRIBUTING.md)。速览：`npm test`（密闭测试套件）、`npm run test:gui`（GUI 回归）、`npm run build:dmg`（打包 DMG）。

## 许可证

[MIT](LICENSE)
