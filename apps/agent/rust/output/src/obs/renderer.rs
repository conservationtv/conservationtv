//! OBS as the programme's renderer: an OBS the machine runs, which the agent never installs, launches or configures
//! through files (docs/rust-agent.md), reached over obs-websocket at `AGENT_OBS_URL`. Every few seconds the watchdog
//! (the TypeScript agent's output/obs/watchdog.ts) connects if need be, and then:
//!
//! - points OBS's stream at the program MediaMTX (`SetStreamServiceSettings`, a custom RTMP server and key), as the
//!   managed OBS's profile did; a stream already going elsewhere is stopped, to start again on the next check there;
//! - starts the stream whenever it is neither active nor reconnecting: OBS can stop on its own, giving up
//!   reconnecting, say;
//! - with a recorder, keeps OBS recording into the recorder's directory, as the TypeScript watchdog did, and stops the
//!   recording it kept once the recorder goes;
//! - reads OBS's video and audio settings and reports how they differ from the plan's encoding in `lastError`: the
//!   encoding (x264 CBR, keyframe interval, AAC 48 kHz stereo) can't be set over obs-websocket, and the profile is the
//!   user's;
//! - takes OBS off the collection's empty starting scene (`Scene`) onto the show's, when a show drives OBS
//!   ([`ObsRenderer::drive_program`]): vignette puts the show's scene on program only when it changes, so an OBS that
//!   comes back on its first scene would otherwise stay there, streaming black.
//!
//! What the agent changes in the user's OBS (the stream's service, the record directory) it puts back when it is done:
//! the stream stopped as the agent stops, the recording once its recorder goes.
//!
//! Each check's answers (`GetStats`, `GetStreamStatus`, `GetRecordStatus`) are kept as the latest reading, which the
//! program's reports are made from. OBS going away is no one's to fix but its user's: the watchdog reconnects when it
//! answers again.

use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use ctv_agent_core::config::ObsConnection;
use parking_lot::Mutex;
use serde_json::{Value, json};
use tokio::sync::{Notify, watch};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use vignette_obs::json::JsonObject;
use vignette_obs::obs::{ObsClient, ObsError};

use crate::renderer::{
    ProgramRenderer, RecordReading, Recording, RecordingTarget, RenderPlan, RendererReading,
    RendererState, RendererStatus, Streaming,
};
use crate::spec::Encoding;

/// How often to check: short, as an OBS back from a crash streams black until the scene is put right.
const INTERVAL: Duration = Duration::from_secs(5);

/// How long OBS has to answer a connection or a request. obs-websocket can keep accepting while OBS itself is frozen
/// or held by a modal dialog: past this, the connection is taken for lost, and made again.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);

/// How long a stream the watchdog started has to show as active before it is started again. OBS takes a moment to
/// report a started stream as active, and a second `StartStream` meanwhile begins a second connection that can wedge its
/// output: active, sending nothing, never reconnecting.
const START_GRACE: Duration = Duration::from_secs(15);

/// How long an active stream may send nothing before it is taken for wedged, and stopped to start afresh.
const SILENT_LIMIT: Duration = Duration::from_secs(20);

/// The scene a fresh collection starts on: never what goes out while a show drives OBS.
pub const BASE_SCENE: &str = "Scene";

/// The OBS scene the show is on now, if a show drives OBS.
pub type ProgramScene = Arc<dyn Fn() -> Option<String> + Send + Sync>;

/// What the watchdog keeps between checks.
#[derive(Default)]
struct Kept {
    plan: Option<RenderPlan>,
    /// Whether a recording the watchdog was keeping going is to be stopped, its recorder gone.
    stop_recording: bool,
    program_scene: Option<ProgramScene>,
    reading: Option<RendererReading>,
    /// When the watchdog last started the stream, until OBS shows it active.
    started: Option<std::time::Instant>,
    /// The bytes the active stream had sent at the last check, and since when they haven't grown.
    silent: Option<(f64, std::time::Instant)>,
    /// What OBS was set to before the agent changed it, to put back once the agent is done with it: the OBS is the
    /// user's. Kept in memory only (the service holds the user's own stream key), so an agent killed outright leaves
    /// OBS pointed at the program.
    user: UserSettings,
}

