//! The `obs` key, fulfilled by an OBS the machine runs and the agent does not manage (docs/rust-agent.md): the agent
//! never installs, launches or configures it through files, and reaches it over obs-websocket at `AGENT_OBS_URL`. OBS
//! streams whatever is on its programme to the program MediaMTX, which forwards, previews and records it
//! (crate::program); the streams OBS reads are relayed into the same MediaMTX (crate::inputs). What is on screen is
//! not this runtime's: the `show` key drives the scenes, or something outside the studio does, which reads how to
//! reach OBS from the studio API, as this reports it. Keeping OBS streaming, and recording, is the renderer's
//! (crate::obs::renderer), behind the [`ProgramRenderer`] seam.
//!
//! An output whose renderer is `native` is drawn by vignette's native runtime instead (crate::native): the same program
//! MediaMTX, inputs and reports, but no obs-websocket connection, and no report of how to drive OBS. The spec says
//! which; the `show` key follows its layers into whichever this runs ([`ObsRuntime::renderer_choice`]).
//!
//! What differs from the TypeScript agent's managed OBS: no OBS binary, profile or launch; the scene collection is
//! whatever OBS has open, reported as it is; the encoding can't be set, so how OBS's settings differ from the plan's is
//! the status's `lastError`; and OBS going away is reconnected to, never relaunched.

pub mod renderer;

use std::collections::HashMap;
use std::num::NonZeroU64;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use conservationtv_agent_sdk::versions::system_get_v3::{
    SystemObsRuntime, SystemObsRuntimeControl, SystemObsRuntimeInputs, SystemObsRuntimeProgram,
    SystemObsRuntimeProgramInputsValue, SystemObsRuntimeProgramState, SystemObsRuntimeRecording,
    SystemObsRuntimeReports, SystemObsRuntimeState, SystemObsRuntimeStreaming,
};
use conservationtv_schema::reports::{SubjectKind, subject};
use conservationtv_studio_sdk::versions::organisations_channels_ingest_v1::ChannelIngestV1Params;
use conservationtv_studio_sdk::versions::organisations_outputs_control_report_v1::ControlReportV1Params;
use ctv_agent_core::Ctx;
use ctv_agent_core::binaries::BinaryStore;
use ctv_agent_core::binaries::manifests::{
    binary_store, mediamtx, moq_manifest, moq_path, vignette_native_manifest,
};
use ctv_agent_core::config::NativeVideoCodec;
use ctv_agent_core::converge::{Cancel, Runtime};
use ctv_agent_core::process::ProcessState;
use parking_lot::Mutex;
use tokio::sync::watch;
use tokio::task::JoinHandle;

pub use renderer::{BASE_SCENE, ObsRenderer, ProgramScene};

use crate::native::NativeRenderer;

use crate::inputs::{InputRelays, InputsStatus, RelayBinaries};
use crate::program::metrics::{
    ProgramMetrics, ProgramMetricsStatus, ProgramSubjects, ShowLayerReadings,
};
use crate::program::{
    DEFAULT_PROGRAM_PORTS, PROGRAM_KEY, ProgramForward, ProgramMediamtx, ProgramStatus,
};
use crate::renderer::{
    ProgramRenderer, ProgramTarget, Recording, RecordingTarget, RenderPlan, RendererState,
    RendererStatus, Streaming,
};
use crate::spec::{Control, Forward, ObsSpec, Renderer};

/// How often to ask for the channels' ingests again: a stream key reset on Twitch is picked up within this.
const INGEST_REFRESH: Duration = Duration::from_secs(30 * 60);
/// How soon to ask again when an ingest could not be read, or how to reach OBS could not be reported.
const RETRY: Duration = Duration::from_secs(60);

/// The only recorder kind there is: OBS recording the programme alongside streaming it.
const OBS_RECORDER: &str = "obs";

