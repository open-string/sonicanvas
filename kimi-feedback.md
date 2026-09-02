# sonicanvas 项目分析与改进建议（kimi 分析轮）

> 基于当前 HEAD（a938473）全量代码走查：src/（Node 控制面）、native/（Swift 核 + 插件宿主 + HAL 驱动 + 壳）、web/（GUI）、test/ 与 scripts/。
> 与 feedback.md 的关系：那是一份**演进实录**（每轮已落地什么），本文是**面向下一轮的新快照**，只列当前仍然成立的问题与新机会，条目附代码位置。
> 代码规模参考：web/app.js 4049 行 / virtual-audio.c 3080 / sc-audio.swift 2836 / server.js 712 / 其余见各节。

> **更新记录（7c9ec7f → a938473 复核）**：四轮新提交已逐条对照本清单 ——
> - `c97c32f` 开箱三件套（首启自动弹麦克风授权 / 虚拟声卡入口前置 / 全新安装 seed 默认画布：虚拟声卡+信号发生器+录音机+演示连线）——**空画布冷启动体验短板已补**（原「四、UX」隐含项，seed 后新用户开箱即有可听可录的通路）；`server.js:48 seedProfileCanvas` + `firstRunSeed` 开关（密闭测试关闭）实现干净，soundcard 测试 +2。
> - `9e599ee` / `b1fa83f` 修复壳侧两个 reopen 崩溃（`isReleasedWhenClosed` 悬挂窗口 / 退出半死期 SIGSEGV，均有 .ips 实锤与复现验证）——属**壳生命周期**问题；「一2 核换图拆除崩溃」是另一处（CoreSession 拆除竞态），**仍然开放**。
> - `a938473` 菜单激活 Profile 画布跟随修复 + `__shellCommand` 无条件暴露（gui-test 可直接断言菜单命令）——壳↔网页桥的可测性改善。
> - 其余条目（CORS、app.js 拆分、一次性 CLI、插件 bypass 等）对照新代码复核**全部仍然成立**，行号已同步。

> **更新记录（user-journey-iteration 用户视角走查轮，2026-08-31）**：又闭环一批 ——
> - **一1 CORS 全开**：✅ 通配 ACAO 移除 + 带 Origin 且 ≠ 本源一律 403（浏览器跨源必带
>   Origin；curl/CLI 无 Origin、GUI 同源不受影响）。api.test +4（跨源 GET/POST 403、
>   放行、ACAO 不再下发）。loopback token（LAN 场景）仍留待开放 LAN 时做。
> - **一3 deviceMuted 单行**：✅ 声明/函数体分行。
> - **三1 测试缺口**：✅ 静态文件路径穿越 3 用例（../../、%2e%2e、深层上跳）；✅ i18n
>   zh/en 键对称 + app.js 用键可解析两条静态断言（package.json test 列表已含）。
> - **五4 插件 bypass 可视化**：✅ mix.set warnings → audiocore 差分 emit plugin-status →
>   SSE → toast + 节点「直通」徽标（恢复即清）；`GET /api/hardware` 带 pluginWarnings；
>   makeInstance 失败原因落日志（setLogSink 此前无调用方已修）—— 详见 feedback.md v15。
> - 顺带（走查轮新发现，非本清单条目）：sysroute 默认输出滞留环回卡兜底、⌘D 副本
>   pluginId 双重前缀、computeLive player/seq 连线恒虚线、键入精确频率被刻度量化 ——
>   全部修复并有回归，见 feedback.md v15。

> **更新记录（uiux-simplify 分支复核，2026-08-30）**：UI/UX 章节多条已落地 ——
> - **四1 连线图例**：✅ 帮助面板「连线语言」分组 + 空画布微型图例（样本线复用语义色/虚实）。
> - **四2 事件日志视图**：✅ 服务端环形缓冲（核/AutoLife/驱动/录音/虚拟声卡/系统采集/插件扫描失败）+ SSE 实时推送 + 设置「关于」页「最近事件」分区（分类着色、实时追加）。
> - **四3 小屏画布**：部分改善——FAB/小地图同角避让、窄窗卡片特例移除（卡宽单一事实 230px）；泳道相对化仍不做（自由画布不加约束）。
> - **四4 键盘可达性**：低成本步已做——节点卡容器 role=group + aria-label（读屏可报节点）；完整画布键盘流仍属大工程、保持开放。
> - **四5 录音时长/大小实时**：录音完成时长已入最近事件（`录音完成：文件 · Ns`）；进行中的实时字节数仍需核侧 meters 携带，保持开放。
> - **二2 app.js 拆分**：未做（本轮 41 文件 +875/−207，主文件仍 ~4.5k 行，下一轮建议照原拆分清单执行）。
> - **五4 插件 bypass**：未做，仍然开放（基建已在核侧）。

