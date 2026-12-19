// SPDX-License-Identifier: MIT
// sonicanvasd-rs：Sonicanvas Windows 控制面守护进程（Rust 版）。
// 行为契约见 windows/control-rs/API-CONTRACT.md；路由对齐 windows/control/Program.cs。
mod hub;
mod j;
mod logger;
mod model;
mod native;
mod patch;
mod plugins;
mod routing;
mod store;

use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path, Query, Request, State};
use axum::http::{HeaderName, HeaderValue, Method, StatusCode, Uri, header};
use axum::middleware::{self, Next};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, delete, get, patch, post};
use axum::{Json, Router};
use hub::EventHub;
use j::*;
use logger::Logger;
use model::ModelError;
use native::NativeCore;
use plugins::PluginCatalog;
use routing::RoutingEngine;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::convert::Infallible;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{Notify, watch};

const APP_VERSION: &str = env!("CARGO_PKG_VERSION");

/// 平台标识(arch-unify C4):按实际构建/运行 OS 上报(cfg! 编译期常量),
/// 不再恒报 "windows" —— 本 crate 在 macOS 上为一致性测试构建运行,
/// health.platform 必须反映真实宿主(契约 §3.1)。
fn platform_name() -> &'static str {
    if cfg!(windows) {
        "windows"
    } else {
        "macos"
    }
}

/// 桌面壳窗口控制器：GUI 经同源 HTTP 触发原生窗口动作（见 /api/shell/window）。
/// 避开 Tauri 远程页面 IPC 限制 —— webview 加载的是 http:// 外部地址。
pub type WindowController = Arc<dyn Fn(&str) + Send + Sync>;

pub struct App {
    home: PathBuf,
    web: PathBuf,
    port: u16,
    instance_id: String,
    routing: Arc<RoutingEngine>,
    hub: Arc<EventHub>,
    native: Arc<NativeCore>,
    plugins: Arc<PluginCatalog>,
    logger: Arc<Logger>,
    shutdown: watch::Sender<bool>,
    window_controller: std::sync::RwLock<Option<WindowController>>,
    /// 原生对话框选文件的等待方：请求 id → 结果回传通道（壳线程应答）。
    pick_waiters: std::sync::Mutex<std::collections::HashMap<String, std::sync::mpsc::SyncSender<Option<Value>>>>,
}

impl IntoResponse for ModelError {
    fn into_response(self) -> Response {
        let status = if self.0.contains("not found") {
            StatusCode::NOT_FOUND
        } else {
            StatusCode::BAD_REQUEST
        };
        (status, Json(json!({"ok": false, "error": self.0}))).into_response()
    }
}

fn core_err(e: String) -> ModelError {
    ModelError(e)
}

fn envelope(data: Value, status: StatusCode) -> Response {
    (status, Json(json!({"ok": true, "data": data}))).into_response()
}

fn ok(data: Value) -> Response {
    envelope(data, StatusCode::OK)
}

fn created(data: Value) -> Response {
    envelope(data, StatusCode::CREATED)
}

fn unavailable(path: &str) -> Response {
    (
        StatusCode::NOT_IMPLEMENTED,
        Json(json!({
            "ok": false,
            "error": format!("Windows {} is not implemented in this build", path),
            "code": "CAPABILITY_UNAVAILABLE"
        })),
    )
        .into_response()
}

fn parse_body(bytes: &[u8]) -> Result<Map<String, Value>, ModelError> {
    if bytes.is_empty() {
        return Ok(Map::new());
    }
    let value: Value = serde_json::from_slice(bytes)
        .map_err(|e| ModelError(format!("invalid JSON body: {}", e)))?;
    match value {
        Value::Object(m) => Ok(m),
        _ => Err(ModelError("expected JSON object".into())),
    }
}

fn obj(body: &Bytes) -> Result<Map<String, Value>, ModelError> {
    parse_body(body)
}

// ---- 全局中间件：Host/Origin 校验 + 安全头 ----

async fn guard(req: Request, next: Next, port: u16) -> Response {
    let host_header = req
        .headers()
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .map(|v| v.to_string());
    let host_header = match host_header {
        Some(h) => h,
        None => {
            return (
                StatusCode::FORBIDDEN,
                Json(json!({"ok": false, "error": "invalid Host"})),
            )
                .into_response()
        }
    };
    let (host_part, port_part) = match host_header.rsplit_once(':') {
        Some((h, p)) => (h, Some(p)),
        None => (host_header.as_str(), None),
    };
    let valid_host = (host_part == "127.0.0.1" || host_part == "localhost")
        && port_part == Some(port.to_string().as_str());
    if !valid_host {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({"ok": false, "error": "invalid Host"})),
        )
            .into_response();
    }
    if let Some(origin) = req.headers().get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
        if origin != format!("http://{}", host_header) {
            return (
                StatusCode::FORBIDDEN,
                Json(json!({"ok": false, "error": "invalid Origin"})),
            )
                .into_response();
        }
    }
    let mut response = next.run(req).await;
    let headers = response.headers_mut();
    headers.insert(
        HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("no-store"),
    );
    headers.insert(
        HeaderName::from_static("x-frame-options"),
        HeaderValue::from_static("DENY"),
    );
    response
}

// ---- 处理器 ----

