// SPDX-License-Identifier: MIT
// 原生音频核监督：子进程行协议 / 图同步 / 轮询 / 录音 / 外部线材合成。
// 移植自 windows/control/NativeAudio.cs（driver/takeover/power 部分按外部线材模式裁剪）。
use crate::hub::EventHub;
use crate::j::*;
use crate::logger::Logger;
use crate::model::ModelError;
use crate::routing::RoutingEngine;
use serde_json::{json, Map, Value};
use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader as TokioBufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::{Notify, oneshot, mpsc};
use tokio::time::Instant;

/// 请求：所有核命令经监督任务串行执行。
struct Req {
    kind: ReqKind,
    method: String,
    params: Value,
    reply: oneshot::Sender<Result<Value, String>>,
}

enum ReqKind {
    Call,        // 同步图 → 调用
    Device,      // 调用 → 刷新发现
    RecordStart, // 同步图 → 生成文件 → record.start → poll
    RecordStop,  // record.stop → poll
    Shutdown,    // core.shutdown → 退出循环
}

#[derive(Debug)]
enum CallError {
    /// 核返回的语义错误（透传 HTTP 400，不重启）。
    Model(String),
    /// 传输层错误（重启核）。
    Io(String),
}

impl CallError {
    fn message(&self) -> String {
        match self {
            CallError::Model(m) | CallError::Io(m) => m.clone(),
        }
    }
}

struct SharedState {
    hello: Value,
    physical: Value,
    external_cards: Value,
    external_cables: Value,
    apps: Value,
    native_state: Value,
    hardware: Value,
    stderr: String,
    ambient: Value,
    logs: VecDeque<Value>,
    child_pid: Option<u32>,
}

impl Default for SharedState {
    fn default() -> Self {
        SharedState {
            hello: json!({}),
            physical: json!({"inputs": [], "outputs": [], "cards": []}),
            external_cards: json!([]),
            external_cables: json!([]),
            apps: json!([]),
            native_state: json!({}),
            hardware: json!({
                "started": false,
                "ready": false,
                "error": "native audio executable is unavailable"
            }),
            stderr: String::new(),
            ambient: json!({}),
            logs: VecDeque::new(),
            child_pid: None,
        }
    }
}

/// HTTP 侧持有的句柄。
pub struct NativeCore {
    tx: mpsc::UnboundedSender<Req>,
    state: Arc<Mutex<SharedState>>,
    pub recordings_dir: PathBuf,
    available: bool,
}

impl NativeCore {
    pub fn hardware(&self) -> Value {
        let state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut result = state.hardware.clone();
        let obj = result.as_object_mut().unwrap();
        obj.insert("available".into(), Value::Bool(self.available));
        let version = state
            .hello
            .get("protocol")
            .cloned()
            .unwrap_or(Value::Null);
        obj.insert("version".into(), version);
        result
    }

    pub fn ready(&self) -> bool {
        self.hardware()["ready"].as_bool().unwrap_or(false)
    }

