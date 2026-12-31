//! What the app keeps between runs, in its data directory:
//!
//! - `settings.json`: the agent it runs as (its id, name, studio and organisation);
//! - `preferences.json`: the studio environment to sign in to, which outlives the agent;
//! - `secrets.json`: the agent's secret key and its obs-websocket password, readable only by the user (mode 0600 on
//!   Unix; on Windows the per-user AppData directory's ACL), as the CLI's and Docker's agents keep their key. Not the
//!   OS's keychain: macOS asks again for every unsigned build, and each platform asks differently;
//! - `agents/<id>`: the agent's directory, where its runtimes keep what they install and run. One per agent, so an
//!   agent set up in place of another never starts from the spec the other saved.

use std::path::{Path, PathBuf};

use anyhow::Context as _;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::{Deserialize, Serialize};

const SECRETS_FILE: &str = "secrets.json";
const SETTINGS_FILE: &str = "settings.json";
const PREFERENCES_FILE: &str = "preferences.json";

/// The port of OBS's WebSocket server on this computer: obs-websocket's default. The person sets it, and the password
/// the app made, in OBS; the agent reports both to the studio, which shows them on the output's page.
pub const OBS_PORT: u16 = 4455;

/// The agent the app runs as.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub id: String,
    pub name: String,
    /// The studio API it belongs to.
    pub api_url: String,
    /// The studio web app's origin, where the agent's page is: from the sign-in page's address. Settings kept before
    /// it was don't have it, and it is found from the API instead.
    #[serde(default)]
    pub web_url: Option<String>,
    pub organisation_id: String,
    pub organisation_name: String,
}

/// The studio to sign in to: prod unless the app's menu says otherwise.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Environment {
    #[default]
    Prod,
    Staging,
    /// The studio's dev servers on this computer.
    Local,
}

impl Environment {
    pub const ALL: [Self; 3] = [Self::Prod, Self::Staging, Self::Local];

    pub fn label(self) -> &'static str {
        match self {
            Self::Prod => "Prod",
            Self::Staging => "Staging",
            Self::Local => "Local",
        }
    }

    /// Its studio API, as the CLI has it (apps/cli/src/api.ts).
    pub fn api_url(self) -> &'static str {
        match self {
            Self::Prod => "https://api.studio.conservation.tv",
            Self::Staging => "https://api.studio.staging.conservation.tv",
            Self::Local => "http://localhost:6421",
        }
    }

    /// Its studio web app (apps/studio/infrastructure's stacks, and the web app's dev server).
    pub fn web_url(self) -> &'static str {
        match self {
            Self::Prod => "https://studio.conservation.tv",
            Self::Staging => "https://studio.staging.conservation.tv",
            Self::Local => "http://localhost:6420",
        }
    }

    /// The environment whose API this is.
    pub fn of_api(api: &str) -> Option<Self> {
        Self::ALL
            .into_iter()
            .find(|environment| environment.api_url() == api.trim_end_matches('/'))
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Preferences {
    #[serde(default)]
    environment: Environment,
}

/// The app's data directory, and what it keeps there.
#[derive(Clone)]
pub struct Store {
    directory: PathBuf,
}

/// The agent's secrets. Never logged or shown, but for the OBS password the window shows to type into OBS.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Secrets {
    /// The agent they are the secrets of.
    id: String,
    /// Its 32-byte Ed25519 seed, as unpadded base64url.
    agent_key: Option<String>,
    /// The password of OBS's WebSocket server, which the app made for the agent.
    obs_password: Option<String>,
}

impl Store {
    pub fn new(directory: PathBuf) -> Self {
        Self { directory }
    }

    /// An agent's directory.
    pub fn agent_directory(&self, id: &str) -> PathBuf {
        self.directory.join("agents").join(id)
    }

    /// The settings, or `None` before the app is set up. Settings that can't be read are an app not set up, so
    /// signing in sets it up again.
    pub fn settings(&self) -> Option<Settings> {
        let text = std::fs::read_to_string(self.directory.join(SETTINGS_FILE)).ok()?;
        match serde_json::from_str(&text) {
            Ok(settings) => Some(settings),
            Err(error) => {
                tracing::warn!(%error, "Ignoring settings that do not parse");
                None
            }
        }
    }

    /// Keep `settings`, replacing any before.
    pub fn write_settings(&self, settings: &Settings) -> anyhow::Result<()> {
        let text = serde_json::to_string_pretty(settings)?;
        write_private(&self.directory.join(SETTINGS_FILE), text.as_bytes())
    }

