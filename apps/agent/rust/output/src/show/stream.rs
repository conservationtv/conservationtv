//! A layer of the show an output's OBS is driven by, as a vignette stream. One the studio API composes is followed by
//! WebSocket: the show's object sends one JSON stream message per frame, the bootstrap (setup, then the latest update)
//! first on every connection, which is all a reconnect needs. Each upgrade is signed as the agent's device, as every
//! call to the studio API is; the API refuses it (404) until the layer has been composed, and then this keeps dialling,
//! with backoff. A stream composed elsewhere is followed by the transport it was added with, unsigned, as the device's
//! signature is for the studio API alone: by WebSocket the same way, and by server-sent events or polling by vignette's
//! own (`vignette_target::stream::connect`).

use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use conservationtv_agent_sdk::versions::system_spec_v4::SystemShowLayersItemTransport;
use conservationtv_studio_sdk::DeviceIdentity;
use futures_util::StreamExt as _;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest as _;
use tokio_util::sync::CancellationToken;
use vignette_target::stream::{
    DEFAULT_POLL_INTERVAL, MessageStream, Snapshot, StreamError, StreamMessage, StreamRetry,
    Transport, connect, decode_message,
};

use super::ctv_stream::CTV_STREAM;

/// The first wait before redialling, doubled per failure up to the most.
const INITIAL_DELAY: Duration = Duration::from_millis(500);
const MAXIMUM_DELAY: Duration = Duration::from_secs(10);

/// Each snapshot as it goes by.
pub type OnSnapshot = Arc<dyn Fn(&Snapshot) + Send + Sync>;

/// What a layer's stream is let place: everything, or nothing of the organisation's exposures (`ctv-stream`), for a
/// stream composed elsewhere played by a runtime whose `ctv-stream` plugin serves every layer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Places {
    Anything,
    NoExposures,
}

/// A stream to follow.
pub struct ShowStream {
    /// Its address: `https:` or `http:`, or for a WebSocket `wss:` or `ws:` too.
    pub url: String,
    pub transport: SystemShowLayersItemTransport,
    /// Who to sign each WebSocket upgrade as, for the studio API; unsigned without it.
    pub identity: Option<Arc<DeviceIdentity>>,
    /// Given each snapshot as it goes by.
    pub on_snapshot: Option<OnSnapshot>,
    /// With [`Places::NoExposures`], every `ctv-stream` source is taken out of each snapshot, and the items placing it.
    pub places: Places,
}

type Messages = mpsc::Sender<Result<StreamMessage, StreamError>>;

/// `stream`'s messages, for a target to follow, until `cancel` fires or the target drops them.
pub fn show_stream(stream: ShowStream, cancel: CancellationToken) -> MessageStream {
    let (sender, receiver) = mpsc::channel(16);
    tokio::spawn(async move {
        tokio::select! {
            () = follow(stream, sender) => {}
            () = cancel.cancelled() => {}
        }
    });
    MessageStream::from_receiver(receiver)
}

/// Every message from the show, redialling whenever a connection ends, until the receiver goes. The wait before each
/// redial doubles while connections deliver nothing (a show not composed yet is refused), and starts over once one
/// does.
async fn follow(stream: ShowStream, sender: Messages) {
    let mut attempt: u32 = 0;
    loop {
        let mut delivered = false;
        let ended = match stream.transport {
            SystemShowLayersItemTransport::Websocket => {
                stream.socket(&sender, &mut delivered).await
            }
            SystemShowLayersItemTransport::Sse => {
                stream.read(Transport::Sse, &sender, &mut delivered).await
            }
            SystemShowLayersItemTransport::Poll => {
                let transport = Transport::Poll {
                    interval: DEFAULT_POLL_INTERVAL,
                };
                stream.read(transport, &sender, &mut delivered).await
            }
        };
        match ended {
            Ok(true) => {}
            // The target let go of the stream.
            Ok(false) => return,
            Err(error) => tracing::warn!("Following the show failed: {error:#}"),
        }
        if sender.is_closed() {
            return;
        }
        attempt = if delivered {
            1
        } else {
            attempt.saturating_add(1)
        };
        let delay = INITIAL_DELAY
            .saturating_mul(2u32.saturating_pow(attempt.saturating_sub(1)))
            .min(MAXIMUM_DELAY);
        tokio::time::sleep(delay).await;
    }
}

