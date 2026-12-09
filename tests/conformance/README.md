# conformance — 双平台控制面一致性测试套件(C1+C5)

同一套 REST/SSE 断言分别跑两个 daemon,两侧全绿为准(统一方案 `docs/arch-unify.zh.md` 的 C1 项,
含 C5 的 profile export → import round-trip)。断言基线是契约真源
`windows/control-rs/API-CONTRACT.md`(下文「契约 §n」均指该文件),全部为**子集断言**:
只校验契约要求的键与行为,容忍响应里的额外字段,不做全等比较。

## 怎么跑

```bash
python3 tests/conformance/run.py --daemon all     # 双侧 + 跨 daemon round-trip(npm run test:conformance 同此)
python3 tests/conformance/run.py --daemon swift   # 只跑 Swift daemon(macOS 实现)
python3 tests/conformance/run.py --daemon rust    # 只跑 Rust daemon(Windows 移植)
python3 tests/conformance/run.py --daemon all --keep   # 保留临时 home 便于排查
```

- 仅依赖 Python 3 标准库,无 pip 依赖。
- 套件**自建自起** daemon(Swift:`swift build --package-path native/control`;
  Rust:`windows/control-rs` 下 `cargo build --release`),自由端口,跑完彻底清理
  (SIGTERM 优雅停 + 兜底 SIGKILL,含音频核子进程)。
- 临时 `SONICANVAS_HOME`/`--home` 用 tempfile 目录,且预置一份最小合法 `config.json`
  (空 profiles、schema v4):一是阻断 Swift daemon「`~/.sonicanvas` 旧配置迁移」把用户真实
  配置复制进测试环境,二是让两侧从同一空态起步。绝不写用户 `~/Library` 或 `~/.sonicanvas`。
- 两侧启动方式:
  - **Swift**:`SONICANVAS_HOME=<tmp> sonicanvasd serve --port <P> --no-seed`,音频核指向仓库
    自带的 node fake helper(`test/fixtures/fake-audio-helper.mjs`,与 `npm run test:gui` 密闭环境
    同款)——`hw_fake_mic_in`/`hw_fake_speakers_out` 即该 helper 暴露的设备 slug,连边的
    技术可行性校验可过,真实 `sc-audio` 不被 spawn。需要 PATH 上有 node(缺失则回落真实音频核,
    设备连边断言可能失败,套件会打印提示)。
  - **Rust**:`sonicanvasd-rs --home <tmp> --web <repo>/web --port <P>`。**`--native` 在 macOS 上
    直接省略**——已验证可省(音频核缺位时 `hardware:false`,控制面/模型层全部端点照常工作)。
    注意其 CLI 要求显式端口 ≥1024,不支持 0 自动分配,所以套件自选自由端口传入。

## 断言范围

| 组 | 内容 | 契约 |
|---|---|---|
| health | 必填键 `ok/app/version/appVersion/profiles/activeProfileId/hardware` 及形状;平台扩展键(instanceId/processId/platform/dataDirectory/logDirectory)软断言 | §3.1 |
| 快照 | `GET /api/profiles`:version=4、profiles/blocks 数组、meta 对象、undo/redoDepth、revision(Rust 硬断言;Swift 缺该键,见下「已知差异」) | §3.2 |
| 节点 | 建 profile → BindNode 加五种节点(input/mixer/filter/recorder/device,fake ref)→ 回读 id 前缀、type/kind、channels/inChannels、params、ref、x/y、按 GUI 端口公式断言出入端口数;NodePatch(volume/x/y 落库 + freq 20..20000 钳制) | §3.2/§3.8/§3.9 |
| edges | 建边形状 `{id,from{node,ch},to{node,ch}}`;重复边 400「已存在」;成环 400「feedback loop」;删边生效回读 | §1/§3.2 |
| undo/redo | 跨出 600ms 合并窗删一个节点 → POST /api/undo 恢复节点数 → redo 重做;响应含 undone/redone/profileId/深度 | §5 |
| preferences | GET 十键全布尔;PUT 改一键回读生效且不动其余键 | §3.21 |
| 传输层安全 | 裸 socket 发请求:Host `127.0.0.1:端口` 放行;Host=攻击者域名(DNS rebinding,Origin 同源)→ 403 `invalid Host`;Host 端口≠监听端口 → 403;跨源 Origin → 403 `invalid Origin`;响应带 nosniff / no-store / `X-Frame-Options: DENY` | §0 |
| SSE | 连 `GET /api/events`:首帧 `hello`;「连接即发 profiles」;模型变更后收到含新 profile 的 `profiles` 帧(硬断言);音频依赖事件软断言 | §4 |
| 持久化 | 变更后读 `<home>/config.json`:可解析、version=4、含测试 profile | §5 |
| C5 round-trip | 同 daemon:export(裸 `{app,exportedAt,profile{name,nodes,edges}}`)→ import 为新 profile → 节点/连线数量、kind/通道集合、边拓扑一致、id 重映射、volume 参数保留;`--daemon all` 再做跨 daemon:Swift 导出 → Rust 导入 → 同口径比对 | §1 |

## 音频依赖软断言说明

`levels`/`apps`/`ambient`/`recordings`/`source-error` 依赖真实音频活动(激活的图、进程变化、
录音、声源错误),在密闭环境里多数不会发布。套件**静置收帧数秒:有则校验负载形状,无则记
`SKIP(原因)`、不算失败**——原因按侧标注:Rust 在 mac 上省略 `--native` 无音频核;
Swift 的 fake 核无激活图/无音频活动。`hello`/`profiles` 等纯控制面事件始终硬断言。

## 跨 daemon round-trip 说明

`--daemon all` 时,Swift 侧测试图的导出载荷会再导入一个新起的 Rust daemon:同一份
`{name,nodes,edges}` 在两侧解出相同的节点种类/通道集合与边拓扑(以 kind+ref+ch 指纹比较,
不比运行时生成的 id),并断言 id 重映射与参数保留。这直接验证「导出即跨平台」承诺
(fake 设备引用、中文默认节点名在两侧都被原样接受)。

## 差异收敛记录(arch-unify C3/C4/C6 后)

以下差异已于 2026-09-25 的 C4/C6 收敛,对应断言已从 SKIP 升级为硬断言(PASS):

- 快照 `revision`(单调递增)—— Swift 已补,并有 `check_revision_monotonic` 断言。
- SSE 连接即发初始 `profiles` 帧 —— Swift 已补(onSSEOpen 钩子)。
- health 平台身份键(platform/instanceId/processId/dataDirectory/logDirectory + desktopShell)
  —— 两侧齐;platform 按宿主 OS 上报(Rust 原来恒报 windows,已修)。
- SSE hello 负载携带 platform 且与 health 一致(mac 为带 ok:true 的超集,契约 §4 注)。

仍然存在的已知差异(套件不判 FAIL;均为有意的平台语义或契约注记):

- **连边可行性校验**:Swift 在音频核就绪时对 input/device/soundcard 端点做硬件存在性校验
  (fake helper 使其可过);Rust 无此校验(纯模型层)。套件两侧均绿,不构成行为分叉。
- 音频依赖 SSE 事件(levels/apps/ambient/recordings/source-error)在无核/静置时为软断言。

## 退出码

0 = 全部通过(SKIP 均注明原因);非 0 = 存在 FAIL。某侧 daemon 构建或启动失败时该侧记
`BLOCKED` 并附构建日志/daemon 日志,不影响另一侧继续跑。