#[derive(Default)]
struct UserSettings {
    /// `streamServiceType` and `streamServiceSettings`, as `SetStreamServiceSettings` takes them.
    service: Option<Value>,
    record_directory: Option<String>,
}

struct Shared {
    connection: ObsConnection,
    kept: Mutex<Kept>,
    status: watch::Sender<RendererStatus>,
    wake: Notify,
}

/// OBS, kept streaming the programme to the program MediaMTX.
pub struct ObsRenderer {
    shared: Arc<Shared>,
    task: Mutex<Option<(CancellationToken, JoinHandle<()>)>>,
}

impl ObsRenderer {
    /// The OBS at `connection`; nothing is asked of it until [`ProgramRenderer::render`].
    pub fn new(connection: ObsConnection) -> Self {
        let (status, _) = watch::channel(RendererStatus::default());
        let shared = Arc::new(Shared {
            connection,
            kept: Mutex::new(Kept::default()),
            status,
            wake: Notify::new(),
        });
        Self {
            shared,
            task: Mutex::new(None),
        }
    }

    /// Where obs-websocket answers, and its password.
    pub fn connection(&self) -> &ObsConnection {
        &self.shared.connection
    }

    /// Restore `scene` to program whenever OBS comes back on its empty starting scene; with none, leave scenes alone.
    pub fn drive_program(&self, scene: Option<ProgramScene>) {
        self.shared.kept.lock().program_scene = scene;
    }
}

impl ObsRenderer {
    /// Points the plan at `server` from now on, if it renders one aimed elsewhere: where the program MediaMTX listens
    /// once a restart moved its RTMP port. The next check points OBS there.
    pub fn retarget(&self, server: &str) {
        {
            let mut kept = self.shared.kept.lock();
            let Some(plan) = kept.plan.as_mut() else {
                return;
            };
            if plan.target.server == server {
                return;
            }
            tracing::warn!(from = %plan.target.server, to = %server, "The program MediaMTX moved: pointing OBS at it");
            plan.target.server = server.to_owned();
        }
        self.shared.wake.notify_one();
    }
}

#[async_trait]
impl ProgramRenderer for ObsRenderer {
    async fn render(&self, plan: RenderPlan) -> anyhow::Result<()> {
        {
            let mut kept = self.shared.kept.lock();
            let had_recording = kept
                .plan
                .as_ref()
                .is_some_and(|plan| plan.recording.is_some());
            if plan.recording.is_none() && had_recording {
                kept.stop_recording = true;
            }
            if plan.recording.is_some() {
                kept.stop_recording = false;
            }
            kept.plan = Some(plan);
        }
        let mut task = self.task.lock();
        if task.is_none() {
            let cancel = CancellationToken::new();
            self.shared
                .status
                .send_modify(|status| status.state = RendererState::Starting);
            *task = Some((
                cancel.clone(),
                tokio::spawn(watch_obs(self.shared.clone(), cancel)),
            ));
        }
        self.shared.wake.notify_one();
        Ok(())
    }

    async fn stop(&self) {
        let task = self.task.lock().take();
        if let Some((cancel, handle)) = task {
            cancel.cancel();
            let _ = handle.await;
        }
        let mut kept = self.shared.kept.lock();
        kept.plan = None;
        kept.reading = None;
        kept.stop_recording = false;
        drop(kept);
        self.shared.status.send_replace(RendererStatus::default());
    }

    fn status(&self) -> watch::Receiver<RendererStatus> {
        self.shared.status.subscribe()
    }

    fn reading(&self) -> Option<RendererReading> {
        self.shared.kept.lock().reading
    }
}

