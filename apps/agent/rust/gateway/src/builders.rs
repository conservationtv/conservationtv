//! The config MediaMTX serves, assembled by the common step (`ctv_mediamtx::config::common`) and the steps here from
//! the ports its servers listen on, the paths the spec names and those shows' previews are published to, the exposures
//! it publishes by MoQ or pushes by URL, who it admits and the certificate it serves TLS with.

use std::collections::BTreeSet;
use std::path::Path;

use conservationtv_studio_sdk::versions::device_configuration_get_v6::MediamtxAuth;
use ctv_agent_core::binaries::manifests::{
    MoqCliSockets, PublishedCameraSize, PublishedSizes, moq_publish_command,
};
use ctv_mediamtx::config::{
    AuthMethod, AuthPermission, Encryption, ForwardDest, MediamtxConfig, MediamtxControlPorts,
    PathConf, common,
};

use crate::listening::MediamtxReach;
use crate::origins::camera_host_of;
use crate::ports::MediamtxPorts;
use crate::sizes::camera_size_path;
use crate::spec::{
    MediamtxForward, MediamtxPath, MediamtxPreviewPath, MoqPublisher, PathSource, Sizes,
};
use crate::tls::TlsFiles;
use ctv_agent_core::moq_cli::{MoqSockets, SocketUse};

/// The exposures MediaMTX publishes, the moq CLI they run, installed (or the build the agent is given), and where each
/// finds the sockets the agent hosts for it.
pub struct MoqPublishing<'a> {
    pub moq: &'a Path,
    pub publishers: &'a [MoqPublisher],
    pub sockets: &'a MoqSockets,
}

/// What MediaMTX serves, who it admits, and where it listens.
pub struct Serving<'a> {
    pub ports: &'a MediamtxPorts,
    pub reach: &'a MediamtxReach,
    pub paths: &'a [MediamtxPath],
    /// The paths shows' outputs publish their previews to.
    pub previews: &'a [MediamtxPreviewPath],
    pub auth: Option<&'a MediamtxAuth>,
    /// Absent when it publishes nothing.
    pub publishing: Option<MoqPublishing<'a>>,
    /// The exposures it pushes to gateways by URL.
    pub forwards: &'a [MediamtxForward],
    /// The hook every pushed path runs while it is published, telling the agent so (pushed.rs), the same for as long
    /// as the agent runs; absent, they run none.
    pub available: Option<&'a str>,
    /// The certificate it serves TLS with (tls.rs); absent, it serves everything in the clear.
    pub tls: Option<&'a TlsFiles>,
    /// The cameras whose clocks are trusted now, by host: their paths pass on the camera's own capture times
    /// (`useAbsoluteTimestamp`). None, and every frame is stamped as it reaches MediaMTX.
    pub trusted_clocks: Option<&'a BTreeSet<String>>,
}

/// The config file's text. Fails if the config is unfit to serve, naming what made it so.
pub fn render_config(serving: &Serving<'_>) -> anyhow::Result<String> {
    let mut config = MediamtxConfig::default();
    common(
        &mut config,
        MediamtxControlPorts {
            api: serving.ports.api,
            metrics: serving.ports.metrics,
        },
    );
    server(serving.ports, &mut config);
    paths(serving, &mut config);
    publishers(serving, &mut config)?;
    forwards(serving, &mut config);
    auth(serving, &mut config);
    tls(serving, &mut config);
    ctv_mediamtx::render_yaml(&config)
}

/// Every server on its port, on every interface, as MediaMTX's own defaults are. RTSP's multicast, whose listeners are
/// opened as a reader asks, and WebRTC's ICE over TCP are off: no reader of a gateway uses them.
fn server(ports: &MediamtxPorts, config: &mut MediamtxConfig) {
    let any = |port: u16| Some(format!(":{port}"));
    config.rtsp_transports = Some(vec!["udp".to_owned(), "tcp".to_owned()]);
    config.webrtc_local_tcp_address = Some(String::new());
    config.rtsp_address = any(ports.rtsp);
    config.rtp_address = any(ports.rtp);
    config.rtcp_address = any(ports.rtcp);
    config.rtsps_address = any(ports.rtsps);
    config.srtp_address = any(ports.srtp);
    config.srtcp_address = any(ports.srtcp);
    config.rtmp_address = any(ports.rtmp);
    config.rtmps_address = any(ports.rtmps);
    config.hls_address = any(ports.hls);
    config.webrtc_address = any(ports.webrtc);
    config.webrtc_local_udp_address = any(ports.webrtc_udp);
    config.srt_address = any(ports.srt);
}

