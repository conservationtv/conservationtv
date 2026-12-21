//! The agent's place at its organisation's controller (the studio API's src/control/host.ts): one WebSocket, kept open
//! for as long as the agent runs (`deviceController.follow`, signed as the agent's device), on which it is heard
//! every [`HEARD_EVERY`] and told when to ask for its configuration.
//!
//! Being heard is what holding work rests on: an agent the controller has not heard for 10 s is taken as gone, and a
//! standby takes over what it held. What it sends says which it is: `ping` from an agent that only holds work, which
//! the API answers without waking the controller, and `watch` from one told it stands by for something
//! (`{"type":"role","watch":true}`), which the controller acts on: that is how a standby comes to take over.
//!
//! An agent that stands by for nothing still sends `watch` in place of a `ping` now and then, as often as its role says
//! (`tick`): with nobody standing by, that is the controller's clock, on which it notices agents that have gone.
//!
//! The agent asks for its configuration whenever the socket opens (it may have been away while things changed, and may
//! no longer hold what it did) and whenever it is told to (`{"type":"configuration"}`: something that concerns it
//! changed, a takeover included); otherwise it asks only every few minutes (system/configuration.rs). Whenever the
//! socket opens it also reads which versions the API serves, since a deploy is what most often closed the last one,
//! and does whatever else waits on being heard (`attended`): what the agent reports holds for as long as it is heard,
//! so having been away it says everything again, and registers its gateway's endpoints again.
//!
//! A socket that goes unanswered for [`UNANSWERED`], or closes, is dialled again, at once and then every few seconds.
//! Nothing the agent runs stops meanwhile: without the controller nothing is decided, so nothing changes.

use std::sync::Arc;
use std::time::{Duration, Instant};

use bytes::Bytes;
use ctv_agent_core::{Cancel, Ctx};
use futures_util::{SinkExt as _, StreamExt as _};
use serde::Deserialize;
use tokio::sync::Notify;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest as _;

/// How often the agent is heard. The controller allows 10 s of silence.
const HEARD_EVERY: Duration = Duration::from_secs(3);
/// How long without an answer before the socket is taken as dead and dialled again.
const UNANSWERED: Duration = Duration::from_secs(8);
/// How long dialling may take.
const DIAL: Duration = Duration::from_secs(5);
/// How long to wait before dialling again: this, doubled each time up to [`REDIAL_MAXIMUM`], from the second try on.
const REDIAL: Duration = Duration::from_secs(1);
const REDIAL_MAXIMUM: Duration = Duration::from_secs(5);
/// A socket open this long was working: the next dial after it is made at once.
const WORKED: Duration = Duration::from_secs(10);

/// What the controller sends.
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum Told {
    /// Whether the agent stands by for anything, and so sends `watch` every time; and how often, in seconds, it sends
    /// `watch` when it doesn't.
    Role {
        watch: bool,
        #[serde(default)]
        tick: Option<u64>,
    },
    /// Ask for the configuration now.
    Configuration,
    #[serde(other)]
    Other,
}

/// What else is done whenever the socket opens.
pub type Attended = Arc<dyn Fn() + Send + Sync>;

/// Attend the controller until `stop`, waking `ask` whenever the configuration should be asked for, and calling
/// `attended` whenever the socket opens.
pub async fn attend_controller(ctx: Ctx, ask: Arc<Notify>, attended: Attended, stop: Cancel) {
    let mut failures = 0u32;
    while !stop.is_cancelled() {
        let started = Instant::now();
        let ended = stop
            .run_until_cancelled(session(&ctx, &ask, &attended))
            .await;
        let Some(ended) = ended else { return };
        if let Err(error) = ended {
            tracing::warn!(error = %format!("{error:#}"), "The controller's socket ended");
        }
        failures = if started.elapsed() >= WORKED {
            0
        } else {
            failures.saturating_add(1)
        };
        if failures == 0 {
            continue;
        }
        let delay = REDIAL
            .saturating_mul(2u32.saturating_pow(failures.saturating_sub(1)))
            .min(REDIAL_MAXIMUM);
        tokio::select! {
            () = stop.cancelled() => return,
            () = tokio::time::sleep(delay) => {}
        }
    }
}

/// One socket, from dialling it until it closes or goes unanswered.
async fn session(ctx: &Ctx, ask: &Notify, attended: &Attended) -> anyhow::Result<()> {
    let url = url::Url::parse(&ctx.config.studio_url)?.join("device-controller")?;
    let mut dialled = url.clone();
    let scheme = if url.scheme() == "https" { "wss" } else { "ws" };
    dialled
        .set_scheme(scheme)
        .map_err(|()| anyhow::anyhow!("{url} can't be dialled as a WebSocket"))?;
    let mut request = dialled.as_str().into_client_request()?;
    // Signed as its `https:` (`http:`) address: a `GET` with an empty body.
    let unsigned = http::Request::builder()
        .method(http::Method::GET)
        .uri(url.as_str())
        .body(Bytes::new())?;
    let signed = ctx
        .identity
        .sign(unsigned)
        .map_err(|error| anyhow::anyhow!("{error}"))?;
    for (name, value) in signed.headers() {
        if name != http::header::HOST {
            request.headers_mut().insert(name.clone(), value.clone());
        }
    }
    let (mut socket, _) = tokio::time::timeout(DIAL, tokio_tungstenite::connect_async(request))
        .await
        .map_err(|_| anyhow::anyhow!("dialling took longer than {} s", DIAL.as_secs()))??;
    tracing::info!("Attending the controller");
    // What the API serves may have changed while the socket was closed. A failure is the next call's to find.
    if let Err(error) = ctx.studio.handshake().await {
        tracing::warn!(error = %error, "Reading which versions the studio API serves failed");
    }
    attended();
    ask.notify_one();

    let mut watch = false;
    let mut tick: Option<Duration> = None;
    let mut ticked = Instant::now();
    let mut answered = Instant::now();
    let mut beat = tokio::time::interval(HEARD_EVERY);
    loop {
        tokio::select! {
            _ = beat.tick() => {
                if answered.elapsed() > UNANSWERED {
                    anyhow::bail!("unanswered for {} s", answered.elapsed().as_secs());
                }
                let due = tick.is_some_and(|every| ticked.elapsed() >= every);
                let word = if watch || due { "watch" } else { "ping" };
                if due {
                    ticked = Instant::now();
                }
                socket.send(Message::text(word)).await?;
            }
            frame = socket.next() => {
                let Some(frame) = frame else { return Ok(()) };
                let text = match frame? {
                    Message::Text(text) => text.to_string(),
                    Message::Close(_) => return Ok(()),
                    _ => continue,
                };
                if text == "pong" {
                    answered = Instant::now();
                    continue;
                }
                match serde_json::from_str::<Told>(&text) {
                    Ok(Told::Role { watch: stands_by, tick: every }) => {
                        watch = stands_by;
                        tick = every.map(Duration::from_secs);
                    }
                    Ok(Told::Configuration) => ask.notify_one(),
                    Ok(Told::Other) | Err(_) => {}
                }
            }
        }
    }
}
