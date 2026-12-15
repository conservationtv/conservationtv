//! The gateway's keys, from the configuration's `gateway` and `relays` sections:
//!
//! ```text
//!   streams       the gateway it runs, whose endpoints it registers while it serves, the paths its duties make, the
//!                 certificate it names for the gateway's hostname, and each publisher, with where to publish from
//!                 `organisations.streams.exposures.connect`, asked with every protocol the agent can send
//!                 (`PUBLISH_PROTOCOLS`): a MoQ publisher, run by the moq CLI, for `moq`, and for any protocol by URL a
//!                 forward, pushed by MediaMTX itself (`forwards`);
//!   metrics       what each path delivers, a forward's path for its exposure;
//!   relayTraffic  from `relays`: where to read the relays' stats of what they carry from
//!                 `organisations.gateways.stats.connect`, each exposure the agent covers by the path its broadcast is
//!                 at, without the URL or its token, each it covers but does not publish, to watch on the relay, and
//!                 each it covers on a relay that answers with a stats page, with the page to poll;
//!   probes        each camera to probe, by the URL its driver gives.
//! ```
//!
//! The studio API has every exposure of the organisation on such a relay covered by exactly one agent: the one that
//! publishes it, otherwise one it picks. An agent that runs no gateway may have `relays` alone.
//!
//! A publisher reads its path on this machine, which needs no token (auth.rs), and publishes it to the relay with
//! credentials from `connect`; a watched exposure is read with a read credential from it, for its catalog alone. Those,
//! and the stats', are kept until shortly before they expire, or until a relay refuses one as expired. Each names its
//! relay URL and its token apart: a renewal on the same relay changes only the token, which every connection presents
//! in band on its live session, the publishers' moq CLIs given it on their relays socket (moq_cli::sockets). Leases for
//! what the configuration no longer names are forgotten with each pass.
//!
//! A MoQ connection names the relay it is placed on and the others that admit its token. The specs name whichever of
//! them answers now (`RelayReach`): a publisher, a watch or the stats' reader is started again at the next when the one
//! it dials goes down, and stays there until its credential is renewed.
//!
//! Where to push an exposure may last until it is replaced (no `expiresAt`), as a gateway's own stream key does. It is
//! kept until the configuration names another gateway for the exposure, or says its credentials changed (the duty's
//! admission revision), or until the push fails: when MediaMTX says its forward is in error, where to push is asked for
//! again, at once the first time and then less and less often while it keeps failing. The agent times no lease out
//! itself.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use conservationtv_agent_sdk::versions::system_spec_v3::{
    SystemMetrics, SystemMetricsPathsItem, SystemProbes,
};
use conservationtv_schema::protocols::Protocol;
use conservationtv_studio_sdk::Client;
use conservationtv_studio_sdk::versions::device_configuration_get_v6::{
    DeviceConfiguration, DeviceConfigurationRelays, StatsConnect, WatchConnect,
};
use conservationtv_studio_sdk::versions::organisations_gateways_stats_connect_v2::{
    StatConnectV2GatewayId, StatConnectV2Params,
};
use conservationtv_studio_sdk::versions::organisations_streams_exposures_connect_v2::{
    ExposureConnectV2Action, ExposureConnectV2Params, ExposureConnectV2Response,
};
use conservationtv_studio_sdk::versions::organisations_streams_exposures_connect_v3::{
    ExposureConnectV3Action, ExposureConnectV3Params, ExposureConnectV3Response,
};
use ctv_agent_core::Ctx;
use ctv_agent_core::binaries::manifests::{PUBLISH_PROTOCOLS, source_broadcast};
use ctv_agent_core::relays::{RelayReach, Relayed};
use ctv_agent_core::reporting::REPORT_INTERVAL;
use ctv_agent_core::studio::{Expiring, MoqDial, keep_leases, leased, relay_dial};
use ctv_mediamtx::push_destination;

