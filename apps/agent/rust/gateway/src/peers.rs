//! The relays a long-lived moq CLI holds at once (its `--relays-socket` list, sockets.rs): the one it was placed on,
//! cheap, and the first other that admits its token, dear. Both links carry the same publisher identity (moq-lite-07),
//! so every relay routes through the cheap one while it stands, and resumes from the dear one, from the first frame it
//! lacks, the moment it goes: a crashed relay costs a viewer well under a second, not a restart and a new broadcast.
//! The dear link carries nothing while the cheap one's route wins: a relay pulls a track only while someone downstream
//! wants it, and prefers the cheaper route. Each entry is `upstream`, so its routes come only from the relay it names:
//! a camera's uplink never carries relay-to-relay traffic while the mesh is split.
//!
//! ```text
//!   publisher ── cost 1 ──▶ relay A (placed) ◀──┐
//!        └────── cost 100 ▶ relay B (standby) ─┘ mesh
//! ```
//!
//! Each link is priced by its role, never by which relay answers: the placed relay is always cost 1 and the standby
//! always 100, and a placed relay that is down stays in the list at cost 1, so the CLI redials it with backoff and its
//! routes win again once it is back. Only the standby moves: to the next other relay that answers, when it goes down.
//! It stays while it answers, even once a relay ahead of it comes back: with the placed relay down, it is the link
//! carrying the media, and swapping it would drop the only live route.
//!
//! A relay that reads its token from the URL's path (the Cloudflare gateway) is held alone: its URL is its credential,
//! so it has no standby, and a renewal there is a new URL. Being alone, it is the first that answers.

use std::collections::HashMap;
use std::sync::LazyLock;

use ctv_agent_core::relays::{RelayReach, Relayed};
use ctv_agent_core::studio::{MoqDial, relay_dial};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

/// The cost of the link a CLI was placed on: every relay routes through it while it stands.
pub const PRIMARY_COST: u32 = 1;
/// The cost of the standby link: taken only once the primary's route is gone.
pub const STANDBY_COST: u32 = 100;

/// A relay for the CLI to hold: where (the relay URL at the session's root, without its token), its cost (the lower,
/// the more traffic it is routed), the token presented to it, and that its routes come from upstream.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelayEntry {
    pub url: String,
    pub cost: u32,
    pub token: String,
    pub upstream: bool,
}

impl std::fmt::Debug for RelayEntry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RelayEntry")
            .field("cost", &self.cost)
            .finish_non_exhaustive()
    }
}

/// Where a CLI dials: the relay it holds first and the token admitting it there, and the URL of its standby.
#[derive(Clone, PartialEq, Eq)]
pub struct PeerDialing {
    pub connect: String,
    pub token: Option<String>,
    /// The standby relay's URL at the same path, admitted by the same token; none for a relay held alone.
    pub standby: Option<String>,
}

/// Each connection's standby, by the relays it may dial: kept while they answer (`standby_of`).
static KEPT_STANDBYS: LazyLock<Mutex<HashMap<String, String>>> = LazyLock::new(Default::default);

/// Where a CLI dials for `connection`: the relay it was placed on, whether or not it answers, and the first of its
/// others that does as its standby; one that does not only when none does. A relay that reads its token from the path
/// is held alone, and is then the first that answers.
pub fn peer_dialing(
    connection: &Relayed,
    dial: &MoqDial,
    reach: &RelayReach,
) -> anyhow::Result<PeerDialing> {
    if dial.token_in_path {
        let relay = reach
            .ranked(connection)
            .into_iter()
            .next()
            .unwrap_or_else(|| connection.relay.clone());
        let dialing = relay_dial(&relay, dial)?;
        return Ok(PeerDialing {
            connect: dialing.connect,
            token: dialing.token,
            standby: None,
        });
    }
    let dialing = relay_dial(&connection.relay, dial)?;
    let standby = match standby_of(connection, reach) {
        Some(standby) => Some(relay_dial(&standby, dial)?.connect),
        None => None,
    };
    Ok(PeerDialing {
        connect: dialing.connect,
        token: dialing.token,
        standby,
    })
}