async fn health(State(app): State<Arc<App>>) -> Response {
    let snapshot = app.routing.snapshot();
    ok(json!({
        "ok": true,
        "app": "sonicanvas",
        "instanceId": app.instance_id,
        "processId": std::process::id(),
        "version": 3,
        "appVersion": APP_VERSION,
        "platform": platform_name(),
        "dataDirectory": app.home.to_string_lossy(),
        "logDirectory": app.home.join("logs").to_string_lossy(),
        "hardware": app.native.ready(),
        "desktopShell": app.window_controller.read().map(|g| g.is_some()).unwrap_or(false),
        "profiles": snapshot["profiles"].as_array().map(|a| a.len()).unwrap_or(0),
        "activeProfileId": snapshot["meta"]["activeProfileId"].clone()
    }))
}

async fn capabilities(State(app): State<Arc<App>>) -> Response {
    ok(json!({
        "platform": platform_name(),
        "configVersion": 4,
        "graphEditing": true,
        "profileExchange": true,
        "blockExchange": true,
        "audioGraph": app.native.ready(),
        "virtualDeviceCreate": false,
        "pluginFormats": ["clap", "vst3", "lv2"]
    }))
}

async fn profiles_get(State(app): State<Arc<App>>) -> Response {
    ok(app.routing.snapshot())
}

async fn profiles_post(State(app): State<Arc<App>>, body: Bytes) -> Result<Response, ModelError> {
    let spec = obj(&body)?;
    Ok(created(app.routing.add_profile(&spec)?))
}

async fn profile_get(State(app): State<Arc<App>>, Path(id): Path<String>) -> Result<Response, ModelError> {
    Ok(ok(app.routing.get_profile(&id)?))
}

async fn profile_patch(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
    body: Bytes,
) -> Result<Response, ModelError> {
    Ok(ok(app.routing.update_profile(&id, &obj(&body)?)?))
}

async fn profile_delete(State(app): State<Arc<App>>, Path(id): Path<String>) -> Result<Response, ModelError> {
    Ok(ok(app.routing.remove_profile(&id)?))
}

async fn profile_activate(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
) -> Result<Response, ModelError> {
    Ok(ok(
        app.routing
            .update_profile(&id, &json!({"active": true}).as_object().unwrap())?,
    ))
}

