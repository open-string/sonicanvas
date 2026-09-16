# Windows Preview 8：VB-CABLE 集成与独立驱动项目

日期：2026-09-16。最低系统继续为 **Windows 10 22H2 x64（19045）/ Windows 11 x64**。

## 安装包

[下载页与构建记录](https://github.com/open-string/sonicanvas/actions/runs/35112308009)：Artifacts 中选择 `sonicanvas-windows-setup-x64`，解压后运行：

`Sonicanvas-Windows-Preview-8-Setup-x64.exe`

- 大小：**95,227,467 字节**（95.23 MB）。
- SHA-256：`8af07e2013c2a323eace83a316400b7f9c99a0aa9ec56108621277f8530112b9`。
- 安装器源码：`3db90b6cd95cea3ccb102ec2a1a3abb54afe1c73`。
- 应用源码：`0856ba535ba77c4dfd4ceb93cf25fa8107c4217e`。
- 应用 ZIP：`sonicanvas-windows-preview.8-x64.zip`，72,542,672 字节，SHA-256 `43fd842ecf0355de311ef9a62ce557a474c7658363f7a76ea1ef4729209b7b4f`。
- 原始应用解压内容：188,046,125 字节；483 项清单内容逐一核对通过。

GitHub CI artifacts 下载可能需要登录。主程序和此预览安装器尚无正式发布者签名；VB-Audio 组件的有效签名不代表 Sonicanvas 自身已签名。

## 这次改变

1. Windows 主应用改用 **VB-CABLE by VB-Audio**。基础版原始 ZIP 完整随包，安装向导完成页和应用虚拟声卡面板提供官方安装入口；保留品牌、来源、捐赠与许可信息。
2. 首次安装需要管理员权限，并按官方说明重启。正常使用无需测试签名环境。已有基础版复用，卸载 Sonicanvas 保留共享 VB-CABLE。
3. 设备识别使用适配器服务与硬件身份；同一适配器配对一张卡，处理 Pack45 的额外 16 声道播放端点，并保留全部端点用于占用检查。名称相似的普通设备不会因此变成可管理声卡。
4. 原声接管保留空闲 VB-CABLE；与画布输入/输出或任一 Windows 默认角色冲突时拒绝占用。接管期间产生冲突则恢复原输出；自动节点发现不会把保留的线重新加入画布。导入配置只有设备 ID 而无 UID 时也做同线检查。
5. 动态创建、删除、修改系统声卡功能从 Windows 主应用移除。基础版只有一根线；同时接管原声并向 OBS/会议软件发送处理后声音，需要额外独立线。A+B/C+D 不捆绑，须向 VB-Audio 单独取得许可。
6. 独立项目 [sonicanvas-windows-driver](https://github.com/open-string/sonicanvas-windows-driver) 保留自研 WaveRT、1–64 声道、最多 16 个实例、设备管理服务、签名与测试工具。51 个原始文件逐一验证与拆分前相同；来源、原始提交和哈希记录在 PROVENANCE.json。原来混在 MIDI 测试内的全声道断言也已抽出独立运行。

详细使用、许可和分发边界见 [VB-CABLE 集成指南](../windows/vbcable/README.zh.md)。原自研驱动仍是实验项目；它的测试签名环境要求留在独立仓库。

## 验证证据

### 应用与 VB-CABLE

[应用 CI：35111098014](https://github.com/open-string/sonicanvas/actions/runs/35111098014) 全部必需作业通过：

- Windows/macOS/Linux 控制模型、HTTP/SSE、CLI 与 Mac 模型对照。
- 8 组可移植测试，包括 VB 适配器身份、虚假友好名称、端点配对、通道宽度、音频图、时钟和 MIDI。
- Windows 原生编译、实际 CLAP/VST3/LV2 插件、崩溃隔离、文件解码、DSP、录音、状态恢复。
- 原始 VB-CABLE ZIP 的固定哈希；VB-Audio 安装器和驱动映像签名；微软驱动目录签名；SignTool `/kp /c` 验证 SYS/INF 的目录成员关系。
- 包内 CLI/MIDI 实际启动并加载同一套自包含运行库，保留 Preview 7 的 266 个相同文件共享方案。
- Windows 原生窗口、菜单、文件选择、MIDI、插件界面、托盘及新 VB-CABLE 面板通过；截图中的来源/许可链接和安装入口可见，动态创建控件缺席。
- 画布录音实际生成 58,560 帧、48 kHz、双声道 PCM16；左右相同，RMS 0.601053，峰值 0.850006。下载后的 WAV 已独立解析核对。

本地还通过原 Mac 91 项测试及 2 项中英文本检查、Windows x64 交叉编译、HTTP → 原生 DSP → WAV 回归。

### 安装器

[安装器 CI：35112308009](https://github.com/open-string/sonicanvas/actions/runs/35112308009) 通过：

- 中文真实向导及取消安装；中文、空格和单引号目录；PowerShell 5 模块隔离。
- 安装后 483 项文件内容验证，开始菜单/卸载注册、应用 UI 和录音、包内 MIDI 运行库加载。
- 重复安装、发现旧自定义目录、运行中拒绝卸载、卸载保留用户数据。
- 正式发布配方可以编译；不代表已满足正式签名与实机发布门槛。

安装后的 UI 再次录制 60,000 帧双声道 WAV。安装器 EXE、外层下载归档和证据归档的哈希均已核对。

### 独立自研驱动

[独立构建 35111319806](https://github.com/open-string/sonicanvas-windows-driver/actions/runs/35111319806) 已通过便携测试、Windows 设备管理工具与权限边界测试、WDK/INF 构建和测试签名打包；下载包的 8 项清单哈希核对通过。

后续补入独立的 1–64 声道测试，对应源码 `d38f16a0fa848a7b85563b3e5fb65b82dd7721db` 的 [构建 35112840193](https://github.com/open-string/sonicanvas-windows-driver/actions/runs/35112840193) 也全部通过：3 组便携测试、Windows 测试/设备管理服务、WDK 构建与测试签名。这些算法/构建检查不代表内核实际装载或正式微软签名。

## 仍需实机验证

CI UI 主机是 Windows Server 2022（20348），没有安装 VB-CABLE 或自研内核驱动，也没有测试真实声卡。
**不能据此宣称 Win10/Win11 的 VB-CABLE 安装、UAC、重启、真实传音或原声接管已验收。**

建议在 Win10 22H2 / Win11 分别验证：首次安装/取消/重启、已有 VB-CABLE 复用、混音 → CABLE Input → CABLE Output → OBS、原声接管/退出恢复、同线冲突、双客户端、升级和睡眠恢复。正式版仍需自己的应用/安装器发布者签名及这些精确包版本的实机证据。
