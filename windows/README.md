# Windows 开发入口

状态日期：2026-09-18；分支：`rust`。

Windows 与 Mac 在同一仓库开发，共用产品模型、Web UI 和协议语义。`rust` 分支起
Windows 栈为全 Rust：控制面守护进程与桌面壳由 Rust 实现（替代早期 C#/.NET 版，
相关工程与安装管线已移除），C++ 原生音频核（WASAPI）不变。

## 组成

| 组件 | 位置 | 说明 |
|---|---|---|
| 控制面守护进程 | `control-rs/` | axum HTTP/SSE + 模型引擎（undo/blocks/持久化）+ C++ 核监督；CLI bin 与可嵌入 lib 同体 |
| 桌面壳 | `shell-rs/` | Tauri 2：同进程内嵌守护进程 + WebView2 窗口；无边框（标题栏与 Web 顶栏融合）、无原生菜单栏 |
| 原生音频核 | `audio/` + `include/` | C++（MSVC 或 MinGW）；JSON 行协议见 `audio/core_protocol.hpp` |
| 自有驱动（可选） | `driver/` | WaveRT 测试签名包，默认不装 —— 虚拟声卡走外部线材（VB-CABLE/Voicemeeter），守护进程自动识别并注入 |
| 行为契约 | [docs/API-CONTRACT.md](../docs/API-CONTRACT.md) | 仓库级跨平台 HTTP 端点/SSE/字段形状真源（macOS Swift 与 Windows Rust 共用） |

早期 C# 时代的验证记录见 `../docs/windows-preview-*-validation.zh.md`（历史证据，
不作为当前 Rust 栈的测试结果）。

## 构建

### 一键编译 + 组装 + 运行（推荐入口）

```sh
powershell -ExecutionPolicy Bypass -File windows/scripts/build-app.ps1
```

编译桌面壳（内嵌守护进程）→ 组装 `build/tauri-dist/` 便携布局（exe +
WebView2Loader.dll + web/ 镜像 + 原生音频核回退）→ 退出旧实例并启动。
改 `web/` 后可加 `-NoBuild` 跳过 Rust 编译快速刷新；`-NoLaunch` 只编译组装。

### Rust 控制面与桌面壳（x86_64-pc-windows-gnu，免 MSVC）

依赖：rustup stable-gnu + w64devkit（借用 `as`/`dlltool`/`windres` 预处理）。

```sh
mkdir -p ../../build/rust-shim && cp ~/tools/w64devkit/bin/{as,dlltool,windres}.exe ../../build/rust-shim/
export PATH="$HOME/.cargo/bin:<rustup>/lib/rustlib/x86_64-pc-windows-gnu/bin/self-contained:$HOME/tools/w64devkit/bin:$PATH"
cd windows/control-rs && cargo build --release   # 守护进程
cd windows/shell-rs && cargo build --release    # 桌面壳（链接器差异见各自 .cargo/config.toml）
```

### C++ 原生音频核

MSVC（历史路径）或 MinGW：

```sh
export PATH="$HOME/tools/w64devkit/bin:$PATH"
cmake -S windows -B build/windows-mingw -G "MinGW Makefiles" -DCMAKE_BUILD_TYPE=Release -DBUILD_TESTING=OFF
cmake --build build/windows-mingw --target sc-audio-win -j
```

MinGW 注意：CMakeLists 已带 GCC 去虚化误编译修复（`-fno-devirtualize`），勿回退。

## 运行

守护进程（浏览器模式）：

```sh
control-rs/target/release/sonicanvasd-rs.exe \
  --home <状态目录> --web web --port 18439 --native <sc-audio-win.exe 路径>
```

桌面应用：`Sonicanvas.exe` 与 `web/`、`sc-audio-win.exe`、`WebView2Loader.dll`
同目录（便携布局）直接运行；webview 走系统 WebView2 Evergreen，无需自带运行时。

## 测试

- `tests/control_http.py` / `audio_end_to_end.py` / `plugins_http.py` —— HTTP 行为
  测试，`--control` 直接传 Rust exe（`.dll` 仍走 `--dotnet` 前缀，兼容历史产物）。
- `tests/cli_smoke.py`、`native_protocol.py` 与 C++ ctest 套件照旧。
- 已随 C# 移除：cli_http / compare_mac_model / installer_tests / release_gate_tests
  及 Inno Setup 安装管线、windows.yml / windows-installer.yml CI；Rust 化 CI 待补。
- 实机验收（CI 覆盖不了的真实硬件项）按
  [docs/windows-hardware-acceptance.zh.md](../docs/windows-hardware-acceptance.zh.md)
  执行并回填结果。

## 源码布局

```text
windows/
  control-rs/            Rust 控制面（lib+bin，行为契约见 ../docs/API-CONTRACT.md）
  shell-rs/              Tauri 2 桌面壳
  audio/                 WASAPI 常驻核、图引擎、插件宿主（C++）
  include/sonicanvas/    用户态公共头
  driver/                自有 WaveRT 驱动（可选；默认外部线材模式）
  tests/                 传输/WAV/CLI/HTTP 行为测试
  scripts/               驱动参考下载与 WDK 构建入口
  cmake/                 交叉编译工具链配置
```