/// The watchdog: a check every few seconds, or as soon as the plan changes, until cancelled; then what it kept going
/// is stopped.
async fn watch_obs(shared: Arc<Shared>, cancel: CancellationToken) {
    let mut client: Option<ObsClient> = None;
    let mut connected_once = false;
    loop {
        if client.is_none() {
            let connected = tokio::select! {
                () = cancel.cancelled() => break,
                connected = connect(&shared) => connected,
            };
            match connected {
                Ok(connected) => {
                    if connected_once {
                        shared.status.send_modify(|status| status.restarts += 1);
                    }
                    connected_once = true;
                    tracing::info!(url = %shared.connection.url, "connected to OBS");
                    client = Some(connected);
                }
                Err(error) => {
                    tracing::debug!(%error, "OBS does not answer");
                    let state = if connected_once {
                        RendererState::Unreachable
                    } else {
                        RendererState::Starting
                    };
                    unreachable(&shared, state, error.to_string());
                }
            }
        }
        if let Some(obs) = &client {
            let checked = tokio::select! {
                () = cancel.cancelled() => break,
                checked = check(&shared, obs) => checked,
            };
            match checked {
                // OBS is going, or gone: the next check connects again.
                Err(error @ ObsError::Connection { .. }) => {
                    tracing::debug!(%error, "could not check OBS");
                    obs.disconnect();
                    client = None;
                    unreachable(&shared, RendererState::Unreachable, error.to_string());
                }
                // OBS refused something: said, and tried again on the next check.
                Err(error) => {
                    tracing::warn!(%error, "OBS refused part of a check");
                    let message = error.to_string();
                    shared.status.send_if_modified(|status| {
                        let changed = status.last_error.as_deref() != Some(message.as_str());
                        status.last_error = Some(message);
                        changed
                    });
                }
                Ok(()) => {}
            }
        }
        tokio::select! {
            () = cancel.cancelled() => break,
            () = tokio::time::sleep(INTERVAL) => {}
            () = shared.wake.notified() => {}
        }
    }
    if let Some(obs) = client {
        let (kept, user) = {
            let mut kept = shared.kept.lock();
            (kept.plan.clone(), std::mem::take(&mut kept.user))
        };
        stop_kept(&obs, kept.as_ref(), user).await;
        obs.disconnect();
    }
}

/// The renderer lost or unreached: no reading, nothing known of its stream.
fn unreachable(shared: &Shared, state: RendererState, error: String) {
    shared.kept.lock().reading = None;
    shared.status.send_modify(|status| {
        status.state = state;
        status.streaming = None;
        status.last_error = Some(error);
    });
}

async fn connect(shared: &Shared) -> Result<ObsClient, ObsError> {
    let ObsConnection { url, password } = &shared.connection;
    let (client, _) = tokio::time::timeout(
        REQUEST_TIMEOUT,
        ObsClient::connect(url, password.as_deref()),
    )
    .await
    .map_err(|_| ObsError::Connection {
        message: format!("OBS did not answer at {url}"),
        code: None,
    })??;
    let version = call(&client, "GetVersion", json!({})).await?;
    let version = version
        .get("obsVersion")
        .and_then(Value::as_str)
        .map(str::to_owned);
    shared.status.send_modify(|status| {
        status.state = RendererState::Running;
        status.version = version;
        status.last_error = None;
    });
    Ok(client)
}

