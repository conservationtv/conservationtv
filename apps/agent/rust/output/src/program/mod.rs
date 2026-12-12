//! The program MediaMTX: a MediaMTX of the `obs` key's own, between the renderer (OBS) and everything it sends or
//! plays, so the renderer can come and go without anyone downstream noticing (the TypeScript agent's
//! output/obs/program.ts):
//!
//! ```text
//!   inputs/<stream>  each stream the renderer plays, whatever delivers it, pushed in by a relay the agent runs for as
//!                    long as the path's demand launcher holds it (crate::inputs). Read on demand: its `runOnDemand`
//!                    tells the agent it is wanted. No offline segment: while a relay is down there is nothing to play.
//!   show/program     what the renderer publishes (OBS's custom server `rtmp://…/show`, key `program`), forwarded to
//!                    each channel's ingest. Always available, with the programme's own tracks (H.264 or HEVC and AAC-LC 48 kHz
//!                    stereo), so while the renderer is gone the forwards carry the offline segment.
//!   previews/<id>    a preview published by MoQ: the path pulls `show/program`, and runs the moq CLI reading it over
//!                    RTSP and publishing it as the preview's broadcast, holding the relays the agent sends on the
//!                    preview's relays socket (renewed in band), restarted whenever it exits.
//! ```
//!
//! A preview pushed by URL is a forward of `show/program` too, after the channels'. Each forward's place in that list
//! is how its metrics are told apart ([`ProgramMediamtx::destinations`], crate::program::metrics).
//!
//! Everything listens on loopback only, and only loopback may publish or read, on ports chosen before each start:
//! last time's if they are free, remembered in its directory, else the defaults, else any free. The config is
//! rewritten whenever a forward or a preview changes, which a running MediaMTX reloads by itself; inputs never change
//! it, as they are all read through one pattern.

pub mod metrics;

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use conservationtv_schema::reports::{SubjectKind, subject};
use ctv_agent_core::binaries::Installed;
use ctv_agent_core::binaries::manifests::{MoqCliSockets, moq_publish_command};
use ctv_agent_core::config::NativeVideoCodec;
use ctv_agent_core::converge::Cancel;
use ctv_agent_core::process::{AttachedProcess, ProcessDefinition, ProcessStatus, Run};
use ctv_agent_core::relays::RelayReach;
use ctv_mediamtx::config::{
    AuthInternalUser, AuthMethod, AuthPermission, Encryption, ForwardDest, loopback,
};
use ctv_mediamtx::ports::{
    ChooseOptions, PortUse, PortWanted, PortWish, Scope, Transport, choose_ports,
};
use ctv_mediamtx::{MediamtxConfig, PathConf, render_yaml};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::watch;

use crate::spec::{PreviewPublish, ProgramPreview};
use ctv_agent_core::moq_cli::{
    MoqSockets, MoqStatus, RefusalKind, SocketUse, peer_entries, status_relay,
};
use ctv_agent_core::redact::Redactor;

/// The path the renderer publishes to, as the RTMP application and stream key.
pub const PROGRAM_APP: &str = "show";
pub const PROGRAM_KEY: &str = "program";
/// The programme's path, as MediaMTX names it.
pub const PROGRAM_PATH: &str = "show/program";

/// How long a reader waits for an input's relay to start: asking for a session and starting `moq` take a few seconds.
const INPUT_START_TIMEOUT: &str = "30s";
/// How long an input read on demand is wanted after its last reader goes: its relay with it, so a camera shown again
/// a moment later, as a scene changes, is still there.
const INPUT_CLOSE_AFTER: &str = "40s";

/// Where the inputs' paths are: `inputs/<stream>`, a UUID.
const INPUT_APP: &str = "inputs";
/// Every input's path, as a MediaMTX path pattern, whose group is the stream.
const INPUT_PATTERN: &str =
    "~^inputs/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$";

/// Where the ports chosen last time are kept, in the program's directory.
const REMEMBERED_PORTS_FILE: &str = "ports.json";

