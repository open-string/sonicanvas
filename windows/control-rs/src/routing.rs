// SPDX-License-Identifier: MIT
// 路由引擎：状态 + undo/redo + 持久化 + 块交换 + AutoLife。
// 移植自 windows/control/RoutingEngine.cs、Exchange.cs、AutoLife.cs。
use crate::hub::EventHub;
use crate::j::*;
use crate::model::{self, ModelError};
use crate::patch;
use crate::store::ConfigStore;
use serde_json::{json, Map, Value};
use std::path::Path;
use std::sync::{Arc, Mutex};
use tokio::sync::Notify;

fn err<T>(msg: impl Into<String>) -> Result<T, ModelError> {
    Err(ModelError(msg.into()))
}

pub const PREFERENCE_DEFAULTS: &[(&str, bool)] = &[
    ("flowAnim", true),
    ("meters", true),
    ("selfNode", false),
    ("autoOnboard", true),
    ("goalGuide", true),
    ("quickTourSeen", false),
    ("allowDeleteActive", false),
    ("pluginClap", true),
    ("pluginAu", true),
    ("pluginLv2", true),
    ("pluginVst3", true),
];

#[derive(Clone)]
struct UndoEntry {
    profile_id: String,
    profile: Value,
    at: i64,
}

struct Inner {
    state: Value,
    revision: i64,
    undo: Vec<UndoEntry>,
    redo: Vec<UndoEntry>,
}

pub struct RoutingEngine {
    inner: Mutex<Inner>,
    store: Option<ConfigStore>,
    hub: Arc<EventHub>,
    graph_notify: Arc<Notify>,
}

fn item_name(v: &Value) -> Option<String> {
    v.get("name")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .or_else(|| {
            v.get("params")
                .and_then(|p| p.get("name"))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
        })
        .or_else(|| {
            v.get("ref")
                .and_then(|r| r.get("name"))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
        })
}

/// 精确 → 前缀唯一 → 名称等值唯一 → 名称包含唯一。
fn resolve_index(items: &[Value], key: &str) -> Option<usize> {
    if key.is_empty() {
        return None;
    }
    let id = |v: &Value| v.get("id").and_then(|v| v.as_str()).map(|s| s.to_string());
    if let Some(pos) = items.iter().position(|p| id(p).as_deref() == Some(key)) {
        return Some(pos);
    }
    let predicates: [Box<dyn Fn(&Value) -> bool>; 3] = [
        Box::new(move |p: &Value| id(p).map(|i| i.starts_with(key)).unwrap_or(false)),
        Box::new(move |p: &Value| {
            item_name(p)
                .map(|n| n.eq_ignore_ascii_case(key))
                .unwrap_or(false)
        }),
        Box::new(move |p: &Value| {
            item_name(p)
                .map(|n| n.to_lowercase().contains(&key.to_lowercase()))
                .unwrap_or(false)
        }),
    ];
    for predicate in predicates {
        let found: Vec<usize> = items
            .iter()
            .enumerate()
            .filter(|(_, p)| predicate(p))
            .map(|(i, _)| i)
            .collect();
        if found.len() == 1 {
            return Some(found[0]);
        }
    }
    None
}

fn profiles_mut(s: &mut Value) -> &mut Vec<Value> {
    s["profiles"].as_array_mut().unwrap()
}

fn meta_mut(s: &mut Value) -> &mut Map<String, Value> {
    s["meta"].as_object_mut().unwrap()
}

fn profile_index(s: &Value, key: &str) -> Result<usize, ModelError> {
    match s["profiles"]
        .as_array()
        .and_then(|a| resolve_index(a, key))
    {
        Some(i) => Ok(i),
        None => err(format!("profile not found: {}", key)),
    }
}

fn node_index(p: &Value, key: &str) -> Result<usize, ModelError> {
    match p["nodes"].as_array().and_then(|a| resolve_index(a, key)) {
        Some(i) => Ok(i),
        None => err(format!("node not found: {}", key)),
    }
}

fn find_edge_index(p: &Value, key: &str) -> Result<usize, ModelError> {
    let edges = p["edges"].as_array();
    if let Some(i) = edges.and_then(|a| {
        a.iter().position(|e| {
            e.get("id")
                .and_then(|v| v.as_str())
                .map(|id| id.starts_with(key))
                .unwrap_or(false)
        })
    }) {
        return Ok(i);
    }
    err(format!("edge not found: {}", key))
}

fn block_index(s: &Value, key: &str) -> Result<usize, ModelError> {
    let blocks = s["blocks"].as_array().cloned().unwrap_or_default();
    match resolve_index(&blocks, key) {
        Some(i) => Ok(i),
        None => err(format!("block not found: {}", key)),
    }
}

fn snapshot_inner(inner: &Inner) -> Value {
    let mut s = inner.state.clone();
    let m = s.as_object_mut().unwrap();
    m.insert("undoDepth".into(), json!(inner.undo.len()));
    m.insert("redoDepth".into(), json!(inner.redo.len()));
    m.insert("revision".into(), json!(inner.revision));
    s
}

fn preferences_in(s: &Value) -> Map<String, Value> {
    let mut p = Map::new();
    for (key, fallback) in PREFERENCE_DEFAULTS {
        let v = s["meta"]["preferences"]
            .get(key)
            .and_then(|v| boolean(v))
            .unwrap_or(*fallback);
        p.insert(key.to_string(), Value::Bool(v));
    }
    p
}

