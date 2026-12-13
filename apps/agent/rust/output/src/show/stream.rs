//! A layer of the show an output's OBS is driven by, as a vignette stream: the studio API's show object sends one JSON
//! stream message per WebSocket frame, the bootstrap (setup, then the latest update) first on every connection, which
//! is all a reconnect needs. Each upgrade to the studio API is signed as the agent's device, as every call to it is; the
//! API refuses it (404) until the layer has been composed, and then this keeps dialling, with backoff. A stream composed
//! elsewhere is dialled the same way, unsigned: the device's signature is for the studio API alone.

use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use conservationtv_studio_sdk::DeviceIdentity;
use futures_util::{SinkExt as _, StreamExt as _};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest as _;
use tokio_util::sync::CancellationToken;
use vignette_target::stream::{
    MessageStream, Snapshot, StreamError, StreamMessage, decode_message,
};

use super::ctv_stream::CTV_STREAM;

/// The first wait before redialling, doubled per failure up to the most.
const INITIAL_DELAY: Duration = Duration::from_millis(500);
const MAXIMUM_DELAY: Duration = Duration::from_secs(10);

/// How often a quiet socket is pinged, and how long it may stay silent (no message, no pong) before it is taken for
/// dead and dialled again. A socket can die without either end hearing of it, and the show's object keeps sending
/// into it; without this, nothing notices until the connection is reset, which can be most of two hours on.
const PING_EVERY: Duration = Duration::from_secs(20);
const SILENT_FOR: Duration = Duration::from_secs(60);

/// Each snapshot as it goes by.
pub type OnSnapshot = Arc<dyn Fn(&Snapshot) + Send + Sync>;

/// Each update's revision as it arrives, before anything is taken out of it: what the show's object sent.
pub type OnRevision = Arc<dyn Fn(i64) + Send + Sync>;

/// What a layer's stream tells its follower as it goes by.
#[derive(Clone, Default)]
pub struct Taps {
    pub snapshot: Option<OnSnapshot>,
    pub revision: Option<OnRevision>,
}

/// What a layer's stream is let place: everything, or nothing of the organisation's exposures (`ctv-stream`), for a
/// stream composed elsewhere played by a runtime whose `ctv-stream` plugin serves every layer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Places {
    Anything,
    NoExposures,
}

/// The stream at `url` (its `https:` or `http:` address, or `wss:` or `ws:`), for a target to follow: signed as
/// `identity`, for the studio API, or unsigned without it; with each snapshot and revision passed to `taps` as it goes
/// by.
/// Dialled until `cancel` fires or the target drops the stream. With [`Places::NoExposures`], every `ctv-stream`
/// source is taken out of each snapshot, and the items placing it.
pub fn show_stream(
    url: String,
    identity: Option<Arc<DeviceIdentity>>,
    taps: Taps,
    places: Places,
    cancel: CancellationToken,
) -> MessageStream {
    let (sender, receiver) = mpsc::channel(16);
    tokio::spawn(async move {
        tokio::select! {
            () = follow(url, identity, taps, places, sender) => {}
            () = cancel.cancelled() => {}
        }
    });
    MessageStream::from_receiver(receiver)
}

/// Every message from the show, redialling whenever the socket closes, until the receiver goes. The wait before each
/// redial doubles while connections deliver nothing (a show not composed yet is refused), and starts over once one
/// does.
async fn follow(
    url: String,
    identity: Option<Arc<DeviceIdentity>>,
    taps: Taps,
    places: Places,
    sender: mpsc::Sender<Result<StreamMessage, StreamError>>,
) {
    let mut attempt: u32 = 0;
    loop {
        let mut delivered = false;
        match connection(
            &url,
            identity.as_deref(),
            &taps,
            places,
            &sender,
            &mut delivered,
        )
        .await
        {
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

/// One socket's messages, passed on until it closes: `Ok(false)` once the receiver has gone. A frame that is not a
/// stream message ends it.
async fn connection(
    url: &str,
    identity: Option<&DeviceIdentity>,
    taps: &Taps,
    places: Places,
    sender: &mpsc::Sender<Result<StreamMessage, StreamError>>,
    delivered: &mut bool,
) -> anyhow::Result<bool> {
    let mut request = socket_url(url)?.into_client_request()?;
    if let Some(identity) = identity {
        // Signed as the URL is given, which for the studio API is its `https:` (`http:`) address: a `GET` with an
        // empty body.
        let unsigned = http::Request::builder()
            .method(http::Method::GET)
            .uri(url)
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
    let mut ping = tokio::time::interval_at(tokio::time::Instant::now() + PING_EVERY, PING_EVERY);
    ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut heard = tokio::time::Instant::now();
    loop {
        let frame = tokio::select! {
            frame = socket.next() => frame,
            _ = ping.tick() => {
                if heard.elapsed() >= SILENT_FOR {
                    anyhow::bail!("the show sent nothing, not even a pong, for {} s", SILENT_FOR.as_secs());
                }
                socket.send(Message::Ping(Bytes::new())).await?;
                continue;
            }
        };
        let Some(frame) = frame else { break };
        // Anything at all, a pong included, says the socket is alive.
        heard = tokio::time::Instant::now();
        let text = match frame? {
            Message::Text(text) => text.to_string(),
            Message::Binary(bytes) => String::from_utf8(bytes.to_vec())?,
            Message::Close(_) => break,
            _ => continue,
        };
        let mut message = decode_message(&text)?;
        if let (StreamMessage::UpdateMessage(update), Some(on_revision)) =
            (&message, &taps.revision)
        {
            on_revision(update.snapshot.revision);
        }
        if places == Places::NoExposures
            && let StreamMessage::UpdateMessage(update) = &mut message
        {
            without_exposures(&mut update.snapshot);
        }
        *delivered = true;
        if let (StreamMessage::UpdateMessage(update), Some(on_snapshot)) =
            (&message, &taps.snapshot)
        {
            on_snapshot(&update.snapshot);
        }
        if sender.send(Ok(message)).await.is_err() {
            return Ok(false);
        }
    }
    Ok(true)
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
