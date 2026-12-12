//! Releases and checksums for the tools the agent runs. OBS runs separately on the host.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::time::Duration;

use conservationtv_schema::moq::{MOQ_CLI_VERSION, MOQ_WIRE};
use conservationtv_schema::protocols::{AGENT_SENDS, Protocol};
use serde::{Deserialize, Serialize};

use super::{Artifact, BinaryStore, Installed, Manifest, platform};
use crate::config::AgentConfig;
use crate::converge::Cancel;

/// What every release here checks its executable reports: its version, from `--version`.
pub const VERSION_ARGS: &[&str] = &["--version"];

fn artifact(url: String, checksum: &str, format: &str) -> Artifact {
    Artifact {
        url,
        checksum: checksum.to_owned(),
        format: format.to_owned(),
        path: None,
    }
}

// MediaMTX --------------------------------------------------------------------------------------------------------

/// The MediaMTX release every agent runs.
pub const MEDIAMTX_RELEASE: &str = "v1.21.2";

/// The protocols the agent publishes an exposure or a preview by, in its order of preference, as it asks `connect`
/// for where to: MoQ by the moq CLI, and the rest pushed by its MediaMTX's own `forward`.
pub const PUBLISH_PROTOCOLS: [Protocol; 4] = AGENT_SENDS;

/// MediaMTX's releases: a tarball per platform (a zip on Windows) with the executable at the top, beside a sample
/// config and the licence; `--version` reports the release's tag. The checksums are the release's
/// `checksums.sha256`.
pub fn mediamtx_manifest() -> Manifest {
    let release = |file: &str| {
        format!(
            "https://github.com/bluenviron/mediamtx/releases/download/{MEDIAMTX_RELEASE}/mediamtx_{MEDIAMTX_RELEASE}_{file}"
        )
    };
    let artifacts = BTreeMap::from([
        (
            "darwin-arm64".to_owned(),
            artifact(
                release("darwin_arm64.tar.gz"),
                "sha256:7d0d0c5c11527cbd10bde1c3d728864eb0334a9b653566cd73c0259750cbf093",
                "tar",
            ),
        ),
        (
            "darwin-x64".to_owned(),
            artifact(
                release("darwin_amd64.tar.gz"),
                "sha256:87a00062b6a588aa1158f875504a3b56c80d62e2611dc450b83d0534e1b49198",
                "tar",
            ),
        ),
        (
            "linux-x64".to_owned(),
            artifact(
                release("linux_amd64.tar.gz"),
                "sha256:121be6e00397e473a95d83c75f4fcd3819a6af3b0e1a50889cba43ab4fab6a27",
                "tar",
            ),
        ),
        (
            "linux-arm64".to_owned(),
            artifact(
                release("linux_arm64.tar.gz"),
                "sha256:180a235374a548d9133cdd5e20f5dbd8b01317be1c86e0d7e66df585dc42ed6f",
                "tar",
            ),
        ),
        (
            "win32-x64".to_owned(),
            artifact(
                release("windows_amd64.zip"),
                "sha256:a84224f5a490855684e62ba6fb71e80ea2a5e16aed61883bb58380290e93e467",
                "zip",
            ),
        ),
    ]);
    Manifest {
        name: "mediamtx".to_owned(),
        version: MEDIAMTX_RELEASE.to_owned(),
        artifacts,
    }
}

/// A command for MediaMTX to run (`runOnInit`, `runOnDemand`, and the like), from its program and arguments. MediaMTX
/// splits a command as a POSIX shell would, on every platform, so each is single-quoted: a path with a space in it
/// stays one argument. (mediamtx/command.ts; here because the moq CLI's publish command is one.)
pub fn mediamtx_command<S: AsRef<str>>(argv: &[S]) -> anyhow::Result<String> {
    let quoted: anyhow::Result<Vec<String>> = argv
        .iter()
        .map(|argument| {
            let argument = argument.as_ref();
            anyhow::ensure!(
                !argument.contains('\''),
                "Cannot quote {argument} for MediaMTX"
            );
            Ok(format!("'{argument}'"))
        })
        .collect();
    Ok(quoted?.join(" "))
}

// moq -------------------------------------------------------------------------------------------------------------

