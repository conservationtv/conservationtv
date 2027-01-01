//! Vignette's native runtime as the programme's renderer (docs/rust-agent.md, The native renderer).
//! The agent runs `vignette-native` as a child process and drives its control protocol with
//! `vignette_native_process::NativeProcess`, which restarts it with backoff when it exits or goes quiet, and replays
//! the configuration, the layers and each layer's setup and latest update into it.
//!
//! One process serves both keys that need it, as one OBS does: the `obs` key configures how it encodes and where it
//! publishes (a `stream` output to the program MediaMTX, and a `record` output into the recorder's directory while
//! there is one), and the `show` key stacks its layers into it (crate::show). It runs while either holds it.
//!
//! Its `ctv-stream` sources are a process plugin, the agent's own executable (`--source`, [`source`]): it plays each
//! from the program MediaMTX's `inputs/<stream>`, the path OBS reads, by the template the runtime's environment gives
//! it. A program MediaMTX that moves its RTMP port moves that template, so the process is started afresh there, and
//! the show follows it into the new one ([`NativeRenderer::processes`]).

pub mod source;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use ctv_agent_core::binaries::BinaryStore;
use ctv_agent_core::binaries::manifests::{VERSION_ARGS, vignette_native_manifest};
use ctv_agent_core::config::{AgentConfig, NativeVideoCodec};
use ctv_agent_core::converge::Cancel;
use parking_lot::Mutex;
use tokio::sync::{OnceCell, watch};
use tokio::task::JoinHandle;
use vignette_native_process::protocol::{
    Encoding as NativeEncoding, OutputConfig, OutputKind, OutputState, ProgramConfig, StatsReport,
};
use vignette_native_process::{NativeProcess, NativeProcessOptions, ProcessPhase};
use vignette_target::status::ConnectionPhase;

use crate::program::ProgramMediamtx;
use crate::renderer::{
    ProgramRenderer, RecordReading, Recording, RenderPlan, RendererReading, RendererState,
    RendererStatus, Streaming,
};
use crate::spec::Encoding;

/// The program's output's ID, in the runtime's configuration and reports.
const PROGRAM_OUTPUT: &str = "program";
/// The recording's.
const RECORD_OUTPUT: &str = "record";
/// How often the runtime reports its statistics. Silence for [`STALL`] restarts it.
const STATS_SECONDS: f64 = 2.0;
/// How long the runtime may report nothing before it is taken for stuck and started again: three reports missed. The
/// time a hung renderer leaves a still picture going out is this plus a start.
const STALL: Duration = Duration::from_secs(6);
/// The longest the runtime waits to be started again after it fails, however often it has: a start takes about 7 s, so
/// a runtime that fails twice in a row is still back inside half a minute. The library's own 30 s would not be.
const RESTART_MAXIMUM: Duration = Duration::from_secs(5);
/// A run this long counts as working, and the next failure is started again at once.
const RESTART_HEALTHY: Duration = Duration::from_secs(20);
/// How long the runtime has to dispose its sources and exit before it is killed: well within the agent's shutdown
/// delay.
const EXIT_GRACE: Duration = Duration::from_secs(5);

/// The process the show follows its layers into, and which one it is: a new generation is a new process.
pub type ShowProcess = Option<(u64, NativeProcess)>;

/// A running process, and what it was started with.
struct Running {
    process: NativeProcess,
    /// The inputs' template its plugin reads from.
    inputs: String,
    watching: JoinHandle<()>,
    /// The configuration last sent: the same one isn't sent again, as the runtime would start its statistics afresh.
    configured: Option<ProgramConfig>,
}

#[derive(Default)]
struct State {
    running: Option<Running>,
    generation: u64,
    plan: Option<RenderPlan>,
    /// Whether the `obs` key renders through it, and whether the `show` key stacks into it.
    rendering: bool,
    showing: bool,
    /// Frames late and dropped so far, over every report: running totals, as OBS keeps.
    late: u64,
    dropped: u64,
    reading: Option<RendererReading>,
}

struct Inner {
    /// An override or bundled executable wins. Otherwise prepare it once, before the show can follow.
    binary: OnceCell<PathBuf>,
    codec: NativeVideoCodec,
    directory: PathBuf,
    program: Arc<ProgramMediamtx>,
    state: Mutex<State>,
    status: watch::Sender<RendererStatus>,
    processes: watch::Sender<ShowProcess>,
}

/// vignette's native runtime, drawing the programme and publishing it to the program MediaMTX.
pub struct NativeRenderer {
    inner: Arc<Inner>,
}

