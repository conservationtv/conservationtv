//! The agent's endpoint uses only its session's relay, with no address lookup: dialers reach it at its endpoint ID on
//! that relay, since every device is given the same one. The session's lease admits the endpoint to the relay, and is
//! renewed for as long as the agent serves (lease.rs).
//!
//! TODO: Fail over when the relay stops working (`Endpoint::home_relay_status`): disconnected for longer than a
//!   threshold, report it through `reports.submit` and ask for a new session, swapping the relay in place.

use std::time::Duration;

use anyhow::Context as _;
use conservationtv_studio_sdk::versions::iroh_sessions_create_v1::IrohSession;
use ctv_agent_core::Ctx;
use iroh::endpoint::presets;
use iroh::{Endpoint, RelayConfig, RelayMap, RelayMode, RelayUrl, SecretKey};

use super::lease::request_iroh_session;

/// How long the relay gets to accept the endpoint before starting fails: an unreachable relay never says so.
const ONLINE_TIMEOUT: Duration = Duration::from_secs(15);

/// The agent's bound endpoint, online, and the relay the organisation's other devices are found on, with the session
/// that leases the endpoint there.
pub struct BoundEndpoint {
    pub endpoint: Endpoint,
    pub relay_url: RelayUrl,
    pub session: IrohSession,
}

/// Start an iroh session, bind the agent's endpoint on its relay alone, accepting HTTP over iroh, and wait until the
/// relay has accepted it.
pub async fn create_endpoint(ctx: &Ctx) -> anyhow::Result<BoundEndpoint> {
    let session = request_iroh_session(&ctx.studio)
        .await
        .context("Starting an iroh session failed")?;
    let relay_url: RelayUrl = session
        .relay
        .url
        .parse()
        .with_context(|| format!("{} is not a relay URL", session.relay.url))?;
    // QUIC address discovery on the relay's default port: the studio API names no other (`quicPort`) today, and iroh
    // doesn't re-export what would set one.
    let mut relay = RelayConfig::from(relay_url.clone());
    if let Some(token) = &session.relay.auth_token {
        relay = relay.with_auth_token(token.clone());
    }
    let endpoint = Endpoint::builder(presets::Minimal)
        .relay_mode(RelayMode::Custom(RelayMap::from(relay)))
        .secret_key(SecretKey::from_bytes(&ctx.config.secret_key))
        .alpns(vec![iroh_http::ALPN.to_vec()])
        .bind()
        .await
        .with_context(|| format!("Binding the endpoint on the relay {relay_url} failed"))?;
    if tokio::time::timeout(ONLINE_TIMEOUT, endpoint.online())
        .await
        .is_err()
    {
        endpoint.close().await;
        anyhow::bail!(
            "Relay did not accept the endpoint within {}s",
            ONLINE_TIMEOUT.as_secs()
        );
    }
    Ok(BoundEndpoint {
        endpoint,
        relay_url,
        session,
    })
}
