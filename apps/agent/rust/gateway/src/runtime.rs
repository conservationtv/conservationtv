//! The `streams` key, fulfilled by MediaMTX as the agent's own child, from a binary the runtime vendors itself: it
//! installs the release into its own directory, writes the config beside it and has `AttachedProcess` run it for that
//! install. A changed spec is a reload in place, since MediaMTX re-reads its config file whenever it is written.
//!
//! MediaMTX lives and dies with the agent, as do the answers to its authentication requests (auth.rs), the publishers
//! of its pushed paths (pushed.rs) and the check on the relay of each exposure it publishes (relay_check.rs): none of
//! them is any use without the others. An agent restart starts MediaMTX afresh. Once it serves, where its servers are
//! reached is registered with the studio API as the gateway's endpoints (endpoints.rs), for as long as it keeps running.
//!
//! Its ports are chosen before each start of it, and only then (chosen.rs): by the run's `prepare`, which
//! `AttachedProcess` calls once the MediaMTX before is gone, whether `execute` starts it or it is started again after
//! dying. A start that fails to bind fails `execute`, or the restart, and the next one chooses again, keeping off the
//! ports MediaMTX said it could not bind. While it runs, a changed spec reloads it on the same ports.

use std::collections::{BTreeSet, HashMap};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Weak};
use std::time::Duration;

use async_trait::async_trait;
use conservationtv_agent_sdk::versions::system_get_v3::{
    SystemStreamsRuntime, SystemStreamsRuntimeState,
};
use conservationtv_studio_sdk::DeviceIdentity;
use conservationtv_studio_sdk::versions::device_configuration_get_v6::MediamtxAuth;
use ctv_agent_core::binaries::manifests::{
    EncoderProbe, VERSION_ARGS, mediamtx_manifest, moq_manifest,
};
use ctv_agent_core::binaries::{BinaryStore, Installed};
use ctv_agent_core::process::{
    AttachedProcess, ProcessDefinition, ProcessState, ProcessStatus, Run, Step,
};
use ctv_agent_core::relays::RelayReach;
use ctv_agent_core::reporting::Journal;
use ctv_agent_core::{Cancel, Ctx, Runtime};
use ctv_mediamtx::ports::{PortMove, Scope};
use futures_util::FutureExt as _;
use parking_lot::RwLock;
use tokio::sync::watch;
use tokio::task::JoinHandle;

use crate::GatewaySetup;
use crate::auth::{AuthServer, KeyDigests};
use crate::builders::{MoqPublishing, Serving as Rendered, pushed_paths, render_config};
use crate::chosen::{bind_failures, choose_mediamtx_ports, log_end, remembered_ports};
use crate::endpoints::{
    EndpointRegistration, RealisedEndpoint, preferred_address, realised_endpoints,
};
use crate::listening::GatewayListening;
use crate::ports::{MediamtxPortPins, scope_of};
use crate::pushed::{Publishing, PushedPublishers};
use crate::relay_check::{CheckedBroadcast, RelayCheck};
use crate::spec::{MoqPublisher, StreamsSpec};
use crate::tls::{TlsFiles, remove_tls_files, write_tls_files};
use crate::transcode::{Transcoders, host_transcoder_sockets, transcodes};
use ctv_agent_core::moq_cli::{
    MoqSockets, MoqStatus, RefusalKind, SocketUse, peer_entries, status_relay,
};
use ctv_agent_core::redact::{Redactor, credentialed_urls};

/// How long asking MediaMTX whether it is serving, or which version it is, may take.
const SERVING_PROBE_TIMEOUT: Duration = Duration::from_secs(2);

/// How long the process's probe may take.
const PROBE_TIMEOUT: Duration = Duration::from_secs(1);

/// The cameras whose clocks are trusted now, by host: their paths pass on capture times. Whatever the agent learns of
/// cameras' clocks from (the TypeScript agent's cameras/clock.ts) sends each change.
pub type TrustedClocks = watch::Receiver<BTreeSet<String>>;

/// The moq CLI the publishers run: the release, installed, or a build the agent is given, which is never pruned.
#[derive(Clone)]
struct MoqInstall {
    path: PathBuf,
    installed: Option<Installed>,
}

/// What the latest spec has MediaMTX serve, which each start of it, and each reload, is configured from.
struct Serving {
    spec: StreamsSpec,
    /// The moq CLI the publishers run; none without any.
    moq: Option<MoqInstall>,
    /// The hook every pushed path runs (pushed.rs).
    available: String,
    tls: Option<TlsFiles>,
}

