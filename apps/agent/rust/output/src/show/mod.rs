//! The `show` key: vignette's OBS stack, converging the `obs` key's OBS to the show the spec names: its base, the grid,
//! at the bottom, under the show's ID as agents before layers followed it, so its scenes carry over, and its layers
//! over it. Each is a vignette stream with a target of its own: those the studio API composes followed as the agent's
//! device, with the `ctv-stream` plugin playing the exposures they place from the `obs` key's relays; those composed
//! elsewhere followed unsigned, with nothing but vignette's own sources, so they can place none of the organisation's
//! exposures. The stack nests each layer's scenes in one, `vignette/program`, which it puts on program, and which the
//! `obs` key's renderer restores after OBS comes back.
//!
//! vignette's Rust stack (`vignette_obs::stack::ObsStack`) converges only the stack's own scene; what the TypeScript
//! `obsStack` adds around it is here: each layer is a `vignette_obs::ObsRuntime` with `program(false)`, its stream
//! tapped for its show's ID and each snapshot's view (its scenes, and the one shown) by revision; once a layer's target
//! settles a revision, that view is what the stack nests for it.
//!
//! The stack is all that converges vignette shows in the agent's OBS (`keep`, once every layer's show is known), so
//! the scenes of a layer it no longer follows go, and their inputs with them. Anything else an operator adds in OBS
//! stays. It reconnects to OBS by itself whenever OBS restarts.
//!
//! It tells the `obs` key's relays how big each exposure is drawn, for them to send the rendition that suits: the
//! largest any layer the studio API composes draws it at, on the scene that layer goes out on.
//!
//! An output drawn by vignette's native runtime (the `obs` key's [`ObsRuntime::renderer_choice`]) stacks the same
//! layers into the `obs` key's native process instead (crate::native), and touches no OBS: each layer is a layer of
//! the process (`set_layers`), fed the same `show_stream` (`follow_layer`), and the key's status is the layers' own
//! (`layer_statuses`). The process's `ctv-stream` plugin serves every layer, so a layer composed elsewhere has its
//! `ctv-stream` sources taken out of its stream before the process sees them. Until the `obs` key has said which
//! renderer draws the output, the show waits, following nothing; it follows the show again whenever that changes, or
//! the native process is started afresh.

pub mod ctv_stream;
pub mod health;
pub mod stream;

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

use vignette_native_process::{NativeProcess, ProcessPhase};

use conservationtv_agent_sdk::versions::system_get_v4::{
    SystemShowRuntime, SystemShowRuntimeLayersItem, SystemShowRuntimeLayersItemPhase,
    SystemShowRuntimePhase,
};
use conservationtv_agent_sdk::versions::system_spec_v3::{SystemShow, SystemShowLayersItem};
use ctv_agent_core::Ctx;
use ctv_agent_core::converge::{Cancel, Runtime};
use parking_lot::Mutex;
use tokio::sync::watch;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use vignette_obs::ObsRuntime as LayerRuntime;
use vignette_obs::stack::{ObsStack, ObsStackOptions, StackDesired, StackLayer, StackPhase};
use vignette_obs::status::Phase;
use vignette_target::status::TargetStatus;
use vignette_target::stream::Snapshot;

use crate::inputs::InputRelays;
use crate::inputs::drawn_sizes::DrawnSize;
use crate::native::NativeRenderer;
use crate::obs::{ObsRenderer, ObsRuntime};
use crate::program::metrics::{LayerReading, ShowLayerReadings};
use crate::spec::Renderer;
use ctv_stream::{CtvStreamPlugin, drawn_sizes_of};
use health::{LayersHealth, Turn};
use stream::{Places, Taps, show_stream};

/// The stack's ID: its scene, `vignette/program`, is what goes on program. Never a show's ID, which are UUIDs.
const STACK_ID: &str = "program";

/// How often the layers are judged again while nothing else changes: a layer stuck behind changes nothing.
const JUDGE_EVERY: Duration = Duration::from_secs(5);

/// What a layer shows, from one snapshot: its show, that show's scenes, and the one shown.
#[derive(Debug, Clone, PartialEq, Eq)]
struct LayerView {
    show: String,
    scenes: Vec<String>,
    active: String,
}