/// What the runtime itself says of the key, beside its parts' statuses.
struct Meta {
    output: Option<String>,
    control: Option<Control>,
    /// Whether a binary is being downloaded and checked.
    installing: bool,
    /// Whether the program MediaMTX's status is shown: from the start, as the TypeScript runtime's, which subscribes
    /// to it as it is made; none from a finalize until it next changes.
    program: bool,
}

impl Default for Meta {
    fn default() -> Self {
        Self {
            output: None,
            control: None,
            installing: false,
            program: true,
        }
    }
}

#[derive(Default)]
struct Tasks {
    forwards: Vec<Forward>,
    refresh: Option<JoinHandle<()>>,
    reporting: Option<JoinHandle<()>>,
    /// What was last reported of how to drive OBS.
    reported: Option<String>,
}

struct Core {
    ctx: Ctx,
    directory: PathBuf,
    binaries: BinaryStore,
    renderer: Arc<ObsRenderer>,
    native: Arc<NativeRenderer>,
    /// Which renderer draws the programme, as the spec last said: none until one has.
    choice: watch::Sender<Option<Renderer>>,
    program: Arc<ProgramMediamtx>,
    inputs: Arc<InputRelays>,
    metrics: ProgramMetrics,
    /// Each layer of the show, as the `show` key last saw it, for the programme's reports.
    show_layers: ShowLayerReadings,
    meta: Mutex<Meta>,
    tasks: Mutex<Tasks>,
    status: watch::Sender<SystemObsRuntime>,
}

/// The `obs` key's runtime.
pub struct ObsRuntime {
    core: Arc<Core>,
    composing: JoinHandle<()>,
}

impl ObsRuntime {
    /// The runtime, in `<directory>/obs`, for the OBS `ctx.config.obs` names. Spawns its status task: call it within a
    /// Tokio runtime.
    pub fn new(ctx: Ctx) -> Self {
        let directory = ctx.config.directory.join("obs");
        let renderer = Arc::new(ObsRenderer::new(ctx.config.obs.clone()));
        let program = Arc::new(ProgramMediamtx::new(
            directory.join("program"),
            DEFAULT_PROGRAM_PORTS,
            ctx.reach.clone(),
        ));
        let native = Arc::new(NativeRenderer::new(
            &ctx.config,
            directory.join("native"),
            program.clone(),
        ));
        let (choice, _) = watch::channel(None);
        let inputs = Arc::new(InputRelays::new(
            ctx.studio.clone(),
            ctx.reach.clone(),
            program.clone(),
            directory.join("inputs"),
        ));
        let (reading, native_reading, choosing) =
            (renderer.clone(), native.clone(), choice.subscribe());
        let show_layers = ShowLayerReadings::default();
        let metrics = ProgramMetrics::new(
            &ctx.reporter,
            program.clone(),
            Arc::new(move || match *choosing.borrow() {
                Some(Renderer::Native) => native_reading.reading(),
                _ => reading.reading(),
            }),
            show_layers.clone(),
        );
        let (status, _) = watch::channel(stopped_status());
        let core = Arc::new(Core {
            binaries: binary_store(&ctx.config),
            ctx,
            directory,
            renderer,
            native,
            choice,
            program,
            inputs,
            metrics,
            show_layers,
            meta: Mutex::new(Meta::default()),
            tasks: Mutex::new(Tasks::default()),
            status,
        });
        let composing = tokio::spawn(compose(Arc::downgrade(&core)));
        Self { core, composing }
    }

    /// Where the `show` key writes each layer of the show as it last saw it, for the programme's reports.
    pub fn show_layers(&self) -> ShowLayerReadings {
        self.core.show_layers.clone()
    }

    /// The renderer: what the `show` key drives the programme scene of, and reaches OBS through.
    pub fn renderer(&self) -> Arc<ObsRenderer> {
        self.core.renderer.clone()
    }

    /// vignette's native runtime: what the `show` key stacks its layers into when the output is drawn by it.
    pub fn native(&self) -> Arc<NativeRenderer> {
        self.core.native.clone()
    }