struct Inner {
    directory: PathBuf,
    pins: MediamtxPortPins,
    listening: GatewayListening,
    registration: EndpointRegistration,
    encoder: Arc<EncoderProbe>,
    identity: DeviceIdentity,
    journal: Journal,
    reach: RelayReach,
    /// The moq CLI to run in place of the release (`AGENT_MOQ`).
    moq_build: Option<PathBuf>,
    /// The agent's own executable, run by MediaMTX as the hold launcher (`ctv_mediamtx::hold`).
    launcher: PathBuf,
    binaries: BinaryStore,
    process: AttachedProcess,
    /// Hides what the forwards and publishers carry from MediaMTX's log.
    redactor: Redactor,
    config_path: PathBuf,
    /// One write of the config at a time, each rendered as things are then, so one rendered from an older state never
    /// lands after one rendered from a newer.
    config_writes: tokio::sync::Mutex<()>,
    tls_directory: PathBuf,
    answering: tokio::sync::Mutex<Option<AuthServer>>,
    /// Each pushed path's key digest, as the spec served now names them, which the answers read at every ask.
    key_digests: KeyDigests,
    relay_check: RelayCheck,
    pushed: PushedPublishers,
    /// Each exposure's `moq transcode`, making its made sizes, run by the agent apart from MediaMTX (transcode.rs).
    transcoders: Transcoders,
    /// The sockets the publishers' moq CLIs hold their relays on, and tell how their sessions are doing on, two for
    /// each exposure: their secret is in MediaMTX's environment, which the CLIs MediaMTX runs inherit.
    sockets: Arc<MoqSockets>,
    serving: RwLock<Option<Arc<Serving>>>,
    /// Whether the ports chosen last time have been read, for an orphaned MediaMTX to be found on.
    recalled: AtomicBool,
    /// Where in its log the MediaMTX started last began, to read why it failed from.
    started_at: parking_lot::Mutex<Option<u64>>,
    trusted_clocks: RwLock<BTreeSet<String>>,
    status: watch::Sender<SystemStreamsRuntime>,
    watching: parking_lot::Mutex<Vec<JoinHandle<()>>>,
}

/// The `streams` key's runtime: MediaMTX, with what serves beside it.
pub struct StreamsRuntime {
    inner: Arc<Inner>,
}

fn stopped() -> SystemStreamsRuntime {
    SystemStreamsRuntime {
        installing: false,
        last_error: None,
        pid: None,
        restarts: 0.0,
        serving_version: None,
        state: SystemStreamsRuntimeState::Stopped,
        version: None,
    }
}

impl StreamsRuntime {
    /// MediaMTX in `<agent directory>/mediamtx`: vendored binaries under `binaries/`, certificates under `tls/`, the
    /// pushed paths' publishers under `pushed/`, transcoders under `transcode/`, and its config, log and pidfile. Its
    /// ports, where it listens, its endpoints' registration and the encoder probe are the setup's ([`GatewaySetup`]).
    /// With `trusted_clocks`, a camera's clock trusted, or no longer, reconfigures its paths; without, none is.
    pub fn new(
        ctx: &Ctx,
        setup: &GatewaySetup,
        trusted_clocks: Option<TrustedClocks>,
    ) -> anyhow::Result<Self> {
        let directory = ctx.config.directory.join("mediamtx");
        let listening = setup.listening.clone();
        let probing = listening.clone();
        let probe = Arc::new(move || {
            let api = probing.api();
            async move { api.alive(PROBE_TIMEOUT).await }.boxed()
        });
        let process = AttachedProcess::new(
            &directory,
            ProcessDefinition {
                stop: Some(ctv_agent_core::process::interrupt()),
                ..ProcessDefinition::new("mediamtx", probe)
            },
        );
        let (status, _) = watch::channel(stopped());
        let inner = Arc::new(Inner {
            pins: setup.pins,
            registration: setup.registration.clone(),
            encoder: setup.encoder.clone(),
            identity: ctx.identity.clone(),
            journal: ctx.journal.clone(),
            reach: ctx.reach.clone(),
            moq_build: ctx.config.moq.clone(),
            launcher: ctv_mediamtx::hold::launcher_executable()?,
            binaries: BinaryStore::new(directory.join("binaries"), ctx.config.binary_cache.clone()),
            process,
            redactor: Redactor::new(),
            config_path: directory.join("mediamtx.yml"),
            config_writes: tokio::sync::Mutex::new(()),
            tls_directory: directory.join("tls"),
            answering: tokio::sync::Mutex::new(None),
            key_digests: KeyDigests::default(),
            relay_check: RelayCheck::new(&ctx.reporter, ctx.journal.clone()),
            pushed: PushedPublishers::new(directory.join("pushed"), listening.clone()),
            transcoders: Transcoders::new(directory.join("transcode")),
            sockets: Arc::new(MoqSockets::new()),
            serving: RwLock::new(None),
            recalled: AtomicBool::new(false),
            started_at: parking_lot::Mutex::new(None),
            trusted_clocks: RwLock::new(BTreeSet::new()),
            status,
            watching: parking_lot::Mutex::new(Vec::new()),
            listening,
            directory,
        });
        let mut watching = vec![Inner::watch_process(&inner)];
        if let Some(trusted) = trusted_clocks {
            watching.push(Inner::watch_clocks(&inner, trusted));
        }
        *inner.watching.lock() = watching;
        Ok(Self { inner })
    }
}

