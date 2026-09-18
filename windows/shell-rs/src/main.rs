// SPDX-License-Identifier: MIT
//! Sonicanvas 桌面壳（Tauri 2）：同进程内嵌 Rust 控制面守护进程，
//! WebView2 窗口直接打开守护进程地址（复用原 Web GUI，含融合顶栏）。
//! 无边框窗口：标题栏与 Web 顶栏融合（窗口控制在顶栏内、拖拽经
//! /api/shell/window 同源回调），无原生 menubar。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use sonicanvasd_rs::{start_daemon, DaemonConfig, DaemonHandle};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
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
                window: None,
            }))
            .map_err(|e| {
                let msg = format!("Sonicanvas 控制服务启动失败：{}", e);
                std::io::Error::new(std::io::ErrorKind::Other, msg)
            })?;
            let port = handle.port();
            let url: tauri::Url = format!("http://127.0.0.1:{}", port)
                .parse()
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, format!("bad url: {}", e)))?;
            let window = tauri::WebviewWindowBuilder::new(
                app,
                "main",
                tauri::WebviewUrl::External(url),
            )
            .title("Sonicanvas")
            .inner_size(1280.0, 800.0)
            .min_inner_size(860.0, 560.0)
            .decorations(false)
            .build()
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e.to_string()))?;
            // 无边框窗口保留 DWM 阴影与系统圆角（Win11）。
            #[cfg(target_os = "windows")]
            let _ = window.set_shadow(true);
            // 窗口控制器：GUI 经守护进程同源 HTTP 触发原生窗口动作。
            let app_handle = app.handle().clone();
            handle.set_window_controller(Some(Arc::new(move |action: &str| {
                let win = match app_handle.get_webview_window("main") {
                    Some(w) => w,
                    None => return,
                };
                let _ = match action {
                    "minimize" => win.minimize(),
                    "maximize" => win.maximize(),
                    "restore" => {
                        // 最小化 → 还原（unminimize）；若还原前是最大化态由系统自动恢复。
                        let _ = win.unminimize();
                        if !win.is_maximized().unwrap_or(false) {
                            win.unmaximize()
                        } else {
                            Ok(())
                        }
                    }
                    "maximize-toggle" => {
                        if win.is_maximized().unwrap_or(false) {
                            win.unmaximize()
                        } else {
                            win.maximize()
                        }
                    }
                    "close" => win.close(),
                    "drag" => win.start_dragging(),
                    _ => Ok(()),
                };
            })));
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