/// One check: the stream pointed at the program and kept going, the recording kept as the recorder says, what was
/// read kept, the settings compared with the plan, and the show's scene put on program.
async fn check(shared: &Shared, obs: &ObsClient) -> Result<(), ObsError> {
    let (plan, stop_recording) = {
        let kept = shared.kept.lock();
        (kept.plan.clone(), kept.stop_recording)
    };
    let collections = call(obs, "GetSceneCollectionList", json!({})).await?;
    let collection = collections
        .get("currentSceneCollectionName")
        .and_then(Value::as_str)
        .map(str::to_owned);
    shared.status.send_if_modified(|status| {
        let changed = status.collection != collection || status.state != RendererState::Running;
        status.collection = collection;
        status.state = RendererState::Running;
        changed
    });
    let Some(plan) = plan else { return Ok(()) };
    point_stream(shared, obs, &plan).await?;
    let stream = keep_streaming(shared, obs).await?;
    // A recording that can't be kept (a full disk, say) is no reason to stop reading OBS or restoring its scene.
    let record = match keep_recording(shared, obs, plan.recording.as_ref(), stop_recording).await {
        Ok(record) => record,
        Err(error) => {
            tracing::error!(%error, "could not keep OBS recording");
            if matches!(error, ObsError::Connection { .. }) {
                return Err(error);
            }
            None
        }
    };
    let stats = call(obs, "GetStats", json!({})).await?;
    let number =
        |object: &JsonObject, key: &str| object.get(key).and_then(Value::as_f64).unwrap_or(0.0);
    let reading = RendererReading {
        at: chrono::Utc::now().timestamp_millis(),
        fps: number(&stats, "activeFps"),
        render_skipped_frames: number(&stats, "renderSkippedFrames"),
        output_skipped_frames: number(&stats, "outputSkippedFrames"),
        congestion: number(&stream, "outputCongestion"),
        reconnecting: stream
            .get("outputReconnecting")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        record: record.map(|record| RecordReading {
            active: record
                .get("outputActive")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            bytes: number(&record, "outputBytes"),
        }),
    };
    shared.kept.lock().reading = Some(reading);
    let differences = differences(obs, &plan.encoding).await?;
    let last_error = (!differences.is_empty()).then(|| {
        format!(
            "OBS's settings differ from the plan, and are the user's to change: {}",
            differences.join("; ")
        )
    });
    shared.status.send_if_modified(|status| {
        let changed = status.last_error != last_error;
        status.last_error = last_error;
        changed
    });
    restore_program(shared, obs).await
}

/// Points OBS's stream at the program MediaMTX, unless it is already. OBS reads its service as a stream starts, so a
/// stream going elsewhere is stopped, to start again on the next check.
async fn point_stream(shared: &Shared, obs: &ObsClient, plan: &RenderPlan) -> Result<(), ObsError> {
    let service = call(obs, "GetStreamServiceSettings", json!({})).await?;
    let settings = service
        .get("streamServiceSettings")
        .cloned()
        .unwrap_or(Value::Null);
    let custom = service.get("streamServiceType").and_then(Value::as_str) == Some("rtmp_custom");
    let server = settings.get("server").and_then(Value::as_str);
    let key = settings.get("key").and_then(Value::as_str);
    if custom
        && server == Some(plan.target.server.as_str())
        && key == Some(plan.target.key.as_str())
    {
        return Ok(());
    }
    // obs-websocket refuses to change the service of an active stream: stop it, and point it on the next check.
    let status = call(obs, "GetStreamStatus", json!({})).await?;
    if status.get("outputActive").and_then(Value::as_bool) == Some(true) {
        tracing::warn!(server = %plan.target.server, "OBS streams elsewhere: stopping it, to point it at the program MediaMTX");
        call(obs, "StopStream", json!({})).await?;
        return Err(ObsError::Request {
            request_type: "SetStreamServiceSettings".to_owned(),
            code: 0,
            comment: Some(
                "OBS was streaming elsewhere, and is stopped to be pointed at the program next"
                    .to_owned(),
            ),
        });
    }
    tracing::warn!(server = %plan.target.server, "OBS streams elsewhere: pointing it at the program MediaMTX");
    {
        let mut kept = shared.kept.lock();
        if kept.user.service.is_none() && !is_program_server(server) {
            kept.user.service = Some(json!({
                "streamServiceType": service.get("streamServiceType").cloned().unwrap_or(Value::Null),
                "streamServiceSettings": settings,
            }));
        }
    }
    let target = json!({
        "streamServiceType": "rtmp_custom",
        "streamServiceSettings": { "server": plan.target.server, "key": plan.target.key, "use_auth": false, "bwtest": false },
    });
    call(obs, "SetStreamServiceSettings", target).await?;
    Ok(())
}

