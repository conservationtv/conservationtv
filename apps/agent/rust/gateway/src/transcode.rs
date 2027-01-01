//! The made sizes of each exposure the agent publishes (sizes.rs, `transcoded`): upstream's `moq transcode`, a process
//! of its own beside the exposure's publisher, run by the agent itself rather than by MediaMTX, so MediaMTX's config
//! never changes with an exposure's made sizes:
//!
//! ```text
//!   moq import  ─▶ <exposure>/live.hang                     the publisher (builders.rs, pushed.rs)
//!   moq transcode --broadcast live.hang --rung 360:300000   reads it back through the relay while a size it makes is
//!               ─▶ <exposure>/live.hang/transcode.hang      watched, and refers to every picture of live.hang's
//! ```
//!
//! It publishes beneath the exposure's root and reads its publisher's broadcast there, so it is admitted by the
//! publisher's own credential, and holds the publisher's relays: the one it was placed on at cost 1 and its standby at
//! cost 100 (moq_cli::peers), on relays and status sockets of its own (moq_cli::sockets, one per use per process). A
//! renewed token, or a relay moved to, is a new line on its relays socket, and restarts nothing; changed sizes restart
//! it, and only it. An exposure with no made sizes runs none, and neither does one published to a relay that reads its
//! token from the path (the Cloudflare gateway), whose readers are told of `live.hang` alone.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use ctv_agent_core::binaries::manifests::{
    MoqCliSockets, PublishedTranscodedSize, moq_sockets_env, moq_transcode_args,
};
use ctv_agent_core::process::{AttachedProcess, ProcessDefinition, Run, Step};
use ctv_agent_core::relays::RelayReach;
use futures_util::FutureExt as _;
use parking_lot::Mutex;

use crate::pushed::{Publishing, Wanted, key_of, reconcile, turn_of};
use crate::spec::MoqPublisher;
use ctv_agent_core::moq_cli::{
    MoqSockets, MoqStatus, RefusalKind, SocketUse, peer_entries, status_relay,
};

/// How long a transcoder may take to reach its status socket once started.
const READY_TIMEOUT: Duration = Duration::from_secs(30);

/// Whether the exposure has a transcoder of its own: it has made sizes, at a relay that renews in band.
pub fn transcodes(publisher: &MoqPublisher) -> bool {
    publisher
        .sizes
        .as_ref()
        .is_some_and(|sizes| !sizes.transcoded.is_empty())
        && publisher.token.is_some()
}

/// The name an exposure's transcoder's sockets are hosted by, apart from its publisher's.
pub fn transcoder_name(exposure_id: &str) -> String {
    format!("transcode/{exposure_id}")
}

/// The sockets the agent hosts for an exposure's transcoder, the same for as long as the agent runs.
pub fn transcoder_sockets(sockets: &MoqSockets, exposure_id: &str) -> MoqCliSockets {
    let name = transcoder_name(exposure_id);
    MoqCliSockets {
        relays: sockets.path_of(SocketUse::Relays, &name),
        status: sockets.path_of(SocketUse::Status, &name),
        rendition_selection: None,
    }
}

/// The exposure's transcoder's sockets hosted: its relays socket sending the publisher's relays and token, and its
/// status socket heard. Returns them, as `(use, name)`, for the host to keep.
pub fn host_transcoder_sockets(
    sockets: &MoqSockets,
    publisher: &MoqPublisher,
    reach: &RelayReach,
) -> [(SocketUse, String); 2] {
    let name = transcoder_name(&publisher.exposure_id);
    let entries = peer_entries(
        &publisher.connect,
        publisher.token.as_deref(),
        publisher.standby.as_deref(),
    );
    sockets.relays(&name).set(&entries);
    let (exposure_id, reach) = (publisher.exposure_id.clone(), reach.clone());
    sockets.status(
        &name,
        Arc::new(move |status| transcoder_status(&exposure_id, &status, &reach)),
    );
    [(SocketUse::Relays, name.clone()), (SocketUse::Status, name)]
}

/// What an exposure's transcoder says of its session: a refusal as expired asks for its credential again at once.
pub fn transcoder_status(exposure_id: &str, status: &MoqStatus, reach: &RelayReach) {
    let relay = status_relay(status);
    match status {
        MoqStatus::Refused {
            kind: RefusalKind::Expired,
            ..
        } => reach.expired(exposure_id),
        MoqStatus::Refused { kind, .. } => {
            tracing::error!(%exposure_id, %relay, ?kind, "The relay refused the transcoder of the exposure");
        }
        _ => {
            tracing::debug!(%exposure_id, %relay, state = status.state(), "The transcoder says how its link is");
        }
    }
}

