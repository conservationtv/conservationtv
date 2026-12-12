//! What draws the programme: a seam between the `obs` key (the program MediaMTX, the inputs, the program's reports) and
//! whatever renders the show and publishes it to the program MediaMTX: OBS ([`crate::obs::ObsRenderer`]), or
//! vignette's native runtime ([`crate::native::NativeRenderer`], vignette#49, stacking in vignette#52), chosen per
//! output (docs/rust-agent.md). The rest of the key depends only on this.

use std::path::PathBuf;

use async_trait::async_trait;
use tokio::sync::watch;

use crate::spec::Encoding;

/// Where the programme is published: the program MediaMTX's RTMP server (`rtmp://127.0.0.1:<port>/show`) and the
/// stream key under it (`program`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProgramTarget {
    pub server: String,
    pub key: String,
}

/// What the renderer records, for a recorder: into a directory of the recorder's own.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecordingTarget {
    pub recorder_id: String,
    pub directory: PathBuf,
}

/// What the renderer is to do: publish the programme to `target`, encoded as `encoding` plans, and record it for
/// `recording` while there is one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RenderPlan {
    pub target: ProgramTarget,
    pub encoding: Encoding,
    pub recording: Option<RecordingTarget>,
}

/// Whether the renderer is reachable and drawing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum RendererState {
    /// Not asked to render.
    #[default]
    Stopped,
    /// Asked to, and not yet reached.
    Starting,
    /// Reached, and drawing.
    Running,
    /// Reached once and lost, or refusing: tried again.
    Unreachable,
}

/// Whether the programme is published, as last checked.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Streaming {
    Streaming,
    Reconnecting,
    Starting,
}

/// Whether the programme is recorded for the recorder, as last checked.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Recording {
    Recording,
    Starting,
    Stopping,
}

/// The renderer's status, as the `obs` key reports it.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct RendererStatus {
    pub state: RendererState,
    /// What renders, and its version: OBS's own, say.
    pub version: Option<String>,
    /// The scene collection (or its like) it draws from.
    pub collection: Option<String>,
    pub streaming: Option<Streaming>,
    pub recording: Option<Recording>,
    /// How many times it was reached again after it was lost.
    pub restarts: u32,
    /// Why it was last lost or refused, or how it differs from the plan (an encoding it can't be told to use).
    pub last_error: Option<String>,
}

/// One check's reading of the renderer, for the program's reports.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RendererReading {
    /// Epoch milliseconds.
    pub at: i64,
    pub fps: f64,
    /// Frames skipped rendering and encoding so far: running totals.
    pub render_skipped_frames: f64,
    pub output_skipped_frames: f64,
    /// The programme's publication: how congested, and whether it is reconnecting.
    pub congestion: f64,
    pub reconnecting: bool,
    /// The recording's, while there is a recorder.
    pub record: Option<RecordReading>,
}

/// Whether the recording is going, and how big it is so far.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RecordReading {
    pub active: bool,
    pub bytes: f64,
}

/// What draws the programme and publishes it to the program MediaMTX.
#[async_trait]
pub trait ProgramRenderer: Send + Sync + 'static {
    /// Publish (and record) as `plan` says from now on, keeping at it: reconnecting, restarting the publication when
    /// it stops. Resolves once the plan is taken, not once it is carried out.
    async fn render(&self, plan: RenderPlan) -> anyhow::Result<()>;

    /// Stop keeping the programme published: the key is gone.
    async fn stop(&self);

    /// Its status, live.
    fn status(&self) -> watch::Receiver<RendererStatus>;

    /// The latest check's reading, or `None` while it isn't reached.
    fn reading(&self) -> Option<RendererReading>;
}
