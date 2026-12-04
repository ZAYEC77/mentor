use serde_json::{json, Value};
use tokio::sync::broadcast;

#[derive(Clone)]
pub struct EventBus {
    sender: broadcast::Sender<Value>,
}

impl EventBus {
    pub fn new() -> Self {
        Self { sender: broadcast::channel(128).0 }
    }
    pub fn subscribe(&self) -> broadcast::Receiver<Value> {
        self.sender.subscribe()
    }
    pub fn emit(&self, kind: &str, session_id: Option<&str>, execution_id: Option<&str>) {
        // Invalidation messages are deliberately metadata-only. HTTP snapshots
        // remain authoritative; no command, output, or credentials enter the bus.
        let _ = self.sender.send(json!({
            "type": kind, "session_id": session_id, "execution_id": execution_id
        }));
    }
}

pub struct ExecutionEvents {
    pub bus: EventBus,
    pub session_id: Option<String>,
    pub execution_id: String,
}

impl ExecutionEvents {
    pub fn emit(&self, kind: &str) {
        self.bus.emit(kind, self.session_id.as_deref(), Some(&self.execution_id));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn events_are_bounded_and_report_lag() {
        let bus = EventBus::new();
        let mut rx = bus.subscribe();
        bus.emit("session.created", Some("session"), None);
        assert_eq!(rx.recv().await.unwrap(), json!({"type":"session.created","session_id":"session","execution_id":null}));
        for _ in 0..256 { bus.emit("execution.output", None, Some("execution")); }
        assert!(matches!(rx.recv().await, Err(broadcast::error::RecvError::Lagged(_))));
    }
}