/// One layer while the stack follows it.
struct Following {
    id: String,
    runtime: LayerRuntime,
    following: Option<vignette_obs::Following>,
    stream: CancellationToken,
    watching: JoinHandle<()>,
    /// Views of the snapshots its stream sent, by revision, until one settles.
    pending: BTreeMap<i64, LayerView>,
    /// What its target last settled.
    shown: Option<LayerView>,
    /// The show its snapshots name.
    show: Option<String>,
    /// The show it was set with, ahead of any snapshot.
    declared: Option<String>,
    /// How big it draws each exposure, from its last snapshot: only for a layer the studio API composes.
    drawn: Option<BTreeMap<String, DrawnSize>>,
}

/// The stack driving OBS, and its layers.
struct Stacking {
    stack: Option<ObsStack>,
    watching: JoinHandle<()>,
    layers: Vec<Following>,
    revision: i64,
    sent: Option<(Vec<StackLayer>, Option<BTreeSet<String>>)>,
}

/// One layer while the native process follows it.
struct NativeLayer {
    /// Its layer ID in the process: the show it is of.
    id: String,
    /// What it was followed as: its ID, URL and whether it was composed elsewhere.
    key: String,
    follow: JoinHandle<()>,
    stream: CancellationToken,
    /// How big it draws each exposure, from its last snapshot: only for a layer the studio API composes.
    drawn: Option<BTreeMap<String, DrawnSize>>,
}

/// The layers stacked into one native process.
struct NativeStacking {
    generation: u64,
    process: NativeProcess,
    layers: Vec<NativeLayer>,
    /// The layer IDs last set, bottom first.
    sent: Vec<String>,
    watching: JoinHandle<()>,
}

struct Inner {
    ctx: Ctx,
    renderer: Arc<ObsRenderer>,
    native: Arc<NativeRenderer>,
    choice: watch::Receiver<Option<Renderer>>,
    inputs: Arc<InputRelays>,
    vignette: PathBuf,
    stacking: Mutex<Option<Stacking>>,
    native_stacking: Mutex<Option<NativeStacking>>,
    /// The spec last executed, followed again when the renderer changes.
    spec: Mutex<Option<SystemShow>>,
    /// One application of a spec at a time.
    applying: tokio::sync::Mutex<()>,
    /// The show the layers are of, as the spec last named it.
    show: Mutex<Option<String>>,
    /// Each layer's newest revision received, and whether its renderer is behind it.
    health: Mutex<LayersHealth>,
    /// Each layer as last judged, for the programme's reports.
    readings: ShowLayerReadings,
    status: watch::Sender<SystemShowRuntime>,
}

/// The `show` key's runtime.
pub struct ShowRuntime {
    inner: Arc<Inner>,
    following: JoinHandle<()>,
    judging: JoinHandle<()>,
}

impl ShowRuntime {
    /// The `show` key, driving the renderer of `obs`. Spawns the task following the renderer it draws with: call it
    /// within a Tokio runtime.
    pub fn new(ctx: Ctx, obs: &ObsRuntime) -> Self {
        let (status, _) = watch::channel(SystemShowRuntime {
            phase: None,
            show: None,
            layers: Vec::new(),
        });
        let inner = Arc::new(Inner {
            ctx,
            renderer: obs.renderer(),
            native: obs.native(),
            choice: obs.renderer_choice(),
            inputs: obs.inputs(),
            vignette: obs.vignette_directory(),
            stacking: Mutex::new(None),
            native_stacking: Mutex::new(None),
            spec: Mutex::new(None),
            applying: tokio::sync::Mutex::new(()),
            show: Mutex::new(None),
            health: Mutex::new(LayersHealth::default()),
            readings: obs.show_layers(),
            status,
        });
        let following = tokio::spawn(follow_renderer(Arc::downgrade(&inner)));
        let judging = tokio::spawn(judge(Arc::downgrade(&inner)));
        Self {
            inner,
            following,
            judging,
        }
    }
}

impl Drop for ShowRuntime {
    fn drop(&mut self) {
        self.following.abort();
        self.judging.abort();
    }
}

/// Judges the layers again every so often, so one that falls behind and stays there is seen to.
async fn judge(inner: Weak<Inner>) {
    let mut every = tokio::time::interval(JUDGE_EVERY);
    loop {
        every.tick().await;
        let Some(inner) = inner.upgrade() else {
            return;
        };
        inner.report();
    }
}

