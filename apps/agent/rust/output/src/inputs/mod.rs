//! The streams OBS plays, whoever drives its scenes: the show (crate::show::ctv_stream), or something outside the
//! studio. OBS reads any of its organisation's streams from the program MediaMTX, at `inputs/<stream>`
//! (crate::program), whatever delivers it, and the agent relays it there for as long as something reads it:
//!
//! ```text
//!   OBS reads inputs/<s>  ─▶  MediaMTX runs the demand launcher (`runOnDemand`, ctv_mediamtx::hold)
//!                               │ holds a request to the agent's hold server open while it runs
//!                               ▼
//!   a relay per stream (relay.rs), by whatever the studio API says delivers it:
//!     MoQ          moq --broadcast <name> export rtmp --connect rtmp://…/inputs/<s>
//!                    MOQ_RELAYS_SOCKET               the relay and its token, renewed in band
//!                    MOQ_STATUS_SOCKET               how its session is doing: an expired token is renewed at once
//!                    MOQ_RENDITION_SELECTION_SOCKET  the size the show draws it at (drawn_sizes.rs)
//!                    MOQ_SOCKET_SECRET               what admits it to them (crate::moq::sockets)
//!     RTSP, RTMP   mediamtx pull.yml: its one path pulling the gateway, forwarding to rtmp://…/inputs/<s>
//! ```
//!
//! The launcher's one request says which path is wanted and, by staying open, for how long: MediaMTX runs it when a
//! reader comes to the path while nothing publishes there, and stops it as soon as nothing reads the path for
//! `runOnDemandCloseAfter`, as soon as what publishes there goes, or once MediaMTX itself is gone. Each launcher's hold
//! has a relay of its own, started as the hold comes and stopped as it goes, so a relay runs exactly as long as
//! MediaMTX takes the path for wanted. Each relay asks the studio API how to read the stream, as its device; unless
//! the stream's last relay left a read still good (`reads`), which the next starts with at once.
//!
//! A stream's relays share its folder and its sockets, and with them their processes' pidfiles, so a stream's next
//! relay starts only once its last has stopped.
//!
//! A studio API that doesn't serve `organisations.streams.connect` is older than this agent: no stream can be relayed
//! until it is updated, so every hold is refused for [`relay::RETRY`] after it said so.

pub mod drawn_sizes;
pub mod pull;
pub mod relay;

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::Arc;

use conservationtv_studio_sdk::Client;
use ctv_agent_core::relays::RelayReach;
use ctv_mediamtx::PathHolds;
use ctv_mediamtx::hold::{End, Release, launcher_executable};
use futures_util::FutureExt as _;
use futures_util::future::{BoxFuture, Shared};
use parking_lot::Mutex;
use serde::Serialize;
use tokio::sync::watch;

use crate::moq::MoqSockets;
use crate::program::{ProgramMediamtx, input_of, input_path};
use drawn_sizes::{DrawnSize, DrawnSizes};
use relay::{Delivery, Relay, RelayOptions, RelayedStream, now_ms, still_good};

/// What is relayed: each stream's path read now, as 1, the one launcher holding it.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct InputsStatus {
    pub reading: BTreeMap<String, f64>,
}

/// The CLIs the relays run: an installed moq CLI and MediaMTX.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelayBinaries {
    pub moq: PathBuf,
    pub mediamtx: PathBuf,
}

/// A launcher's hold of a stream's path: its relay, until that ends or fails, and how to end the launcher.
struct Held {
    id: u64,
    relay: Option<Arc<Relay>>,
    end: End,
}

type Stopping = Shared<BoxFuture<'static, ()>>;

#[derive(Default)]
struct State {
    /// Each path's hold, by the path.
    held: HashMap<String, Held>,
    next: u64,
    /// The read each stream's last relay left, by the stream, for its next to start with while it is still good.
    reads: HashMap<String, Delivery>,
    /// Each stream's relays stopping, by the stream, until they have: its next relay starts after.
    stopping: HashMap<String, (u64, Stopping)>,
    /// Until when (epoch ms) nothing is relayed, the studio API having said it is too old to ask.
    unsupported_until: i64,
    binaries: Option<RelayBinaries>,
    organisation_id: Option<String>,
}

struct Inner {
    studio: Client,
    reach: RelayReach,
    program: Arc<ProgramMediamtx>,
    directory: PathBuf,
    sockets: Arc<MoqSockets>,
    sizes: DrawnSizes,
    state: Mutex<State>,
    status: watch::Sender<InputsStatus>,
}

/// The streams OBS plays, relayed into the program MediaMTX while they are read, for the organisation `serve` names.
/// Its hold server listens on loopback from `serve` until `stop` or `dispose`.
pub struct InputRelays {
    inner: Arc<Inner>,
    holds: PathHolds,
}