async fn profile_export(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
) -> Result<Response, ModelError> {
    let p = app.routing.get_profile(&id)?;
    let payload = json!({
        "app": "sonicanvas",
        "exportedAt": iso_now(),
        "profile": {"name": p["name"], "nodes": p["nodes"], "edges": p["edges"]}
    });
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn profiles_import(State(app): State<Arc<App>>, body: Bytes) -> Result<Response, ModelError> {
    let b = obj(&body)?;
    let spec = if b.get("profile").and_then(|v| v.as_object()).is_some() {
        b.get("profile").and_then(|v| v.as_object()).cloned().unwrap()
    } else {
        b
    };
    Ok(created(app.routing.import_profile(&spec)?))
}

async fn node_add(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
    body: Bytes,
) -> Result<Response, ModelError> {
    let mut spec = obj(&body)?;
    app.native.bind_node(&mut spec)?;
    Ok(created(app.routing.add_node(&id, spec)?))
}

async fn node_patch(
    State(app): State<Arc<App>>,
    Path((id, node)): Path<(String, String)>,
    body: Bytes,
) -> Result<Response, ModelError> {
    Ok(ok(app.routing.update_node(&id, &node, &obj(&body)?)?))
}

async fn node_delete(
    State(app): State<Arc<App>>,
    Path((id, node)): Path<(String, String)>,
) -> Result<Response, ModelError> {
    Ok(ok(app.routing.remove_node(&id, &node)?))
}

async fn node_dissolve(
    State(app): State<Arc<App>>,
    Path((id, node)): Path<(String, String)>,
) -> Result<Response, ModelError> {
    Ok(ok(app.routing.dissolve_block(&id, &node)?))
}

async fn edge_add(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
    body: Bytes,
) -> Result<Response, ModelError> {
    Ok(created(app.routing.add_edge(&id, &obj(&body)?)?))
}

async fn edge_patch(
    State(app): State<Arc<App>>,
    Path((id, edge)): Path<(String, String)>,
    body: Bytes,
) -> Result<Response, ModelError> {
    Ok(ok(app.routing.update_edge(&id, &edge, &obj(&body)?)?))
}

async fn edge_delete(
    State(app): State<Arc<App>>,
    Path((id, edge)): Path<(String, String)>,
) -> Result<Response, ModelError> {
    Ok(ok(app.routing.remove_edge(&id, &edge)?))
}

async fn undo(State(app): State<Arc<App>>) -> Result<Response, ModelError> {
    Ok(ok(app.routing.undo(false)?))
}

async fn redo(State(app): State<Arc<App>>) -> Result<Response, ModelError> {
    Ok(ok(app.routing.undo(true)?))
}

async fn blocks_get(State(app): State<Arc<App>>) -> Response {
    ok(app.routing.list_blocks())
}

async fn blocks_post(State(app): State<Arc<App>>, body: Bytes) -> Result<Response, ModelError> {
    let b = obj(&body)?;
    let profile_id = required(
        b.get("profileId").unwrap_or(&Value::Null),
        "profileId is required",
    )?
    .to_string();
    let node_ids: Vec<String> = b
        .get("nodeIds")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    if node_ids.is_empty() {
        return Err(ModelError("node id required".into()));
    }
    let name = j::get(&b, "name").as_str();
    Ok(created(app.routing.save_block(&profile_id, node_ids, name)?))
}

async fn block_export(State(app): State<Arc<App>>, Path(id): Path<String>) -> Result<Response, ModelError> {
    let b = app.routing.get_block(&id)?;
    let payload = json!({
        "app": "sonicanvas",
        "kind": "block",
        "exportedAt": iso_now(),
        "block": {"name": b["name"], "nodes": b["nodes"], "edges": b["edges"]}
    });
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn blocks_import(State(app): State<Arc<App>>, body: Bytes) -> Result<Response, ModelError> {
    let b = obj(&body)?;
    let spec = if b.get("block").and_then(|v| v.as_object()).is_some() {
        b.get("block").and_then(|v| v.as_object()).cloned().unwrap()
    } else {
        b
    };
    Ok(created(app.routing.import_block(&spec)?))
}

async fn block_delete(State(app): State<Arc<App>>, Path(id): Path<String>) -> Result<Response, ModelError> {
    Ok(ok(app.routing.remove_block(&id)?))
}

async fn prefs_get(State(app): State<Arc<App>>) -> Response {
    ok(app.routing.preferences())
}

async fn prefs_put(State(app): State<Arc<App>>, body: Bytes) -> Result<Response, ModelError> {
    let p = app.routing.update_preferences(&obj(&body)?)?;
    app.hub.publish("preferences", &p);
    Ok(ok(p))
}

async fn events(State(app): State<Arc<App>>) -> Response {
    let hub = app.hub.clone();
    let routing = app.routing.clone();
    let mut rx = hub.subscribe();
    let stream = async_stream::stream! {
        yield Ok::<Event, Infallible>(Event::default().event("hello").data(
            // 平台标识与 health 一致(arch-unify C4:按实际 OS 上报)
            serde_json::to_string(&json!({"platform": platform_name()})).unwrap_or_else(|_| "{}".into())
        ));
        let initial = routing.snapshot();
        let mut seen = initial.get("revision").and_then(|v| v.as_i64()).unwrap_or(0);
        yield Ok(Event::default()
            .event("profiles")
            .data(serde_json::to_string(&initial).unwrap_or_else(|_| "null".into())));
        loop {
            match tokio::time::timeout(Duration::from_secs(15), rx.recv()).await {
                Ok(Ok(frame)) => {
                    if let Some(revision) = frame.revision {
                        if revision <= seen {
                            continue;
                        }
                        seen = revision;
                    }
                    yield Ok(Event::default().event(frame.event).data(frame.data));
                }
                Ok(Err(tokio::sync::broadcast::error::RecvError::Lagged(_))) => continue,
                Ok(Err(tokio::sync::broadcast::error::RecvError::Closed)) => break,
                Err(_) => continue, // 空闲 15s：KeepAlive 注释帧
            }
        }
    };
    Sse::new(stream)
        .keep_alive(KeepAlive::new().text("keepalive").interval(Duration::from_secs(15)))
        .into_response()
}

async fn events_log(State(app): State<Arc<App>>) -> Response {
    ok(json!({"events": app.native.logs()}))
}

async fn log_post(State(app): State<Arc<App>>, body: Bytes) -> Result<Response, ModelError> {
    let b = obj(&body)?;
    let message = j::get(&b, "message").as_str().unwrap_or("");
    let level = j::get(&b, "level").as_str().unwrap_or("info").to_uppercase();
    app.logger.log(&level, &format!("GUI: {}", message));
    Ok(ok(json!({"logged": true})))
}

async fn physical(State(app): State<Arc<App>>) -> Response {
    ok(app.native.physical())
}

async fn devices_control(
    State(app): State<Arc<App>>,
    body: Bytes,
) -> Result<Response, ModelError> {
    let b = obj(&body)?;
    Ok(ok(
        app.native
            .device_control("device.control", Value::Object(b))
            .await
            .map_err(core_err)?,
    ))
}

async fn system_default(State(app): State<Arc<App>>, body: Bytes) -> Result<Response, ModelError> {
    let b = obj(&body)?;
    Ok(ok(
        app.native
            .device_control("system.setDefault", Value::Object(b))
            .await
            .map_err(core_err)?,
    ))
}

async fn apps_icon(
    State(app): State<Arc<App>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let name = q.get("name").cloned().unwrap_or_default();
    let path = q.get("path").cloned().unwrap_or_default();
    let mut params = serde_json::Map::new();
    params.insert("name".into(), Value::String(name));
    if !path.is_empty() {
        params.insert("path".into(), Value::String(path));
    }
    match app
        .native
        .command("app.icon", Value::Object(params))
        .await
    {
        Ok(result) => {
            use base64::Engine as _;
            let decoded = base64::engine::general_purpose::STANDARD
                .decode(result["png"].as_str().unwrap_or(""));
            match decoded {
                Ok(bytes) => (
                    StatusCode::OK,
                    [(header::CONTENT_TYPE, "image/png")],
                    bytes,
                )
                    .into_response(),
                Err(_) => ModelError("app icon payload is not valid base64".into()).into_response(),
            }
        }
        Err(e) => core_err(e).into_response(),
    }
}

async fn apps(State(app): State<Arc<App>>) -> Response {
    ok(app.native.apps())
}

async fn hardware(State(app): State<Arc<App>>) -> Response {
    ok(app.native.hardware())
}

async fn diagnostics(State(app): State<Arc<App>>) -> Response {
    ok(app.native.diagnostics())
}

async fn compat_probe(State(app): State<Arc<App>>) -> Result<Response, ModelError> {
    Ok(ok(
        app.native
            .command("core.compatibility", json!({}))
            .await
            .map_err(core_err)?,
    ))
}

async fn system_audio_get(State(app): State<Arc<App>>) -> Response {
    let active = app.routing.snapshot()["meta"]["activeProfileId"]
        .as_str()
        .map(|id| app.routing.get_profile(id).ok())
        .flatten();
    let active_system = active
        .and_then(|p| {
            p["nodes"].as_array().map(|nodes| {
                nodes
                    .iter()
                    .any(|n| n["kind"].as_str() == Some("system"))
            })
        })
        .unwrap_or(false);
    ok(json!({"active": active_system}))
}

async fn system_audio_post(State(app): State<Arc<App>>, body: Bytes) -> Result<Response, ModelError> {
    let b = obj(&body)?;
    let id = match j::get(&b, "profileId").as_str() {
        Some(v) => v.to_string(),
        None => app
            .routing
            .active_profile()
            .and_then(|p| p["id"].as_str().map(|v| v.to_string()))
            .unwrap_or_default(),
    };
    let id = required(&Value::String(id), "profileId is required")?.to_string();
    let action = j::get(&b, "action").as_str().unwrap_or("");
    if action == "off" {
        return Ok(ok(
            app.routing
                .update_profile(&id, &json!({"active": false}).as_object().unwrap())?,
        ));
    }
    if action != "on" {
        return Err(ModelError("action must be on or off".into()));
    }
    let profile = app.routing.get_profile(&id)?;
    let has_system = profile["nodes"]
        .as_array()
        .map(|nodes| nodes.iter().any(|n| n["kind"].as_str() == Some("system")))
        .unwrap_or(false);
    if !has_system {
        let source = app.routing.add_node(
            &id,
            json!({"kind": "system", "name": "系统声音", "pinned": true, "x": 36, "y": 36})
                .as_object()
                .unwrap()
                .clone(),
        )?;
        let recorder = app.routing.add_node(
            &id,
            json!({"kind": "recorder", "name": "系统录音", "inChannels": 2, "pinned": true, "x": 390, "y": 36})
                .as_object()
                .unwrap()
                .clone(),
        )?;
        let source_id = source["id"].as_str().unwrap_or("").to_string();
        let recorder_id = recorder["id"].as_str().unwrap_or("").to_string();
        for channel in 0..2 {
            app.routing.add_edge(
                &id,
                json!({
                    "from": {"node": source_id, "ch": channel},
                    "to": {"node": recorder_id, "ch": channel}
                })
                .as_object()
                .unwrap(),
            )?;
        }
    }
    app.routing
        .update_profile(&id, &json!({"active": true}).as_object().unwrap())?;
    Ok(ok(json!({"active": true, "mode": "process-loopback-exclude-self"})))
}

async fn permissions_get() -> Response {
    ok(json!({
        "available": false,
        "platform": "windows",
        "mic": "unknown",
        "audioCapture": "notRequired"
    }))
}

async fn permissions_open() -> Result<Response, ModelError> {
    let mut cmd = std::process::Command::new("explorer.exe");
    cmd.arg("ms-settings:privacy-microphone");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd.spawn()
        .map_err(|e| ModelError(format!("cannot open privacy settings: {}", e)))?;
    Ok(ok(json!({"opened": true})))
}

async fn vdevices_get(State(app): State<Arc<App>>) -> Response {
    ok(app.native.vdevices())
}

async fn vdevices_mutation() -> Result<Response, ModelError> {
    Err(ModelError(
        "外部线材模式：虚拟声卡由 VB-CABLE/Voicemeeter 等外部驱动提供，请使用其自带安装器管理".into(),
    ))
}

async fn record_status(State(app): State<Arc<App>>) -> Response {
    ok(app.native.recordings())
}

async fn record_start(State(app): State<Arc<App>>, body: Bytes) -> Result<Response, ModelError> {
    let b = obj(&body)?;
    let node_id = required(
        b.get("nodeId").unwrap_or(&Value::Null),
        "nodeId is required",
    )?
    .to_string();
    Ok(ok(
        app.native
            .start_recording(&node_id)
            .await
            .map_err(core_err)?,
    ))
}

async fn record_stop(State(app): State<Arc<App>>, body: Bytes) -> Result<Response, ModelError> {
    let b = obj(&body)?;
    let node_id = required(
        b.get("nodeId").unwrap_or(&Value::Null),
        "nodeId is required",
    )?
    .to_string();
    let wav = app
        .native
        .stop_recording(&node_id)
        .await
        .map_err(core_err)?;
    Ok(ok(json!({"wav": wav})))
}

async fn record_files(State(app): State<Arc<App>>) -> Response {
    ok(app.native.files())
}

async fn record_download(
    State(app): State<Arc<App>>,
    Query(q): Query<HashMap<String, String>>,
) -> Result<Response, ModelError> {
    let file = q.get("file").map(|s| s.as_str()).unwrap_or("");
    let path = app.native.own_recording(file)?;
    let bytes = tokio::fs::read(&path)
        .await
        .map_err(|_| ModelError("recording file not found".into()))?;
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "audio/wav".to_string()),
            (
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"{}\"", name),
            ),
        ],
        bytes,
    )
        .into_response())
}

