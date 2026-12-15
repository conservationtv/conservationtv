//! Which MoQ relay to dial (the TypeScript agent's relays.ts): each relay the agent was named is asked whether it
//! answers (`GET /health`) every 5 s, and one that misses 2 running is down. What dials one URL is given the next that
//! answers (`choose`); a moq CLI holding two relays is given the pair (`ranked`) again whenever one goes down or comes
//! back. Whoever dials is told of changes (`subscribe`).
//!
//! A connection the studio API hands out names the relay gatekeeper placed it on, and the others that admit its token
//! (`fallbacks`), in the order to try them. Nothing the agent runs moves by itself: the moq CLI dials the one URL it
//! was started with. So a connection whose relay is down is given the next that answers, and stays there until it too
//! goes down, rather than going back the moment the first recovers, which would be a second gap. A relay neither
//! chosen from for 5 minutes nor held is no longer asked.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use tokio::sync::watch;

/// How often each relay is asked whether it answers, and how long it has to.
const PROBE_EVERY: Duration = Duration::from_secs(5);
const PROBE_TIMEOUT: Duration = Duration::from_secs(3);
/// How many asks running a relay leaves unanswered before it is taken to be down.
const DOWN_AFTER: u32 = 2;
/// How long after a relay was last chosen from it is still asked, unless it is held.
const FORGET_AFTER: Duration = Duration::from_secs(5 * 60);

/// A connection to a MoQ relay, as the studio API hands one out: the relay, and the others to try.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Relayed {
    pub relay: String,
    pub fallbacks: Vec<String>,
}

impl Relayed {
    fn candidates(&self) -> Vec<String> {
        std::iter::once(self.relay.clone())
            .chain(self.fallbacks.iter().cloned())
            .collect()
    }
}

/// A relay being asked: how many asks running it has left unanswered, and when it was last chosen from.
struct Probed {
    failures: u32,
    wanted_at: Instant,
}

#[derive(Default)]
struct State {
    relays: HashMap<String, Probed>,
    /// The relay each connection dials, once it has moved off the one it was placed on.
    moved: HashMap<Relayed, String>,
    /// The holds there are, each the relays it keeps asked whether or not they are chosen from.
    holds: HashMap<u64, Vec<String>>,
    next_hold: u64,
    /// The leases whose credentials a relay refused as expired, until they are asked for again.
    expired: HashSet<String>,
    probing: bool,
}

impl State {
    fn down(&self, relay: &str) -> bool {
        self.relays
            .get(relay)
            .is_some_and(|probed| probed.failures >= DOWN_AFTER)
    }
}

struct Inner {
    state: Mutex<State>,
    changes: watch::Sender<u64>,
    http: reqwest::Client,
}

/// Which of the relays the agent was named answer.
#[derive(Clone)]
pub struct RelayReach {
    inner: Arc<Inner>,
}

/// Releases a hold when dropped.
pub struct Hold {
    inner: Weak<Inner>,
    id: u64,
}

impl Drop for Hold {
    fn drop(&mut self) {
        if let Some(inner) = self.inner.upgrade() {
            inner.state.lock().holds.remove(&self.id);
        }
    }
}

impl RelayReach {
    pub fn new() -> Self {
        let http = reqwest::Client::builder()
            .timeout(PROBE_TIMEOUT)
            .build()
            .unwrap_or_default();
        let (changes, _) = watch::channel(0);
        Self {
            inner: Arc::new(Inner {
                state: Mutex::new(State::default()),
                changes,
                http,
            }),
        }
    }

    /// A relay refused the lease `lease` as expired: it is asked for afresh next time ([`Self::take_expired`]), and
    /// whoever asks is woken to ([`Self::subscribe`]).
    pub fn expired(&self, lease: &str) {
        self.inner.state.lock().expired.insert(lease.to_owned());
        tracing::warn!(
            lease,
            "A relay refused the credential for {lease} as expired, so it is asked for again"
        );
        self.inner.changes.send_modify(|count| *count += 1);
    }

    /// Whether a relay refused `lease` as expired since it was last asked; forgets it.
    pub fn take_expired(&self, lease: &str) -> bool {
        self.inner.state.lock().expired.remove(lease)
    }

    /// Whether `relay` is down. One never asked is not.
    pub fn down(&self, relay: &str) -> bool {
        self.inner.state.lock().down(relay)
    }