    /// The environment to sign in to.
    pub fn environment(&self) -> Environment {
        std::fs::read_to_string(self.directory.join(PREFERENCES_FILE))
            .ok()
            .and_then(|text| serde_json::from_str::<Preferences>(&text).ok())
            .unwrap_or_default()
            .environment
    }

    pub fn set_environment(&self, environment: Environment) -> anyhow::Result<()> {
        let text = serde_json::to_string_pretty(&Preferences { environment })?;
        write_private(&self.directory.join(PREFERENCES_FILE), text.as_bytes())
    }

    /// The agent's secret key.
    pub fn agent_key(&self, id: &str) -> anyhow::Result<[u8; 32]> {
        let text = self
            .secrets(id)?
            .agent_key
            .context("This computer no longer has the agent's key: log in again to set it up")?;
        let bytes = URL_SAFE_NO_PAD
            .decode(text.trim())
            .ok()
            .filter(|bytes| bytes.len() == 32)
            .context("The agent's key kept on this computer is not 32 bytes")?;
        let mut key = [0u8; 32];
        key.copy_from_slice(&bytes);
        Ok(key)
    }

    /// Keep the agent's secret key, as the studio API gives it: the raw seed as unpadded base64url.
    pub fn set_agent_key(&self, id: &str, key: &str) -> anyhow::Result<()> {
        let valid = URL_SAFE_NO_PAD
            .decode(key)
            .is_ok_and(|bytes| bytes.len() == 32);
        anyhow::ensure!(valid, "The studio gave a key that is not 32 bytes");
        let mut secrets = self.secrets(id)?;
        secrets.agent_key = Some(key.to_owned());
        self.write_secrets(&secrets)
    }

    /// The agent's obs-websocket password, made and kept the first time it is asked for: 20 random URL-safe
    /// characters, as obs-websocket's own generator makes them.
    pub fn obs_password(&self, id: &str) -> anyhow::Result<String> {
        let mut secrets = self.secrets(id)?;
        if let Some(password) = secrets
            .obs_password
            .clone()
            .filter(|password| !password.is_empty())
        {
            return Ok(password);
        }
        let password = URL_SAFE_NO_PAD.encode(rand::random::<[u8; 15]>());
        secrets.obs_password = Some(password.clone());
        self.write_secrets(&secrets)?;
        Ok(password)
    }

    /// Forget the agent `id`: its secrets, the settings, and its directory.
    pub fn forget(&self, id: &str) -> anyhow::Result<()> {
        remove_file(&self.directory.join(SECRETS_FILE))?;
        remove_file(&self.directory.join(SETTINGS_FILE))?;
        let directory = self.agent_directory(id);
        if directory.exists() {
            std::fs::remove_dir_all(&directory)
                .with_context(|| format!("{} can't be removed", directory.display()))?;
        }
        Ok(())
    }

    /// The secrets of the agent `id`: none yet, when those kept are another's.
    fn secrets(&self, id: &str) -> anyhow::Result<Secrets> {
        let file = self.directory.join(SECRETS_FILE);
        let kept = match std::fs::read_to_string(&file) {
            Ok(text) => Some(
                serde_json::from_str::<Secrets>(&text)
                    .with_context(|| format!("{} can't be read", file.display()))?,
            ),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => {
                return Err(error).with_context(|| format!("{} can't be read", file.display()));
            }
        };
        Ok(kept.filter(|secrets| secrets.id == id).unwrap_or(Secrets {
            id: id.to_owned(),
            agent_key: None,
            obs_password: None,
        }))
    }

    fn write_secrets(&self, secrets: &Secrets) -> anyhow::Result<()> {
        let text = serde_json::to_string_pretty(secrets)?;
        write_private(&self.directory.join(SECRETS_FILE), text.as_bytes())
    }
}

fn remove_file(path: &Path) -> anyhow::Result<()> {
    match std::fs::remove_file(path) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
            Err(error).with_context(|| format!("{} can't be removed", path.display()))
        }
        _ => Ok(()),
    }
}

/// Write a file only the user can read, beside it first and renamed over it, so a crash part-way leaves it as it was
/// or as it is now, never half of either.
fn write_private(path: &Path, contents: &[u8]) -> anyhow::Result<()> {
    let directory = path.parent().context("A file has no directory")?;
    std::fs::create_dir_all(directory)
        .with_context(|| format!("{} can't be made", directory.display()))?;
    let written = path.with_extension(format!("{}.tmp", std::process::id()));
    {
        use std::io::Write as _;
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            options.mode(0o600);
        }
        let mut file = options
            .open(&written)
            .with_context(|| format!("{} can't be written", written.display()))?;
        file.write_all(contents)?;
        file.sync_all()?;
    }
    std::fs::rename(&written, path).with_context(|| format!("{} can't be written", path.display()))
}
