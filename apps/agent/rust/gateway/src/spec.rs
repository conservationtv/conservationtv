//! The specs this crate makes, as the agent keeps them (`spec.json`) and its runtimes take them: the TypeScript
//! agent's `StreamsSpecSchema` (gateway/streams/runtime.ts) and `RelayTrafficSpecSchema`
//! (gateway/relay-traffic/runtime.ts), field for field, so a spec the TypeScript agent saved restores here.
//!
//! They carry what the agent contract's `system.spec` never says (api/routes/system.ts): a pushed path's key digest,
//! and each token beside a relay URL, with a publisher's standby relay. [`spoken_streams`] and
//! [`spoken_relay_traffic`] give them as it says them: the generated `system_spec_v3` types.

use conservationtv_agent_sdk::versions::system_spec_v3 as contract;
use conservationtv_studio_sdk::versions::device_configuration_get_v6::{MediamtxAuth, MediamtxTls};
use serde::{Deserialize, Serialize};

use ctv_agent_core::redact::spoken_connect;

/// Where MediaMTX pulls a path from while it is read: a URL, such as a camera's RTSP URL, or another of its own paths.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PathSource {
    Url(String),
    Path(String),
}

/// A path MediaMTX serves, and the exposure it delivers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediamtxPath {
    /// The path's name, which publishers and readers use in its URLs. Never part of its metrics' identity.
    pub name: String,
    /// The exposure it delivers: its metrics are about `exposure:<id>`.
    pub exposure_id: String,
    /// Where it is pulled from while it is read; none, and publishers push to it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<PathSource>,
    /// For a path publishers push to (no `source`): the SHA-256, in lowercase hex, of the key an encoder that only
    /// takes a URL may publish to it with (auth.rs). The digest alone: the agent never holds the key. None, and only a
    /// token admits.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_sha256: Option<String>,
}

/// A path a show's output publishes one of its previews to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediamtxPreviewPath {
    pub name: String,
    pub preview_id: String,
}

/// A size the camera makes for an exposure, pulled from it while it is read.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CameraSize {
    pub short_side: u32,
    pub width: u32,
    pub height: u32,
    pub bitrate: u32,
    /// Where MediaMTX pulls it from, credentials included.
    pub url: String,
}

/// A size `moq transcode` makes of an exposure's picture.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscodedSize {
    pub short_side: u32,
    pub bitrate: u32,
}

/// Each size an exposure carries beside its source's picture, by who makes it (sizes.rs).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Sizes {
    pub camera: Vec<CameraSize>,
    pub transcoded: Vec<TranscodedSize>,
}

/// An exposure the agent publishes to a MoQ relay, from the path its own MediaMTX serves it at: its publisher (the moq
/// CLI) reads the path from MediaMTX itself, through a path of its own pulling it (builders.rs), and publishes it as
/// the one broadcast readers watch under the exposure's path. The agent reads that back through the relay
/// (relay_check.rs). Its relay and token are never on its command line: it holds the relays the agent sends on its
/// relays socket (moq_cli::sockets), the URL with the token beside it, so a renewal reaches it in band, and neither
/// MediaMTX's config nor the agent's run of it (pushed.rs) changes with one.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoqPublisher {
    pub exposure_id: String,
    /// The path of this MediaMTX it reads the exposure from.
    pub path: String,
    /// The relay URL to dial at the exposure's path.
    pub connect: String,
    /// What admits it there, presented at connect and in band on renewal; absent where `connect` carries it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    /// The same exposure's URL at a second relay that admits `token`, held at once as its standby (moq_cli::peers).
    /// None for a relay held alone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub standby: Option<String>,
    /// The broadcast under it, which readers watch.
    pub broadcast: String,
    /// The smaller pictures it carries beside its source's own (sizes.rs). None, and it carries its source's alone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sizes: Option<Sizes>,
}

impl std::fmt::Debug for MoqPublisher {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MoqPublisher")
            .field("exposure_id", &self.exposure_id)
            .field("path", &self.path)
            .field("broadcast", &self.broadcast)
            .finish_non_exhaustive()
    }
}