/// The standby beside the relay `connection` is placed on: while the placed relay is down, the standby already
/// carrying the media stays as long as it answers; once the placed relay is back (or on a fresh start), the first other
/// relay that answers (`ranked`) stands by, or one that does not when none does.
fn standby_of(connection: &Relayed, reach: &RelayReach) -> Option<String> {
    let ranked = reach.ranked(connection);
    let key = serde_json::to_string(
        &std::iter::once(&connection.relay)
            .chain(&connection.fallbacks)
            .collect::<Vec<_>>(),
    )
    .unwrap_or_default();
    let mut kept = KEPT_STANDBYS.lock();
    if let Some(current) = kept.get(&key)
        && reach.down(&connection.relay)
        && *current != connection.relay
        && ranked.contains(current)
        && !reach.down(current)
    {
        return Some(current.clone());
    }
    let next = ranked.into_iter().find(|relay| *relay != connection.relay);
    match &next {
        Some(next) if !reach.down(next) => {
            kept.insert(key, next.clone());
        }
        _ => {
            kept.remove(&key);
        }
    }
    next
}

/// The `--relays-socket` list for `dialing`: the primary at [`PRIMARY_COST`], and its standby, if any, at
/// [`STANDBY_COST`].
pub fn peer_entries(connect: &str, token: Option<&str>, standby: Option<&str>) -> Vec<RelayEntry> {
    let token = token.unwrap_or_default().to_owned();
    let mut peers = vec![RelayEntry {
        url: connect.to_owned(),
        cost: PRIMARY_COST,
        token: token.clone(),
        upstream: true,
    }];
    if let Some(standby) = standby {
        peers.push(RelayEntry {
            url: standby.to_owned(),
            cost: STANDBY_COST,
            token,
            upstream: true,
        });
    }
    peers
}

/// Where a publisher's moq CLI publishes `connection` (an exposure's, or a program preview's): a pair of relays.
pub fn publisher_peers(
    connection: &Relayed,
    dial: &MoqDial,
    reach: &RelayReach,
) -> anyhow::Result<Vec<RelayEntry>> {
    let dialing = peer_dialing(connection, dial, reach)?;
    Ok(peer_entries(
        &dialing.connect,
        dialing.token.as_deref(),
        dialing.standby.as_deref(),
    ))
}

/// A MoQ read as an OBS input holds it: the relay URL it reads from, its token, and the same URL at every other.
#[derive(Clone, PartialEq, Eq)]
pub struct PeerRead {
    pub url: String,
    pub token: Option<String>,
    pub fallbacks: Vec<String>,
}

/// Where an OBS input's moq CLI reads: the relay it reads from, whether or not it answers, and the first of the others
/// that does as its standby, so a relay losing the broadcast, or going, moves the read rather than ending it. A read
/// whose token is in its URL is held alone.
pub fn reader_peers(read: &PeerRead, reach: &RelayReach) -> anyhow::Result<Vec<RelayEntry>> {
    let Some(token) = &read.token else {
        return Ok(peer_entries(&read.url, None, None));
    };
    let mut urls: Vec<(String, String)> = Vec::new();
    for url in std::iter::once(&read.url).chain(&read.fallbacks) {
        let relay = relay_at(url)?;
        match urls.iter_mut().find(|(at, _)| *at == relay) {
            Some(entry) => entry.1 = url.clone(),
            None => urls.push((relay, url.clone())),
        }
    }
    let mut relays = urls.iter().map(|(relay, _)| relay.clone());
    let relay = relays.next().unwrap_or(relay_at(&read.url)?);
    let connection = Relayed {
        relay,
        fallbacks: relays.collect(),
    };
    let standby = standby_of(&connection, reach).and_then(|standby| {
        urls.iter()
            .find(|(at, _)| *at == standby)
            .map(|(_, url)| url.clone())
    });
    Ok(peer_entries(&read.url, Some(token), standby.as_deref()))
}

/// The relay a URL dials, as the studio API names it: the URL without its path or token.
pub fn relay_at(url: &str) -> anyhow::Result<String> {
    Ok(url::Url::parse(url)?.join("/")?.to_string())
}
