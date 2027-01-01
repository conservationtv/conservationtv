//! Setting the app up by signing in, as the `ctv` CLI does (apps/cli/src/device-flow.ts): Better Auth's device
//! authorization against the studio API, approved by the person in their browser, then the studio API as them to make
//! a new agent for this computer on one of the organisation's networks and fetch its key. The session is signed out
//! once the key is kept: the app only ever acts as the agent.

use std::time::Duration;

use anyhow::{Context as _, anyhow, bail};
use conservationtv_studio_sdk::versions::organisations_agents_create_v1::AgentCreateV1Params;
use conservationtv_studio_sdk::versions::organisations_devices_get_key_pair_v1::DeviceGetKeyPairV1Params;
use conservationtv_studio_sdk::versions::organisations_networks_list_v1::NetworkListV1Params;
use conservationtv_studio_sdk::{Client, ClientConfig, Error, bearer};
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

/// The client ID the studio API's device flow accepts for this app (apps/studio/api/src/auth/auth.ts).
const CLIENT_ID: &str = "agent-desktop";
const DEVICE_CODE_GRANT: &str = "urn:ietf:params:oauth:grant-type:device_code";

/// A device code, from `POST /auth/device/code`.
#[derive(Debug, Clone, Deserialize)]
pub struct DeviceCode {
    device_code: String,
    pub user_code: String,
    pub verification_uri: String,
    pub verification_uri_complete: Option<String>,
    expires_in: u64,
    interval: Option<u64>,
}

/// An error from Better Auth's device routes.
#[derive(Deserialize)]
struct DeviceError {
    error: String,
    error_description: Option<String>,
}

#[derive(Deserialize)]
struct DeviceToken {
    access_token: String,
}

/// Start the device flow: the code to show the person.
pub async fn request_code(http: &reqwest::Client, api: &str) -> anyhow::Result<DeviceCode> {
    let response = http
        .post(format!("{api}/auth/device/code"))
        .json(&serde_json::json!({ "client_id": CLIENT_ID }))
        .send()
        .await
        .with_context(|| format!("The studio at {api} can't be reached"))?;
    let status = response.status();
    if !status.is_success() {
        bail!("The studio refused to start signing in (HTTP {status})");
    }
    response
        .json()
        .await
        .context("The studio's answer to signing in can't be read")
}

/// Poll until the person approves or denies the code, backing off when asked to: the session's token.
pub async fn wait_for_token(
    http: &reqwest::Client,
    api: &str,
    code: &DeviceCode,
    cancel: &CancellationToken,
) -> anyhow::Result<String> {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(code.expires_in);
    let mut interval = Duration::from_secs(code.interval.unwrap_or(5).max(1));
    while tokio::time::Instant::now() < deadline {
        tokio::select! {
            () = tokio::time::sleep(interval) => {}
            () = cancel.cancelled() => bail!("Cancelled"),
        }
        let response = http
            .post(format!("{api}/auth/device/token"))
            .json(&serde_json::json!({
                "grant_type": DEVICE_CODE_GRANT,
                "device_code": code.device_code,
                "client_id": CLIENT_ID,
            }))
            .send()
            .await;
        // A request that doesn't reach the studio is tried again at the next interval.
        let response = match response {
            Ok(response) => response,
            Err(error) => {
                tracing::warn!(%error, "The studio can't be reached while waiting for approval");
                continue;
            }
        };
        if response.status().is_success() {
            let token: DeviceToken = response
                .json()
                .await
                .context("The studio's token can't be read")?;
            return Ok(token.access_token);
        }
        let status = response.status();
        let error: DeviceError = response
            .json()
            .await
            .map_err(|_| anyhow!("Signing in failed (HTTP {status})"))?;
        // Only the two waiting states continue; every other error ends signing in.
        match error.error.as_str() {
            "authorization_pending" => {}
            "slow_down" => interval += Duration::from_secs(5),
            "access_denied" => bail!("The code was denied in the browser"),
            "expired_token" => break,
            other => bail!(
                "{}",
                error
                    .error_description
                    .unwrap_or_else(|| format!("Signing in failed: {other}"))
            ),
        }
    }
    bail!("The code expired before it was approved. Sign in again.")
}

