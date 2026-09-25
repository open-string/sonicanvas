// SPDX-License-Identifier: MIT
//! Sonicanvas 桌面壳（Tauri 2）—— macOS 探索实现（tauri-unify 分支）。
//!
//! 目标：验证「mac 与 win 统一 Tauri」的四个风险点（调研报告 docs 项）：
//!   1. 远程页面桥接：daemon 是 http://127.0.0.1 外部源，Tauri 2 禁用其 IPC —— 用
//!      initialization_script 在页面脚本运行前注入 webkit.messageHandlers 兼容桥，
//!      页面侧零改动（app-shell 类/拖拽/__shellCommand 全部沿用现有代码），
//!      桥经壳侧 localhost HTTP 收发。
//!   2. 原生菜单：Tauri 2 Menu API + uiState 推送重建（Profile 动态菜单 + 偏好勾选）。
//!   3. 红绿灯：titleBarStyle Overlay（等价 Swift 壳的 fullSizeContentView 方案）。
//!   4. TCC 系统音频录制权限：dlopen TCC.framework 的私有符号
//!      （TCCAccessPreflight/TCCAccessRequest），由本进程（有效签名 .app）代请求。
//!
//! 与 Swift 壳（native/sonicanvas-app.swift）的行为对齐清单见 shell-rs/README.md。
//! Windows 并入点：windows/shell-rs 已验证同进程内嵌 control-rs 的路径，两实现
//! 合流时 Windows 侧换掉 daemon spawn 段即可（cfg 分支已预留）。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Mutex, OnceLock};

use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{Manager, TitleBarStyle, WebviewUrl, WebviewWindowBuilder};

static APP: OnceLock<tauri::AppHandle> = OnceLock::new();
static DAEMON: Mutex<Option<Child>> = Mutex::new(None);
static DAEMON_RESTARTS: AtomicU32 = AtomicU32::new(0);
static UI_STATE: Mutex<serde_json::Value> = Mutex::new(serde_json::Value::Null);

// ---------------------------------------------------------------- TCC（macOS 私有框架）

#[cfg(target_os = "macos")]
mod tcc {
    use std::ffi::{c_char, c_int, c_void, CString};