/// conservation.tv's build of the moq CLI (https://github.com/conservationtv/moq): upstream's at the platform's one
/// MoQ generation, with transcoding built in, and the sizes of one camera pulled over RTSP as one broadcast. Released
/// as a tarball per platform (a zip on Windows) with the executable at its top level; `--version` reports the version.
/// The agent runs it for every MoQ job. Every long-lived one holds the relays the agent sends it on its
/// `--relays-socket`, renewed in band, and says how each relay link is doing on its `--status-socket`: no relay URL or
/// token is ever on its command line. The checksums are the release's `SHA256SUMS`.
pub fn moq_manifest() -> Manifest {
    let release = |target: &str, extension: &str| {
        format!(
            "https://github.com/conservationtv/moq/releases/download/v{MOQ_CLI_VERSION}/moq-{target}.{extension}"
        )
    };
    let artifacts = BTreeMap::from([
        (
            "darwin-arm64".to_owned(),
            artifact(
                release("aarch64-apple-darwin", "tar.gz"),
                "sha256:8e641ccbfef941f417ba0aaa6c0a500618ff708c1f9064a9b6d9b543023b2e8c",
                "tar",
            ),
        ),
        (
            "linux-x64".to_owned(),
            artifact(
                release("x86_64-unknown-linux-gnu", "tar.gz"),
                "sha256:7f824a7e9ec030d640993515f6fd8bb83c51b03ed82cf3236983b0e06d3c06a9",
                "tar",
            ),
        ),
        (
            "linux-arm64".to_owned(),
            artifact(
                release("aarch64-unknown-linux-gnu", "tar.gz"),
                "sha256:9182d070e85f2f0453d6a0e9c52af9ec277c9000046ff6d3097d1733c39f68a1",
                "tar",
            ),
        ),
        (
            "win32-x64".to_owned(),
            artifact(
                release("x86_64-pc-windows-msvc", "zip"),
                "sha256:017391aee7a7f859e0d82cffbd13eae208ebb9873d7acb4e893b6ce0e09dc996",
                "zip",
            ),
        ),
    ]);
    Manifest {
        name: "moq".to_owned(),
        version: MOQ_CLI_VERSION.to_owned(),
        artifacts,
    }
}

/// The agent's binary store: `<directory>/binaries`, looking in the configured cache first.
pub fn binary_store(config: &AgentConfig) -> BinaryStore {
    BinaryStore::new(
        config.directory.join("binaries"),
        config.binary_cache.clone(),
    )
}

/// The moq CLI the agent runs: the build `config.moq` names (`AGENT_MOQ`) when given, else the release, installed
/// into `store` if it isn't yet.
pub async fn moq_path(
    store: &BinaryStore,
    config: &AgentConfig,
    cancel: Cancel,
) -> anyhow::Result<PathBuf> {
    if let Some(build) = &config.moq {
        return Ok(build.clone());
    }
    Ok(store
        .ensure(&moq_manifest(), VERSION_ARGS, cancel)
        .await?
        .path)
}

/// The release shared by the Rust drivers, desktop bundle and native renderer.
pub const VIGNETTE_NATIVE_VERSION: &str = "4.0.0";

/// Pin the complete distribution. Chromium helpers, frameworks and FFmpeg must stay beside the
/// executable in their original layout. Only an output using the native renderer needs this.
pub fn vignette_native_manifest() -> Manifest {
    let version = VIGNETTE_NATIVE_VERSION;
    let release =
        format!("https://github.com/changesbyjames/vignette/releases/download/v{version}");
    let platforms = [
        (
            "darwin-arm64",
            "aarch64-apple-darwin",
            "97582a9cc7549dd311ec3a3adfad3e5f0f68ba593db864af24cf959a372c1aff",
        ),
        (
            "darwin-x64",
            "x86_64-apple-darwin",
            "a2f55d55005dec770217cab99c30d73525c9972046fc829dd82c09a0681c95e4",
        ),
        (
            "linux-arm64",
            "aarch64-unknown-linux-gnu",
            "91cd6f8d16040a3f7e038237bfdcf0c240145c03afed442698f00a9c1e3df4d4",
        ),
        (
            "linux-x64",
            "x86_64-unknown-linux-gnu",
            "7c07b750e26daad1c917b0022ab0bd14ec6685509d475b818f60fe82fa611900",
        ),
        (
            "win32-x64",
            "x86_64-pc-windows-msvc",
            "bb9a6cb001916ac9d1035398e05e65d2a309b7e8e3e298384ced9f7d432ba7ba",
        ),
    ];
    let artifacts = platforms
        .into_iter()
        .map(|(platform, target, sha256)| {
            let directory = format!("vignette-native-{version}-{target}");
            let (suffix, format, executable) = match platform {
                "darwin-arm64" | "darwin-x64" => (
                    "tar.gz",
                    "tar",
                    "vignette-native.app/Contents/MacOS/vignette-native",
                ),
                "win32-x64" => ("zip", "zip", "vignette-native.exe"),
                _ => ("tar.gz", "tar", "vignette-native"),
            };
            let artifact = Artifact {
                url: format!("{release}/{directory}.{suffix}"),
                checksum: format!("sha256:{sha256}"),
                format: format.to_owned(),
                path: Some(format!("{directory}/{executable}")),
            };
            (platform.to_owned(), artifact)
        })
        .collect();
    Manifest {
        name: "vignette-native".to_owned(),
        version: version.to_owned(),
        artifacts,
    }
}