/// Starts the stream if it is neither active nor reconnecting, unless the watchdog started it within [`START_GRACE`];
/// stops an active stream that has sent nothing for [`SILENT_LIMIT`], to start it afresh on the next check. The stream's
/// status, as read before.
async fn keep_streaming(shared: &Shared, obs: &ObsClient) -> Result<JsonObject, ObsError> {
    let status = call(obs, "GetStreamStatus", json!({})).await?;
    let active = status
        .get("outputActive")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let reconnecting = status
        .get("outputReconnecting")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let bytes = status
        .get("outputBytes")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let now = std::time::Instant::now();
    let (start, wedged) = {
        let mut kept = shared.kept.lock();
        if active {
            kept.started = None;
        }
        let start = !active
            && kept
                .started
                .is_none_or(|started| now.duration_since(started) >= START_GRACE);
        if start {
            kept.started = Some(now);
        }
        // Sending nothing while active and not reconnecting, for long enough: wedged.
        let wedged = if active && !reconnecting {
            match kept.silent {
                Some((seen, since)) if bytes <= seen => now.duration_since(since) >= SILENT_LIMIT,
                _ => {
                    kept.silent = Some((bytes, now));
                    false
                }
            }
        } else {
            kept.silent = None;
            false
        };
        if wedged {
            kept.silent = None;
        }
        (start, wedged)
    };
    let streaming = if active {
        if reconnecting {
            Streaming::Reconnecting
        } else {
            Streaming::Streaming
        }
    } else {
        Streaming::Starting
    };
    shared.status.send_if_modified(|current| {
        let changed = current.streaming != Some(streaming);
        current.streaming = Some(streaming);
        changed
    });
    if wedged {
        tracing::warn!(
            "OBS's stream is active but has sent nothing for {}s: stopping it, to start afresh",
            SILENT_LIMIT.as_secs()
        );
        call(obs, "StopStream", json!({})).await?;
    }
    if start {
        tracing::warn!("OBS is not streaming: starting it");
        // OBS refuses while a stream is still stopping: a later check tries again.
        if let Err(error) = call(obs, "StartStream", json!({})).await {
            if matches!(error, ObsError::Connection { .. }) {
                return Err(error);
            }
            tracing::warn!(%error, "OBS did not start streaming");
        }
    }
    Ok(status)
}

/// With a recorder, starts recording into its directory if OBS isn't recording, or is recording elsewhere (stopped
/// first, and started on the next check). Without one, stops the recording kept for the recorder that went. The
/// recording's status, as read before, while there is a recorder.
async fn keep_recording(
    shared: &Shared,
    obs: &ObsClient,
    target: Option<&RecordingTarget>,
    stop_recording: bool,
) -> Result<Option<JsonObject>, ObsError> {
    let set = |recording: Option<Recording>| {
        shared.status.send_if_modified(|status| {
            let changed = status.recording != recording;
            status.recording = recording;
            changed
        });
    };
    let Some(target) = target else {
        set(None);
        if stop_recording {
            let status = call(obs, "GetRecordStatus", json!({})).await?;
            if status.get("outputActive").and_then(Value::as_bool) == Some(true) {
                tracing::info!("the recorder is gone: stopping the recording");
                call(obs, "StopRecord", json!({})).await?;
            }
            let restore = shared.kept.lock().user.record_directory.clone();
            if let Some(directory) = restore {
                call(
                    obs,
                    "SetRecordDirectory",
                    json!({ "recordDirectory": directory }),
                )
                .await?;
                shared.kept.lock().user.record_directory = None;
            }
            shared.kept.lock().stop_recording = false;
        }
        return Ok(None);
    };
    let status = call(obs, "GetRecordStatus", json!({})).await?;
    let directory = call(obs, "GetRecordDirectory", json!({})).await?;
    let wanted = target.directory.to_string_lossy();
    let recording_into = directory
        .get("recordDirectory")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let active = status
        .get("outputActive")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if active && recording_into == wanted {
        set(Some(Recording::Recording));
        return Ok(Some(status));
    }
    if active {
        tracing::warn!(%recording_into, recorder = %target.recorder_id, "OBS records elsewhere: stopping it, to record for the recorder");
        set(Some(Recording::Stopping));
        call(obs, "StopRecord", json!({})).await?;
        return Ok(Some(status));
    }
    tracing::warn!(recorder = %target.recorder_id, "OBS is not recording for the recorder: starting it");
    set(Some(Recording::Starting));
    if let Err(error) = tokio::fs::create_dir_all(&target.directory).await {
        tracing::error!(%error, "the recording's directory could not be made");
    }
    {
        let mut kept = shared.kept.lock();
        if kept.user.record_directory.is_none() && recording_into != wanted {
            kept.user.record_directory = Some(recording_into.clone());
        }
    }
    call(
        obs,
        "SetRecordDirectory",
        json!({ "recordDirectory": wanted }),
    )
    .await?;
    call(obs, "StartRecord", json!({})).await?;
    Ok(Some(status))
}