use crate::builders::forward_path;
use crate::duties::{AgentPublisher, PublishConnect, ServedGateway, served_gateway};
use crate::listening::GatewayListening;
use crate::spec::{
    ExposurePath, MediamtxForward, MoqPublisher, PolledPage, RelayStatsSource, RelayTrafficSpec,
    StreamsSpec, WatchedBroadcast,
};
use ctv_agent_core::moq_cli::peer_dialing;

/// The gateway's keys' specs: each `None` when its key is absent, and its runtime finalised.
#[derive(Debug, Clone, Default)]
pub struct GatewaySpecs {
    pub streams: Option<StreamsSpec>,
    /// The telemetry agent's MediaMTX metrics runtime's.
    pub metrics: Option<SystemMetrics>,
    /// The telemetry agent's relay traffic runtime's: the full spec, tokens and all, which the contract's
    /// `SystemRelayTraffic` leaves out (`spec::spoken_relay_traffic`).
    pub relay_traffic: Option<RelayTrafficSpec>,
    /// The telemetry agent's camera probes runtime's.
    pub probes: Option<SystemProbes>,
}

/// Where `connect` says to dial an exposure, whichever protocol.
#[derive(Debug, Clone, PartialEq)]
pub enum Connection {
    /// A MoQ relay: the relay it is placed on and the others that admit its token, the path at it, and the broadcast
    /// under that.
    Moq {
        relayed: Relayed,
        dial: MoqDial,
        broadcast: String,
        expires_at: Option<String>,
    },
    /// A gateway by URL, pushed to by MediaMTX.
    Url {
        protocol: String,
        url: String,
        token: Option<String>,
        expires_at: Option<String>,
    },
}

impl Expiring for Connection {
    fn expires_at(&self) -> Option<&str> {
        match self {
            Self::Moq { expires_at, .. } | Self::Url { expires_at, .. } => expires_at.as_deref(),
        }
    }
}

impl From<ExposureConnectV3Response> for Connection {
    fn from(answer: ExposureConnectV3Response) -> Self {
        match answer {
            ExposureConnectV3Response::Variant0 {
                broadcast,
                expires_at,
                fallbacks,
                path,
                relay,
                token,
                token_in,
                ..
            } => {
                let dial = MoqDial {
                    path,
                    token,
                    token_in_path: token_in.is_some(),
                };
                Self::Moq {
                    relayed: Relayed { relay, fallbacks },
                    dial,
                    broadcast,
                    expires_at,
                }
            }
            ExposureConnectV3Response::Variant1 {
                expires_at,
                protocol,
                token,
                url,
            } => Self::Url {
                protocol,
                url,
                token,
                expires_at,
            },
        }
    }
}

impl From<ExposureConnectV2Response> for Connection {
    fn from(answer: ExposureConnectV2Response) -> Self {
        match answer {
            ExposureConnectV2Response::Variant0 {
                broadcast,
                expires_at,
                fallbacks,
                path,
                relay,
                token,
                token_in,
                ..
            } => {
                let dial = MoqDial {
                    path,
                    token,
                    token_in_path: token_in.is_some(),
                };
                Self::Moq {
                    relayed: Relayed { relay, fallbacks },
                    dial,
                    broadcast,
                    expires_at,
                }
            }
            ExposureConnectV2Response::Variant1 {
                expires_at,
                protocol,
                token,
                url,
            } => Self::Url {
                protocol,
                url,
                token,
                expires_at,
            },
        }
    }
}

/// Where to publish an exposure, kept with what it was asked for: the gateway, and the revision of what admits the
/// exposure there.
#[derive(Debug, Clone, PartialEq)]
pub struct PublishLease {
    pub connection: Connection,
    pub gateway_id: String,
    pub credentials: String,
}

impl Expiring for PublishLease {
    fn expires_at(&self) -> Option<&str> {
        self.connection.expires_at()
    }
}