// Which clock a path's frames carry (MediaMTX's `useAbsoluteTimestamp`): by default, when each reached MediaMTX, one
// clock for every camera on the agent, late by each camera's own latency; for a camera whose clock is trusted, when the
// camera says it captured it, from its RTCP sender reports. MediaMTX's own RTSP server sends the same time on in its
// sender reports, so a path read from another of its paths takes it on too, and the publisher's `import rtsp` maps it
// into the broadcast's catalog clock (`sync.clock`). Set only when true, so the config of an untrusted camera's paths
// is as it always was.

/// Whether a path pulling `url` passes on its camera's capture times: only while that camera's clock is trusted.
fn absolute_timestamps(url: Option<&str>, trusted: Option<&BTreeSet<String>>) -> Option<bool> {
    let (url, trusted) = (url?, trusted?);
    let host = camera_host_of(url)?;
    trusted.contains(&host).then_some(true)
}

/// The URL the picture of one of `paths` is pulled from at the start of its chain: its own source's, or that of the
/// path it is read from, and so on. None for a pushed path, or one whose chain loops or leaves `paths`.
pub fn origin_url<'a>(paths: &'a [MediamtxPath], name: &str) -> Option<&'a str> {
    let mut seen = BTreeSet::new();
    let mut name = name;
    loop {
        let path = paths.iter().find(|candidate| candidate.name == name)?;
        if !seen.insert(name) {
            return None;
        }
        match path.source.as_ref()? {
            PathSource::Url(url) => return Some(url),
            PathSource::Path(from) => name = from,
        }
    }
}

/// Each path the spec names, and no other. A path with a `source` pulls it only while someone reads it, so a camera
/// streams nothing nobody watches. One without is pushed to, and tells the agent while it is published (`available`,
/// pushed.rs), whether or not it has a publisher now: the hook is the same for every pushed path and never changes, so
/// the path's config changes only with the path. With no paths and no auth, any path at all (`all_others`), for a
/// direct agent. Each show's preview has a path too, which its output pushes the program to.
fn paths(serving: &Serving<'_>, config: &mut MediamtxConfig) {
    if serving.paths.is_empty() && serving.auth.is_none() {
        config
            .paths
            .insert("all_others".to_owned(), PathConf::default());
    }
    for path in serving.paths {
        let conf = match &path.source {
            None => pushed_path(serving.available),
            Some(source) => PathConf {
                source: Some(source_url(source, &serving.reach.rtsp)),
                source_on_demand: Some(true),
                use_absolute_timestamp: absolute_timestamps(
                    origin_url(serving.paths, &path.name),
                    serving.trusted_clocks,
                ),
                ..PathConf::default()
            },
        };
        config.paths.insert(path.name.clone(), conf);
    }
    for preview in serving.previews {
        config
            .paths
            .insert(preview.name.clone(), PathConf::default());
    }
}

fn pushed_path(available: Option<&str>) -> PathConf {
    match available {
        None => PathConf::default(),
        Some(available) => PathConf {
            run_on_available: Some(available.to_owned()),
            run_on_available_restart: Some(true),
            ..PathConf::default()
        },
    }
}

/// Where MediaMTX pulls a path from: its URL, or another of its own paths, read from its own RTSP server as a reader on
/// the same machine, which needs no token.
fn source_url(source: &PathSource, rtsp: &str) -> String {
    match source {
        PathSource::Url(url) => url.clone(),
        PathSource::Path(path) => format!("{rtsp}/{path}"),
    }
}

/// The path an exposure's publisher reads, and nothing else reads: MediaMTX pulls `from`, the path the exposure is read
/// from, into it while the publisher reads it. So a read of it is the publisher's by its name alone (`published_from`),
/// however the publisher reads it and whatever else reads `from`, as a forward does, from loopback too.
pub fn publish_path(exposure_id: &str, from: &str) -> String {
    format!("_publish/{exposure_id}/{from}")
}

/// The path a publisher's own (`publish_path`) is pulled from; none for any other path.
pub fn published_from(path: &str) -> Option<&str> {
    let rest = path.strip_prefix("_publish/")?;
    let (exposure, from) = rest.split_once('/')?;
    (!exposure.is_empty() && !from.is_empty()).then_some(from)
}

