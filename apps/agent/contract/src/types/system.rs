//! `system.get`: each of the agent's runtimes' live status, and whether it has accepted its latest spec, at each
//! version the contract serves. Each key's status is `{ runtime, apply }`.

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

use crate::{Describe, literal};

/// `system.get` v1: the keys from before cameras were probed.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct SystemStatusV1 {
    pub machine: KeyStatus<MachineRuntime>,
    pub streams: KeyStatus<StreamsRuntime>,
    pub metrics: KeyStatus<MetricsRuntime>,
    pub relay_traffic: KeyStatus<RelayTrafficRuntime>,
    pub obs: KeyStatus<ObsRuntime>,
    pub channels: KeyStatus<ChannelsRuntime>,
    pub show: KeyStatus<ShowRuntime>,
}

/// `system.get` v2: with `probes`, from before the agent controlled cameras, listened to chat, or was told its peers.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct SystemStatusV2 {
    pub machine: KeyStatus<MachineRuntime>,
    pub streams: KeyStatus<StreamsRuntime>,
    pub metrics: KeyStatus<MetricsRuntime>,
    pub relay_traffic: KeyStatus<RelayTrafficRuntime>,
    pub probes: KeyStatus<ProbesRuntime>,
    pub obs: KeyStatus<ObsRuntime>,
    pub channels: KeyStatus<ChannelsRuntime>,
    pub show: KeyStatus<ShowRuntime>,
}

/// `system.get` v3: every key.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct SystemStatusV3 {
    pub machine: KeyStatus<MachineRuntime>,
    pub streams: KeyStatus<StreamsRuntime>,
    pub metrics: KeyStatus<MetricsRuntime>,
    pub relay_traffic: KeyStatus<RelayTrafficRuntime>,
    pub probes: KeyStatus<ProbesRuntime>,
    pub cameras: KeyStatus<CamerasRuntime>,
    pub obs: KeyStatus<ObsRuntime>,
    pub channels: KeyStatus<ChannelsRuntime>,
    pub show: KeyStatus<ShowRuntime>,
    pub chat: KeyStatus<ChatRuntime>,
    pub peers: KeyStatus<PeersRuntime>,
}

impl From<SystemStatusV3> for SystemStatusV2 {
    fn from(status: SystemStatusV3) -> Self {
        Self {
            machine: status.machine,
            streams: status.streams,
            metrics: status.metrics,
            relay_traffic: status.relay_traffic,
            probes: status.probes,
            obs: status.obs,
            channels: status.channels,
            show: status.show,
        }
    }
}

impl From<SystemStatusV3> for SystemStatusV1 {
    fn from(status: SystemStatusV3) -> Self {
        Self {
            machine: status.machine,
            streams: status.streams,
            metrics: status.metrics,
            relay_traffic: status.relay_traffic,
            obs: status.obs,
            channels: status.channels,
            show: status.show,
        }
    }
}

/// One key's status: its runtime's, and whether it has accepted its latest spec.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct KeyStatus<Runtime> {
    pub runtime: Runtime,
    pub apply: Apply,
}

literal!(pub ApplyingState = "applying");
literal!(pub AppliedState = "applied");
literal!(pub FailedState = "failed");

