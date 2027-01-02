//! `system.spec`: the spec the agent's runtimes converge to, at each version the contract serves. No version says a
//! credential the spec carries (a pushed path's key digest, a token beside a relay URL, a standby relay that goes with
//! one): reading a spec into these types leaves them out.
//!
//! The current version's types ([`SystemSpecV4`]) are also each key's spec as the agent takes it, from the studio's
//! configuration or a spec file written by hand: what it may leave out, it says on the input side ([`crate::Side`]),
//! with the default it takes (`#[serde(default)]`).

use serde::{Deserialize, Serialize};

use crate::types::system::OutputControl;
use crate::{Describe, literal};

/// `system.spec` v4: every key, each optional.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct SystemSpecV4 {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub obs: Option<ObsSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_traffic: Option<RelayTrafficSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub streams: Option<StreamsSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine: Option<MachineSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metrics: Option<MetricsSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub probes: Option<ProbesSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cameras: Option<CamerasSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channels: Option<ChannelsSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub show: Option<ShowSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chat: Option<ChatSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peers: Option<PeersSpec>,
}

/// `obs`: the output OBS sends, and the previews it publishes.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct ObsSpec {
    pub previews: Vec<ObsPreview>,
    pub output: Output,
    pub encoding: Encoding,
    pub forwards: Vec<ObsForward>,
    pub program: ObsProgram,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recording: Option<ObsRecording>,
}

/// A preview of the programme, and how it is published.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct ObsPreview {
    pub preview_id: String,
    pub publish: PreviewPublish,
}

/// How a preview is published: by MoQ, or pushed by URL.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(untagged)]
pub enum PreviewPublish {
    Moq(MoqPublish),
    Pushed(PushedPublish),
}

literal!(pub MoqProtocol = "moq");

/// Published by MoQ, to a relay.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct MoqPublish {
    pub protocol: MoqProtocol,
    pub connect: String,
    pub broadcast: String,
}

/// Pushed to a URL.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct PushedPublish {
    pub url: String,
    pub protocol: PushProtocol,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub whip_bearer_token: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "lowercase")]
pub enum PushProtocol {
    Rtmp,
    Rtmps,
    Srt,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct Output {
    pub id: String,
    pub organisation_id: String,
    pub control: OutputControl,
    /// What draws the programme. A spec written before outputs had a renderer draws through OBS.
    #[serde(default)]
    pub renderer: OutputRenderer,
}

/// What draws an output's programme: OBS, or vignette's experimental native renderer, which draws the show itself
/// without OBS. An output under `external` control is always drawn by OBS.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "lowercase")]
pub enum OutputRenderer {
    #[default]
    Obs,
    Native,
}

/// The output as `system.spec` v1 and v2 name it, before outputs had a renderer.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct OutputV1 {
    pub id: String,
    pub organisation_id: String,
    pub control: OutputControl,
}