/// How OBS's settings differ from the plan's encoding, as far as obs-websocket can read them: the canvas and output
/// size, the frame rate, the audio sample rate and channels, and the video bitrate in Simple output mode.
async fn differences(obs: &ObsClient, encoding: &Encoding) -> Result<Vec<String>, ObsError> {
    let mut differences = Vec::new();
    let video = call(obs, "GetVideoSettings", json!({})).await?;
    let number = |key: &str| video.get(key).and_then(Value::as_f64).unwrap_or(0.0);
    let (width, height) = (number("outputWidth"), number("outputHeight"));
    if width != f64::from(encoding.width) || height != f64::from(encoding.height) {
        differences.push(format!(
            "output is {width}x{height}, not {}x{}",
            encoding.width, encoding.height
        ));
    }
    let (base_width, base_height) = (number("baseWidth"), number("baseHeight"));
    if base_width != f64::from(encoding.width) || base_height != f64::from(encoding.height) {
        differences.push(format!(
            "canvas is {base_width}x{base_height}, not {}x{}",
            encoding.width, encoding.height
        ));
    }
    let denominator = number("fpsDenominator");
    let fps = if denominator > 0.0 {
        number("fpsNumerator") / denominator
    } else {
        0.0
    };
    if (fps - f64::from(encoding.fps)).abs() > 0.01 {
        differences.push(format!("frame rate is {fps:.2}, not {}", encoding.fps));
    }
    if let Some(rate) = profile_parameter(obs, "Audio", "SampleRate").await?
        && rate != "48000"
    {
        differences.push(format!("audio is sampled at {rate} Hz, not 48000"));
    }
    if let Some(channels) = profile_parameter(obs, "Audio", "ChannelSetup").await?
        && channels != "Stereo"
    {
        differences.push(format!("audio is {channels}, not Stereo"));
    }
    if profile_parameter(obs, "Output", "Mode").await?.as_deref() == Some("Simple")
        && let Some(bitrate) = profile_parameter(obs, "SimpleOutput", "VBitrate").await?
        && bitrate != encoding.bitrate_kbps.to_string()
    {
        differences.push(format!(
            "video bitrate is {bitrate} kbps, not {}",
            encoding.bitrate_kbps
        ));
    }
    Ok(differences)
}

/// A parameter of OBS's current profile, if it has one.
async fn profile_parameter(
    obs: &ObsClient,
    category: &str,
    name: &str,
) -> Result<Option<String>, ObsError> {
    let request = json!({ "parameterCategory": category, "parameterName": name });
    let answer = call(obs, "GetProfileParameter", request).await?;
    let value = answer
        .get("parameterValue")
        .or_else(|| answer.get("defaultParameterValue"));
    Ok(value.and_then(Value::as_str).map(str::to_owned))
}