impl NativeRenderer {
    /// Create the renderer without downloading anything. Only a native output calls [`Self::prepare`].
    pub fn new(config: &AgentConfig, directory: PathBuf, program: Arc<ProgramMediamtx>) -> Self {
        let (status, _) = watch::channel(RendererStatus::default());
        let (processes, _) = watch::channel(None);
        Self {
            inner: Arc::new(Inner {
                binary: OnceCell::new_with(config.vignette_native.clone()),
                codec: config.native_video_codec,
                directory,
                program,
                state: Mutex::new(State::default()),
                status,
                processes,
            }),
        }
    }

    /// Whether a runtime is already available, including one supplied by the host.
    pub fn prepared(&self) -> bool {
        self.inner.binary.initialized()
    }

    /// Resolve the pinned runtime once. An interrupted or failed install can be retried.
    pub async fn prepare(&self, store: &BinaryStore, cancel: Cancel) -> anyhow::Result<()> {
        self.inner
            .binary
            .get_or_try_init(|| async {
                let installed = store
                    .ensure(&vignette_native_manifest(), VERSION_ARGS, cancel)
                    .await?;
                if let Err(error) = store.prune(&installed, 1).await {
                    tracing::warn!("Older Vignette runtimes could not be removed: {error:#}");
                }
                Ok::<_, anyhow::Error>(installed.path)
            })
            .await?;
        Ok(())
    }

    /// Start the process the show stacks into if it is not already running.
    pub fn show(&self) -> anyhow::Result<()> {
        let mut state = self.inner.state.lock();
        state.showing = true;
        self.inner.ensure(&mut state)
    }

    /// The show no longer stacks into it: stopped unless the `obs` key renders through it.
    pub async fn unshow(&self) {
        let stopping = {
            let mut state = self.inner.state.lock();
            state.showing = false;
            (!state.rendering)
                .then(|| self.inner.take(&mut state))
                .flatten()
        };
        stop_running(stopping).await;
    }

    /// The process to follow the show's layers into, as it changes: none while there is none.
    pub fn processes(&self) -> watch::Receiver<ShowProcess> {
        self.inner.processes.subscribe()
    }

    /// Publishes to `server` from now on, the program MediaMTX's RTMP server once a restart moved it, and plays inputs
    /// from its new port: a process playing them from the old one is started afresh.
    pub fn retarget(&self, server: &str) {
        let inputs = self.inner.program.input_template();
        let stopping = {
            let mut state = self.inner.state.lock();
            let mut reconfigure = false;
            if let Some(plan) = state.plan.as_mut()
                && plan.target.server != server
            {
                tracing::warn!(from = %plan.target.server, to = %server, "The program MediaMTX moved: publishing there");
                plan.target.server = server.to_owned();
                reconfigure = true;
            }
            let moved = state
                .running
                .as_ref()
                .is_some_and(|running| running.inputs != inputs);
            if moved {
                let stopping = self.inner.take(&mut state);
                if let Err(error) = self.inner.ensure(&mut state) {
                    tracing::error!(
                        "vignette's native runtime could not be started again: {error:#}"
                    );
                }
                stopping
            } else {
                if reconfigure {
                    self.inner.configure(&mut state);
                }
                None
            }
        };
        if let Some(stopping) = stopping {
            tokio::spawn(stop_running(Some(stopping)));
        }
    }
}

impl Inner {
    /// Starts the process if none runs, configured as the plan says.
    fn ensure(self: &Arc<Self>, state: &mut State) -> anyhow::Result<()> {
        if state.running.is_some() {
            return Ok(());
        }
        if ctv_agent_core::process::stopping() {
            anyhow::bail!("The connector is stopping");
        }
        let binary = self
            .binary
            .get()
            .ok_or_else(|| anyhow::anyhow!("Vignette runtime is not prepared"))?;
        let inputs = self.program.input_template();
        let mut options = NativeProcessOptions::new(binary.clone());
        options.dir = Some(self.directory.clone());
        options.sources = vec![ctv_mediamtx::hold::launcher_executable()?];
        options.env = vec![(source::INPUTS_ENV.to_owned(), inputs.clone())];
        options.exit_grace = EXIT_GRACE;
        options.restart.stall = Some(STALL);
        options.restart.maximum = RESTART_MAXIMUM;
        options.restart.healthy = RESTART_HEALTHY;
        let process = NativeProcess::spawn(options);
        state.generation += 1;
        tracing::info!(
            generation = state.generation,
            "Starting vignette's native runtime"
        );
        let watching = tokio::spawn(watch_process(Arc::downgrade(self), process.clone()));
        state.running = Some(Running {
            process: process.clone(),
            inputs,
            watching,
            configured: None,
        });
        self.configure(state);
        self.processes
            .send_replace(Some((state.generation, process)));
        Ok(())
    }

    /// Takes the running process away, to be stopped: the show follows nothing until another starts.
    fn take(&self, state: &mut State) -> Option<Running> {
        let running = state.running.take()?;
        running.watching.abort();
        state.reading = None;
        self.processes.send_replace(None);
        self.status.send_replace(RendererStatus::default());
        Some(running)
    }