/// A push that keeps failing: how many times in a row, and when where to push is asked for again.
#[derive(Debug, Clone, Copy)]
pub struct PushRetry {
    failures: u32,
    retry_at: Instant,
}

/// Where `stats.connect` says to read a gateway's traffic stats.
#[derive(Debug, Clone, PartialEq)]
pub struct StatsLease {
    relayed: Relayed,
    dial: MoqDial,
    expires_at: Option<String>,
}

impl Expiring for StatsLease {
    fn expires_at(&self) -> Option<&str> {
        self.expires_at.as_deref()
    }
}

/// The credentials kept between asks, each until shortly before it expires: from `connect`, to publish each exposure,
/// and to watch each the agent covers but does not publish, by its ID; and from `stats.connect`, to read each gateway's
/// stats, by the gateway's ID.
#[derive(Default)]
pub struct GatewayLeases {
    /// Where the gateway's MediaMTX listens (the setup's), asked how each push is doing. Without it no push is taken
    /// to have failed, and where to push is asked for again only as it expires.
    pub listening: Option<GatewayListening>,
    pub publish: HashMap<String, PublishLease>,
    /// Each exposure whose push is failing, by its ID.
    pub retries: HashMap<String, PushRetry>,
    pub watch: HashMap<String, Connection>,
    pub stats: HashMap<String, StatsLease>,
}

/// The gateway's keys' specs, from the configuration: `streams`, `metrics` and `probes` from its `gateway` section, and
/// `relayTraffic` from its `relays`.
pub async fn specs(
    configuration: &DeviceConfiguration,
    ctx: &Ctx,
    leases: &mut GatewayLeases,
) -> anyhow::Result<GatewaySpecs> {
    let mut specs = GatewaySpecs::default();
    match served_gateway(configuration) {
        Some(served) => {
            let (streams, metrics) = streams_specs(&served, ctx, leases).await;
            specs.streams = Some(streams);
            specs.metrics = Some(metrics);
            // With no camera to probe the key is left out, and its runtime finalised.
            if !served.probes.is_empty() {
                specs.probes = Some(SystemProbes {
                    cameras: served.probes,
                    interval_ms: REPORT_INTERVAL.as_millis() as f64,
                });
            }
        }
        None => leases.publish.clear(),
    }
    // What the relays carry of every exposure the agent covers: those its gateway publishes, and those it watches.
    let publishers = specs
        .streams
        .as_ref()
        .map(|streams| streams.publishers.as_slice())
        .unwrap_or_default();
    specs.relay_traffic =
        relay_traffic_spec(configuration.relays.as_ref(), publishers, ctx, leases).await;
    Ok(specs)
}

/// The `streams` and `metrics` specs of the gateway: its paths as they are, each publisher with where to publish from
/// `connect`, and the metrics of each path about what it delivers.
async fn streams_specs(
    served: &ServedGateway,
    ctx: &Ctx,
    leases: &mut GatewayLeases,
) -> (StreamsSpec, SystemMetrics) {
    let named: Vec<String> = served
        .publishers
        .iter()
        .map(|publisher| publisher.connect.exposure_id.clone())
        .collect();
    keep_leases(&mut leases.publish, &named);
    keep_leases(&mut leases.retries, &named);
    let mut publishers = Vec::new();
    let mut forwards = Vec::new();
    for publisher in &served.publishers {
        let exposure_id = &publisher.exposure_id;
        // One whose credentials cannot be had is left out, and tried again next time.
        let target = async {
            forget_failed_push(leases, exposure_id).await;
            let lease =
                publish_lease(&ctx.studio, &ctx.reach, &mut leases.publish, publisher).await?;
            publish_target(publisher, &lease.connection, &ctx.reach)
        };
        match target.await {
            Ok(Target::Moq(moq)) => publishers.push(moq),
            Ok(Target::Forward(forward)) => forwards.push(forward),
            Err(error) => tracing::error!(%exposure_id, "The publisher is unavailable: {error:#}"),
        }
    }
    // A forward's own path is its exposure's, so whether it is pulling what it pushes is reported about the exposure.
    let mut attributions: Vec<SystemMetricsPathsItem> = served
        .paths
        .iter()
        .map(|path| SystemMetricsPathsItem {
            name: path.name.clone(),
            exposure_id: path.exposure_id.clone(),
        })
        .collect();
    attributions.extend(
        forwards
            .iter()
            .map(|forward: &MediamtxForward| SystemMetricsPathsItem {
                name: forward_path(&forward.exposure_id),
                exposure_id: forward.exposure_id.clone(),
            }),
    );
    let streams = StreamsSpec {
        gateway_id: Some(served.gateway_id.clone()),
        paths: served.paths.clone(),
        previews: served.previews.clone(),
        auth: Some(served.auth.clone()),
        publishers,
        forwards,
        tls: served.tls.clone(),
    };
    let metrics = SystemMetrics {
        interval_ms: REPORT_INTERVAL.as_millis() as f64,
        paths: attributions,
    };
    (streams, metrics)
}