/// `url` as the WebSocket it is dialled as: `wss:` for `https:` or `wss:`, `ws:` otherwise.
fn socket_url(url: &str) -> anyhow::Result<String> {
    let mut socket = url::Url::parse(url)?;
    let scheme = if matches!(socket.scheme(), "https" | "wss") {
        "wss"
    } else {
        "ws"
    };
    socket
        .set_scheme(scheme)
        .map_err(|()| anyhow::anyhow!("{url} can't be dialled as a WebSocket"))?;
    Ok(socket.to_string())
}

impl ShowStream {
    /// One socket's messages, passed on until it closes: `Ok(false)` once the receiver has gone. A frame that is not a
    /// stream message ends it.
    async fn socket(&self, sender: &Messages, delivered: &mut bool) -> anyhow::Result<bool> {
        let mut request = socket_url(&self.url)?.into_client_request()?;
        if let Some(identity) = &self.identity {
            // Signed as the URL is given, which for the studio API is its `https:` (`http:`) address: a `GET` with an
            // empty body.
            let unsigned = http::Request::builder()
                .method(http::Method::GET)
                .uri(&self.url)
                .body(Bytes::new())?;
            let signed = identity
                .sign(unsigned)
                .map_err(|error| anyhow::anyhow!("{error}"))?;
            for (name, value) in signed.headers() {
                if name != http::header::HOST {
                    request.headers_mut().insert(name.clone(), value.clone());
                }
            }
        }
        let (mut socket, _) = tokio_tungstenite::connect_async(request).await?;
        while let Some(frame) = socket.next().await {
            let text = match frame? {
                Message::Text(text) => text.to_string(),
                Message::Binary(bytes) => String::from_utf8(bytes.to_vec())?,
                Message::Close(_) => break,
                _ => continue,
            };
            let message = decode_message(&text)?;
            *delivered = true;
            if !self.pass(message, sender).await {
                return Ok(false);
            }
        }
        Ok(true)
    }

    /// The stream read by one of vignette's own transports, which reconnects by itself and ends only at something that
    /// is not a stream message: `Ok(false)` once the receiver has gone.
    async fn read(
        &self,
        transport: Transport,
        sender: &Messages,
        delivered: &mut bool,
    ) -> anyhow::Result<bool> {
        anyhow::ensure!(
            self.identity.is_none(),
            "the studio API's streams are followed by WebSocket alone"
        );
        let mut messages = connect(&self.url, transport, StreamRetry::default())?;
        while let Some(message) = messages.next().await {
            let message = message?;
            *delivered = true;
            if !self.pass(message, sender).await {
                return Ok(false);
            }
        }
        Ok(true)
    }

    /// Passes a message on, as this stream may place it: `false` once the receiver has gone.
    async fn pass(&self, mut message: StreamMessage, sender: &Messages) -> bool {
        if let StreamMessage::UpdateMessage(update) = &mut message {
            if self.places == Places::NoExposures {
                without_exposures(&mut update.snapshot);
            }
            if let Some(on_snapshot) = &self.on_snapshot {
                on_snapshot(&update.snapshot);
            }
        }
        sender.send(Ok(message)).await.is_ok()
    }
}

/// The snapshot without its `ctv-stream` sources, or the items placing them.
fn without_exposures(snapshot: &mut Snapshot) {
    let exposures: HashSet<String> = snapshot
        .sources
        .iter()
        .filter(|source| source.kind.as_str() == CTV_STREAM)
        .map(|source| source.id.clone())
        .collect();
    if exposures.is_empty() {
        return;
    }
    snapshot
        .sources
        .retain(|source| !exposures.contains(&source.id));
    for scene in &mut snapshot.scenes {
        scene
            .items
            .retain(|item| !exposures.contains(&item.source_id));
    }
}