/// MediaMTX, installed into `store` if it isn't yet.
pub async fn mediamtx(store: &BinaryStore, cancel: Cancel) -> anyhow::Result<Installed> {
    store
        .ensure(&mediamtx_manifest(), VERSION_ARGS, cancel)
        .await
}

/// A size the camera encodes itself, pulled over RTSP from a path of this MediaMTX for as long as the publisher runs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PublishedCameraSize {
    pub width: u32,
    pub height: u32,
    pub bitrate: u32,
    /// Where it is read, `rtsp://…/<path>`.
    pub url: String,
}

/// A size `moq transcode` makes of an exposure's picture, beside it: its shorter side, and its bitrate.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PublishedTranscodedSize {
    pub short_side: u32,
    pub bitrate: u32,
}

/// The camera's other sizes an exposure's publisher puts beside its source's own picture.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PublishedSizes {
    pub camera: Vec<PublishedCameraSize>,
}

/// How long one dial of a relay may take, handshake included: every relay the agent dials is a round trip or two
/// away, and the CLI's default (30 s) leaves a restarted relay dialled again only ~31 s later.
pub const MOQ_CONNECT_TIMEOUT: &str = "5s";

/// The CLI's global flags restricting the wire versions it offers to the one every hop speaks.
pub fn moq_wire_args() -> Vec<String> {
    vec!["--connect-version".to_owned(), MOQ_WIRE.to_owned()]
}

/// The global flags of every long-lived moq CLI the agent runs: its wire version, and how long a dial may take.
pub fn moq_long_lived_args() -> Vec<String> {
    let mut args = moq_wire_args();
    args.extend([
        "--connect-timeout".to_owned(),
        MOQ_CONNECT_TIMEOUT.to_owned(),
    ]);
    args
}

/// Where a long-lived moq CLI finds the sockets the agent hosts for it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MoqCliSockets {
    /// The relays to hold, with their tokens (`--relays-socket`).
    pub relays: String,
    /// Where to say how its session is doing (`--status-socket`).
    pub status: String,
    /// The size an OBS input is drawn at, for `export rtmp` (`--rendition-selection-socket`).
    pub rendition_selection: Option<String>,
}

/// The sockets as a CLI the agent runs itself takes them, in its environment, with the host's secret: its flags' own
/// variables (`MOQ_RELAYS_SOCKET` and the like).
pub fn moq_sockets_env(sockets: &MoqCliSockets, secret: &str) -> Vec<(String, String)> {
    let mut env = vec![
        ("MOQ_SOCKET_SECRET".to_owned(), secret.to_owned()),
        ("MOQ_RELAYS_SOCKET".to_owned(), sockets.relays.clone()),
        ("MOQ_STATUS_SOCKET".to_owned(), sockets.status.clone()),
    ];
    if let Some(selection) = &sockets.rendition_selection {
        env.push((
            "MOQ_RENDITION_SELECTION_SOCKET".to_owned(),
            selection.clone(),
        ));
    }
    env
}