/// The path MediaMTX forwards an exposure from: its name says whose it is, and nobody else reads it.
pub fn forward_path(exposure_id: &str) -> String {
    format!("_forward/{exposure_id}")
}

/// The sizes as the moq CLI is given them: each the camera makes by where it reads it, over RTSP. The sizes the camera
/// does not make (`transcoded`) are not the publisher's: they are `moq transcode`'s, a process of their own.
fn published_sizes(
    exposure_id: &str,
    sizes: Option<&Sizes>,
    reach: &MediamtxReach,
) -> Option<PublishedSizes> {
    let sizes = sizes.filter(|sizes| !sizes.camera.is_empty())?;
    let camera = sizes
        .camera
        .iter()
        .map(|size| PublishedCameraSize {
            width: size.width,
            height: size.height,
            bitrate: size.bitrate,
            url: format!(
                "{}/{}",
                reach.rtsp,
                camera_size_path(exposure_id, size.short_side)
            ),
        })
        .collect();
    Some(PublishedSizes { camera })
}

/// The sockets the agent hosts for an exposure's publisher (moq_cli::sockets), the same for as long as the agent runs.
pub fn publisher_sockets(sockets: &MoqSockets, exposure_id: &str) -> MoqCliSockets {
    MoqCliSockets {
        relays: sockets.path_of(SocketUse::Relays, exposure_id),
        status: sockets.path_of(SocketUse::Status, exposure_id),
        rendition_selection: None,
    }
}

/// The publisher of an exposure, without where it publishes (its sockets, in its environment): the moq CLI reading
/// its own path (`publish_path`), and the sizes the camera makes, over RTSP, from this MediaMTX as a reader on the same
/// machine, which needs no token.
pub fn publisher_args(publisher: &MoqPublisher, reach: &MediamtxReach) -> Vec<String> {
    let source = format!(
        "{}/{}",
        reach.rtsp,
        publish_path(&publisher.exposure_id, &publisher.path)
    );
    let sizes = published_sizes(&publisher.exposure_id, publisher.sizes.as_ref(), reach);
    ctv_agent_core::binaries::manifests::moq_publish_args(
        &publisher.broadcast,
        &source,
        sizes.as_ref(),
    )
}

/// The publisher as MediaMTX runs it (`runOnInit`), publishing to the relays the agent sends on its relays socket: the
/// command names the exposure's sockets alone, so it never changes with a renewal, or a relay moved to.
fn publisher_command(
    publisher: &MoqPublisher,
    publishing: &MoqPublishing<'_>,
    reach: &MediamtxReach,
) -> anyhow::Result<String> {
    let source = format!(
        "{}/{}",
        reach.rtsp,
        publish_path(&publisher.exposure_id, &publisher.path)
    );
    let sockets = publisher_sockets(publishing.sockets, &publisher.exposure_id);
    let sizes = published_sizes(&publisher.exposure_id, publisher.sizes.as_ref(), reach);
    moq_publish_command(
        publishing.moq,
        &sockets,
        &publisher.broadcast,
        &source,
        sizes.as_ref(),
    )
}

/// The publishers reading a pushed path (no source), which the agent runs itself (pushed.rs).
pub fn pushed_paths(paths: &[MediamtxPath]) -> BTreeSet<&str> {
    paths
        .iter()
        .filter(|path| path.source.is_none())
        .map(|path| path.name.as_str())
        .collect()
}