/// The exposure's transcoder's run: the moq CLI making its made sizes of its broadcast, with its sockets in its
/// environment. Its key is what it runs, so changed sizes (or a changed broadcast) are a new process, and a renewed
/// token, which is not in it, never is.
fn transcoder_run(publisher: &MoqPublisher, publishing: &Publishing) -> Run {
    let sizes: Vec<PublishedTranscodedSize> = publisher
        .sizes
        .iter()
        .flat_map(|sizes| &sizes.transcoded)
        .map(|size| PublishedTranscodedSize {
            short_side: size.short_side,
            bitrate: size.bitrate,
        })
        .collect();
    let args = moq_transcode_args(&publisher.broadcast, &sizes);
    let paths = transcoder_sockets(&publishing.sockets, &publisher.exposure_id);
    let moq = publishing.moq.to_string_lossy().into_owned();
    let mut parts = vec![moq.as_str()];
    parts.extend(args.iter().map(String::as_str));
    parts.extend([paths.relays.as_str(), paths.status.as_str()]);
    let mut run = Run::new(key_of(&parts), &publishing.moq, args);
    run.env = vec![("NO_COLOR".to_owned(), "1".to_owned())];
    run.env
        .extend(moq_sockets_env(&paths, publishing.sockets.secret()));
    run
}

/// The exposures beneath `directory` whose transcoder's pidfile is still there (`<exposure>/moq.pid`): what an agent
/// stopped outright may have left running.
async fn left_behind(directory: &std::path::Path) -> Vec<String> {
    let mut found = Vec::new();
    let Ok(mut entries) = tokio::fs::read_dir(directory).await else {
        return found;
    };
    while let Ok(Some(entry)) = entries.next_entry().await {
        let is_dir = entry.file_type().await.is_ok_and(|kind| kind.is_dir());
        if is_dir
            && tokio::fs::try_exists(entry.path().join("moq.pid"))
                .await
                .unwrap_or(false)
        {
            found.push(entry.file_name().to_string_lossy().into_owned());
        }
    }
    found
}

#[derive(Default)]
struct State {
    publishing: Option<Publishing>,
    /// The exposures whose sizes are made, by ID.
    wanted: HashMap<String, MoqPublisher>,
    /// Each exposure's process, kept while it is wanted or still stopping: one is only ever made once the last for its
    /// exposure has gone, as they share its folder and pidfile.
    processes: HashMap<String, Arc<AttachedProcess>>,
    /// How many clients each exposure's status socket had admitted as its transcoder last started.
    started_at: HashMap<String, u64>,
    /// The turn each exposure's changes take ([`reconcile`]).
    turns: HashMap<String, Arc<tokio::sync::Mutex<()>>>,
}

impl State {
    fn admissions(&self, exposure_id: &str) -> u64 {
        let name = transcoder_name(exposure_id);
        self.publishing.as_ref().map_or(0, |publishing| {
            publishing.sockets.admissions(SocketUse::Status, &name)
        })
    }

    /// Whether the exposure's transcoder has reached its status socket since it last started. Before this agent first
    /// starts one, a transcoder its pidfile names (one an agent killed outright left behind, holding sockets gone with
    /// it) is taken to answer, so it is stopped before the first starts.
    fn answering(&self, exposure_id: &str) -> bool {
        self.started_at
            .get(exposure_id)
            .is_none_or(|started| self.admissions(exposure_id) > *started)
    }
}

struct Inner {
    directory: PathBuf,
    state: Mutex<State>,
    /// Whether those an earlier agent left behind have been looked for yet.
    swept: AtomicBool,
}

/// Each exposure's transcoder, run while it has made sizes ([`transcodes`]), and no other. [`Transcoders::set`] says
/// which there are. On the first, a transcoder an earlier agent left running for an exposure not wanted now is
/// stopped: nothing else would ever ask for its exposure's process again.
pub struct Transcoders {
    inner: Arc<Inner>,
}

impl Transcoders {
    /// Transcoders in folders of their exposures' beneath `directory`.
    pub fn new(directory: impl Into<PathBuf>) -> Self {
        Self {
            inner: Arc::new(Inner {
                directory: directory.into(),
                state: Mutex::new(State::default()),
                swept: AtomicBool::new(false),
            }),
        }
    }

    /// Run a transcoder for each of these publishers with made sizes, and no other.
    pub fn set(&self, publishing: Option<Publishing>, publishers: &[MoqPublisher]) {
        {
            let mut state = self.inner.state.lock();
            state.wanted = match &publishing {
                Some(_) => publishers
                    .iter()
                    .filter(|publisher| transcodes(publisher))
                    .map(|publisher| (publisher.exposure_id.clone(), publisher.clone()))
                    .collect(),
                None => HashMap::new(),
            };
            state.publishing = publishing;
        }
        Inner::sync(&self.inner);
        if !self.inner.swept.swap(true, Ordering::SeqCst) {
            let inner = self.inner.clone();
            tokio::spawn(async move { Inner::sweep(&inner).await });
        }
    }

    /// Stop every transcoder.
    pub async fn close(&self) {
        self.set(None, &[]);
        let processes: Vec<_> = self
            .inner
            .state
            .lock()
            .processes
            .values()
            .cloned()
            .collect();
        futures_util::future::join_all(processes.iter().map(|process| process.stop())).await;
    }