/// An exposure the agent pushes to a gateway by URL, from the path its own MediaMTX serves it at: MediaMTX forwards the
/// path there as it is (builders.rs). `dest` is where, as MediaMTX names it, carrying what admits it, and
/// `whip_bearer_token` the token a WHIP endpoint is presented. Never logged: MediaMTX's log lines are filtered of them
/// (core redact).
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediamtxForward {
    pub exposure_id: String,
    pub path: String,
    pub dest: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub whip_bearer_token: Option<String>,
}

impl std::fmt::Debug for MediamtxForward {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MediamtxForward")
            .field("exposure_id", &self.exposure_id)
            .field("path", &self.path)
            .finish_non_exhaustive()
    }
}

/// The `streams` key's spec: the streams to serve, who may read and publish them, and the exposures to publish from
/// them.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamsSpec {
    /// The gateway MediaMTX serves as, whose endpoints are registered with the studio API while it serves.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gateway_id: Option<String>,
    /// The paths to serve, each delivering an exposure. None, without `auth`, serves any path.
    #[serde(default)]
    pub paths: Vec<MediamtxPath>,
    /// The paths shows' outputs publish their previews to, by token, for readers to read.
    #[serde(default)]
    pub previews: Vec<MediamtxPreviewPath>,
    /// Admit readers and publishers on this machine, and others only by tokens the studio API signs as this agent for
    /// this gateway; without it, anyone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth: Option<MediamtxAuth>,
    /// Exposures to publish to MoQ relays from what is served: each a moq CLI MediaMTX runs, checked on the relay.
    #[serde(default)]
    pub publishers: Vec<MoqPublisher>,
    /// Exposures to push to gateways by URL from what is served: each forwarded by MediaMTX itself.
    #[serde(default)]
    pub forwards: Vec<MediamtxForward>,
    /// The certificate to serve TLS with, for the gateway's hostname; without it, everything is served in the clear.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tls: Option<MediamtxTls>,
}

impl StreamsSpec {
    /// Why the spec can't be served, if it can't: path names or exposures repeated, whose metrics would collide.
    pub fn check(&self) -> anyhow::Result<()> {
        let mut names = std::collections::HashSet::new();
        let mut exposures = std::collections::HashSet::new();
        for path in &self.paths {
            anyhow::ensure!(names.insert(&path.name), "Path names must be unique");
            anyhow::ensure!(
                exposures.insert(&path.exposure_id),
                "Each path must deliver a different exposure"
            );
        }
        Ok(())
    }
}

/// A relay's stats to read: the URL to dial, and the token presented there.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelayStatsSource {
    pub connect: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
}

impl std::fmt::Debug for RelayStatsSource {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RelayStatsSource").finish_non_exhaustive()
    }
}

/// An exposure the agent covers, by the path its broadcasts are beneath on the relay, with its trailing slash.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExposurePath {
    pub exposure_id: String,
    pub prefix: String,
}

/// An exposure the agent covers but does not publish, to watch on the relay: the URL to dial, its read token, and its
/// broadcast there.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchedBroadcast {
    pub exposure_id: String,
    pub connect: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    pub broadcast: String,
}

impl std::fmt::Debug for WatchedBroadcast {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WatchedBroadcast")
            .field("exposure_id", &self.exposure_id)
            .finish_non_exhaustive()
    }
}

/// An exposure the agent covers on a relay that answers with a stats page, with the page to poll.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PolledPage {
    pub exposure_id: String,
    pub url: String,
}

/// The `relayTraffic` key's spec: the relays' stats to read, the exposures to report what they carry of, and those to
/// watch there. Its runtime is the telemetry crate's.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct RelayTrafficSpec {
    /// Each relay's stats, followed while it is named.
    pub sources: Vec<RelayStatsSource>,
    /// The exposures to report about, each by the path its broadcasts are beneath on the relay.
    pub exposures: Vec<ExposurePath>,
    /// The exposures it covers but does not publish, each watched on the relay while it is named.
    #[serde(default)]
    pub watched: Vec<WatchedBroadcast>,
    /// The exposures it covers on a relay that answers with a stats page, each polled while it is named.
    #[serde(default)]
    pub pages: Vec<PolledPage>,
}

