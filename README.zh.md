<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-4c8dff?labelColor=1f2633" alt="MIT 许可证"></a>
  <img src="https://img.shields.io/badge/macOS-13%2B-4c8dff?labelColor=1f2633&amp;logo=apple&amp;logoColor=white" alt="macOS 13+">
</p>

<h1 align="center">
  <picture><img src="docs/media/icon.png" width="72" height="72" alt=""></picture><br>
  Sonicanvas
</h1>

<p align="center"><strong>开源的 macOS 音频路由工作室。</strong></p>

<p align="center">
  <a href="#下载"><strong>下载</strong></a> ·
  <a href="#快速上手">快速上手</a> ·
  <a href="#安装" title="macOS 安装说明">macOS</a> ·
  <a href="#windows-预览版" title="Windows 预览版">Windows</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/media/canvas-zh-dark.png">
    <img src="docs/media/canvas-zh-light.png" alt="Sonicanvas 画布：Music 和 USB 麦克风接入混音器，经混响送到监听音箱，同时送进录音机" width="100%">
  </picture>
</p>

<p align="center"><sub>绿色实线 = 正在流动的音频；每个节点自带音量与实时电平</sub></p>

<p align="center">
  <a href="README.md">English</a> ·
  <strong>简体中文</strong>
</p>

设备、应用、混音器、效果器、录音机都是一张画布上的节点，连线就是声道级的音频通路。播客分轨录制、直播加混响、给 OBS 一块虚拟声卡、单独抓某个应用的声音、把系统音频引去任何地方……丰富的音频场景，拖几根线就搭出来。

## 下载