    /// Tells the process how to encode and where to publish: nowhere without a plan.
    fn configure(&self, state: &mut State) {
        let Some(running) = &state.running else {
            return;
        };
        let config = match &state.plan {
            None => ProgramConfig::default(),
            Some(plan) => {
                let mut outputs = vec![OutputConfig {
                    id: PROGRAM_OUTPUT.to_owned(),
                    kind: OutputKind::Stream {
                        url: format!("{}/{}", plan.target.server, plan.target.key),
                    },
                }];
                if let Some(recording) = &plan.recording {
                    if let Err(error) = std::fs::create_dir_all(&recording.directory) {
                        tracing::warn!(
                            "The recording directory {} could not be made: {error}",
                            recording.directory.display()
                        );
                    }
                    outputs.push(OutputConfig {
                        id: RECORD_OUTPUT.to_owned(),
                        kind: OutputKind::Record {
                            directory: recording.directory.clone(),
                        },
                    });
                }
                ProgramConfig {
                    encoding: Some(encoding_of(&plan.encoding, self.codec)),
                    outputs,
                }
            }
        };
        if running.configured.as_ref() == Some(&config) {
            return;
        }
        running
            .process
            .configure(config.clone(), Some(STATS_SECONDS));
        if let Some(running) = state.running.as_mut() {
            running.configured = Some(config);
        }
    }

    /// The renderer's status and reading, from what the process says of itself, its outputs and its statistics.
    fn observe(&self, process: &NativeProcess, stats_changed: bool) {
        let phase = process.process().borrow().clone();
        let outputs = process.outputs().borrow().clone();
        let stats = process.stats().borrow().clone();
        let mut state = self.state.lock();
        let recording = state
            .plan
            .as_ref()
            .is_some_and(|plan| plan.recording.is_some());
        let rendering = state.plan.is_some();
        let program = outputs.get(PROGRAM_OUTPUT);
        let record = outputs.get(RECORD_OUTPUT).filter(|_| recording);
        let running = phase.phase == ProcessPhase::Running;
        let last_error = match phase.phase {
            ProcessPhase::Restarting | ProcessPhase::Failed => phase
                .last_exit
                .as_ref()
                .map(|exit| format!("vignette's native runtime {exit}")),
            _ => program.and_then(|program| program.error.clone()),
        };
        let status = RendererStatus {
            state: match phase.phase {
                ProcessPhase::Starting => RendererState::Starting,
                ProcessPhase::Running => RendererState::Running,
                ProcessPhase::Restarting | ProcessPhase::Failed => RendererState::Unreachable,
                ProcessPhase::Stopped => RendererState::Stopped,
            },
            version: phase.hello.as_ref().map(|hello| match &hello.gpu {
                Some(gpu) => format!(
                    "vignette-native {} ({}, {})",
                    hello.version, gpu.name, gpu.backend
                ),
                None => format!("vignette-native {}", hello.version),
            }),
            collection: None,
            streaming: program
                .filter(|_| running && rendering)
                .and_then(|program| streaming_of(program.phase)),
            recording: record
                .filter(|_| running)
                .and_then(|record| recording_of(record.phase)),
            restarts: phase.restarts,
            last_error,
        };
        if stats_changed && let Some(stats) = &stats {
            state.late += stats.late_frames;
            state.dropped += stats.dropped_frames;
            let sources: Vec<String> = stats
                .sources
                .iter()
                .map(|(id, source)| format!("{id} {:.1}", source.fps))
                .collect();
            tracing::debug!(
                fps = stats.fps,
                encoded_fps = stats.encoded_fps,
                encoder = stats.encoder.as_deref().unwrap_or_default(),
                late = stats.late_frames,
                dropped = stats.dropped_frames,
                sources = %sources.join(", "),
                "vignette's native runtime drew the programme"
            );
        }
        state.reading = match (&stats, running && rendering) {
            (Some(stats), true) => Some(reading_of(
                stats,
                program,
                record.map(|record| record.phase),
                state.late,
                state.dropped,
            )),
            _ => None,
        };
        drop(state);
        self.status.send_if_modified(|current| {
            if *current == status {
                return false;
            }
            *current = status;
            true
        });
    }
}