#[async_trait]
impl Runtime for StreamsRuntime {
    type Spec = StreamsSpec;
    type Status = SystemStreamsRuntime;

    fn status(&self) -> watch::Receiver<SystemStreamsRuntime> {
        self.inner.status.subscribe()
    }

    /// Installs the release if need be, has a MediaMTX from it serving the config (started on ports chosen for it, by
    /// `prepare`, if it is not running) with its authentication requests answered, then checks its publishers'
    /// broadcasts on the relay and registers its endpoints. Returns once MediaMTX is serving.
    async fn execute(&self, spec: StreamsSpec, cancel: Cancel) -> anyhow::Result<()> {
        Inner::execute(&self.inner, spec, cancel).await
    }

    /// Stops MediaMTX, including one orphaned by an agent killed outright. Then removes the vendored binaries too:
    /// removing the key removes everything it put there.
    async fn finalize(&self, _cancel: Cancel) -> anyhow::Result<()> {
        let inner = &self.inner;
        inner.registration.withdraw().await;
        inner.relay_check.close();
        inner.pushed.close().await;
        inner.transcoders.close().await;
        inner.process.stop().await;
        inner.sockets.dispose();
        inner.answer(None).await?;
        *inner.serving.write() = None;
        if let Err(error) = tokio::fs::remove_dir_all(inner.binaries.directory()).await
            && error.kind() != std::io::ErrorKind::NotFound
        {
            return Err(error.into());
        }
        remove_tls_files(&inner.tls_directory).await?;
        inner.update(|status| {
            status.version = None;
            status.serving_version = None;
        });
        Ok(())
    }

    /// The agent is stopping, and MediaMTX goes with it, along with the checking and answering.
    async fn dispose(&self) {
        let inner = &self.inner;
        for task in inner.watching.lock().drain(..) {
            task.abort();
        }
        inner.relay_check.dispose();
        inner.pushed.dispose().await;
        inner.transcoders.dispose().await;
        if let Some(answering) = inner.answering.lock().await.take() {
            answering.close().await;
        }
        inner.sockets.dispose();
        inner.process.dispose().await;
    }
}