/// Each publisher, on a path of its own (`publish_path`) that pulls the path it publishes while the publisher reads it,
/// and runs it while MediaMTX runs, restarting it whenever it exits. One reading a pushed path is the agent's to run
/// instead, while the path is published (pushed.rs): its own path only pulls, and is a path apart from the pushed one,
/// so a publisher coming or going never changes the pushed path's config, which would have MediaMTX close the path and
/// make it again, cutting off its encoder. A renewed token changes no config at all: it reaches the publisher on its
/// relays socket. Each size the camera makes for an exposure has a path too, which its publisher reads while a reader
/// watches that size. Each passes on its camera's capture times while that camera's clock is trusted.
fn publishers(serving: &Serving<'_>, config: &mut MediamtxConfig) -> anyhow::Result<()> {
    let Some(publishing) = &serving.publishing else {
        return Ok(());
    };
    let reach = serving.reach;
    let pushed = pushed_paths(serving.paths);
    for publisher in publishing.publishers {
        for size in publisher.sizes.iter().flat_map(|sizes| &sizes.camera) {
            config.paths.insert(
                camera_size_path(&publisher.exposure_id, size.short_side),
                PathConf {
                    source: Some(size.url.clone()),
                    source_on_demand: Some(true),
                    use_absolute_timestamp: absolute_timestamps(
                        Some(&size.url),
                        serving.trusted_clocks,
                    ),
                    ..PathConf::default()
                },
            );
        }
        let mut pull = PathConf {
            source: Some(format!("{}/{}", reach.rtsp, publisher.path)),
            source_on_demand: Some(true),
            rtsp_transport: Some("tcp".to_owned()),
            use_absolute_timestamp: absolute_timestamps(
                origin_url(serving.paths, &publisher.path),
                serving.trusted_clocks,
            ),
            ..PathConf::default()
        };
        if !pushed.contains(publisher.path.as_str()) {
            pull.run_on_init = Some(publisher_command(publisher, publishing, reach)?);
            pull.run_on_init_restart = Some(true);
        }
        config
            .paths
            .insert(publish_path(&publisher.exposure_id, &publisher.path), pull);
    }
    Ok(())
}

/// Each forward, on a path of its own: pulling the exposure's path from this MediaMTX over RTSP, as a reader on the
/// same machine, which needs no token, always rather than on demand, and pushing what it gets, as it is, to the gateway
/// by MediaMTX's own `forward`. MediaMTX retries both by itself. Its own path, rather than a `forward` on the
/// exposure's, so a forward coming, going or given new credentials leaves the exposure's path, and its readers, as they
/// are: a pushed path's encoder is never cut off by one.
fn forwards(serving: &Serving<'_>, config: &mut MediamtxConfig) {
    for forward in serving.forwards {
        let dest = ForwardDest {
            dest: forward.dest.clone(),
            whip_bearer_token: forward.whip_bearer_token.clone(),
        };
        config.paths.insert(
            forward_path(&forward.exposure_id),
            PathConf {
                source: Some(format!("{}/{}", serving.reach.rtsp, forward.path)),
                source_on_demand: Some(false),
                rtsp_transport: Some("tcp".to_owned()),
                forward: Some(vec![dest]),
                ..PathConf::default()
            },
        );
    }
}

/// Readers and publishers admitted by the agent (auth.rs): those on this machine as they are, and the rest only by a
/// token for one action on one path, signed by the studio API as this agent, for this gateway. The control API and
/// metrics page listen on loopback for the agent alone, so they are never asked about.
fn auth(serving: &Serving<'_>, config: &mut MediamtxConfig) {
    if serving.auth.is_none() {
        return;
    }
    config.auth_method = Some(AuthMethod::Http);
    config.auth_http_address = Some(serving.reach.auth_callback.clone());
    config.auth_http_exclude = Some(vec![
        AuthPermission::any("api"),
        AuthPermission::any("metrics"),
        AuthPermission::any("pprof"),
    ]);
}

/// TLS with the gateway's certificate (tls.rs), for clients on the network, which reach MediaMTX by the certificate's
/// hostname. RTSP and RTMP keep their plain listeners beside the secure ones (`optional`): the publishers read their
/// paths over plain RTSP on loopback, and a client on the network may still use plain protocols by address. HLS and
/// WebRTC are HTTP servers with one listener each, which is made HTTPS: browsers only take them from a secure origin
/// anyway. The hostname is added to WebRTC's, so its ICE candidates name it beside the addresses.
fn tls(serving: &Serving<'_>, config: &mut MediamtxConfig) {
    let Some(tls) = serving.tls else { return };
    let certificate = Some(tls.certificate.to_string_lossy().into_owned());
    let key = Some(tls.key.to_string_lossy().into_owned());
    config.rtsp_encryption = Some(Encryption::Optional);
    config.rtsp_server_cert = certificate.clone();
    config.rtsp_server_key = key.clone();
    config.rtmp_encryption = Some(Encryption::Optional);
    config.rtmp_server_cert = certificate.clone();
    config.rtmp_server_key = key.clone();
    config.hls_encryption = Some(true);
    config.hls_server_cert = certificate.clone();
    config.hls_server_key = key.clone();
    config.webrtc_encryption = Some(true);
    config.webrtc_server_cert = certificate;
    config.webrtc_server_key = key;
    config.webrtc_additional_hosts = Some(vec![tls.hostname.clone()]);
}