/// Where the program MediaMTX listens, on loopback: RTMP for the renderer and the inputs' relays, RTSP for the moq
/// CLIs publishing its previews, and its control API and metrics page.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProgramPorts {
    pub rtmp: u16,
    pub rtsp: u16,
    pub api: u16,
    pub metrics: u16,
}

/// Defaults clear of the gateway MediaMTX's, as both may run on one machine.
pub const DEFAULT_PROGRAM_PORTS: ProgramPorts = ProgramPorts {
    rtmp: 19_350,
    rtsp: 19_554,
    api: 19_997,
    metrics: 19_998,
};

/// The ports chosen last time, as far as they can still be read.
#[derive(Debug, Clone, Copy, Default, Deserialize)]
struct RememberedPorts {
    rtmp: Option<u16>,
    rtsp: Option<u16>,
    api: Option<u16>,
    metrics: Option<u16>,
}

/// The path the renderer reads a stream at.
pub fn input_path(stream_id: &str) -> String {
    format!("{INPUT_APP}/{stream_id}")
}

/// The stream an input's path names, if it is one.
pub fn input_of(path: &str) -> Option<&str> {
    let stream = path.strip_prefix("inputs/")?;
    let groups: Vec<&str> = stream.split('-').collect();
    let uuid = groups.len() == 5
        && groups.iter().zip([8, 4, 4, 4, 12]).all(|(group, length)| {
            group.len() == length
                && group
                    .chars()
                    .all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c))
        });
    uuid.then_some(stream)
}

/// The path a preview published by MoQ is read from by its moq CLI.
fn preview_path(preview_id: &str) -> String {
    format!("previews/{preview_id}")
}

/// A forward of the programme: the forward and its channel, and the channel's ingest's server URL and stream key.
#[derive(Clone, PartialEq, Eq)]
pub struct ProgramForward {
    pub forward_id: String,
    pub channel_id: String,
    pub url: String,
    pub key: String,
}

impl std::fmt::Debug for ProgramForward {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProgramForward")
            .field("channel_id", &self.channel_id)
            .finish_non_exhaustive()
    }
}

/// A forward destination of `show/program`: a channel's forward, or a preview pushed by URL, and its subject.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProgramDestination {
    Forward(String),
    Preview(String),
}

/// The program MediaMTX's status: its process's, and what it forwards, publishes and plays.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProgramStatus {
    pub process: ProcessStatus,
    /// The channels the programme is forwarded to.
    pub forwards: Vec<String>,
    /// The previews it is published to.
    pub previews: Vec<String>,
    /// The inputs being relayed, by path.
    pub inputs: BTreeSet<String>,
}

/// What the config is made from.
struct Serving {
    ports: ProgramPorts,
    codec: NativeVideoCodec,
    forwards: Vec<ProgramForward>,
    previews: Vec<ProgramPreview>,
    /// The moq CLI the MoQ previews are published by; none until it is installed.
    moq: Option<PathBuf>,
    /// What MediaMTX runs to tell the agent an input is wanted; none reads inputs until it is set.
    demand: Option<String>,
    inputs: BTreeSet<String>,
    /// Whether the ports chosen last time have been read.
    recalled: bool,
}

struct Shared {
    directory: PathBuf,
    config_file: PathBuf,
    defaults: ProgramPorts,
    reach: RelayReach,
    sockets: MoqSockets,
    redactor: Redactor,
    serving: Mutex<Serving>,
    /// One write at a time.
    writing: tokio::sync::Mutex<()>,
    status: watch::Sender<ProgramStatus>,
}

/// The program MediaMTX, run from an installed `mediamtx`, in a directory of its own.
pub struct ProgramMediamtx {
    shared: Arc<Shared>,
    process: AttachedProcess,
    watching: tokio::task::JoinHandle<()>,
}

