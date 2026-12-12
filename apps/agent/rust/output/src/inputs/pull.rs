//! A stream a MediaMTX gateway delivers, pulled into the program MediaMTX by a MediaMTX of the relay's own: the agent's
//! pinned binary, with a config of its own in the relay's folder, and every server of its off, so it listens on
//! nothing. Its one path pulls the gateway's RTSP(S) or RTMP(S) URL, or a hosted relay's SRT one, and forwards what it
//! gets, as it is, to the stream's input path of the program MediaMTX (`inputs/<stream>`), as OBS reads it:
//!
//! ```text
//!   gateway ──rtsp(s)/rtmp(s), ?jwt=──▶ MediaMTX (the relay's) ──forward, rtmp──▶ program MediaMTX inputs/<stream>
//! ```
//!
//! The program MediaMTX's config never changes for it: the relay publishes into the input pattern like `moq export`
//! does. The URL, token and all, is given in the environment ([`PULL_SOURCE_VARIABLE`]), never in the config file or
//! the command line, and MediaMTX logs a source by its kind alone, so the token is in no file and no log. A gateway
//! asks for the token only as a reader connects, so a pull keeps reading past its token's expiry; MediaMTX retries a
//! source that drops by itself, every few seconds, with the URL it started with, which works until the token expires.

use ctv_mediamtx::config::ForwardDest;
use ctv_mediamtx::{MediamtxConfig, PathConf, render_yaml};

/// The pull's one path. MediaMTX reads a path's settings from the environment by its name, upper case.
const PULL_PATH: &str = "pull";

/// Where the pull's source URL is given: MediaMTX's setting for its one path's `source`.
pub const PULL_SOURCE_VARIABLE: &str = "MTX_PATHS_PULL_SOURCE";

/// The pull's config file's text, forwarding to `destination`: nothing listening, no control API or metrics page, only
/// the path, pulling over TCP (RTSP's interleaved transport, which a gateway across a router or on the internet always
/// passes).
pub fn pull_yaml(destination: &str) -> anyhow::Result<String> {
    let mut config = MediamtxConfig {
        log_level: Some("info".to_owned()),
        log_destinations: Some(vec!["stdout".to_owned()]),
        write_queue_size: Some(4096),
        api: Some(false),
        metrics: Some(false),
        pprof: Some(false),
        playback: Some(false),
        rtsp: Some(false),
        rtmp: Some(false),
        hls: Some(false),
        webrtc: Some(false),
        srt: Some(false),
        moq: Some(false),
        ..MediamtxConfig::default()
    };
    config.paths.insert(
        PULL_PATH.to_owned(),
        PathConf {
            rtsp_transport: Some("tcp".to_owned()),
            forward: Some(vec![ForwardDest {
                dest: destination.to_owned(),
                whip_bearer_token: None,
            }]),
            ..PathConf::default()
        },
    );
    render_yaml(&config)
}
