// SPDX-License-Identifier: MIT
// PATCH /nodes/{node} 语义。移植自 windows/control/NodePatch.cs。
use crate::j::*;
use crate::model::{self, ModelError};
use serde_json::{json, Value};

fn clamped_number(patch: &Obj, key: &str, low: f64, high: f64) -> Option<f64> {
    let v = get(patch, key);
    if v.is_null() {
        return None;
    }
    number(v).map(|d| d.max(low).min(high))
}

pub fn apply(n: &mut Obj, patch: &Obj) -> Result<(), ModelError> {
    let k = n.get("kind").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let type_ = n.get("type").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let mut p = n
        .get("params")
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    if let Some(volume) = clamped_number(patch, "volume", 0.0, 1.0) {
        p.insert("volume".into(), json!(volume));
    }
    if patch.contains_key("muted") {
        p.insert("muted".into(), Value::Bool(flag(get(patch, "muted"))));
    }
    for key in ["pinned", "mono"] {
        if key != "mono" || type_ == "source" {
            if let Some(b) = boolean(get(patch, key)) {
                p.insert(key.into(), Value::Bool(b));
            }
        }
    }
    if let Some(name) = get(patch, "name").as_str() {
        let name = name.trim();
        if name.is_empty() {
            return Err(ModelError("node name cannot be empty".into()));
        }
        if type_ == "processor" {
            p.insert("name".into(), Value::String(name.to_string()));
        } else if let Some(r) = n.get_mut("ref").and_then(|v| v.as_object_mut()) {
            r.insert("name".into(), Value::String(name.to_string()));
        }
    }
    if k == "application" {
        if let Some(mute) = boolean(get(patch, "muteOriginal")) {
            if let Some(r) = n.get_mut("ref").and_then(|v| v.as_object_mut()) {
                r.insert("muteOriginal".into(), Value::Bool(mute));
            }
        }
    }
    if k == "filter" {
        if let Some(filter) = get(patch, "filterType").as_str() {
            if !model::FILTERS.contains(&filter) {
                return Err(ModelError(format!(
                    "filterType must be one of {}",
                    model::FILTERS.join(", ")
                )));
            }
            p.insert("filterType".into(), Value::String(filter.to_string()));
        }
    }
    if k == "separator" {
        if let Some(preset) = get(patch, "sepPreset").as_str() {
            if !model::SEPARATOR_PRESETS.contains(&preset) {
                return Err(ModelError(format!(
                    "sepPreset must be one of {}",
                    model::SEPARATOR_PRESETS.join(", ")
                )));
            }
            p.insert("sepPreset".into(), Value::String(preset.to_string()));
        }
    }
    if k == "filter" || k == "tone" {
        if let Some(freq) = clamped_number(patch, "freq", 20.0, 20000.0) {
            p.insert("freq".into(), json!(freq));
        }
    }
    if k == "tone" {
        if let Some(amp) = clamped_number(patch, "amp", 0.0, 1.0) {
            p.insert("amp".into(), json!(amp));
        }
    }
    if k == "seq" {
        if let Some(step) = patch.get("step").and_then(|v| v.as_object()) {
            let i = rounded(get(step, "i")).unwrap_or(-1);
            if !(0..16).contains(&i) {
                return Err(ModelError(format!(
                    "step.i out of range: {}",
                    coerced(get(step, "i")).unwrap_or_else(|| "?".into())
                )));
            }
            let mut steps = p
                .get("steps")
                .and_then(|v| v.as_array().cloned())
                .unwrap_or_default();
            while steps.len() <= i as usize {
                steps.push(json!({"on": false, "note": 60}));
            }
            let mut cell = steps[i as usize].as_object().cloned().unwrap_or_default();
            if step.contains_key("on") {
                cell.insert("on".into(), Value::Bool(flag(get(step, "on"))));
            }
            if let Some(note) = rounded(get(step, "note")) {
                cell.insert("note".into(), json!(note.clamp(0, 127)));
            }
            steps[i as usize] = Value::Object(cell);
            p.insert("steps".into(), Value::Array(steps));
        }
        if let Some(raw) = patch.get("steps").and_then(|v| v.as_array()) {
            p.insert("steps".into(), Value::Array(model::steps(Some(raw))));
        }
        if let Some(bpm) = rounded(get(patch, "bpm")) {
            p.insert("bpm".into(), json!(bpm.clamp(30, 300)));
        }
        if !get(patch, "division").is_null() {
            let d = rounded(get(patch, "division")).unwrap_or(0);
            if d != 1 && d != 2 && d != 4 {
                return Err(ModelError("division must be one of 1, 2, 4（每拍步数）".into()));
            }
            p.insert("division".into(), json!(d));
        }
        if let Some(gate) = clamped_number(patch, "gate", 0.05, 1.0) {
            p.insert("gate".into(), json!(gate));
        }
        if let Some(playing) = boolean(get(patch, "playing")) {
            p.insert("playing".into(), Value::Bool(playing));
        }
    }
    if k == "tone" || k == "player" {
        if patch.contains_key("on") {
            let on = flag(get(patch, "on")) && (k != "player" || p.get("file").is_some());
            p.insert("on".into(), Value::Bool(on));
        }
    }
    if k == "player" {
        if patch.contains_key("file") {
            let file = get(patch, "file").as_str().map(|s| s.to_string());
            match file {
                Some(f) => {
                    p.insert("file".into(), Value::String(f));
                }
                None => {
                    p.insert("file".into(), Value::Null);
                    p.insert("on".into(), Value::Bool(false));
                }
            }
        }
        if let Some(file) = p.get("file").and_then(|v| v.as_str()) {
            if let Some(name) = model::file_name(Some(file)) {
                if let Some(r) = n.get_mut("ref").and_then(|v| v.as_object_mut()) {
                    r.insert("name".into(), Value::String(name));
                }
            }
        }
        if let Some(lp) = boolean(get(patch, "loop")) {
            p.insert("loop".into(), Value::Bool(lp));
        }
    }
    if k == "plugin" {
        if let Some(state) = get(patch, "pluginState").as_str() {
            if state.len() > 2 * 1024 * 1024 {
                return Err(ModelError("plugin state exceeds 2 MiB".into()));
            }
            p.insert("pluginState".into(), Value::String(state.to_string()));
        }
        if let Some(entries) = patch.get("pluginParams") {
            let entries = entries.as_object().ok_or_else(|| {
                ModelError("pluginParams must be an object of {paramId: number}".into())
            })?;
            let mut params = p
                .get("pluginParams")
                .and_then(|v| v.as_object().cloned())
                .unwrap_or_default();
            for (key, value) in entries {
                let d = number(value).ok_or_else(|| {
                    ModelError(format!("pluginParams[{}] must be a finite number", key))
                })?;
                params.insert(key.clone(), json!(d));
            }
            p.insert("pluginParams".into(), Value::Object(params));
        }
    }
    for axis in ["x", "y"] {
        if let Some(v) = rounded(get(patch, axis)) {
            n.insert(axis.into(), json!(v));
        }
    }
    if k != "mixer" && k != "separator" && !get(patch, "channels").is_null() {
        let ch = model::channels_value(get(patch, "channels"), 2, "channels", 1)?;
        n.insert("channels".into(), json!(ch));
        if k == "soundcard" {
            n.insert("inChannels".into(), json!(ch));
        }
    }
    if type_ == "processor" && k != "separator" && !get(patch, "inChannels").is_null() {
        let ch = model::channels_value(get(patch, "inChannels"), 2, "inChannels", 1)?;
        n.insert("inChannels".into(), json!(ch));
        if k == "mixer" {
            let old = p.get("inputGains").and_then(|v| v.as_array().cloned());
            let mut gains = Vec::new();
            for i in 0..ch {
                let v = old
                    .as_ref()
                    .and_then(|o| o.get(i as usize))
                    .cloned()
                    .unwrap_or(json!(1.0));
                gains.push(v);
            }
            p.insert("inputGains".into(), Value::Array(gains));
        }
    }
    if k == "mixer" {
        if let Some(gain) = patch.get("inputGain").and_then(|v| v.as_object()) {
            let port = rounded(get(gain, "port")).unwrap_or(-1);
            let in_ch = rounded(&n["inChannels"]).unwrap_or(0);
            if port < 0 || port >= in_ch {
                return Err(ModelError(format!(
                    "inputGain.port out of range: {}",
                    coerced(get(gain, "port")).unwrap_or_else(|| "?".into())
                )));
            }
            let volume = clamp(get(gain, "volume"), 0.0, 0.0, 1.0);
            let mut gains = p
                .get("inputGains")
                .and_then(|v| v.as_array().cloned())
                .unwrap_or_default();
            while gains.len() <= port as usize {
                gains.push(json!(1.0));
            }
            gains[port as usize] = json!(volume);
            p.insert("inputGains".into(), Value::Array(gains));
        }
    }
    n.insert("params".into(), Value::Object(p));
    Ok(())
}