impl Inner {
    async fn execute(this: &Arc<Self>, spec: StreamsSpec, cancel: Cancel) -> anyhow::Result<()> {
        spec.check()?;
        let key_digests: HashMap<String, String> = spec
            .paths
            .iter()
            .filter(|path| path.source.is_none())
            .filter_map(|path| Some((path.name.clone(), path.key_sha256.clone()?)))
            .collect();
        // A key is checked only by the agent's answers, which only `auth` has MediaMTX ask for: without it, a keyed
        // path would admit anyone.
        if spec.auth.is_none() && !key_digests.is_empty() {
            anyhow::bail!(
                "A pushed path has a stream key, but the spec admits anyone: it names no `auth`"
            );
        }
        let manifest = mediamtx_manifest();
        let installed = match this.binaries.find(&manifest).await {
            Some(installed) => installed,
            None => this.install(cancel.clone()).await?,
        };
        let version = installed.version.clone();
        this.update(|status| status.version = Some(version));
        let moq = this.install_moq(&spec, cancel.clone()).await?;
        *this.key_digests.write() = key_digests;
        let available = this.pushed.command(&this.launcher).await?;
        let tls = this.write_tls(&spec).await?;
        let serving = Arc::new(Serving {
            spec,
            moq,
            available,
            tls,
        });
        *this.serving.write() = Some(serving.clone());
        let spec = &serving.spec;
        // What its forwards and publishers carry is a secret: kept out of its log from before it is given them on.
        let mut urls: Vec<String> = spec
            .forwards
            .iter()
            .map(|forward| forward.dest.clone())
            .collect();
        urls.extend(credentialed_urls(spec.publishers.iter().map(|publisher| {
            (publisher.connect.as_str(), publisher.token.as_deref())
        })));
        let mut tokens: Vec<String> = spec
            .forwards
            .iter()
            .filter_map(|forward| forward.whip_bearer_token.clone())
            .collect();
        tokens.extend(
            spec.publishers
                .iter()
                .filter_map(|publisher| publisher.token.clone()),
        );
        this.redactor.set(&urls, &tokens);
        this.host_sockets(&spec.publishers);
        this.recall().await;
        let mut run = Run::new(
            &installed.id,
            &installed.path,
            vec![this.config_path.to_string_lossy().into_owned()],
        );
        run.cwd = Some(this.directory.clone());
        run.env = this.sockets.env();
        let weak = Arc::downgrade(this);
        let prepare: Step = Arc::new(move |_| {
            let weak: Weak<Inner> = weak.clone();
            async move {
                let Some(this) = weak.upgrade() else {
                    anyhow::bail!("The streams runtime has gone")
                };
                this.prepare().await
            }
            .boxed()
        });
        run.prepare = Some(prepare);
        run.redact = Some(this.redactor.as_redact());
        if let Err(error) = this.process.ensure(run, cancel.clone()).await {
            return Err(this.explain(error).await);
        }
        // Running, on the ports it was started on: whatever changed since is answered and reloaded in place on them.
        this.answer(spec.auth.as_ref()).await?;
        this.write_config().await?;
        this.check_version(&installed.version, &cancel).await;
        let publishing = serving.moq.as_ref().map(|moq| Publishing {
            moq: moq.path.clone(),
            sockets: this.sockets.clone(),
        });
        let pushed = pushed_paths(&spec.paths);
        let pushed_publishers: Vec<MoqPublisher> = spec
            .publishers
            .iter()
            .filter(|publisher| pushed.contains(publisher.path.as_str()))
            .cloned()
            .collect();
        this.pushed.set(publishing.clone(), &pushed_publishers);
        this.transcoders.set(publishing, &spec.publishers);
        this.relay_check.set(
            spec.publishers
                .iter()
                .map(|publisher| CheckedBroadcast {
                    exposure_id: publisher.exposure_id.clone(),
                    connect: publisher.connect.clone(),
                    token: publisher.token.clone(),
                    broadcast: publisher.broadcast.clone(),
                })
                .collect(),
        );
        Self::register(this, spec).await;
        this.binaries.prune(&installed, 1).await?;
        if let Some(installed) = serving.moq.as_ref().and_then(|moq| moq.installed.as_ref()) {
            this.binaries.prune(installed, 1).await?;
        }
        Ok(())
    }

    /// Each publisher's sockets hosted, and no other's: its relays socket sending where it publishes now, with the
    /// token that admits it there (a renewal, presented in band by the CLI), and its status socket heard; and the same,
    /// apart, for the transcoder of each with made sizes (transcode.rs). A relay refusing either's token as expired
    /// has the publisher's credential asked for again at once (`RelayReach::expired`).
    fn host_sockets(&self, publishers: &[MoqPublisher]) {
        let mut kept = Vec::new();
        for publisher in publishers {
            let exposure_id = publisher.exposure_id.clone();
            let entries = peer_entries(
                &publisher.connect,
                publisher.token.as_deref(),
                publisher.standby.as_deref(),
            );
            self.sockets.relays(&exposure_id).set(&entries);
            let (exposure, reach) = (exposure_id.clone(), self.reach.clone());
            self.sockets.status(
                &exposure_id,
                Arc::new(move |status| publisher_status(&exposure, &status, &reach)),
            );
            kept.push((SocketUse::Relays, exposure_id.clone()));
            kept.push((SocketUse::Status, exposure_id));
            if transcodes(publisher) {
                kept.extend(host_transcoder_sockets(
                    &self.sockets,
                    publisher,
                    &self.reach,
                ));
            }
        }
        self.sockets.keep(&kept);
    }

