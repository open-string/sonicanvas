# Sonicanvas Windows 真机验收报告

- 机器：inkstone（单屏 1504×1003 有效分辨率，144 DPI = 150% 缩放）
- 系统：Windows 11，build 26200，x64
- 构建：ui-refine 分支 commit `de61ac0906f008d9c71db3dc63f4a44570ddf680`，Release（build-app.ps1）
- 版本：1.1.0-windows-preview.6
- 验证人：ZCode（自动代执行）；日期：2026-09-24
- 音频设备：Realtek 板载输出 + Realtek 麦克风阵列（内置，非 USB）、VB-CABLE（外部线材降级路径）；无 USB 声卡 / 蓝牙 / MIDI 键盘 / DAW / 第三方插件

## 执行方式

- 守护进程控制面（127.0.0.1 HTTP REST）驱动真实音频图建图/连线/参数/录音，全部 WAV 证据为本机真实链路录制；
- GUI 交互（快捷键、弹层、删除/微移、Profile 切换）经 OS 级 UI 自动化实测，效果用 API 交叉验证；
- A4/D 章按手册指定脚本原样执行；每项证据存本目录对应文件。

## 逐章结论

### 0 环境准备 ✅
- diagnose：`state=supported`，processLoopback 可用（`0-diagnose/diagnose.txt`）
- list：5 端点登记（`0-diagnose/list.txt`）
- ⚠️ 文档笔误：0 章 diagnose 命令路径应为 `..\build\tauri-dist\sc-audio-win.exe`（dist 在仓库根 `build/` 下，不在 `windows/` 下）

### A 真实音频链路 —— 5/5 通过（客观证据）
| 项 | 结论 | 关键证据 |
|---|---|---|
| A1 | ✅（听感项留人工） | 推子 1.0→0.35 幅度精确 ×0.35；混音器口增益 0.25 → 幅度精确 0.0625；静音即时归零；CABLE 电气回环 −14.6dB 证明真实输入设备→混音器→录音机；稳态区无爆音（最大样本跳变 −29dBFS）。`A1_*.wav/json/txt` |
| A2 | ✅（拔插恢复留人工） | Low-pass 500Hz：2kHz 分量 −14dB → −38dB（约 −24dB 衰减），440Hz 完好；WAV 48kHz/2ch/16bit。`A2_analysis.txt` |
| A3 | ✅ | 干扰进程 440Hz 全程未混入（≤ −77dB），目标 880Hz 捕获 −14.9dB；杀掉目标后录音 complete=true 正常收尾。`A3_iso_analysis.txt` |
| A4 | ✅ | 官方脚本 `passed=true`，抑制比 2,394,435:1，0 断流。`A4/result.json` |
| A5 | ✅ | 5 个参数切换点最大样本跳变全部 ≤ −25.5dBFS（880Hz 切换点恰为正弦理论斜率 = 相位连续无咔哒）。`A5_click_analysis.txt` |

### B 系统音频与原声接管
- **B1 ✅**：系统声音节点捕获外部应用 440Hz（−14dB）；画布自身监听 880Hz（已用外部回环独立验证确实在设备上出声 −18dB）在系统录音中完全不存在（≤ −77dB）——排除自身（tpl.sys 场景）成立。`B1_analysis2.txt`
- **B2 ❌（ABI 缺陷）**：路由部分 ✅——外部线材降级下，先开应用/后开应用两顺序声音均经画布不断流（`B2_analysis.txt`）；系统默认设备显示为接管端点 ✅。注：该录音后段混入了当时未发现的 CABLE 硬件回环啸叫（880 段幅度 >FS），但「两顺序声音均经画布出现」的结论不受影响。**GUI 星标切默认（私有默认设备选择 ABI）确定性失败**，见缺陷 1。
- **B3 ⚠️**：分两半——
  - system 节点路径 ✅：system 节点实现为「捕获全部进程、排除守护进程自身进程树」，经它的设备级回环**结构性无法建立**（构造回环后 20 秒录音全静音、无失控）；画布级环被明确拒绝：`adding this edge would create a feedback loop`。`B3_analysis.txt`、`B3_cycle_guard.txt`
  - soundcard 节点路径 ❌：经虚拟声卡节点（soundcard→mixer→CABLE render）构建的**硬件回环会实际啸叫至满幅**（环增益 1.0，外部直捕 CABLE 实测 rms 0.59 全幅），守护进程**无切断、无提示**，直至人工拆线才恢复（缺陷 4）。`probe_cable_direct.wav` vs `probe_cable_silent.wav`