/// Follows the spec again whenever the renderer drawing the output changes, or the native process is started afresh.
async fn follow_renderer(inner: Weak<Inner>) {
    let Some(strong) = inner.upgrade() else {
        return;
    };
    let mut choice = strong.choice.clone();
    let mut processes = strong.native.processes();
    drop(strong);
    loop {
        tokio::select! {
            changed = choice.changed() => if changed.is_err() { return },
            changed = processes.changed() => if changed.is_err() { return },
        }
        let Some(strong) = inner.upgrade() else {
            return;
        };
        if let Err(error) = strong.apply().await {
            tracing::error!("The show could not be followed: {error:#}");
            strong.status.send_modify(|status| {
                status.phase = Some(SystemShowRuntimePhase::Error);
            });
        }
    }
}

#[async_trait::async_trait]
impl Runtime for ShowRuntime {
    type Spec = SystemShow;
    type Status = SystemShowRuntime;

    fn status(&self) -> watch::Receiver<SystemShowRuntime> {
        self.inner.status.subscribe()
    }

    /// Follow the spec's base, and its layers over it, with the renderer the `obs` key draws with: each keeps its
    /// target while its URL is the same.
    async fn execute(&self, spec: SystemShow, _cancel: Cancel) -> anyhow::Result<()> {
        *self.inner.spec.lock() = Some(spec);
        self.inner.apply().await
    }

    /// The key is absent: stop following, leaving OBS's scenes to whatever drives it now.
    async fn finalize(&self, _cancel: Cancel) -> anyhow::Result<()> {
        self.inner.stop().await;
        Ok(())
    }

    async fn dispose(&self) {
        self.following.abort();
        self.judging.abort();
        self.inner.stop().await;
    }
}

/// The base and the layers over it, bottom first.
fn wanted_layers(spec: &SystemShow) -> Vec<SystemShowLayersItem> {
    let base = SystemShowLayersItem {
        id: spec.id.clone(),
        url: spec.url.clone(),
        external: false,
    };
    std::iter::once(base)
        .chain(spec.layers.iter().cloned())
        .collect()
}

impl Inner {
    /// Follows the spec last executed with the renderer the `obs` key draws with, leaving the other: none until it
    /// has said. Nothing once the key has stopped.
    async fn apply(self: &Arc<Self>) -> anyhow::Result<()> {
        let _applying = self.applying.lock().await;
        let Some(spec) = self.spec.lock().clone() else {
            return Ok(());
        };
        *self.show.lock() = Some(spec.id.clone());
        let choice = *self.choice.borrow();
        match choice {
            None => {
                self.stop_obs().await;
                self.stop_native().await;
                self.report();
                Ok(())
            }
            Some(Renderer::Obs) => {
                self.stop_native().await;
                self.apply_obs(&spec).await
            }
            Some(Renderer::Native) => {
                self.stop_obs().await;
                self.apply_native(&spec).await
            }
        }
    }

    /// Follows `spec`'s layers in OBS, stacked by vignette's OBS stack.
    async fn apply_obs(self: &Arc<Self>, spec: &SystemShow) -> anyhow::Result<()> {
        let inner = self;
        let wanted = wanted_layers(spec);
        let mut stopping = Vec::new();
        {
            let mut stacking = inner.stacking.lock();
            let stacking = stacking.get_or_insert_with(|| Inner::stack(inner));
            let mut current: Vec<Following> = std::mem::take(&mut stacking.layers);
            let mut layers = Vec::new();
            for layer in &wanted {
                let id = format!("{} {}", layer.id, layer.url);
                match current.iter().position(|following| following.id == id) {
                    Some(index) => layers.push(current.remove(index)),
                    None => match Inner::follow(inner, id, layer) {
                        Ok(following) => layers.push(following),
                        Err(error) => {
                            // Every layer followed so far stays in the stack, the new and the old alike, so the retry
                            // keeps them by their IDs and stops only those then unwanted: none is dropped still running.
                            layers.extend(current);
                            stacking.layers = layers;
                            push(stacking);
                            return Err(error);
                        }
                    },
                }
            }
            stopping.extend(current);
            stacking.layers = layers;
            push(stacking);
        }
        for layer in stopping {
            stop_layer(layer).await;
        }
        inner.draw();
        inner.report();
        Ok(())
    }

