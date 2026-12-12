//! Leases on what the studio API hands out, and dialling a MoQ relay: the TypeScript agent's studio.ts helpers.

use std::collections::HashMap;
use std::future::Future;
use std::time::Duration;

use chrono::{DateTime, Utc};

use crate::relays::RelayReach;

/// How long before a credential expires it is asked for again: several configuration polls, so one always catches it.
pub const RENEW_BEFORE: Duration = Duration::from_secs(3 * 60);

/// A credential the studio API hands out: valid until `expires_at` when it says, for good when it doesn't.
pub trait Expiring {
    /// ISO 8601.
    fn expires_at(&self) -> Option<&str>;
}

/// When a credential expires: never, when it doesn't say (or says something unreadable).
pub fn expiry_of(credential: &impl Expiring) -> Option<DateTime<Utc>> {
    credential
        .expires_at()
        .and_then(|at| DateTime::parse_from_rfc3339(at).ok())
        .map(|at| at.with_timezone(&Utc))
}

/// The credential kept in `leases` under `id`, or a new one from `ask`, kept from then on, when none is, it expires
/// within [`RENEW_BEFORE`], or a relay refused it as expired. An error from `ask` keeps what was kept.
pub async fn leased<L, F, Fut>(
    leases: &mut HashMap<String, L>,
    reach: &RelayReach,
    id: &str,
    ask: F,
) -> anyhow::Result<L>
where
    L: Expiring + Clone,
    F: FnOnce() -> Fut,
    Fut: Future<Output = anyhow::Result<L>>,
{
    let refused = reach.take_expired(id);
    if let Some(kept) = leases.get(id) {
        let fresh = match expiry_of(kept) {
            None => true,
            Some(expires) => {
                expires - Utc::now() >= chrono::Duration::from_std(RENEW_BEFORE).unwrap_or_default()
            }
        };
        if fresh && !refused {
            return Ok(kept.clone());
        }
    }
    let renewed = ask().await?;
    leases.insert(id.to_owned(), renewed.clone());
    Ok(renewed)
}

/// Forgets every lease but those under `kept`.
pub fn keep_leases<L>(leases: &mut HashMap<String, L>, kept: &[String]) {
    leases.retain(|id, _| kept.contains(id));
}

/// `url` carrying `token` as `?jwt=`, which relays and gateways read.
pub fn with_token(url: &str, token: Option<&str>) -> anyhow::Result<String> {
    let mut url = url::Url::parse(url)?;
    if let Some(token) = token {
        let others: Vec<(String, String)> = url
            .query_pairs()
            .filter(|(key, _)| key != "jwt")
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect();
        url.query_pairs_mut()
            .clear()
            .extend_pairs(others)
            .append_pair("jwt", token);
    }
    Ok(url.to_string())
}

/// Where a MoQ connection is dialled, as the studio API hands one out: the path on its relay, and what admits it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MoqDial {
    pub path: String,
    pub token: Option<String>,
    /// The relay reads its token as the end of the URL's path (the Cloudflare gateway) rather than `?jwt=`.
    pub token_in_path: bool,
}

/// Where to dial a MoQ relay, and the token presented apart from the URL (at connect, then in band on renewal).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelayDialing {
    /// The relay URL at the connection's path.
    pub connect: String,
    /// Absent where the URL carries it, or nothing admits it.
    pub token: Option<String>,
}

/// Where to dial `relay` for a MoQ connection.
pub fn relay_dial(relay: &str, connection: &MoqDial) -> anyhow::Result<RelayDialing> {
    let mut url = url::Url::parse(relay)?.join(&connection.path)?;
    if !connection.token_in_path {
        return Ok(RelayDialing {
            connect: url.to_string(),
            token: connection.token.clone(),
        });
    }
    if let Some(token) = &connection.token {
        let path = format!("{}/{token}", url.path().trim_end_matches('/'));
        url.set_path(&path);
    }
    Ok(RelayDialing {
        connect: url.to_string(),
        token: None,
    })
}
