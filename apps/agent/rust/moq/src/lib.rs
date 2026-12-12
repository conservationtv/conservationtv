//! The agent's own MoQ reads, on conservationtv/moq at the generation every other part of the platform runs
//! (`packages/moq-generation`): what the TypeScript agent does with `@moq/net`'s `Connection` and `Origin.Producer`,
//! and `@moq/json`'s `Snapshot.Consumer`.
//!
//! - [`Session`]: a subscribe-only session on a relay, dialed at a URL and admitted by a token, that reconnects for as
//!   long as it is held. A renewed token is presented in band on the live session (moq-lite-07 AUTH), which carries on.
//! - [`each_broadcast`]: follow the broadcast at a path on a session across the publisher identities that serve it,
//!   running something for each while it is there.
//! - [`each_snapshot`]: read a moq-json snapshot track of a broadcast (a catalog, a report, a stats view), each state
//!   it folds to, subscribing again whenever a subscription fails or ends.
//!
//! moq-tokio's TLS runs on rustls' process-default provider, which the agent's bin installs (ring) before anything
//! dials. The crates it is built on are re-exported for the types these take and give.

use std::future::Future;
use std::sync::OnceLock;
use std::time::Duration;

pub use hang;
pub use moq_json;
pub use moq_net;
pub use moq_tokio;

use anyhow::Context;
use moq_net::broadcast;
use moq_net::origin;
use serde::de::DeserializeOwned;
use tokio::sync::watch;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

/// How long to wait before subscribing to a track again, after a subscription failed or ended.
pub const RESUBSCRIBE: Duration = Duration::from_secs(1);

/// How long to wait before dialing again after a dial was refused or a connection gave up, at first and at most.
const REDIAL_FIRST: Duration = Duration::from_secs(1);
const REDIAL_MOST: Duration = Duration::from_secs(30);

/// The one QUIC endpoint every session dials from: each session is the client with its own subscriber origin and
/// credentials, which share it.
fn client() -> anyhow::Result<moq_tokio::Client> {
    static CLIENT: OnceLock<moq_tokio::Client> = OnceLock::new();
    if let Some(client) = CLIENT.get() {
        return Ok(client.clone());
    }
    let client = moq_tokio::connect::Config::default()
        .init(moq_tokio::quic::Config::default())
        .context("making the MoQ client")?;
    Ok(CLIENT.get_or_init(|| client).clone())
}

/// The tokens a session presents for `token`: none where the URL carries it, or there is none.
fn tokens_of(token: Option<&str>) -> Vec<moq_net::auth::Token> {
    token
        .and_then(|token| token.parse().ok())
        .into_iter()
        .collect()
}

/// A subscribe-only session on a relay: what it announces to this session lands in [`origin`](Self::origin). It is
/// dialed at once and kept: an established session that drops is redialed by moq-tokio, and a dial that is refused,
/// or a connection that gives up, is dialed afresh after a backoff, with the latest token. Closed when dropped.
pub struct Session {
    origin: origin::Producer,
    token: watch::Sender<Option<String>>,
    cancel: CancellationToken,
    task: JoinHandle<()>,
}

impl Session {
    /// Dial `url`, presenting `token`. `label` names the session in what it logs. Fails only when the URL is not
    /// one, or no MoQ client can be made; a relay that cannot be reached is dialed until it can be.
    pub fn open(
        url: &str,
        token: Option<String>,
        label: impl Into<String>,
    ) -> anyhow::Result<Self> {
        let url = url::Url::parse(url).with_context(|| "the relay's URL is not one".to_owned())?;
        let client = client()?;
        let origin = moq_tokio::origin::spawn();
        let (token, tokens) = watch::channel(token);
        let cancel = CancellationToken::new();
        let task = tokio::spawn(dial(
            client,
            url,
            origin.clone(),
            tokens,
            cancel.clone(),
            label.into(),
        ));
        Ok(Self {
            origin,
            token,
            cancel,
            task,
        })
    }

    /// What the relay announces to this session, as broadcasts relative to the URL's path.
    pub fn origin(&self) -> origin::Consumer {
        self.origin.consume()
    }

    /// Present `token` from now on: in band on the live session, and on every dial after.
    pub fn renew(&self, token: Option<String>) {
        self.token.send_if_modified(|current| {
            let changed = *current != token;
            *current = token;
            changed
        });
    }

    /// Close the session, and stop dialing.
    pub fn close(&self) {
        self.cancel.cancel();
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.cancel.cancel();
        self.task.abort();
    }
}