    /// Readies MediaMTX's start, once the one before is gone (`prepare`): chooses its ports, keeping off those the
    /// last start could not bind, answers its authentication requests on its own, and writes its config for them.
    /// Fails if a pinned port is in use, failing the start.
    async fn prepare(&self) -> anyhow::Result<()> {
        let serving = self
            .serving
            .read()
            .clone()
            .ok_or_else(|| anyhow::anyhow!("MediaMTX has no spec to serve"))?;
        let unbound = self.unbound().await;
        *self.started_at.lock() = None;
        for (port, said) in &unbound {
            tracing::warn!(
                port,
                said,
                "MediaMTX could not listen on a port as it started"
            );
        }
        // Nothing asks while no MediaMTX runs, and the answers' port is chosen with the rest.
        self.stop_answering().await;
        let chosen = choose_mediamtx_ports(
            &self.directory,
            &self.pins,
            unbound.keys().copied().collect(),
        )
        .await?;
        for moved in &chosen.moved {
            self.moved(moved);
        }
        self.listening.set(chosen.ports);
        self.answer(serving.spec.auth.as_ref()).await?;
        self.write_config().await?;
        *self.started_at.lock() = Some(log_end(self.process.log()).await);
        Ok(())
    }

    /// Says a port moved: a warning and an event for one readers use, only a note for one on loopback.
    fn moved(
        &self,
        PortMove {
            role,
            wanted,
            chosen,
        }: &PortMove,
    ) {
        if scope_of(role) == Scope::Loopback {
            tracing::info!(
                role,
                wanted,
                chosen,
                "A MediaMTX port is unavailable, so it is on another"
            );
            return;
        }
        tracing::warn!(
            role,
            wanted,
            chosen,
            "A MediaMTX port is unavailable, so it listens on another"
        );
        let mut data = serde_json::Map::new();
        data.insert("key".to_owned(), "streams".into());
        data.insert("role".to_owned(), role.clone().into());
        data.insert("wanted".to_owned(), (*wanted).into());
        data.insert("chosen".to_owned(), (*chosen).into());
        self.journal.event("mediamtx.port.moved", data, None);
    }

    /// Where MediaMTX was started last time, before the first start of this agent's: an orphan of an agent killed
    /// outright answers there, and is stopped before the new one starts.
    async fn recall(&self) {
        if self.recalled.swap(true, Ordering::SeqCst) {
            return;
        }
        let remembered = remembered_ports(&self.directory).await;
        self.listening
            .set(self.pins.over(remembered.over(self.listening.ports())));
    }

    /// The ports MediaMTX said it could not listen on as it was last started, and what it said.
    async fn unbound(&self) -> std::collections::BTreeMap<u16, String> {
        let started_at = *self.started_at.lock();
        match started_at {
            Some(from) => bind_failures(self.process.log(), from).await,
            None => Default::default(),
        }
    }

    /// A failed start, with what MediaMTX said of the ports it could not listen on.
    async fn explain(&self, error: anyhow::Error) -> anyhow::Error {
        let unbound = self.unbound().await;
        if unbound.is_empty() {
            return error;
        }
        let said: Vec<String> = unbound.into_values().collect();
        error.context(said.join("; "))
    }

    /// Answers MediaMTX's authentication requests by `auth`, on its port, or stops answering without it. Only a changed
    /// `auth` restarts the answering, which refuses for the moment it is down.
    async fn answer(&self, auth: Option<&MediamtxAuth>) -> anyhow::Result<()> {
        let mut answering = self.answering.lock().await;
        if answering.as_ref().map(|server| &server.auth) == auth {
            return Ok(());
        }
        if let Some(server) = answering.take() {
            server.close().await;
        }
        let Some(auth) = auth else { return Ok(()) };
        let address = self.listening.reach().auth_listen;
        let server = AuthServer::serve(
            &address,
            auth.clone(),
            &self.identity,
            self.key_digests.clone(),
        )
        .await?;
        *answering = Some(server);
        Ok(())
    }

    async fn stop_answering(&self) {
        if let Some(server) = self.answering.lock().await.take() {
            server.close().await;
        }
    }