## 总体评价

架构分层是健康的：模型/引擎/核协议/GUI 职责边界清晰，「音频样本不出 Swift 核」「单一 compileGraph」「统一 {ok,data} 信封」几条主线纪律保持得很好；测试（后端 134 + GUI 117 断言）与文档同步度在同类个人项目里属上乘。以下按优先级列出可改进项。

## 一、安全与健壮性（最值得先做）

### 1. CORS 全开 + 无鉴权 = 任意网页可驱动本机 daemon【高优先】

`src/api/server.js:558` 对**所有**请求返回 `Access-Control-Allow-Origin: *`。feedback.md 已记「daemon 127.0.0.1 无鉴权」，但 CORS 全开让问题从「本机其他进程」扩大到「**用户浏览器里任意网站**」——恶意页面可直接 `fetch('http://127.0.0.1:7788/api/devices/control')` 调系统音量、`/api/permissions/request` 弹 TCC 窗、读取 Profile 与设备表。建议：

- 直接删掉 CORS 头（GUI 由 daemon 同源伺服，shell/浏览器都无需跨域）；若确有跨域开发场景，白名单 `http://127.0.0.1:7788` 回显 Origin。
- 中期可加 loopback token（daemon 启动生成随机 token 写入 `~/.sonicanvas`，GUI 注入、CLI 读文件），为「开放 LAN」铺路。

### 2. 换图拆除期核崩溃（SIGILL/SIGBUS）根因未解

feedback.md v10.8 已记录两次修复回退，目前靠看门狗 1s 自愈兜底。这仍是**音频核**稳定性的最大黑点（注意区分：`9e599ee`/`b1fa83f` 修掉的两个 reopen SIGSEGV 是壳窗口生命周期问题，已闭环；本条是 CoreSession 拆除竞态，仍开放）。下一轮可试的方向：stop 时不立即释放 CoreOutput/CoreSource，改「引用计数 + 惰性回收池」（延迟 N 秒或下次 hello 时统一释放），避开 IOProc 对 passUnretained 对象的悬挂引用窗口；并给 `driveMix` 加防御性 nil 校验。

### 3. `deviceMuted` 函数体与声明挤在一行

`native/sc-audio.swift:265` —— 声明与函数体同一物理行，属编辑事故残留，顺手修。

## 二、可简化的代码

### 1. `sc-audio` 一次性 CLI 子命令与核协议大面积重叠

`native/sc-audio.swift` 里 `list / capture / play / tap / vol / fmt / default* / loopback` 等一次性模式（`runCapture:350`、`runPlay:479`、`runProcessTap:2430`、`runLoopbackTest:2583` 等约 600+ 行）与常驻核能力重复，v5 遗留至今未清。它们的价值只剩调试排障，但维护成本是每次核协议演进都要同步两处。建议：保留 `list / perm-status / request-av / tap-permission / graph-selftest / plugin-scan / plugin-probe`（权限与隔离探测必须独立进程），**删除** capture/play/tap/loopback 四个音频一次性模式（`sonicanvas debug` 已覆盖排障路径，且走常驻核）。

### 2. `web/app.js` 4049 行、131 个顶层函数，拆分时机已到

v10.6 已抽出 web/lib/{dom,net,icons,zoom,place}，且 `src/core/placement.js` 已瘦身为 14 行的纯包装（几何单一来源化完成，是好榜样）；但主文件仍在膨胀（v10.6 约 3k 行 → 本报告首轮 4024 → 现 4049）。自然的下一步切分（按现有分区注释即可成模块）：

- `lib/cards.js`：`sourceCardHtml / outputCardHtml / soundcardCardHtml / procNodeHtml / portsHtml / volRowHtml / devCtlHtml / meterHtml`（982–1246 行，约 260 行纯 HTML 模板，零状态，最易抽）；
- `lib/popovers.js`：添加/插件参数/Profile/最近录音四个弹层（2275–3560 行区间的 ~600 行）；
- `lib/meters.js`：computeTargets / rafMeterLoop / meterFrame / bindMeterDom（2072–2243）；
- `lib/settings.js`：设置弹层 + 权限引导（3658–3980，~320 行）。

