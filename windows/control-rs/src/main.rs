// SPDX-License-Identifier: MIT
//! sonicanvasd-rs CLI 入口。守护进程本体在 lib.rs（可被 Tauri 壳等同进程嵌入）。
use sonicanvasd_rs::{start_daemon, DaemonConfig};
use std::collections::HashMap;
use std::path::PathBuf;

fn print_usage() {
    println!(
        "sonicanvasd --home DIR --web DIR [--port 18439] [--native EXE]\nWindows control plane daemon (Rust)."
    );
}

fn parse_args(args: &[String]) -> Result<HashMap<String, String>, String> {
    let mut options = HashMap::new();
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if arg == "--help" {
            print_usage();
            std::process::exit(0);
        }
        if !matches!(arg.as_str(), "--home" | "--web" | "--port" | "--native") || i + 1 >= args.len() {
            return Err("unknown, duplicate or incomplete option".into());
        }
        if options.insert(arg.clone(), args[i + 1].clone()).is_some() {
            return Err("unknown, duplicate or incomplete option".into());
        }
        i += 2;
    }
    Ok(options)
}

#[tokio::main]
async fn main() {
    if let Err(e) = run().await {
        eprintln!("sonicanvasd-rs: {}", e);
        std::process::exit(1);
    }
}

async fn run() -> Result<(), String> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let options = parse_args(&args)?;
    let port: u16 = match options.get("--port") {
        Some(p) => p.parse().map_err(|_| "port must be 1024..65535".to_string())?,
        None => 18439,
    };
    if !(1024..=65535).contains(&port) {
        return Err("port must be 1024..65535".into());
    }
    let home = match options.get("--home") {
        Some(h) => std::path::absolute(h).map_err(|e| e.to_string())?,
        None => std::env::var("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|_| PathBuf::from("."))
            .join("Sonicanvas"),
    };
    let web = match options.get("--web") {
        Some(w) => std::path::absolute(w).map_err(|e| e.to_string())?,
        None => PathBuf::from(
            std::env::current_exe()
                .map_err(|e| e.to_string())?
                .parent()
                .unwrap_or(&PathBuf::from("."))
                .to_path_buf(),
        )
        .join("web"),
    };
    let native = match options.get("--native") {
        Some(n) => {
            let p = std::path::absolute(n).map_err(|e| e.to_string())?;
            if p.is_file() { Some(p) } else { None }
        }
        None => None,
    };
    let handle = start_daemon(DaemonConfig { port, home, web, native, window: None }).await?;
    // ctrl_c 或 /api/shell/shutdown（token 校验通过）任一先到。
    tokio::select! {
        r = tokio::signal::ctrl_c() => r.map_err(|e| e.to_string())?,
        () = handle.wait_shutdown() => {}
    }
    handle.shutdown().await;
    Ok(())
}
