# 待修清单（backlog）

> 2026-08-28 审计整改后的遗留项。第一轮已修：全部 严重/高/中 级问题（驱动 D1–D5、音频核 C1–C6/C8、
> 插件宿主 P1–P8、后端 B1–B3、前端 F1–F6、开源表面积 O1–O5 的可本地执行部分），提交
> `5c954e2..0a2767f`。**第二轮（同日，`audit-fixes` 分支）已修完本文件原「低优先级修复项」
> 全部 7 项：C7（源电平归一 + DSP 测试锁定）、P9（LV2 Turtle 空前缀 / UTF-8 / bundle 尾斜杠）、
> P10（Edit 菜单 / windowDidExitFullScreen 拼写 / stopDaemon SIGKILL 兜底）、F7（弹层表单
> 防 SSE 重建清空）、F8（多录音机计时全量推进）、B4（辅助进程超时杀子进程 + 清定时器）、
> B5（配置损坏 .corrupt 备份 + 抛错 + save fsync，含回归测试）。** 现只余**发布待办**与
> **工程备注**，编号沿用审计报告。

## 一、低优先级修复项 —— 已全部修复（第二轮）

原 C7 / P9 / P10 / F7 / F8 / B4 / B5 七项详细记录见本文件历史版本（git log docs/backlog.md），
修复细节见 `audit-fixes` 分支提交。

## 二、发布待办（依赖外部动作，代码已就绪）

| 事项 | 依赖 | 说明 |
|---|---|---|
| `git push` + 合并 | 仓库写权限 | 两轮整改都在 `audit-fixes` 分支（第一轮 7 提交 + 第二轮低优先级修复），本地 main 与 origin/main 同步；push 分支后走 PR 或直接合 main，`test.yml` 首跑即出徽章 |
| 转公开 + description/topics | **仓库 owner**（本机 gh 账号 `nolangz` 无 `xiongyihui/sonicanvas` 管理权限） | `gh repo edit xiongyihui/sonicanvas --visibility public --accept-visibility-change-consequences --description "Open-source audio routing studio for macOS — per-app capture, virtual sound cards, mixing, AU/CLAP/LV2/VST3 effects, and recording on a node canvas. A free Loopback alternative." --add-topic macos --add-topic audio-routing --add-topic core-audio --add-topic virtual-audio-device --add-topic blackhole-alternative --add-topic clap --add-topic vst3` |
| Developer ID 公证（O4 本体） | Apple Developer 账号（$99/年） | 「要管理员密码装音频驱动」的品类里公证是转化率基础设施；也解锁 Homebrew cask 主库与 macOS 15 正常打开体验。README 的 Gatekeeper 引导已先按 macOS 15 流程改对 |
| Homebrew cask | 公证完成后 | 提交到 homebrew-cask（未公证包主库不收） |
| 30 秒演示 GIF 置顶 | 录屏 | 审计建议的一镜到底：「音乐 App 自动跳上画布 → 拉线进 AU 混响 → 连到录音机 → 电平流起来」——相对 BlackHole 类项目唯一性最强的画面。`scripts/readme-shot.mjs` 的密闭 harness 可扩展成逐帧驱动 |
| Show HN / r/macapps / 中文渠道发布 | 前三项就绪后 | 讲动机（Loopback 贵、Soundflower 死、BlackHole 无 UI）+ 架构一句话 + 诚实列限制；中英 README 已双线就绪 |
| 建 good-first-issue | 转公开后 | 原标 `[GFI]` 的 6 项已在第二轮修完；剩审计另点名的：`html lang` 跟随 i18n 切换、服务端错误文案与默认节点名 i18n（现为中文硬编码）。连线 tooltip 键盘可达性已在 v13 交互轮闭环 |

## 三、当轮整改的工程备注（非缺陷，后续迭代可考虑）

- **插件探测读线程微竞态**：`plugin_host.swift` `runProbeProcess` 超时路径下，2s 收尾等待
  到期后主线程读 `NSMutableData` 时读线程理论上仍可能在 append（子进程把管道传给了孙进程时）。
  最坏是该插件条目解析失败记为错误，不影响其他插件；要绝对干净可在读盒上加锁。