async fn record_reveal(State(app): State<Arc<App>>, body: Bytes) -> Result<Response, ModelError> {
    let b = obj(&body)?;
    let file = required(
        b.get("file").unwrap_or(&Value::Null),
        "file is required",
    )?
    .to_string();
    let path = app.native.own_recording(&file)?;
    let mut cmd = std::process::Command::new("explorer.exe");
    cmd.arg(format!("/select,{}", path.display()));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd.spawn()
        .map_err(|e| ModelError(format!("cannot open Explorer: {}", e)))?;
    Ok(ok(json!({"file": path.to_string_lossy()})))
}

async fn plugins_get(
    State(app): State<Arc<App>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let refresh = q.get("refresh").map(|v| v == "1").unwrap_or(false);
    ok(app.plugins.scan(refresh).await)
}

async fn plugin_gui(
    State(app): State<Arc<App>>,
    Path((id, node)): Path<(String, String)>,
    body: Bytes,
) -> Result<Response, ModelError> {
    let active = app.routing.active_profile();
    if active
        .as_ref()
        .and_then(|p| p["id"].as_str())
        .map(|v| v != id)
        .unwrap_or(true)
    {
        return Err(ModelError(
            "plugin editor requires the active profile".into(),
        ));
    }
    let mut b = obj(&body)?;
    b.insert("nodeId".into(), Value::String(node.clone()));
    let result = app
        .native
        .command("plugin.gui", Value::Object(b))
        .await
        .map_err(core_err)?;
    app.hub.publish(
        "ambient",
        &json!({"kind": "plugin-gui", "nodeId": node, "open": result["open"].clone()}),
    );
    Ok(ok(result))
}