impl ProgramMediamtx {
    /// The program MediaMTX in `directory`, listening on `defaults` unless they are taken.
    pub fn new(directory: PathBuf, defaults: ProgramPorts, reach: RelayReach) -> Self {
        let (status, _) = watch::channel(ProgramStatus {
            process: ProcessStatus::STOPPED,
            forwards: Vec::new(),
            previews: Vec::new(),
            inputs: BTreeSet::new(),
        });
        let shared = Arc::new(Shared {
            config_file: directory.join("mediamtx.yml"),
            directory: directory.clone(),
            defaults,
            reach,
            sockets: MoqSockets::new(),
            redactor: Redactor::new(),
            serving: Mutex::new(Serving {
                ports: defaults,
                codec: NativeVideoCodec::default(),
                forwards: Vec::new(),
                previews: Vec::new(),
                moq: None,
                demand: None,
                inputs: BTreeSet::new(),
                recalled: false,
            }),
            writing: tokio::sync::Mutex::new(()),
            status,
        });
        let probing = shared.clone();
        let probe: ctv_agent_core::process::Probe = Arc::new(move || {
            let port = probing.serving.lock().ports.rtmp;
            Box::pin(listening(port))
        });
        let process = AttachedProcess::new(
            directory,
            ProcessDefinition {
                name: "mediamtx".to_owned(),
                probe,
                stop: Some(ctv_agent_core::process::interrupt()),
                ready_timeout: Duration::from_secs(10),
            },
        );
        let mut process_status = process.status();
        let updating = shared.clone();
        let watching = tokio::spawn(async move {
            loop {
                let current = process_status.borrow_and_update().clone();
                updating
                    .status
                    .send_modify(|status| status.process = current);
                if process_status.changed().await.is_err() {
                    return;
                }
            }
        });
        Self {
            shared,
            process,
            watching,
        }
    }

    /// Its status, live.
    pub fn status(&self) -> watch::Receiver<ProgramStatus> {
        self.shared.status.subscribe()
    }

    /// Where it listens now.
    pub fn ports(&self) -> ProgramPorts {
        self.shared.serving.lock().ports
    }

    /// Where the renderer publishes the programme, as a custom RTMP server; its key is [`PROGRAM_KEY`].
    pub fn server(&self) -> String {
        format!("rtmp://127.0.0.1:{}/{PROGRAM_APP}", self.ports().rtmp)
    }

    /// Its metrics page, which the program's reports are read from.
    pub fn metrics_url(&self) -> String {
        format!("http://127.0.0.1:{}/metrics", self.ports().metrics)
    }

    /// Where an input's relay pushes and the renderer plays from: a path of this MediaMTX, by its name.
    pub fn path_url(&self, path: &str) -> String {
        format!("rtmp://127.0.0.1:{}/{path}", self.ports().rtmp)
    }

    /// Where the renderer reads any stream, with `{streamId}` in place of the stream.
    pub fn input_template(&self) -> String {
        self.path_url(&input_path("{streamId}"))
    }

    /// Whether something publishes to the path now: MediaMTX's `online`, which, unlike `ready`, stays false while the
    /// path only plays its offline segment. False if MediaMTX doesn't answer, or has no such path.
    pub async fn publishing(&self, path: &str) -> bool {
        publishing(self.ports().api, path).await
    }