/// Moves program from the empty starting scene to the show's, once the show has one.
async fn restore_program(shared: &Shared, obs: &ObsClient) -> Result<(), ObsError> {
    let scene = shared
        .kept
        .lock()
        .program_scene
        .clone()
        .and_then(|scene| scene());
    let Some(scene) = scene else { return Ok(()) };
    let program = call(obs, "GetCurrentProgramScene", json!({})).await?;
    if program
        .get("currentProgramSceneName")
        .and_then(Value::as_str)
        != Some(BASE_SCENE)
    {
        return Ok(());
    }
    tracing::warn!(%scene, "OBS is on its empty starting scene: putting the show's on program");
    call(obs, "SetCurrentProgramScene", json!({ "sceneName": scene })).await?;
    Ok(())
}

/// What the watchdog kept going, stopped as the key goes: the stream, while it still goes to the program MediaMTX, and
/// the recording, while it is the recorder's.
/// Stops what the agent kept going in the user's OBS, and puts back what it changed to do so.
async fn stop_kept(obs: &ObsClient, plan: Option<&RenderPlan>, user: UserSettings) {
    let Some(plan) = plan else { return };
    let stopping = async {
        let service = call(obs, "GetStreamServiceSettings", json!({})).await?;
        let server = service
            .get("streamServiceSettings")
            .and_then(|settings| settings.get("server"))
            .and_then(Value::as_str);
        if server == Some(plan.target.server.as_str()) {
            let status = call(obs, "GetStreamStatus", json!({})).await?;
            if status.get("outputActive").and_then(Value::as_bool) == Some(true) {
                call(obs, "StopStream", json!({})).await?;
                // obs-websocket refuses a new service while the output is still stopping.
                wait_inactive(obs, "GetStreamStatus").await?;
            }
            if let Some(service) = user.service {
                call(obs, "SetStreamServiceSettings", service).await?;
            }
        }
        if let Some(target) = &plan.recording {
            let directory = call(obs, "GetRecordDirectory", json!({})).await?;
            let into = directory.get("recordDirectory").and_then(Value::as_str);
            if into == Some(target.directory.to_string_lossy().as_ref()) {
                call(obs, "StopRecord", json!({})).await?;
            }
        }
        if let Some(directory) = user.record_directory {
            call(
                obs,
                "SetRecordDirectory",
                json!({ "recordDirectory": directory }),
            )
            .await?;
        }
        Ok::<(), ObsError>(())
    };
    if let Err(error) = stopping.await {
        tracing::warn!(%error, "OBS's stream could not be stopped, or its settings put back");
    }
}

/// One obs-websocket request, its data given as a JSON object.
async fn call(obs: &ObsClient, request: &str, data: Value) -> Result<JsonObject, ObsError> {
    let data = match data {
        Value::Object(data) => data,
        _ => JsonObject::new(),
    };
    tokio::time::timeout(REQUEST_TIMEOUT, obs.call_raw(request, data))
        .await
        .unwrap_or_else(|_| {
            Err(ObsError::Connection {
                message: format!("OBS did not answer '{request}' in time"),
                code: None,
            })
        })
}

/// Whether `server` is a program MediaMTX's: an agent's own earlier pointing, which is no setting of the user's.
fn is_program_server(server: Option<&str>) -> bool {
    server
        .is_some_and(|server| server.starts_with("rtmp://127.0.0.1:") && server.ends_with("/show"))
}

/// Waits, a few seconds at most, for the output `request` reports on to be inactive.
async fn wait_inactive(obs: &ObsClient, request: &str) -> Result<(), ObsError> {
    for _ in 0..20 {
        let status = call(obs, request, json!({})).await?;
        if status.get("outputActive").and_then(Value::as_bool) != Some(true) {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    Ok(())
}