    /// Which renderer draws the programme, as the spec last said, as it changes: none until a spec has said.
    pub fn renderer_choice(&self) -> watch::Receiver<Option<Renderer>> {
        self.core.choice.subscribe()
    }

    /// The streams OBS plays, relayed while it reads them: what the `show` key's sources read.
    pub fn inputs(&self) -> Arc<InputRelays> {
        self.core.inputs.clone()
    }

    /// Where vignette's OBS target keeps the files OBS loads for its sources.
    pub fn vignette_directory(&self) -> PathBuf {
        self.core.directory.join("vignette")
    }
}

#[async_trait::async_trait]
impl Runtime for ObsRuntime {
    type Spec = ObsSpec;
    type Status = SystemObsRuntime;

    fn status(&self) -> watch::Receiver<SystemObsRuntime> {
        self.core.status.subscribe()
    }

    /// Prepares Vignette for native output and installs moq and MediaMTX as needed.
    /// Keeps the program MediaMTX running, forwarding to the spec's channels,
    /// publishing to its previews, and relaying the streams OBS reads; then OBS kept streaming to it (and recording,
    /// with a recorder), the programme's reports, and how to drive OBS reported. Resolves once all of that is under
    /// way: OBS answering is the renderer's to wait for.
    async fn execute(&self, spec: ObsSpec, cancel: Cancel) -> anyhow::Result<()> {
        let core = &self.core;
        let native = spec.output.renderer == Renderer::Native;
        // Publishing the choice wakes the show immediately. Finish the install first so it can
        // start the process, and leave a working OBS output alone if the download fails.
        if native && !core.native.prepared() {
            let download = core
                .binaries
                .find(&vignette_native_manifest())
                .await
                .is_none();
            core.installing(
                download,
                core.native.prepare(&core.binaries, cancel.clone()),
            )
            .await?;
        }
        // The renderer it was moved off stops, so the output isn't sent out by both.
        let previous = core.choice.send_replace(Some(spec.output.renderer));
        if previous != Some(spec.output.renderer) {
            if native {
                core.abort_reporting();
                core.renderer.stop().await;
            } else {
                core.native.stop().await;
            }
        }
        core.update(|meta| {
            meta.output = Some(spec.output.id.clone());
            meta.control = Some(spec.output.control);
            meta.program = true;
        });
        let moq_installed =
            core.config_moq().is_some() || core.binaries.find(&moq_manifest()).await.is_some();
        let moq = core
            .installing(
                !moq_installed,
                moq_path(&core.binaries, &core.ctx.config, cancel.clone()),
            )
            .await?;
        let mediamtx_installed = core
            .binaries
            .find(&ctv_agent_core::binaries::manifests::mediamtx_manifest())
            .await
            .is_some();
        let mediamtx = core
            .installing(
                !mediamtx_installed,
                mediamtx(&core.binaries, cancel.clone()),
            )
            .await?;
        let codec = if native {
            core.ctx.config.native_video_codec
        } else {
            NativeVideoCodec::H264
        };
        if codec == NativeVideoCodec::Hevc
            && (!spec.forwards.is_empty() || !spec.previews.is_empty())
        {
            tracing::warn!(
                "Native HEVC is enabled. Each forward and preview must support HEVC. Use AGENT_NATIVE_VIDEO_CODEC=h264 for AVC-only destinations."
            );
        }
        core.program
            .ensure(&mediamtx, moq.clone(), codec, cancel.clone())
            .await?;
        Core::forward(core, spec.forwards.clone()).await?;
        core.program.set_previews(spec.previews.clone()).await?;
        core.inputs
            .serve(
                &spec.output.organisation_id,
                RelayBinaries {
                    moq,
                    mediamtx: mediamtx.path.clone(),
                },
            )
            .await?;
        let recording = core.recording_target(spec.recording.as_ref());
        let recorder = recording
            .as_ref()
            .map(|recording| subject(SubjectKind::Recorder, &recording.recorder_id));
        let target = ProgramTarget {
            server: core.program.server(),
            key: PROGRAM_KEY.to_owned(),
        };
        let plan = RenderPlan {
            target,
            encoding: spec.encoding,
            recording,
        };
        core.active().render(plan).await?;
        core.metrics.apply(ProgramSubjects {
            program: spec.program.subject_id.clone(),
            recorder,
        });
        if !native {
            Core::report(core, &spec);
        }
        if let Err(error) = core.binaries.prune(&mediamtx, 1).await {
            tracing::warn!("Older MediaMTX releases could not be removed: {error:#}");
        }
        if core.config_moq().is_none()
            && let Some(moq) = core.binaries.find(&moq_manifest()).await
            && let Err(error) = core.binaries.prune(&moq, 1).await
        {
            tracing::warn!("Older moq CLI releases could not be removed: {error:#}");
        }
        Ok(())
    }

