// SPDX-License-Identifier: MIT
// 产品模型：节点工厂 / 连线校验 / 端口计算。移植自 windows/control/Model.cs。
use crate::j::*;
use serde_json::{json, Value};
use std::collections::{HashSet, VecDeque};

#[derive(Debug)]
pub struct ModelError(pub String);

impl std::fmt::Display for ModelError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.0)
    }
}

pub fn err<T>(msg: impl Into<String>) -> Result<T, ModelError> {
    Err(ModelError(msg.into()))
}

pub const VERSION: i64 = 4;
pub const SOURCES: &[&str] = &["input", "application", "system", "tone", "midi", "player", "seq"];
pub const PROCESSORS: &[&str] = &["mixer", "filter", "recorder", "plugin", "block", "separator"];
pub const OUTPUTS: &[&str] = &["device", "midiout"];
pub const KINDS: &[&str] = &[
    "input", "application", "system", "tone", "midi", "player", "seq", "mixer", "filter",
    "recorder", "plugin", "block", "separator", "device", "midiout", "soundcard",
];
pub const FORMATS: &[&str] = &["clap", "au", "lv2", "vst3"];
pub const FILTERS: &[&str] = &["gain", "lowpass", "highpass"];
pub const SEPARATOR_PRESETS: &[&str] = &[
    "balanced",
    "lowlat",
    "eco",
    "saver",
    "quality",
    "b-balanced",
    "b-quality",
    "b-hiq",
    "scnet",
];
pub const INNER_KINDS: &[&str] = &["mixer", "filter", "plugin", "tone", "player", "seq"];

pub fn label(kind: &str) -> &'static str {
    match kind {
        "input" => "输入设备",
        "application" => "应用程序",
        "system" => "系统音频",
        "tone" => "信号发生器",
        "midi" => "MIDI 设备",
        "player" => "播放器",
        "seq" => "音序器",
        "midiout" => "MIDI 输出",
        "mixer" => "混音器",
        "filter" => "滤波器",
        "recorder" => "录音机",
        "plugin" => "音频插件",
        "block" => "Block",
        "separator" => "分离器",
        "device" => "输出设备",
        "soundcard" => "声卡",
        _ => "",
    }
}

pub fn kind_of(n: &Value) -> &str {
    n.get("kind").and_then(|v| v.as_str()).unwrap_or("")
}

pub fn type_of(n: &Value) -> &str {
    n.get("type").and_then(|v| v.as_str()).unwrap_or("")
}

pub fn channels_value(v: &Value, fallback: i64, field: &str, low: i64) -> Result<i64, ModelError> {
    let count = if v.is_null() {
        fallback
    } else {
        rounded(v).unwrap_or(-1)
    };
    if !(low..=64).contains(&count) {
        return err(format!("{} must be an integer between {} and 64", field, low));
    }
    Ok(count)
}

pub fn profile(name: Option<&str>, autolife: bool) -> Result<Obj, ModelError> {
    let name = name.unwrap_or("").trim().to_string();
    if name.is_empty() {
        return err("profile name is required");
    }
    let mut p = obj(&[
        ("id", Value::String(id("prf"))),
        ("name", Value::String(name)),
        ("nodes", Value::Array(vec![])),
        ("edges", Value::Array(vec![])),
        ("createdAt", json!(now_ms())),
        ("updatedAt", json!(now_ms())),
    ]);
    if autolife {
        p.insert("autolife".into(), Value::Bool(true));
    }
    Ok(p)
}

fn obj(fields: &[(&str, Value)]) -> Obj {
    let mut m = Obj::new();
    for (k, v) in fields {
        m.insert((*k).to_string(), v.clone());
    }
    m
}

pub fn file_name(path: Option<&str>) -> Option<String> {
    path.map(|p| {
        p.replace('\\', "/")
            .rsplit('/')
            .next()
            .unwrap_or("")
            .to_string()
    })
}

pub fn steps(raw: Option<&Vec<Value>>) -> Vec<Value> {
    (0..16)
        .map(|i| {
            let s = raw
                .and_then(|arr| arr.get(i))
                .and_then(|v| v.as_object());
            let on = s.map(|s| flag(get(s, "on"))).unwrap_or(false);
            let note = s
                .and_then(|s| rounded(get(s, "note")))
                .unwrap_or(60)
                .clamp(0, 127);
            json!({"on": on, "note": note})
        })
        .collect()
}

