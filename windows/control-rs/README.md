# sonicanvasd-rs —— Rust 版 Windows 控制面守护进程

用 Rust 重写的 Windows 控制面（替代 `windows/control` 的 C# 实现），与现有 Web GUI、
C++ 原生音频核（`sc-audio-win.exe`）协同工作。行为契约见 [docs/API-CONTRACT.md](../../docs/API-CONTRACT.md)（仓库级跨平台真源；本目录 API-CONTRACT.md 仅为历史指针）。

## 与 C# 版的差异（设计决定）

- **无桌面壳**：不再启动 WinForms/WebView2 窗口（原生 menubar 随之移除），应用 = 守护进程 + 浏览器。
- **虚拟声卡外部化**：不管理自研驱动；识别 VB-CABLE / Voicemeeter 等外部线材设备并合成为
  卡对象注入 `/api/physical` 与 `/api/vdevices`（`driver:false, canCreate:false, external:true`），
  增删改由外部驱动自带安装器完成。
- 明确降级为 501/400：`/api/shell/*`、`/api/driver/*`、`/api/apps/pick`、`/api/player/pick`、
  plugin-replace preview/execute。未实现：应用接管（route-guardian）、midi-service、
  插件参数热保存回写、`--contract` 模式。

## 构建（x86_64-pc-windows-gnu，免 MSVC）

依赖：rustup（stable gnu 工具链）+ w64devkit（仅借用 `as`/`dlltool`）。

```sh
mkdir -p ../../build/rust-shim
cp ~/tools/w64devkit/bin/{as,dlltool}.exe ../../build/rust-shim/
export PATH="$HOME/.cargo/bin:$HOME/.rustup/toolchains/stable-x86_64-pc-windows-gnu/lib/rustlib/x86_64-pc-windows-gnu/bin/self-contained:<repo>/build/rust-shim:$PATH"
cargo build --release
```

注意：不要把完整 w64devkit/bin 放进 PATH —— 其 gcc/ld 会拦截链接且缺 libgcc_eh 报错
（详见 `.cargo/config.toml` 注释）。

## 运行

```sh
target/release/sonicanvasd-rs.exe \
  --home <状态目录> --web <repo>/web --port 18439 \
  --native <repo>/build/windows-mingw/sc-audio-win.exe
```

stdout 出现 `SONICANVAS_READY http://127.0.0.1:18439` 后浏览器打开该地址。
状态目录含 `config.json`（原子持久化）、`control.lock`（单实例）、`recordings/`、`logs/`。

## 验证过的链路

- 契约全端点（health/profiles CRUD+undo-redo+blocks/preferences/SSE 全事件/静态文件/
  physical+外部线材/apps/hardware/diagnostics/设备控制/system-audio/permissions/
  vdevices 外部模式/record 全流程/plugins 扫描/midi/兼容性探测）
- 端到端：tone(amp=0.4) → recorder → 录音 WAV peak=0.400 / rms=0.283
- 核监督：杀核心后 1s 内报离线、自动重启恢复
- 持久化：重启守护进程后 profiles/激活状态/偏好完整恢复