async fn plugin_retry(
    State(app): State<Arc<App>>,
    Path((id, node)): Path<(String, String)>,
) -> Result<Response, ModelError> {
    let profile = app.routing.get_profile(&id)?;
    let found = profile["nodes"].as_array().and_then(|nodes| {
        nodes.iter().find(|n| {
            n["id"].as_str() == Some(node.as_str()) && n["kind"].as_str() == Some("plugin")
        })
    });
    let n = found.ok_or_else(|| ModelError("plugin not found".into()))?;
    Ok(ok(
        app.native
            .command(
                "plugin.retry",
                json!({"nodeId": node, "parameters": n["params"].clone()}),
            )
            .await
            .map_err(core_err)?,
    ))
}

async fn plugin_state(
    State(app): State<Arc<App>>,
    Path((id, node)): Path<(String, String)>,
) -> Result<Response, ModelError> {
    let active = app.routing.active_profile();
    if active
        .as_ref()
        .and_then(|p| p["id"].as_str())
        .map(|v| v != id)
        .unwrap_or(true)
    {
        return Err(ModelError("plugin state requires the active profile".into()));
    }
    Ok(ok(
        app.native
            .command("plugin.state", json!({"nodeId": node}))
            .await
            .map_err(core_err)?,
    ))
}

async fn plugin_replace_unavailable(request: Request) -> Response {
    unavailable(request.uri().path())
}

async fn midi_get(State(app): State<Arc<App>>) -> Result<Response, ModelError> {
    Ok(ok(
        app.native
            .command("midi.list", json!({}))
            .await
            .map_err(core_err)?,
    ))
}

async fn midi_keys(State(app): State<Arc<App>>, body: Bytes) -> Response {
    let b = obj(&body).map(Value::Object).unwrap_or(Value::Null);
    match app.native.command("midi.note", b).await {
        Ok(result) => ok(result),
        // 热路径：错误不上抛 GUI。
        Err(_) => ok(json!({"ok": true})),
    }
}

async fn midi_send(State(app): State<Arc<App>>, body: Bytes) -> Result<Response, ModelError> {
    let b = obj(&body)?;
    Ok(ok(
        app.native
            .command("midi.send", Value::Object(b))
            .await
            .map_err(core_err)?,
    ))
}

/// 原生选文件（播放器/应用）：请求转壳的窗口控制器弹对话框，长等结果回传。
/// 浏览器模式（无桌面壳）返回 bad request，GUI 回落提示。
async fn pick_via_shell(app: Arc<App>, command: &str) -> Response {
    let id = format!(
        "pick-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    );
    let (tx, rx) = std::sync::mpsc::sync_channel::<Option<Value>>(1);
    app.pick_waiters.lock().unwrap().insert(id.clone(), tx);
    let controller = app.window_controller.read().ok().and_then(|g| g.clone());
    let Some(controller) = controller else {
        app.pick_waiters.lock().unwrap().remove(&id);
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"ok": false, "error": "no desktop shell window attached"})),
        )
            .into_response();
    };
    controller(&format!("{command}:{id}"));
    // 对话框打开多久就等多久（上限 10 分钟兜底）。
    let waited = tokio::task::spawn_blocking(move || {
        rx.recv_timeout(std::time::Duration::from_secs(600)).ok()
    })
    .await;
    app.pick_waiters.lock().unwrap().remove(&id);
    match waited {
        // 网页端契约：{path}（播放器）/ {name, executablePath}（应用）/ {canceled}
        Ok(Some(Some(value))) if !value.is_null() => ok(value),
        _ => ok(json!({ "canceled": true })),
    }
}