    /// Has MediaMTX running from `mediamtx`, with the config written first, its MoQ previews published by `moq`.
    pub async fn ensure(
        &self,
        mediamtx: &Installed,
        moq: PathBuf,
        codec: NativeVideoCodec,
        cancel: Cancel,
    ) -> anyhow::Result<()> {
        let recall = {
            let mut serving = self.shared.serving.lock();
            serving.moq = Some(moq);
            serving.codec = codec;
            !std::mem::replace(&mut serving.recalled, true)
        };
        if recall {
            let remembered = remembered(&self.shared.directory).await;
            let mut serving = self.shared.serving.lock();
            let ports = &mut serving.ports;
            ports.rtmp = remembered.rtmp.unwrap_or(ports.rtmp);
            ports.rtsp = remembered.rtsp.unwrap_or(ports.rtsp);
            ports.api = remembered.api.unwrap_or(ports.api);
            ports.metrics = remembered.metrics.unwrap_or(ports.metrics);
        }
        write(&self.shared).await?;
        let preparing = self.shared.clone();
        let prepare: ctv_agent_core::process::Step = Arc::new(move |_cancel| {
            Box::pin(prepare(preparing.clone())) as futures_util::future::BoxFuture<'static, _>
        });
        let run = Run {
            key: mediamtx.id.clone(),
            binary: mediamtx.path.clone(),
            args: vec![self.shared.config_file.to_string_lossy().into_owned()],
            cwd: Some(self.shared.directory.clone()),
            env: vec![(
                "MOQ_SOCKET_SECRET".to_owned(),
                self.shared.sockets.secret().to_owned(),
            )],
            prepare: Some(prepare),
            configure: None,
            redact: Some(self.shared.redactor.as_redact()),
        };
        self.process.ensure(run, cancel).await?;
        Ok(())
    }

    /// The ingests the programme is forwarded to now.
    pub fn forwards_now(&self) -> Vec<ProgramForward> {
        self.shared.serving.lock().forwards.clone()
    }

    /// Forward the programme to exactly these ingests.
    pub async fn set_forwards(&self, forwards: Vec<ProgramForward>) -> anyhow::Result<()> {
        self.shared.serving.lock().forwards = forwards;
        hide_secrets(&self.shared);
        write(&self.shared).await
    }

    /// Publish the programme to exactly these previews.
    pub async fn set_previews(&self, previews: Vec<ProgramPreview>) -> anyhow::Result<()> {
        self.shared.serving.lock().previews = previews.clone();
        hide_secrets(&self.shared);
        self.host_sockets(&previews).await;
        write(&self.shared).await
    }

    /// Each MoQ preview's sockets hosted, and no other's: its relays socket sending where it publishes now and its
    /// standby, with the token that admits it there, and its status socket heard. A relay refusing its token as
    /// expired has its credential asked for again at once ([`RelayReach::expired`], by the preview).
    async fn host_sockets(&self, previews: &[ProgramPreview]) {
        let mut kept = Vec::new();
        for ProgramPreview {
            preview_id,
            publish,
        } in previews
        {
            let PreviewPublish::Moq(publish) = publish else {
                continue;
            };
            let entries = peer_entries(
                &publish.connect,
                publish.token.as_deref(),
                publish.standby.as_deref(),
            );
            self.shared.sockets.relays(preview_id).set(&entries);
            let reach = self.shared.reach.clone();
            let preview = preview_id.clone();
            self.shared.sockets.status(
                preview_id,
                Arc::new(move |status| match status {
                    MoqStatus::Refused { kind: RefusalKind::Expired, .. } => reach.expired(&preview),
                    MoqStatus::Refused { kind, .. } => {
                        tracing::error!(relay = %status_relay(&status), preview = %preview, ?kind, "a relay refused a preview");
                    }
                    _ => {}
                }),
            );
            kept.push((SocketUse::Relays, preview_id.clone()));
            kept.push((SocketUse::Status, preview_id.clone()));
        }
        self.shared.sockets.keep(&kept);
    }

    /// What each of `show/program`'s forward destinations is about, in the order the config lists them (MediaMTX's
    /// `pos`, from 1): each channel's forward, then each preview pushed by URL.
    pub fn destinations(&self) -> Vec<ProgramDestination> {
        let serving = self.shared.serving.lock();
        let forwards = serving.forwards.iter().map(|forward| {
            ProgramDestination::Forward(subject(SubjectKind::Forward, &forward.forward_id))
        });
        let previews = serving
            .previews
            .iter()
            .filter(|preview| matches!(preview.publish, PreviewPublish::Pushed(_)))
            .map(|preview| {
                ProgramDestination::Preview(subject(SubjectKind::Preview, &preview.preview_id))
            });
        forwards.chain(previews).collect()
    }

