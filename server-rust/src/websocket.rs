use super::{App, execution_snapshot, valid_id};
use axum::{
    extract::{State, ws::{Message, WebSocket, WebSocketUpgrade}},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use serde_json::json;
use std::{sync::Arc, time::Duration};
use subtle::ConstantTimeEq;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Subscribe {
    token: String,
    execution_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum ClientMessage {
    Subscribe { execution_id: String },
    Unsubscribe { execution_id: String },
    Ping,
    SubscribeEvents,
    UnsubscribeEvents,
}

pub async fn upgrade(State(app): State<Arc<App>>, ws: WebSocketUpgrade) -> Response {
    let Ok(permit) = app.ws_slots.clone().try_acquire_owned() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    ws.max_message_size(16384).max_frame_size(16384).on_upgrade(move |socket| async move {
        let _permit = permit;
        stream(socket, app).await;
    })
}

async fn send(socket: &mut WebSocket, value: serde_json::Value) -> bool {
    matches!(tokio::time::timeout(Duration::from_secs(5),
        socket.send(Message::Text(value.to_string()))).await, Ok(Ok(())))
}

async fn stream(mut socket: WebSocket, app: Arc<App>) {
    // Browser WebSocket cannot set Authorization headers. Authenticate before
    // exposing any state; credentials never appear in URL or subprotocol.
    let Ok(Some(Ok(Message::Text(text)))) = tokio::time::timeout(
        Duration::from_secs(5), socket.recv()).await else { return; };
    let Ok(request) = serde_json::from_str::<Subscribe>(&text) else { return; };
    if !bool::from(request.token.as_bytes().ct_eq(app.token.as_bytes())) { return; }
    let Some(id) = request.execution_id else { multiplex(socket, app).await; return; };
    if !valid_id(&id) { return; }
    // Subscribe before reading the snapshot; watch coalesces changes without
    // dropping terminal state or building an unbounded per-client queue.
    let mut changes = app.controls.lock().await.get(&id).map(|c| c.2.subscribe());
    loop {
        if let Some(rx) = changes.as_mut() { rx.borrow_and_update(); }
        let Some(snapshot) = execution_snapshot(&app, &id).await else {
            send(&mut socket, json!({"type":"error","error":"Not found"})).await;
            return;
        };
        let terminal = snapshot["status"] != "running";
        if !send(&mut socket, json!({"type":"execution.snapshot","execution":snapshot})).await || terminal { return; }
        let Some(rx) = changes.as_mut() else { return; };
        tokio::select! {
            // If the sender is dropped, read the authoritative final snapshot.
            _ = rx.changed() => {},
            message = socket.recv() => {
                match message {
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => {},
                    _ => return,
                }
            },
            // Bound idle socket lifetime; clients can reconnect via HTTP/WS.
            _ = tokio::time::sleep(Duration::from_secs(35)) => return,
        }
    }
}

 
// At most eight running subscriptions per socket. Each watcher owns only a
// watch receiver; notifications coalesce into a bounded set of dirty IDs.
async fn multiplex(mut socket: WebSocket, app: Arc<App>) {
    use std::collections::{HashMap, HashSet};
    use tokio::{sync::Notify, task::JoinHandle};
    let dirty = Arc::new(std::sync::Mutex::new(HashSet::<String>::new()));
    let notify = Arc::new(Notify::new());
    struct Watchers(HashMap<String, JoinHandle<()>>);
    impl Drop for Watchers {
        fn drop(&mut self) { for task in self.0.values() { task.abort(); } }
    }
    let mut watchers = Watchers(HashMap::new());
    let mut event_rx = app.events.subscribe();
    let mut events_enabled = false;
    if !send(&mut socket, json!({"type":"ready"})).await { return; }
    let mut heartbeat = tokio::time::interval(Duration::from_secs(15));
    heartbeat.tick().await;
    let mut last_message = std::time::Instant::now();
    loop {
        tokio::select! {
            message = socket.recv() => {
                let request = match message {
                    Some(Ok(Message::Text(text))) => {
                        last_message = std::time::Instant::now();
                        match serde_json::from_str::<ClientMessage>(&text) {
                            Ok(request) => request,
                            Err(_) => return,
                        }
                    }
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => {
                        last_message = std::time::Instant::now(); continue;
                    }
                    _ => return,
                };
                match request {
                    ClientMessage::SubscribeEvents => {
                        event_rx = app.events.subscribe();
                        events_enabled = true;
                        if !send(&mut socket, json!({"type":"state.invalidated"})).await { return; }
                    }
                    ClientMessage::UnsubscribeEvents => { events_enabled = false; }
                    ClientMessage::Ping => {
                        if !send(&mut socket, json!({"type":"pong"})).await { return; }
                    }
                    ClientMessage::Unsubscribe { execution_id } => {
                        if let Some(task) = watchers.0.remove(&execution_id) { task.abort(); }
                        dirty.lock().unwrap().remove(&execution_id);
                    }
                    ClientMessage::Subscribe { execution_id: id } => {
                        if !valid_id(&id) { return; }
                        if !watchers.0.contains_key(&id) && watchers.0.len() >= 8 {
                            if !send(&mut socket, json!({"type":"error","execution_id":id,"error":"Subscription limit reached"})).await { return; }
                            continue;
                        }
                        if let Some(task) = watchers.0.remove(&id) { task.abort(); }
                        let changes = app.controls.lock().await.get(&id).map(|c| c.2.subscribe());
                        let Some(snapshot) = execution_snapshot(&app, &id).await else {
                            if !send(&mut socket, json!({"type":"error","execution_id":id,"error":"Not found"})).await { return; }
                            continue;
                        };
                        let running = snapshot["status"] == "running";
                        if !send(&mut socket, json!({"type":"execution.snapshot","execution":snapshot})).await { return; }
                        if running {
                            if let Some(mut rx) = changes {
                                let (dirty, notify, id) = (dirty.clone(), notify.clone(), id.clone());
                                let key = id.clone();
                                watchers.0.insert(key, tokio::spawn(async move {
                                    loop {
                                        let result = rx.changed().await;
                                        dirty.lock().unwrap().insert(id.clone());
                                        notify.notify_one();
                                        if result.is_err() { break; }
                                    }
                                }));
                            }
                        }
                    }
                }
            }
            event = event_rx.recv(), if events_enabled => {
                let message = match event {
                    Ok(value) => value,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => json!({"type":"state.invalidated"}),
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => return,
                };
                if !send(&mut socket, message).await { return; }
            }
            _ = notify.notified() => {
                let ids = std::mem::take(&mut *dirty.lock().unwrap());
                for id in ids {
                    if !watchers.0.contains_key(&id) { continue; }
                    let snapshot = execution_snapshot(&app, &id).await;
                    let terminal = snapshot.as_ref().is_none_or(|v| v["status"] != "running");
                    let message = match snapshot {
                        Some(v) => json!({"type":"execution.snapshot","execution":v}),
                        None => json!({"type":"error","execution_id":id,"error":"Not found"}),
                    };
                    if !send(&mut socket, message).await { return; }
                    if terminal { if let Some(task) = watchers.0.remove(&id) { task.abort(); } }
                }
            }
            _ = heartbeat.tick() => {
                if last_message.elapsed() >= Duration::from_secs(45) { return; }
                if !send(&mut socket, json!({"type":"heartbeat"})).await { return; }
            }
        }
    }
}
