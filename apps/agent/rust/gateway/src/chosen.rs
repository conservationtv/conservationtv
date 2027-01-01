//! The gateway MediaMTX's ports, chosen before each start of it as ports.rs says: pinned ones as given, the rest as
//! last time if they are free, else MediaMTX's own, else any free, and remembered in the gateway's directory for the
//! next.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use ctv_mediamtx::ports::{ChooseOptions, PortMove, PortWanted, PortWish, choose_ports};
use tokio::io::{AsyncReadExt as _, AsyncSeekExt as _};

use crate::ports::{DEFAULT_MEDIAMTX_PORTS, MediamtxPortPins, MediamtxPorts, PORT_ROLES};

/// Where the ports chosen last time are kept.
const REMEMBERED_FILE: &str = "ports.json";

/// Who pins a port, as a failure to have it says.
const PINNED_BY: &str = "the connector's configuration (AGENT_MEDIAMTX_PORTS)";

/// How much of MediaMTX's log from a start on says whether it could listen: it binds everything as it starts.
const STARTING_LOG_BYTES: u64 = 64 * 1024;

/// The ports chosen, and the roles not on the port they wanted: last time's, or MediaMTX's own.
#[derive(Debug, Clone)]
pub struct ChosenPorts {
    pub ports: MediamtxPorts,
    pub moved: Vec<PortMove>,
}

/// The ports chosen last time, as far as they can still be read.
pub async fn remembered_ports(directory: &Path) -> MediamtxPortPins {
    let Ok(text) = tokio::fs::read_to_string(directory.join(REMEMBERED_FILE)).await else {
        return Default::default();
    };
    serde_json::from_str::<serde_json::Value>(&text)
        .ok()
        .and_then(|value| MediamtxPortPins::parse(&value).ok())
        .unwrap_or_default()
}

/// The ports to start MediaMTX on, with `pins` as given and none of `avoid` (those it could not bind last time) for
/// the rest, remembered for the next start. Fails if a pinned port is in use.
pub async fn choose_mediamtx_ports(
    directory: &Path,
    pins: &MediamtxPortPins,
    avoid: BTreeSet<u16>,
) -> anyhow::Result<ChosenPorts> {
    let remembered = remembered_ports(directory).await;
    let defaults = DEFAULT_MEDIAMTX_PORTS.as_pins();
    let wanted = PORT_ROLES
        .iter()
        .map(|(role, port_use)| {
            let mut preferred = Vec::new();
            for port in [remembered.get(role), defaults.get(role)]
                .into_iter()
                .flatten()
            {
                if !preferred.contains(&port) {
                    preferred.push(port);
                }
            }
            PortWanted {
                role: (*role).to_owned(),
                port_use: *port_use,
                wish: PortWish {
                    pinned: pins.get(role),
                    preferred,
                },
            }
        })
        .collect();
    let choice = choose_ports(
        wanted,
        ChooseOptions {
            avoid,
            pinned_by: Some(PINNED_BY.to_owned()),
        },
    )
    .await?;
    let port = |role: &str| choice.port(role);
    let chosen = MediamtxPorts {
        rtsp: port("rtsp")?,
        rtp: port("rtp")?,
        rtcp: port("rtp")? + 1,
        rtsps: port("rtsps")?,
        srtp: port("srtp")?,
        srtcp: port("srtp")? + 1,
        rtmp: port("rtmp")?,
        rtmps: port("rtmps")?,
        hls: port("hls")?,
        webrtc: port("webrtc")?,
        webrtc_udp: port("webrtcUdp")?,
        srt: port("srt")?,
        api: port("api")?,
        metrics: port("metrics")?,
        auth: port("auth")?,
    };
    if chosen.as_pins() != remembered {
        tokio::fs::create_dir_all(directory).await?;
        tokio::fs::write(
            directory.join(REMEMBERED_FILE),
            serde_json::to_string(&chosen)?,
        )
        .await?;
    }
    Ok(ChosenPorts {
        ports: chosen,
        moved: choice.moved,
    })
}

/// Where a log ends now: where what a process started next says begins.
pub async fn log_end(log: &Path) -> u64 {
    tokio::fs::metadata(log)
        .await
        .map(|metadata| metadata.len())
        .unwrap_or(0)
}

/// The port a line says MediaMTX could not listen on, and what it said: `listen tcp :8554: bind: address already in
/// use`, or Windows's wording of it after `bind:`.
fn bind_failure(line: &str) -> Option<(u16, String)> {
    let start = line.find("listen ")?;
    let said = &line[start..];
    let rest = &said["listen ".len()..];
    let rest = rest
        .strip_prefix("tcp")
        .or_else(|| rest.strip_prefix("udp"))?;
    let rest = rest
        .strip_prefix('4')
        .or_else(|| rest.strip_prefix('6'))
        .unwrap_or(rest);
    let rest = rest.strip_prefix(' ')?;
    let (address, after) = rest.split_once(": bind: ")?;
    if address.contains(char::is_whitespace) || after.is_empty() {
        return None;
    }
    let (_, port) = address.rsplit_once(':')?;
    Some((port.parse().ok()?, said.trim_end().to_owned()))
}

/// Each port MediaMTX said it could not listen on as it started, logging from `from` on, and what it said.
pub async fn bind_failures(log: &Path, from: u64) -> BTreeMap<u16, String> {
    let Ok(mut file) = tokio::fs::File::open(log).await else {
        return BTreeMap::new();
    };
    if file.seek(std::io::SeekFrom::Start(from)).await.is_err() {
        return BTreeMap::new();
    }
    let mut buffer = Vec::new();
    if file
        .take(STARTING_LOG_BYTES)
        .read_to_end(&mut buffer)
        .await
        .is_err()
    {
        return BTreeMap::new();
    }
    String::from_utf8_lossy(&buffer)
        .lines()
        .filter_map(bind_failure)
        .collect()
}
