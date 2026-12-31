//! The agent app without its window: signing in to set this computer up as an agent (setup.rs, signin.rs), what it
//! keeps (store.rs), the agent it runs (runner.rs), and what its UI shows (view.rs).
//!
//! The UI (apps/agent/desktop/src) is shown by a [`Shell`], of which there are two: the desktop app
//! (apps/agent/desktop/src-tauri), which it reaches over Tauri's IPC, and the development server (apps/agent/dev),
//! which it reaches from a browser over HTTP.

pub mod runner;
pub mod setup;
mod signin;
pub mod store;
pub mod view;

use std::sync::Arc;

use ctv_agent::Host;
use ctv_agent_core::config::AgentConfig;
use parking_lot::Mutex;

use runner::Runner;
use setup::Setup;
use store::Store;

/// What shows the UI.
pub trait Shell: Send + Sync + 'static {
    /// Something the UI shows has changed: it is to ask for the view again.
    fn changed(&self);
    /// Open a page in the person's browser.
    fn open(&self, url: &str) -> anyhow::Result<()>;
}

/// The app, whichever shell shows it.
pub struct App {
    /// The agent run in process.
    pub runner: Arc<Runner>,
    http: reqwest::Client,
    /// Setting up, while it is under way.
    setup: Mutex<Setup>,
    shell: Arc<dyn Shell>,
}

impl App {
    /// The app set up by signing in, as `store` keeps it.
    pub fn new(host: Host, store: Store, shell: Arc<dyn Shell>) -> Arc<Self> {
        Self::with(host, store, None, shell)
    }

    /// The app already set up as the agent `given` is: nothing is signed in to, and `store` keeps nothing.
    pub fn given(host: Host, store: Store, given: AgentConfig, shell: Arc<dyn Shell>) -> Arc<Self> {
        Self::with(host, store, Some(given), shell)
    }

    fn with(
        host: Host,
        store: Store,
        given: Option<AgentConfig>,
        shell: Arc<dyn Shell>,
    ) -> Arc<Self> {
        let changes = shell.clone();
        Arc::new(Self {
            runner: Runner::new(host, store, given, move || changes.changed()),
            http: reqwest::Client::new(),
            setup: Mutex::new(Setup::default()),
            shell,
        })
    }

    pub fn store(&self) -> &Store {
        self.runner.store()
    }

    /// Whether this computer is set up as an agent.
    pub fn is_set_up(&self) -> bool {
        self.runner.is_set_up()
    }

    /// Whether setting up is under way.
    pub fn is_setting_up(&self) -> bool {
        self.setup.lock().step.is_some()
    }
}