/// Whether a key has accepted its latest spec, by its `state`. `revision` is that spec's, null while the key is absent.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(untagged)]
pub enum Apply {
    Applying(Applying),
    Applied(Applied),
    Failed(Failed),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct Applying {
    pub state: ApplyingState,
    pub revision: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct Applied {
    pub state: AppliedState,
    pub revision: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct Failed {
    pub state: FailedState,
    pub revision: Option<String>,
    pub error: String,
    pub attempt: f64,
}

/// A process the agent runs, as it last saw it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "lowercase")]
pub enum ProcessState {
    Running,
    Stopped,
    Starting,
    Crashed,
}

/// `machine`: the machine the agent runs on, sampled and reported.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct MachineRuntime {
    pub running: bool,
    pub interval_ms: Option<f64>,
    pub subject_id: Option<String>,
    pub latest: Option<MachineSample>,
    pub pending: f64,
    pub submitted: f64,
    pub last_submitted_at: Option<String>,
    pub last_error: Option<String>,
}

/// The machine, as last sampled.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct MachineSample {
    pub observed_at: String,
    pub cpu_utilisation: Option<f64>,
    pub cpu_count: f64,
    pub load: f64,
    pub memory: Memory,
    pub disk: Option<Disk>,
    pub uptime_seconds: f64,
    pub agent_rss: f64,
    pub addresses: Vec<Address>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct Memory {
    pub available: f64,
    pub total: f64,
    pub free: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct Disk {
    pub total: f64,
    pub free: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct Address {
    pub address: String,
    pub interface: String,
    pub preferred: bool,
}

/// `streams`: the gateway's MediaMTX.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct StreamsRuntime {
    pub version: Option<String>,
    pub serving_version: Option<String>,
    pub installing: bool,
    pub state: ProcessState,
    pub pid: Option<f64>,
    pub restarts: f64,
    pub last_error: Option<String>,
}

/// `metrics`: the gateway's paths, scraped and reported.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct MetricsRuntime {
    pub running: bool,
    pub pending: f64,
    pub submitted: f64,
    pub last_submitted_at: Option<String>,
    pub last_error: Option<String>,
    pub interval_ms: Option<f64>,
    pub subject_id: Option<String>,
    pub last_scraped_at: Option<String>,
    pub samples: f64,
}

/// `relayTraffic`: what the relays carry of what the agent covers.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct RelayTrafficRuntime {
    pub running: bool,
    pub pending: f64,
    pub submitted: f64,
    pub last_submitted_at: Option<String>,
    pub last_error: Option<String>,
    pub sources: f64,
    pub nodes: f64,
    pub pages: f64,
    pub last_sampled_at: Option<String>,
}

/// `probes`: the gateway's cameras, each asked whether it is there.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct ProbesRuntime {
    pub running: bool,
    pub pending: f64,
    pub submitted: f64,
    pub last_submitted_at: Option<String>,
    pub last_error: Option<String>,
    pub cameras: f64,
    /// Why each camera that isn't there isn't, by its subject.
    pub unreachable: IndexMap<String, String>,
    pub last_probed_at: Option<String>,
}

/// `cameras`: the cameras the agent controls, and who holds each that is held.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct CamerasRuntime {
    pub cameras: f64,
    pub held: IndexMap<String, String>,
}

/// Who decides what an output sends: the studio's show, or something outside it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "lowercase")]
pub enum OutputControl {
    External,
    Show,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "lowercase")]
pub enum Streaming {
    Reconnecting,
    Starting,
    Streaming,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "lowercase")]
pub enum Recording {
    Recording,
    Stopping,
    Starting,
}

/// `obs`: the output's OBS.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct ObsRuntime {
    pub version: Option<String>,
    pub installing: bool,
    pub output: Option<String>,
    pub control: Option<OutputControl>,
    pub collection: Option<String>,
    pub streaming: Option<Streaming>,
    pub recording: Option<Recording>,
    pub program: Option<Program>,
    pub inputs: ObsInputs,
    pub reports: Option<ObsReports>,
    pub state: ProcessState,
    pub pid: Option<f64>,
    pub restarts: f64,
    pub last_error: Option<String>,
}

/// The program MediaMTX OBS streams to.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct Program {
    pub forwards: Vec<String>,
    pub previews: Vec<String>,
    pub inputs: IndexMap<String, ProgramInput>,
    pub state: ProcessState,
    pub pid: Option<f64>,
    pub restarts: f64,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct ProgramInput {
    pub fallback: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct ObsInputs {
    pub reading: IndexMap<String, f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct ObsReports {
    pub running: bool,
    pub pending: f64,
    pub submitted: f64,
    pub last_submitted_at: Option<String>,
    pub last_error: Option<String>,
    pub last_scraped_at: Option<String>,
}

/// `channels`: the output's channels, read and reported.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct ChannelsRuntime {
    pub running: bool,
    pub pending: f64,
    pub submitted: f64,
    pub last_submitted_at: Option<String>,
    pub last_error: Option<String>,
    pub channels: f64,
    pub last_read_at: Option<String>,
}

/// Where the show is in coming up.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "kebab-case")]
pub enum ShowPhase {
    Idle,
    Error,
    Settled,
    Disposed,
    Connecting,
    DownloadingAssets,
    Synchronising,
    Disconnected,
}

/// `show`: the show the output draws.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct ShowRuntime {
    pub show: Option<String>,
    pub phase: Option<ShowPhase>,
}

/// `chat`: the chat the agent listens to for commands.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct ChatRuntime {
    pub connected: bool,
    pub channels: f64,
    pub commands: f64,
    pub triggered: f64,
    pub last_triggered_at: Option<String>,
}

/// `peers`: how many devices the agent serves.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct PeersRuntime {
    pub peers: Option<f64>,
}
