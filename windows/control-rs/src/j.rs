// SPDX-License-Identifier: MIT
// JSON / 时间 / 随机工具，语义对齐 C# windows/control/Json.cs 的 J 扩展。
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::sync::atomic::{AtomicI64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

pub type Obj = Map<String, Value>;

/// 取字段；缺失与 JSON null 一致地返回 Value::Null。
pub fn get<'a>(m: &'a Obj, key: &str) -> &'a Value {
    m.get(key).unwrap_or(&Value::Null)
}

pub fn getv<'a>(v: &'a Value, key: &str) -> &'a Value {
    v.get(key).unwrap_or(&Value::Null)
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn entropy() -> Vec<u8> {
    static COUNTER: AtomicI64 = AtomicI64::new(0);
    let mut h = Sha256::new();
    h.update(COUNTER.fetch_add(1, Ordering::Relaxed).to_le_bytes());
    h.update(now_ms().to_le_bytes());
    if let Ok(d) = SystemTime::now().duration_since(UNIX_EPOCH) {
        h.update(d.subsec_nanos().to_le_bytes());
    }
    h.update(std::process::id().to_le_bytes());
    h.finalize().to_vec()
}

fn hex_lower(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{:02x}", b)).collect()
}

pub fn rand_hex(n: usize) -> String {
    hex_lower(&entropy()[..n.min(32)])
}

pub fn id(prefix: &str) -> String {
    format!("{}_{}", prefix, hex_lower(&entropy()[..5]))
}

pub fn boolean(v: &Value) -> Option<bool> {
    if let Some(b) = v.as_bool() {
        return Some(b);
    }
    number(v).map(|d| d != 0.0)
}

pub fn flag(v: &Value) -> bool {
    boolean(v).unwrap_or(false)
}

pub fn number(v: &Value) -> Option<f64> {
    if let Some(b) = v.as_bool() {
        return Some(if b { 1.0 } else { 0.0 });
    }
    if let Some(d) = v.as_f64() {
        return if d.is_finite() { Some(d) } else { None };
    }
    if let Some(s) = v.as_str() {
        let t = s.trim();
        if t.is_empty() {
            return None;
        }
        return t.parse::<f64>().ok().filter(|d| d.is_finite());
    }
    None
}

pub fn rounded(v: &Value) -> Option<i64> {
    let d = number(v)?;
    if d < i32::MIN as f64 || d > i32::MAX as f64 {
        return None;
    }
    Some(d.round() as i64)
}

pub fn coerced(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => Some(s.clone()),
        Value::Number(_) | Value::Bool(_) => Some(v.to_string()),
        _ => None,
    }
}

pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        other => !matches!(
            other.to_string().as_str(),
            "false" | "0" | "\"\"" | "[]" | "{}"
        ),
    }
}

pub fn clamp(v: &Value, fallback: f64, low: f64, high: f64) -> f64 {
    let d = number(v).unwrap_or(fallback);
    d.max(low).min(high)
}

pub fn required<'a>(v: &'a Value, msg: &str) -> Result<&'a str, crate::model::ModelError> {
    match v.as_str() {
        Some(s) if !s.is_empty() => Ok(s),
        _ => Err(crate::model::ModelError(msg.to_string())),
    }
}

// ---- UTC 时间格式化（无 chrono 依赖） ----

fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as i64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn utc_parts() -> (i64, i64, i64, i64, i64, i64, u32) {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let secs = now.as_secs() as i64;
    let days = secs.div_euclid(86400);
    let sod = secs.rem_euclid(86400);
    let (y, mo, d) = civil_from_days(days);
    (y, mo, d, sod / 3600, (sod % 3600) / 60, sod % 60, now.subsec_nanos())
}

/// yyyyMMdd-HHmmss（UTC）
pub fn stamp_now() -> String {
    let (y, mo, d, h, mi, s, _) = utc_parts();
    format!("{:04}{:02}{:02}-{:02}{:02}{:02}", y, mo, d, h, mi, s)
}

/// ISO-8601，7 位小数秒，Z 结尾（对齐 .NET DateTimeOffset.ToString("O") 截断形态）
pub fn iso_now() -> String {
    let (y, mo, d, h, mi, s, nanos) = utc_parts();
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:07}Z",
        y,
        mo,
        d,
        h,
        mi,
        s,
        nanos / 100
    )
}