    pub fn physical(&self) -> Value {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).physical.clone()
    }

    pub fn vdevices(&self) -> Value {
        let state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        json!({
            "driver": false,
            "canCreate": false,
            "external": true,
            "managementMode": "external",
            "devices": state.external_cards.clone(),
            "externalCables": state.external_cables.clone(),
            "note": "Virtual cables are provided by external drivers such as VB-CABLE; install/update them with their own setup."
        })
    }

    pub fn apps(&self) -> Value {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).apps.clone()
    }

    pub fn recordings(&self) -> Value {
        self.state
            .lock()
            .unwrap()
            .native_state
            .get("recordings")
            .cloned()
            .unwrap_or(json!([]))
    }

    pub fn diagnostics(&self) -> Value {
        let state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        json!({
            "hardware": state.hardware.clone(),
            "native": state.native_state.clone(),
            "hello": state.hello.clone(),
            "stderr": state.stderr.clone(),
            "appTakeover": {"cardUid": Value::Null, "leases": []}
        })
    }

    pub fn logs(&self) -> Value {
        Value::Array(self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).logs.iter().cloned().collect())
    }

    async fn send(&self, kind: ReqKind, method: &str, params: Value) -> Result<Value, String> {
        let (tx, rx) = oneshot::channel();
        self.tx
            .send(Req {
                kind,
                method: method.to_string(),
                params,
                reply: tx,
            })
            .map_err(|_| "Windows audio core is offline".to_string())?;
        rx.await
            .map_err(|_| "Windows audio core is offline".to_string())?
    }

    pub async fn command(&self, method: &str, params: Value) -> Result<Value, String> {
        self.send(ReqKind::Call, method, params).await
    }

    pub async fn device_control(&self, method: &str, params: Value) -> Result<Value, String> {
        self.send(ReqKind::Device, method, params).await
    }

    pub async fn start_recording(&self, node_id: &str) -> Result<Value, String> {
        self.send(ReqKind::RecordStart, "record.start", json!({"nodeId": node_id})).await
    }

    pub async fn stop_recording(&self, node_id: &str) -> Result<Value, String> {
        self.send(ReqKind::RecordStop, "record.stop", json!({"nodeId": node_id})).await
    }

    pub async fn shutdown_core(&self) -> Result<Value, String> {
        self.send(ReqKind::Shutdown, "core.shutdown", json!({})).await
    }

    /// 建节点前的设备/应用绑定（对齐 NativeAudio.BindNode）。
    pub fn bind_node(&self, spec: &mut Map<String, Value>) -> Result<(), ModelError> {
        let state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let kind = get(spec, "kind").as_str().unwrap_or("").to_string();
        if kind == "soundcard" {
            let selected = if !get(spec, "device").is_null() {
                get(spec, "device").clone()
            } else {
                get(spec, "ref").clone()
            };
            if let Some(sel) = selected.as_object() {
                let sel_id = sel.get("id").and_then(|v| v.as_str());
                let sel_uid = sel.get("uid").and_then(|v| v.as_str());
                let cards = state.physical["cards"].as_array().cloned().unwrap_or_default();
                let card = cards.iter().find(|c| {
                    let cid = c.get("id").and_then(|v| v.as_str());
                    let cuid = c.get("uid").and_then(|v| v.as_str());
                    cid.is_some() && cid == sel_id
                        || (sel_uid.is_some() && cuid == sel_uid)
                });
                if let Some(card) = card {
                    spec.insert("device".into(), card.clone());
                }
            }
        }
        if kind == "application" && get(spec, "pid").is_null() {
            let name = get(spec, "app")
                .as_str()
                .map(|v| v.to_string())
                .or_else(|| get(spec, "name").as_str().map(|v| v.to_string()))
                .or_else(|| {
                    get(spec, "ref")
                        .get("name")
                        .and_then(|v| v.as_str())
                        .map(|v| v.to_string())
                });
            let path = get(spec, "executablePath")
                .as_str()
                .map(|v| v.to_string())
                .or_else(|| {
                    get(spec, "ref")
                        .get("executablePath")
                        .and_then(|v| v.as_str())
                        .map(|v| v.to_string())
                });
            let apps = state.apps.as_array().cloned().unwrap_or_default();
            let matches: Vec<&Value> = apps
                .iter()
                .filter(|a| match &path {
                    Some(p) => a["executablePath"]
                        .as_str()
                        .map(|x| x.eq_ignore_ascii_case(p))
                        .unwrap_or(false),
                    None => a["name"].as_str() == name.as_deref(),
                })
                .collect();
            if matches.len() > 1 {
                return Err(ModelError(
                    "同名应用有多个进程，请先关闭多余实例后重新选择".into(),
                ));
            }
            if let Some(m) = matches.first() {
                for key in ["platform", "pid", "executablePath", "processCreatedAt"] {
                    if let Some(v) = m.get(key) {
                        spec.insert(key.into(), v.clone());
                    }
                }
            }
        }
        Ok(())
    }

    /// 录音文件校验：仅允许 {home}/recordings 下的 .wav。
    pub fn own_recording(&self, file: &str) -> Result<PathBuf, ModelError> {
        let full = std::path::absolute(file).map_err(|_| ModelError("recording file not found".into()))?;
        let parent = full.parent().map(|p| p.to_path_buf());
        let same = match parent {
            Some(p) => {
                #[cfg(windows)]
                {
                    p.to_string_lossy().to_lowercase()
                        == self.recordings_dir.to_string_lossy().to_lowercase()
                }
                #[cfg(not(windows))]
                {
                    p == self.recordings_dir
                }
            }
            None => false,
        };
        if !same
            || full.extension().map(|e| e != "wav").unwrap_or(true)
            || !full.is_file()
        {
            return Err(ModelError("recording file must be an existing .wav inside the recordings directory".into())); // 400:参数错误(路径非法或已过期),与 macOS 两段校验同为 400(arch-unify D3)
        }
        if std::fs::symlink_metadata(&full)
            .map(|m| m.file_type().is_symlink())
            .unwrap_or(false)
        {
            return Err(ModelError("recording symlinks are not allowed".into()));
        }
        Ok(full)
    }

    /// 列出录音目录中的 wav（新→旧，≤100）。
    pub fn files(&self) -> Value {
        let mut entries: Vec<(std::time::SystemTime, PathBuf, u64)> = vec![];
        if let Ok(dir) = std::fs::read_dir(&self.recordings_dir) {
            for entry in dir.flatten() {
                let path = entry.path();
                if path.extension().map(|e| e == "wav").unwrap_or(false) {
                    if let Ok(meta) = entry.metadata() {
                        let mtime = meta
                            .modified()
                            .unwrap_or(std::time::UNIX_EPOCH);
                        entries.push((mtime, path, meta.len()));
                    }
                }
            }
        }
        entries.sort_by(|a, b| b.0.cmp(&a.0));
        Value::Array(
            entries
                .into_iter()
                .take(100)
                .map(|(mtime, path, size)| {
                    let ms = mtime
                        .duration_since(std::time::UNIX_EPOCH)
                        .map(|d| d.as_millis() as i64)
                        .unwrap_or(0);
                    json!({
                        "file": path.to_string_lossy(),
                        "name": path.file_name().map(|n| n.to_string_lossy()).unwrap_or_default(),
                        "size": size,
                        "mtime": ms
                    })
                })
                .collect(),
        )
    }
}

