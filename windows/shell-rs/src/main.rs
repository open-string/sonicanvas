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

#[cfg(target_os = "windows")]
mod picker;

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

#[cfg(target_os = "windows")]
mod win_icon {
    use tauri::WebviewWindow;

    type HWND = *mut std::ffi::c_void;
    type HICON = *mut std::ffi::c_void;
    type HMODULE = *mut std::ffi::c_void;
    type LRESULT = isize;
    type WPARAM = usize;
    type LPARAM = isize;

    const IMAGE_ICON: u32 = 1;
    const LR_SHARED: u32 = 0x0000_8000;
    const WM_SETICON: u32 = 0x0080;
    const ICON_SMALL: WPARAM = 0;
    const ICON_BIG: WPARAM = 1;
    const SM_CXICON: i32 = 11;
    const SM_CYICON: i32 = 12;
    const SM_CXSMICON: i32 = 49;
    const SM_CYSMICON: i32 = 50;
    const GCLP_HICON: i32 = -14;
    const GCLP_HICONSM: i32 = -34;
    // Matches tauri-build's generated resource.rc (`32512 ICON "...\\icons\\icon.ico"`).
    const APP_ICON_RESOURCE_ID: usize = 32512;

    #[link(name = "kernel32")]
    extern "system" {
        fn GetModuleHandleW(lp_module_name: *const u16) -> HMODULE;
    }

    #[link(name = "user32")]
    extern "system" {
        fn LoadImageW(
            hinst: HMODULE,
            name: *const u16,
            typ: u32,
            cx: i32,
            cy: i32,
            fu_load: u32,
        ) -> *mut std::ffi::c_void;
        fn SendMessageW(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT;
        fn GetSystemMetrics(index: i32) -> i32;
        fn SetClassLongPtrW(hwnd: HWND, index: i32, new_long: isize) -> usize;
    }

    /// Tauri 2 / tao only calls `WM_SETICON(ICON_SMALL)` (and `tauri-codegen` extracts
    /// only the first 16x16 entry from `icon.ico`), leaving `WM_GETICON(ICON_BIG)` and
    /// the window-class `HICON` unset on Windows. Load exact-DPI big/small icons from
    /// the executable's `RT_GROUP_ICON` so the taskbar, Alt+Tab and Task View all show
    /// the crisp multi-size app icon.
    pub fn apply_window_icons(window: &WebviewWindow) {
        let Ok(raw) = window.hwnd() else { return };
        let hwnd = raw.0 as HWND;
        unsafe {
            let module = GetModuleHandleW(std::ptr::null());
            let res = APP_ICON_RESOURCE_ID as *const u16;
            let h_big = LoadImageW(
                module,
                res,
                IMAGE_ICON,
                GetSystemMetrics(SM_CXICON),
                GetSystemMetrics(SM_CYICON),
                LR_SHARED,
            ) as HICON;
            let h_small = LoadImageW(
                module,
                res,
                IMAGE_ICON,
                GetSystemMetrics(SM_CXSMICON),
                GetSystemMetrics(SM_CYSMICON),
                LR_SHARED,
            ) as HICON;
            if !h_big.is_null() {
                SendMessageW(hwnd, WM_SETICON, ICON_BIG, h_big as LPARAM);
                SetClassLongPtrW(hwnd, GCLP_HICON, h_big as isize);
            }
            if !h_small.is_null() {
                SendMessageW(hwnd, WM_SETICON, ICON_SMALL, h_small as LPARAM);
                SetClassLongPtrW(hwnd, GCLP_HICONSM, h_small as isize);
            }
        }
    }
}

fn main() {
    let app = tauri::Builder::default()
        .on_window_event(|window, event| {
            // 托盘常驻（验收手册 G5）：关闭窗口 = 隐藏到托盘；退出走托盘菜单，
            // 守护进程经 RunEvent::ExitRequested 优雅收尾。
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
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
            let mut win_builder = tauri::WebviewWindowBuilder::new(
                app,
                "main",
                tauri::WebviewUrl::External(url),
            )
            .title("Sonicanvas")
            .inner_size(1280.0, 800.0)
            .min_inner_size(860.0, 560.0)
            .decorations(false);
            if let Some(icon) = app.default_window_icon().cloned() {
                win_builder = win_builder.icon(icon)?;
            }
            let window = win_builder
                .build()
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e.to_string()))?;
            #[cfg(target_os = "windows")]
            win_icon::apply_window_icons(&window);
            // 无边框窗口保留 DWM 阴影与系统圆角（Win11）。
            #[cfg(target_os = "windows")]
            let _ = window.set_shadow(true);
            // 托盘：左键恢复窗口，右键菜单（恢复/退出）。
            #[cfg(target_os = "windows")]
            {
                use tauri::menu::{Menu, MenuItem};
                use tauri::tray::TrayIconBuilder;
                let show = MenuItem::with_id(app, "show", "Show Sonicanvas", true, None::<&str>)?;
                let quit = MenuItem::with_id(app, "quit", "Quit Sonicanvas", true, None::<&str>)?;
                let menu = Menu::with_items(app, &[&show, &quit])?;
                TrayIconBuilder::with_id("main-tray")
                    .icon(tauri::include_image!("icons/icon.png"))
                    .tooltip("Sonicanvas")
                    .menu(&menu)
                    .show_menu_on_left_click(false)
                    .on_tray_icon_event(|tray, event| {
                        if let tauri::tray::TrayIconEvent::Click {
                            button: tauri::tray::MouseButton::Left,
                            button_state: tauri::tray::MouseButtonState::Up,
                            ..
                        } = event
                        {
                            if let Some(win) = tray.app_handle().get_webview_window("main") {
                                let _ = win.show();
                                let _ = win.unminimize();
                                let _ = win.set_focus();
                            }
                        }
                    })
                    .on_menu_event(|app, event| match event.id().as_ref() {
                        "show" => {
                            if let Some(win) = app.get_webview_window("main") {
                                let _ = win.show();
                                let _ = win.unminimize();
                                let _ = win.set_focus();
                            }
                        }
                        "quit" => app.exit(0),
                        _ => {}
                    })
                    .build(app)?;
            }
            // 窗口控制器：GUI 经守护进程同源 HTTP 触发原生窗口动作。
            let app_handle = app.handle().clone();
            handle.set_window_controller(Some(Arc::new(move |action: &str| {
                // 原生选文件：守护进程转来的 pick 动作 → 专用线程弹对话框。
                #[cfg(target_os = "windows")]
                if action.starts_with("pick-audio:") || action.starts_with("pick-application:") {
                    picker::handle(port, action);
                    return;
                }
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
