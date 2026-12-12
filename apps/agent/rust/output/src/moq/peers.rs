//! The relays a long-lived moq CLI holds at once (its `--relays-socket` list): the TypeScript agent's
//! gateway/streams/peers.ts. The one it was placed on, cheap, and the first other that admits its token, dear. Both
//! links carry the same identity, so every relay routes through the cheap one while it stands, and resumes from the
//! dear one the moment it goes.
//!
//! ```text
//!   publisher ── cost 1 ──▶ relay A (placed) ◀──┐
//!        └────── cost 100 ▶ relay B (standby) ─┘ mesh
//! ```
//!
//! Each link is priced by its role, never by which relay answers: a placed relay that is down stays in the list at
//! cost 1, so the CLI redials it and its routes win again once it is back. Only the standby moves: to the next other
//! relay that answers, when it goes down; and it stays while it answers, even once a relay ahead of it comes back. A
//! relay that reads its token from the URL's path is held alone: its URL is its credential.
//!
//! TODO: shared with the gateway's publishers; move to a shared crate once both exist.

use std::collections::HashMap;
use std::sync::LazyLock;

use ctv_agent_core::relays::{RelayReach, Relayed};
use ctv_agent_core::studio::{MoqDial, RelayDialing, relay_dial};
use parking_lot::Mutex;

use super::sockets::RelayEntry;

/// The cost of the link a CLI was placed on: every relay routes through it while it stands.
pub const PRIMARY_COST: u32 = 1;
/// The cost of the standby link: taken only once the primary's route is gone.
pub const STANDBY_COST: u32 = 100;

/// The standbys kept, by the relays a connection may dial: kept while they answer.
static KEPT_STANDBYS: LazyLock<Mutex<HashMap<String, String>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Where a CLI dials: the relay it holds first and the token admitting it there, and the URL of its standby.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PeerDialing {
    pub dialing: RelayDialing,
    /// The standby relay's URL at the same path, admitted by the same token; none for a relay held alone.
    pub standby: Option<String>,
}

/// Where a CLI dials for `connection`: the relay it was placed on, whether or not it answers, and the first of its
/// others that does as its standby. A relay that reads its token from the path is held alone, the first that answers.
pub fn peer_dialing(
    connection: &MoqDial,
    relayed: &Relayed,
    reach: &RelayReach,
) -> anyhow::Result<PeerDialing> {
    if connection.token_in_path {
        let relay = reach
            .ranked(relayed)
            .into_iter()
            .next()
            .unwrap_or_else(|| relayed.relay.clone());
        return Ok(PeerDialing {
            dialing: relay_dial(&relay, connection)?,
            standby: None,
        });
    }
    let dialing = relay_dial(&relayed.relay, connection)?;
    let standby = match standby_of(relayed, reach) {
        Some(standby) => Some(relay_dial(&standby, connection)?.connect),
        None => None,
    };
    Ok(PeerDialing { dialing, standby })
}

/// The standby beside the relay `connection` is placed on (see the module's comment).
fn standby_of(connection: &Relayed, reach: &RelayReach) -> Option<String> {
    let ranked = reach.ranked(connection);
    let key = serde_json::to_string(
        &[&[connection.relay.clone()][..], &connection.fallbacks[..]].concat(),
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

/// The `--relays-socket` list for `dialing`: the primary at [`PRIMARY_COST`], and its standby at [`STANDBY_COST`].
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

/// Where an OBS input's moq CLI reads: the relay it reads from, whether or not it answers, and the first of the others
/// that does as its standby. A read whose token is in its URL is held alone.
pub fn reader_peers(
    url: &str,
    token: Option<&str>,
    fallbacks: &[String],
    reach: &RelayReach,
) -> Vec<RelayEntry> {
    let Some(token) = token else {
        return peer_entries(url, None, None);
    };
    let mut urls: Vec<(String, String)> = Vec::new();
    for candidate in std::iter::once(url).chain(fallbacks.iter().map(String::as_str)) {
        let relay = relay_at(candidate);
        if !urls.iter().any(|(known, _)| *known == relay) {
            urls.push((relay, candidate.to_owned()));
        }
    }
    let relay = urls
        .first()
        .map(|(relay, _)| relay.clone())
        .unwrap_or_else(|| relay_at(url));
    let others: Vec<String> = urls
        .iter()
        .skip(1)
        .map(|(relay, _)| relay.clone())
        .collect();
    let standby = standby_of(
        &Relayed {
            relay,
            fallbacks: others,
        },
        reach,
    );
    let standby_url = standby.and_then(|standby| {
        urls.iter()
            .find(|(relay, _)| *relay == standby)
            .map(|(_, url)| url.clone())
    });
    peer_entries(url, Some(token), standby_url.as_deref())
}

/// The relay a URL dials, as the studio API names it: the URL without its path or token.
pub fn relay_at(url: &str) -> String {
    url::Url::parse(url)
        .and_then(|parsed| parsed.join("/"))
        .map(|root| root.to_string())
        .unwrap_or_else(|_| url.to_owned())
}