    /// Follows `spec`'s layers in the native process, started if need be, each a layer of its own.
    async fn apply_native(self: &Arc<Self>, spec: &SystemShow) -> anyhow::Result<()> {
        self.native.show()?;
        let Some((generation, process)) = self.native.processes().borrow().clone() else {
            anyhow::bail!("vignette's native runtime isn't running");
        };
        // One layer per show: a show placed twice is drawn once, at the lowest.
        let mut seen = HashSet::new();
        let wanted: Vec<SystemShowLayersItem> = wanted_layers(spec)
            .into_iter()
            .filter(|layer| seen.insert(layer.id.clone()))
            .collect();
        let mut stopping = Vec::new();
        {
            let mut stacking = self.native_stacking.lock();
            if let Some(old) = stacking.take_if(|stacking| stacking.generation != generation) {
                old.watching.abort();
                stopping.extend(old.layers);
            }
            let stacking = stacking.get_or_insert_with(|| NativeStacking {
                generation,
                process: process.clone(),
                layers: Vec::new(),
                sent: Vec::new(),
                watching: self.watch_native(&process),
            });
            let ids: Vec<String> = wanted.iter().map(|layer| layer.id.clone()).collect();
            if stacking.sent != ids {
                // Set before any new layer's stream is followed: a message for a layer the process hasn't is dropped.
                stacking.process.set_layers(ids.clone());
                stacking.sent = ids;
            }
            let mut current = std::mem::take(&mut stacking.layers);
            for layer in &wanted {
                let key = format!("{} {} {}", layer.id, layer.url, layer.external);
                match current.iter().position(|following| following.key == key) {
                    Some(index) => stacking.layers.push(current.remove(index)),
                    None => {
                        // The same show at another URL: its old stream stops before the new one feeds the layer.
                        if let Some(index) = current
                            .iter()
                            .position(|following| following.id == layer.id)
                        {
                            stop_native_layer(current.remove(index));
                        }
                        let following = self.follow_native(&stacking.process, key, layer);
                        stacking.layers.push(following);
                    }
                }
            }
            stopping.extend(current);
        }
        for layer in stopping {
            stop_native_layer(layer);
        }
        self.draw();
        self.report();
        Ok(())
    }

    /// Feeds a layer's stream to the native process: signed, with its exposures, for one the studio API composes;
    /// unsigned and without them for one composed elsewhere.
    fn follow_native(
        self: &Arc<Self>,
        process: &NativeProcess,
        key: String,
        layer: &SystemShowLayersItem,
    ) -> NativeLayer {
        let composed = !layer.external;
        let on_snapshot: Option<stream::OnSnapshot> = composed.then(|| {
            let weak = Arc::downgrade(self);
            let id = layer.id.clone();
            Arc::new(move |snapshot: &Snapshot| {
                if let Some(inner) = weak.upgrade() {
                    inner.native_snapshot(&id, snapshot);
                }
            }) as stream::OnSnapshot
        });
        let identity = composed.then(|| Arc::new(self.ctx.identity.clone()));
        let cancel = CancellationToken::new();
        let places = if composed {
            Places::Anything
        } else {
            Places::NoExposures
        };
        let taps = Taps {
            snapshot: on_snapshot,
            revision: Some(self.on_revision(&layer.id)),
        };
        let messages = show_stream(layer.url.clone(), identity, taps, places, cancel.clone());
        let follow = process.follow_layer(&layer.id, messages);
        NativeLayer {
            id: layer.id.clone(),
            key,
            follow,
            stream: cancel,
            drawn: None,
        }
    }

    /// Reports the native layers' status as it changes, until the process is let go.
    fn watch_native(self: &Arc<Self>, process: &NativeProcess) -> JoinHandle<()> {
        let mut layers = process.layer_statuses();
        let mut phase = process.process();
        let weak = Arc::downgrade(self);
        tokio::spawn(async move {
            loop {
                let Some(inner) = weak.upgrade() else { return };
                inner.report();
                drop(inner);
                tokio::select! {
                    changed = layers.changed() => if changed.is_err() { return },
                    changed = phase.changed() => if changed.is_err() { return },
                }
            }
        })
    }

    /// A snapshot from native layer `id`'s stream: what it draws.
    fn native_snapshot(&self, id: &str, snapshot: &Snapshot) {
        let programme = snapshot
            .active_scene
            .clone()
            .or_else(|| snapshot.scenes.first().map(|scene| scene.id.clone()));
        {
            let mut stacking = self.native_stacking.lock();
            let Some(layer) = stacking
                .as_mut()
                .and_then(|stacking| stacking.layers.iter_mut().find(|layer| layer.id == id))
            else {
                return;
            };
            layer.drawn = Some(drawn_sizes_of(snapshot, programme.as_deref()));
        }
        self.draw();
    }

