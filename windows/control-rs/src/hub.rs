// SPDX-License-Identifier: MIT
// SSE 事件总线。移植自 windows/control/EventHub.cs。
use serde_json::Value;
use tokio::sync::broadcast;

#[derive(Clone)]
pub struct Frame {
    pub event: String,
    pub revision: Option<i64>,
    pub data: String,
}

pub struct EventHub {
    tx: broadcast::Sender<Frame>,
}

impl EventHub {
    pub fn new() -> EventHub {
        let (tx, _) = broadcast::channel(128);
        EventHub { tx }
    }

    pub fn publish(&self, name: &str, value: &Value) {
        let revision = if name == "profiles" {
            value.get("revision").and_then(|v| v.as_i64())
        } else {
            None
        };
        let data = serde_json::to_string(value).unwrap_or_else(|_| "null".into());
        let _ = self.tx.send(Frame {
            event: name.to_string(),
            revision,
            data,
        });
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Frame> {
        self.tx.subscribe()
    }
}
