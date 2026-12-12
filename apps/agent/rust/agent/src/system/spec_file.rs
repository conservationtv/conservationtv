//! The system's spec, kept in a file in the agent's directory so a restart picks up where the agent left off rather
//! than starting from nothing until the studio answers. Converge saves each spec it accepts here before applying it
//! (`sink`), and starts from what was saved (`restore`). A `spec.json` the TypeScript agent wrote restores here.
//!
//! What is saved is the spec as the runtimes take it, which carries credentials: the gateway's TLS key, and the
//! short-lived tokens beside relay URLs. So the file is the agent's alone (0600). A restored token may have expired:
//! the studio configuration is asked for as soon as the agent starts, and renews it.
//!
//! A saved key that no longer parses, as after an upgrade changes its spec, is left out and logged, rather than failing
//! the start: its runtime is finalised until the studio configuration gives it again.

use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use ctv_agent_core::converge::{Sink, SystemSpec};
use serde_json::Value;

/// Where the system's spec is saved, and how it is read back.
pub struct SpecFile {
    path: PathBuf,
}

impl SpecFile {
    pub fn new(path: PathBuf) -> Self {
        Self { path }
    }

    /// The spec last saved, each key `parses` still takes; `None` when nothing was saved, or it can't be read. `parses`
    /// says whether a key's runtime takes a spec, or `None` when the system has no such key.
    pub fn restore(&self, parses: impl Fn(&str, &Value) -> Option<bool>) -> Option<SystemSpec> {
        let saved = self.read()?;
        let mut spec = SystemSpec::new();
        for (key, value) in saved {
            if parses(&key, &value) == Some(true) {
                spec.insert(key, value);
            } else {
                tracing::warn!(key, path = %self.path.display(), "Left a key out of the saved spec: it no longer parses");
            }
        }
        Some(spec)
    }

    /// The saved file's specs by key: `None` when there is none, or it can't be read or isn't a JSON object.
    fn read(&self) -> Option<SystemSpec> {
        // No file is a first start; anything else is a file the agent can't use, so it starts as though it were one.
        let text = match std::fs::read_to_string(&self.path) {
            Ok(text) => text,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return None,
            Err(error) => {
                tracing::error!(path = %self.path.display(), %error, "Starting without the saved spec: it could not be read");
                return None;
            }
        };
        match serde_json::from_str::<Value>(&text) {
            Ok(Value::Object(spec)) => Some(spec),
            Ok(_) => {
                tracing::error!(path = %self.path.display(), "Starting without the saved spec: it is not a JSON object");
                None
            }
            Err(error) => {
                tracing::error!(path = %self.path.display(), %error, "Starting without the saved spec: it is not JSON");
                None
            }
        }
    }

    /// Saves each spec converge accepts, replacing what was saved whole, so a save interrupted at any point leaves the
    /// previous one. A save that fails is logged rather than refused: the agent keeps following the studio, and
    /// restores an older spec next time, which the studio configuration then corrects.
    pub fn sink(&self) -> Sink {
        let path = self.path.clone();
        Arc::new(move |spec: &SystemSpec| {
            if let Err(error) = save(&path, spec) {
                tracing::error!(path = %path.display(), error = %format!("{error:#}"), "Saving the spec failed");
            }
            Ok(())
        })
    }
}

fn save(path: &Path, spec: &SystemSpec) -> anyhow::Result<()> {
    let written = path.with_extension(format!("json.{}", uuid::Uuid::new_v4()));
    let attempt = (|| {
        if let Some(directory) = path.parent() {
            std::fs::create_dir_all(directory)?;
        }
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let mut file = options.open(&written)?;
        file.write_all(serde_json::to_string_pretty(spec)?.as_bytes())?;
        file.sync_all()?;
        std::fs::rename(&written, path)?;
        anyhow::Ok(())
    })();
    if attempt.is_err() {
        let _ = std::fs::remove_file(&written);
    }
    attempt
}