- ~~连线 tooltip 的键盘可达性~~ **已解（v13 交互轮）**：连线交互重构后 tooltip 不再是唯一
  入口 —— 键盘路径：聚焦连线 Enter = 选中 → Delete = 断开 / M = 静音；右键菜单（可键盘导航）
  提供全部操作；tooltip 升级为悬停操作条（静音 + 断开）。
- ~~`meterSnapshot` 槽清零的 CoW 分配发生在 meterLock 内~~ **已修（第三轮·偶发卡顿排查）**：
  快照改为值拷入复用平铺缓冲 + 原地清零，各锁内零分配；同轮还把渲染路径抢的全部 NSLock
  （图锁/driveLock/FrameRing/录音 ioLock/两处重采样器/被动电平锁）换成 os_unfair_lock
  （优先级捐赠），被动电平的 HAL RPC 移出锁外，采集回调与录音 enqueue 稳态零分配。
- **断路器粒度**：当前按「图中插件集合签名」整体降级/解除；审计的长期方向是插件宿主独立
  进程 + 共享内存环（崩溃隔离到单插件），以及重启后逐插件试探定位肇事者。
- **实时卫生的剩余已知项（影响极小）**：`meterSums` 通道数在图变更后首个渲染周期内按需
  增长（meterLock 内一次小分配，仅拓扑变化时）；录音 writer 落盘不及时时 `pending` 超过
  预留容量会在音频线程增长一次（摊销）；`emitLock` 仍为 NSLock（只在控制/巡检线程使用）。
- ~~拖参数滑杆不跟手（松手 ~350ms 后才生效）+ 换图释放旧图落在实时路径~~ **已修（第四轮）**：
  ①前端 `debouncedPatch` 由纯尾沿去抖改节流+尾沿 —— 拖动全程每 ms 周期持续送中间值
  （原实现拖动期间一个请求都不发）；②`engine.updateNode` 对纯参数 patch（volume/freq/
  filterType/inputGain/pluginParams/…）标记 `fastSync`，audiocore 同步去抖 150ms→30ms
  （拓扑变更仍 150ms 合并突发）；③核侧 `mix.set` 换图后旧图进两代退休表，第三次换图时在
  控制线程锁外释放 —— 原实现旧图最后引用或在渲染锁临界区内析构（控制线程持锁做几十次
  free），或落在渲染线程（driveMix 周期中间换图时整图在音频线程析构），拖滑杆 = 高频
  mix.set 正是卡顿窗口。验证：真核冒烟 75ms 间隔 40 次全图扫频换图，meters 中位 105ms、
  p95 与静置对照完全一致（211/208ms，watchLoop 固有节拍），mix.set RTT ≤2ms。
- ~~VST3 枚举在本机全崩~~ **已修（v13.4）**：根因 = bundleEntry 实参按 macOS 契约应为
  CFBundleRef，旧实现传了 char* 路径（DPF 忽略参数侥幸能跑，JUCE 解引用即 trap）。
  修后 Surge/Vital/Krotos 枚举+探测全通。VST3 乐器（IEventList 音符递送）仍未实现 ——
  乐器用 CLAP/AU；VST3 效果器可用。
- **插件实例的线程架构（第五轮起）**：有图形会话时实例创建/最终释放路由到 AppKit 主线程
  （`makeInstanceRouted` / reconcile 的 RetiredBox 移交）—— JUCE 系插件把「消息线程」锁定为
  首次实例化线程，编辑器（guiCreate/MessageManagerLock）必须同线程，否则与控制线程的
  main.sync 互等死锁（实测 Surge XT CLAP）。控制线程仍是唯一命令入口；插件的 main-thread
  语义调用（init/activate/destroy/gui）全部落主线程，与 DAW 宿主一致。无头环境原地创建不变。