    /// The native layers' status as the key's: the process's while it isn't running; else the first layer still
    /// catching up, the bottom first; else settled.
    fn native_phase(stacking: &NativeStacking) -> SystemShowRuntimePhase {
        let process = stacking.process.process().borrow().phase;
        match process {
            ProcessPhase::Starting => return SystemShowRuntimePhase::Connecting,
            ProcessPhase::Restarting | ProcessPhase::Failed => {
                return SystemShowRuntimePhase::Error;
            }
            ProcessPhase::Stopped => return SystemShowRuntimePhase::Disposed,
            ProcessPhase::Running => {}
        }
        let statuses = stacking.process.layer_statuses().borrow().clone();
        let behind = stacking
            .sent
            .iter()
            .map(|id| statuses.get(id).map_or(Phase::Idle, |status| status.phase))
            .find(|phase| *phase != Phase::Settled);
        match behind {
            Some(phase) => target_phase(phase),
            None if stacking.sent.is_empty() => SystemShowRuntimePhase::Idle,
            None => SystemShowRuntimePhase::Settled,
        }
    }

    /// Stops following in OBS: its stack and layers go, and the renderer leaves OBS's scenes alone.
    async fn stop_obs(&self) {
        let stacking = self.stacking.lock().take();
        let Some(mut stacking) = stacking else { return };
        stacking.watching.abort();
        self.renderer.drive_program(None);
        for layer in stacking.layers.drain(..) {
            stop_layer(layer).await;
        }
        if let Some(stack) = stacking.stack.take() {
            stack.shutdown().await;
        }
    }

    /// Stops following in the native process, which stops unless the `obs` key renders through it.
    async fn stop_native(&self) {
        let stacking = self.native_stacking.lock().take();
        let Some(stacking) = stacking else { return };
        stacking.watching.abort();
        for layer in stacking.layers {
            stop_native_layer(layer);
        }
        stacking.process.set_layers(Vec::new());
        self.native.unshow().await;
    }
    /// The stack, made for where obs-websocket answers, with the renderer told to restore its scene.
    fn stack(this: &Arc<Self>) -> Stacking {
        let connection = this.renderer.connection();
        let mut options = ObsStackOptions::new(STACK_ID, connection.url.clone());
        options.password = connection.password.clone();
        let stack = ObsStack::start(options);
        let scene = stack.scene().to_owned();
        this.renderer
            .drive_program(Some(Arc::new(move || Some(scene.clone()))));
        let mut status = stack.watch_status();
        let weak = Arc::downgrade(this);
        let watching = tokio::spawn(async move {
            while status.changed().await.is_ok() {
                let Some(inner) = weak.upgrade() else { return };
                inner.report();
            }
        });
        Stacking {
            stack: Some(stack),
            watching,
            layers: Vec::new(),
            revision: 0,
            sent: None,
        }
    }

    /// Starts following a layer with its own target, which never touches the program scene. The studio API composes
    /// a layer under its ID, which is how the stack knows its show ahead; a stream from elsewhere names its own once
    /// it connects.
    fn follow(
        this: &Arc<Self>,
        id: String,
        layer: &SystemShowLayersItem,
    ) -> anyhow::Result<Following> {
        let connection = this.renderer.connection();
        let mut builder = LayerRuntime::builder()
            .url(connection.url.clone())
            .dir(this.vignette.clone())
            .program(false);
        if let Some(password) = &connection.password {
            builder = builder.password(password.clone());
        }
        if !layer.external {
            builder = builder.plugin(CtvStreamPlugin::new(this.inputs.clone()));
        }
        let runtime = builder
            .build()
            .map_err(|error| anyhow::anyhow!("{error}"))?;
        let weak = Arc::downgrade(this);
        let tapped = id.clone();
        let composed = !layer.external;
        let on_snapshot: stream::OnSnapshot = Arc::new(move |snapshot: &Snapshot| {
            if let Some(inner) = weak.upgrade() {
                inner.snapshot(&tapped, snapshot, composed);
            }
        });
        let identity = (!layer.external).then(|| Arc::new(this.ctx.identity.clone()));
        let cancel = CancellationToken::new();
        let taps = Taps {
            snapshot: Some(on_snapshot),
            revision: Some(this.on_revision(&layer.id)),
        };
        let messages = show_stream(
            layer.url.clone(),
            identity,
            taps,
            Places::Anything,
            cancel.clone(),
        );
        let following = runtime.follow(messages);
        let mut status = runtime.watch_status();
        let weak: Weak<Self> = Arc::downgrade(this);
        let watched = id.clone();
        let watching = tokio::spawn(async move {
            loop {
                let settled = status.borrow_and_update().revision.settled;
                let Some(inner) = weak.upgrade() else { return };
                if let Some(settled) = settled {
                    inner.settled(&watched, settled);
                }
                inner.report();
                drop(inner);
                if status.changed().await.is_err() {
                    return;
                }
            }
        });
        Ok(Following {
            id,
            runtime,
            following: Some(following),
            stream: cancel,
            watching,
            pending: BTreeMap::new(),
            shown: None,
            show: None,
            declared: (!layer.external).then(|| layer.id.clone()),
            drawn: None,
        })
    }