    /// The relay a connection dials now: where it was placed, unless that is down, then the next that answers, and
    /// staying there until it too goes down. The one it was placed on, when none answers.
    pub fn choose(&self, connection: &Relayed) -> String {
        let candidates = connection.candidates();
        self.want(&candidates);
        let mut state = self.inner.state.lock();
        let current = state
            .moved
            .get(connection)
            .cloned()
            .unwrap_or_else(|| connection.relay.clone());
        if !state.down(&current) {
            return current;
        }
        let Some(next) = candidates.into_iter().find(|relay| !state.down(relay)) else {
            return current;
        };
        state.moved.insert(connection.clone(), next.clone());
        next
    }

    /// The connection's relays, those that answer first, in its order: what a dual-homed moq CLI takes its standby
    /// from. Each is asked from now on, but nothing is kept: the order follows the relays as they go and come back.
    pub fn ranked(&self, connection: &Relayed) -> Vec<String> {
        let candidates = connection.candidates();
        self.want(&candidates);
        let state = self.inner.state.lock();
        let (up, down): (Vec<String>, Vec<String>) =
            candidates.into_iter().partition(|relay| !state.down(relay));
        up.into_iter().chain(down).collect()
    }

    /// Bumps whenever a relay goes down or comes back, or refuses a credential as expired.
    pub fn subscribe(&self) -> watch::Receiver<u64> {
        self.inner.changes.subscribe()
    }

    /// Keeps `relays` asked whether or not anything chooses from them, until the hold is dropped: for what stays on a
    /// relay long after it chose it, and would otherwise not hear of it going down.
    pub fn hold(&self, relays: Vec<String>) -> Hold {
        self.want(&relays);
        let mut state = self.inner.state.lock();
        state.next_hold += 1;
        let id = state.next_hold;
        state.holds.insert(id, relays);
        Hold {
            inner: Arc::downgrade(&self.inner),
            id,
        }
    }

    /// Asks `relays` from now on, for as long as they keep being chosen from; starts asking if nothing was.
    fn want(&self, relays: &[String]) {
        let now = Instant::now();
        let mut state = self.inner.state.lock();
        for relay in relays {
            state
                .relays
                .entry(relay.clone())
                .or_insert(Probed {
                    failures: 0,
                    wanted_at: now,
                })
                .wanted_at = now;
        }
        if state.probing {
            return;
        }
        // Outside a runtime nothing can be asked yet: the next `want` within one starts it.
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        state.probing = true;
        runtime.spawn(probing(Arc::downgrade(&self.inner)));
    }
}

impl Default for RelayReach {
    fn default() -> Self {
        Self::new()
    }
}

/// Asks every relay still wanted every [`PROBE_EVERY`], for as long as the reach is.
async fn probing(inner: Weak<Inner>) {
    let mut ticks = tokio::time::interval(PROBE_EVERY);
    ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    ticks.tick().await;
    loop {
        ticks.tick().await;
        let Some(inner) = inner.upgrade() else { return };
        probe(&inner).await;
    }
}

/// Whether `relay` answers at all: any HTTP answer says its listener is up.
async fn answers(http: &reqwest::Client, relay: &str) -> bool {
    let Ok(url) = url::Url::parse(relay).and_then(|base| base.join("health")) else {
        return false;
    };
    http.get(url).send().await.is_ok()
}

/// Forgets the relays neither chosen from lately nor held, asks the rest, and says if any went down or came back.
async fn probe(inner: &Inner) {
    let asked: Vec<String> = {
        let mut state = inner.state.lock();
        let held: HashSet<String> = state.holds.values().flatten().cloned().collect();
        let now = Instant::now();
        state.relays.retain(|relay, probed| {
            held.contains(relay) || now.duration_since(probed.wanted_at) <= FORGET_AFTER
        });
        let State { relays, moved, .. } = &mut *state;
        moved.retain(|connection, _| {
            connection
                .candidates()
                .iter()
                .any(|relay| relays.contains_key(relay))
        });
        state.relays.keys().cloned().collect()
    };
    let results = futures_util::future::join_all(asked.into_iter().map(|relay| async move {
        let up = answers(&inner.http, &relay).await;
        (relay, up)
    }))
    .await;
    let mut changed = false;
    {
        let mut state = inner.state.lock();
        for (relay, up) in results {
            let was = state.down(&relay);
            let Some(probed) = state.relays.get_mut(&relay) else {
                continue;
            };
            probed.failures = if up { 0 } else { probed.failures + 1 };
            let now = probed.failures >= DOWN_AFTER;
            if was == now {
                continue;
            }
            changed = true;
            if was {
                tracing::info!(relay, "Relay {relay} answers again");
            } else {
                tracing::warn!(
                    relay,
                    "Relay {relay} does not answer: what dials it moves to another"
                );
            }
        }
    }
    if changed {
        inner.changes.send_modify(|count| *count += 1);
    }
}
