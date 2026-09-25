// SPDX-License-Identifier: MIT
//! 原生选文件对话框：守护进程经窗口控制器发来 "pick-audio:<id>" /
//! "pick-application:<id>" 动作，本模块在专用线程弹 rfd 对话框，
//! 结果 POST 回守护进程 /api/shell/pick-result（value=null 表示取消）。

use serde_json::{json, Value};

/// 处理窗口控制器转来的选文件动作；`port` 是守护进程 HTTP 端口。
pub fn handle(port: u16, action: &str) {
    let Some((command, id)) = action.split_once(':') else {
        return;
    };
    if command != "pick-audio" && command != "pick-application" {
        return;
    }
    let id = id.to_string();
    let command = command.to_string();
    std::thread::spawn(move || {
        let result = std::panic::catch_unwind(|| match command.as_str() {
            "pick-application" => pick_application().map(|(name, executable_path)| {
                json!({ "name": name, "executablePath": executable_path })
            }),
            _ => pick_audio_file().map(|path| json!({ "path": path })),
        })
        .unwrap_or(None);
        let value = result.unwrap_or(Value::Null);
        let body = json!({ "id": id, "value": value }).to_string();
        http_post_json(port, "/api/shell/pick-result", &body);
    });
}

fn pick_audio_file() -> Option<String> {
    rfd::FileDialog::new()
        .set_title("选择音频文件")
        .add_filter(
            "音频文件 (wav/mp3/flac/m4a…)",
            &["wav", "mp3", "m4a", "aac", "flac", "ogg", "opus", "wma", "aif", "aiff"],
        )
        .add_filter("所有文件", &["*"])
        .pick_file()
        .map(|p| p.to_string_lossy().into_owned())
}

fn pick_application() -> Option<(String, String)> {
    let path = rfd::FileDialog::new()
        .set_title("选择应用程序")
        .add_filter("应用程序", &["exe"])
        .pick_file()?;
    let name = path.file_stem()?.to_string_lossy().into_owned();
    Some((name, path.to_string_lossy().into_owned()))
}

fn http_post_json(port: u16, path: &str, body: &str) {
    use std::io::{Read, Write};
    let Ok(mut stream) = std::net::TcpStream::connect(("127.0.0.1", port)) else {
        return;
    };
    let request = format!(
        // Host 必须带端口：tauri 的 DNS-rebinding 防护按 127.0.0.1:{port} 校验。
        "POST {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    if stream.write_all(request.as_bytes()).is_ok() {
        let mut drain = Vec::new();
        let _ = stream.read_to_end(&mut drain);
    }
}