    /// A snapshot from layer `id`'s stream: its view kept by revision, its show noted, and what it draws.
    fn snapshot(&self, id: &str, snapshot: &Snapshot, composed: bool) {
        let programme = snapshot
            .active_scene
            .clone()
            .or_else(|| snapshot.scenes.first().map(|scene| scene.id.clone()));
        let view = LayerView {
            show: snapshot.id.clone(),
            scenes: snapshot
                .scenes
                .iter()
                .map(|scene| scene.id.clone())
                .collect(),
            active: programme.clone().unwrap_or_default(),
        };
        let mut drew = false;
        {
            let mut stacking = self.stacking.lock();
            let Some(stacking) = stacking.as_mut() else {
                return;
            };
            let Some(layer) = stacking.layers.iter_mut().find(|layer| layer.id == id) else {
                return;
            };
            if !view.active.is_empty() {
                layer.pending.insert(snapshot.revision, view);
            }
            if composed {
                layer.drawn = Some(drawn_sizes_of(snapshot, programme.as_deref()));
                drew = true;
            }
            if layer.show.as_deref() != Some(snapshot.id.as_str()) {
                layer.show = Some(snapshot.id.clone());
                push(stacking);
            }
        }
        if drew {
            self.draw();
        }
        self.report();
    }

    /// Layer `id`'s target settled `revision`: what it shows is that revision's view, once it has one.
    fn settled(&self, id: &str, revision: i64) {
        let mut stacking = self.stacking.lock();
        let Some(stacking) = stacking.as_mut() else {
            return;
        };
        let Some(layer) = stacking.layers.iter_mut().find(|layer| layer.id == id) else {
            return;
        };
        let Some(view) = layer.pending.get(&revision).cloned() else {
            return;
        };
        layer.pending.retain(|pending, _| *pending > revision);
        layer.shown = Some(view);
        push(stacking);
    }

    /// Every exposure the layers draw, at the largest any of them draws it: none drawn while nothing is followed.
    fn draw(&self) {
        let sizes = {
            let stacking = self.stacking.lock();
            let native = self.native_stacking.lock();
            let drawn: Option<Vec<BTreeMap<String, DrawnSize>>> = match (&*stacking, &*native) {
                (None, None) => None,
                (obs, native) => Some(
                    obs.iter()
                        .flat_map(|stacking| {
                            stacking
                                .layers
                                .iter()
                                .filter_map(|layer| layer.drawn.clone())
                        })
                        .chain(native.iter().flat_map(|stacking| {
                            stacking
                                .layers
                                .iter()
                                .filter_map(|layer| layer.drawn.clone())
                        }))
                        .collect(),
                ),
            };
            drawn.map(|drawn| {
                let mut sizes: BTreeMap<String, DrawnSize> = BTreeMap::new();
                for drawn in &drawn {
                    for (stream, size) in drawn {
                        let merged = match sizes.get(stream) {
                            None => *size,
                            Some(known) => larger(*known, *size),
                        };
                        sizes.insert(stream.clone(), merged);
                    }
                }
                sizes
            })
        };
        self.inputs.draw(sizes.as_ref());
    }

    /// What layer `id`'s stream does with each revision it delivers: notes it, and reports.
    fn on_revision(self: &Arc<Self>, id: &str) -> stream::OnRevision {
        let weak = Arc::downgrade(self);
        let id = id.to_owned();
        Arc::new(move |revision| {
            let Some(inner) = weak.upgrade() else { return };
            inner.health.lock().received(&id, revision);
            inner.report();
        })
    }

    /// Each layer followed, bottom first, by its ID, with its target's status as far as it has one: the native
    /// process's layers while it draws the show, else OBS's.
    fn observed_layers(&self) -> Vec<(String, Option<TargetStatus>)> {
        if let Some(stacking) = self.native_stacking.lock().as_ref() {
            let statuses = stacking.process.layer_statuses().borrow().clone();
            return stacking
                .sent
                .iter()
                .map(|id| (id.clone(), statuses.get(id).cloned()))
                .collect();
        }
        let stacking = self.stacking.lock();
        stacking
            .iter()
            .flat_map(|stacking| &stacking.layers)
            .map(|layer| {
                // A layer is kept as `<ID> <URL>`.
                let id = layer.id.split(' ').next().unwrap_or_default().to_owned();
                (id, Some(layer.runtime.status()))
            })
            .collect()
    }