    /// The key is absent: stop watching and relaying, stop OBS's stream (OBS itself is the user's), then the program
    /// MediaMTX.
    async fn finalize(&self, _cancel: Cancel) -> anyhow::Result<()> {
        let core = &self.core;
        core.abort_tasks();
        core.metrics.stop();
        core.renderer.stop().await;
        core.native.stop().await;
        core.inputs.stop().await;
        core.program.stop().await;
        core.update(|meta| {
            *meta = Meta {
                program: false,
                ..Meta::default()
            }
        });
        Ok(())
    }

    /// The agent is stopping, and the program MediaMTX goes with it; OBS is left as it is, its stream stopped.
    async fn dispose(&self) {
        let core = &self.core;
        core.abort_tasks();
        core.metrics.stop();
        core.renderer.stop().await;
        core.native.stop().await;
        core.inputs.dispose().await;
        core.program.dispose().await;
        self.composing.abort();
    }
}

impl Core {
    fn config_moq(&self) -> Option<&PathBuf> {
        self.ctx.config.moq.as_ref()
    }

    fn update(&self, change: impl FnOnce(&mut Meta)) {
        change(&mut self.meta.lock());
        self.status.send_replace(self.composed());
    }

    /// `installing`, saying so while it downloads, when `downloads`.
    async fn installing<T>(
        &self,
        downloads: bool,
        installing: impl Future<Output = anyhow::Result<T>>,
    ) -> anyhow::Result<T> {
        if downloads {
            self.update(|meta| meta.installing = true);
        }
        let installed = installing.await;
        if downloads {
            self.update(|meta| meta.installing = false);
        }
        installed
    }

    /// The renderer the spec says draws the programme.
    fn active(&self) -> Arc<dyn ProgramRenderer> {
        match *self.choice.borrow() {
            Some(Renderer::Native) => self.native.clone(),
            _ => self.renderer.clone(),
        }
    }

    /// Stop reporting how to drive OBS: the output is no longer drawn by it.
    fn abort_reporting(&self) {
        let mut tasks = self.tasks.lock();
        if let Some(task) = tasks.reporting.take() {
            task.abort();
        }
        tasks.reported = None;
    }

    fn abort_tasks(&self) {
        let mut tasks = self.tasks.lock();
        for task in [tasks.refresh.take(), tasks.reporting.take()]
            .into_iter()
            .flatten()
        {
            task.abort();
        }
        tasks.reported = None;
    }