async fn player_pick(State(app): State<Arc<App>>) -> Response {
    pick_via_shell(app, "pick-audio").await
}

async fn apps_pick(State(app): State<Arc<App>>) -> Response {
    pick_via_shell(app, "pick-application").await
}

/// 壳进程回传对话框结果：{id, value}（value 为 null 表示取消）。
async fn shell_pick_result(
    State(app): State<Arc<App>>,
    body: Bytes,
) -> Result<Response, ModelError> {
    let b = obj(&body)?;
    let id = j::get(&b, "id").as_str().unwrap_or("").to_string();
    let value = j::get(&b, "value").clone();
    let waiter = app.pick_waiters.lock().unwrap().remove(&id);
    let delivered = waiter.is_some();
    if let Some(tx) = waiter {
        let _ = tx.send(Some(value));
    }
    Ok(ok(json!({ "delivered": delivered })))
}

/// 桌面壳窗口动作：同源 HTTP → 壳进程原生窗口操作。
/// 动作集合与 GUI 侧约定一致；drag 依赖调用时鼠标键仍按下（本地回环延迟 ~1ms）。
async fn shell_window(State(app): State<Arc<App>>, body: Bytes) -> Response {    let controller = app
        .window_controller
        .read()
        .ok()
        .and_then(|g| g.clone());
    let Some(controller) = controller else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"ok": false, "error": "no desktop shell window attached"})),
        )
            .into_response();
    };
    let action = match obj(&body) {
        Ok(mut b) => b.remove("action").and_then(|v| v.as_str().map(|s| s.to_string())),
        Err(_) => None,
    };
    let Some(action) = action else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"ok": false, "error": "action is required"})),
        )
            .into_response();
    };
    match action.as_str() {
        "minimize" | "maximize" | "restore" | "maximize-toggle" | "close" | "drag" => {
            // 壳侧窗口操作是同步原生命调；放到阻塞线程避免卡 tokio worker。
            let label = action.clone();
            let result = tokio::task::spawn_blocking(move || controller(&action))
                .await;
            match result {
                Ok(()) => ok(json!({"handled": true, "action": label})),
                Err(e) => (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({"ok": false, "error": e.to_string()})),
                )
                    .into_response(),
            }
        }
        _ => (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "ok": false,
                "error": "action must be minimize, maximize, restore, maximize-toggle, close or drag"
            })),
        )
            .into_response(),
    }
}

async fn shell_shutdown(State(app): State<Arc<App>>, request: Request) -> Response {
    let token = std::env::var("SONICANVAS_SHUTDOWN_TOKEN").ok().filter(|t| !t.is_empty());
    let provided = request
        .headers()
        .get("x-sonicanvas-shell")
        .and_then(|v| v.to_str().ok())
        .map(|v| v.to_string());
    let authorized = match (token, provided) {
        (Some(token), Some(provided)) => token == provided,
        _ => false,
    };
    if !authorized {
        return StatusCode::FORBIDDEN.into_response();
    }
    let response = ok(json!({"stopping": true}));
    let shutdown = app.shutdown.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(100)).await;
        let _ = shutdown.send(true);
    });
    response
}

async fn api_not_found(method: Method, uri: Uri) -> Response {
    // 未知 /api/** 统一 404,错误体对齐 macOS(failMessage 形状);501 仅保留给
    // 「已注册但该平台未实现」的能力桩(如 plugin_replace_unavailable)。
    (
        StatusCode::NOT_FOUND,
        Json(json!({
            "ok": false,
            "error": format!("no route: {} {}", method.as_str(), uri.path()),
        })),
    )
        .into_response()
}

fn not_found() -> Response {
    StatusCode::NOT_FOUND.into_response()
}

async fn fallback_not_found() -> Response {
    StatusCode::NOT_FOUND.into_response()
}

async fn static_root(State(app): State<Arc<App>>) -> Response {
    serve_static(&app, "").await
}

async fn static_path(State(app): State<Arc<App>>, Path(path): Path<String>) -> Response {
    serve_static(&app, &path).await
}

async fn serve_static(app: &App, path: &str) -> Response {
    let rel = if path.is_empty() { "index.html" } else { path };
    if rel.split(['/']).any(|seg| seg == ".." || seg.contains('\\')) {
        return not_found();
    }
    let candidate = app.web.join(rel);
    let web_root = tokio::fs::canonicalize(&app.web).await.unwrap_or_else(|_| app.web.clone());
    let canonical = match tokio::fs::canonicalize(&candidate).await {
        Ok(c) => c,
        Err(_) => return not_found(),
    };
    if !canonical.starts_with(&web_root) {
        return not_found();
    }
    let bytes = match tokio::fs::read(&canonical).await {
        Ok(b) => b,
        Err(_) => return not_found(),
    };
    let mime = canonical
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_lowercase())
        .and_then(|e| match e.as_str() {
            "html" => Some("text/html"),
            "js" => Some("text/javascript"),
            "css" => Some("text/css"),
            "svg" => Some("image/svg+xml"),
            "png" => Some("image/png"),
            "json" => Some("application/json"),
            "ico" => Some("image/x-icon"),
            _ => None,
        })
        .unwrap_or("application/octet-stream");
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, mime.to_string())],
        bytes,
    )
        .into_response()
}


