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
    execution_id: String,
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
    if !bool::from(request.token.as_bytes().ct_eq(app.token.as_bytes())) ||
        !valid_id(&request.execution_id) { return; }
    let id = request.execution_id;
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