// ---- 监督任务 ----

struct ChildIo {
    child: Child,
    stdin: ChildStdin,
    stdout: TokioBufReader<ChildStdout>,
}

pub struct Supervisor {
    routing: Arc<RoutingEngine>,
    hub: Arc<EventHub>,
    logger: Arc<Logger>,
    shared: Arc<Mutex<SharedState>>,
    exe: PathBuf,
    home: PathBuf,
    child: Option<ChildIo>,
    request_id: i64,
    applied_key: Option<String>,
    applied_profile: Option<Value>,
    graph_error: Option<String>,
    graph_dirty: bool,
    next_discover: Instant,
    last_physical: String,
    last_apps: String,
    last_hardware: String,
    last_errors: String,
    last_recordings: String,
    stopping: bool,
}

pub fn start(
    routing: Arc<RoutingEngine>,
    hub: Arc<EventHub>,
    logger: Arc<Logger>,
    home: PathBuf,
    exe: Option<PathBuf>,
    graph_notify: Arc<Notify>,
) -> Arc<NativeCore> {
    let (tx, rx) = mpsc::unbounded_channel();
    let recordings_dir = home.join("recordings");
    let _ = std::fs::create_dir_all(&recordings_dir);
    let available = exe
        .as_ref()
        .map(|p| p.is_file())
        .unwrap_or(false);
    let shared = Arc::new(Mutex::new(SharedState::default()));
    let core = Arc::new(NativeCore {
        tx,
        state: shared.clone(),
        recordings_dir,
        available,
    });
    let supervisor = Supervisor {
        routing,
        hub,
        logger,
        shared,
        exe: exe.unwrap_or_else(|| PathBuf::from("")),
        home,
        child: None,
        request_id: 0,
        applied_key: None,
        applied_profile: None,
        graph_error: None,
        graph_dirty: true,
        next_discover: Instant::now(),
        last_physical: String::new(),
        last_apps: String::new(),
        last_hardware: String::new(),
        last_errors: String::new(),
        last_recordings: String::new(),
        stopping: false,
    };
    if available {
        tokio::spawn(supervisor.run(rx, graph_notify));
    }
    core
}

