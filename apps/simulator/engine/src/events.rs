//! The camera's event stream: `wssession.cgi` hands out a one-use token, and
//! `/vapix/ws-data-stream?wssession=TOKEN&sources=events` speaks the VAPIX events protocol.
//!
//! A client sends `events:configure` with topic filters; each is acknowledged. The simulator
//! raises two events, as the camera does:
//!
//! - PTZ Move (`tns1:PTZController/tnsaxis:Move`): `is_moving` 1 when pan, tilt or zoom starts
//!   moving and 0 when it stops.
//! - Day/night (`tns1:VideoSource/tnsaxis:DayNightVision`): `day` 1 when the IR cut filter goes
//!   in and 0 when it comes out. It's a stateful (property) event, so a subscription gets the
//!   current state at once, then each change.
//!
//! Other topics (heartbeat…) are accepted and stay silent.
use crate::server::App;
use axum::{
    extract::{
        Query, State,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use std::{collections::HashSet, sync::Mutex};

const PTZ_MOVE: &str = "tns1:PTZController/tnsaxis:Move";
const DAY_NIGHT: &str = "tns1:VideoSource/tnsaxis:DayNightVision";
/// Tokens issued and not yet used. A client fetches a fresh one per connection.
#[derive(Default)]
pub struct Sessions(Mutex<HashSet<String>>);

pub(crate) async fn session(State(app): State<App>) -> Response {
    let token = format!("{:016x}{:016x}", random(), random());
    let mut tokens = app.shared.events.0.lock().unwrap();
    // Bound the set: a client that never connects shouldn't grow it forever.
    if tokens.len() >= 256 {
        tokens.clear();
    }
    tokens.insert(token.clone());
    (
        [
            (header::CONTENT_TYPE, "text/plain"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        token,
    )
        .into_response()
}

#[derive(serde::Deserialize)]
pub(crate) struct StreamQuery {
    wssession: Option<String>,
    sources: Option<String>,
}

pub(crate) async fn stream(
    State(app): State<App>,
    Query(q): Query<StreamQuery>,
    ws: WebSocketUpgrade,
) -> Response {
    let known = q
        .wssession
        .as_ref()
        .is_some_and(|t| app.shared.events.0.lock().unwrap().remove(t));
    if !known {
        return (StatusCode::UNAUTHORIZED, "Unknown or used wssession token").into_response();
    }
    if !q
        .sources
        .as_deref()
        .unwrap_or("")
        .split(',')
        .any(|s| s == "events")
    {
        return (StatusCode::BAD_REQUEST, "Only sources=events is supported").into_response();
    }
    ws.on_upgrade(move |socket| events(socket, app))
}

async fn events(mut socket: WebSocket, app: App) {
    let mut moving = app.shared.moving.subscribe();
    moving.mark_unchanged();
    let mut day = app.shared.day.subscribe();
    day.mark_unchanged();
    let mut topics = Topics::default();
    loop {
        let notify = tokio::select! {
            incoming = socket.recv() => {
                let text = match incoming {
                    Some(Ok(Message::Text(t))) => t.to_string(),
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => return,
                    Some(Ok(_)) => continue,
                };
                let (reply, initial) = match configure(&text) {
                    Ok((context, subscribed)) => {
                        // A new day/night subscription is told the state it starts in.
                        let initial = (subscribed.day_night && !topics.day_night).then(|| day_night(*day.borrow()));
                        topics = subscribed;
                        (json!({"apiVersion": "1.0", "context": context, "method": "events:configure", "data": {}}), initial)
                    }
                    Err((context, message)) => (json!({
                        "apiVersion": "1.0", "context": context, "method": "events:configure",
                        "error": {"code": 400, "message": message},
                    }), None),
                };
                if socket.send(Message::Text(reply.to_string().into())).await.is_err() {
                    return;
                }
                match initial {
                    Some(n) => n,
                    None => continue,
                }
            }
            changed = moving.changed() => {
                if changed.is_err() {
                    return;
                }
                let is_moving = *moving.borrow_and_update();
                if !topics.ptz {
                    continue;
                }
                notification(
                    &format!("{PTZ_MOVE}/Channel_1"),
                    json!({"PTZConfigurationToken": "1"}),
                    json!({"is_moving": if is_moving { "1" } else { "0" }}),
                )
            }
            changed = day.changed() => {
                if changed.is_err() {
                    return;
                }
                let is_day = *day.borrow_and_update();
                if !topics.day_night {
                    continue;
                }
                day_night(is_day)
            }
        };
        if socket
            .send(Message::Text(notify.to_string().into()))
            .await
            .is_err()
        {
            return;
        }
    }
}

/// The topics a client's filters cover.
#[derive(Default, Clone, Copy)]
struct Topics {
    ptz: bool,
    day_night: bool,
}

fn notification(topic: &str, source: Value, data: Value) -> Value {
    let timestamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64);
    json!({
        "apiVersion": "1.0",
        "method": "events:notify",
        "params": {"notification": {
            "topic": topic,
            "timestamp": timestamp,
            "message": {"source": source, "key": {}, "data": data},
        }},
    })
}

fn day_night(day: bool) -> Value {
    notification(
        DAY_NIGHT,
        json!({"VideoSourceConfigurationToken": "1"}),
        json!({"day": if day { "1" } else { "0" }}),
    )
}

/// Reads an `events:configure` request: its context, and the topics it subscribes to.
fn configure(text: &str) -> Result<(Value, Topics), (Value, String)> {
    let request: Value = serde_json::from_str(text).map_err(|e| (Value::Null, e.to_string()))?;
    let context = request.get("context").cloned().unwrap_or(Value::Null);
    if request.get("method").and_then(Value::as_str) != Some("events:configure") {
        return Err((context, "Only events:configure is supported".into()));
    }
    let filters = request
        .pointer("/params/eventFilterList")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            (
                context.clone(),
                "params.eventFilterList is required".to_owned(),
            )
        })?;
    let topics: Vec<&str> = filters
        .iter()
        .filter_map(|f| f.get("topicFilter").and_then(Value::as_str))
        .collect();
    let covers =
        |topic: &str, parent: &str| topics.iter().any(|t| t.starts_with(topic) || *t == parent);
    Ok((
        context,
        Topics {
            ptz: covers(PTZ_MOVE, "tns1:PTZController//."),
            day_night: covers(DAY_NIGHT, "tns1:VideoSource//."),
        },
    ))
}

fn random() -> u64 {
    use std::hash::{BuildHasher, Hasher};
    let mut h = std::collections::hash_map::RandomState::new().build_hasher();
    h.write_u128(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos()),
    );
    h.finish()
}
