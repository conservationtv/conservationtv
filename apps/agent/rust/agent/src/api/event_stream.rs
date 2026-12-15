//! What the agent API follows as Server-Sent Events (a camera's state, the agent's logs): each event as it comes, a
//! `ping` when nothing has for a while, so a reader that has gone is noticed by the write failing, and an end after a
//! while, so no stream is left open for good. The reader going away drops the body (which iroh-http does when the
//! peer stops reading, or its connection closes), and that stops everything here: what is followed is followed only
//! while someone reads it.

use std::convert::Infallible;
use std::time::Duration;

use axum::body::Body;
use axum::response::{IntoResponse, Response};
use bytes::Bytes;
use futures_util::{Stream, StreamExt};
use http::{HeaderValue, StatusCode, header};
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;

/// How often a quiet stream says it is still there.
const HEARTBEAT: Duration = Duration::from_secs(15);
/// How long a stream lasts before its reader is to ask again.
const LIFETIME: Duration = Duration::from_secs(10 * 60);

/// One event of a stream: what it is called, and its data, on one line.
pub struct ServerSentEvent {
    pub event: &'static str,
    pub data: String,
}

fn frame(event: &str, data: &str) -> Bytes {
    Bytes::from(format!("event: {event}\ndata: {data}\n\n"))
}

/// The events as a `text/event-stream` response, ended when they do, after [`LIFETIME`], or when its reader goes.
pub fn event_stream(events: impl Stream<Item = ServerSentEvent> + Send + 'static) -> Response {
    let (frames, body) = mpsc::channel::<Result<Bytes, Infallible>>(16);
    tokio::spawn(async move {
        let events = events;
        tokio::pin!(events);
        let lifetime = tokio::time::sleep(LIFETIME);
        tokio::pin!(lifetime);
        let mut heartbeat =
            tokio::time::interval_at(tokio::time::Instant::now() + HEARTBEAT, HEARTBEAT);
        loop {
            let next = tokio::select! {
                () = frames.closed() => return,
                () = &mut lifetime => return,
                _ = heartbeat.tick() => frame("ping", ""),
                event = events.next() => match event {
                    Some(ServerSentEvent { event, data }) => frame(event, &data),
                    None => return,
                },
            };
            if frames.send(Ok(next)).await.is_err() {
                return;
            }
        }
    });
    let mut response =
        (StatusCode::OK, Body::from_stream(ReceiverStream::new(body))).into_response();
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/event-stream"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}