pub fn node(s: &Obj) -> Result<Obj, ModelError> {
    let k = get(s, "kind").as_str().unwrap_or("").to_string();
    if !KINDS.contains(&k.as_str()) {
        return err(format!("node kind must be one of {}", KINDS.join(", ")));
    }
    let type_ = if SOURCES.contains(&k.as_str()) {
        "source"
    } else if PROCESSORS.contains(&k.as_str()) {
        "processor"
    } else if OUTPUTS.contains(&k.as_str()) {
        "output"
    } else {
        "soundcard"
    };
    // plugin 绑定：spec.plugin 优先（truthy），否则 spec.ref
    let plugin_source = if truthy(get(s, "plugin")) {
        s.get("plugin").cloned()
    } else {
        s.get("ref").cloned()
    };
    let mut plugin = plugin_source.and_then(|v| v.as_object().cloned());
    let mut format: Option<String> = None;
    if k == "plugin" {
        let fmt = plugin
            .as_ref()
            .and_then(|p| p.get("format"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        match &fmt {
            Some(f) if FORMATS.contains(&f.as_str()) => {}
            _ => {
                return err(format!(
                    "plugin node requires format ∈ {}",
                    FORMATS.join("/")
                ))
            }
        }
        let p = plugin.as_mut().unwrap();
        if let Some(pid) = p.get("pluginId").and_then(|v| v.as_str()) {
            p.insert("id".into(), Value::String(pid.to_string()));
        }
        let fmt = fmt.unwrap();
        if !truthy(p.get("id").unwrap_or(&Value::Null)) {
            return err(if fmt == "au" {
                "plugin node requires plugin {id}"
            } else {
                "plugin node requires plugin {path, id}"
            });
        }
        if fmt != "au" && !truthy(p.get("path").unwrap_or(&Value::Null)) {
            return err("plugin node requires plugin {path, id}");
        }
        format = Some(fmt);
    }
    let mut block: Option<Obj> = None;
    if k == "block" {
        let b = match s.get("block").and_then(|v| v.as_object()).cloned() {
            Some(b) => b,
            None => {
                return err("block node requires an embedded definition {name, nodes, edges, inputs, outputs}")
            }
        };
        let valid = ["nodes", "edges", "inputs", "outputs"]
            .iter()
            .all(|f| b.get(*f).map(|v| v.is_array()).unwrap_or(false));
        if !valid {
            return err("block node requires an embedded definition {name, nodes, edges, inputs, outputs}");
        }
        for n in b["nodes"].as_array().unwrap() {
            let nk = n.get("kind").and_then(|v| v.as_str()).unwrap_or("");
            if !INNER_KINDS.contains(&nk) {
                return err(format!(
                    "Block 内不允许 {} 节点（仅 {}）",
                    nk,
                    INNER_KINDS.join("/")
                ));
            }
        }
        block = Some(b);
    }
    let channels: i64 = if k == "mixer" {
        if !get(s, "channels").is_null() && number(get(s, "channels")) != Some(1.0) {
            return err("mixer 输出端口恒为 1（全部输入混到单输出）");
        }
        1
    } else if k == "midi" || k == "midiout" || k == "seq" {
        0
    } else if k == "separator" {
        4 // 4 stems（vocals/bass/drums/other）单声道 —— 端口即声道，逐 stem 接线
    } else if k == "block" {
        8.min(
            block.as_ref().unwrap()["outputs"].as_array().map(|a| a.len()).unwrap_or(0) as i64,
        )
    } else {
        let fallback = plugin
            .as_ref()
            .and_then(|p| rounded(p.get("outChannels").unwrap_or(&Value::Null)))
            .unwrap_or(2);
        channels_value(get(s, "channels"), fallback, "channels", 1)?
    };
    let mut inputs: i64 = 0;
    if type_ == "soundcard" {
        inputs = channels;
    } else if k == "separator" {
        inputs = 2; // 立体声进（模型固定 48k/2ch）
    } else if k == "block" {
        inputs = 8.min(
            block.as_ref().unwrap()["inputs"].as_array().map(|a| a.len()).unwrap_or(0) as i64,
        );
    } else if k == "plugin" {
        let v = if !get(s, "inChannels").is_null() {
            get(s, "inChannels").clone()
        } else {
            plugin
                .as_ref()
                .and_then(|p| p.get("inChannels").cloned())
                .unwrap_or(Value::Null)
        };
        if rounded(&v) == Some(0) {
            inputs = 0;
        } else {
            inputs = channels_value(&v, channels, "inChannels", 1)?;
        }
    } else if type_ == "processor" {
        inputs = if k == "filter" {
            channels
        } else {
            let src = if !get(s, "inChannels").is_null() {
                get(s, "inChannels").clone()
            } else if k == "plugin" {
                plugin
                    .as_ref()
                    .and_then(|p| p.get("inChannels").cloned())
                    .unwrap_or(Value::Null)
            } else {
                Value::Null
            };
            let fallback = if k == "mixer" { 2 } else { channels };
            channels_value(&src, fallback, "inChannels", 1)?
        };
    } else if k == "application" {
        inputs = 2;
    }

    let name = s.get("name").and_then(|v| v.as_str()).map(|v| v.to_string());
    let mut reference: Option<Obj> = None;
    match k.as_str() {
        "input" | "device" | "soundcard" => {
            let dev = if !get(s, "device").is_null() {
                get(s, "device").clone()
            } else {
                get(s, "ref").clone()
            };
            let id = coerced(&dev).or_else(|| dev.get("id").and_then(|v| coerced(v)));
            let id = match id {
                Some(i) => i,
                None => return err(format!("{} node requires a device (id or name)", k)),
            };
            let dev_name = match dev.as_object() {
                Some(d) => d
                    .get("name")
                    .and_then(|v| v.as_str())
                    .map(|v| v.to_string())
                    .unwrap_or_else(|| id.clone()),
                None => name.clone().unwrap_or_else(|| id.clone()),
            };
            let mut r = obj(&[("id", Value::String(id)), ("name", Value::String(dev_name))]);
            if let Some(d) = dev.as_object() {
                for key in ["uid", "platform", "endpointId", "renderEndpointId", "captureEndpointId", "direction"] {
                    if let Some(v) = d.get(key) {
                        if !v.is_null() {
                            r.insert(key.into(), v.clone());
                        }
                    }
                }
            }
            if k == "soundcard" {
                r.insert("virtual".into(), Value::Bool(true));
            }
            reference = Some(r);
        }
        "application" => {
            let app_text = get(s, "app")
                .as_str()
                .map(|v| v.to_string())
                .or_else(|| {
                    s.get("ref")
                        .and_then(|r| r.get("name"))
                        .and_then(|v| v.as_str())
                        .map(|v| v.to_string())
                })
                .or_else(|| name.clone());
            let app = required(
                &app_text.map(Value::String).unwrap_or(Value::Null),
                "application node requires an app name",
            )?
            .to_string();
            let mut r = obj(&[
                ("id", Value::String(format!("app:{}", app))),
                ("name", Value::String(app)),
            ]);
            let mute = boolean(get(s, "muteOriginal")).or_else(|| {
                s.get("ref").and_then(|r| r.get("muteOriginal")).and_then(boolean)
            });
            if let Some(mute) = mute {
                r.insert("muteOriginal".into(), Value::Bool(mute));
            }
            for key in ["platform", "pid", "executablePath", "processCreatedAt", "packageFamilyName"] {
                let v = if !get(s, key).is_null() {
                    Some(get(s, key).clone())
                } else {
                    s.get("ref")
                        .and_then(|r| r.get(key))
                        .filter(|v| !v.is_null())
                        .cloned()
                };
                if let Some(v) = v {
                    if !v.is_null() {
                        r.insert(key.into(), v);
                    }
                }
            }
            reference = Some(r);
        }
        "system" => {
            let sys = s.get("ref").and_then(|v| v.as_object());
            reference = Some(match sys.filter(|r| r.get("id").and_then(|v| v.as_str()).is_some()) {
                Some(r) => r.clone(),
                None => obj(&[
                    ("id", Value::String("system".into())),
                    ("name", Value::String("系统音频".into())),
                ]),
            });
        }
        "tone" | "seq" | "player" => {
            let n = name
                .clone()
                .or_else(|| {
                    if k == "player" {
                        file_name(get(s, "file").as_str())
                    } else {
                        None
                    }
                })
                .unwrap_or_else(|| label(&k).to_string());
            reference = Some(obj(&[
                ("id", Value::String(k.clone())),
                ("name", Value::String(n)),
            ]));
        }
        "midi" | "midiout" => {
            let md = if !get(s, "device").is_null() {
                get(s, "device").clone()
            } else {
                get(s, "ref").clone()
            };
            let virtual_id = if k == "midi" { "keyboard" } else { "virtual" };
            let is_virtual = flag(get(s, "virtual"))
                || md.get("virtual").map(flag).unwrap_or(false)
                || md.get("id").and_then(|v| v.as_str()) == Some(virtual_id);
            reference = Some(if is_virtual {
                let n = name
                    .clone()
                    .or_else(|| {
                        md.get("name")
                            .and_then(|v| v.as_str())
                            .map(|v| v.to_string())
                    })
                    .unwrap_or_else(|| {
                        if k == "midi" {
                            "键盘 MIDI".to_string()
                        } else {
                            "sonicanvas MIDI 输出".to_string()
                        }
                    });
                let mut r = obj(&[("id", Value::String(virtual_id.into())), ("name", Value::String(n))]);
                r.insert("virtual".into(), Value::Bool(true));
                r
            } else {
                let mid = md
                    .get("id")
                    .and_then(|v| coerced(v))
                    .ok_or_else(|| ModelError(format!("{} node requires a device {{id, name}} or virtual:true", k)))?;
                let n = md
                    .get("name")
                    .and_then(|v| v.as_str())
                    .map(|v| v.to_string())
                    .unwrap_or_else(|| mid.clone());
                obj(&[("id", Value::String(mid)), ("name", Value::String(n))])
            });
        }
        "plugin" => {
            let p = plugin.as_ref().unwrap();
            let plug_id = p.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let path = p.get("path").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let fmt = format.unwrap_or_default();
            let rid = if fmt == "au" {
                format!("au:{}", plug_id)
            } else {
                format!("{}:{}#{}", fmt, path, plug_id)
            };
            let n = name
                .clone()
                .or_else(|| {
                    p.get("name")
                        .and_then(|v| v.as_str())
                        .map(|v| v.to_string())
                })
                .unwrap_or_else(|| plug_id.clone());
            let mut r = obj(&[
                ("id", Value::String(rid)),
                ("name", Value::String(n)),
                ("format", Value::String(fmt.clone())),
                ("path", Value::String(path)),
                ("pluginId", Value::String(plug_id)),
                (
                    "vendor",
                    Value::String(
                        p.get("vendor")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string(),
                    ),
                ),
                (
                    "version",
                    Value::String(
                        p.get("version")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string(),
                    ),
                ),
            ]);
            if p.get("notes").map(truthy).unwrap_or(false) {
                r.insert("notes".into(), Value::Bool(true));
            }
            reference = Some(r);
        }
        _ => {}
    }
    let automatic = get(s, "origin").as_str() == Some("auto");
    let mut p = obj(&[
        ("volume", json!(clamp(get(s, "volume"), 1.0, 0.0, 1.0))),
        ("muted", Value::Bool(flag(get(s, "muted")))),
        (
            "origin",
            Value::String(if automatic { "auto".into() } else { "manual".into() }),
        ),
    ]);
    if let Some(pinned) = boolean(get(s, "pinned")) {
        p.insert("pinned".into(), Value::Bool(pinned));
    } else if !automatic {
        p.insert("pinned".into(), Value::Bool(true));
    }
    if type_ == "source" {
        if let Some(mono) = boolean(get(s, "mono")) {
            p.insert("mono".into(), Value::Bool(mono));
        }
    }
    if k == "filter" {
        let ft = get(s, "filterType").as_str().filter(|f| FILTERS.contains(f));
        p.insert(
            "filterType".into(),
            Value::String(ft.unwrap_or("gain").to_string()),
        );
        p.insert("freq".into(), json!(clamp(get(s, "freq"), 1000.0, 20.0, 20000.0)));
    }
    if k == "separator" {
        let raw = get(s, "sepPreset")
            .as_str()
            .or_else(|| get(s, "preset").as_str())
            .unwrap_or("balanced");
        let preset = if SEPARATOR_PRESETS.contains(&raw) {
            raw
        } else {
            "balanced"
        };
        p.insert("sepPreset".into(), Value::String(preset.into()));
    }
    if k == "tone" {
        p.insert("freq".into(), json!(clamp(get(s, "freq"), 440.0, 20.0, 20000.0)));
        p.insert("amp".into(), json!(clamp(get(s, "amp"), 0.85, 0.0, 1.0)));
        p.insert("on".into(), Value::Bool(flag(get(s, "on"))));
    }
    if k == "player" {
        if let Some(file) = get(s, "file").as_str() {
            p.insert("file".into(), Value::String(file.to_string()));
        }
        p.insert("loop".into(), Value::Bool(flag(get(s, "loop"))));
        p.insert(
            "on".into(),
            Value::Bool(flag(get(s, "on")) && p.get("file").is_some()),
        );
    }
    if k == "seq" {
        p.insert(
            "steps".into(),
            Value::Array(steps(s.get("steps").and_then(|v| v.as_array()))),
        );
        p.insert(
            "bpm".into(),
            json!(rounded(get(s, "bpm")).unwrap_or(120).clamp(30, 300)),
        );
        let division = rounded(get(s, "division")).unwrap_or(0);
        p.insert("division".into(), json!(if division == 1 || division == 2 { division } else { 4 }));
        p.insert("gate".into(), json!(clamp(get(s, "gate"), 0.6, 0.05, 1.0)));
        p.insert("playing".into(), Value::Bool(flag(get(s, "playing"))));
    }
    if type_ == "processor" {
        let fallback_name = if k == "plugin" {
            reference
                .as_ref()
                .and_then(|r| r.get("name"))
                .and_then(|v| v.as_str())
                .map(|v| v.to_string())
        } else if k == "block" {
            block
                .as_ref()
                .and_then(|b| b.get("name"))
                .and_then(|v| v.as_str())
                .map(|v| v.to_string())
        } else {
            Some(label(&k).to_string())
        };
        let display = name
            .or(fallback_name)
            .unwrap_or_else(|| label(&k).to_string())
            .trim()
            .to_string();
        p.insert("name".into(), Value::String(display));
    }
    if k == "plugin" {
        let mut pp = Obj::new();
        if let Some(entries) = s.get("pluginParams").and_then(|v| v.as_object()) {
            for (key, value) in entries {
                if let Some(d) = number(value) {
                    pp.insert(key.clone(), json!(d));
                }
            }
        }
        p.insert("pluginParams".into(), Value::Object(pp));
        if let Some(st) = get(s, "pluginState").as_str() {
            if st.len() > 2 * 1024 * 1024 {
                return err("plugin state exceeds 2 MiB");
            }
            p.insert("pluginState".into(), Value::String(st.to_string()));
        }
    }
    if k == "mixer" {
        let gains = s.get("inputGains").and_then(|v| v.as_array());
        let mut arr = Vec::new();
        for i in 0..inputs {
            let v = gains
                .and_then(|g| g.get(i as usize))
                .map(|v| json!(clamp(v, 0.0, 0.0, 1.0)))
                .unwrap_or(json!(1.0));
            arr.push(v);
        }
        p.insert("inputGains".into(), Value::Array(arr));
    }
    let mut nout = obj(&[
        ("id", Value::String(id("nd"))),
        ("type", Value::String(type_.into())),
        ("kind", Value::String(k.clone())),
        ("channels", json!(channels)),
        ("inChannels", json!(inputs)),
        ("params", Value::Object(p.clone())),
        ("createdAt", json!(now_ms())),
    ]);
    if let Some(r) = reference {
        nout.insert("ref".into(), Value::Object(r));
    }
    if k == "plugin" {
        if let Some(backup) = s.get("replacementBackup").and_then(|v| v.as_object()) {
            if Value::Object(backup.clone()).to_string().len() > 3 * 1024 * 1024 {
                return err("plugin replacement backup exceeds 3 MiB");
            }
            nout.insert("replacementBackup".into(), Value::Object(backup.clone()));
        }
    }
    if let Some(b) = block {
        let block_name = p
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("Block")
            .to_string();
        nout.insert("block".into(), Value::Object(b));
        nout.insert(
            "ref".into(),
            Value::Object(obj(&[
                ("id", Value::String("block".into())),
                ("name", Value::String(block_name)),
            ])),
        );
    }
    for axis in ["x", "y"] {
        if let Some(v) = rounded(get(s, axis)) {
            nout.insert(axis.into(), json!(v));
        }
    }
    Ok(nout)
}

pub fn out_ports(n: &Value) -> i64 {    if matches!(kind_of(n), "midi" | "seq" | "recorder") || type_of(n) == "output" {
        0
    } else {
        rounded(&n["channels"]).unwrap_or(0)
    }
}

pub fn in_ports(n: &Value) -> i64 {
    if type_of(n) == "output" || type_of(n) == "soundcard" {
        rounded(&n["channels"]).unwrap_or(0)
    } else if type_of(n) == "processor" || kind_of(n) == "application" {
        rounded(&n["inChannels"]).unwrap_or(0)
    } else {
        0
    }
}

pub fn midi_out(n: &Value) -> i64 {
    if matches!(kind_of(n), "midi" | "seq") {
        1
    } else {
        0
    }
}

pub fn midi_in(n: &Value) -> i64 {
    let k = kind_of(n);
    if k == "midiout" {
        1
    } else if k == "plugin" && truthy(&n["ref"]["notes"]) {
        1
    } else if k == "block" {
        if n["block"]["midiIns"]
            .as_array()
            .map(|a| !a.is_empty())
            .unwrap_or(false)
        {
            1
        } else {
            0
        }
    } else {
        0
    }
}

pub fn node_key(n: &Value) -> String {
    let id = if kind_of(n) == "application" {
        n["ref"]["name"].as_str().unwrap_or("")
    } else {
        n["ref"]["id"].as_str().unwrap_or("")
    };
    format!("{}|{}", kind_of(n), id)
}

pub fn edge_key(e: &Value) -> String {
    format!(
        "{}:{}->{}:{}",
        e["from"]["node"].as_str().unwrap_or(""),
        rounded(&e["from"]["ch"]).unwrap_or(0),
        e["to"]["node"].as_str().unwrap_or(""),
        rounded(&e["to"]["ch"]).unwrap_or(0)
    )
}

pub fn edge(s: &Obj) -> Result<Obj, ModelError> {
    let f = s.get("from").and_then(|v| v.as_object());
    let t = s.get("to").and_then(|v| v.as_object());
    let (f, t) = match (f, t) {
        (Some(f), Some(t)) => (f, t),
        _ => return err("edge requires from:{node,ch} and to:{node,ch}"),
    };
    let fn_ = f.get("node").and_then(|v| v.as_str());
    let tn = t.get("node").and_then(|v| v.as_str());
    let (fn_, tn) = match (fn_, tn) {
        (Some(f), Some(t)) => (f.to_string(), t.to_string()),
        _ => return err("edge requires from:{node,ch} and to:{node,ch}"),
    };
    let midi = flag(get(s, "midi"));
    let fc = if midi {
        0
    } else {
        rounded(get(f, "ch")).unwrap_or(-1)
    };
    let tc = if midi {
        0
    } else {
        rounded(get(t, "ch")).unwrap_or(-1)
    };
    if !(0..64).contains(&fc) || !(0..64).contains(&tc) {
        return err("edge channel must be a non-negative integer");
    }
    if fn_ == tn {
        return err("cannot connect a node to itself");
    }
    let mut e = obj(&[
        ("id", Value::String(id("ed"))),
        (
            "from",
            Value::Object(obj(&[("node", Value::String(fn_)), ("ch", json!(fc))])),
        ),
        (
            "to",
            Value::Object(obj(&[("node", Value::String(tn)), ("ch", json!(tc))])),
        ),
    ]);
    if midi {
        e.insert("midi".into(), Value::Bool(true));
    }
    if let Some(m) = boolean(get(s, "muted")) {
        e.insert("muted".into(), Value::Bool(m));
    }
    Ok(e)
}

pub fn reaches(edges: &[Value], start: &str, target: &str) -> bool {
    let mut seen: HashSet<String> = HashSet::new();
    let mut todo: VecDeque<String> = VecDeque::new();
    todo.push_back(start.to_string());
    while let Some(n) = todo.pop_back() {
        if n == target {
            return true;
        }
        if !seen.insert(n.clone()) {
            continue;
        }
        for e in edges.iter().filter_map(|v| v.as_object()) {
            if !flag(get(e, "muted")) && e["from"]["node"].as_str() == Some(n.as_str()) {
                if let Some(t) = e["to"]["node"].as_str() {
                    todo.push_back(t.to_string());
                }
            }
        }
    }
    false
}

/// 经虚拟声卡的线材硬件回环：任一 soundcard 节点沿未静音图路径到达
/// 「渲染端点 = 该声卡线材 renderEndpointId」的 device 节点 —— 画布无环，
/// 但环穿过线材硬件，会产生满幅啸叫。仅端点 id 完全一致时判定。
pub fn cable_loop(nodes: &[&Value], edges: &[Value]) -> bool {
    let mut sources: Vec<(String, String)> = Vec::new();
    let mut devices: Vec<(String, String)> = Vec::new();
    for n in nodes.iter().copied() {
        match kind_of(n) {
            "soundcard" => {
                let endpoint = n
                    .get("ref")
                    .and_then(|r| r.get("renderEndpointId"))
                    .and_then(|v| v.as_str())
                    .or_else(|| {
                        n.get("device")
                            .and_then(|d| d.get("renderEndpointId"))
                            .and_then(|v| v.as_str())
                    });
                if let (Some(id), Some(endpoint)) = (n["id"].as_str(), endpoint) {
                    sources.push((id.to_string(), endpoint.to_string()));
                }
            }
            "device" => {
                let render = n.get("ref").and_then(|r| r.get("id")).and_then(|v| v.as_str());
                if let (Some(id), Some(render)) = (n["id"].as_str(), render) {
                    devices.push((id.to_string(), render.to_string()));
                }
            }
            _ => {}
        }
    }
    if sources.is_empty() || devices.is_empty() {
        return false;
    }
    for (start, endpoint) in sources {
        let mut seen: HashSet<String> = HashSet::new();
        let mut todo: VecDeque<String> = VecDeque::new();
        todo.push_back(start);
        while let Some(n) = todo.pop_back() {
            if !seen.insert(n.clone()) {
                continue;
            }
            if devices
                .iter()
                .any(|(id, render)| id == &n && render == &endpoint)
            {
                return true;
            }
            for e in edges.iter().filter_map(|v| v.as_object()) {
                if !flag(get(e, "muted")) && e["from"]["node"].as_str() == Some(n.as_str()) {
                    if let Some(t) = e["to"]["node"].as_str() {
                        todo.push_back(t.to_string());
                    }
                }
            }
        }
    }
    false
}

fn node_display_name(t: &Value) -> String {
    t["params"]["name"]
        .as_str()
        .or_else(|| t["ref"]["name"].as_str())
        .unwrap_or(kind_of(t))
        .to_string()
}

pub fn validate_edge(profile: &Obj, edge: &mut Obj) -> Result<(), ModelError> {
    let nodes: Vec<&Value> = profile["nodes"]
        .as_array()
        .map(|a| a.iter().collect())
        .unwrap_or_default();
    let edges: Vec<Value> = profile["edges"].as_array().cloned().unwrap_or_default();
    let fid = edge["from"]["node"].as_str().unwrap_or("").to_string();
    let tid = edge["to"]["node"].as_str().unwrap_or("").to_string();
    let f = nodes
        .iter()
        .find(|n| n.get("id").and_then(|v| v.as_str()) == Some(fid.as_str()))
        .ok_or_else(|| ModelError(format!("node not found: {}", fid)))?;
    let t = nodes
        .iter()
        .find(|n| n.get("id").and_then(|v| v.as_str()) == Some(tid.as_str()))
        .ok_or_else(|| ModelError(format!("node not found: {}", tid)))?;
    let f = *f;
    let t = *t;
    if kind_of(t) == "application" {
        return err(format!(
            "无法直接向应用「{}」的采集端送数据：系统不支持进程音频注入（经环回虚拟设备中转与直连语义不符）",
            t["ref"]["name"].as_str().unwrap_or(&tid)
        ));
    }
    let midi = flag(edge.get("midi").unwrap_or(&Value::Null)) || midi_out(f) > 0;
    if midi {
        if midi_out(f) == 0 {
            return err("MIDI 连线的源必须是 MIDI 设备或音序器节点");
        }
        if midi_in(t) == 0 {
            return err(format!(
                "「{}」不接收 MIDI(只有乐器插件有 MIDI 输入端口)",
                node_display_name(t)
            ));
        }
        edge.insert("midi".into(), Value::Bool(true));
        let fidc = edge["from"]["node"].as_str().unwrap_or("").to_string();
        let tidc = edge["to"]["node"].as_str().unwrap_or("").to_string();
        let dup = edges.iter().any(|e| {
            flag(getv(e, "midi"))
                && e["from"]["node"].as_str() == Some(fidc.as_str())
                && e["to"]["node"].as_str() == Some(tidc.as_str())
        });
        if dup {
            return err("连线已存在");
        }
    } else {
        if out_ports(f) == 0 {
            return err(format!("{} 节点没有输出端口", kind_of(f)));
        }
        if in_ports(t) == 0 {
            return err(format!("{} 节点没有输入端口", kind_of(t)));
        }
        let fc = rounded(&edge["from"]["ch"]).unwrap_or(0);
        let tc = rounded(&edge["to"]["ch"]).unwrap_or(0);
        if fc >= out_ports(f) {
            return err(format!("源端口越界：{}（共 {} 个输出端口）", fc, out_ports(f)));
        }
        if tc >= in_ports(t) {
            return err(format!("目标端口越界：{}（共 {} 个输入端口）", tc, in_ports(t)));
        }
        let key = edge_key(&Value::Object(edge.clone()));
        if edges.iter().any(|e| edge_key(e) == key) {
            return err("连线已存在");
        }
        if reaches(&edges, &tid, &fid) {
            return err("adding this edge would create a feedback loop");
        }
        // 经虚拟声卡的线材硬件回环：加入本边后，声卡捕获端的图路径
        // 若能回到同线材的渲染端即成硬件环（画布无环）。
        let mut graph = edges.clone();
        graph.push(Value::Object(edge.clone()));
        if cable_loop(&nodes, &graph) {
            return err(
                "adding this edge would create a hardware feedback loop through the virtual cable",
            );
        }
    }
    Ok(())
}

pub fn prune(profile: &mut Obj) {
    let node_map: std::collections::HashMap<String, Value> = profile["nodes"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|n| {
                    n.get("id")
                        .and_then(|v| v.as_str())
                        .map(|id| (id.to_string(), n.clone()))
                })
                .collect()
        })
        .unwrap_or_default();
    let mut kept: Vec<Value> = Vec::new();
    if let Some(edges) = profile["edges"].as_array().cloned() {
        for e in edges {
            let keep = (|| -> Option<bool> {
                let f = node_map.get(e["from"]["node"].as_str().unwrap_or(""))?;
                let t = node_map.get(e["to"]["node"].as_str().unwrap_or(""))?;
                if flag(getv(&e, "midi")) {
                    Some(midi_out(f) > 0 && midi_in(t) > 0)
                } else {
                    Some(
                        rounded(&e["from"]["ch"]).unwrap_or(0) < out_ports(f)
                            && rounded(&e["to"]["ch"]).unwrap_or(0) < in_ports(t),
                    )
                }
            })()
            .unwrap_or(false);
            if keep {
                kept.push(e);
            }
        }
    }
    profile.insert("edges".into(), Value::Array(kept));
}