- **v14（SEQ/Block）的 v2 留门**（设计定案见 docs/design-v14-blocks.md；其中「调制线」
  一节经用户实测定案移除 —— 画布保持两种线：一切皆音频/MIDI；重启该方向时按设计稿
  第 0/1 节重做即可，实现要点已验证可行）：
  ①SEQ v2 = 全局 transport（多 SEQ 同步 + Ableton Link）、swing/概率/力度/多轨、CLAP
  事件 time 字段的样本级偏移（链路现成，v1 事件落块边界）；②Block 宏参数（映射内部
  参数到卡面旋钮，Bitwig macro —— Block 好用的关键，v2 最高优先）与双击进入子画布
  原位编辑；③send/receive 无线总线与场景快照（纯编译器变换/配置层，便宜高杠杆）。
  实现注记：SEQ 每步事件经 `queueNotes([(…)])` 有一次小数组字面量分配（音符级频率，
  非每回调，与录音落盘同级摊销）；Block 电平别名 `chMax` 以内部节点声道数为准（Block
  卡通道多于内部喂源时尾声道无读数，影响极小）。
- ~~tap 巡检误报 stalled 反复重建 —— muteOriginal 周期性失效（原声断续漏出）~~ **已修（第四轮）**：
  watchLoop 的 `now` 是巡检开头一次性快照，逐源 HAL 查询期间采集回调仍在刷新
  `lastDataHostTime`；时间戳比快照新时 `now &- last` 无符号回绕 ≈ 2^64 ticks ÷ 24MHz =
  768,614,336,404s（与用户 daemon.log 的 idle 值分毫不差）→ 必大于 3s 阈值 → 每隔几秒
  误报 `source.stalled` → tap 拆建循环：拆除空窗内 mute 不存在（应用原声漏出，听感
  「断断续续地播放」），采集流同步断截（另一类偶发卡顿）。修为时钟差夹紧非负（回调比
  快照新 = 健康，idle=0）。真实 stall（聚合 master 失效）路径语义不变。

## 四、用户视角迭代（2026-08-31，user-journey-iteration 分支）新增工程备注

> 本轮同时闭环 kimi 清单：一1（CORS 通配移除 + Origin 同源校验）、一3（deviceMuted
> 分行）、三1（路径穿越用例 + i18n 对称断言）、五4（插件 bypass 可视化）—— 详见
> kimi-feedback.md 更新记录与 feedback.md v15。仍开放：一2（核换图拆除竞态，靠看门狗
> 兜底）、二2（app.js 拆分）、四5（录音实时字节数需核侧 meters）。

- **混音器 mono 总线的用户认知陷阱**：现设计为 N 入/1 出（per-input fader，单输出
  扇出到目标全部输入端口 —— `web/app.js` mixgain 注释）。立体声源经混音器后 L/R
  合并为 mono（用户实测：test.wav 双声道进 4ch 混音器，音箱只收到合并单声道）。
  Loopback 等竞品的 mixer 为立体声总线。用户视角走查时被误认为 bug（连续两路
  POST 出线一条 400「源端口越界」即由此来）。若保留 mono 设计，建议：卡片上加
  「mono 总线」徽标/说明；若走向立体声总线，需评估 per-input fader 语义与
  端口模型（1 出 → 2 出）的迁移。
- **doctor 压垮在跑真核**：`sonicanvas doctor` 对 live daemon 全速压测时，真核曾出现
  连续 3 次 mix.set 超时 → 看门狗杀核重启（音频瞬断）。看门狗自愈符合设计，但
  doctor 与日常使用并发时宜降速/隔离（独立 config 已做，音频核是共享的）。
- **服务端事件文案 i18n**：pushEvent 文案（系统声音采集已开启/插件扫描失败…）
  中文硬编码进事件列表（设置→关于 可见），英文 UI 下混杂显示。已有 backlog
  条目覆盖服务端文案 i18n，此为补充实例。
- **AU 参数单位元数据**（本轮已做）：au_host 扫描补 `unit`/`unitName`；GUI 按单位
  格式化（ms/Hz/%/dB…）。CLAP/LV2/VST3 的原生单位元数据（VST3 ParameterInfo
  unit、LV2 units 扩展）尚未接，现以参数名后缀启发式兜底。