/// Dial `url` until cancelled: each dial with the latest token, presented again in band whenever it changes.
async fn dial(
    client: moq_tokio::Client,
    url: url::Url,
    origin: origin::Producer,
    mut token: watch::Receiver<Option<String>>,
    cancel: CancellationToken,
    label: String,
) {
    let mut backoff = REDIAL_FIRST;
    loop {
        let presented = tokens_of(token.borrow_and_update().as_deref());
        let connecting = client
            .clone()
            .with_subscriber(origin.clone())
            .with_credentials(presented)
            .connect(url.clone());
        let tokens = connecting.tokens();
        let established = {
            let first = connecting.clone().into_future();
            tokio::pin!(first);
            loop {
                tokio::select! {
                    () = cancel.cancelled() => {
                        let _ = connecting.close().await;
                        return;
                    }
                    changed = token.changed() => {
                        if changed.is_err() { return; }
                        tokens.set(tokens_of(token.borrow_and_update().as_deref()));
                    }
                    established = &mut first => break established,
                }
            }
        };
        match established {
            Ok(connection) => {
                backoff = REDIAL_FIRST;
                tracing::debug!(session = %label, "Connected to the relay");
                let watched = connection.clone();
                let closed = watched.closed();
                tokio::pin!(closed);
                let ended = loop {
                    tokio::select! {
                        () = cancel.cancelled() => {
                            let _ = connection.close().await;
                            return;
                        }
                        changed = token.changed() => {
                            if changed.is_err() { return; }
                            tokens.set(tokens_of(token.borrow_and_update().as_deref()));
                        }
                        ended = &mut closed => break ended,
                    }
                };
                if let Err(error) = ended {
                    tracing::error!(session = %label, "The relay connection gave up: {error}");
                }
            }
            Err(error) => tracing::error!(session = %label, "Dialing the relay failed: {error}"),
        }
        tokio::select! {
            () = cancel.cancelled() => return,
            () = tokio::time::sleep(backoff) => {}
        }
        backoff = (backoff * 2).min(REDIAL_MOST);
    }
}

/// Aborts a task when dropped.
struct Aborting(JoinHandle<()>);

impl Drop for Aborting {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Follow the broadcast at `path` on `origin` across the identities that serve it, running `run` on each while it
/// is the one serving the path: a new identity (a restarted publisher at the same path) is run anew, and the run is
/// aborted once the path goes offline or another takes over. `reset` is called whenever the identity serving it
/// changes, before the new one is run, and whenever none does. Runs until dropped.
pub async fn each_broadcast<F, Fut>(
    origin: &origin::Consumer,
    path: &str,
    mut run: F,
    mut reset: impl FnMut(),
) where
    F: FnMut(broadcast::Consumer) -> Fut,
    Fut: Future<Output = ()> + Send + 'static,
{
    let mut following = match origin.follow(path, None) {
        Ok(following) => following,
        Err(error) => {
            tracing::error!(path, "The broadcast cannot be followed: {error}");
            return std::future::pending().await;
        }
    };
    let mut current: Option<Aborting> = None;
    loop {
        match following.available().await {
            Ok(Some(broadcast)) => {
                drop(current.take());
                reset();
                current = Some(Aborting(tokio::spawn(run(broadcast))));
            }
            Ok(None) => {
                drop(current.take());
                reset();
            }
            Err(error) => {
                tracing::debug!(path, "Following a broadcast was refused: {error}");
                tokio::time::sleep(RESUBSCRIBE).await;
            }
        }
    }
}

/// How a snapshot track is read: each state in order, or only the newest, skipping what it supersedes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Read {
    Each,
    Latest,
}

/// Read `track` of `broadcast`, a moq-json snapshot track, calling `each` with every state it folds to that
/// deserializes as `T`, subscribing again [`RESUBSCRIBE`] after a subscription fails or ends. Runs until dropped.
/// `each` is told when a subscription starts over (`true` with its first state), for what is graded against the state
/// before.
pub async fn each_snapshot<T: DeserializeOwned>(
    broadcast: &broadcast::Consumer,
    track: &str,
    read: Read,
    mut each: impl FnMut(T, bool),
) {
    loop {
        if let Err(error) = read_snapshots(broadcast, track, read, &mut each).await {
            tracing::debug!(track, "A subscription ended: {error:#}");
        }
        tokio::time::sleep(RESUBSCRIBE).await;
    }
}

/// One subscription to `track`, until it fails or ends.
async fn read_snapshots<T: DeserializeOwned>(
    broadcast: &broadcast::Consumer,
    track: &str,
    read: Read,
    each: &mut impl FnMut(T, bool),
) -> anyhow::Result<()> {
    let track = broadcast.track(track)?;
    let mut snapshots = moq_json::snapshot::Consumer::<T>::new(
        track,
        moq_json::snapshot::consumer::Config::default(),
    );
    let mut first = true;
    loop {
        let state = match read {
            Read::Each => snapshots.next().await?,
            Read::Latest => snapshots.latest().await?,
        };
        let Some(state) = state else { return Ok(()) };
        each(state.value, first);
        first = false;
    }
}

/// The announcements beneath `prefix` of `origin`, hidden ones included, each path relative to `prefix`: `true` as it
/// becomes present, `false` as it goes. `None` once the origin closes.
pub struct Announced {
    listing: moq_net::announce::Consumer,
}

impl Announced {
    pub fn new(origin: &origin::Consumer, prefix: &str) -> anyhow::Result<Self> {
        let scoped = origin
            .scope(prefix, &moq_net::Prefixes::all())?
            .with_hidden(true);
        Ok(Self {
            listing: scoped.announced(),
        })
    }

    pub async fn next(&mut self) -> Option<(String, bool)> {
        loop {
            match self.listing.next().await? {
                moq_net::announce::Event::Present(announce) => {
                    return Some((announce.prefix.to_string(), true));
                }
                moq_net::announce::Event::Absent(announce) => {
                    return Some((announce.prefix.to_string(), false));
                }
                #[allow(unreachable_patterns)]
                _ => continue,
            }
        }
    }
}