抽完 app.js 可回到 ~1500 行的「状态 + 编排」核心。代价低（延续 live-binding 注入惯例），收益是每次改卡片/弹层不再碰同一个巨型文件。

### 3. 四个插件宿主的重复结构

clap/au/lv2/vst3 四个宿主各自实现 `queueParams / paramValue / processBlock / bypassCopy / probe*`（如 `clap_host.swift:593` 与 `au_host.swift:261` 的 bypassCopy 逐行相同）。GraphPluginInstance 协议已统一签名，可再进一步：bypassCopy、平面↔交错转换、参数 diff 投递骨架下沉 `plugin_host.swift`（约 -150 行），格式差异只剩 activate/render/参数机制。

### 4. 小项

- `src/core/audiocore.js:334` 已标 deprecated 的 `devices` 字段——确认 CLI graph 不再引用后删除。
- `scripts/` 里 `debug-ui.mjs`（133 行，已标注仅冒烟）、`explore.mjs`（116）、`interact.mjs`（171）三个 agent 驱动脚本功能重叠，可合并为一个带子命令的工具或移入 `scripts/dev/`。
- `test.wav` 在仓库根目录且被 `*.wav` gitignore——它现在只被 dsp/doctor 校准用，建议移入 `test/fixtures/` 并在脚本里改路径引用，根目录少一个杂散文件。

## 三、可提升的工程质量

### 1. 测试覆盖缺口

对照模块清单，以下缺直接测试：

- `src/core/perms.js`（166 行，TCC 深链/请求编排）——只有 fake helper 间接覆盖，深链白名单、双通道回退逻辑无密闭用例；
- `src/core/store.js` 原子写（rename 崩溃恢复路径）；
- `src/api/server.js` 静态文件伺服的路径穿越防护（`normalize + startsWith` 逻辑值得 2 条用例，它是安全面）；
- `web/i18n.js` 词典对称性——zh/en 当前 127:127 对齐，但没有测试守住，建议加一条「两语言 key 集合相等」的静态断言（读源码正则即可，10 行）；
- 撤销栈的 undo 上限（UNDO_LIMIT 50 截断行为）；
- **真实 DSP 集成用例的环境脆弱性**：`c97c32f` 提交记录里出现「真实 AU DSP 一例为预先存在的环境失败」——依赖系统组件/第三方插件存在的用例（AULowpass、Dragonfly）应有 skip 而非 fail 的语义（LV2/VST3 已是「未装则跳过」，AU 这条可对齐），否则红绿信号被环境噪音稀释。

### 2. `devices.changed` 全量事件与 ambientSweep 全量巡检

feedback.md 多次记录仍未做：核每 500ms 全设备 `DeviceIsRunningSomewhere` 查询（`sc-audio.swift:1555 ambientSweep`），事件也是全量推送。设备数多时（虚拟声卡可达 16 个 ×64 通道）可按签名差分驱动。收益中等，可排期。

### 3. Node 侧无静态检查

项目零依赖是优点，不必引 TypeScript；但可以低成本加 `node --check` 之外的保障：`tsconfig.json` + `// @ts-check` 仅对 src/ 开 checkJs（devDependency 一个 typescript），能在不构建的前提下抓住 i18n 键拼写、参数个数漂移一类回归。

### 4. 真机长跑指标未入测试

feedback.md 记载 RSS/CPU 巡检都是手工轮次。可以把「静置 5 分钟 RSS 增量 < 1MB」写成可选的 `npm run test:soak`（默认跳过，CI/发版前跑），把 v10.7 内存泄漏这类回归固化成断言。

## 四、UI/UX 改进

### 1. 连线规则认知成本高

「颜色=类型 / 虚实=有无流 / 深浅=mute / 线宽=交互态 / 系统流恒粗 1px」已经是五维编码，加上色弱冗余后信息全靠用户自己悟。**`c97c32f` 的 seed 默认画布让新用户开局就看到带演示连线的红绿线网，图例缺失的认知成本反而变高了**。建议加一个常驻的**图例入口**（左下工具条加「?」，seed 画布里它就是第一个该被点的东西），以及 `#flow-tip` 悬停时除了「断开」再显示一行语义（「系统默认输出流 · 有音频」），把编码显性化。