    /// The moq CLI, if the spec has publishers for it to run: the build the agent is given, or the release, installed.
    /// Which encoder it makes sizes with is asked once, for the agent's status.
    async fn install_moq(
        &self,
        spec: &StreamsSpec,
        cancel: Cancel,
    ) -> anyhow::Result<Option<MoqInstall>> {
        if spec.publishers.is_empty() {
            return Ok(None);
        }
        let install = match &self.moq_build {
            Some(build) => MoqInstall {
                path: build.clone(),
                installed: None,
            },
            None => {
                let manifest = moq_manifest();
                let installed = match self.binaries.find(&manifest).await {
                    Some(installed) => installed,
                    None => {
                        self.binaries
                            .install(&manifest, VERSION_ARGS, cancel)
                            .await?
                    }
                };
                MoqInstall {
                    path: installed.path.clone(),
                    installed: Some(installed),
                }
            }
        };
        let transcoded = spec.publishers.iter().any(|publisher| {
            publisher
                .sizes
                .as_ref()
                .is_some_and(|s| !s.transcoded.is_empty())
        });
        if transcoded {
            let (encoder, path) = (self.encoder.clone(), install.path.clone());
            tokio::spawn(async move { encoder.probe(&path).await });
        }
        Ok(Some(install))
    }

    /// Reports the version the MediaMTX serving says it is, warning when it is not the release installed: the config
    /// is written for that release, and another may read it differently.
    async fn check_version(&self, installed: &str, cancel: &Cancel) {
        let api = self.listening.api();
        let serving = tokio::select! {
            () = cancel.cancelled() => None,
            version = api.version(SERVING_PROBE_TIMEOUT) => version.ok().flatten(),
        };
        let said = serving.clone();
        self.update(|status| status.serving_version = said);
        if let Some(serving) = serving
            && serving != installed
        {
            tracing::warn!(
                serving,
                installed,
                "MediaMTX says it is another version than was installed"
            );
        }
    }

    /// Registers the spec's gateway's endpoints, renewed while MediaMTX serves, or withdraws them when it names none.
    /// The hostname is the certificate's, if the spec has one.
    async fn register(this: &Arc<Self>, spec: &StreamsSpec) {
        let Some(gateway_id) = &spec.gateway_id else {
            this.registration.withdraw().await;
            return;
        };
        let hostname = spec.tls.as_ref().map(|tls| tls.hostname.clone());
        let weak = Arc::downgrade(this);
        this.registration.register(
            gateway_id,
            Arc::new(move || {
                let (weak, hostname) = (weak.clone(), hostname.clone());
                async move {
                    let Some(this) = weak.upgrade() else {
                        return Ok(Vec::new());
                    };
                    Ok(this.realised(hostname.as_deref()).await)
                }
                .boxed()
            }),
        );
    }

    /// Where MediaMTX's servers are reached as it serves now: at the gateway's hostname with TLS, or at the address the
    /// agent prefers without. None while it is not serving (as its control API answers: nothing else answers in its
    /// place while the agent runs it), or the agent has no address to give.
    async fn realised(&self, hostname: Option<&str>) -> Vec<RealisedEndpoint> {
        if !self.listening.api().alive(SERVING_PROBE_TIMEOUT).await {
            return Vec::new();
        }
        let ports = self.listening.ports();
        if let Some(hostname) = hostname {
            return realised_endpoints(&ports, hostname, true);
        }
        match preferred_address() {
            Some(address) => realised_endpoints(&ports, &address.to_string(), false),
            None => Vec::new(),
        }
    }

    /// Downloads and checks the release, which the status reports while it lasts.
    async fn install(&self, cancel: Cancel) -> anyhow::Result<Installed> {
        self.update(|status| status.installing = true);
        let installed = self
            .binaries
            .install(&mediamtx_manifest(), VERSION_ARGS, cancel)
            .await;
        self.update(|status| status.installing = false);
        installed
    }