impl InputRelays {
    pub fn new(
        studio: Client,
        reach: RelayReach,
        program: Arc<ProgramMediamtx>,
        directory: PathBuf,
    ) -> Self {
        let sockets = Arc::new(MoqSockets::new());
        let (status, _) = watch::channel(InputsStatus::default());
        let inner = Arc::new(Inner {
            studio,
            reach,
            program,
            directory,
            sizes: DrawnSizes::new(sockets.clone()),
            sockets,
            state: Mutex::new(State::default()),
            status,
        });
        let weak = Arc::downgrade(&inner);
        let holds = PathHolds::new(Arc::new(move |path: &str, end: End| -> Option<Release> {
            let inner = weak.upgrade()?;
            Inner::hold(&inner, path, end)
        }));
        Self { inner, holds }
    }

    pub fn status(&self) -> watch::Receiver<InputsStatus> {
        self.inner.status.subscribe()
    }

    /// Relay the organisation's streams, by the CLIs installed at `binaries`: the hold server listening, and the
    /// program MediaMTX told to run the launcher (the agent's own executable).
    pub async fn serve(
        &self,
        organisation_id: &str,
        binaries: RelayBinaries,
    ) -> anyhow::Result<()> {
        let changed = {
            let state = self.inner.state.lock();
            state
                .organisation_id
                .as_deref()
                .is_some_and(|known| known != organisation_id)
        };
        if changed {
            drop(Inner::release_all(&self.inner));
            self.inner.state.lock().reads.clear();
        }
        {
            let mut state = self.inner.state.lock();
            state.organisation_id = Some(organisation_id.to_owned());
            state.binaries = Some(binaries);
        }
        let command = self.holds.command(&launcher_executable()?).await?;
        self.inner.program.set_demand(Some(command)).await
    }

    /// Where OBS reads the stream, at the program MediaMTX.
    pub fn url(&self, stream_id: &str) -> String {
        self.inner.program.path_url(&input_path(stream_id))
    }

    /// How big each stream a show places is drawn, by its id, for the relays to send the rendition that suits; any
    /// other stream is sent at its best. `None` when no show is followed.
    pub fn draw(&self, sizes: Option<&BTreeMap<String, DrawnSize>>) {
        self.inner.sizes.draw(sizes);
    }

    /// Stop relaying anything, and stop listening.
    pub async fn stop(&self) {
        Inner::release_all(&self.inner).await;
        if let Err(error) = self.inner.program.set_demand(None).await {
            tracing::warn!("The program MediaMTX's config could not be written: {error:#}");
        }
        self.holds.close().await;
        self.inner.sizes.close().await;
        self.inner.sockets.dispose().await;
    }

    pub async fn dispose(&self) {
        // Each relay's moq closes its session cleanly, rather than being killed when the runtime is dropped.
        Inner::release_all(&self.inner).await;
        self.holds.dispose();
        self.inner.sizes.close().await;
        self.inner.sockets.dispose().await;
    }
}

impl Inner {
    /// A launcher's request: an input's path is relayed until it closes, by a relay of its own, once the stream's
    /// last has stopped. A hold that comes while another holds the path takes over from it. Any other path is
    /// refused, and so is every path while nothing is served or the studio API is too old to ask.
    fn hold(this: &Arc<Self>, path: &str, end: End) -> Option<Release> {
        let stream_id = input_of(path)?.to_owned();
        let mut state = this.state.lock();
        let binaries = state.binaries.clone()?;
        let organisation_id = state.organisation_id.clone()?;
        if now_ms() < state.unsupported_until {
            return None;
        }
        let options = RelayOptions {
            studio: this.studio.clone(),
            program: this.program.clone(),
            moq: binaries.moq,
            mediamtx: binaries.mediamtx,
            directory: this.directory.join(&stream_id),
            sockets: this.sockets.clone(),
            selection: this.sizes.path(&stream_id),
            reach: this.reach.clone(),
        };
        state.next += 1;
        let id = state.next;
        let weak = Arc::downgrade(this);
        let ending = (path.to_owned(), stream_id.clone());
        let on_ended: relay::OnEnded = Box::new(move |read| {
            if let Some(inner) = weak.upgrade() {
                Inner::ended(&inner, &ending.0, &ending.1, id, read);
            }
        });
        let stream = RelayedStream {
            organisation_id,
            stream_id: stream_id.clone(),
        };
        let relay = Arc::new(Relay::new(options, stream, path.to_owned(), on_ended));
        let before = state.held.insert(
            path.to_owned(),
            Held {
                id,
                relay: Some(relay.clone()),
                end,
            },
        );
        if let Some(mut before) = before {
            let read = before
                .relay
                .as_ref()
                .and_then(|relay| relay.latest())
                .or_else(|| state.reads.get(&stream_id).cloned());
            drop(Self::stop_relay(
                this,
                &mut state,
                &stream_id,
                before.relay.take(),
                read,
            ));
            before.end.end();
        }
        let seed = state.reads.get(&stream_id).cloned();
        let stopping = state
            .stopping
            .get(&stream_id)
            .map(|(_, stopping)| stopping.clone());
        drop(state);
        let inner = this.clone();
        let starting = relay.clone();
        let started_path = path.to_owned();
        tokio::spawn(async move {
            if let Some(stopping) = stopping {
                stopping.await;
            }
            // One that cannot start is let go of now. Its launcher is left to MediaMTX, which gives up on it once the
            // reader has waited `runOnDemandStartTimeout`, and OBS's next reader tries afresh.
            if let Err(error) = starting.start(seed).await {
                let mut state = inner.state.lock();
                if error.studio_too_old {
                    state.unsupported_until = now_ms() + relay::RETRY.as_millis() as i64;
                }
                state.reads.remove(&stream_id);
                let failed = state
                    .held
                    .get_mut(&started_path)
                    .filter(|held| held.id == id)
                    .and_then(|held| held.relay.take());
                if failed.is_some() {
                    drop(Self::stop_relay(
                        &inner, &mut state, &stream_id, failed, None,
                    ));
                }
                drop(state);
                inner.report();
            }
        });
        this.report();
        let weak = Arc::downgrade(this);
        let releasing = path.to_owned();
        let release_stream = input_of(path).unwrap_or_default().to_owned();
        Some(Box::new(move || {
            if let Some(inner) = weak.upgrade() {
                Inner::release(&inner, &releasing, &release_stream, id);
            }
        }))
    }