#[cfg(test)]
mod tests {
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    use tokio::net::TcpListener;

    use super::*;

    /// A stream's first messages, whose one update places a colour and one of the organisation's exposures.
    fn bootstrap() -> [serde_json::Value; 2] {
        let canvas = serde_json::json!({ "width": 1920, "height": 1080 });
        let size = serde_json::json!({ "width": 1920, "height": 1080 });
        let rect = serde_json::json!({ "x": 0, "y": 0, "width": 1920, "height": 1080 });
        let item = |id: &str| {
            serde_json::json!({
                "id": id,
                "sourceId": id,
                "frame": rect,
                "visible": true,
                "opacity": 1,
                "rotation": 0,
                "placement": {
                    "destination": rect,
                    "sourceCrop": { "top": 0, "right": 0, "bottom": 0, "left": 0 },
                    "alignment": { "horizontal": "center", "vertical": "center" },
                    "fit": "stretch"
                }
            })
        };
        [
            serde_json::json!({
                "kind": "setup",
                "id": "elsewhere",
                "canvas": canvas,
                "assets": { "version": "1", "entries": [] },
                "serve": {}
            }),
            serde_json::json!({
                "kind": "update",
                "snapshot": {
                    "id": "elsewhere",
                    "revision": 1,
                    "canvas": canvas,
                    "sources": [
                        { "id": "colour", "kind": "color", "props": { "color": "#ff0000" }, "size": size },
                        { "id": "camera", "kind": CTV_STREAM, "props": {}, "size": size }
                    ],
                    "scenes": [{ "id": "main", "items": [item("colour"), item("camera")] }]
                }
            }),
        ]
    }

    /// Answers every request with `body`, and hangs up.
    async fn serve(content_type: &'static str, body: String) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut request = [0; 4096];
                let _ = socket.read(&mut request).await;
                let length = body.len();
                let answer = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n{body}"
                );
                let _ = socket.write_all(answer.as_bytes()).await;
            }
        });
        format!("http://{address}/show")
    }

    /// Follows `url` as a layer composed elsewhere, and checks its first messages: nothing of the organisation's.
    async fn follows(url: String, transport: SystemShowLayersItemTransport) {
        let cancel = CancellationToken::new();
        let stream = ShowStream {
            url,
            transport,
            identity: None,
            on_snapshot: None,
            places: Places::NoExposures,
        };
        let mut messages = show_stream(stream, cancel.clone());
        let mut next = async || {
            tokio::time::timeout(Duration::from_secs(5), messages.next())
                .await
                .expect("a message in time")
                .expect("the stream goes on")
                .expect("a stream message")
        };
        assert!(matches!(next().await, StreamMessage::SetupMessage(_)));
        let StreamMessage::UpdateMessage(update) = next().await else {
            panic!("the update follows the setup");
        };
        let sources: Vec<&str> = update
            .snapshot
            .sources
            .iter()
            .map(|source| source.id.as_str())
            .collect();
        assert_eq!(sources, ["colour"]);
        assert_eq!(update.snapshot.scenes[0].items.len(), 1);
        cancel.cancel();
    }

    #[tokio::test]
    async fn a_stream_from_elsewhere_is_followed_by_polling() {
        let document = serde_json::Value::from(bootstrap().to_vec()).to_string();
        let url = serve("application/json", document).await;
        follows(url, SystemShowLayersItemTransport::Poll).await;
    }

    #[tokio::test]
    async fn a_stream_from_elsewhere_is_followed_by_server_sent_events() {
        let [setup, update] = bootstrap();
        let snapshot = &update["snapshot"];
        let events = format!("event: setup\ndata: {setup}\n\nevent: update\ndata: {snapshot}\n\n");
        let url = serve("text/event-stream", events).await;
        follows(url, SystemShowLayersItemTransport::Sse).await;
    }
}
