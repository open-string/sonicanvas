// SPDX-License-Identifier: MIT
// 插件扫描：CLAP/VST3/LV2 目录遍历 + <native> plugin-probe 子进程。
// 移植自 windows/control/PluginCatalog.cs。
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::sync::Mutex;

pub struct PluginCatalog {
    exe: PathBuf,
    cache: Mutex<Option<Value>>,
}

impl PluginCatalog {
    pub fn new(exe: PathBuf) -> PluginCatalog {
        PluginCatalog {
            exe,
            cache: Mutex::new(None),
        }
    }

    pub async fn scan(&self, refresh: bool) -> Value {
        let mut guard = self.cache.lock().await;
        if !refresh {
            if let Some(cached) = guard.as_ref() {
                return cached.clone();
            }
        }
        let result = self.scan_inner().await;
        *guard = Some(result.clone());
        result
    }

    async fn scan_inner(&self) -> Value {
        let available = cfg!(windows) && self.exe.is_file();
        let mut plugins: Vec<Value> = vec![];
        let mut errors: Vec<Value> = vec![];
        let mut searched: Vec<Value> = vec![];
        let mut roots: Vec<PathBuf> = vec![];
        for parent in [
            std::env::var("COMMONPROGRAMFILES")
                .ok()
                .filter(|s| !s.is_empty())
                .map(PathBuf::from),
            std::env::var("LOCALAPPDATA")
                .ok()
                .filter(|s| !s.is_empty())
                .map(|s| PathBuf::from(s).join("Programs").join("Common")),
        ]
        .into_iter()
        .flatten()
        {
            for format in ["CLAP", "VST3", "LV2"] {
                roots.push(parent.join(format));
            }
        }
        if let Ok(extra) = std::env::var("SONICANVAS_PLUGIN_PATH") {
            for part in extra.split(';').filter(|s| !s.is_empty()) {
                if let Ok(full) = std::fs::canonicalize(part) {
                    roots.push(full);
                } else {
                    roots.push(PathBuf::from(part));
                }
            }
        }
        let mut seen_roots: Vec<String> = vec![];
        let mut candidates: BTreeMap<String, PathBuf> = BTreeMap::new();
        for root in &roots {
            let key = root.to_string_lossy().to_lowercase();
            if seen_roots.contains(&key) {
                continue;
            }
            seen_roots.push(key);
            searched.push(json!(root.to_string_lossy()));
            if root.is_dir() {
                walk(root, 0, &mut candidates);
            }
        }
        for (_, path) in &candidates {
            match probe(&self.exe, path).await {
                Ok(found) => plugins.extend(found),
                Err(message) => errors.push(json!({"path": path.to_string_lossy(), "error": message})),
            }
        }
        json!({
            "available": available,
            "plugins": plugins,
            "errors": errors,
            "searchedPaths": searched,
            "formats": ["clap", "vst3", "lv2"]
        })
    }
}

fn walk(dir: &Path, depth: u32, out: &mut BTreeMap<String, PathBuf>) {
    if depth > 6 || out.len() >= 512 {
        return;
    }
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return,
    };
    for entry in entries.flatten() {
        if out.len() >= 512 {
            break;
        }
        let path = entry.path();
        let meta = match std::fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(_) => continue,
        };
        if meta.file_type().is_symlink() {
            continue; // 跳过 reparse point
        }
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_lowercase())
            .unwrap_or_default();
        if ext == "lv2" || ext == "clap" || ext == "vst3" {
            out.insert(path.to_string_lossy().to_lowercase(), path.clone());
        } else if meta.is_dir() {
            walk(&path, depth + 1, out);
        }
    }
}

async fn probe(exe: &Path, path: &Path) -> Result<Vec<Value>, String> {
    let mut cmd = tokio::process::Command::new(exe);
    cmd.arg("plugin-probe")
        .arg(path)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    let child = cmd
        .spawn()
        .map_err(|e| format!("cannot start plugin probe: {}", e))?;
    let output = match tokio::time::timeout(Duration::from_secs(20), child.wait_with_output()).await
    {
        Ok(Ok(o)) => o,
        Ok(Err(e)) => return Err(format!("plugin probe failed: {}", e)),
        Err(_) => {
            return Err("plugin scan timed out after 20 seconds".into());
        }
    };
    if output.stdout.len() > 4 * 1024 * 1024 {
        return Err("plugin probe output exceeds 4 MiB".into());
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let line = text
        .lines()
        .filter_map(|l| l.strip_prefix("SONICANVAS_PLUGIN_RESULT "))
        .last();
    let line = match line {
        Some(l) => l,
        None => {
            return Err(format!(
                "plugin probe failed (exit {})",
                output.status.code().unwrap_or(-1)
            ))
        }
    };
    if !output.status.success() {
        return Err(format!(
            "plugin probe failed (exit {})",
            output.status.code().unwrap_or(-1)
        ));
    }
    let parsed: Value = serde_json::from_str(line)
        .map_err(|e| format!("plugin probe result parse failed: {}", e))?;
    match parsed.as_array() {
        Some(arr) => Ok(arr.clone()),
        None => Err("plugin probe result is not an array".into()),
    }
}