impl From<Output> for OutputV1 {
    fn from(
        Output {
            id,
            organisation_id,
            control,
            ..
        }: Output,
    ) -> Self {
        Self {
            id,
            organisation_id,
            control,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct Encoding {
    pub width: f64,
    pub height: f64,
    pub fps: f64,
    pub bitrate_kbps: f64,
    pub keyframe_seconds: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct ObsForward {
    pub organisation_id: String,
    pub channel_id: String,
    pub forward_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct ObsProgram {
    pub subject_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct ObsRecording {
    pub recorder_id: String,
    pub kind: String,
}

/// `relayTraffic`: the relays' stats sources, and what the agent covers on them.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct RelayTrafficSpec {
    pub sources: Vec<RelaySource>,
    /// The exposures the agent covers without publishing them, which it watches on the relay.
    #[serde(default)]
    pub watched: Vec<WatchedExposure>,
    pub exposures: Vec<CoveredExposure>,
    #[serde(default)]
    pub pages: Vec<ExposurePage>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct RelaySource {
    pub connect: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct WatchedExposure {
    pub exposure_id: String,
    pub connect: String,
    pub broadcast: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct CoveredExposure {
    pub exposure_id: String,
    pub prefix: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct ExposurePage {
    pub exposure_id: String,
    pub url: String,
}

/// `streams`: the gateway's paths, and what it publishes, previews and pushes of them.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct StreamsSpec {
    #[serde(default)]
    pub paths: Vec<StreamPath>,
    #[serde(default)]
    pub publishers: Vec<Publisher>,
    #[serde(default)]
    pub previews: Vec<StreamPreview>,
    #[serde(default)]
    pub forwards: Vec<StreamForward>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gateway_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth: Option<StreamsAuth>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tls: Option<StreamsTls>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct StreamPath {
    pub exposure_id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<PathSource>,
}

/// Where a path reads from: a URL, or another path.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(untagged)]
pub enum PathSource {
    Url(UrlSource),
    Path(PathOfSource),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct UrlSource {
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct PathOfSource {
    pub path: String,
}

/// An exposure the gateway publishes to a relay: the one path it reads.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct Publisher {
    pub path: String,
    pub exposure_id: String,
    pub connect: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sizes: Option<PublisherSizes>,
    pub broadcast: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct PublisherSizes {
    pub camera: Vec<CameraSize>,
    pub transcoded: Vec<TranscodedSize>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct CameraSize {
    pub short_side: f64,
    pub width: f64,
    pub height: f64,
    pub bitrate: f64,
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct TranscodedSize {
    pub short_side: f64,
    pub bitrate: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct StreamPreview {
    pub name: String,
    pub preview_id: String,
}

/// An exposure the gateway pushes by URL.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct StreamForward {
    pub exposure_id: String,
    pub path: String,
    pub dest: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub whip_bearer_token: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct StreamsAuth {
    pub issuer: String,
    pub audience: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct StreamsTls {
    pub hostname: String,
    pub certificate: String,
    pub private_key: String,
    pub not_after: String,
}

/// `machine`: how often the machine is sampled.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct MachineSpec {
    pub interval_ms: f64,
}

/// `metrics`: the gateway's paths to scrape, and how often.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct MetricsSpec {
    pub interval_ms: f64,
    #[serde(default)]
    pub paths: Vec<MetricsPath>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct MetricsPath {
    pub exposure_id: String,
    pub name: String,
}

/// `probes`: the cameras to ask whether they are there, and how often.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct ProbesSpec {
    pub interval_ms: f64,
    pub cameras: Vec<ProbedCamera>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct ProbedCamera {
    pub subject_id: String,
    pub url: String,
}

/// `cameras`: the cameras the agent controls, and who signs the grants it admits.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct CamerasSpec {
    pub issuer: String,
    pub cameras: Vec<ControlledCamera>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct ControlledCamera {
    pub id: String,
    pub settings: CameraSettings,
    pub state: CameraEnablement,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credentials: Option<CameraCredentials>,
}

/// How a camera is reached, by its `driver`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(untagged)]
pub enum CameraSettings {
    Axis(AxisSettings),
    Rtsp(RtspSettings),
}

literal!(pub AxisDriver = "axis");
literal!(pub RtspDriver = "rtsp");

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct AxisSettings {
    pub driver: AxisDriver,
    pub host: String,
    pub resolutions: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rtsp_port: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct RtspSettings {
    pub driver: RtspDriver,
    pub url: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "lowercase")]
pub enum CameraEnablement {
    Enabled,
    Locked,
    Disabled,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct CameraCredentials {
    pub username: String,
    pub password: String,
}

/// `channels`: the output's channels, whose stats are read.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct ChannelsSpec {
    pub channels: Vec<ChannelOfOrganisation>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct ChannelOfOrganisation {
    pub organisation_id: String,
    pub channel_id: String,
}

/// `show`: the show the output draws, and from v3 the layers stacked in OBS, bottom first.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct ShowSpec {
    pub id: String,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layers: Option<Vec<ShowLayer>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct ShowLayer {
    pub id: String,
    pub url: String,
    /// How the stream at `url` is followed. A spec that doesn't say follows it by WebSocket.
    #[serde(default)]
    pub transport: StreamTransport,
    pub external: bool,
}

/// How a layer's stream is followed: by server-sent events, a WebSocket, or one JSON document read again every few
/// seconds. Always a WebSocket for a layer the studio composes.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "lowercase")]
pub enum StreamTransport {
    Sse,
    #[default]
    WebSocket,
    Poll,
}

/// `chat`: the chat the agent listens to for commands.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct ChatSpec {
    pub organisation_id: String,
    pub channels: Vec<ChatChannel>,
    pub commands: Vec<ChatCommand>,
    #[serde(default)]
    pub standard: Vec<StandardCommand>,
}

literal!(pub TwitchPlatform = "twitch");

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct ChatChannel {
    pub channel_id: String,
    pub platform: TwitchPlatform,
    pub login: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct ChatCommand {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub audience: Audience,
    pub cooldown_seconds: f64,
}

/// Who in a chat may use a command.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "lowercase")]
pub enum Audience {
    Broadcaster,
    #[default]
    Everyone,
    Subscriber,
    Vip,
    Moderator,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct StandardCommand {
    pub name: String,
    pub words: Vec<String>,
    pub audience: Audience,
    pub cooldown_seconds: f64,
    pub target: CommandTarget,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "lowercase")]
pub enum CommandTarget {
    Camera,
    Show,
}

/// `peers`: who the agent serves over iroh, and how each may reach it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct PeersSpec {
    pub peers: Vec<Peer>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct Peer {
    pub endpoint_id: String,
    pub allow: PeerAllowance,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct PeerAllowance {
    pub relayed: bool,
    pub direct: bool,
}

/// `system.spec` v3: every key, before a show's layer said how it is followed.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct SystemSpecV3 {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub obs: Option<ObsSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_traffic: Option<RelayTrafficSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub streams: Option<StreamsSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine: Option<MachineSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metrics: Option<MetricsSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub probes: Option<ProbesSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cameras: Option<CamerasSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channels: Option<ChannelsSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub show: Option<ShowSpecV3>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chat: Option<ChatSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peers: Option<PeersSpec>,
}

/// `show` v3: its layers, without how each is followed.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct ShowSpecV3 {
    pub id: String,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layers: Option<Vec<ShowLayerV3>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct ShowLayerV3 {
    pub id: String,
    pub url: String,
    pub external: bool,
}

// The versions released before an exposure was one path (v1 and v2): each path and publisher names the rendition it
// delivers, only ever the one, `default`; before `relayTraffic` watched exposures, and `streams` pushed any by URL; a
// preview is published by MoQ or pushed by RTMP(S) alone; and a show has no layers.

/// `system.spec` v1: the keys from before cameras were probed.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct SystemSpecV1 {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channels: Option<ChannelsSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub show: Option<ShowSpecV1>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub obs: Option<ObsSpecV1>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_traffic: Option<RelayTrafficSpecV1>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metrics: Option<MetricsSpecV1>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub streams: Option<StreamsSpecV1>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine: Option<MachineSpec>,
}

/// `system.spec` v2: with `probes`, and the keys added before an exposure was one path.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct SystemSpecV2 {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub obs: Option<ObsSpecV1>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_traffic: Option<RelayTrafficSpecV1>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metrics: Option<MetricsSpecV1>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub streams: Option<StreamsSpecV1>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub show: Option<ShowSpecV1>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine: Option<MachineSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub probes: Option<ProbesSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cameras: Option<CamerasSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channels: Option<ChannelsSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chat: Option<ChatSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peers: Option<PeersSpec>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct ObsSpecV1 {
    pub previews: Vec<ObsPreviewV1>,
    pub output: OutputV1,
    pub encoding: Encoding,
    pub forwards: Vec<ObsForward>,
    pub program: ObsProgram,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recording: Option<ObsRecording>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct ObsPreviewV1 {
    pub publish: PreviewPublishV1,
    pub preview_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(untagged)]
pub enum PreviewPublishV1 {
    Moq(MoqPublish),
    Rtmp(RtmpPublish),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct RtmpPublish {
    pub url: String,
    pub protocol: RtmpProtocol,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "lowercase")]
pub enum RtmpProtocol {
    Rtmp,
    Rtmps,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct RelayTrafficSpecV1 {
    pub sources: Vec<RelaySource>,
    pub exposures: Vec<CoveredExposure>,
    pub pages: Vec<ExposurePage>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct MetricsSpecV1 {
    pub paths: Vec<MetricsPathV1>,
    pub interval_ms: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct MetricsPathV1 {
    pub exposure_id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rendition: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct StreamsSpecV1 {
    pub paths: Vec<StreamPathV1>,
    pub publishers: Vec<PublisherV1>,
    pub previews: Vec<StreamPreview>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gateway_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth: Option<StreamsAuth>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tls: Option<StreamsTls>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct StreamPathV1 {
    pub exposure_id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<PathSource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rendition: Option<String>,
}

literal!(pub TracksLayout = "tracks");

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct PublisherV1 {
    pub layout: TracksLayout,
    pub renditions: Vec<PublishedRendition>,
    pub exposure_id: String,
    pub connect: String,
    pub broadcast: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct PublishedRendition {
    pub rendition: Rendition,
    pub path: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "snake_case")]
pub enum Rendition {
    Default,
    DataSaver,
    Balanced,
    Quality,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct ShowSpecV1 {
    pub id: String,
    pub url: String,
}

impl From<ObsSpec> for ObsSpecV1 {
    /// Each preview published by MoQ or pushed by RTMP(S), as those versions named them; one pushed by any other
    /// protocol is left out.
    fn from(obs: ObsSpec) -> Self {
        let previews = obs
            .previews
            .into_iter()
            .filter_map(
                |ObsPreview {
                     preview_id,
                     publish,
                 }| {
                    let publish = match publish {
                        PreviewPublish::Moq(moq) => PreviewPublishV1::Moq(moq),
                        PreviewPublish::Pushed(PushedPublish { url, protocol, .. }) => {
                            let protocol = match protocol {
                                PushProtocol::Rtmp => RtmpProtocol::Rtmp,
                                PushProtocol::Rtmps => RtmpProtocol::Rtmps,
                                PushProtocol::Srt => return None,
                            };
                            PreviewPublishV1::Rtmp(RtmpPublish { url, protocol })
                        }
                    };
                    Some(ObsPreviewV1 {
                        publish,
                        preview_id,
                    })
                },
            )
            .collect();
        Self {
            previews,
            output: obs.output.into(),
            encoding: obs.encoding,
            forwards: obs.forwards,
            program: obs.program,
            recording: obs.recording,
        }
    }
}

impl From<RelayTrafficSpec> for RelayTrafficSpecV1 {
    /// Without the exposures the agent watches on the relay: their traffic is in `exposures`, as anyone's.
    fn from(relay_traffic: RelayTrafficSpec) -> Self {
        Self {
            sources: relay_traffic.sources,
            exposures: relay_traffic.exposures,
            pages: relay_traffic.pages,
        }
    }
}

impl From<MetricsSpec> for MetricsSpecV1 {
    fn from(metrics: MetricsSpec) -> Self {
        let paths = metrics
            .paths
            .into_iter()
            .map(|MetricsPath { exposure_id, name }| MetricsPathV1 {
                exposure_id,
                name,
                rendition: None,
            })
            .collect();
        Self {
            paths,
            interval_ms: metrics.interval_ms,
        }
    }
}

impl From<StreamsSpec> for StreamsSpecV1 {
    /// Without the exposures pushed by URL, or the sizes a publisher carries; each publisher's one path its `default`
    /// rendition.
    fn from(streams: StreamsSpec) -> Self {
        let paths = streams
            .paths
            .into_iter()
            .map(|path| StreamPathV1 {
                exposure_id: path.exposure_id,
                name: path.name,
                source: path.source,
                rendition: None,
            })
            .collect();
        let publishers = streams
            .publishers
            .into_iter()
            .map(|publisher| PublisherV1 {
                layout: TracksLayout,
                renditions: vec![PublishedRendition {
                    rendition: Rendition::Default,
                    path: publisher.path,
                }],
                exposure_id: publisher.exposure_id,
                connect: publisher.connect,
                broadcast: publisher.broadcast,
            })
            .collect();
        Self {
            paths,
            publishers,
            previews: streams.previews,
            gateway_id: streams.gateway_id,
            auth: streams.auth,
            tls: streams.tls,
        }
    }
}

impl From<ShowSpec> for ShowSpecV1 {
    fn from(show: ShowSpec) -> Self {
        Self {
            id: show.id,
            url: show.url,
        }
    }
}

impl From<ShowLayer> for ShowLayerV3 {
    fn from(layer: ShowLayer) -> Self {
        Self {
            id: layer.id,
            url: layer.url,
            external: layer.external,
        }
    }
}

impl From<ShowSpec> for ShowSpecV3 {
    fn from(show: ShowSpec) -> Self {
        Self {
            id: show.id,
            url: show.url,
            layers: show
                .layers
                .map(|layers| layers.into_iter().map(Into::into).collect()),
        }
    }
}

impl From<SystemSpecV4> for SystemSpecV3 {
    fn from(spec: SystemSpecV4) -> Self {
        Self {
            obs: spec.obs,
            relay_traffic: spec.relay_traffic,
            streams: spec.streams,
            machine: spec.machine,
            metrics: spec.metrics,
            probes: spec.probes,
            cameras: spec.cameras,
            channels: spec.channels,
            show: spec.show.map(Into::into),
            chat: spec.chat,
            peers: spec.peers,
        }
    }
}

impl From<SystemSpecV4> for SystemSpecV2 {
    fn from(spec: SystemSpecV4) -> Self {
        Self {
            obs: spec.obs.map(Into::into),
            relay_traffic: spec.relay_traffic.map(Into::into),
            metrics: spec.metrics.map(Into::into),
            streams: spec.streams.map(Into::into),
            show: spec.show.map(Into::into),
            machine: spec.machine,
            probes: spec.probes,
            cameras: spec.cameras,
            channels: spec.channels,
            chat: spec.chat,
            peers: spec.peers,
        }
    }
}

impl From<SystemSpecV4> for SystemSpecV1 {
    fn from(spec: SystemSpecV4) -> Self {
        Self {
            channels: spec.channels,
            show: spec.show.map(Into::into),
            obs: spec.obs.map(Into::into),
            relay_traffic: spec.relay_traffic.map(Into::into),
            metrics: spec.metrics.map(Into::into),
            streams: spec.streams.map(Into::into),
            machine: spec.machine,
        }
    }
}