/// Follows what the process says until it is stopped.
async fn watch_process(inner: std::sync::Weak<Inner>, process: NativeProcess) {
    let mut phase = process.process();
    let mut outputs = process.outputs();
    let mut stats = process.stats();
    let mut stats_changed = false;
    let mut greeted = false;
    loop {
        if !greeted && let Some(hello) = phase.borrow().hello.clone() {
            greeted = true;
            tracing::info!(
                version = %hello.version,
                protocol = hello.protocol,
                gpu = %hello.gpu.as_ref().map(|gpu| format!("{} ({})", gpu.name, gpu.backend)).unwrap_or_default(),
                kinds = %hello.kinds.join(", "),
                "vignette's native runtime is running"
            );
        }
        let Some(strong) = inner.upgrade() else {
            return;
        };
        strong.observe(&process, stats_changed);
        drop(strong);
        stats_changed = false;
        tokio::select! {
            changed = phase.changed() => if changed.is_err() { return },
            changed = outputs.changed() => if changed.is_err() { return },
            changed = stats.changed() => {
                if changed.is_err() { return }
                stats_changed = stats.borrow_and_update().is_some();
            },
        }
    }
}

/// Shuts a process taken away down: its sources disposed and its outputs finished, or killed after its grace.
async fn stop_running(running: Option<Running>) {
    if let Some(running) = running {
        tracing::info!("Stopping vignette's native runtime");
        // Its outputs closed first: one still retrying a program MediaMTX that is stopping holds its exit up.
        running.process.configure(ProgramConfig::default(), None);
        running.process.dispose().await;
    }
}

#[async_trait]
impl ProgramRenderer for NativeRenderer {
    async fn render(&self, plan: RenderPlan) -> anyhow::Result<()> {
        let mut state = self.inner.state.lock();
        state.rendering = true;
        state.plan = Some(plan);
        if state.running.is_some() {
            self.inner.configure(&mut state);
            return Ok(());
        }
        if self.inner.status.borrow().state == RendererState::Stopped {
            self.inner
                .status
                .send_modify(|status| status.state = RendererState::Starting);
        }
        self.inner.ensure(&mut state)
    }

    async fn stop(&self) {
        let stopping = {
            let mut state = self.inner.state.lock();
            state.rendering = false;
            state.plan = None;
            state.late = 0;
            state.dropped = 0;
            state.reading = None;
            if state.showing {
                // The show still stacks into it: it publishes nowhere.
                self.inner.configure(&mut state);
                None
            } else {
                self.inner.take(&mut state)
            }
        };
        stop_running(stopping).await;
        self.inner.status.send_modify(|status| {
            status.streaming = None;
            status.recording = None;
        });
    }

    fn status(&self) -> watch::Receiver<RendererStatus> {
        self.inner.status.subscribe()
    }

    fn reading(&self) -> Option<RendererReading> {
        self.inner.state.lock().reading
    }
}

/// Preserve the runtime's platform selection. An absent encoder uses its existing H.264 defaults.
fn encoding_of(encoding: &Encoding, codec: NativeVideoCodec) -> NativeEncoding {
    NativeEncoding {
        encoder: match codec {
            NativeVideoCodec::H264 => None,
            NativeVideoCodec::Hevc => Some("hevc".to_owned()),
        },
        width: Some(encoding.width),
        height: Some(encoding.height),
        frame_rate: Some(f64::from(encoding.fps)),
        video_kbps: encoding.bitrate_kbps,
        keyframe_seconds: f64::from(encoding.keyframe_seconds),
        ..NativeEncoding::default()
    }
}

fn streaming_of(phase: ConnectionPhase) -> Option<Streaming> {
    match phase {
        ConnectionPhase::Open => Some(Streaming::Streaming),
        ConnectionPhase::Connecting => Some(Streaming::Starting),
        ConnectionPhase::RetryWait => Some(Streaming::Reconnecting),
        ConnectionPhase::Closed => None,
    }
}

fn recording_of(phase: ConnectionPhase) -> Option<Recording> {
    match phase {
        ConnectionPhase::Open => Some(Recording::Recording),
        ConnectionPhase::Connecting | ConnectionPhase::RetryWait => Some(Recording::Starting),
        ConnectionPhase::Closed => None,
    }
}

/// One statistics report as the program's reports read OBS's: the frame rate composited, frames late (skipped
/// rendering) and dropped before encoding (skipped encoding) so far, the program output's congestion, and the
/// recording's state and size.
fn reading_of(
    stats: &StatsReport,
    program: Option<&OutputState>,
    record: Option<ConnectionPhase>,
    late: u64,
    dropped: u64,
) -> RendererReading {
    let traffic = |id: &str| stats.outputs.get(id).copied().unwrap_or_default();
    RendererReading {
        at: chrono::Utc::now().timestamp_millis(),
        fps: stats.fps,
        render_skipped_frames: late as f64,
        output_skipped_frames: dropped as f64,
        congestion: traffic(PROGRAM_OUTPUT).congestion,
        reconnecting: program.is_some_and(|program| program.phase == ConnectionPhase::RetryWait),
        record: record.map(|phase| RecordReading {
            active: phase == ConnectionPhase::Open,
            bytes: traffic(RECORD_OUTPUT).bytes as f64,
        }),
    }
}