    /// The previews published by MoQ, each as a subject by the path its moq CLI reads.
    pub fn moq_previews(&self) -> BTreeMap<String, String> {
        let serving = self.shared.serving.lock();
        serving
            .previews
            .iter()
            .filter(|preview| matches!(preview.publish, PreviewPublish::Moq(_)))
            .map(|preview| {
                (
                    preview_path(&preview.preview_id),
                    subject(SubjectKind::Preview, &preview.preview_id),
                )
            })
            .collect()
    }

    /// Read inputs on demand, running `command` to say each is wanted; or, with none, read none.
    pub async fn set_demand(&self, command: Option<String>) -> anyhow::Result<()> {
        self.shared.serving.lock().demand = command;
        write(&self.shared).await
    }

    /// Report the input as relayed. Its path is the pattern's: the config doesn't change.
    pub fn set_input(&self, path: &str) {
        let inputs = {
            let mut serving = self.shared.serving.lock();
            serving.inputs.insert(path.to_owned());
            serving.inputs.clone()
        };
        self.shared
            .status
            .send_modify(|status| status.inputs = inputs);
    }

    pub fn remove_input(&self, path: &str) {
        let inputs = {
            let mut serving = self.shared.serving.lock();
            if !serving.inputs.remove(path) {
                return;
            }
            serving.inputs.clone()
        };
        self.shared
            .status
            .send_modify(|status| status.inputs = inputs);
    }

    /// Stop it, and keep it stopped.
    pub async fn stop(&self) {
        self.process.stop().await;
    }

    /// The agent is stopping: MediaMTX goes with it.
    pub async fn dispose(&self) {
        self.watching.abort();
        self.process.dispose().await;
        self.shared.sockets.dispose();
    }
}

/// Whether anything accepts TCP connections at `port` on loopback, within a second.
pub async fn listening(port: u16) -> bool {
    let connecting = tokio::net::TcpStream::connect(("127.0.0.1", port));
    matches!(
        tokio::time::timeout(Duration::from_secs(1), connecting).await,
        Ok(Ok(_))
    )
}

/// Whether something publishes to `path` of the MediaMTX whose control API is on `api`.
pub async fn publishing(api: u16, path: &str) -> bool {
    #[derive(Deserialize)]
    struct Online {
        #[serde(default)]
        online: bool,
    }
    let url = format!("http://127.0.0.1:{api}/v3/paths/get/{path}");
    let Ok(response) = reqwest::Client::new()
        .get(url)
        .timeout(Duration::from_secs(1))
        .send()
        .await
    else {
        return false;
    };
    if !response.status().is_success() {
        return false;
    }
    response
        .json::<Online>()
        .await
        .is_ok_and(|path| path.online)
}

/// Chooses its ports before it starts, once the one before is gone: last time's if free, else the defaults, else any
/// free. Remembered, and the config written for them.
async fn prepare(shared: Arc<Shared>) -> anyhow::Result<()> {
    let remembered = remembered(&shared.directory).await;
    let defaults = shared.defaults;
    let wanted = |role: &str, remembered: Option<u16>, default: u16| {
        let mut preferred: Vec<u16> = remembered.into_iter().collect();
        if !preferred.contains(&default) {
            preferred.push(default);
        }
        PortWanted {
            role: role.to_owned(),
            port_use: PortUse {
                transport: Transport::Tcp,
                scope: Scope::Loopback,
                pair: false,
            },
            wish: PortWish {
                pinned: None,
                preferred,
            },
        }
    };
    let roles = vec![
        wanted("rtmp", remembered.rtmp, defaults.rtmp),
        wanted("rtsp", remembered.rtsp, defaults.rtsp),
        wanted("api", remembered.api, defaults.api),
        wanted("metrics", remembered.metrics, defaults.metrics),
    ];
    let choice = choose_ports(roles, ChooseOptions::default()).await?;
    for moved in &choice.moved {
        tracing::warn!(role = %moved.role, wanted = moved.wanted, chosen = moved.chosen, "a program MediaMTX port is unavailable, so it moved");
    }
    let ports = ProgramPorts {
        rtmp: choice.port("rtmp")?,
        rtsp: choice.port("rtsp")?,
        api: choice.port("api")?,
        metrics: choice.port("metrics")?,
    };
    shared.serving.lock().ports = ports;
    tokio::fs::create_dir_all(&shared.directory).await?;
    tokio::fs::write(
        shared.directory.join(REMEMBERED_PORTS_FILE),
        serde_json::to_vec(&ports)?,
    )
    .await?;
    write(&shared).await
}