### 2. 错误恢复引导弱

核崩溃看门狗自愈、插件加载失败降级直通、权限秒拒——这些 GUI 目前只有 toast 或警示角标一闪。建议「设置 → 关于」里加**最近事件日志**视图（核重启 / 插件降级 / 端点失败，daemon 已有 `log` 事件流，只需落一个环形缓冲 + 一个 tab），用户自查能力会强很多，也减少反馈轮次。

### 3. 小屏/窗口缩小时的画布

GUI 显然以桌面宽窗口为前提（三泳道 x=36/390/780 硬编码于 app.js 落位逻辑与 minimap 算法）。窗口很窄时 minimap 与左下控件会互相挤压。低优先，但一个 `min-width` 媒体查询或泳道相对化能兜底。

### 4. 键盘可达性遗留

v10.9 做过一轮 Tab 走查，但画布节点本身仍不可键盘聚焦（选中/连线/删除全靠指针）。完整做是大工程；低成本的一步是让 ⌘F 搜索定位成为官方键盘流入口（已有），并在节点卡上补 `aria-label`（当前端口只有 title）。

### 5. 录音机体验

录音只有「开始/停止 + 最近录音列表」，没有**录音中电平以外的时长/大小实时显示**（计时是纯本地时钟，文件大小要停止后才知道）。record.start 响应已建文件，核可以顺手在 meters 事件里带上进行中的字节数，GUI 显示「REC 00:12 · 3.4MB」。

## 五、值得新增的功能（按投入产出排序）

1. **Profile 快速切换全局热键**（壳侧）：菜单栏已有「配置」动态列表，加 ⌘1..⌘9 切换 Profile 是半小时的事，高频操作收益大。
2. **应用音量归一化（per-app gain 预设）**：应用节点已有内部增益；加一个「记住每个应用的音量」偏好（按 ref.name 存 meta），下次自动上画布时恢复——解决「每次重开会议软件都要重拉音量」。
3. **录音格式/质量选项**：核内 RecordState 目前固定 Int16 WAV；加 Float32 WAV / CAF 选项只是一行格式参数的事（`writeWav16` 旁已有格式基建），播客用户会要。
4. **插件旁链/bypass 按钮**：插件节点卡加一键 bypass（核侧 bypassCopy 已现成），调参对比干湿声是刚需，目前只能删节点。
5. **电平条数值读出**：悬停电平条显示当前 dBFS 数值（数据已在 meterTargets 里，纯 GUI）。
6. **CLI `sonicanvas snapshot/restore`**：把当前生效图（含设备音量、默认输出）存成快照一键恢复——engine 已有 undo 快照基建，导出成命令很便宜，远程排障/会议前复位场景实用。
7. **MIDI 乐器插件支持**（大项）：当前乐器插件被显式拒绝。若做，需虚拟 MIDI 源 + CLAP/VST3 note 事件通路——工作量大，建议等插件系统稳定后再议。

## 六、仓库卫生

- `gui-test-screenshots/` 已 gitignore 但**历史里仍有 8 张 PNG 被 track**（`git ls-files` 可见 t01/t02/t08/v3-v6）。当前轮截图目录与历史遗留并存，建议 `git rm --cached` 清掉旧文件或保留 latest/ 一组作为基线。
- 根目录文档三份（architecture/feedback/audio-dev）+ 本文，职责清晰；建议 feedback.md 封顶归档（它已是 434 行实录），新观察统一进本文滚动更新。
- `build-dmg.sh` 的 ad-hoc 签名是分发最大障碍（TCC 每次重编译失效）。Developer ID + 公证需要账号，但脚本里可以先加 `CODESIGN_IDENTITY` 环境变量钩子，有证书的人一条命令切正式签名。

## 优先级建议

| 优先级 | 条目 | 理由 |
|---|---|---|
| P0 | 一1（CORS） | 单行修复关闭真实攻击面 |
| P0 | 五4（插件 bypass） | 已有全部基建，用户价值直接 |
| P1 | 二1（一次性 CLI 清理） | 降 Swift 核维护面 ~20% |
| P1 | 二2（app.js 拆分） | 每次 GUI 迭代都受益 |
| P1 | 四2（事件日志视图） | 降排障成本，反哺反馈质量 |
| P2 | 一2（核崩溃根因）、三1（测试缺口）、五2（应用音量记忆） | 排期做 |
| P3 | 其余 | 机会型 |