    /// The launcher's request closed: its relay stops, leaving its read for the next.
    fn release(this: &Arc<Self>, path: &str, stream_id: &str, id: u64) {
        let mut state = this.state.lock();
        if state.held.get(path).is_none_or(|held| held.id != id) {
            return;
        }
        let Some(held) = state.held.remove(path) else {
            return;
        };
        let read = held.relay.as_ref().and_then(|relay| relay.latest());
        drop(Self::stop_relay(
            this, &mut state, stream_id, held.relay, read,
        ));
        drop(state);
        this.report();
    }

    /// The hold's relay ended: it stops, leaving `read` for the next, and then the launcher is ended, for MediaMTX to
    /// run the next once OBS reads the path again.
    fn ended(this: &Arc<Self>, path: &str, stream_id: &str, id: u64, read: Option<Delivery>) {
        let mut state = this.state.lock();
        if state.held.get(path).is_none_or(|held| held.id != id) {
            return;
        }
        let Some(held) = state.held.remove(path) else {
            return;
        };
        let stopped = Self::stop_relay(this, &mut state, stream_id, held.relay, read);
        drop(state);
        let end = held.end.clone();
        tokio::spawn(async move {
            stopped.await;
            end.end();
        });
        this.report();
    }

    /// The hold's relay stopped, if it has one, with `read` left for the stream's next relay (or none). Resolves once
    /// every relay of the stream stopping has.
    fn stop_relay(
        this: &Arc<Self>,
        state: &mut State,
        stream_id: &str,
        relay: Option<Arc<Relay>>,
        read: Option<Delivery>,
    ) -> Stopping {
        remember(state, stream_id, read);
        let earlier = state
            .stopping
            .get(stream_id)
            .map(|(_, stopping)| stopping.clone());
        let Some(relay) = relay else {
            return earlier.unwrap_or_else(|| futures_util::future::ready(()).boxed().shared());
        };
        let all: Stopping = async move {
            if let Some(earlier) = earlier {
                earlier.await;
            }
            relay.stop().await;
        }
        .boxed()
        .shared();
        state.next += 1;
        let key = state.next;
        state
            .stopping
            .insert(stream_id.to_owned(), (key, all.clone()));
        let weak = Arc::downgrade(this);
        let forgetting = all.clone();
        let stream = stream_id.to_owned();
        tokio::spawn(async move {
            forgetting.await;
            if let Some(inner) = weak.upgrade() {
                let mut state = inner.state.lock();
                if state
                    .stopping
                    .get(&stream)
                    .is_some_and(|(current, _)| *current == key)
                {
                    state.stopping.remove(&stream);
                }
            }
        });
        all
    }

    /// Every relay stopped; the launchers are left to MediaMTX.
    /// Resolves once they have: a caller that needn't wait may drop it, as each stop runs on its own regardless.
    fn release_all(this: &Arc<Self>) -> impl std::future::Future<Output = ()> + use<> {
        let mut state = this.state.lock();
        let held: Vec<(String, Held)> = state.held.drain().collect();
        let mut stops = Vec::new();
        for (path, held) in held {
            if let Some(stream_id) = input_of(&path) {
                let read = held.relay.as_ref().and_then(|relay| relay.latest());
                stops.push(Self::stop_relay(
                    this, &mut state, stream_id, held.relay, read,
                ));
            }
        }
        drop(state);
        this.report();
        async move {
            futures_util::future::join_all(stops).await;
        }
    }

    fn report(&self) {
        let reading = {
            let state = self.state.lock();
            state
                .held
                .iter()
                .filter(|(_, held)| held.relay.is_some())
                .map(|(path, _)| (path.clone(), 1.0))
                .collect()
        };
        self.status.send_if_modified(|status| {
            if status.reading == reading {
                return false;
            }
            status.reading = reading;
            true
        });
    }
}

/// Keep `read` for the stream's next relay; forget reads no longer good for any.
fn remember(state: &mut State, stream_id: &str, read: Option<Delivery>) {
    match read {
        Some(read) => state.reads.insert(stream_id.to_owned(), read),
        None => state.reads.remove(stream_id),
    };
    let now = now_ms();
    state.reads.retain(|_, kept| still_good(kept, now));
}