async fn remembered(directory: &Path) -> RememberedPorts {
    let Ok(text) = tokio::fs::read(directory.join(REMEMBERED_PORTS_FILE)).await else {
        return RememberedPorts::default();
    };
    serde_json::from_slice(&text).unwrap_or_default()
}

/// Keeps what the forwards and previews are given now out of MediaMTX's log: before it is given them.
fn hide_secrets(shared: &Shared) {
    let serving = shared.serving.lock();
    let mut urls: Vec<String> = serving
        .forwards
        .iter()
        .map(|forward| forward.url.clone())
        .collect();
    let mut secrets: Vec<String> = serving
        .forwards
        .iter()
        .map(|forward| forward.key.clone())
        .collect();
    for preview in &serving.previews {
        match &preview.publish {
            PreviewPublish::Pushed(pushed) => {
                urls.push(pushed.url.clone());
                secrets.extend(pushed.whip_bearer_token.clone());
            }
            PreviewPublish::Moq(moq) => match &moq.token {
                Some(token) => secrets.push(token.clone()),
                None => urls.push(moq.connect.clone()),
            },
        }
    }
    shared.redactor.set(&urls, &secrets);
}

/// The config for what is served now.
fn config_of(serving: &Serving, sockets: &MoqSockets) -> anyhow::Result<MediamtxConfig> {
    let ports = serving.ports;
    let mut config = MediamtxConfig::default();
    ctv_mediamtx::config::common(
        &mut config,
        ctv_mediamtx::config::MediamtxControlPorts {
            api: ports.api,
            metrics: ports.metrics,
        },
    );
    // RTMP, and RTSP over TCP alone, on loopback, and only loopback may publish, read, or use the API and metrics.
    config.rtsp = Some(true);
    config.rtsp_transports = Some(vec!["tcp".to_owned()]);
    config.rtsp_encryption = Some(Encryption::No);
    config.rtsp_address = Some(loopback(ports.rtsp));
    config.hls = Some(false);
    config.webrtc = Some(false);
    config.srt = Some(false);
    config.rtmp = Some(true);
    config.rtmp_address = Some(loopback(ports.rtmp));
    config.rtmp_encryption = Some(Encryption::No);
    config.auth_method = Some(AuthMethod::Internal);
    config.auth_internal_users = Some(vec![AuthInternalUser {
        user: "any".to_owned(),
        pass: None,
        ips: vec!["127.0.0.1".to_owned(), "::1".to_owned()],
        permissions: ["publish", "read", "api", "metrics"]
            .map(AuthPermission::any)
            .to_vec(),
    }]);

    // `show/program` and its forwards: MediaMTX's RTMP(S) destinations take the stream key after `#`.
    let mut forward: Vec<ForwardDest> = serving
        .forwards
        .iter()
        .map(|forward| ForwardDest {
            dest: format!("{}#{}", forward.url, forward.key),
            whip_bearer_token: None,
        })
        .collect();
    for preview in &serving.previews {
        if let PreviewPublish::Pushed(pushed) = &preview.publish {
            forward.push(ForwardDest {
                dest: pushed.url.clone(),
                whip_bearer_token: pushed.whip_bearer_token.clone(),
            });
        }
    }
    let mut program = PathConf {
        source: Some("publisher".to_owned()),
        forward: Some(forward),
        ..PathConf::default()
    };
    program
        .other
        .insert("alwaysAvailable".to_owned(), Value::Bool(true));
    let video = match serving.codec {
        NativeVideoCodec::H264 => "H264",
        NativeVideoCodec::Hevc => "H265",
    };
    program.other.insert(
        "alwaysAvailableTracks".to_owned(),
        json!([{ "codec": video }, { "codec": "MPEG4Audio", "sampleRate": 48_000, "channelCount": 2 }]),
    );
    config.paths.insert(PROGRAM_PATH.to_owned(), program);

    // Each MoQ preview's path, pulling the programme, and its CLI, reading the path; none until the CLI is installed.
    if let Some(moq) = &serving.moq {
        for preview in &serving.previews {
            let PreviewPublish::Moq(publish) = &preview.publish else {
                continue;
            };
            let path = preview_path(&preview.preview_id);
            let cli = MoqCliSockets {
                relays: sockets.path_of(SocketUse::Relays, &preview.preview_id),
                status: sockets.path_of(SocketUse::Status, &preview.preview_id),
                rendition_selection: None,
            };
            let source = format!("rtsp://127.0.0.1:{}/{path}", ports.rtsp);
            let command = moq_publish_command(moq, &cli, &publish.broadcast, &source, None)?;
            config.paths.insert(
                path,
                PathConf {
                    source: Some(format!("rtmp://127.0.0.1:{}/{PROGRAM_PATH}", ports.rtmp)),
                    run_on_init: Some(command),
                    run_on_init_restart: Some(true),
                    ..PathConf::default()
                },
            );
        }
    }

    // Every input, read on demand through one pattern, once the agent can be told.
    if let Some(demand) = &serving.demand {
        let mut inputs = PathConf {
            source: Some("publisher".to_owned()),
            run_on_demand: Some(demand.clone()),
            run_on_demand_restart: Some(true),
            ..PathConf::default()
        };
        inputs.other.insert(
            "runOnDemandStartTimeout".to_owned(),
            Value::from(INPUT_START_TIMEOUT),
        );
        inputs.other.insert(
            "runOnDemandCloseAfter".to_owned(),
            Value::from(INPUT_CLOSE_AFTER),
        );
        config.paths.insert(INPUT_PATTERN.to_owned(), inputs);
    }
    Ok(config)
}