    #[link(name = "dl", kind = "dylib")]
    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn dlopen(path: *const c_char, mode: c_int) -> *mut c_void;
        fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
        fn CFStringCreateWithCString(
            alloc: *mut c_void, cstr: *const c_char, encoding: u32,
        ) -> *mut c_void;
    }
    const RTLD_NOW: c_int = 2;
    const KCF_ENCODING_UTF8: u32 = 0x0800_0100;

    // TCC.framework 私有符号（Swift 壳 sonicanvas-app.swift 同源）：
    //   TCCAccessPreflight(CFString, CFDictionary?) -> Int（0 拒绝 1 授权 2 未请求）
    //   TCCAccessRequest(CFString, CFDictionary?, Block(Bool)) -> Void（异步回调，block 不是裸函数指针！）
    // 第三个参数必须是 Objective-C block：传 C 函数指针会在 TCC 内部 dispatch_async 的
    // _Block_copy 上 SIGSEGV（弹窗能出现，回调触发即崩 —— 实测崩溃栈定位）。
    // 这里用静态全局 block（isa=_NSConcreteGlobalBlock，_Block_copy 幂等返回原指针）。
    type PreflightFn = unsafe extern "C" fn(*const c_void, *const c_void) -> i32;
    type RequestFn = unsafe extern "C" fn(*const c_void, *const c_void, *const Block);

    #[repr(C)]
    struct BlockDescriptor {
        reserved: usize,
        size: usize,
    }
    #[repr(C)]
    struct Block {
        isa: *const c_void,
        flags: i32, // BLOCK_IS_GLOBAL = 1<<28
        reserved: i32,
        invoke: unsafe extern "C" fn(*const Block, bool),
        descriptor: *const BlockDescriptor,
    }

    extern "C" {
        static _NSConcreteGlobalBlock: c_void;
    }

    static BLOCK_DESCRIPTOR: BlockDescriptor =
        BlockDescriptor { reserved: 0, size: std::mem::size_of::<Block>() };

    static RESULT: std::sync::atomic::AtomicI8 = std::sync::atomic::AtomicI8::new(-1);

    unsafe extern "C" fn on_result(_block: *const Block, ok: bool) {
        RESULT.store(if ok { 1 } else { 0 }, std::sync::atomic::Ordering::SeqCst);
    }

    // 原始指针构成的 FFI 常量结构 —— 仅以只读方式交给 TCC，跨线程共享安全。
    struct SyncBlock(Block);
    unsafe impl Sync for SyncBlock {}

    static RESULT_BLOCK: SyncBlock = SyncBlock(Block {
        isa: unsafe { &_NSConcreteGlobalBlock as *const c_void },
        flags: 1 << 28,
        reserved: 0,
        invoke: on_result,
        descriptor: &BLOCK_DESCRIPTOR,
    });

    fn tcc_handle() -> *mut c_void {
        unsafe {
            let path = CString::new("/System/Library/PrivateFrameworks/TCC.framework/TCC").unwrap();
            dlopen(path.as_ptr(), RTLD_NOW)
        }
    }

    fn service() -> *mut c_void {
        unsafe {
            let s = CString::new("kTCCServiceAudioCapture").unwrap();
            CFStringCreateWithCString(std::ptr::null_mut(), s.as_ptr(), KCF_ENCODING_UTF8)
        }
    }

    /// 0=denied 1=granted 2=unknown（未请求过）；<0 = 框架/符号不可用。
    pub fn preflight() -> i32 {
        let h = tcc_handle();
        if h.is_null() {
            return -1;
        }
        unsafe {
            let sym = CString::new("TCCAccessPreflight").unwrap();
            let f = dlsym(h, sym.as_ptr());
            if f.is_null() {
                return -1;
            }
            let f: PreflightFn = std::mem::transmute(f);
            f(service(), std::ptr::null())
        }
    }

    /// 发起请求并阻塞至用户应答（弹窗归责本进程 —— 须以有效签名的 .app 运行）。
    /// 返回 Some(granted)；None = 框架不可用或超时。
    pub fn request(timeout_secs: u64) -> Option<bool> {
        let h = tcc_handle();
        if h.is_null() {
            return None;
        }
        unsafe {
            let sym = CString::new("TCCAccessRequest").unwrap();
            let f = dlsym(h, sym.as_ptr());
            if f.is_null() {
                return None;
            }
            RESULT.store(-1, std::sync::atomic::Ordering::SeqCst);
            let f: RequestFn = std::mem::transmute(f);
            f(service(), std::ptr::null(), &RESULT_BLOCK.0);
        }
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(timeout_secs);
        loop {
            let v = RESULT.load(std::sync::atomic::Ordering::SeqCst);
            if v >= 0 {
                return Some(v == 1);
            }
            if std::time::Instant::now() >= deadline {
                return None; // 用户未应答（弹窗挂着）——不阻塞壳线程
            }
            std::thread::sleep(std::time::Duration::from_millis(120));
        }
    }
}

// ---------------------------------------------------------------- 壳侧 HTTP 桥（页面 → 壳）

/// 极简 HTTP/1.1：只服务桥 POST 与 OPTIONS（CORS 放行 daemon 源的跨端口 fetch）。
fn serve_bridge(port: u16) {
    let listener = match TcpListener::bind(("127.0.0.1", port)) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("[shell] bridge bind failed: {e}");
            return;
        }
    };
    for stream in listener.incoming() {
        let mut stream = match stream {
            Ok(s) => s,
            Err(_) => continue,
        };
        let _ = handle_bridge(&mut stream);
    }
}

fn handle_bridge(stream: &mut TcpStream) -> std::io::Result<()> {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 4096];
    let content_len = loop {
        // 读到头部结束
        let sep = find_header_end(&buf);
        if sep.is_some() {
            break header_content_len(&buf);
        }
        let n = stream.read(&mut tmp)?;
        if n == 0 {
            return Ok(());
        }
        buf.extend_from_slice(&tmp[..n]);
    };
    let head_end = find_header_end(&buf).unwrap_or(buf.len());
    while buf.len() < head_end + content_len {
        let n = stream.read(&mut tmp)?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
    }
    let body = String::from_utf8_lossy(&buf[head_end..head_end + content_len]).to_string();
    let head = String::from_utf8_lossy(&buf[..head_end]).to_uppercase();
    let cors = "HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: POST, OPTIONS\r\nAccess-Control-Allow-Headers: Content-Type\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";
    if head.starts_with("OPTIONS") {
        stream.write_all(cors.as_bytes())?;
        return Ok(());
    }
    if !head.starts_with("POST") {
        stream.write_all(cors.as_bytes())?;
        return Ok(());
    }
    handle_bridge_message(&body);
    stream.write_all(cors.as_bytes())?;
    Ok(())
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n").map(|p| p + 4)
}