impl Supervisor {
    async fn run(
        mut self,
        mut rx: mpsc::UnboundedReceiver<Req>,
        notify: Arc<Notify>,
    ) {
        let mut ticker = tokio::time::interval(Duration::from_secs(1));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let _ = ticker.tick().await; // 第一次立即触发，跳过
        loop {
            if self.stopping {
                break;
            }
            if !self.ensure_running().await {
                tokio::time::sleep(Duration::from_secs(2)).await;
                continue;
            }
            let mut failure: Option<String> = None;
            tokio::select! {
                req = rx.recv() => {
                    match req {
                        None => { self.stopping = true; }
                        Some(r) => self.handle_request(r).await,
                    }
                }
                _ = ticker.tick() => {
                    if let Err(e) = self.poll().await {
                        failure = Some(e.message());
                    }
                    if Instant::now() >= self.next_discover {
                        if let Err(e) = self.discover().await {
                            failure = failure.or(Some(e.message()));
                        } else {
                            self.next_discover = Instant::now() + Duration::from_secs(5);
                        }
                    }
                }
                _ = notify.notified() => { self.graph_dirty = true; }
            }
            if self.stopping {
                break;
            }
            if self.graph_dirty {
                self.graph_dirty = false;
                if let Err(e) = self.synchronize().await {
                    failure = failure.or(Some(e.message()));
                }
            }
            if let Some(e) = failure {
                self.log(&format!("Audio core unavailable: {}", e));
                {
                    let mut state = self.shared.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                    state.hardware = json!({"started": false, "ready": false, "error": e});
                    state.native_state = json!({});
                }
                self.publish_hardware();
                self.hub.publish("recordings", &json!([]));
                self.kill().await;
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
        }
        self.kill().await;
    }

    async fn ensure_running(&mut self) -> bool {
        let alive = match &mut self.child {
            Some(c) => match c.child.try_wait() {
                Ok(Some(_)) => false,
                Ok(None) => true,
                Err(_) => false,
            },
            None => false,
        };
        if alive {
            return true;
        }
        if let Err(e) = self.launch().await {
            self.log(&format!("Audio core unavailable: {}", e));
            {
                let mut state = self.shared.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                state.hardware = json!({"started": false, "ready": false, "error": e.clone()});
            }
            self.publish_hardware();
            return false;
        }
        // 首次上线：发现 + 全量图 + 轮询。
        if let Err(e) = self.discover().await {
            self.log(&format!("Audio core unavailable: {}", e.message()));
            return false;
        }
        if let Err(e) = self.synchronize().await {
            self.log(&format!("Audio core unavailable: {}", e.message()));
            return false;
        }
        if let Err(e) = self.poll().await {
            self.log(&format!("Audio core unavailable: {}", e.message()));
            return false;
        }
        self.next_discover = Instant::now() + Duration::from_secs(5);
        true
    }

    async fn handle_request(&mut self, r: Req) {
        let result: Result<Value, String> = async {
            match r.kind {
                ReqKind::Shutdown => {
                    let out = self.call("core.shutdown", json!({})).await;
                    self.stopping = true;
                    return out.map_err(|e| e.message());
                }
                ReqKind::Device => {
                    let v = self
                        .call(&r.method, r.params.clone())
                        .await
                        .map_err(|e| e.message())?;
                    self.discover().await.map_err(|e| e.message())?;
                    Ok(v)
                }
                ReqKind::RecordStart => {
                    self.synchronize().await.map_err(|e| e.message())?;
                    if let Some(g) = &self.graph_error {
                        return Err(g.clone());
                    }
                    let node = r
                        .params
                        .get("nodeId")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let file = self.home.join("recordings").join(format!(
                        "sonicanvas-{}-{}.wav",
                        stamp_now(),
                        rand_hex(4)
                    ));
                    let v = self
                        .call(
                            "record.start",
                            json!({"nodeId": node, "file": file.to_string_lossy()}),
                        )
                        .await
                        .map_err(|e| e.message())?;
                    let _ = self.poll().await;
                    Ok(v)
                }
                ReqKind::RecordStop => {
                    let v = self
                        .call(&r.method, r.params.clone())
                        .await
                        .map_err(|e| e.message())?;
                    let _ = self.poll().await;
                    Ok(v)
                }
                ReqKind::Call => {
                    self.synchronize().await.map_err(|e| e.message())?;
                    self.call(&r.method, r.params.clone())
                        .await
                        .map_err(|e| e.message())
                }
            }
        }
        .await;
        let _ = r.reply.send(result);
    }

    async fn launch(&mut self) -> Result<(), String> {
        self.kill().await;
        let mut cmd = Command::new(&self.exe);
        cmd.arg("core")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        #[cfg(windows)]
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW（tokio Command 内建）
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("could not start Windows audio core: {}", e))?;
        // 孤儿根治：把核心挂进 KILL_ON_JOB_CLOSE 的 Job Object。守护进程无论
        // 优雅退出还是被强杀（TerminateProcess 不走任何回调，管道 EOF 也
        // 不可靠 —— 实测强杀后核心残留并占住录音 WAV），内核都会在 Job
        // 句柄关闭时连带终结核心。句柄故意泄漏至进程退出。
        #[cfg(windows)]
        {
            use windows_sys::Win32::System::JobObjects::{
                AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
                JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            };
            unsafe {
                let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if job != std::ptr::null_mut() {
                    let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                    let ok = windows_sys::Win32::System::JobObjects::SetInformationJobObject(
                        job,
                        JobObjectExtendedLimitInformation,
                        &info as *const _ as *const core::ffi::c_void,
                        std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                    );
                    let assigned = child
                        .raw_handle()
                        .map(|h| AssignProcessToJobObject(job, h as _) != 0)
                        .unwrap_or(false);
                    if ok == 0 || !assigned {
                        // Job 失败不阻断启动：优雅关闭路径仍会显式 kill。
                        eprintln!(
                            "job-object setup failed: set={} assign={} err={}",
                            ok,
                            assigned,
                            windows_sys::Win32::Foundation::GetLastError()
                        );
                        windows_sys::Win32::Foundation::CloseHandle(job as _);
                    }
                }
            }
        }
        let pid = child.id();
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let (stdin, stdout) = match (stdin, stdout) {
            (Some(i), Some(o)) => (i, o),
            _ => return Err("audio core pipes unavailable".into()),
        };
        if let Some(stderr) = stderr {
            let shared = self.shared.clone();
            tokio::spawn(async move {
                use tokio::io::AsyncReadExt;
                let mut reader = stderr;
                let mut buf = Vec::new();
                let mut chunk = [0u8; 4096];
                loop {
                    match reader.read(&mut chunk).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            buf.extend_from_slice(&chunk[..n]);
                            if buf.len() > 8192 {
                                buf.drain(..buf.len() - 8192);
                            }
                            if let Ok(mut state) = shared.lock() {
                                state.stderr = String::from_utf8_lossy(&buf).to_string();
                            }
                        }
                    }
                }
            });
        }
        self.child = Some(ChildIo {
            child,
            stdin,
            stdout: TokioBufReader::new(stdout),
        });
        self.request_id = 0;
        {
            let mut state = self.shared.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            state.child_pid = pid;
        }
        let greeting = self
            .call("core.hello", json!({}))
            .await
            .map_err(|e| e.message())?;
        if rounded(&greeting["protocol"]) != Some(1) {
            return Err("unsupported native protocol version".into());
        }
        {
            let mut state = self.shared.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            state.hello = greeting.clone();
        }
        self.log(&format!(
            "Native audio core started: {}",
            greeting["name"].as_str().unwrap_or("")
        ));
        Ok(())
    }

    async fn kill(&mut self) {
        if let Some(mut c) = self.child.take() {
            let _ = c.child.start_kill();
            // 等待进程真正终结并释放文件句柄（录音 WAV 锁）：start_kill 是
            // 异步终止，立即返回会让句柄清理滞后于调用方（如临时目录删除）。
            let _ = tokio::time::timeout(Duration::from_secs(2), c.child.wait()).await;
        }
        self.applied_key = None;
        self.applied_profile = None;
        let mut state = self.shared.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        state.child_pid = None;
    }

    async fn call(&mut self, method: &str, params: Value) -> Result<Value, CallError> {
        let io = match &mut self.child {
            Some(c) => c,
            None => return Err(CallError::Io("Windows audio core is offline".into())),
        };
        self.request_id += 1;
        let id = self.request_id;
        let request = json!({"id": id, "method": method, "params": params});
        let line = serde_json::to_string(&request)
            .map_err(|e| CallError::Io(format!("request encode failed: {}", e)))?;
        let work = async {
            io.stdin
                .write_all(line.as_bytes())
                .await
                .map_err(|e| CallError::Io(format!("audio core write failed: {}", e)))?;
            io.stdin
                .write_all(b"\n")
                .await
                .map_err(|e| CallError::Io(format!("audio core write failed: {}", e)))?;
            io.stdin
                .flush()
                .await
                .map_err(|e| CallError::Io(format!("audio core write failed: {}", e)))?;
            let mut response = String::new();
            let n = io
                .stdout
                .read_line(&mut response)
                .await
                .map_err(|e| CallError::Io(format!("audio core read failed: {}", e)))?;
            if n == 0 {
                return Err(CallError::Io("audio core closed its output".into()));
            }
            if response.len() > 16 * 1024 * 1024 {
                return Err(CallError::Io("audio core response is too large".into()));
            }
            let reply: Value = serde_json::from_str(&response)
                .map_err(|e| CallError::Io(format!("audio core reply parse failed: {}", e)))?;
            if reply["id"].as_i64() != Some(id) {
                return Err(CallError::Io("audio core response id mismatch".into()));
            }
            if let Some(error) = reply.get("error") {
                let message = error
                    .get("message")
                    .and_then(|v| v.as_str())
                    .unwrap_or("native audio command failed");
                return Err(CallError::Model(message.to_string()));
            }
            Ok(reply.get("result").cloned().unwrap_or(json!({})))
        };
        match tokio::time::timeout(Duration::from_secs(30), work).await {
            Ok(result) => result,
            Err(_) => {
                self.kill().await;
                Err(CallError::Io(
                    "audio core command timed out; core was restarted to avoid stale replies"
                        .into(),
                ))
            }
        }
    }

    async fn synchronize(&mut self) -> Result<(), CallError> {
        let physical = self.shared.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).physical.clone();
        let desired = self
            .routing
            .active_profile()
            .map(|p| bind_graph(p, &physical));
        let key = desired
            .as_ref()
            .map(|v| v.to_string())
            .unwrap_or_else(|| "null".into());
        if self.applied_key.as_deref() == Some(key.as_str()) {
            return Ok(());
        }
        match self.call("graph.set", json!({"profile": desired})).await {
            Ok(_) => {
                self.applied_profile = desired;
                self.graph_error = None;
            }
            Err(CallError::Model(message)) => {
                // 不支持的图不能让旧 profile 继续发声。
                let _ = self.call("graph.set", json!({"profile": null})).await;
                self.applied_profile = None;
                self.graph_error = Some(message.clone());
                self.log(&format!("Audio graph stopped: {}", message));
            }
            Err(e) => return Err(e),
        }
        self.applied_key = Some(key);
        Ok(())
    }

    async fn discover(&mut self) -> Result<(), CallError> {
        let devices = self.call("core.devices", json!({})).await?;
        let processes = self.call("core.processes", json!({})).await?;
        let device_key = devices.to_string();
        let app_key = processes.to_string();
        let (augmented, ext_cards, ext_cables) = synthesize_external(&devices);
        {
            let mut state = self.shared.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            state.physical = augmented;
            state.external_cards = ext_cards;
            state.external_cables = ext_cables;
            state.apps = processes.clone();
        }
        let physical_snapshot = self.shared.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).physical.clone();
        if let Err(e) = self.routing.reconcile_activity(&physical_snapshot, &processes) {
            self.log(&format!("AutoLife reconcile failed: {}", e.0));
        }
        if device_key != self.last_physical {
            self.last_physical = device_key;
            self.hub.publish("ambient", &json!({"kind": "devices"}));
        }
        if app_key != self.last_apps {
            self.last_apps = app_key;
            self.hub.publish("apps", &processes);
        }
        Ok(())
    }

    async fn poll(&mut self) -> Result<(), CallError> {
        let status = self.call("core.status", json!({})).await?;
        let errors = status
            .get("sourceErrors")
            .cloned()
            .unwrap_or_else(|| json!({}));
        // 应用会话回归的快速重绑：等待态的应用节点一旦在发现列表里出现
        // 同可执行路径的唯一会话，立即强制图重同步（核按路径重绑），
        // 不再等模型变更或周期重试。
        if errors.as_object().map(|m| !m.is_empty()).unwrap_or(false) {
            let mut waiting: Vec<String> = Vec::new();
            if let Some(active) = self.routing.active_profile() {
                if let Some(nodes) = active["nodes"].as_array() {
                    for n in nodes {
                        if n["kind"].as_str() != Some("application") {
                            continue;
                        }
                        let Some(nid) = n["id"].as_str() else { continue };
                        let Some(err) = errors.get(nid).and_then(|v| v.as_str()) else {
                            continue;
                        };
                        if err.contains("waiting") || err.contains("no accessible audio session") {
                            if let Some(path) = n["ref"]["executablePath"].as_str() {
                                if !path.is_empty() {
                                    waiting.push(path.to_string());
                                }
                            }
                        }
                    }
                }
            }
            if !waiting.is_empty() {
                let apps = self
                    .shared
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .apps
                    .clone();
                let available: Vec<&str> = apps
                    .as_array()
                    .map(|a| a.iter().filter_map(|x| x["executablePath"].as_str()).collect())
                    .unwrap_or_default();
                let rebound = waiting.iter().any(|path| {
                    // 与核 resolve_process 一致：同路径唯一候选才可自动重绑
                    available.iter().filter(|p| p.eq_ignore_ascii_case(path)).count() == 1
                });
                if rebound {
                    self.applied_key = None;
                    self.synchronize().await?;
                }
            }
        }
        // 播放器自然结束后自动关停。
        if let Some(streams) = status.get("streams").and_then(|v| v.as_object()) {
            if let Some(active) = self.routing.active_profile() {
                let pid = active["id"].as_str().unwrap_or("").to_string();
                for (node_id, stream) in streams {
                    if getv(getv(stream, "capture"), "finished").as_bool() == Some(true) {
                        let matched = active["nodes"].as_array().map(|nodes| {
                            nodes.iter().any(|n| {
                                n["id"].as_str() == Some(node_id.as_str())
                                    && n["kind"].as_str() == Some("player")
                                    && n["params"]["on"].as_bool() == Some(true)
                            })
                        }).unwrap_or(false);
                        if matched {
                            let _ = self
                                .routing
                                .update_node(&pid, node_id, &json!({"on": false}).as_object().unwrap());
                        }
                    }
                }
            }
        }
        let (protocol, platform, pid, separator) = {
            let state = self.shared.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            (
                state.hello.get("protocol").cloned().unwrap_or(Value::Null),
                state.hello.get("platform").cloned().unwrap_or(Value::Null),
                state.child_pid,
                state.hello.get("separator").cloned().unwrap_or(Value::Null),
            )
        };
        let mut hw = json!({
            "available": true,
            "version": protocol,
            "started": true,
            "ready": true,
            "platform": platform,
            "active": status["active"].clone(),
            "error": self.graph_error.clone().map(Value::String).unwrap_or(Value::Null),
            "sourceErrors": errors.clone(),
            "processId": pid,
            "rate": 48,
            "lateQuanta": status["lateQuanta"].clone()
        });
        if !separator.is_null() {
            hw.as_object_mut()
                .unwrap()
                .insert("separator".into(), separator);
        }
        let ambient = match self.call("core.ambient", json!({})).await {
            Ok(v) => v,
            Err(CallError::Model(_)) => json!({}),
            Err(e) => return Err(e),
        };
        let mut levels = status
            .get("levels")
            .cloned()
            .unwrap_or_else(|| json!({}));
        if !levels.is_object() {
            levels = json!({});
        }
        {
            let lo = levels.as_object_mut().unwrap();
            lo.insert("__ambient".into(), ambient.clone());
        }
        for profile in self.routing.snapshot()["profiles"].as_array().cloned().unwrap_or_default()
        {
            let pid = profile["id"].as_str().unwrap_or("").to_string();
            let lo = levels.as_object_mut().unwrap();
            lo.entry(pid)
                .or_insert_with(|| json!({"nodes": {}}));
        }
        {
            let mut state = self.shared.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            state.native_state = status.clone();
            state.ambient = ambient;
            state.hardware = hw.clone();
        }
        self.hub.publish("levels", &levels);
        let hw_key = hw.to_string();
        if hw_key != self.last_hardware {
            self.last_hardware = hw_key;
            self.hub.publish("hardware", &hw);
        }
        let encoded_errors = errors.to_string();
        if encoded_errors != self.last_errors {
            self.last_errors = encoded_errors;
            if let Some(map) = errors.as_object() {
                for (node_id, error) in map {
                    self.hub
                        .publish("source-error", &json!({"nodeId": node_id, "message": error}));
                    self.log(&format!("{}: {}", node_id, error.as_str().unwrap_or("")));
                }
            }
        }
        let records: Vec<String> = status["recordings"]
            .as_array()
            .map(|a| {
                a.iter()
                    .map(|r| {
                        format!(
                            "{}:{}:{}",
                            r["nodeId"].as_str().unwrap_or(""),
                            r["file"].as_str().unwrap_or(""),
                            r["error"].as_str().unwrap_or("")
                        )
                    })
                    .collect()
            })
            .unwrap_or_default();
        let records_key = records.join("|");
        if records_key != self.last_recordings {
            self.last_recordings = records_key;
            self.hub.publish(
                "recordings",
                &status.get("recordings").cloned().unwrap_or(json!([])),
            );
        }
        Ok(())
    }

    fn log(&self, message: &str) {
        let item = json!({
            "time": now_ms(),
            "at": now_ms(),
            "level": "info",
            "message": message,
            "msg": message
        });
        {
            let mut state = self.shared.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            state.logs.push_back(item.clone());
            while state.logs.len() > 80 {
                state.logs.pop_front();
            }
        }
        self.hub.publish("event-log", &item);
        self.logger.info(message);
    }

    fn publish_hardware(&self) {
        let mut state = self.shared.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut hw = state.hardware.clone();
        let obj = hw.as_object_mut().unwrap();
        obj.insert("available".into(), Value::Bool(true));
        obj.insert(
            "version".into(),
            state.hello.get("protocol").cloned().unwrap_or(Value::Null),
        );
        self.hub.publish("hardware", &hw);
    }
}