/// Writes the config if it has changed, one write at a time: MediaMTX reloads it whenever it is written.
async fn write(shared: &Shared) -> anyhow::Result<()> {
    let _writing = shared.writing.lock().await;
    let (text, forwards, previews) = {
        let serving = shared.serving.lock();
        let config = config_of(&serving, &shared.sockets)?;
        let forwards: Vec<String> = serving
            .forwards
            .iter()
            .map(|forward| forward.channel_id.clone())
            .collect();
        let previews: Vec<String> = serving
            .previews
            .iter()
            .map(|preview| preview.preview_id.clone())
            .collect();
        (render_yaml(&config)?, forwards, previews)
    };
    tokio::fs::create_dir_all(&shared.directory).await?;
    let written = tokio::fs::read_to_string(&shared.config_file).await.ok();
    if written.as_deref() != Some(text.as_str()) {
        ctv_agent_core::files::write_private(&shared.config_file, &text).await?;
    }
    shared.status.send_modify(|status| {
        status.forwards = forwards;
        status.previews = previews;
    });
    Ok(())
}

impl metrics::ProgramSource for ProgramMediamtx {
    fn metrics_url(&self) -> String {
        ProgramMediamtx::metrics_url(self)
    }

    fn destinations(&self) -> Vec<ProgramDestination> {
        ProgramMediamtx::destinations(self)
    }

    fn moq_previews(&self) -> BTreeMap<String, String> {
        ProgramMediamtx::moq_previews(self)
    }
}