fn header_content_len(buf: &[u8]) -> usize {
    let head = String::from_utf8_lossy(buf).to_uppercase();
    for line in head.split("\r\n") {
        if let Some(v) = line.strip_prefix("CONTENT-LENGTH:") {
            if let Ok(n) = v.trim().parse::<usize>() {
                return n;
            }
        }
    }
    0
}

/// 桥消息分发：与 Swift 壳 userContentController(didReceive:) 的命令集一致。
fn handle_bridge_message(body: &str) {
    let msg: serde_json::Value = match serde_json::from_str(body) {
        Ok(v) => v,
        Err(_) => return,
    };
    let cmd = msg.get("cmd").and_then(|v| v.as_str()).unwrap_or("");
    let app = match APP.get() {
        Some(a) => a.clone(),
        None => return,
    };
    match cmd {
        "windowDrag" => {
            let app2 = app.clone();
            let _ = app.run_on_main_thread(move || {
                if let Some(w) = app2.get_webview_window("main") {
                    let _ = w.start_dragging();
                }
            });
        }
        "windowZoom" => {
            // NSWindow zoom 无公开 Tauri 等价 —— 以最大化切换近似（记录于 README 差异表）
            let app2 = app.clone();
            let _ = app.run_on_main_thread(move || {
                if let Some(w) = app2.get_webview_window("main") {
                    if w.is_maximized().unwrap_or(false) {
                        let _ = w.unmaximize();
                    } else {
                        let _ = w.maximize();
                    }
                }
            });
        }
        "uiState" => {
            *UI_STATE.lock().unwrap() = msg;
            let app2 = app.clone();
            let _ = app.run_on_main_thread(move || rebuild_menu(&app2));
        }
        "requestTapPermission" => {
            std::thread::spawn(move || {
                #[cfg(target_os = "macos")]
                let granted = tcc::request(300);
                #[cfg(not(target_os = "macos"))]
                let granted = Some(false);
                let js = format!(
                    "window.__shellPermResult && window.__shellPermResult({})",
                    granted.unwrap_or(false)
                );
                let app2 = app.clone();
                let _ = app.run_on_main_thread(move || {
                    if let Some(w) = app2.get_webview_window("main") {
                        let _ = w.eval(&js);
                    }
                });
            });
        }
        _ => {}
    }
}

// ---------------------------------------------------------------- 原生菜单

fn rebuild_menu(app: &tauri::AppHandle) {
    let menu = match build_menu(app) {
        Ok(m) => m,
        Err(e) => {
            eprintln!("[shell] menu build failed: {e}");
            return;
        }
    };
    let _ = app.set_menu(menu);
}