impl RoutingEngine {
    /// 锁中毒恢复：mutate 只在草稿上操作，panic 不会破坏已提交状态。
    fn lock_engine(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn new(
        home: Option<&Path>,
        hub: Arc<EventHub>,
        graph_notify: Arc<Notify>,
    ) -> Result<RoutingEngine, ModelError> {
        let store = match home {
            Some(h) => Some(
                ConfigStore::new(h)
                    .map_err(|e| ModelError(format!("cannot lock control directory: {}", e)))?,
            ),
            None => None,
        };
        let mut state = match &store {
            Some(st) => st.load()?.unwrap_or_else(|| {
                json!({"version": model::VERSION, "profiles": [], "blocks": [], "meta": {}})
            }),
            None => json!({"version": model::VERSION, "profiles": [], "blocks": [], "meta": {}}),
        };
        if state.get("version").and_then(|v| rounded(v)) != Some(model::VERSION) {
            return err("配置文件版本不兼容，需要 v4");
        }
        {
            let m = state.as_object_mut().unwrap();
            m.insert("version".into(), json!(model::VERSION));
            m.entry("profiles".to_string()).or_insert(Value::Array(vec![]));
            m.entry("blocks".to_string()).or_insert(Value::Array(vec![]));
            m.entry("meta".to_string()).or_insert(Value::Object(Map::new()));
        }
        if state["profiles"].as_array().is_none()
            || state["blocks"].as_array().is_none()
            || state["meta"].as_object().is_none()
        {
            return err("persisted config has malformed containers");
        }
        // 损坏的持久化 profile 不能被静默丢弃覆盖。
        for p in state["profiles"].as_array().unwrap() {
            if p.get("id").and_then(|v| v.as_str()).unwrap_or("").is_empty() {
                return err("persisted profile has no id");
            }
            if p.get("nodes").and_then(|v| v.as_array()).is_none() {
                return err("persisted profile has no nodes");
            }
            if p.get("edges").and_then(|v| v.as_array()).is_none() {
                return err("persisted profile has no edges");
            }
            let ids: Vec<&str> = p["nodes"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|n| n.get("id").and_then(|v| v.as_str()))
                .collect();
            let unique: std::collections::HashSet<&str> = ids.iter().cloned().collect();
            if unique.len() != p["nodes"].as_array().unwrap().len() {
                return err("persisted profile contains duplicate node ids");
            }
        }
        migrate_separator_nodes(&mut state);
        Ok(RoutingEngine {
            inner: Mutex::new(Inner {
                state,
                revision: 0,
                undo: vec![],
                redo: vec![],
            }),
            store,
            hub,
            graph_notify,
        })
    }

    pub fn snapshot(&self) -> Value {
        let inner = self.lock_engine();
        snapshot_inner(&inner)
    }

    pub fn active_profile(&self) -> Option<Value> {
        let inner = self.lock_engine();
        let key = inner.state["meta"]["activeProfileId"]
            .as_str()
            .map(String::from);
        let key = key?;
        let profiles = inner.state.get("profiles")?.as_array()?;
        let index = resolve_index(profiles, &key)?;
        Some(profiles[index].clone())
    }

    pub fn get_profile(&self, key: &str) -> Result<Value, ModelError> {
        let inner = self.lock_engine();
        let i = profile_index(&inner.state, key)?;
        Ok(inner.state["profiles"][i].clone())
    }

    pub fn get_node(&self, profile: &str, node: &str) -> Result<Value, ModelError> {
        let inner = self.lock_engine();
        let pi = profile_index(&inner.state, profile)?;
        let ni = node_index(&inner.state["profiles"][pi], node)?;
        Ok(inner.state["profiles"][pi]["nodes"][ni].clone())
    }

    /// 所有变更的单入口：草稿 → 持久化 → 换入 → revision++ → undo 记录 → 发布快照。
    fn mutate<F>(&self, history: Option<&str>, op: F) -> Result<Value, ModelError>
    where
        F: FnOnce(&mut Value) -> Result<Value, ModelError>,
    {
        let published;
        let mut returned = Value::Null;
        {
            let mut inner = self.lock_engine();
            let mut draft = inner.state.clone();
            let before = match history {
                Some(k) => {
                    let i = profile_index(&inner.state, k)?;
                    Some(inner.state["profiles"][i].clone())
                }
                None => None,
            };
            let result = op(&mut draft)?;
            returned = result.clone();
            if draft == inner.state {
                return Ok(result);
            }
            if let Some(store) = &self.store {
                store.save(&draft)?;
            }
            inner.state = draft;
            inner.revision += 1;
            if let Some(before) = before {
                let pid = before["id"].as_str().unwrap_or("").to_string();
                let now = now_ms();
                let merge = inner
                    .undo
                    .last()
                    .map(|e| e.profile_id == pid && now - e.at < 600)
                    .unwrap_or(false);
                if merge {
                    if let Some(e) = inner.undo.last_mut() {
                        e.at = now;
                    }
                } else {
                    inner.undo.push(UndoEntry {
                        profile_id: pid,
                        profile: before,
                        at: now,
                    });
                    if inner.undo.len() > 50 {
                        inner.undo.remove(0);
                    }
                }
                inner.redo.clear();
            }
            published = snapshot_inner(&inner);
        }
        self.hub.publish("profiles", &published);
        self.graph_notify.notify_one();
        Ok(returned)
    }

    pub fn add_profile(&self, spec: &Map<String, Value>) -> Result<Value, ModelError> {
        self.mutate(None, |s| {
            let p = model::profile(get(spec, "name").as_str(), flag(get(spec, "autolife")))?;
            let id = p.get("id").unwrap().clone();
            profiles_mut(s).push(Value::Object(p.clone()));
            if flag(get(spec, "active")) {
                meta_mut(s).insert("activeProfileId".into(), id);
            }
            Ok(Value::Object(p))
        })
    }

    pub fn update_profile(&self, key: &str, patch: &Map<String, Value>) -> Result<Value, ModelError> {
        self.mutate(Some(key), |s| {
            let pi = profile_index(s, key)?;
            let pid = s["profiles"][pi]["id"].clone();
            {
                let p = &mut profiles_mut(s)[pi];
                if let Some(name) = get(patch, "name").as_str() {
                    let name = name.trim();
                    if name.is_empty() {
                        return err("profile name cannot be empty");
                    }
                    p.as_object_mut().unwrap().insert("name".into(), json!(name));
                }
                if let Some(a) = boolean(get(patch, "autolife")) {
                    p.as_object_mut().unwrap().insert("autolife".into(), Value::Bool(a));
                }
                p.as_object_mut()
                    .unwrap()
                    .insert("updatedAt".into(), json!(now_ms()));
            }
            if let Some(active) = boolean(get(patch, "active")) {
                let current_id = s["profiles"][pi]["id"].clone();
                let meta = meta_mut(s);
                if active {
                    meta.insert("activeProfileId".into(), pid);
                } else if meta.get("activeProfileId") == Some(&current_id) {
                    meta.remove("activeProfileId");
                }
            }
            Ok(s["profiles"][pi].clone())
        })
    }

    pub fn remove_profile(&self, key: &str) -> Result<Value, ModelError> {
        self.mutate(None, |s| {
            let pi = profile_index(s, key)?;
            let id = s["profiles"][pi]["id"].as_str().unwrap_or("").to_string();
            profiles_mut(s).remove(pi);
            let meta = meta_mut(s);
            if meta.get("activeProfileId").and_then(|v| v.as_str()) == Some(id.as_str()) {
                meta.remove("activeProfileId");
            }
            Ok(json!({"removed": id}))
        })
    }

    pub fn add_node(&self, profile: &str, spec: Map<String, Value>) -> Result<Value, ModelError> {
        self.mutate(Some(profile), |s| {
            let pi = profile_index(s, profile)?;
            let mut input = spec;
            if get(&input, "kind").as_str() == Some("block")
                && input.get("block").map(|v| v.is_null()).unwrap_or(true)
            {
                if let Some(bid) = get(&input, "blockId").as_str() {
                    let bi = block_index(s, bid)?;
                    input.insert(
                        "block".into(),
                        s["blocks"].as_array().unwrap()[bi].clone(),
                    );
                }
            }
            let n = Value::Object(model::node(&input)?);
            let kind = model::kind_of(&n).to_string();
            let key = model::node_key(&n);
            let nodes = s["profiles"][pi]["nodes"].as_array().cloned().unwrap_or_default();
            if matches!(kind.as_str(), "input" | "device" | "application" | "soundcard")
                && nodes
                    .iter()
                    .any(|other| model::node_key(other) == key)
            {
                let label = n["ref"]["name"]
                    .as_str()
                    .unwrap_or(&kind)
                    .to_string();
                return err(format!(
                    "节点已存在：{}（同设备/应用的节点不能重复添加）",
                    label
                ));
            }
            let p = &mut profiles_mut(s)[pi];
            p.as_object_mut()
                .unwrap()
                .insert("updatedAt".into(), json!(now_ms()));
            p["nodes"]
                .as_array_mut()
                .unwrap()
                .push(n.clone());
            Ok(n)
        })
    }

    pub fn update_node(
        &self,
        profile: &str,
        node: &str,
        patch_spec: &Map<String, Value>,
    ) -> Result<Value, ModelError> {
        self.mutate(Some(profile), |s| {
            let pi = profile_index(s, profile)?;
            let ni = node_index(&s["profiles"][pi], node)?;
            {
                let p = &mut profiles_mut(s)[pi];
                let mut n = p["nodes"][ni].as_object().cloned().unwrap();
                patch::apply(&mut n, patch_spec)?;
                p["nodes"][ni] = Value::Object(n);
                if patch_spec.contains_key("channels") || patch_spec.contains_key("inChannels") {
                    let mut po = p.as_object().cloned().unwrap();
                    model::prune(&mut po);
                    *p = Value::Object(po);
                }
                p.as_object_mut()
                    .unwrap()
                    .insert("updatedAt".into(), json!(now_ms()));
            }
            Ok(s["profiles"][pi]["nodes"][ni].clone())
        })
    }

    pub fn remove_node(&self, profile: &str, node: &str) -> Result<Value, ModelError> {
        self.mutate(Some(profile), |s| {
            let pi = profile_index(s, profile)?;
            let ni = node_index(&s["profiles"][pi], node)?;
            let id = s["profiles"][pi]["nodes"][ni]["id"]
                .as_str()
                .unwrap_or("")
                .to_string();
            let key = model::node_key(&s["profiles"][pi]["nodes"][ni]);
            let pid = s["profiles"][pi]["id"].as_str().unwrap_or("").to_string();
            let meta = meta_mut(s);
            let hidden = meta
                .entry("autoHidden".to_string())
                .or_insert_with(|| Value::Object(Map::new()));
            hidden
                .as_object_mut()
                .unwrap()
                .insert(format!("{}|{}", pid, key), json!(now_ms() + 60000));
            let p = &mut profiles_mut(s)[pi];
            p["nodes"].as_array_mut().unwrap().remove(ni);
            let mut po = p.as_object().cloned().unwrap();
            model::prune(&mut po);
            *p = Value::Object(po);
            p.as_object_mut()
                .unwrap()
                .insert("updatedAt".into(), json!(now_ms()));
            Ok(json!({"removed": id}))
        })
    }

    pub fn add_edge(&self, profile: &str, spec: &Map<String, Value>) -> Result<Value, ModelError> {
        self.mutate(Some(profile), |s| {
            let pi = profile_index(s, profile)?;
            let mut e = model::edge(spec)?;
            {
                let mut po = s["profiles"][pi].as_object().cloned().unwrap();
                model::validate_edge(&po, &mut e)?;
                *s["profiles"].as_array_mut().unwrap().get_mut(pi).unwrap() = Value::Object(po);
            }
            let e = Value::Object(e);
            let from_node = e["from"]["node"].as_str().unwrap_or("").to_string();
            let to_node = e["to"]["node"].as_str().unwrap_or("").to_string();
            let p = &mut profiles_mut(s)[pi];
            for n in p["nodes"].as_array_mut().unwrap() {
                let nid = n["id"].as_str().unwrap_or("");
                if (nid == from_node || nid == to_node)
                    && n["params"]["origin"].as_str() == Some("auto")
                {
                    n["params"]
                        .as_object_mut()
                        .unwrap()
                        .insert("pinned".into(), Value::Bool(true));
                }
            }
            p["edges"].as_array_mut().unwrap().push(e.clone());
            p.as_object_mut()
                .unwrap()
                .insert("updatedAt".into(), json!(now_ms()));
            Ok(e)
        })
    }

    pub fn update_edge(
        &self,
        profile: &str,
        edge: &str,
        patch: &Map<String, Value>,
    ) -> Result<Value, ModelError> {
        self.mutate(Some(profile), |s| {
            let pi = profile_index(s, profile)?;
            let ei = find_edge_index(&s["profiles"][pi], edge)?;
            if patch.contains_key("muted") {
                let muted = flag(get(patch, "muted"));
                let p = &s["profiles"][pi];
                let currently = flag(&p["edges"][ei]["muted"]);
                if currently && !muted {
                    let id = p["edges"][ei]["id"].as_str().unwrap_or("").to_string();
                    let to_node = p["edges"][ei]["to"]["node"]
                        .as_str()
                        .unwrap_or("")
                        .to_string();
                    let from_node = p["edges"][ei]["from"]["node"]
                        .as_str()
                        .unwrap_or("")
                        .to_string();
                    let others: Vec<Value> = p["edges"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .filter(|e| {
                            e["id"].as_str().map(|x| x != id.as_str()).unwrap_or(false)
                        })
                        .cloned()
                        .collect();
                    if model::reaches(&others, &to_node, &from_node) {
                        return err("unmuting this edge would create a feedback loop");
                    }
                    // 线材硬件回环：本边恢复后，声卡捕获端若能经图回到
                    // 同线材渲染端即成硬件环。
                    let mut with_edge = others.clone();
                    let mut candidate = p["edges"][ei].clone();
                    if let Some(o) = candidate.as_object_mut() {
                        o.insert("muted".into(), Value::Bool(false));
                    }
                    with_edge.push(candidate);
                    let nodes: Vec<Value> = p["nodes"].as_array().cloned().unwrap_or_default();
                    let node_refs: Vec<&Value> = nodes.iter().collect();
                    if model::cable_loop(&node_refs, &with_edge) {
                        return err("unmuting this edge would create a hardware feedback loop through the virtual cable");
                    }
                }
                let p = &mut profiles_mut(s)[pi];
                p["edges"][ei]
                    .as_object_mut()
                    .unwrap()
                    .insert("muted".into(), Value::Bool(muted));
            }
            let p = &mut profiles_mut(s)[pi];
            p.as_object_mut()
                .unwrap()
                .insert("updatedAt".into(), json!(now_ms()));
            Ok(p["edges"][ei].clone())
        })
    }

    pub fn remove_edge(&self, profile: &str, edge: &str) -> Result<Value, ModelError> {
        self.mutate(Some(profile), |s| {
            let pi = profile_index(s, profile)?;
            let ei = find_edge_index(&s["profiles"][pi], edge)?;
            let id = s["profiles"][pi]["edges"][ei]["id"]
                .as_str()
                .unwrap_or("")
                .to_string();
            let p = &mut profiles_mut(s)[pi];
            p["edges"].as_array_mut().unwrap().remove(ei);
            p.as_object_mut()
                .unwrap()
                .insert("updatedAt".into(), json!(now_ms()));
            Ok(json!({"removed": id}))
        })
    }

    pub fn undo(&self, forward: bool) -> Result<Value, ModelError> {
        let published;
        let result;
        {
            let mut inner = self.lock_engine();
            let index = {
                let ids: Vec<String> = inner.state["profiles"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|p| p["id"].as_str().unwrap_or("").to_string())
                    .collect();
                if forward {
                    inner.redo.iter().rposition(|e| ids.contains(&e.profile_id))
                } else {
                    inner.undo.iter().rposition(|e| ids.contains(&e.profile_id))
                }
            };
            let index = match index {
                Some(i) => i,
                None => {
                    let key = if forward { "redone" } else { "undone" };
                    return Ok(json!({
                        key: false,
                        "undoDepth": inner.undo.len(),
                        "redoDepth": inner.redo.len()
                    }));
                }
            };
            let entry = if forward {
                inner.redo[index].clone()
            } else {
                inner.undo[index].clone()
            };
            let mut draft = inner.state.clone();
            let pi = profile_index(&draft, &entry.profile_id)?;
            let inverse = UndoEntry {
                profile_id: entry.profile_id.clone(),
                profile: draft["profiles"][pi].clone(),
                at: 0,
            };
            draft["profiles"].as_array_mut().unwrap()[pi] = entry.profile.clone();
            if let Some(store) = &self.store {
                store.save(&draft)?;
            }
            inner.state = draft;
            inner.revision += 1;
            if forward {
                inner.redo.truncate(index);
                inner.undo.push(inverse);
            } else {
                inner.undo.truncate(index);
                inner.redo.push(inverse);
            }
            result = {
                let key = if forward { "redone" } else { "undone" };
                json!({
                    key: true,
                    "profileId": entry.profile_id,
                    "undoDepth": inner.undo.len(),
                    "redoDepth": inner.redo.len()
                })
            };
            published = snapshot_inner(&inner);
        }
        self.hub.publish("profiles", &published);
        self.graph_notify.notify_one();
        Ok(result)
    }

    pub fn preferences(&self) -> Value {
        let inner = self.lock_engine();
        Value::Object(preferences_in(&inner.state))
    }

    pub fn update_preferences(&self, patch: &Map<String, Value>) -> Result<Value, ModelError> {
        self.mutate(None, |s| {
            let mut p = preferences_in(s);
            for (key, _) in PREFERENCE_DEFAULTS {
                if let Some(v) = patch.get(*key) {
                    p.insert(key.to_string(), Value::Bool(flag(v)));
                }
            }
            meta_mut(s).insert("preferences".into(), Value::Object(p.clone()));
            Ok(Value::Object(p))
        })
    }

    /// AutoLife 最小集：默认设备补入 / 消失设备移除（auto、未连线、未 pinned、不在 autoHidden 窗）。
    /// desired 去重插入（node 工厂校验 + NodeKey 去重）。
    fn offer_spec(desired: &mut Vec<(String, Value)>, spec: Value) {
        if let Some(so) = spec.as_object() {
            if let Ok(n) = model::node(so) {
                let key = model::node_key(&Value::Object(n));
                if !desired.iter().any(|(k, _)| k == &key) {
                    desired.push((key, spec));
                }
            }
        }
    }

    pub fn reconcile_activity(&self, physical: &Value, apps: &Value) -> Result<Value, ModelError> {
        self.mutate(None, |s| {
            let now = now_ms();
            let mut desired: Vec<(String, Value)> = vec![];
            if let Some(cards) = physical["cards"].as_array() {
                for card in cards {
                    if flag(&card["default"]) || flag(&card["defaultInput"]) {
                        Self::offer_spec(&mut desired, json!({
                            "kind": "soundcard",
                            "device": card,
                            "channels": card["channels"].clone(),
                            "x": 780
                        }));
                    }
                }
            }
            for (list, kind, x) in [
                (&physical["inputs"], "input", 36),
                (&physical["outputs"], "device", 780),
            ] {
                if let Some(devices) = list.as_array() {
                    for d in devices {
                        // 线缆端点（已标 cardUid）以其声卡形态出现，防物理/虚拟重复
                        if flag(&d["default"]) && d.get("cardUid").is_none() {
                            Self::offer_spec(&mut desired, json!({
                                "kind": kind,
                                "device": d,
                                "channels": d["channels"].clone(),
                                "x": x
                            }));
                        }
                    }
                }
            }
            // 应用 AutoLife（对齐 C# ReconcileActivity）：发声/录音应用自动上画布，
            // 其占用端点以声卡形态加入；有应用播放时补默认输出。
            let show_self = preferences_in(s)
                .get("selfNode")
                .map(|v| flag(v))
                .unwrap_or(false);
            let endpoint_offer = |desired: &mut Vec<(String, Value)>, id: &str, input: bool| {
                let cards = physical["cards"].as_array().cloned().unwrap_or_default();
                if let Some(card) = cards.iter().find(|c| {
                    c[if input { "captureEndpointId" } else { "renderEndpointId" }]
                        .as_str()
                        == Some(id)
                }) {
                    Self::offer_spec(
                        desired,
                        json!({"kind": "soundcard", "device": card, "channels": card["channels"].clone(), "x": 780}),
                    );
                    return;
                }
                let list = if input { &physical["inputs"] } else { &physical["outputs"] };
                if let Some(d) = list.as_array().and_then(|a| a.iter().find(|d| d["id"].as_str() == Some(id))) {
                    Self::offer_spec(
                        desired,
                        json!({"kind": if input { "input" } else { "device" }, "device": d, "channels": d["channels"].clone(),
                               "x": if input { 36 } else { 780 }}),
                    );
                }
            };
            let mut playing = false;
            for app in apps.as_array().cloned().unwrap_or_default() {
                let name = app["name"].as_str().unwrap_or("").to_string();
                if !show_self
                    && matches!(
                        name.to_lowercase().as_str(),
                        "sonicanvas" | "sonicanvasd" | "sonicanvasd-rs" | "sc-audio-win" | "sonicanvas-cli"
                    )
                {
                    continue;
                }
                if !flag(&app["audioActive"]) && !flag(&app["recording"]) {
                    continue;
                }
                let recording = flag(&app["recording"]);
                let mut spec = json!({"kind": "application", "app": name, "x": if recording { 390 } else { 36 }});
                for key in ["platform", "pid", "executablePath", "processCreatedAt"] {
                    if !app[key].is_null() {
                        spec[key] = app[key].clone();
                    }
                }
                Self::offer_spec(&mut desired, spec);
                playing |= flag(&app["playing"]);
                for (list, is_input) in [(&app["inputDevices"], true), (&app["outputDevices"], false)] {
                    for e in list.as_array().cloned().unwrap_or_default() {
                        if let Some(id) = e.as_str() {
                            endpoint_offer(&mut desired, id, is_input);
                        }
                    }
                }
            }
            if playing {
                if let Some(outputs) = physical["outputs"].as_array() {
                    for d in outputs {
                        if flag(&d["default"]) && d.get("cardUid").is_none() {
                            if let Some(id) = d["id"].as_str() {
                                endpoint_offer(&mut desired, id, false);
                            }
                        }
                    }
                }
            }
            if profiles_mut(s).is_empty() && !desired.is_empty() {
                profiles_mut(s).push(Value::Object(model::profile(Some("Profile 1"), true)?));
            }
            {
                let mut hidden = s["meta"]["autoHidden"]
                    .as_object()
                    .cloned()
                    .unwrap_or_default();
                hidden.retain(|_, v| number(v).unwrap_or(0.0) > now as f64);
                meta_mut(s).insert("autoHidden".into(), Value::Object(hidden));
            }
            let active = s["meta"]["activeProfileId"]
                .as_str()
                .map(|v| v.to_string());
            let profile_count = s["profiles"].as_array().unwrap().len();
            let mut added = 0i64;
            let mut removed = 0i64;
            for pi in 0..s["profiles"].as_array().unwrap().len() {
                let pid = s["profiles"][pi]["id"].as_str().unwrap_or("").to_string();
                let mut p = s["profiles"][pi].clone();
                let nodes = p["nodes"].as_array().cloned().unwrap_or_default();
                let edges = p["edges"].as_array().cloned().unwrap_or_default();
                let wired = |id: &str| {
                    edges.iter().any(|e| {
                        e["from"]["node"].as_str() == Some(id)
                            || e["to"]["node"].as_str() == Some(id)
                    })
                };
                let hidden_has = |key: &str| {
                    s["meta"]["autoHidden"][format!("{}|{}", pid, key)]
                        .as_number()
                        .map(|v| v.as_f64().unwrap_or(0.0))
                        .unwrap_or(0.0)
                        > now as f64
                };
                let is_target = active.as_deref() == Some(pid.as_str())
                    || (active.is_none()
                        && profile_count == 1
                        && (flag(&p["autolife"]) || !nodes.is_empty()));
                let mut new_nodes = nodes.clone();
                if is_target {
                    for (key, raw) in &desired {
                        let existing = new_nodes
                            .iter()
                            .position(|n| model::node_key(n) == *key);
                        match existing {
                            Some(idx) => {
                                let kind = model::kind_of(&new_nodes[idx]).to_string();
                                if matches!(kind.as_str(), "input" | "soundcard")
                                    && !wired(
                                        new_nodes[idx]["id"].as_str().unwrap_or(""),
                                    )
                                    && rounded(&raw["channels"])
                                        != rounded(&new_nodes[idx]["channels"])
                                {
                                    let mut n =
                                        new_nodes[idx].as_object().cloned().unwrap();
                                    let mut patch_spec = Map::new();
                                    patch_spec.insert(
                                        "channels".into(),
                                        raw["channels"].clone(),
                                    );
                                    let _ = patch::apply(&mut n, &patch_spec);
                                    new_nodes[idx] = Value::Object(n);
                                }
                            }
                            None => {
                                if hidden_has(key) {
                                    continue;
                                }
                                let mut spec = raw.clone();
                                let x = rounded(&spec["x"]).unwrap_or(36);
                                let mut y = 36i64;
                                while new_nodes.iter().any(|n| {
                                    (rounded(&n["x"]).unwrap_or(0) - x).abs() < 260
                                        && (rounded(&n["y"]).unwrap_or(0) - y).abs() < 210
                                }) {
                                    y += 220;
                                }
                                let so = spec.as_object_mut().unwrap();
                                so.insert("y".into(), json!(y));
                                so.insert("origin".into(), json!("auto"));
                                if let Ok(n) = model::node(so) {
                                    new_nodes.push(Value::Object(n));
                                    added += 1;
                                }
                            }
                        }
                    }
                }
                // 移除消失设备/应用的 auto 节点。
                new_nodes.retain(|n| {
                    let id = n["id"].as_str().unwrap_or("").to_string();
                    let key = model::node_key(n);
                    let removable = matches!(
                        model::kind_of(n),
                        "input" | "device" | "application" | "soundcard"
                    ) && n["params"]["pinned"].as_bool() != Some(true)
                        && !wired(&id)
                        && !desired.iter().any(|(k, _)| k == &key)
                        && !hidden_has(&key)
                        && n["params"]["origin"].as_str() == Some("auto");
                    if removable {
                        removed += 1;
                        false
                    } else {
                        true
                    }
                });
                if new_nodes != nodes {
                    let po = p.as_object_mut().unwrap();
                    po.insert("nodes".into(), Value::Array(new_nodes));
                    po.insert("updatedAt".into(), json!(now_ms()));
                    s["profiles"].as_array_mut().unwrap()[pi] = p;
                }
            }
            Ok(json!({"added": added, "removed": removed}))
        })
    }

    // ---- Exchange.cs：块与导入导出 ----

    pub fn import_profile(&self, spec: &Map<String, Value>) -> Result<Value, ModelError> {
        self.mutate(None, |s| {
            let raw_nodes = spec
                .get("nodes")
                .and_then(|v| v.as_array())
                .ok_or_else(|| {
                    ModelError("invalid profile payload: expect {name?, nodes[], edges[]}".into())
                })?
                .clone();
            let raw_edges = spec
                .get("edges")
                .and_then(|v| v.as_array())
                .ok_or_else(|| {
                    ModelError("invalid profile payload: expect {name?, nodes[], edges[]}".into())
                })?
                .clone();
            if raw_nodes.len() > 200 || raw_edges.len() > 2000 {
                return err("profile too large: max 200 nodes / 2000 edges");
            }
            let mut name = spec
                .get("name")
                .and_then(|v| v.as_str())
                .map(|v| v.trim().to_string())
                .unwrap_or_else(|| "Imported".to_string());
            if name.is_empty() {
                name = "Imported".to_string();
            }
            let mut unique = name.clone();
            let mut counter = 2;
            while s["profiles"]
                .as_array()
                .unwrap()
                .iter()
                .any(|p| p["name"].as_str() == Some(unique.as_str()))
            {
                unique = format!("{} {}", name, counter);
                counter += 1;
            }
            let mut p = model::profile(Some(&unique), false)?;
            let mut ids: std::collections::HashMap<String, String> =
                std::collections::HashMap::new();
            let mut warnings: Vec<Value> = vec![];
            for raw in &raw_nodes {
                let r = match raw.as_object() {
                    Some(r) => r,
                    None => continue,
                };
                let old = match required(get(r, "id"), "node requires id") {
                    Ok(v) => v.to_string(),
                    Err(e) => {
                        warnings.push(json!({"sourceNodeId": get(r, "id"), "reason": e.0}));
                        continue;
                    }
                };
                if ids.contains_key(&old) {
                    warnings.push(json!({
                        "sourceNodeId": old,
                        "reason": format!("duplicate imported node id: {}", old)
                    }));
                    continue;
                }
                match restore_node(r) {
                    Ok(n) => {
                        let nid = n["id"].as_str().unwrap_or("").to_string();
                        if model::kind_of(&Value::Object(n.clone())) == "plugin"
                            && n["ref"]["format"].as_str() == Some("au")
                        {
                            warnings.push(json!({
                                "nodeId": nid,
                                "reason": "AU is macOS-only; select a Windows plugin before activation"
                            }));
                        }
                        if matches!(
                            model::kind_of(&Value::Object(n.clone())),
                            "input" | "device" | "soundcard" | "application"
                        ) && n["ref"]["platform"].as_str() != Some("windows")
                        {
                            warnings.push(json!({
                                "nodeId": nid,
                                "reason": "Confirm the Windows device/application binding before activation"
                            }));
                        }
                        ids.insert(old, nid);
                        p["nodes"].as_array_mut().unwrap().push(Value::Object(n));
                    }
                    Err(e) => {
                        warnings.push(json!({"sourceNodeId": get(r, "id"), "reason": e.0}));
                    }
                }
            }
            if !raw_nodes.is_empty() && ids.is_empty() {
                return err("no valid nodes in profile payload");
            }
            for raw in &raw_edges {
                let f = getv(getv(raw, "from"), "node").as_str().unwrap_or("").to_string();
                let t = getv(getv(raw, "to"), "node").as_str().unwrap_or("").to_string();
                let (fi, ti) = match (ids.get(&f), ids.get(&t)) {
                    (Some(fi), Some(ti)) => (fi.clone(), ti.clone()),
                    _ => {
                        warnings.push(json!({
                            "sourceEdgeId": raw["id"],
                            "reason": "edge references skipped node"
                        }));
                        continue;
                    }
                };
                let mut input = raw.as_object().cloned().unwrap_or_default();
                if input.get_mut("from").and_then(|v| v.as_object_mut()).is_none()
                    || input.get_mut("to").and_then(|v| v.as_object_mut()).is_none()
                {
                    warnings.push(json!({
                        "sourceEdgeId": raw["id"],
                        "reason": "edge requires from:{node,ch} and to:{node,ch}"
                    }));
                    continue;
                }
                input
                    .get_mut("from")
                    .unwrap()
                    .as_object_mut()
                    .unwrap()
                    .insert("node".into(), json!(fi));
                input
                    .get_mut("to")
                    .unwrap()
                    .as_object_mut()
                    .unwrap()
                    .insert("node".into(), json!(ti));
                match model::edge(&input)
                    .and_then(|mut e| model::validate_edge(&p, &mut e).map(|_| e))
                {
                    Ok(e) => p["edges"].as_array_mut().unwrap().push(Value::Object(e)),
                    Err(er) => {
                        warnings.push(json!({"sourceEdgeId": raw["id"], "reason": er.0}));
                    }
                }
            }
            if !warnings.is_empty() {
                p.insert("importWarnings".into(), Value::Array(warnings));
            }
            let out = Value::Object(p.clone());
            profiles_mut(s).push(Value::Object(p));
            Ok(out)
        })
    }

    pub fn list_blocks(&self) -> Value {
        let inner = self.lock_engine();
        Value::Array(
            inner.state["blocks"]
                .as_array()
                .unwrap()
                .iter()
                .map(|b| {
                    json!({
                        "id": b["id"],
                        "name": b["name"],
                        "createdAt": b["createdAt"],
                        "nodes": b["nodes"].as_array().map(|a| a.len()).unwrap_or(0),
                        "inputs": b["inputs"].as_array().map(|a| a.len()).unwrap_or(0),
                        "outputs": b["outputs"].as_array().map(|a| a.len()).unwrap_or(0),
                        "midiIns": b["midiIns"].as_array().map(|a| a.len()).unwrap_or(0),
                    })
                })
                .collect(),
        )
    }

    pub fn get_block(&self, key: &str) -> Result<Value, ModelError> {
        let inner = self.lock_engine();
        let bi = block_index(&inner.state, key)?;
        Ok(inner.state["blocks"][bi].clone())
    }

    pub fn save_block(
        &self,
        profile: &str,
        node_ids: Vec<String>,
        name: Option<&str>,
    ) -> Result<Value, ModelError> {
        self.mutate(Some(profile), |s| {
            let name = name.unwrap_or("").trim().to_string();
            if name.is_empty() {
                return err("Block 名称不能为空");
            }
            if node_ids.is_empty() {
                return err("至少选择一个节点");
            }
            let pi = profile_index(s, profile)?;
            let mut selected: Vec<String> = node_ids.clone();
            selected.sort();
            selected.dedup();
            let mut nodes: Vec<Value> = vec![];
            for id in &selected {
                let ni = node_index(&s["profiles"][pi], id)?;
                let n = s["profiles"][pi]["nodes"][ni].clone();
                if !model::INNER_KINDS.contains(&model::kind_of(&n)) {
                    let label = n["params"]["name"]
                        .as_str()
                        .or_else(|| n["ref"]["name"].as_str())
                        .unwrap_or(model::kind_of(&n))
                        .to_string();
                    return err(format!(
                        "「{}」不能进入 Block（仅 {})；设备/应用/MIDI 设备是全局资源，Block v1 不嵌套）",
                        label,
                        model::INNER_KINDS.join("/")
                    ));
                }
                nodes.push(n);
            }
            let min_x = nodes
                .iter()
                .map(|n| rounded(&n["x"]).unwrap_or(0))
                .min()
                .unwrap_or(0);
            let min_y = nodes
                .iter()
                .map(|n| rounded(&n["y"]).unwrap_or(0))
                .min()
                .unwrap_or(0);
            for n in nodes.iter_mut() {
                let x = rounded(&n["x"]).unwrap_or(0) - min_x;
                let y = rounded(&n["y"]).unwrap_or(0) - min_y;
                let no = n.as_object_mut().unwrap();
                no.insert("x".into(), json!(x));
                no.insert("y".into(), json!(y));
                if let Some(params) = no.get_mut("params").and_then(|v| v.as_object_mut()) {
                    params.remove("origin");
                    params.remove("pinned");
                }
            }
            let selected_set: std::collections::HashSet<String> =
                selected.iter().cloned().collect();
            let mut edges: Vec<Value> = s["profiles"][pi]["edges"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|e| {
                    let f = e["from"]["node"].as_str().unwrap_or("").to_string();
                    let t = e["to"]["node"].as_str().unwrap_or("").to_string();
                    selected_set.contains(&f) && selected_set.contains(&t)
                })
                .cloned()
                .collect();
            for e in edges.iter_mut() {
                let eo = e.as_object_mut().unwrap();
                eo.entry("muted".to_string())
                    .or_insert(Value::Bool(false));
            }
            let mut b = Map::new();
            b.insert("id".into(), json!(id("blk")));
            b.insert("name".into(), json!(name));
            b.insert("nodes".into(), Value::Array(nodes));
            b.insert("edges".into(), Value::Array(edges));
            b.insert("createdAt".into(), json!(now_ms()));
            derive_ports(&mut b);
            let out = Value::Object(b.clone());
            s["blocks"].as_array_mut().unwrap().push(Value::Object(b));
            Ok(out)
        })
    }

    pub fn import_block(&self, spec: &Map<String, Value>) -> Result<Value, ModelError> {
        self.mutate(None, |s| {
            let nodes = spec
                .get("nodes")
                .and_then(|v| v.as_array())
                .ok_or_else(|| ModelError("invalid block payload: expect {name, nodes[], edges[]}".into()))?
                .clone();
            let edges = spec
                .get("edges")
                .and_then(|v| v.as_array())
                .ok_or_else(|| ModelError("invalid block payload: expect {name, nodes[], edges[]}".into()))?
                .clone();
            if nodes.len() > 50 || edges.len() > 500 {
                return err("block too large: max 50 nodes / 500 edges");
            }
            let mut name = spec
                .get("name")
                .and_then(|v| v.as_str())
                .map(|v| v.trim().to_string())
                .unwrap_or_else(|| "Block".to_string());
            if name.is_empty() {
                name = "Block".to_string();
            }
            let mut unique = name.clone();
            let mut counter = 2;
            while s["blocks"]
                .as_array()
                .unwrap()
                .iter()
                .any(|b| b["name"].as_str() == Some(unique.as_str()))
            {
                unique = format!("{} {}", name, counter);
                counter += 1;
            }
            let mut b = Map::new();
            b.insert("id".into(), json!(id("blk")));
            b.insert("name".into(), json!(unique));
            b.insert("nodes".into(), Value::Array(vec![]));
            b.insert("edges".into(), Value::Array(vec![]));
            b.insert("createdAt".into(), json!(now_ms()));
            let mut node_ids: std::collections::HashSet<String> =
                std::collections::HashSet::new();
            for raw in &nodes {
                let n = raw
                    .as_object()
                    .ok_or_else(|| ModelError("expected JSON object".into()))?;
                if !model::INNER_KINDS.contains(&model::kind_of(raw)) {
                    return err(format!(
                        "Block 内不允许 {} 节点（仅 {}）",
                        model::kind_of(raw),
                        model::INNER_KINDS.join("/")
                    ));
                }
                let nid = required(get(n, "id"), "Block node requires id")?.to_string();
                if !node_ids.insert(nid.clone()) {
                    return err(format!("duplicate Block node id: {}", nid));
                }
                restore_node(n)?; // 仅校验，保留原 id/坐标供端口引用
                b["nodes"].as_array_mut().unwrap().push(raw.clone());
            }
            let mut block_obj = b.clone();
            for raw in &edges {
                let from = raw["from"]["node"].as_str().unwrap_or("");
                let to = raw["to"]["node"].as_str().unwrap_or("");
                if !node_ids.contains(from) || !node_ids.contains(to) {
                    continue;
                }
                let eo = raw.as_object().cloned().unwrap_or_default();
                let mut e = model::edge(&eo)?;
                model::validate_edge(&block_obj, &mut e)?;
                b["edges"].as_array_mut().unwrap().push(Value::Object(e));
                block_obj = b.clone();
            }
            derive_ports(&mut b);
            let out = Value::Object(b.clone());
            s["blocks"].as_array_mut().unwrap().push(Value::Object(b));
            Ok(out)
        })
    }

    pub fn remove_block(&self, key: &str) -> Result<Value, ModelError> {
        self.mutate(None, |s| {
            let bi = block_index(s, key)?;
            let id = s["blocks"][bi]["id"].as_str().unwrap_or("").to_string();
            s["blocks"].as_array_mut().unwrap().remove(bi);
            Ok(json!({"removed": id}))
        })
    }

    pub fn dissolve_block(&self, profile: &str, key: &str) -> Result<Value, ModelError> {
        self.mutate(Some(profile), |s| {
            let pi = profile_index(s, profile)?;
            let ni = node_index(&s["profiles"][pi], key)?;
            let block_node_id = s["profiles"][pi]["nodes"][ni]["id"]
                .as_str()
                .unwrap_or("")
                .to_string();
            let id = block_node_id.clone();
            if model::kind_of(&s["profiles"][pi]["nodes"][ni]) != "block" {
                return err("只有 Block 节点可以解散");
            }
            let def = s["profiles"][pi]["nodes"][ni]["block"].clone();
            let def = def.as_object().cloned().unwrap_or_default();
            let mut ids: std::collections::HashMap<String, String> =
                std::collections::HashMap::new();
            let mut placed: Vec<Value> = vec![];
            let mut added: Vec<Value> = vec![];
            let block_x = rounded(&s["profiles"][pi]["nodes"][ni]["x"]).unwrap_or(0);
            let block_y = rounded(&s["profiles"][pi]["nodes"][ni]["y"]).unwrap_or(0);
            for raw in def["nodes"].as_array().cloned().unwrap_or_default() {
                let mut inner = raw.as_object().cloned().unwrap_or_default();
                let old = inner["id"].as_str().unwrap_or("").to_string();
                let next = crate::j::id("nd");
                ids.insert(old, next.clone());
                inner.insert("id".into(), json!(next));
                inner
                    .get_mut("params")
                    .and_then(|v| v.as_object_mut())
                    .map(|p| {
                        p.insert("origin".into(), json!("manual"));
                        p.insert("pinned".into(), Value::Bool(true));
                    });
                inner.insert(
                    "x".into(),
                    json!(block_x + rounded(&inner["x"]).unwrap_or(0)),
                );
                inner.insert(
                    "y".into(),
                    json!(block_y + rounded(&inner["y"]).unwrap_or(0)),
                );
                placed.push(Value::Object(inner));
            }
            for raw in def["edges"].as_array().cloned().unwrap_or_default() {
                let mut e = raw.as_object().cloned().unwrap_or_default();
                e.insert("id".into(), json!(crate::j::id("ed")));
                let map = |side: &str, e: &mut Map<String, Value>| {
                    if let Some(v) = e.get_mut(side) {
                        let old = v["node"].as_str().unwrap_or("").to_string();
                        v["node"] = json!(ids.get(&old).cloned().unwrap_or_default());
                    }
                };
                map("from", &mut e);
                map("to", &mut e);
                added.push(Value::Object(e));
            }
            let port =
                |field: &str, ch: i64| -> Option<Value> {
                    if ch < 0 {
                        return None;
                    }
                    let ports = def.get(field).and_then(|v| v.as_array())?;
                    if ch as usize >= ports.len() {
                        return None;
                    }
                    let p = &ports[ch as usize];
                    let node = p["node"].as_str()?;
                    let mapped = ids.get(node)?;
                    Some(json!({"node": mapped, "ch": rounded(&p["ch"]).unwrap_or(0)}))
                };
            let mut retained: Vec<Value> = vec![];
            for raw in s["profiles"][pi]["edges"]
                .as_array()
                .cloned()
                .unwrap_or_default()
            {
                let mut e = raw.as_object().cloned().unwrap_or_default();
                let from = e["from"]["node"].as_str() == Some(id.as_str());
                let to = e["to"]["node"].as_str() == Some(id.as_str());
                if !from && !to {
                    retained.push(Value::Object(e));
                    continue;
                }
                e.insert("id".into(), json!(crate::j::id("ed")));
                if from {
                    let ch = rounded(&e["from"]["ch"]).unwrap_or(-1);
                    let midi = flag(get(&e, "midi"));
                    if midi {
                        continue;
                    }
                    match port("outputs", ch) {
                        Some(p) => {
                            e.insert("from".into(), p);
                        }
                        None => continue,
                    }
                }
                if to && flag(get(&e, "midi")) {
                    if let Some(mi) = def.get("midiIns").and_then(|v| v.as_array()) {
                        for m in mi {
                            let node = m["node"].as_str().unwrap_or("");
                            if let Some(mapped) = ids.get(node) {
                                let mut fan = e.clone();
                                fan.insert("id".into(), json!(crate::j::id("ed")));
                                fan.insert(
                                    "to".into(),
                                    json!({"node": mapped, "ch": 0}),
                                );
                                added.push(Value::Object(fan));
                            }
                        }
                    }
                    continue;
                }
                if to {
                    let ch = rounded(&e["to"]["ch"]).unwrap_or(-1);
                    match port("inputs", ch) {
                        Some(p) => {
                            e.insert("to".into(), p);
                        }
                        None => continue,
                    }
                }
                added.push(Value::Object(e));
            }
            let p = &mut profiles_mut(s)[pi];
            p["nodes"].as_array_mut().unwrap().remove(ni);
            for inner in &placed {
                p["nodes"].as_array_mut().unwrap().push(inner.clone());
            }
            for e in &added {
                retained.push(e.clone());
            }
            let po = p.as_object_mut().unwrap();
            po.insert("edges".into(), Value::Array(retained));
            po.insert("updatedAt".into(), json!(now_ms()));
            let node_ids: Vec<Value> = placed
                .iter()
                .map(|n| n["id"].clone())
                .collect();
            Ok(json!({"removed": id, "nodes": node_ids}))
        })
    }
}

/// 存量图迁移（对齐 macOS Engine.swift）：分离器输出统一为 4 单声道 stem / 2 立体声进，
/// 补齐默认节点名与档位，并剪除挂在已不存在端口（ch ≥ 4）上的旧连线。
fn migrate_separator_nodes(state: &mut Value) {
    let Some(profiles) = state.get_mut("profiles").and_then(|v| v.as_array_mut()) else {
        return;
    };
    for profile in profiles.iter_mut() {
        let Some(po) = profile.as_object_mut() else {
            continue;
        };
        let mut changed = false;
        if let Some(nodes) = po.get_mut("nodes").and_then(|v| v.as_array_mut()) {
            for node in nodes.iter_mut() {
                if node.get("kind").and_then(|v| v.as_str()) != Some("separator") {
                    continue;
                }
                if let Some(no) = node.as_object_mut() {
                    if rounded(no.get("channels").unwrap_or(&Value::Null)) != Some(4) {
                        no.insert("channels".into(), json!(4));
                        changed = true;
                    }
                    if rounded(no.get("inChannels").unwrap_or(&Value::Null)) != Some(2) {
                        no.insert("inChannels".into(), json!(2));
                        changed = true;
                    }
                    let params = no
                        .entry("params".to_string())
                        .or_insert_with(|| Value::Object(Map::new()));
                    if let Some(po_params) = params.as_object_mut() {
                        let name_empty = po_params
                            .get("name")
                            .and_then(|v| v.as_str())
                            .map(|s| s.trim().is_empty())
                            .unwrap_or(true);
                        if name_empty {
                            po_params.insert("name".into(), json!(model::label("separator")));
                            changed = true;
                        }
                        let preset_valid = po_params
                            .get("sepPreset")
                            .and_then(|v| v.as_str())
                            .map(|s| model::SEPARATOR_PRESETS.contains(&s))
                            .unwrap_or(false);
                        if !preset_valid {
                            po_params.insert("sepPreset".into(), json!("balanced"));
                            changed = true;
                        }
                    }
                }
            }
        }
        if changed {
            model::prune(po);
        }
    }
}

/// 从持久化 Node 重建创建 spec（导入用）。
fn restore_node(raw: &Map<String, Value>) -> Result<Map<String, Value>, ModelError> {
    let raw = &Value::Object(raw.clone());
    let mut spec = raw
        .get("params")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    for key in [
        "kind",
        "channels",
        "inChannels",
        "ref",
        "block",
        "x",
        "y",
        "replacementBackup",
    ] {
        if let Some(v) = raw.get(key) {
            if !v.is_null() {
                spec.insert(key.into(), v.clone());
            }
        }
    }
    let name = getv(getv(raw, "params"), "name")
        .as_str()
        .or_else(|| getv(getv(raw, "ref"), "name").as_str())
        .map(|v| v.to_string());
    if let Some(name) = name {
        spec.insert("name".into(), Value::String(name));
    }
    if getv(getv(raw, "ref"), "virtual").as_bool() == Some(true) {
        spec.insert("virtual".into(), Value::Bool(true));
    }
    model::node(&spec)
}

/// 从节点布局推导 Block 的输入/输出/MIDI 端口表。
pub fn derive_ports(block: &mut Map<String, Value>) {
    let edges: Vec<Value> = block
        .get("edges")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let mut nodes: Vec<&Value> = block["nodes"]
        .as_array()
        .map(|a| a.iter().collect())
        .unwrap_or_default();
    nodes.sort_by_key(|n| {
        (
            rounded(&n["y"]).unwrap_or(0),
            rounded(&n["x"]).unwrap_or(0),
        )
    });
    let mut inputs: Vec<Value> = vec![];
    let mut outputs: Vec<Value> = vec![];
    let mut midi: Vec<Value> = vec![];
    let occupied = |side: &str, node: &str, ch: i64, midi_edge: bool| -> bool {
        edges.iter().any(|e| {
            if flag(getv(e, "midi")) != midi_edge {
                return false;
            }
            let port = match e.get(side).and_then(|v| v.as_object()) {
                Some(p) => p,
                None => return false,
            };
            let pn = match port.get("node").and_then(|v| v.as_str()) {
                Some(v) => v,
                None => return false,
            };
            pn == node
                && rounded(port.get("ch").unwrap_or(&Value::Null)).unwrap_or(-1) == ch
        })
    };
    for n in nodes {
        let id = n["id"].as_str().unwrap_or("").to_string();
        for ch in 0..model::in_ports(n) {
            if inputs.len() < 8 && !occupied("to", &id, ch, false) {
                inputs.push(json!({"node": id, "ch": ch}));
            }
        }
        for ch in 0..model::out_ports(n) {
            if outputs.len() < 8 && !occupied("from", &id, ch, false) {
                outputs.push(json!({"node": id, "ch": ch}));
            }
        }
        if model::midi_in(n) > 0
            && !edges.iter().any(|e| {
                flag(getv(e, "midi")) && e["to"]["node"].as_str() == Some(id.as_str())
            })
        {
            midi.push(json!({"node": id}));
        }
    }
    block.insert("inputs".into(), Value::Array(inputs));
    block.insert("outputs".into(), Value::Array(outputs));
    block.insert("midiIns".into(), Value::Array(midi));
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn separator_node_has_four_outputs_and_stereo_input() {
        let eng = RoutingEngine::new(None, Arc::new(EventHub::new()), Arc::new(Notify::new()))
            .unwrap();
        let profile = eng
            .add_profile(json!({"name": "test"}).as_object().unwrap())
            .unwrap();
        let pid = profile["id"].as_str().unwrap();

        let sep = eng
            .add_node(pid, json!({"kind": "separator"}).as_object().unwrap().clone())
            .unwrap();
        assert_eq!(sep["kind"], "separator");
        assert_eq!(sep["channels"], 4);
        assert_eq!(sep["inChannels"], 2);
        assert_eq!(sep["params"]["name"], "分离器");
        assert_eq!(sep["params"]["sepPreset"], "balanced");
        assert_eq!(model::out_ports(&sep), 4);
        assert_eq!(model::in_ports(&sep), 2);

        // Patch sepPreset succeeds (including saver); invalid preset errors.
        let sid = sep["id"].as_str().unwrap();
        let updated = eng
            .update_node(pid, sid, json!({"sepPreset": "saver"}).as_object().unwrap())
            .unwrap();
        assert_eq!(updated["params"]["sepPreset"], "saver");
        assert!(eng
            .update_node(pid, sid, json!({"sepPreset": "invalid"}).as_object().unwrap())
            .is_err());

        // Channels / inChannels are locked on separator.
        let locked = eng
            .update_node(
                pid,
                sid,
                json!({"channels": 2, "inChannels": 4}).as_object().unwrap(),
            )
            .unwrap();
        assert_eq!(locked["channels"], 4);
        assert_eq!(locked["inChannels"], 2);
    }

    #[test]
    fn persisted_separator_migrates_to_four_channels_and_prunes_stale_edges() {
        let mut state = json!({
            "version": model::VERSION,
            "blocks": [],
            "meta": {},
            "profiles": [{
                "id": "prf_1",
                "name": "legacy",
                "nodes": [
                    {"id": "sep_1", "type": "processor", "kind": "separator", "channels": 8, "inChannels": 4, "params": {"name": ""}},
                    {"id": "dev_1", "type": "output", "kind": "device", "channels": 8, "inChannels": 8, "params": {"name": "out"}}
                ],
                "edges": [
                    {"id": "e0", "from": {"node": "sep_1", "ch": 0}, "to": {"node": "dev_1", "ch": 0}},
                    {"id": "e3", "from": {"node": "sep_1", "ch": 3}, "to": {"node": "dev_1", "ch": 3}},
                    {"id": "e4", "from": {"node": "sep_1", "ch": 4}, "to": {"node": "dev_1", "ch": 4}}
                ]
            }]
        });
        migrate_separator_nodes(&mut state);
        let p = &state["profiles"][0];
        assert_eq!(p["nodes"][0]["channels"], 4);
        assert_eq!(p["nodes"][0]["inChannels"], 2);
        assert_eq!(p["nodes"][0]["params"]["name"], "分离器");
        assert_eq!(p["nodes"][0]["params"]["sepPreset"], "balanced");
        let edges = p["edges"].as_array().unwrap();
        assert_eq!(edges.len(), 2);
        assert!(edges.iter().all(|e| e["from"]["ch"].as_i64().unwrap() < 4));
    }
}