/// 激活 profile → 核图：按物理端点覆写声道数、携带端点身份。
fn bind_graph(mut profile: Value, physical: &Value) -> Value {
    let empty: Vec<Value> = vec![];
    let inputs = physical["inputs"].as_array().cloned().unwrap_or(empty.clone());
    let outputs = physical["outputs"].as_array().cloned().unwrap_or(empty);
    let cards = physical["cards"].as_array().cloned().unwrap_or_default();
    if let Some(nodes) = profile
        .get_mut("nodes")
        .and_then(|v| v.as_array_mut())
    {
        for n in nodes.iter_mut() {
            let no = match n.as_object_mut() {
                Some(o) => o,
                None => continue,
            };
            no.remove("replacementBackup");
            let kind = no.get("kind").and_then(|v| v.as_str()).unwrap_or("").to_string();
            if kind == "soundcard" {
                let uid = no["ref"]["uid"].as_str().map(|s| s.to_string());
                let rid = no["ref"]["id"].as_str().map(|s| s.to_string());
                let card = cards.iter().find(|c| {
                    let cuid = c.get("uid").and_then(|v| v.as_str());
                    let cid = c.get("id").and_then(|v| v.as_str());
                    cuid.is_some() && cuid == uid.as_deref() || cid.is_some() && cid == rid.as_deref()
                });
                if let Some(card) = card {
                    let channels = card.get("channels").cloned().unwrap_or(json!(2));
                    no.insert("channels".into(), channels.clone());
                    no.insert("inChannels".into(), channels);
                    if let Some(reference) = no.get_mut("ref").and_then(|v| v.as_object_mut()) {
                        for key in ["renderEndpointId", "captureEndpointId", "platform"] {
                            if let Some(v) = card.get(key) {
                                reference.insert(key.into(), v.clone());
                            }
                        }
                    }
                }
            }
            if kind == "input" || kind == "device" {
                let rid = no["ref"]["id"].as_str().map(|s| s.to_string());
                let list = if kind == "input" { &inputs } else { &outputs };
                let device = list
                    .iter()
                    .find(|d| d.get("id").and_then(|v| v.as_str()) == rid.as_deref());
                if let Some(device) = device {
                    let channels = device.get("channels").cloned().unwrap_or(json!(2));
                    no.insert("channels".into(), channels.clone());
                    if kind == "device" {
                        no.insert("inChannels".into(), channels);
                    }
                }
            }
        }
    }
    profile
}

