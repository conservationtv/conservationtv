//! A MediaMTX config file the agent writes while MediaMTX runs, written so that MediaMTX serves every write.
//!
//! A running MediaMTX reloads its config by itself when the file changes, but it ignores a change that comes within
//! about a second of its last reload: it never reloads for it later, so that change is lost until the next one (seen
//! with MediaMTX 1.21, whether the file is written in place or renamed over). The agent often writes twice in a row, as
//! when an output starts (its forwards and previews, then the inputs' launcher), so:
//!
//! - writes are spaced [`SPACING`] apart, one at a time, each rendered when its turn comes, so the latest state is what
//!   is written and none lands inside MediaMTX's window; and
//! - after each, MediaMTX's control API is asked which paths it serves (`/v3/config/paths/list`, which lists patterns
//!   too). One that doesn't serve the paths the file names hasn't loaded it: the same text is written again, after the
//!   spacing, up to [`ATTEMPTS`] times, and then it is said in a warning. A MediaMTX that doesn't answer isn't running
//!   yet, and reads the file when it starts.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use tokio::time::Instant;

use crate::control::MediamtxApi;

/// How long after a write the next may be: past the second in which MediaMTX ignores another change.
pub const SPACING: Duration = Duration::from_millis(1_500);
/// How long MediaMTX is given to reload before it is asked what it serves.
const SETTLE: Duration = Duration::from_millis(500);
/// How many times the same text is written again for a MediaMTX that hasn't loaded it.
const ATTEMPTS: u32 = 3;
/// How long its control API has to answer.
const ASK_TIMEOUT: Duration = Duration::from_secs(2);

/// One MediaMTX's config file.
#[derive(Clone)]
pub struct ConfigFile {
    inner: Arc<Inner>,
}

struct Inner {
    path: PathBuf,
    state: tokio::sync::Mutex<State>,
}

#[derive(Default)]
struct State {
    /// When the file was last written.
    written_at: Option<Instant>,
    /// Counts the writes that changed it: a check gives way to a newer write's.
    generation: u64,
}

/// What a config's text says MediaMTX should serve: where to ask, and the paths it names.
struct Expected {
    api: MediamtxApi,
    paths: BTreeSet<String>,
}

impl Expected {
    /// From the file's text: JSON after its comment lines. None when it has no control API to ask.
    fn of(text: &str) -> Option<Self> {
        let body: String = text
            .lines()
            .filter(|line| !line.trim_start().starts_with('#'))
            .collect::<Vec<_>>()
            .join("\n");
        let config: serde_json::Value = serde_json::from_str(&body).ok()?;
        if config.get("api").and_then(serde_json::Value::as_bool) != Some(true) {
            return None;
        }
        let address = config.get("apiAddress")?.as_str()?;
        let paths = config
            .get("paths")
            .and_then(serde_json::Value::as_object)
            .map(|paths| paths.keys().cloned().collect())
            .unwrap_or_default();
        Some(Self {
            api: MediamtxApi::new(format!("http://{address}")),
            paths,
        })
    }

    /// Whether MediaMTX serves these paths: true, too, when it doesn't answer, as one starting reads the file then.
    async fn served(&self) -> bool {
        match self.api.config_path_names(ASK_TIMEOUT).await {
            Ok(serving) => serving == self.paths,
            Err(_) => true,
        }
    }
}

impl ConfigFile {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            inner: Arc::new(Inner {
                path: path.into(),
                state: tokio::sync::Mutex::new(State::default()),
            }),
        }
    }

    pub fn path(&self) -> &Path {
        &self.inner.path
    }

    /// Write what `render` gives, once any write before it is [`SPACING`] old, unless the file says that already; then
    /// check, apart from the caller, that a running MediaMTX loaded it.
    pub async fn write(
        &self,
        render: impl FnOnce() -> anyhow::Result<String>,
    ) -> anyhow::Result<()> {
        let mut state = self.inner.state.lock().await;
        spaced(&state).await;
        let text = render()?;
        if let Some(parent) = self.inner.path.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }
        let written = tokio::fs::read_to_string(&self.inner.path).await.ok();
        if written.as_deref() == Some(text.as_str()) {
            return Ok(());
        }
        // It may carry camera credentials and forward tokens.
        ctv_agent_core::files::write_private(&self.inner.path, &text).await?;
        state.written_at = Some(Instant::now());
        state.generation += 1;
        let generation = state.generation;
        drop(state);
        tokio::spawn(confirm(self.inner.clone(), generation, text));
        Ok(())
    }
}

/// Waits until the last write is [`SPACING`] old.
async fn spaced(state: &State) {
    if let Some(written_at) = state.written_at {
        tokio::time::sleep_until(written_at + SPACING).await;
    }
}

/// Checks that MediaMTX loaded write `generation`, writing the same `text` again while it hasn't, until a newer write
/// takes over or [`ATTEMPTS`] run out.
async fn confirm(inner: Arc<Inner>, generation: u64, text: String) {
    let Some(expected) = Expected::of(&text) else {
        return;
    };
    let path = inner.path.display().to_string();
    for attempt in 1..=ATTEMPTS + 1 {
        tokio::time::sleep(SETTLE).await;
        if inner.state.lock().await.generation != generation || expected.served().await {
            return;
        }
        if attempt > ATTEMPTS {
            break;
        }
        // Written again as it is, once MediaMTX's window has passed: unless a newer write came meanwhile.
        let mut state = inner.state.lock().await;
        if state.generation != generation {
            return;
        }
        spaced(&state).await;
        if let Err(error) = ctv_agent_core::files::write_private(&inner.path, &text).await {
            tracing::warn!(%path, "MediaMTX's config could not be written again: {error}");
            return;
        }
        state.written_at = Some(Instant::now());
        tracing::info!(%path, attempt, "MediaMTX hadn't loaded its config, so it was written again");
    }
    tracing::warn!(%path, "MediaMTX still doesn't serve the paths its config names after it was written again");
}
