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
  <a href="#windows" title="Windows">Windows</a>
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
| macOS | [Apple 芯片](https://github.com/open-string/sonicanvas/releases/download/v1.2.0/Sonicanvas_1.2.0_arm64.dmg)（M1 及以后）· [Intel 芯片](https://github.com/open-string/sonicanvas/releases/download/v1.2.0/Sonicanvas_1.2.0_x86_64.dmg) | macOS 13+，按应用捕获需 macOS 14.2+ |
| Windows | 安装包将在安装验证完成后提供；源码构建见 [Windows 构建指南](windows/README.md) | Windows 10 22H2（build 19045）或 Windows 11 x64；虚拟路由使用自行安装的 VB-CABLE 等外部线材 |

> 不确定机型：苹果菜单 →「关于本机」，显示「芯片」即 Apple 芯片。新版本发布后文件名会带新版本号，从 [Releases 页面](https://github.com/open-string/sonicanvas/releases/latest)取最新即可。

以下功能与使用说明介绍 macOS 版本，Windows 见 [Windows](#windows)。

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
npm run serve            # daemon + GUI → http://127.0.0.1:17788
```

全部功能均有命令行对应，`sonicanvas --help` 查看。

## Windows

`main` 分支同时包含 Rust/Tauri Windows 应用。Windows v1.2.0 安装包将在最终安装验证完成后补充；本次正式 Release 先提供 macOS 下载。源码构建见 [Windows 构建指南](windows/README.md)。

Windows 目标系统为 Windows 10 22H2（19045）和 Windows 11 x64。虚拟路由使用自行安装的 VB-CABLE 等外部线材，当前安装配方不含 Windows 内核驱动。真实设备验收与自动化测试分开记录。上面的功能概览介绍 macOS；Windows 使用 WASAPI，不支持 Apple AU 插件。

## 隐私

全本地运行，无遥测、无账号，音频样本全程不离开本机。架构细节见 [architecture.md](architecture.md)。另见 [隐私政策](docs/legal/PRIVACY.zh.md) 和 [使用条款](docs/legal/TERMS.zh.md)。只录制你有权录制的内容，录制通话或他人的声音前先征得对方同意。

## 已知限制

- 按应用捕获只覆盖**应用进程**，`afplay` 等裸命令行工具无法捕获。
- 不支持**向应用送音**（macOS 没有这个 API）。给录音应用喂音请经虚拟声卡中转，这条路径已自动化。
- 乐器类（MIDI）插件暂不支持。
- 安装包暂未公证（ad-hoc 签名），首次打开需按[安装](#安装)中的说明放行。
- 旧版本（< 1.0）配置文件不兼容：升级前先用旧版导出 Profile JSON，再在新版导入。

## 参与开发

见 [CONTRIBUTING.md](CONTRIBUTING.md)。速览：`npm test`（密闭测试套件）、`npm run test:gui`（GUI 回归）、`npm run build:dmg`（打包 DMG）。安全问题请按 [SECURITY.md](SECURITY.md) 私下报告。

[测试 CI](https://github.com/open-string/sonicanvas/actions/workflows/test.yml)

## 许可证

[MIT](LICENSE)。第三方组件及其许可证见 [third-party-notices.html](web/third-party-notices.html)，应用内 设置 → 关于 中也能查看。

VST 是 Steinberg Media Technologies GmbH 的注册商标。Audio Units 和 macOS 是 Apple Inc. 的商标。Windows 是 Microsoft Corporation 的商标。