/// 从 UI_STATE 构建 macOS 菜单栏（每次 uiState 推送全量重建 —— 推送频率低，可接受）。
fn build_menu(app: &tauri::AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let menu = Menu::new(app)?;

    // App 菜单（macOS 惯例：关于/设置/隐藏/退出）
    let app_sub = Submenu::new(app, "Sonicanvas", true)?;
    app_sub.append_items(&[
        &PredefinedMenuItem::hide(app, None)?,
        &PredefinedMenuItem::separator(app)?,
        &MenuItem::with_id(app, "settings", "设置…", true, Some("CmdOrCtrl+,"))?,
        &MenuItem::with_id(app, "perms", "权限…", true, None::<&str>)?,
        &PredefinedMenuItem::separator(app)?,
        &PredefinedMenuItem::quit(app, None)?,
    ])?;
    menu.append(&app_sub)?;

    // Profile 菜单（动态：uiState.profiles + selected 勾选）
    let prof_sub = Submenu::new(app, "配置", true)?;
    let ui = UI_STATE.lock().unwrap().clone();
    if let Some(profiles) = ui.get("profiles").and_then(|v| v.as_array()) {
        let selected = ui.get("selected").and_then(|v| v.as_str()).unwrap_or("");
        for p in profiles {
            let id = p.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let name = p.get("name").and_then(|v| v.as_str()).unwrap_or("?");
            let item = MenuItem::with_id(
                app,
                &format!("profile:{id}"),
                name,
                !id.is_empty(),
                None::<&str>,
            )?;
            if id == selected {
                item.set_text(&format!("{name} ✓"))?;
            }
            prof_sub.append(&item)?;
        }
        if !profiles.is_empty() {
            prof_sub.append(&PredefinedMenuItem::separator(app)?)?;
        }
    }
    prof_sub.append(&MenuItem::with_id(app, "new-profile", "新建配置", true, None::<&str>)?)?;
    prof_sub.append(&MenuItem::with_id(app, "toggle-active", "启用/停用当前配置", true, None::<&str>)?)?;
    menu.append(&prof_sub)?;

    // 编辑菜单（WKWebView 的 ⌘C/⌘V 依赖 responder chain —— 预置项必须存在）
    let edit_sub = Submenu::new(app, "编辑", true)?;
    edit_sub.append_items(&[
        &PredefinedMenuItem::undo(app, None)?,
        &PredefinedMenuItem::redo(app, None)?,
        &PredefinedMenuItem::separator(app)?,
        &PredefinedMenuItem::cut(app, None)?,
        &PredefinedMenuItem::copy(app, None)?,
        &PredefinedMenuItem::paste(app, None)?,
        &PredefinedMenuItem::select_all(app, None)?,
    ])?;
    menu.append(&edit_sub)?;

    // 显示菜单（偏好勾选随 uiState.prefs 同步；命令转发网页 __shellCommand）
    let view_sub = Submenu::new(app, "显示", true)?;
    view_sub.append(&MenuItem::with_id(app, "add-node", "添加节点…", true, Some("CmdOrCtrl+N"))?)?;
    view_sub.append(&PredefinedMenuItem::separator(app)?)?;
    let prefs = ui.get("prefs").cloned().unwrap_or(serde_json::json!({}));
    for (key, title) in [("meters", "能量条"), ("flowAnim", "连线流动动画")] {
        let on = prefs.get(key).and_then(|v| v.as_bool()).unwrap_or(false);
        view_sub.append(&CheckMenuItem::with_id(
            app, &format!("pref:{key}"), title, true, on, None::<&str>,
        )?)?;
    }
    view_sub.append(&PredefinedMenuItem::separator(app)?)?;
    view_sub.append(&MenuItem::with_id(app, "zoom-in", "放大画布", true, Some("CmdOrCtrl+"))?)?;
    view_sub.append(&MenuItem::with_id(app, "zoom-out", "缩小画布", true, Some("CmdOrCtrl+-"))?)?;
    view_sub.append(&MenuItem::with_id(app, "zoom-reset", "重置缩放", true, Some("CmdOrCtrl+0"))?)?;
    view_sub.append(&PredefinedMenuItem::separator(app)?)?;
    view_sub.append(&MenuItem::with_id(app, "reload", "重新载入", true, Some("CmdOrCtrl+R"))?)?;
    menu.append(&view_sub)?;

    // 窗口菜单
    let win_sub = Submenu::new(app, "窗口", true)?;
    win_sub.append_items(&[
        &PredefinedMenuItem::minimize(app, None)?,
        &PredefinedMenuItem::maximize(app, None)?,
        &PredefinedMenuItem::fullscreen(app, None)?,
    ])?;
    menu.append(&win_sub)?;

    Ok(menu)
}

// ---------------------------------------------------------------- daemon 子进程监督（macOS）

fn daemon_bin() -> PathBuf {
    if let Ok(p) = std::env::var("SONICANVAS_DAEMON") {
        return PathBuf::from(p);
    }
    let mut candidates = vec![PathBuf::from("bin/sonicanvasd")];
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("sonicanvasd"));
        }
    }
    candidates.into_iter().find(|p| p.is_file()).unwrap_or_else(|| PathBuf::from("bin/sonicanvasd"))
}