/// Revoke a session on the studio API.
pub async fn sign_out(http: &reqwest::Client, api: &str, token: &str) -> anyhow::Result<()> {
    let response = http
        .post(format!("{api}/auth/sign-out"))
        .bearer_auth(token)
        .json(&serde_json::json!({}))
        .send()
        .await?;
    let status = response.status();
    if !status.is_success() {
        bail!("Signing out failed (HTTP {status})");
    }
    Ok(())
}

/// The studio API as the signed-in person, after the handshake.
pub async fn studio(api: &str, token: String) -> anyhow::Result<Client> {
    let client = Client::new(ClientConfig::new(api).with_auth(bearer(token)));
    client
        .handshake()
        .await
        .context("The studio's API versions can't be read")?;
    Ok(client)
}

/// An organisation or a network, to choose from.
#[derive(Debug, Clone, Serialize)]
pub struct Choice {
    pub id: String,
    pub name: String,
}

pub async fn organisations(studio: &Client) -> anyhow::Result<Vec<Choice>> {
    let listed = studio
        .organisations()
        .list()
        .v1()
        .await
        .context("Your organisations can't be listed")?;
    Ok(listed
        .organisations
        .into_iter()
        .map(|organisation| Choice {
            id: organisation.id,
            name: organisation.name,
        })
        .collect())
}

pub async fn networks(studio: &Client, organisation: &str) -> anyhow::Result<Vec<Choice>> {
    let listed = studio
        .organisations()
        .networks()
        .list()
        .v1(NetworkListV1Params::new(uuid(organisation)?))
        .await
        .context("The organisation's networks can't be listed")?;
    Ok(listed
        .networks
        .into_iter()
        .map(|network| Choice {
            id: network.id,
            name: network.name,
        })
        .collect())
}

const ADMINISTRATORS_ONLY: &str = "Only an organisation's administrators can set up a connector.";

/// Make a new agent named `name` on the network, with the studio's default priority, as the web app's new agent form
/// does: its id. Administrators only.
pub async fn create_agent(
    studio: &Client,
    organisation: &str,
    network: &str,
    name: &str,
) -> anyhow::Result<String> {
    let name = name
        .parse()
        .map_err(|error| anyhow!("{name} can't name a connector: {error}"))?;
    let mut params = AgentCreateV1Params::new(uuid(organisation)?, name, uuid(network)?);
    params.priority = Some(0);
    match studio.organisations().agents().create().v1(params).await {
        Ok(agent) => Ok(agent.id),
        Err(Error::Forbidden(_)) => bail!(ADMINISTRATORS_ONLY),
        Err(error) => Err(error).context("The connector can't be made"),
    }
}

/// This computer's name, as an agent's: the name it goes by (macOS's Computer Name), or its host name without its
/// domain (`.local`).
pub fn computer_name() -> String {
    #[cfg(target_os = "macos")]
    {
        let named = std::process::Command::new("scutil")
            .args(["--get", "ComputerName"])
            .output()
            .ok()
            .filter(|output| output.status.success())
            .and_then(|output| String::from_utf8(output.stdout).ok())
            .map(|name| name.trim().to_owned())
            .filter(|name| !name.is_empty());
        if let Some(name) = named {
            return truncate(&name);
        }
    }
    let host = sysinfo::System::host_name().unwrap_or_default();
    let host = host.split('.').next().unwrap_or_default().trim();
    if host.is_empty() {
        "This computer".to_owned()
    } else {
        truncate(host)
    }
}

/// At most the 120 characters a name may have.
fn truncate(name: &str) -> String {
    name.chars().take(120).collect()
}

/// The agent's private key: its device's raw 32-byte seed, as unpadded base64url. Administrators only.
pub async fn agent_key(studio: &Client, organisation: &str, agent: &str) -> anyhow::Result<String> {
    let params = DeviceGetKeyPairV1Params::new(uuid(organisation)?, uuid(agent)?);
    match studio
        .organisations()
        .devices()
        .get_key_pair()
        .v1(params)
        .await
    {
        Ok(pair) => Ok(pair.private_key),
        Err(Error::Forbidden(_)) => bail!(ADMINISTRATORS_ONLY),
        Err(Error::NotFound(_)) => bail!("The studio no longer has this connector"),
        Err(error) => Err(error).context("The connector's key can't be fetched"),
    }
}

fn uuid(text: &str) -> anyhow::Result<uuid::Uuid> {
    text.parse()
        .with_context(|| format!("{text} is not an ID the studio gives"))
}