    pub async fn dispose(&self) {
        let processes: Vec<_> = self
            .inner
            .state
            .lock()
            .processes
            .drain()
            .map(|(_, process)| process)
            .collect();
        for process in processes {
            process.dispose().await;
        }
    }
}

impl Inner {
    /// Stop each transcoder an earlier agent left behind for an exposure not wanted now: a process of its own is made
    /// for it, which stops the one its pidfile names (taken to answer, as before any start) and is forgotten once it
    /// has.
    async fn sweep(this: &Arc<Self>) {
        let left = left_behind(&this.directory).await;
        let mut orphaned = false;
        {
            let mut state = this.state.lock();
            for exposure_id in left {
                if state.wanted.contains_key(&exposure_id)
                    || state.processes.contains_key(&exposure_id)
                {
                    continue;
                }
                tracing::info!(%exposure_id, "Stopping the transcoder an earlier connector left running for the exposure");
                let process = Arc::new(Self::make(this, &exposure_id));
                state.processes.insert(exposure_id, process);
                orphaned = true;
            }
        }
        if orphaned {
            Self::sync(this);
        }
    }

    /// The agent's own: an AttachedProcess in a folder of the exposure's, taken to answer while `answering` says so.
    fn make(this: &Arc<Self>, exposure_id: &str) -> AttachedProcess {
        let weak = Arc::downgrade(this);
        let exposure = exposure_id.to_owned();
        let probe = Arc::new(move || {
            let answering = weak
                .upgrade()
                .is_some_and(|this| this.state.lock().answering(&exposure));
            async move { answering }.boxed()
        });
        let mut definition = ProcessDefinition::new("moq", probe);
        definition.ready_timeout = READY_TIMEOUT;
        AttachedProcess::new(this.directory.join(exposure_id), definition)
    }

    /// Each wanted exposure's transcoder running what it is wanted to, and every other stopped: one no longer wanted is
    /// forgotten once it has stopped, unless it is wanted again meanwhile. Each start is ensured with its run, which
    /// keeps one already running for the same key (a renewal), and replaces it for another (changed sizes).
    fn sync(this: &Arc<Self>) {
        let mut state = this.state.lock();
        let mut exposures: Vec<String> = state.processes.keys().cloned().collect();
        if state.publishing.is_some() {
            let wanted: Vec<String> = state.wanted.keys().cloned().collect();
            for exposure_id in wanted {
                if !state.processes.contains_key(&exposure_id) {
                    let process = Arc::new(Self::make(this, &exposure_id));
                    state.processes.insert(exposure_id.clone(), process);
                    exposures.push(exposure_id);
                }
            }
        }
        for exposure_id in exposures {
            let turn = turn_of(&mut state.turns, &exposure_id);
            let weak = Arc::downgrade(this);
            reconcile(turn, move || Self::wanted(&weak, exposure_id));
        }
    }

    /// What the exposure's transcoder is to do now: run while it is wanted, else stop, and be forgotten once stopped
    /// unless it is wanted again meanwhile.
    fn wanted(weak: &std::sync::Weak<Self>, exposure_id: String) -> Wanted {
        let Some(this) = weak.upgrade() else {
            return Wanted::Nothing;
        };
        let state = this.state.lock();
        let Some(process) = state.processes.get(&exposure_id).cloned() else {
            return Wanted::Nothing;
        };
        let publisher = state.wanted.get(&exposure_id);
        if let (Some(publishing), Some(publisher)) = (state.publishing.as_ref(), publisher) {
            let mut run = transcoder_run(publisher, publishing);
            // Each start counts the admissions from then: an earlier process's, gone, never answers for the new one.
            let (weak, exposure) = (weak.clone(), exposure_id.clone());
            let prepare: Step = Arc::new(move |_| {
                if let Some(this) = weak.upgrade() {
                    let mut state = this.state.lock();
                    let admitted = state.admissions(&exposure);
                    state.started_at.insert(exposure.clone(), admitted);
                }
                async { Ok(()) }.boxed()
            });
            run.prepare = Some(prepare);
            let failed = format!("Making the sizes of {exposure_id} failed");
            return Wanted::Run {
                process,
                run,
                within: READY_TIMEOUT,
                failed,
            };
        }
        let (weak, stopped) = (weak.clone(), process.clone());
        let forget = Box::new(move || {
            let Some(this) = weak.upgrade() else { return };
            let mut state = this.state.lock();
            let same = state
                .processes
                .get(&exposure_id)
                .is_some_and(|kept| Arc::ptr_eq(kept, &stopped));
            if same && !(state.publishing.is_some() && state.wanted.contains_key(&exposure_id)) {
                state.processes.remove(&exposure_id);
                state.started_at.remove(&exposure_id);
            }
        });
        Wanted::Stop { process, forget }
    }
}