fn home_dir() -> PathBuf {
    if let Ok(h) = std::env::var("SONICANVAS_HOME") {
        return PathBuf::from(h);
    }
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".into());
    PathBuf::from(home).join("Library/Application Support/sonicanvas")
}

fn find_free_port() -> Option<u16> {
    Some(TcpListener::bind(("127.0.0.1", 0)).ok()?.local_addr().ok()?.port())
}

fn spawn_daemon(port: u16) -> Option<u16> {
    let bin = daemon_bin();
    if !bin.is_file() {
        eprintln!("[shell] daemon not found: {}", bin.display());
        return None;
    }
    let home = home_dir();
    let _ = std::fs::create_dir_all(&home);
    let log = home.join("daemon.log");
    let open_log = || {
        std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log)
            .ok()
            .map(Stdio::from)
    };
    let mut cmd = Command::new(&bin);
    cmd.args(["serve", "--port", &port.to_string()])
        .env("SONICANVAS_HOME", &home)
        .env("SONICANVAS_SUPERVISED", "1")
        .stdout(open_log().unwrap_or(Stdio::null()))
        .stderr(open_log().unwrap_or(Stdio::null()));
    match cmd.spawn() {
        Ok(child) => {
            eprintln!("[shell] daemon pid {} on port {port}", child.id());
            *DAEMON.lock().unwrap() = Some(child);
            Some(port)
        }
        Err(e) => {
            eprintln!("[shell] daemon spawn failed: {e}");
            None
        }
    }
}

/// 健康探测：GET /api/health，正文含 "sonicanvas" 即就绪（std-only HTTP 客户端）。
fn daemon_ready(port: u16) -> bool {
    let mut stream = match TcpStream::connect(("127.0.0.1", port)) {
        Ok(s) => s,
        Err(_) => return false,
    };
    if stream
        .write_all(format!("GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n").as_bytes())
        .is_err()
    {
        return false;
    }
    let mut body = String::new();
    let _ = stream.read_to_string(&mut body);
    body.contains("sonicanvas")
}

/// 异常退出退避重启（对齐 Swift 壳：1..5s × 5 次后放弃）。
fn supervise_daemon(mut port: u16) {
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_secs(2));
        let mut guard = DAEMON.lock().unwrap();
        let exited = match guard.as_mut() {
            Some(child) => matches!(child.try_wait(), Ok(Some(_))),
            None => true,
        };
        if !exited {
            continue;
        }
        *guard = None;
        let n = DAEMON_RESTARTS.fetch_add(1, Ordering::SeqCst) + 1;
        if n > 5 {
            eprintln!("[shell] daemon exited 5+ times, giving up");
            return;
        }
        eprintln!("[shell] daemon exited, restart #{n}");
        drop(guard);
        std::thread::sleep(std::time::Duration::from_secs(n as u64));
        let p = find_free_port().unwrap_or(17788);
        if spawn_daemon(p).is_some() {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(25);
            while std::time::Instant::now() < deadline {
                if daemon_ready(p) {
                    port = p;
                    // 重启后端口可能变化：窗口整页重载到新地址
                    if let Some(app) = APP.get() {
                        let url = format!("http://127.0.0.1:{p}/");
                        let _ = app.run_on_main_thread(move || {
                            if let Some(w) = app.get_webview_window("main") {
                                let _ = w.eval(&format!("location.replace('{url}')"));
                            }
                        });
                    }
                    DAEMON_RESTARTS.store(0, Ordering::SeqCst);
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(300));
            }
        }
        let _ = port;
    });
}

// ---------------------------------------------------------------- main