/// What a publisher becomes: a MoQ publisher, or a forward.
enum Target {
    Moq(MoqPublisher),
    Forward(MediamtxForward),
}

/// Where the publisher sends its exposure, from the lease. A path carries one picture: its sizes are only a MoQ
/// broadcast's (the studio API refuses them elsewhere).
fn publish_target(
    publisher: &AgentPublisher,
    connection: &Connection,
    reach: &RelayReach,
) -> anyhow::Result<Target> {
    let exposure_id = &publisher.exposure_id;
    match connection {
        Connection::Moq {
            relayed,
            dial,
            broadcast,
            ..
        } => {
            // Where the moq CLI publishes: the relay URL at the exposure's path, its token apart, the standby relay's
            // URL it holds beside it (ctv_agent_core::moq_cli::peers), and the broadcast under it.
            let dialing = peer_dialing(relayed, dial, reach)?;
            Ok(Target::Moq(MoqPublisher {
                exposure_id: exposure_id.clone(),
                path: publisher.path.clone(),
                connect: dialing.connect,
                token: dialing.token,
                standby: dialing.standby,
                broadcast: broadcast.clone(),
                sizes: publisher.made.clone(),
            }))
        }
        Connection::Url {
            protocol,
            url,
            token,
            ..
        } => {
            if publisher.made.is_some() {
                tracing::warn!(%exposure_id, %protocol, "The exposure is pushed by a protocol which carries none of its sizes");
            }
            // Where MediaMTX pushes the exposure, as its `forward` names it. Fails for a protocol the agent cannot push
            // by, or a URL it cannot read, saying nothing of the URL: it is a secret.
            let pushable = Protocol::parse(protocol)
                .filter(|protocol| protocol.is_url() && PUBLISH_PROTOCOLS.contains(protocol))
                .ok_or_else(|| anyhow::anyhow!("Exposure {exposure_id} is published by {protocol}, which the agent cannot push by"))?;
            if url::Url::parse(url).is_err() {
                anyhow::bail!("Exposure {exposure_id} is pushed to a URL that can't be read");
            }
            let dest = push_destination(pushable, url, token.as_deref())?;
            Ok(Target::Forward(MediamtxForward {
                exposure_id: exposure_id.clone(),
                path: publisher.path.clone(),
                dest: dest.dest,
                whip_bearer_token: dest.whip_bearer_token,
            }))
        }
    }
}

/// How long after a push failed where to push it is asked for again, after the first time: doubling to a cap.
const PUSH_RETRY: Duration = Duration::from_secs(30);
const PUSH_RETRY_CAP: Duration = Duration::from_secs(10 * 60);

/// How long MediaMTX may take to say how a forward is doing.
const FORWARD_STATE_TIMEOUT: Duration = Duration::from_secs(2);