/// The moq CLI's arguments for pulling `source` over RTSP from a MediaMTX on the same machine, with the camera's
/// `sizes` beside it, and publishing them as `broadcast` at the relays its relays socket names. Its pictures are named
/// `video/<shorter side>p` and its sound `audio/source`, on the one clock the RTSP sessions share, and it reports on
/// itself (`--report`): a `stats.json` track the agent reads back through the relay.
pub fn moq_publish_args(
    broadcast: &str,
    source: &str,
    sizes: Option<&PublishedSizes>,
) -> Vec<String> {
    let mut args = moq_long_lived_args();
    args.extend(
        [
            "import",
            "--broadcast",
            broadcast,
            "--report",
            "rtsp",
            "--connect",
            source,
        ]
        .map(str::to_owned),
    );
    for size in sizes
        .map(|sizes| sizes.camera.as_slice())
        .unwrap_or_default()
    {
        args.push("--camera-size".to_owned());
        args.push(format!(
            "{}x{}@{}={}",
            size.width, size.height, size.bitrate, size.url
        ));
    }
    args
}

/// The moq CLI (`moq`, installed) publishing as [`moq_publish_args`] says, for MediaMTX to run directly
/// (`runOnInit`): the sockets' paths stay the same for as long as the agent runs, so the command never changes with a
/// renewal; their secret is in MediaMTX's environment, which the CLI inherits, never on the command line.
pub fn moq_publish_command(
    moq: &Path,
    sockets: &MoqCliSockets,
    broadcast: &str,
    source: &str,
    sizes: Option<&PublishedSizes>,
) -> anyhow::Result<String> {
    let mut argv = vec![
        moq.to_string_lossy().into_owned(),
        "--relays-socket".to_owned(),
        sockets.relays.clone(),
        "--status-socket".to_owned(),
        sockets.status.clone(),
    ];
    argv.extend(moq_publish_args(broadcast, source, sizes));
    mediamtx_command(&argv)
}

/// Where `export rtmp` counts each frame's delay from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum DelayFrom {
    /// Its arrival: the CLI's default.
    #[default]
    Arrival,
    /// Its capture, on the broadcast's own clock (`--delay-from capture`): inputs with one delay go out in step.
    Capture,
}

/// How an OBS input's `export rtmp` paces what it pushes into the program MediaMTX: each frame held back `delay`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MoqExportPacing {
    /// A duration as the CLI takes it: `800ms`. Never zero when counted from capture, which the CLI refuses.
    pub delay: String,
    pub delay_from: DelayFrom,
}

/// What `export rtmp --delay-from capture` warns of a broadcast it counts from arrival after all.
pub const MOQ_EXPORT_UNCLOCKED: &str = "the broadcast advertises no clock";

/// What `export rtmp` warns of each frame it drops for missing its release deadline (`--delay`).
pub const MOQ_EXPORT_LATE: &str = "frame missed its deadline; dropped";

/// The moq CLI's arguments for reading `broadcast` at the relays its relays socket names and pushing it over RTMP to
/// `target`, a MediaMTX path as `rtmp://host:port/<app>/<key>`, paced as `pacing` says.
pub fn moq_export_args(broadcast: &str, target: &str, pacing: &MoqExportPacing) -> Vec<String> {
    let mut args = moq_long_lived_args();
    args.extend(
        [
            "--broadcast",
            broadcast,
            "export",
            "rtmp",
            "--connect",
            target,
            "--delay",
            &pacing.delay,
        ]
        .map(str::to_owned),
    );
    if pacing.delay_from == DelayFrom::Capture {
        args.extend(["--delay-from".to_owned(), "capture".to_owned()]);
    }
    args
}

/// What `moq transcode` adds to the broadcast it reads, naming the one it publishes beside it.
pub const MOQ_TRANSCODE_SUFFIX: &str = "/transcode.hang";

/// The broadcast a reader told of `broadcast` finds its publisher's at: the one `moq transcode` reads, for one it
/// publishes; otherwise `broadcast` itself.
pub fn source_broadcast(broadcast: &str) -> &str {
    broadcast
        .strip_suffix(MOQ_TRANSCODE_SUFFIX)
        .unwrap_or(broadcast)
}

/// The moq CLI's arguments for making `sizes` of `broadcast` while they are watched, published beside it as
/// `<broadcast>/transcode.hang`: each size a `--rung` of its shorter side and bitrate.
pub fn moq_transcode_args(broadcast: &str, sizes: &[PublishedTranscodedSize]) -> Vec<String> {
    let mut args = moq_long_lived_args();
    args.extend([
        "--broadcast".to_owned(),
        broadcast.to_owned(),
        "transcode".to_owned(),
    ]);
    for size in sizes {
        args.extend([
            "--rung".to_owned(),
            format!("{}:{}", size.short_side, size.bitrate),
        ]);
    }
    args
}