fn main() {
    let port = find_free_port().unwrap_or(17788);
    let daemon_port = match spawn_daemon(port) {
        Some(p) => p,
        None => std::process::exit(1),
    };

    // 壳侧桥端口（initialization_script 注入用）
    let bridge_port = find_free_port().unwrap_or(0);
    std::thread::spawn(move || serve_bridge(bridge_port));

    // 等待 daemon 就绪（25s 超时对齐 Swift 壳）
    let mut ready = false;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(25);
    while std::time::Instant::now() < deadline {
        if daemon_ready(daemon_port) {
            ready = true;
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(300));
    }
    if !ready {
        eprintln!("[shell] daemon not ready in 25s");
        std::process::exit(1);
    }
    supervise_daemon(daemon_port);

    #[cfg(target_os = "macos")]
    let preflight = tcc::preflight();
    #[cfg(not(target_os = "macos"))]
    let preflight = -1;
    eprintln!("[shell] TCC preflight(kTCCServiceAudioCapture) = {preflight} (0 denied / 1 granted / 2 unknown / <0 unavailable)");

    // 页面脚本运行前注入 webkit 桥 —— web 现有探测逻辑零改动即识别壳环境：
    // app-shell 类（红绿灯留位/拖拽绑定/__shellCommand）全部生效。
    let init_script = format!(
        r#"(function(){{try{{var u='http://127.0.0.1:{bridge_port}/';
window.webkit=window.webkit||{{}};window.webkit.messageHandlers=window.webkit.messageHandlers||{{}};
window.webkit.messageHandlers.sonicanvasShell={{postMessage:function(m){{fetch(u,{{method:'POST',headers:{{'Content-Type':'text/plain;charset=utf-8'}},body:JSON.stringify(m)}}).catch(function(){{}})}}}};
}}catch(e){{}}}})();"#
    );

    let app = tauri::Builder::default()
        .on_menu_event(|app, event| {
            let id = event.id().as_ref().to_string();
            let js = match id.as_str() {
                "settings" => Some("window.__shellCommand && window.__shellCommand('settings')".into()),
                "perms" => Some("window.__shellCommand && window.__shellCommand('perms')".into()),
                "new-profile" => Some("window.__shellCommand && window.__shellCommand('new-profile')".into()),
                "toggle-active" => Some("window.__shellCommand && window.__shellCommand('toggle-active')".into()),
                "add-node" => Some("window.__shellCommand && window.__shellCommand('add-node')".into()),
                "zoom-in" => Some("window.__shellCommand && window.__shellCommand('zoom-in')".into()),
                "zoom-out" => Some("window.__shellCommand && window.__shellCommand('zoom-out')".into()),
                "zoom-reset" => Some("window.__shellCommand && window.__shellCommand('zoom-reset')".into()),
                "reload" => Some("location.reload()".into()),
                other => {
                    if let Some(pid) = other.strip_prefix("profile:") {
                        Some(format!("window.__shellCommand && window.__shellCommand('activate:{pid}')"))
                    } else if let Some(key) = other.strip_prefix("pref:") {
                        Some(format!("window.__shellCommand && window.__shellCommand('pref:{key}')"))
                    } else {
                        None
                    }
                }
            };
            if let Some(js) = js {
                let app = app.clone();
                let app2 = app.clone();
                let _ = app.run_on_main_thread(move || {
                    if let Some(w) = app2.get_webview_window("main") {
                        let _ = w.eval(&js);
                    }
                });
            }
        })
        .setup(move |app| {
            let _ = APP.set(app.handle().clone());
            let url: tauri::Url = format!("http://127.0.0.1:{daemon_port}/").parse().unwrap();
            let builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title("Sonicanvas")
                .inner_size(1360.0, 860.0)
                .min_inner_size(980.0, 620.0)
                .initialization_script(&init_script);
            #[cfg(target_os = "macos")]
            let builder = builder.title_bar_style(TitleBarStyle::Overlay);
            builder.build()?;
            // 初始菜单（uiState 未到前的骨架；网页 topbar 渲染后会推送重建）
            let _ = app.set_menu(build_menu(app.handle())?);
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");
    app_run(app);
}

fn app_run(app: tauri::App) {
    app.run(|_app_handle, event| {
        // 退出收尾（对齐 Swift 壳）：SIGINT 优雅停（音频核收尾/配置落盘），
        // 挂死 4 秒强杀 —— 实测优雅停可能不返回（音频设备清理卡住）。
        if matches!(event, tauri::RunEvent::ExitRequested { .. }) {
            if let Some(mut child) = DAEMON.lock().unwrap().take() {
                let pid = child.id();
                let _ = Command::new("kill").args(["-INT", &pid.to_string()]).status();
                let deadline = std::time::Instant::now() + std::time::Duration::from_secs(4);
                while std::time::Instant::now() < deadline {
                    if matches!(child.try_wait(), Ok(Some(_))) {
                        return;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(200));
                }
                let _ = child.kill();
            }
        }
    });
}