/// How the exposure's forward is doing, as MediaMTX says: none while it has no forward, or does not answer.
async fn forward_state(listening: &GatewayListening, exposure_id: &str) -> Option<String> {
    let api = listening.api();
    let items = api
        .forward_dests(&forward_path(exposure_id), FORWARD_STATE_TIMEOUT)
        .await
        .ok()?;
    if items.iter().any(|item| item.state == "error") {
        return Some("error".to_owned());
    }
    items.into_iter().next().map(|item| item.state)
}

/// Forgets where the exposure is pushed to when MediaMTX says its forward is in error, so it is asked for again: at
/// once the first time, then after a wait that doubles while it keeps failing. A forward that is forwarding has
/// recovered. Only for a push: a MoQ publisher is the moq CLI's, which MediaMTX restarts itself.
async fn forget_failed_push(leases: &mut GatewayLeases, exposure_id: &str) {
    let Some(listening) = leases.listening.clone() else {
        return;
    };
    let pushed = leases
        .publish
        .get(exposure_id)
        .is_some_and(|kept| matches!(kept.connection, Connection::Url { .. }));
    if !pushed {
        return;
    }
    let state = forward_state(&listening, exposure_id).await;
    if state.as_deref() == Some("forwarding") {
        leases.retries.remove(exposure_id);
    }
    if state.as_deref() != Some("error") {
        return;
    }
    let now = Instant::now();
    let retry = leases.retries.get(exposure_id).copied();
    if retry.is_some_and(|retry| now < retry.retry_at) {
        return;
    }
    let failures = retry.map_or(0, |retry| retry.failures) + 1;
    let wait = PUSH_RETRY
        .saturating_mul(2u32.saturating_pow(failures - 1))
        .min(PUSH_RETRY_CAP);
    leases.retries.insert(
        exposure_id.to_owned(),
        PushRetry {
            failures,
            retry_at: now + wait,
        },
    );
    leases.publish.remove(exposure_id);
    tracing::warn!(%exposure_id, failures, "Pushing the exposure failed, so where to push it is asked for again");
}

/// Where to publish the exposure, from the lease `connect` gives: asked with every protocol the agent can send
/// (`PUBLISH_PROTOCOLS`). A lease for another gateway, or from before the stream's credentials changed, is no use now.
/// Fails if the API refuses.
async fn publish_lease(
    studio: &Client,
    reach: &RelayReach,
    leases: &mut HashMap<String, PublishLease>,
    publisher: &AgentPublisher,
) -> anyhow::Result<PublishLease> {
    let AgentPublisher {
        exposure_id,
        gateway_id,
        credentials,
        connect,
        ..
    } = publisher;
    if leases
        .get(exposure_id)
        .is_some_and(|kept| kept.gateway_id != *gateway_id || kept.credentials != *credentials)
    {
        leases.remove(exposure_id);
    }
    leased(leases, reach, exposure_id, || async {
        let connection = ask_publish(studio, connect).await?;
        Ok(PublishLease {
            connection,
            gateway_id: gateway_id.clone(),
            credentials: credentials.clone(),
        })
    })
    .await
}

/// `connect`, at version 3 by the protocols the agent can send, where the API serves it; otherwise by MoQ, at version 2.
async fn ask_publish(studio: &Client, ask: &PublishConnect) -> anyhow::Result<Connection> {
    let connect = studio.organisations();
    let connect = connect.streams();
    let connect = connect.exposures();
    let connect = connect.connect();
    let version = match connect.version() {
        Ok(version) => version,
        Err(_) => {
            studio.handshake().await?;
            connect.version()?
        }
    };
    let (id, stream_id, exposure_id) = (
        ask.id.parse()?,
        ask.stream_id.parse()?,
        ask.exposure_id.parse()?,
    );
    match version {
        Some(3) => {
            let protocols = PUBLISH_PROTOCOLS
                .iter()
                .map(|protocol| protocol.as_str().parse())
                .collect::<Result<_, _>>()?;
            let params = ExposureConnectV3Params::new(
                id,
                stream_id,
                exposure_id,
                ExposureConnectV3Action::Publish,
                protocols,
            );
            Ok(connect.v3(params).await?.into())
        }
        Some(2) => {
            let protocol = Protocol::Moq.as_str().parse()?;
            let params = ExposureConnectV2Params::new(
                id,
                stream_id,
                exposure_id,
                ExposureConnectV2Action::Publish,
                protocol,
            );
            Ok(connect.v2(params).await?.into())
        }
        _ => anyhow::bail!(
            "The studio API serves organisations.streams.exposures.connect at no version this agent asks"
        ),
    }
}