### C 自有虚拟声卡
- C1–C7 ➖：无测试签名环境（手册允许跳过）。
- 降级路径 ✅：守护进程自动识别 VB-CABLE 并合成为虚拟声卡（`/api/physical` cards `ext:*` 标记 virtual），soundcard 节点绑定后真实传音（B2 录音为证）。

### D 插件 —— 替代路径通过，真实厂商插件留人工
- 机器上无任何已装 CLAP/VST3/LV2 插件（全盘扫描确认）。
- 用仓库 fixture 插件 + 官方脚本对生产核验证，**五项机制全部通过**：CLAP/VST3/LV2 三格式扫描、MIDI 合成、增益、37 帧延迟元数据、状态恢复、**原生 HWND 编辑器**（FindWindow 实证 + GUI 参数编辑回报）、崩溃/挂起隔离（quarantine + 核存活 + WAV 续写 + 显式重试恢复）。`D/*.txt`
- ➖ 真实厂商插件装载与编辑器交互留人工。

### E MIDI
- E1 ➖（无 MIDI 硬件）；E2 机制 ✅（fixture 的 MIDI 合成/静音/panic 已脚本验证；软件键盘 GUI 弹奏留人工）；E3 ➖（无输入设备；协议 sysex 上限 65536 已确认）
- **E4 ✅（就绪性）**：本机 26200 ≥ 26100；`/api/midi` 如实报告 `virtualService: available=false, "Windows MIDI Services helper is missing from this package"`——**给出明确不可用提示而非崩溃**（本包未携带 helper，符合降级要求）；WinMM 后端正常枚举 GS 波表合成器。`E4_midi.json`

### F 长时与恢复
- **F1 ✅**（第一次 23 分钟被应用正常退出中断后按手册要求重录满 30 分钟；见 F1 节）
- **F2 ➖**：需主机休眠，会中断当前会话，留人工。
- **F3 ➖（部分）**：无可拔 USB 设备且设备禁用需管理员；AutoLife 虚框出现/消失已由 A3/F4 的应用级等效验证。
- **F4 ✅**：杀掉被捕获应用 → 节点保持并提示 `application exited; waiting for its audio session to return`，连线不动；应用回归后（同路径新 pid）任意编辑触发重建 1 秒内按路径重绑成功。注意：守护进程的周期源重试约 2.5 分钟一轮（日志可见），会话回归后无编辑时重绑偏慢——见缺陷 3。`F4_round3.txt`、`F4_round4.txt`
- **F5 ⚠️ 部分**：无第二实体输出设备，10 分钟双设备听感测试留人工。客观替代证据：核心按流输出时钟校正遥测（−2.55 ~ +37.3 ppm 修正活跃、clockRecoveries=0），且 A1/B1/B2 录音中实测到源/采集时钟漂移拍频被平滑呈现。`F5_clock_telemetry.json`
- **F6 ➖**：需小分区/虚拟盘（管理员），留人工。

### G 原生壳与交互
- **G1 ❌（缺陷 2）**：Player「选择文件」点击无任何反应——Tauri 壳未实现 WebView2 `pick-audio` 消息桥（`tauri features=[]`、无命令处理器），无对话框、无错误提示，网页侧 300 秒才超时。`G1_file_dialog.png`（点击后仍无对话框）
- **G2 ✅（全部）**：Ctrl+Z（API 实证节点 13→14 恢复）、Ctrl+Y（14→13）、`?` 速查面板（截图）、Ctrl+0/1 缩放（截图）、Delete 删除选中（API 13→12）、方向键微移（x 40→42）。`G2_*.png`
- **G3 ⚠️**：150% 缩放（144 DPI）下本会话全部 GUI 截图渲染无错位 ✅；单显示器，跨屏 ➖。
- **G4 ✅**：应用被完全退出后重启：Profile/13 节点/16 连线/活动状态/窗口完整恢复（本次验收全程经历两次完整重启）。（托盘退出不存在，等效于窗口关闭退出。）
- **G5 ❌（未实现）**：Windows 版无托盘（shell-rs/control-rs 均无 tray 代码，parity.md 亦无此项）。