    /// Forward the programme to the channels' ingests, asked for now and again every half hour. A channel whose
    /// ingest can't be read keeps the ingest it last had, if any, and is asked for again a minute on.
    async fn forward(this: &Arc<Self>, forwards: Vec<Forward>) -> anyhow::Result<()> {
        {
            let mut tasks = this.tasks.lock();
            if let Some(refresh) = tasks.refresh.take() {
                refresh.abort();
            }
            tasks.forwards = forwards.clone();
        }
        let failed = this.resolve_forwards(&forwards).await?;
        let weak = Arc::downgrade(this);
        let refresh = tokio::spawn(async move {
            let mut delay = if failed { RETRY } else { INGEST_REFRESH };
            loop {
                tokio::time::sleep(delay).await;
                let Some(core) = weak.upgrade() else { return };
                let forwards = core.tasks.lock().forwards.clone();
                delay = match core.resolve_forwards(&forwards).await {
                    Ok(false) => INGEST_REFRESH,
                    Ok(true) => RETRY,
                    Err(error) => {
                        tracing::warn!("The programme's forwards could not be written: {error:#}");
                        RETRY
                    }
                };
            }
        });
        this.tasks.lock().refresh = Some(refresh);
        Ok(())
    }

    /// Each forward's ingest, read afresh, given to the program MediaMTX: whether any could not be read.
    async fn resolve_forwards(&self, forwards: &[Forward]) -> anyhow::Result<bool> {
        let known: HashMap<String, ProgramForward> = self
            .program
            .forwards_now()
            .into_iter()
            .map(|forward| (forward.channel_id.clone(), forward))
            .collect();
        let mut resolved = Vec::new();
        let mut failed = false;
        for forward in forwards {
            let ingest = match self.ingest(forward).await {
                Ok(ingest) => Some(ingest),
                Err(error) => {
                    tracing::error!(
                        channel = %forward.channel_id,
                        "The ingest for channel {} is unavailable: {error:#}",
                        forward.channel_id
                    );
                    failed = true;
                    None
                }
            };
            if let Some(using) = ingest.or_else(|| known.get(&forward.channel_id).cloned()) {
                resolved.push(ProgramForward {
                    forward_id: forward.forward_id.clone(),
                    ..using
                });
            }
        }
        self.program.set_forwards(resolved).await?;
        Ok(failed)
    }

    /// The channel's ingest, as the device: a stream key it keeps in memory only.
    async fn ingest(&self, forward: &Forward) -> anyhow::Result<ProgramForward> {
        let organisation = uuid::Uuid::parse_str(&forward.organisation_id)?;
        let channel = uuid::Uuid::parse_str(&forward.channel_id)?;
        let params = ChannelIngestV1Params::new(organisation, channel);
        let ingest = self
            .ctx
            .studio
            .organisations()
            .channels()
            .ingest()
            .v1(params)
            .await?;
        Ok(ProgramForward {
            forward_id: forward.forward_id.clone(),
            channel_id: forward.channel_id.clone(),
            url: ingest.url,
            key: ingest.key,
        })
    }