    /// Writes the config as it renders now, after any write before it, and only when it has changed: a running
    /// MediaMTX reloads the file whenever it is written.
    async fn write_config(&self) -> anyhow::Result<()> {
        let _serially = self.config_writes.lock().await;
        let config = self.render()?;
        if let Some(parent) = self.config_path.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }
        let written = tokio::fs::read_to_string(&self.config_path).await.ok();
        if written.as_deref() != Some(config.as_str()) {
            // It carries camera credentials and forward tokens.
            ctv_agent_core::files::write_private(&self.config_path, config).await?;
        }
        Ok(())
    }

    /// The config MediaMTX is to serve for the latest spec, on the ports it listens on now.
    fn render(&self) -> anyhow::Result<String> {
        let serving = self
            .serving
            .read()
            .clone()
            .ok_or_else(|| anyhow::anyhow!("MediaMTX has no spec to serve"))?;
        let spec = &serving.spec;
        let ports = self.listening.ports();
        let reach = self.listening.reach();
        let trusted = self.trusted_clocks.read().clone();
        let publishing = serving.moq.as_ref().map(|moq| MoqPublishing {
            moq: moq.path.as_path(),
            publishers: &spec.publishers,
            sockets: &self.sockets,
        });
        render_config(&Rendered {
            ports: &ports,
            reach: &reach,
            paths: &spec.paths,
            previews: &spec.previews,
            auth: spec.auth.as_ref(),
            publishing,
            forwards: &spec.forwards,
            available: Some(&serving.available),
            tls: serving.tls.as_ref(),
            trusted_clocks: Some(&trusted),
        })
    }

    /// Has the MediaMTX running serve the latest config, when something besides the spec changes it (a camera's clock
    /// trust); a MediaMTX not running yet is configured as it starts.
    async fn reconfigure(&self) {
        let running = self.process.status().borrow().state == ProcessState::Running;
        if self.serving.read().is_none() || !running {
            return;
        }
        if let Err(error) = self.write_config().await {
            tracing::warn!(
                "MediaMTX could not be reconfigured for a camera clock trusted or not: {error:#}"
            );
        }
    }

    /// The certificate's files, written for MediaMTX to read, or none, with any earlier certificate's removed.
    async fn write_tls(&self, spec: &StreamsSpec) -> anyhow::Result<Option<TlsFiles>> {
        match &spec.tls {
            None => {
                remove_tls_files(&self.tls_directory).await?;
                Ok(None)
            }
            Some(tls) => Ok(Some(write_tls_files(&self.tls_directory, tls).await?)),
        }
    }

    fn update(&self, change: impl FnOnce(&mut SystemStreamsRuntime)) {
        self.status.send_modify(change);
    }

    /// The process's status as the runtime's: a MediaMTX that is not running says nothing about its version.
    fn watch_process(this: &Arc<Self>) -> JoinHandle<()> {
        let weak = Arc::downgrade(this);
        let mut process = this.process.status();
        tokio::spawn(async move {
            loop {
                let status: ProcessStatus = process.borrow_and_update().clone();
                let Some(this) = weak.upgrade() else { return };
                this.update(|runtime| {
                    runtime.state = match status.state {
                        ProcessState::Stopped => SystemStreamsRuntimeState::Stopped,
                        ProcessState::Starting => SystemStreamsRuntimeState::Starting,
                        ProcessState::Running => SystemStreamsRuntimeState::Running,
                        ProcessState::Crashed => SystemStreamsRuntimeState::Crashed,
                    };
                    runtime.pid = status.pid.map(f64::from);
                    runtime.restarts = f64::from(status.restarts);
                    runtime.last_error = status.last_error.clone();
                    if status.state != ProcessState::Running {
                        runtime.serving_version = None;
                    }
                });
                drop(this);
                if process.changed().await.is_err() {
                    return;
                }
            }
        })
    }

    /// A camera's clock trusted, or no longer: its paths' config changes, which MediaMTX reloads (restarting them).
    fn watch_clocks(this: &Arc<Self>, mut trusted: TrustedClocks) -> JoinHandle<()> {
        let weak = Arc::downgrade(this);
        tokio::spawn(async move {
            loop {
                let now = trusted.borrow_and_update().clone();
                let Some(this) = weak.upgrade() else { return };
                *this.trusted_clocks.write() = now;
                this.reconfigure().await;
                drop(this);
                if trusted.changed().await.is_err() {
                    return;
                }
            }
        })
    }
}

/// What a publisher's moq CLI says of its session: a refusal as expired asks for its credential again at once.
fn publisher_status(exposure_id: &str, status: &MoqStatus, reach: &RelayReach) {
    let relay = status_relay(status);
    match status {
        MoqStatus::Refused {
            kind: RefusalKind::Expired,
            ..
        } => reach.expired(exposure_id),
        MoqStatus::Refused { kind, .. } => {
            tracing::error!(%exposure_id, %relay, ?kind, "The relay refused the publisher of the exposure");
        }
        _ => {
            tracing::debug!(%exposure_id, %relay, state = status.state(), "The publisher says how its link is")
        }
    }
}