### H 安装/升级/卸载 ➖
Preview 6 为便携目录分发，无版本化安装包可执行 H1–H4。

### I 正式版安全门槛 ➖（手册允许后置）

## 缺陷清单

1. **【P1】私有默认设备选择 ABI 在 Win11 26200 必然失败**。核心以逐角色 CAS 设置 Console/Multimedia/Communications 三默认；实测该系统上 `PolicyConfig.SetDefaultEndpoint(eConsole)` 会**级联修改 Multimedia 角色**，CAS 误判「system default changed during selection」→ 回滚 → GUI 星标切默认 100% 失败（4/4 复现）。COM 探针证据：`policyconfig_probe.py` 输出（仅设 Console 后 Multimedia 同时变化）。建议：检测级联后放宽 CAS，或改用系统级联语义一次设置。
2. **【P1】播放器「选择文件」在 Windows 壳内无响应**。壳未实现 WebView2 消息桥（网页 `postMessage({command:'pick-audio'})` 无人应答），点击无对话框、无提示，300 秒超时才报错。
3. **【P2】应用会话回归后的自动重绑过慢**。守护进程有周期性源重试（日志约 2.5 分钟一轮），但 F4 实测 45 秒内未自动重绑；用户任意编辑可即时触发重绑（1 秒）。建议：会话回归事件直接触发图重建。
4. **【P2】经 soundcard 节点的硬件回环无防护**。soundcard→处理器→同线材 render 端构成穿过线材硬件的环时（画布环检测不可见），守护进程不切断、不提示，啸叫发展到满幅持续存在。对比：system 节点因实现为「排除自身进程树」对此免疫；画布内的图环会被明确拒绝。建议：对 soundcard 捕获端与渲染端为同一线材的路径做电平增长检测或建环警告。
5. **【P3】添加节点弹层搜索**：中文「播放器」搜不到处理器条目；英文关键字命中后未收敛（仍列出全部分类）。`G1_popover_player.png`、`G1_popover_virtual.png`
6. **【缺口】Windows 版无托盘**（G5 期望项未交付）。
7. **【文档】验收手册 0 章 diagnose 命令路径笔误**（应为 `..\build\tauri-dist\`）。

## F1 记录

- 第 1 次（23.0 分钟）与第 2 次（31.2 分钟）作废：图中残留缺陷 4 的 CABLE 硬件回环（B2/B3 接线遗留），录音被满幅啸叫污染（原始文件保留在 recordings 目录可复核）。
- 第 3 次（28.3 分钟）作废：不足 30 分钟（停止时机误差）。
- **第 4 次 ✅：31.50 分钟连续录音**（sonicanvas-…-162908-af2c1f19.wav，48kHz/2ch，complete=true）。链路预检 rms=0.0354 与理论值 0.05/√2 精确一致；录制全程 126 个 15 秒窗内 440Hz 内容幅度恒为 0.0500（零中断零漂移）；全文件最大样本跳变 95（−50.8 dBFS）、0 次爆音级跳变——接口无缝、样本连续。分段说明：分段阈值为 RIFF 32 位上限（2ch/16bit 约 6.2 小时），31 分钟为单文件，不涉及分段接缝。`F1_analysis.txt`、`F1_analysis.json`

## 环境恢复

- 系统默认输出已切回 Realtek Speakers（B 章曾切到 CABLE）
- 验收 Profile `验收-20260924` 保留在应用内（含全部测试图，可复核；不需要可删）
- 验收期间的录音在 `%LOCALAPPDATA%\Sonicanvas\recordings\`，关键样本已复制到本目录

## 结果回填表

| 章节 | A1 | A2 | A3 | A4 | A5 | B1 | B2 | B3 | C1–C7 | D | E1 | E2 | E3 | E4 | E5 | F1 | F2 | F3 | F4 | F5 | F6 | G1 | G2 | G3 | G4 | G5 | H1 | H2 | H3 | H4 | I |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 状态 | ✅ | ✅① | ✅ | ✅ | ✅ | ✅ | ❌② | ⚠️③ | ➖④ | ⚠️⑤ | ➖ | ⚠️⑥ | ➖ | ✅⑦ | ➖ | ✅ | ➖ | ➖⑧ | ✅⑨ | ⚠️⑩ | ➖ | ❌⑪ | ✅ | ⚠️⑫ | ✅ | ❌⑬ | ➖ | ➖ | ➖ | ➖ | ➖ |

① 拔插恢复子项留人工；② 私有默认设备 ABI 缺陷（缺陷 1），路由与显示部分通过；③ system 路径防环成立，soundcard 硬件回环无防护（缺陷 4）；④ 无测试签名环境，VB-CABLE 降级识别已验证；⑤ fixture 五项机制全通过，真实厂商插件留人工；⑥ 机制已验证，GUI 弹奏留人工；⑦ helper 缺失时明确提示不崩溃（本包未携带 helper）；⑧ 需管理员 + 可禁用设备；⑨ 会话回归后自动重绑偏慢（缺陷 3），编辑触发即时重绑；⑩ 双实体设备听感留人工，时钟校正遥测正常；⑪ 壳缺 pick-audio 桥（缺陷 2）；⑫ 150% 正常，跨屏留人工（单屏）；⑬ 托盘未实现。

机器/系统：inkstone / Win11 26200（150% 缩放）　验证人：ZCode 代执行　日期：2026-09-24　构建 commit：de61ac0

## 修复验证（fix/acceptance-findings 分支，2026-09-25）

| 缺陷 | 修复 | 验证 |
|---|---|---|
| 1 默认设备 ABI | 核心 CAS 容忍自家 Set 引发的角色级联（device_control.cpp） | ✅ `/api/system/default` 双向切换成功（修复前 4/4 失败），默认徽标正确迁移 |
| 2 播放器选文件无响应 | 改走守护进程中转：`POST /api/player/pick` → 壳窗口控制器 → 专用线程 rfd 对话框 → `POST /api/shell/pick-result` 回传（control-rs + shell-rs + web/app.js） | ✅ 完整往返拿到 path（fix2_roundtrip.json）；对话框弹出/取消路径均验证（fix2_file_dialog.png / fix2_after_pick.png） |
| 3 会话回归重绑慢 | 监督循环 poll 检测等待态节点 + 发现列表出现同路径唯一会话即强制图重同步（native.rs） | ✅ 杀进程→重启，7.6s 自动重绑，零编辑（fix4_round3/4.txt） |
| 4 线材硬件回环无防护 | validate_edge/unmute 增加 cable_loop 检测：声卡捕获端图路径到达同线材 render 端即拒绝（model.rs/routing.rs） | ✅ 成环边与直达环均被拒（含 "hardware feedback loop" 明确报错），良性边放行（fix_regression.log） |
| 5 弹层搜索 | 空分组按 trim 后内容过滤；处理器搜索并入中文默认名别名（web/app.js） | ✅ 搜「播放器」命中 Player 行、无空组头（fix5_search_zh.png） |
| 托盘未实现 | 壳加 tray-icon：左键恢复、右键菜单（Show/Quit）、关闭=隐藏到托盘（shell-rs） | ✅ 托盘图标在溢出区枚举到（UIA）；左键恢复窗口实测；关窗后进程存活 |
| 手册路径笔误 | 0 章 diagnose/list 改 `..\build\tauri-dist\` | ✅ 已改 |

注：修复 2 的实现废弃了原 WebView2 postMessage 桥方案（实验中发现其消息投递会在页面加载约 2 分钟后停止，根因未深究），改用同源 HTTP 中转 —— 行为确定性不依赖 WebView2 消息泵。原 `pickWindowsAudio` 网页函数保留未删（其他平台仍用）。