// ---- 嵌入式启动 API（供 Tauri 壳等同进程宿主使用） ----

fn sha256_hex(text: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(text.as_bytes());
    hasher.finalize().iter().map(|b| format!("{:02X}", b)).collect()
}

fn instance_id() -> String {
    match std::env::var("SONICANVAS_SHUTDOWN_TOKEN") {
        Ok(token) if !token.is_empty() => sha256_hex(&token),
        _ => sha256_hex(&rand_hex(16)),
    }
}

/// 守护进程启动配置。port=0 表示由系统分配临时端口。
pub struct DaemonConfig {
    pub port: u16,
    pub home: PathBuf,
    pub web: PathBuf,
    pub native: Option<PathBuf>,
    /// 可选：桌面壳窗口控制器（也可启动后经 DaemonHandle 注入）。
    pub window: Option<WindowController>,
}

/// 已启动的守护进程句柄：持有监听端口与优雅关闭通道。
pub struct DaemonHandle {
    port: u16,
    state: Arc<App>,
    shutdown: watch::Sender<bool>,
    server: tokio::task::JoinHandle<()>,
    endpoint: PathBuf,
}

impl DaemonHandle {
    pub fn port(&self) -> u16 {
        self.port
    }
    pub fn state(&self) -> Arc<App> {
        self.state.clone()
    }
    /// 注入/移除窗口控制器（壳建窗后再接线的场景）。
    pub fn set_window_controller(&self, controller: Option<WindowController>) {
        if let Ok(mut guard) = self.state.window_controller.write() {
            *guard = controller;
        }
    }
    /// 等待 /api/shell/shutdown 触发的退出信号（CLI 宿主与 ctrl_c 一起 select）。
    pub async fn wait_shutdown(&self) {
        let mut rx = self.shutdown.subscribe();
        loop {
            if *rx.borrow_and_update() {
                return;
            }
            if rx.changed().await.is_err() {
                return;
            }
        }
    }
    /// 优雅关闭：core.shutdown + kill、停 HTTP、清理 endpoint.json。
    pub async fn shutdown(self) {
        let _ = self.shutdown.send(true);
        self.state.logger.info("shutting down");
        let _ = tokio::time::timeout(Duration::from_secs(5), self.state.native.shutdown_core()).await;
        self.server.abort();
        if let Ok(text) = std::fs::read_to_string(&self.endpoint) {
            if serde_json::from_str::<Value>(&text)
                .ok()
                .and_then(|v| v.get("instanceId").and_then(|v| v.as_str()).map(|s| s.to_string()))
                == Some(self.state.instance_id.clone())
            {
                let _ = std::fs::remove_file(&self.endpoint);
            }
        }
    }
}

/// 构建全部服务状态并开始监听，返回句柄；调用方负责 shutdown()。
/// 与 CLI 版不同：不监听 ctrl_c —— 宿主（如 Tauri）拥有进程生命周期。
pub async fn start_daemon(cfg: DaemonConfig) -> Result<DaemonHandle, String> {
    if !cfg.web.join("index.html").is_file() {
        return Err("web directory must contain index.html".into());
    }
    std::fs::create_dir_all(&cfg.home).map_err(|e| format!("cannot create home: {}", e))?;
    let logger = Arc::new(Logger::create(&cfg.home).map_err(|e| format!("cannot open log file: {}", e))?);
    let hub = Arc::new(EventHub::new());
    let graph_notify = Arc::new(Notify::new());
    let routing = Arc::new(RoutingEngine::new(Some(&cfg.home), hub.clone(), graph_notify.clone()).map_err(|e| e.to_string())?);
    let native_core = native::start(
        routing.clone(),
        hub.clone(),
        logger.clone(),
        cfg.home.clone(),
        cfg.native.clone(),
        graph_notify.clone(),
    );
    let plugin_catalog = Arc::new(PluginCatalog::new(
        cfg.native.clone().unwrap_or_else(|| PathBuf::from("sc-audio-win.exe")),
    ));
    let (shutdown_tx, _keep_rx) = watch::channel(false);
    let state = Arc::new(App {
        home: cfg.home.clone(),
        web: cfg.web,
        port: 0,
        instance_id: instance_id(),
        routing,
        hub,
        native: native_core,
        plugins: plugin_catalog,
        logger,
        shutdown: shutdown_tx.clone(),
        window_controller: std::sync::RwLock::new(cfg.window.clone()),
        pick_waiters: std::sync::Mutex::new(std::collections::HashMap::new()),
    });
    // 先绑定拿实际端口（port=0 时系统分配），guard 校验用实际端口。
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", cfg.port))
        .await
        .map_err(|e| format!("cannot bind 127.0.0.1:{}: {}", cfg.port, e))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let router = build_router(state.clone(), port);
    let endpoint = cfg.home.join("endpoint.json");
    let endpoint_tmp = cfg.home.join(format!("endpoint.json.{}.tmp", rand_hex(6)));
    let endpoint_payload = json!({
        "port": port,
        "instanceId": state.instance_id,
        "processId": std::process::id()
    });
    if std::fs::write(&endpoint_tmp, serde_json::to_vec(&endpoint_payload).unwrap_or_default())
        .and_then(|_| std::fs::rename(&endpoint_tmp, &endpoint))
        .is_err()
    {
        return Err("cannot write endpoint.json".into());
    }
    println!("SONICANVAS_READY http://127.0.0.1:{}", port);
    state.logger.info(&format!(
        "sonicanvasd-rs started on 127.0.0.1:{} home={}",
        port,
        state.home.display()
    ));
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    std::mem::forget(_keep_rx); // 保持一个订阅者，防 send 误报
    Ok(DaemonHandle {
        port,
        state,
        shutdown: shutdown_tx,
        server,
        endpoint,
    })
}