// Variants --------------------------------------------------------------------------------------------------------

/// Every image seeds MediaMTX and the moq CLI. Publisher and heavy also carry the graphics
/// dependencies. The native renderer itself is installed on first use.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BinaryVariant {
    /// A gateway's.
    Lite,
    /// A show output's.
    Publisher,
    /// Full image, including native output dependencies.
    Heavy,
}

impl BinaryVariant {
    pub fn parse(name: &str) -> Option<Self> {
        match name {
            "lite" => Some(Self::Lite),
            "publisher" => Some(Self::Publisher),
            "heavy" => Some(Self::Heavy),
            _ => None,
        }
    }

    /// The releases it carries.
    pub fn manifests(self) -> Vec<Manifest> {
        vec![mediamtx_manifest(), moq_manifest()]
    }
}

/// What seeding a cache did: each binary as `name version`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct Seeded {
    pub installed: Vec<String>,
    /// Those with no release for this platform.
    pub skipped: Vec<String>,
}

/// Installs `variant`'s binaries for this platform into `directory`, for the agent to use as its binary cache.
pub async fn seed_binary_cache(
    directory: &Path,
    variant: BinaryVariant,
    cancel: Cancel,
) -> anyhow::Result<Seeded> {
    let store = BinaryStore::new(directory, None);
    let mut seeded = Seeded::default();
    for manifest in variant.manifests() {
        let label = format!("{} {}", manifest.name, manifest.version);
        if !manifest.artifacts.contains_key(&platform()) {
            seeded.skipped.push(label);
            continue;
        }
        store
            .install(&manifest, VERSION_ARGS, cancel.clone())
            .await?;
        seeded.installed.push(label);
    }
    Ok(seeded)
}

// Encoder ---------------------------------------------------------------------------------------------------------

/// Which H.264 encoder the moq CLI makes sizes with on this machine (`moq transcode`), as `moq encoder` says.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EncoderReport {
    /// moq-video's name for it, such as `videotoolbox`, `vaapi` or `openh264`; null when none opens.
    pub encoder: Option<String>,
    /// False for openh264, in software, which costs about a core per size watched.
    pub hardware: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// How long asking the moq CLI for its encoder may take: it opens one, at a small size, and closes it.
const ENCODER_PROBE_TIMEOUT: Duration = Duration::from_secs(10);

/// Which encoder each moq CLI the agent runs makes sizes with, asked once of each: what the agent tells its operators
/// (`status.get`) when sizes it makes are encoded in software.
#[derive(Default)]
pub struct EncoderProbe {
    asked: tokio::sync::Mutex<HashMap<PathBuf, EncoderReport>>,
    latest: parking_lot::Mutex<Option<EncoderReport>>,
}

impl EncoderProbe {
    pub fn new() -> Self {
        Self::default()
    }

    /// What the install the agent runs now said, once it has: none before.
    pub fn current(&self) -> Option<EncoderReport> {
        self.latest.lock().clone()
    }

    /// Asks `moq` which encoder it has, once; a failure to ask is logged, and asked again next time.
    pub async fn probe(&self, moq: &Path) -> Option<EncoderReport> {
        let mut asked = self.asked.lock().await;
        if let Some(report) = asked.get(moq) {
            return Some(report.clone());
        }
        match ask_encoder(moq).await {
            Ok(report) => {
                if !report.hardware {
                    tracing::warn!(encoder = ?report.encoder, "Sizes made here are encoded in software");
                }
                *self.latest.lock() = Some(report.clone());
                asked.insert(moq.to_owned(), report.clone());
                Some(report)
            }
            Err(error) => {
                tracing::warn!(error = %format!("{error:#}"), "The moq CLI could not say which encoder it has");
                None
            }
        }
    }
}

async fn ask_encoder(moq: &Path) -> anyhow::Result<EncoderReport> {
    let run = tokio::process::Command::new(moq)
        .arg("encoder")
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true)
        .output();
    let output = tokio::time::timeout(ENCODER_PROBE_TIMEOUT, run)
        .await
        .map_err(|_| anyhow::anyhow!("no answer in time"))??;
    anyhow::ensure!(
        output.status.success(),
        "moq encoder failed: {}",
        output.status
    );
    Ok(serde_json::from_slice(&output.stdout)?)
}