    /// Judges each layer followed as of now, keeps what the programme's reports read, and tells of any that just fell
    /// behind or caught up. Returns the layers as the key's status has them, and whether any is behind.
    fn judge_layers(&self) -> (Vec<SystemShowRuntimeLayersItem>, bool) {
        let observed = self.observed_layers();
        let now = Instant::now();
        let mut items = Vec::with_capacity(observed.len());
        let mut readings = Vec::with_capacity(observed.len());
        let mut any_behind = false;
        {
            let mut health = self.health.lock();
            let ids: Vec<&str> = observed.iter().map(|(id, _)| id.as_str()).collect();
            health.keep(&ids);
            for (id, status) in &observed {
                let settled = status.as_ref().and_then(|status| status.revision.settled);
                let desired = status.as_ref().and_then(|status| status.revision.desired);
                let judged = health.judge(id, settled, now);
                let waiting: Vec<String> = status
                    .iter()
                    .flat_map(|status| &status.ready)
                    .filter(|(_, ready)| !**ready)
                    .map(|(source, _)| source.clone())
                    .collect();
                match judged.turned {
                    Some(Turn::Behind) => tracing::warn!(
                        layer = %id,
                        received = ?judged.received,
                        desired = ?desired,
                        settled = ?settled,
                        phase = ?status.as_ref().map(|status| status.phase),
                        waiting = ?waiting,
                        since = ?judged.behind_since,
                        "The renderer is drawing an older revision of layer {id} than the show sent"
                    ),
                    Some(Turn::CaughtUp) => tracing::info!(
                        layer = %id,
                        settled = ?settled,
                        "The renderer caught up with layer {id}"
                    ),
                    None => {}
                }
                any_behind |= judged.behind;
                readings.push(LayerReading {
                    layer: id.clone(),
                    received: judged.received,
                    settled,
                    behind: judged.behind,
                });
                items.push(SystemShowRuntimeLayersItem {
                    id: id.clone(),
                    phase: status.as_ref().map(|status| layer_phase(status.phase)),
                    received: judged.received.map(|revision| revision as f64),
                    desired: desired.map(|revision| revision as f64),
                    settled: settled.map(|revision| revision as f64),
                    behind_since: judged.behind_since,
                    waiting,
                    source_errors: status
                        .as_ref()
                        .map(|status| status.source_errors.clone().into_iter().collect())
                        .unwrap_or_default(),
                    error: status.as_ref().and_then(|status| status.error.clone()),
                });
            }
        }
        *self.readings.lock() = readings;
        (items, any_behind)
    }

    /// The stack's status as the key's: the first layer still catching up says where things are, the bottom first;
    /// once every layer has, the stack's own scene does; and a layer that has drawn an older revision than it was sent
    /// for long makes it `behind`.
    fn report(&self) {
        let show = self.show.lock().clone();
        let native = self.native_stacking.lock().as_ref().map(Self::native_phase);
        let phase = native.or_else(|| {
            let stacking = self.stacking.lock();
            stacking.as_ref().and_then(|stacking| {
                let stack = stacking.stack.as_ref()?.status();
                if stack.phase == StackPhase::Error {
                    return Some(SystemShowRuntimePhase::Error);
                }
                let behind = stacking
                    .layers
                    .iter()
                    .map(|layer| layer.runtime.status().phase)
                    .find(|phase| *phase != Phase::Settled);
                Some(match behind {
                    Some(phase) => target_phase(phase),
                    None => stack_phase(stack.phase),
                })
            })
        });
        let (layers, behind) = self.judge_layers();
        // A layer behind for long is the show's state, unless something worse already is.
        let phase = match phase {
            Some(SystemShowRuntimePhase::Settled | SystemShowRuntimePhase::Synchronising)
                if behind =>
            {
                Some(SystemShowRuntimePhase::Behind)
            }
            phase => phase,
        };
        let status = SystemShowRuntime {
            phase,
            show,
            layers,
        };
        self.status.send_if_modified(|current| {
            if *current == status {
                return false;
            }
            *current = status;
            true
        });
    }