/// 路由全表 + Host/Origin guard + 体积上限。
fn build_router(state: Arc<App>, port: u16) -> Router {
    Router::new()
        .route("/api/health", get(health))
        .route("/api/capabilities", get(capabilities))
        .route("/api/profiles", get(profiles_get).post(profiles_post))
        .route("/api/profiles/import", post(profiles_import))
        .route(
            "/api/profiles/{id}",
            get(profile_get).patch(profile_patch).delete(profile_delete),
        )
        .route("/api/profiles/{id}/activate", post(profile_activate))
        .route("/api/profiles/{id}/export", get(profile_export))
        .route("/api/profiles/{id}/nodes", post(node_add))
        .route(
            "/api/profiles/{id}/nodes/{node}",
            patch(node_patch).delete(node_delete),
        )
        .route("/api/profiles/{id}/nodes/{node}/dissolve", post(node_dissolve))
        .route("/api/profiles/{id}/nodes/{node}/plugin-gui", post(plugin_gui))
        .route(
            "/api/profiles/{id}/nodes/{node}/plugin-retry",
            post(plugin_retry),
        )
        .route(
            "/api/profiles/{id}/nodes/{node}/plugin-state",
            post(plugin_state),
        )
        .route(
            "/api/profiles/{id}/nodes/{node}/plugin-replace/preview",
            post(plugin_replace_unavailable),
        )
        .route(
            "/api/profiles/{id}/nodes/{node}/plugin-replace",
            post(plugin_replace_unavailable),
        )
        .route("/api/profiles/{id}/edges", post(edge_add))
        .route(
            "/api/profiles/{id}/edges/{edge}",
            patch(edge_patch).delete(edge_delete),
        )
        .route("/api/undo", post(undo))
        .route("/api/redo", post(redo))
        .route("/api/blocks", get(blocks_get).post(blocks_post))
        .route("/api/blocks/import", post(blocks_import))
        .route("/api/blocks/{id}/export", get(block_export))
        .route("/api/blocks/{id}", delete(block_delete))
        .route("/api/preferences", get(prefs_get).put(prefs_put))
        .route("/api/events", get(events))
        .route("/api/events/log", get(events_log))
        .route("/api/log", post(log_post))
        .route("/api/physical", get(physical))
        .route("/api/devices/control", post(devices_control))
        .route("/api/system/default", post(system_default))
        .route("/api/apps/icon", get(apps_icon))
        .route("/api/apps", get(apps))
        .route("/api/hardware", get(hardware))
        .route("/api/diagnostics", get(diagnostics))
        .route("/api/compatibility/probe", post(compat_probe))
        .route("/api/system-audio", get(system_audio_get).post(system_audio_post))
        .route("/api/permissions", get(permissions_get))
        .route("/api/permissions/open-settings", post(permissions_open))
        .route("/api/vdevices", get(vdevices_get).post(vdevices_mutation))
        .route("/api/vdevices/{uid}", patch(vdevices_mutation).delete(vdevices_mutation))
        .route("/api/record/status", get(record_status))
        .route("/api/record/start", post(record_start))
        .route("/api/record/stop", post(record_stop))
        .route("/api/record/files", get(record_files))
        .route("/api/record/download", get(record_download))
        .route("/api/record/reveal", post(record_reveal))
        .route("/api/plugins", get(plugins_get))
        .route("/api/midi", get(midi_get))
        .route("/api/midi/keys", post(midi_keys))
        .route("/api/midi/send", post(midi_send))
        .route("/api/shell/shutdown", post(shell_shutdown))
        .route("/api/shell/window", post(shell_window))
        .route("/api/player/pick", post(player_pick))
        .route("/api/apps/pick", post(apps_pick))
        .route("/api/shell/pick-result", post(shell_pick_result))
        .route("/api/{*rest}", any(api_not_found))
        .route("/", get(static_root))
        .route("/{*path}", get(static_path))
        .fallback(fallback_not_found)
        .layer(middleware::from_fn(move |req, next| guard(req, next, port)))
        .layer(DefaultBodyLimit::max(16 * 1024 * 1024))
        .with_state(state)
}
