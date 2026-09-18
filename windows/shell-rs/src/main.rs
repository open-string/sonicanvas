// SPDX-License-Identifier: MIT
//! Sonicanvas 桌面壳（Tauri 2）：同进程内嵌 Rust 控制面守护进程，
//! WebView2 窗口直接打开守护进程地址（复用原 Web GUI，含融合顶栏）。
//! 无原生 menubar —— 菜单功能全部在 Web 顶栏内。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use sonicanvasd_rs::{start_daemon, DaemonConfig, DaemonHandle};
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::Manager;

struct Daemon(Mutex<Option<DaemonHandle>>);

fn exe_dir() -> PathBuf {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|p| p.to_path_buf()))
        .unwrap_or_else(|| PathBuf::from("."))
}

fn home_dir() -> PathBuf {
    if let Ok(h) = std::env::var("SONICANVAS_HOME") {
        return PathBuf::from(h);
    }
    std::env::var("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."))
        .join("Sonicanvas")
}

/// 布局：web/ 与 sc-audio-win.exe 与本 exe 同目录（便携布局）；
/// 环境变量 SONICANVAS_WEB / SONICANVAS_NATIVE 可覆盖（开发/测试用）。
fn resolve_paths() -> (PathBuf, Option<PathBuf>) {
    let dir = exe_dir();
    let web = std::env::var("SONICANVAS_WEB")
        .map(PathBuf::from)
        .unwrap_or_else(|_| dir.join("web"));
    let native = std::env::var("SONICANVAS_NATIVE")
        .map(PathBuf::from)
        .ok()
        .or_else(|| {
            let p = dir.join("sc-audio-win.exe");
            p.is_file().then_some(p)
        });
    (web, native)
}

fn main() {
    let app = tauri::Builder::default()
        .setup(|app| {
            let (web, native) = resolve_paths();
            let home = home_dir();
            // 守护进程在本进程内异步启动；临时端口避免冲突。
            let handle = tauri::async_runtime::block_on(start_daemon(DaemonConfig {
                port: 0,
                home: home.clone(),
                web,
                native,
            }))
            .map_err(|e| {
                // 启动失败时给出可见信息（release 无控制台，弹系统对话框）。
                let msg = format!("Sonicanvas 控制服务启动失败：{}", e);
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.eval(&format!("document.body.innerHTML = {:#?}", msg));
                }
                std::io::Error::new(std::io::ErrorKind::Other, msg)
            })?;
            let port = handle.port();
            let url: tauri::Url = format!("http://127.0.0.1:{}", port)
                .parse()
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, format!("bad url: {}", e)))?;
            tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::External(url))
                .title("Sonicanvas")
                .inner_size(1280.0, 800.0)
                .min_inner_size(860.0, 560.0)
                .build()
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e.to_string()))?;
            app.manage(Daemon(Mutex::new(Some(handle))));
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");
    app.run(|app_handle, event| match event {
        tauri::RunEvent::ExitRequested { .. } => {
            if let Some(state) = app_handle.try_state::<Daemon>() {
                if let Some(handle) = state.0.lock().ok().and_then(|mut g| g.take()) {
                    tauri::async_runtime::block_on(handle.shutdown());
                }
            }
        }
        _ => {}
    });
}