| 平台 | 下载 | 要求 |
| --- | --- | --- |
| macOS | [Apple 芯片](https://github.com/xiongyihui/sonicanvas/releases/download/v1.2.0/Sonicanvas_1.2.0_arm64.dmg)（M1 及以后）· [Intel 芯片](https://github.com/xiongyihui/sonicanvas/releases/download/v1.2.0/Sonicanvas_1.2.0_x86_64.dmg) | macOS 13+，按应用捕获需 macOS 14.2+ |
| Windows（预览版） | [单文件 EXE 安装包](docs/windows-preview-6-validation.zh.md) | Windows 10 22H2（build 19045）或 Windows 11 x64；虚拟声卡需先准备驱动测试签名环境 |

> 不确定机型：苹果菜单 →「关于本机」，显示「芯片」即 Apple 芯片。新版本发布后文件名会带新版本号，从 [Releases 页面](https://github.com/xiongyihui/sonicanvas/releases/latest)取最新即可。

以下功能与使用说明介绍 macOS 版本，Windows 见 [Windows 预览版](#windows-预览版)。

## 功能

- **按应用路由**：将选定应用作为音源，接到混音器、效果器或输出设备。应用保留默认输出，重启后自动重新连接。
- **系统音频捕获**：一键把系统输出切到 Sonicanvas 虚拟声卡。专用卡自动创建，无需安装 BlackHole。
- **虚拟声卡**：在 GUI 里直接创建、删除，每块 2–64 声道，最多 16 块。OBS、DAW、会议软件都能直接选用。
- **效果器**：Apple 自带 20+ 个 AU 效果器（混响、EQ、延迟……）零安装即用，另支持 CLAP / LV2 / VST3。
- **内置处理器**：混音器（每路独立音量）、滤波器、WAV 录音机、信号发生器（测试音）。
- **自动画布**：正在发声、录音的应用和涉及的声卡自动出现，活动停止后自动让位。多 Profile 一键切换，⌘Z 全程可撤销。
- **实时可视化**：连线随真实音频流动，电平表带削波提示，静音一眼可辨。
- **中文 / English 界面**，浅色、深色或跟随系统主题。

## 安装

打开 DMG，把 Sonicanvas.app 拖入「应用程序」即可。安装包完全自包含、零依赖，数据存放在 `~/Library/Application Support/sonicanvas`。

> **首次打开被拦？** 安装包为 ad-hoc 签名（暂未公证）：
> - **macOS 15 及以后**：先双击打开一次（会被拦下）→ 系统设置 → 隐私与安全性 → 点**仍要打开**
> - **macOS 13–14**：右键 App →「打开」→「打开」

首次启动会自动完成三件事：

1. **安装虚拟声卡驱动**：弹一次管理员密码，取消不影响其他功能。
2. **请求权限**：需要**麦克风**和**屏幕与系统音频录制**两项，逐项允许即可。
3. **生成演示画布**：信号发生器和录音机已经连好，点 ▶ 即可试音。

## 快速上手

| 想要 | 操作 |
| --- | --- |
| 路由单个应用的声音 | 选择「路由应用音频」，添加应用，再连到输出设备或虚拟声卡 |
| 给一条流加效果 | 应用 → 添加节点 · 插件 · AU 混响 → 输出设备，在「参数」面板调干湿 |
| 给 OBS 一块虚拟声卡 | 新建虚拟声卡（选声道数）→ 把流连到声卡播放侧 → OBS 里选它作输入源 |

## 画布速查

- **连线**：从一个端口拖到另一个端口。多条线进同一输入口会自动混音，成环会被拒绝。
- **线的颜色**：**绿线**是你建的路由，单击选中，双击静音；**琥珀线**是系统默认声音流，走向固定，双击静音。实线表示声音正在流动，虚线表示已连接、待命。虚框节点未固定，活动停止后自动隐藏。
- **常用键**：⌘K 命令面板 · ⌘F 搜索定位 · ⌘D 复制节点 · ⌘Z / ⇧⌘Z 撤销重做 · F 专注模式 · ⌘+滚轮缩放 · 右下角小地图导航

## 效果器插件

AU 自动枚举，无需安装。CLAP / LV2 / VST3 放入 `~/Library/Audio/Plug-Ins/<格式>`（或统一放 `~/.sonicanvas/plugins`），在「添加节点 · 插件」里浏览上画布，参数滑杆实时生效。插件扫描在隔离子进程进行，第三方插件崩溃不影响主程序。实测可用：Apple AU 全系、[Dragonfly Reverb](https://github.com/michaelwillis/dragonfly-reverb)、[Airwindows Consolidated](https://github.com/baconpaul/airwin2rack) 等。

## 浏览器与 CLI

除 App 外，daemon 模式可让任意浏览器访问同一画布：

```bash
npm run serve            # daemon + GUI → http://127.0.0.1:7788
```

全部功能均有命令行对应，`sonicanvas --help` 查看。

## Windows 预览版

Windows 10 22H2（build 19045）/ Windows 11 x64 预览版位于 [codex/windows-preview-5](https://github.com/open-string/sonicanvas/tree/codex/windows-preview-5) 分支，从 `codex/windows-migration` 创建。**根据 2026 年 9 月 16 日对先前预览版的用户测试反馈，应用声音获取和绝大部分应用层功能已经跑通。** 该反馈不代表本次 Win10 兼容性已验收。反馈范围与剩余验收见[分支当前状态](docs/windows-branch-status.zh.md)。

虚拟声卡采用 **Sonicanvas 自研 WaveRT 驱动**，不依赖 VB-CABLE。**虚拟声卡和原声接管仍需准备驱动测试签名环境后测试。** 安装包包含测试签名驱动文件，但不会自动安装内核驱动或修改 Windows 启动设置，准备步骤见[驱动测试指南](windows/driver/WINDOWS-DRIVER-TEST.md)。复制模式的单应用取音、录音可以先在未安装驱动的环境中测试。

Preview 6 新增实际兼容性探测、受保护的设备管理服务和正式安装包构建入口。Win10 实机验收与微软驱动签名仍需完成，见[正式版推进说明](docs/windows-release-readiness.zh.md)。

下载见[单文件 EXE 安装包](docs/windows-preview-6-validation.zh.md)，使用步骤见 [Windows 测试指南](https://github.com/open-string/sonicanvas/blob/codex/windows-preview-5/windows/WINDOWS-TEST-GUIDE.md)，自动化证据见 [Preview 5 验证记录](docs/windows-preview-5-validation.zh.md)，逐项对齐见[功能对齐表](windows/parity.md)。

## 隐私

全本地运行，无遥测、无账号，音频样本全程不离开本机。架构细节见 [architecture.md](architecture.md)。

## 已知限制

- 按应用捕获只覆盖**应用进程**，`afplay` 等裸命令行工具无法捕获。
- 不支持**向应用送音**（macOS 没有这个 API）。给录音应用喂音请经虚拟声卡中转，这条路径已自动化。
- 乐器类（MIDI）插件暂不支持。
- 安装包暂未公证（ad-hoc 签名），首次打开需按[安装](#安装)中的说明放行。
- 旧版本（< 1.0）配置文件不兼容：升级前先用旧版导出 Profile JSON，再在新版导入。

## 参与开发

见 [CONTRIBUTING.md](CONTRIBUTING.md)。速览：`npm test`（密闭测试套件）、`npm run test:gui`（GUI 回归）、`npm run build:dmg`（打包 DMG）。安全问题请按 [SECURITY.md](SECURITY.md) 私下报告。

[测试 CI](https://github.com/xiongyihui/sonicanvas/actions/workflows/test.yml)

## 许可证

[MIT](LICENSE)