    /// Report how to drive OBS from outside (`organisations.outputs.control.report`) whenever it differs from what was
    /// last reported, once OBS has said which scene collection it has open: tried again a minute on if the studio API
    /// doesn't take it. Not without a password: obs-websocket with authentication off is not to be driven from
    /// outside.
    fn report(this: &Arc<Self>, spec: &ObsSpec) {
        let connection = this.ctx.config.obs.clone();
        let Some(password) = connection.password.clone() else {
            tracing::info!("How to drive OBS is not reported: obs-websocket has no password");
            return;
        };
        let port = url::Url::parse(&connection.url)
            .ok()
            .and_then(|url| url.port_or_known_default());
        let Some(port) = port.and_then(|port| NonZeroU64::new(u64::from(port))) else {
            tracing::warn!("How to drive OBS is not reported: its URL has no port");
            return;
        };
        let (Ok(organisation), Ok(output)) = (
            uuid::Uuid::parse_str(&spec.output.organisation_id),
            uuid::Uuid::parse_str(&spec.output.id),
        ) else {
            return;
        };
        let weak = Arc::downgrade(this);
        let mut renderer = this.renderer.status();
        let task = tokio::spawn(async move {
            loop {
                let collection = renderer.borrow_and_update().collection.clone();
                if let Some(collection) = collection {
                    let Some(core) = weak.upgrade() else { return };
                    let input_url = core.program.input_template();
                    let text = format!(
                        "{organisation} {output} {port} {collection} {input_url} {}",
                        password.len()
                    );
                    let reported = core.tasks.lock().reported.clone();
                    if reported.as_deref() != Some(text.as_str()) {
                        let built = (|| -> anyhow::Result<ControlReportV1Params> {
                            Ok(ControlReportV1Params::new(
                                organisation,
                                output,
                                port,
                                password
                                    .parse()
                                    .map_err(|error| anyhow::anyhow!("{error}"))?,
                                collection
                                    .parse()
                                    .map_err(|error| anyhow::anyhow!("{error}"))?,
                                input_url
                                    .parse()
                                    .map_err(|error| anyhow::anyhow!("{error}"))?,
                            ))
                        })();
                        let sent = match built {
                            Ok(params) => core
                                .ctx
                                .studio
                                .organisations()
                                .outputs()
                                .control()
                                .report()
                                .v1(params)
                                .await
                                .map_err(anyhow::Error::from),
                            Err(error) => Err(error),
                        };
                        match sent {
                            Ok(()) => core.tasks.lock().reported = Some(text),
                            Err(error) => {
                                tracing::warn!("How to drive OBS could not be reported: {error:#}");
                                drop(core);
                                tokio::time::sleep(RETRY).await;
                                continue;
                            }
                        }
                    }
                }
                if renderer.changed().await.is_err() {
                    return;
                }
            }
        });
        if let Some(previous) = this.tasks.lock().reporting.replace(task) {
            previous.abort();
        }
    }

    /// Where OBS records for the spec's recorder: a directory of the recorder's own in the runtime's. None without a
    /// recorder, or for a kind this agent doesn't know.
    fn recording_target(
        &self,
        recording: Option<&crate::spec::Recording>,
    ) -> Option<RecordingTarget> {
        let recording = recording?;
        if recording.kind != OBS_RECORDER {
            tracing::error!(
                recorder = %recording.recorder_id,
                "Recorder {} is of a kind this agent cannot record: {}",
                recording.recorder_id,
                recording.kind
            );
            return None;
        }
        let directory = self
            .directory
            .join("recordings")
            .join(&recording.recorder_id);
        Some(RecordingTarget {
            recorder_id: recording.recorder_id.clone(),
            directory,
        })
    }

    /// The key's status, from the runtime's own and its parts'.
    fn composed(&self) -> SystemObsRuntime {
        let renderer = self.active().status().borrow().clone();
        let program = self.program.status().borrow().clone();
        let inputs = self.inputs.status().borrow().clone();
        let reports = self.metrics.status().borrow().clone();
        let meta = self.meta.lock();
        status_of(
            &meta,
            &renderer,
            meta.program.then_some(&program),
            &inputs,
            &reports,
        )
    }
}

/// Keeps the key's status composed from its parts' as any of them changes, until the core goes.
async fn compose(core: std::sync::Weak<Core>) {
    let Some(strong) = core.upgrade() else { return };
    let mut renderer = strong.renderer.status();
    let mut native = strong.native.status();
    let mut choice = strong.choice.subscribe();
    let mut program = strong.program.status();
    let mut inputs = strong.inputs.status();
    let mut reports = strong.metrics.status();
    drop(strong);
    loop {
        let Some(strong) = core.upgrade() else { return };
        strong.status.send_replace(strong.composed());
        // A program MediaMTX started again may have had to move its RTMP port: OBS follows it there.
        if program.borrow().process.state == ProcessState::Running {
            let server = strong.program.server();
            strong.renderer.retarget(&server);
            strong.native.retarget(&server);
        }
        drop(strong);
        tokio::select! {
            changed = renderer.changed() => if changed.is_err() { return },
            changed = native.changed() => if changed.is_err() { return },
            changed = choice.changed() => if changed.is_err() { return },
            changed = program.changed() => {
                if changed.is_err() { return }
                if let Some(strong) = core.upgrade() {
                    strong.meta.lock().program = true;
                }
            },
            changed = inputs.changed() => if changed.is_err() { return },
            changed = reports.changed() => if changed.is_err() { return },
        }
    }
}