    async fn stop(&self) {
        let _applying = self.applying.lock().await;
        *self.spec.lock() = None;
        self.stop_obs().await;
        self.stop_native().await;
        self.inputs.draw(None);
        *self.show.lock() = None;
        self.health.lock().clear();
        self.readings.lock().clear();
        self.status.send_replace(SystemShowRuntime {
            phase: None,
            show: None,
            layers: Vec::new(),
        });
    }
}

/// Stops feeding a native layer: the process stops the layer itself once it is no longer set.
fn stop_native_layer(layer: NativeLayer) {
    layer.follow.abort();
    layer.stream.cancel();
}

/// Stops following a layer, and its target with it. OBS keeps its scenes until the stack prunes them.
async fn stop_layer(mut layer: Following) {
    layer.watching.abort();
    layer.stream.cancel();
    drop(layer.following.take());
    layer.runtime.shutdown().await;
}

/// Gives the stack what the layers show now, when that changed: every layer with a settled view, bottom first, but
/// one for the stack's own ID or a show a lower layer has; and, once every layer's show is known, those that stay.
fn push(stacking: &mut Stacking) {
    let mut shows = HashSet::new();
    let mut layers = Vec::new();
    for layer in &stacking.layers {
        let Some(show) = &layer.show else {
            if let Some(view) = &layer.shown {
                layers.push(view);
            }
            continue;
        };
        if show == STACK_ID || !shows.insert(show.clone()) {
            continue;
        }
        if let Some(view) = &layer.shown {
            layers.push(view);
        }
    }
    let layers: Vec<StackLayer> = layers
        .into_iter()
        .map(|view| StackLayer {
            show: view.show.clone(),
            scenes: view.scenes.clone(),
            active: view.active.clone(),
        })
        .collect();
    let known: Option<BTreeSet<String>> = stacking
        .layers
        .iter()
        .map(|layer| layer.show.clone().or_else(|| layer.declared.clone()))
        .collect();
    let desired = (layers, known);
    if stacking.sent.as_ref() == Some(&desired) {
        return;
    }
    stacking.revision += 1;
    let (layers, keep) = desired.clone();
    stacking.sent = Some(desired);
    if let Some(stack) = &stacking.stack {
        stack.set(StackDesired {
            revision: stacking.revision,
            layers,
            keep: keep.map(|keep| keep.into_iter().collect()),
        });
    }
}

/// The larger of two drawn sizes in each dimension; `None` (sent the best) wins.
fn larger(a: DrawnSize, b: DrawnSize) -> DrawnSize {
    let (a, b) = (a?, b?);
    Some(crate::inputs::drawn_sizes::PictureSize {
        width: a.width.max(b.width),
        height: a.height.max(b.height),
    })
}

fn target_phase(phase: Phase) -> SystemShowRuntimePhase {
    match phase {
        Phase::Idle => SystemShowRuntimePhase::Idle,
        Phase::DownloadingAssets => SystemShowRuntimePhase::DownloadingAssets,
        Phase::Synchronising => SystemShowRuntimePhase::Synchronising,
        Phase::Settled => SystemShowRuntimePhase::Settled,
        Phase::Error => SystemShowRuntimePhase::Error,
        Phase::Disposed => SystemShowRuntimePhase::Disposed,
    }
}

fn layer_phase(phase: Phase) -> SystemShowRuntimeLayersItemPhase {
    match phase {
        Phase::Idle => SystemShowRuntimeLayersItemPhase::Idle,
        Phase::DownloadingAssets => SystemShowRuntimeLayersItemPhase::DownloadingAssets,
        Phase::Synchronising => SystemShowRuntimeLayersItemPhase::Synchronising,
        Phase::Settled => SystemShowRuntimeLayersItemPhase::Settled,
        Phase::Error => SystemShowRuntimeLayersItemPhase::Error,
        Phase::Disposed => SystemShowRuntimeLayersItemPhase::Disposed,
    }
}

fn stack_phase(phase: StackPhase) -> SystemShowRuntimePhase {
    match phase {
        StackPhase::Idle => SystemShowRuntimePhase::Idle,
        StackPhase::Connecting => SystemShowRuntimePhase::Connecting,
        StackPhase::Synchronising => SystemShowRuntimePhase::Synchronising,
        StackPhase::Settled => SystemShowRuntimePhase::Settled,
        StackPhase::Error => SystemShowRuntimePhase::Error,
        StackPhase::Disposed => SystemShowRuntimePhase::Disposed,
    }
}