/// The `streams` spec as the agent contract's `system.spec` says it: without any path's key digest or any
/// publisher's token or standby, and a URL that is its own credential with that part hidden.
pub fn spoken_streams(spec: &StreamsSpec) -> contract::SystemStreams {
    contract::SystemStreams {
        auth: spec.auth.as_ref().map(|auth| contract::SystemStreamsAuth {
            audience: auth.audience.clone(),
            issuer: auth.issuer.clone(),
        }),
        forwards: spec
            .forwards
            .iter()
            .map(|forward| contract::SystemStreamsForwardsItem {
                dest: forward.dest.clone(),
                exposure_id: forward.exposure_id.clone(),
                path: forward.path.clone(),
                whip_bearer_token: forward.whip_bearer_token.clone(),
            })
            .collect(),
        gateway_id: spec.gateway_id.clone(),
        paths: spec
            .paths
            .iter()
            .map(|path| contract::SystemStreamsPathsItem {
                exposure_id: path.exposure_id.clone(),
                name: path.name.clone(),
                source: path.source.as_ref().map(|source| match source {
                    PathSource::Url(url) => {
                        contract::SystemStreamsPathsItemSource::Url(url.clone())
                    }
                    PathSource::Path(path) => {
                        contract::SystemStreamsPathsItemSource::Path(path.clone())
                    }
                }),
            })
            .collect(),
        previews: spec
            .previews
            .iter()
            .map(|preview| contract::SystemStreamsPreviewsItem {
                name: preview.name.clone(),
                preview_id: preview.preview_id.clone(),
            })
            .collect(),
        publishers: spec
            .publishers
            .iter()
            .map(|publisher| contract::SystemStreamsPublishersItem {
                broadcast: publisher.broadcast.clone(),
                connect: spoken_connect(&publisher.connect, publisher.token.as_deref()),
                exposure_id: publisher.exposure_id.clone(),
                path: publisher.path.clone(),
                sizes: publisher.sizes.as_ref().map(|sizes| {
                    contract::SystemStreamsPublishersItemSizes {
                        camera: sizes
                            .camera
                            .iter()
                            .map(
                                |size| contract::SystemStreamsPublishersItemSizesCameraItem {
                                    bitrate: f64::from(size.bitrate),
                                    height: f64::from(size.height),
                                    short_side: f64::from(size.short_side),
                                    url: size.url.clone(),
                                    width: f64::from(size.width),
                                },
                            )
                            .collect(),
                        transcoded: sizes
                            .transcoded
                            .iter()
                            .map(
                                |size| contract::SystemStreamsPublishersItemSizesTranscodedItem {
                                    bitrate: f64::from(size.bitrate),
                                    short_side: f64::from(size.short_side),
                                },
                            )
                            .collect(),
                    }
                }),
            })
            .collect(),
        tls: spec.tls.as_ref().map(|tls| contract::SystemStreamsTls {
            certificate: tls.certificate.clone(),
            hostname: tls.hostname.clone(),
            not_after: tls.not_after.clone(),
            private_key: tls.private_key.clone(),
        }),
    }
}

/// The `relayTraffic` spec as the agent contract's `system.spec` says it: without any token.
pub fn spoken_relay_traffic(spec: &RelayTrafficSpec) -> contract::SystemRelayTraffic {
    contract::SystemRelayTraffic {
        exposures: spec
            .exposures
            .iter()
            .map(|exposure| contract::SystemRelayTrafficExposuresItem {
                exposure_id: exposure.exposure_id.clone(),
                prefix: exposure.prefix.clone(),
            })
            .collect(),
        pages: spec
            .pages
            .iter()
            .map(|page| contract::SystemRelayTrafficPagesItem {
                exposure_id: page.exposure_id.clone(),
                url: page.url.clone(),
            })
            .collect(),
        sources: spec
            .sources
            .iter()
            .map(|source| contract::SystemRelayTrafficSourcesItem {
                connect: spoken_connect(&source.connect, source.token.as_deref()),
            })
            .collect(),
        watched: spec
            .watched
            .iter()
            .map(|watched| contract::SystemRelayTrafficWatchedItem {
                broadcast: watched.broadcast.clone(),
                connect: spoken_connect(&watched.connect, watched.token.as_deref()),
                exposure_id: watched.exposure_id.clone(),
            })
            .collect(),
    }
}