// ---- 外部线材（VB-CABLE / Voicemeeter）合成 ----

fn external_name(name: &str) -> bool {
    let lower = name.to_lowercase();
    ["vb-cable", "virtual cable", "voicemeeter", "virtual audio", "virtualsound"]
        .iter()
        .any(|p| lower.contains(p))
}

/// 线材端点显示名：去掉方向词（input/output/in/out），保留通道数变体（如 "16ch"）。
fn cable_pretty(name: &str) -> String {
    let kept: Vec<&str> = name
        .split_whitespace()
        .filter(|w| {
            let l = w.trim_matches(|c: char| !c.is_alphanumeric()).to_lowercase();
            !matches!(l.as_str(), "input" | "output" | "in" | "out")
        })
        .collect();
    let joined = kept.join(" ");
    if joined.is_empty() { name.to_string() } else { joined }
}

/// 配对键：去掉方向词与 "Nch" 通道词后归一化 —— 同一根线材的播放/采集两端相等。
fn cable_pair_key(name: &str) -> String {
    cable_pretty(&name.to_lowercase())
        .split_whitespace()
        .filter(|w| !(w.len() > 2 && w.ends_with("ch") && w[..w.len()-2].chars().all(|c| c.is_ascii_digit())))
        .collect::<Vec<_>>()
        .join(" ")
}