/// The stats page format the agent reads: an SRT Live Server's.
const PAGE_FORMAT: &str = "srt-live-server";

/// The `relayTraffic` key's spec, of the `relays` section: the relays' stats to read, from `stats.connect`; each
/// exposure the agent covers by the path its broadcast is beneath on the relay, of those it publishes (`publishers`, the
/// `streams` spec's) and those it watches; each it watches, with where to read it from `connect`; and each it covers on
/// a relay that answers with a stats page, with the page, as the section gives it. Absent without a section, or with
/// nothing to read. With stats but no exposures, as when none's credentials could be had this time, the relays are
/// still followed: finalising would drop what is pending and the counters the next rates are measured from, for
/// exposures that are back with the next ask.
async fn relay_traffic_spec(
    relays: Option<&DeviceConfigurationRelays>,
    publishers: &[MoqPublisher],
    ctx: &Ctx,
    leases: &mut GatewayLeases,
) -> Option<RelayTrafficSpec> {
    keep_relay_leases(relays, leases);
    let relays = relays?;
    let mut sources = Vec::new();
    for ask in &relays.stats {
        // A gateway whose stats cannot be read is left out, and tried again next time: publishing goes on regardless.
        match stats_target(&ctx.studio, &ctx.reach, &mut leases.stats, ask).await {
            Ok(source) => sources.push(source),
            Err(error) => {
                let gateway_id = &ask.gateway_id;
                tracing::error!(%gateway_id, "The stats of the gateway are unavailable: {error:#}");
            }
        }
    }
    let mut watched = Vec::new();
    for exposure in &relays.watched {
        // One whose credentials cannot be had is left out, and tried again next time.
        let exposure_id = &exposure.exposure_id;
        match watch_target(
            &ctx.studio,
            &ctx.reach,
            &mut leases.watch,
            &exposure.connect,
        )
        .await
        {
            Ok((connect, token, broadcast)) => {
                watched.push(WatchedBroadcast {
                    exposure_id: exposure_id.clone(),
                    connect,
                    token,
                    broadcast,
                });
            }
            Err(error) => {
                tracing::error!(%exposure_id, "Watching the exposure on the relay is unavailable: {error:#}")
            }
        }
    }
    // A page in a format this agent does not read is left out: nothing is reported about its exposure.
    let pages: Vec<PolledPage> = relays
        .pages
        .iter()
        .filter(|page| page.format.to_string() == PAGE_FORMAT)
        .map(|page| PolledPage {
            exposure_id: page.exposure_id.clone(),
            url: page.url.clone(),
        })
        .collect();
    if sources.is_empty() && watched.is_empty() && pages.is_empty() {
        return None;
    }
    let covered = publishers
        .iter()
        .map(|publisher| (&publisher.exposure_id, &publisher.connect))
        .chain(
            watched
                .iter()
                .map(|watched| (&watched.exposure_id, &watched.connect)),
        );
    let exposures = covered.map(|(exposure_id, connect)| ExposurePath {
        exposure_id: exposure_id.clone(),
        prefix: format!("{}/", path_of(connect)),
    });
    Some(RelayTrafficSpec {
        sources,
        exposures: exposures.collect(),
        watched,
        pages,
    })
}

