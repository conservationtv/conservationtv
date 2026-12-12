//! Keeping the agent's endpoint leased on its relay. The relay asks gatekeeper whether to admit an endpoint only when it
//! connects, and admits one holding a lease that has not expired. A connected endpoint outlives its lease, so nothing
//! shows until its connection drops (the relay restarting, the network, the relay's name moving to another): it then
//! reconnects with the lease it started with, and is refused until the agent restarts. So the agent asks for a new
//! session halfway through each lease's life, leaving the other half for asking again when the studio API cannot be
//! reached, and whenever the endpoint reconnects there is a lease to admit it.

use std::time::Duration;

use chrono::{DateTime, Utc};
use conservationtv_studio_sdk::Client;
use conservationtv_studio_sdk::versions::iroh_sessions_create_v1::IrohSession;
use ctv_agent_core::Cancel;
use iroh::RelayUrl;

/// How far into a lease's life a new one is asked for.
const RENEW_AT: f64 = 0.5;
/// The soonest a new lease is asked for, however short the last one.
const MIN_RENEW: Duration = Duration::from_secs(30);
/// How long after a failed ask it is made again, doubling each time up to the cap.
const RETRY: Duration = Duration::from_secs(15);
const RETRY_CAP: Duration = Duration::from_secs(5 * 60);

/// Ask the studio API, signed as the agent's device, for an iroh session: its relay, and a lease on it.
pub async fn request_iroh_session(studio: &Client) -> anyhow::Result<IrohSession> {
    studio.handshake().await?;
    Ok(studio.iroh_sessions().create().v1().await?)
}

/// When a lease expires; now, when it says something unreadable.
fn expiry(session: &IrohSession) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(&session.lease.expires_at)
        .map(|at| at.with_timezone(&Utc))
        .unwrap_or_else(|_| Utc::now())
}

/// Renews the endpoint's lease on its relay before it expires, for as long as the agent serves.
pub struct LeaseRenewal {
    stop: Cancel,
}

impl LeaseRenewal {
    /// Renew the lease `session` carries, and each one after it. The endpoint stays on `relay_url`, the relay it was
    /// bound to, whatever a later session names.
    pub fn start(studio: Client, relay_url: RelayUrl, session: IrohSession) -> Self {
        let stop = Cancel::new();
        let stopped = stop.clone();
        tokio::spawn(async move {
            stopped
                .run_until_cancelled(renew(studio, relay_url, session))
                .await;
        });
        Self { stop }
    }

    /// Stop renewing. The lease held runs out by itself.
    pub fn dispose(&self) {
        self.stop.cancel();
    }
}

impl Drop for LeaseRenewal {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

async fn renew(studio: Client, relay_url: RelayUrl, session: IrohSession) {
    let mut expires_at = expiry(&session);
    let mut delay = renewal_delay(expires_at);
    let mut retry = RETRY;
    loop {
        tokio::time::sleep(delay).await;
        match request_iroh_session(&studio).await {
            Ok(session) => {
                retry = RETRY;
                // The endpoint is leased wherever the session says, but it is bound to the relay it started on.
                // TODO: Move it there, with the dialler, rather than waiting for a restart.
                if session.relay.url.parse::<RelayUrl>().ok().as_ref() != Some(&relay_url) {
                    tracing::warn!(
                        relay = %session.relay.url,
                        current = %relay_url,
                        "The studio API names another relay, but the endpoint stays on its own until it restarts"
                    );
                }
                tracing::debug!(expires_at = %session.lease.expires_at, "Renewed the iroh lease");
                expires_at = expiry(&session);
                delay = renewal_delay(expires_at);
            }
            Err(error) => {
                let state = if Utc::now() >= expires_at {
                    "has expired, so a reconnect is refused".to_owned()
                } else {
                    format!("expires at {}", expires_at.to_rfc3339())
                };
                tracing::warn!(
                    seconds = retry.as_secs(),
                    state,
                    error = %format!("{error:#}"),
                    "The iroh lease could not be renewed; asking again"
                );
                delay = retry;
                retry = (retry * 2).min(RETRY_CAP);
            }
        }
    }
}

/// Halfway through the lease's life from now, and no sooner than [`MIN_RENEW`].
fn renewal_delay(expires_at: DateTime<Utc>) -> Duration {
    let lifetime = (expires_at - Utc::now()).to_std().unwrap_or_default();
    lifetime.mul_f64(RENEW_AT).max(MIN_RENEW)
}