fn stopped_status() -> SystemObsRuntime {
    status_of(
        &Meta::default(),
        &RendererStatus::default(),
        None,
        &InputsStatus::default(),
        &ProgramMetricsStatus {
            sampler: ctv_agent_core::reporting::SamplerStatus::STOPPED,
            extra: Default::default(),
        },
    )
}

fn status_of(
    meta: &Meta,
    renderer: &RendererStatus,
    program: Option<&ProgramStatus>,
    inputs: &InputsStatus,
    reports: &ProgramMetricsStatus,
) -> SystemObsRuntime {
    SystemObsRuntime {
        collection: renderer.collection.clone(),
        control: meta.control.map(|control| match control {
            Control::Show => SystemObsRuntimeControl::Show,
            Control::External => SystemObsRuntimeControl::External,
        }),
        inputs: SystemObsRuntimeInputs {
            reading: inputs
                .reading
                .iter()
                .map(|(path, n)| (path.clone(), *n))
                .collect(),
        },
        installing: meta.installing,
        last_error: renderer.last_error.clone(),
        output: meta.output.clone(),
        // OBS is the user's process, not the agent's.
        pid: None,
        program: program.map(|program| SystemObsRuntimeProgram {
            forwards: program.forwards.clone(),
            // Every input relayed plays what its relay pushes: there is no offline segment behind it.
            inputs: program
                .inputs
                .iter()
                .map(|path| {
                    (
                        path.clone(),
                        SystemObsRuntimeProgramInputsValue { fallback: false },
                    )
                })
                .collect(),
            last_error: program.process.last_error.clone(),
            pid: program.process.pid.map(f64::from),
            previews: program.previews.clone(),
            restarts: f64::from(program.process.restarts),
            state: match program.process.state {
                ProcessState::Stopped => SystemObsRuntimeProgramState::Stopped,
                ProcessState::Starting => SystemObsRuntimeProgramState::Starting,
                ProcessState::Running => SystemObsRuntimeProgramState::Running,
                ProcessState::Crashed => SystemObsRuntimeProgramState::Crashed,
            },
        }),
        recording: renderer.recording.map(|recording| match recording {
            Recording::Recording => SystemObsRuntimeRecording::Recording,
            Recording::Starting => SystemObsRuntimeRecording::Starting,
            Recording::Stopping => SystemObsRuntimeRecording::Stopping,
        }),
        reports: Some(SystemObsRuntimeReports {
            last_error: reports.sampler.last_error.clone(),
            last_scraped_at: reports.extra.last_scraped_at.clone(),
            last_submitted_at: reports.sampler.last_submitted_at.clone(),
            pending: reports.sampler.pending as f64,
            running: reports.sampler.running,
            submitted: reports.sampler.submitted as f64,
        }),
        restarts: f64::from(renderer.restarts),
        // Reached is running; lost after it was reached, crashed; not yet reached, starting.
        state: match renderer.state {
            RendererState::Stopped => SystemObsRuntimeState::Stopped,
            RendererState::Starting => SystemObsRuntimeState::Starting,
            RendererState::Running => SystemObsRuntimeState::Running,
            RendererState::Unreachable => SystemObsRuntimeState::Crashed,
        },
        streaming: renderer.streaming.map(|streaming| match streaming {
            Streaming::Streaming => SystemObsRuntimeStreaming::Streaming,
            Streaming::Reconnecting => SystemObsRuntimeStreaming::Reconnecting,
            Streaming::Starting => SystemObsRuntimeStreaming::Starting,
        }),
        version: renderer.version.clone(),
    }
}