/// Forgets the stats and watch leases of what the `relays` section, if any, no longer names.
fn keep_relay_leases(relays: Option<&DeviceConfigurationRelays>, leases: &mut GatewayLeases) {
    let stats: Vec<String> = relays
        .iter()
        .flat_map(|relays| &relays.stats)
        .map(|ask| ask.gateway_id.clone())
        .collect();
    let watched: Vec<String> = relays
        .iter()
        .flat_map(|relays| &relays.watched)
        .map(|watched| watched.connect.exposure_id.clone())
        .collect();
    keep_leases(&mut leases.stats, &stats);
    keep_leases(&mut leases.watch, &watched);
}

/// The path a URL is dialled at, without its slashes: where a publisher's broadcast is on the relay. For a relay that
/// reads its token as the path, that is the token: such a relay publishes no stats, so nothing is matched against it.
fn path_of(url: &str) -> String {
    url::Url::parse(url)
        .map(|url| url.path().trim_matches('/').to_owned())
        .unwrap_or_default()
}

/// Where to read the exposure's catalog back through the relay: the relay URL to dial at its path, its read token
/// apart, and the broadcast under it, from the lease `connect` gives; fails if it refuses, or the exposure is not read
/// by MoQ.
async fn watch_target(
    studio: &Client,
    reach: &RelayReach,
    leases: &mut HashMap<String, Connection>,
    ask: &WatchConnect,
) -> anyhow::Result<(String, Option<String>, String)> {
    let connection = leased(leases, reach, &ask.exposure_id, || async {
        let connect = studio.organisations();
        let connect = connect.streams();
        let connect = connect.exposures();
        let connect = connect.connect();
        studio.handshake().await?;
        let action = ask.action.to_string().parse::<ExposureConnectV2Action>()?;
        let params = ExposureConnectV2Params::new(
            ask.id.parse()?,
            ask.stream_id.parse()?,
            ask.exposure_id.parse()?,
            action,
            ask.protocol.to_string().parse()?,
        );
        Ok(Connection::from(connect.v2(params).await?))
    })
    .await?;
    let Connection::Moq {
        relayed,
        dial,
        broadcast,
        ..
    } = connection
    else {
        anyhow::bail!("Exposure {} is not read by MoQ", ask.exposure_id);
    };
    // A delivery with made sizes is read from `moq transcode`'s broadcast beside its publisher's: the check is of the
    // publisher's, whose catalog names its report.
    let dialing = relay_dial(&reach.choose(&relayed), &dial)?;
    Ok((
        dialing.connect,
        dialing.token,
        source_broadcast(&broadcast).to_owned(),
    ))
}

/// Where to read the gateway's traffic stats: the relay URL to dial at the stats path, and its token apart, from the
/// lease `stats.connect` gives; fails if it refuses.
async fn stats_target(
    studio: &Client,
    reach: &RelayReach,
    leases: &mut HashMap<String, StatsLease>,
    ask: &StatsConnect,
) -> anyhow::Result<RelayStatsSource> {
    let lease = leased(leases, reach, &ask.gateway_id, || async {
        studio.handshake().await?;
        let gateway_id: StatConnectV2GatewayId = ask.gateway_id.parse()?;
        let params = StatConnectV2Params::new(ask.id.parse()?, gateway_id);
        let stat = studio
            .organisations()
            .gateways()
            .stats()
            .connect()
            .v2(params)
            .await?;
        Ok(StatsLease {
            relayed: Relayed {
                relay: stat.relay,
                fallbacks: stat.fallbacks,
            },
            dial: MoqDial {
                path: stat.path,
                token: stat.token,
                token_in_path: false,
            },
            expires_at: stat.expires_at,
        })
    })
    .await?;
    let dialing = relay_dial(&reach.choose(&lease.relayed), &lease.dial)?;
    Ok(RelayStatsSource {
        connect: dialing.connect,
        token: dialing.token,
    })
}