/// 从核 core.devices 合成外部线材卡，并把线缆两端统一标记为虚拟设备：
/// 返回 (增强后的 devices，物理设备三列表中的线缆端点已带 virtual/external/cardUid，
/// 物理设备与虚拟设备不再重复出现), ext 卡数组, ext 线数组。
pub fn synthesize_external(devices: &Value) -> (Value, Value, Value) {
    let outputs = devices["outputs"].as_array().cloned().unwrap_or_default();
    let inputs = devices["inputs"].as_array().cloned().unwrap_or_default();
    let existing_cards = devices["cards"].as_array().cloned().unwrap_or_default();
    let mut cards: Vec<Value> = vec![];
    let mut cables: Vec<Value> = vec![];
    // (render id, capture id, uid)：两端标记用。
    let mut owned: Vec<(String, String, String)> = vec![];
    for r in &outputs {
        let r_name = r["name"].as_str().unwrap_or("");
        if !external_name(r_name) {
            continue;
        }
        let r_id = r["id"].as_str().unwrap_or("");
        let r_key = cable_pair_key(r_name);
        let r_ch = rounded(&r["channels"]).unwrap_or(2);
        let c = inputs.iter().find(|c| {
            let c_name = c["name"].as_str().unwrap_or("");
            external_name(c_name)
                && cable_pair_key(c_name) == r_key
                && rounded(&c["channels"]).unwrap_or(2) == r_ch
        });
        let c = match c {
            Some(c) => c,
            None => continue,
        };
        let c_id = c["id"].as_str().unwrap_or("");
        let already = existing_cards.iter().any(|card| {
            card.get("renderEndpointId").and_then(|v| v.as_str()) == Some(r_id)
                || card.get("captureEndpointId").and_then(|v| v.as_str()) == Some(c_id)
        });
        if already {
            continue;
        }
        let uid = format!("ext:{}", r_id);
        let card = json!({
            "uid": uid,
            "id": uid.clone(),
            "instanceId": uid.clone(),
            "name": cable_pretty(r_name),
            "channels": r_ch,
            "rate": 48000,
            "virtual": true,
            "external": true,
            "renderEndpointId": r_id,
            "captureEndpointId": c_id,
            "hwId": r_id,
            "captureHwId": c_id,
            "default": false,
            "defaultInput": false,
            "canSetDefault": false,
            "platform": "windows"
        });
        cards.push(card);
        cables.push(json!({
            "name": cable_pretty(r_name),
            "channels": r_ch,
            "renderEndpointId": r_id,
            "captureEndpointId": c_id
        }));
        owned.push((r_id.to_string(), c_id.to_string(), uid));
    }
    let mut augmented = devices.clone();
    {
        let all_cards = augmented
            .as_object_mut()
            .unwrap()
            .entry("cards".to_string())
            .or_insert(Value::Array(vec![]));
        if let Some(arr) = all_cards.as_array_mut() {
            for c in &cards {
                arr.push(c.clone());
            }
        }
        // 统一为虚拟设备：线缆端点（含未能配对的残端）不再以物理设备身份出现。
        for list in ["inputs", "outputs"] {
            if let Some(arr) = augmented.get_mut(list).and_then(|v| v.as_array_mut()) {
                for d in arr.iter_mut() {
                    let name = d["name"].as_str().unwrap_or("").to_string();
                    if !external_name(&name) {
                        continue;
                    }
                    let id = d["id"].as_str().unwrap_or("").to_string();
                    let obj = d.as_object_mut().unwrap();
                    obj.insert("virtual".into(), Value::Bool(true));
                    obj.insert("external".into(), Value::Bool(true));
                    if let Some((_, _, uid)) = owned.iter().find(|(r, c, _)| r == &id || c == &id) {
                        obj.insert("cardUid".into(), Value::String(uid.clone()));
                    }
                }
            }
        }
    }
    (
        augmented,
        Value::Array(cards),
        Value::Array(cables),
    )
}

