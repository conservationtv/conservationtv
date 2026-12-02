//! `ctv-stream`: the `ctv-stream` source kind (packages/shows) for vignette's runtimes, as a process plugin. A source
//! plays its stream from the agent's program MediaMTX, at `CTV_INPUT_URL` with `{streamId}` in place of the stream
//! (`rtmp://127.0.0.1:<port>/inputs/{streamId}`), where the agent relays any stream something reads
//! (apps/agent/core/src/output/obs/inputs.ts). Which delivery is read behind that path is the relay's to ask the studio
//! API, so the input never changes when the delivery does; a source moved to another stream is another path, so it has
//! no update: the runtime makes it afresh.
//!
//! One executable for both runtimes, which say which started it in `VIGNETTE_PLUGIN_TARGET`:
//!
//! - **OBS** (`obs`): a stock media source reading the path with as little delay as it can: no buffering of its own,
//!   FFmpeg asked for none either (`rtmp_buffer`, in milliseconds), the streams decided from the first packets rather
//!   than probed for seconds, decoded in hardware where it can be, reconnecting quickly, as it must whenever its relay
//!   restarts. It carries the stream's sound, so the runtime converges the source's audio channel on it, and mutes it
//!   for a source without one.
//! - **native** (`native`): the runtime's `live` input on the same path, which it reconnects as it ends; without a
//!   picture (`video: false`), only its sound.

use std::sync::Arc;

use serde::Deserialize;
use serde_json::json;
use vignette_native_process::plugin as native;
use vignette_obs::plugin::{ObsHandle, ObsInput, ObsSourcePlugin, PluginContext, PluginError};
use vignette_target::BoxFuture;
use vignette_target::stream::Source;

/// The kind, as the show defines it.
const KIND: &str = "ctv-stream";

/// FFmpeg's options for OBS's media source, as OBS passes them on (`ffmpeg_options`).
const FFMPEG_OPTIONS: &str = "rtmp_buffer=100 probesize=32768 analyzeduration=0";

/// What the plugin reads of a source's props.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Props {
    stream_id: String,
    #[serde(default = "yes")]
    video: bool,
}

fn yes() -> bool {
    true
}

/// The source's stream on the program MediaMTX.
fn input_url(source: &Source) -> Result<(String, bool), String> {
    let props: Props = serde_json::from_value(serde_json::Value::Object(source.props.clone()))
        .map_err(|error| format!("invalid ctv-stream props: {error}"))?;
    let template = std::env::var("CTV_INPUT_URL")
        .ok()
        .filter(|template| template.contains("{streamId}"))
        .ok_or("CTV_INPUT_URL, with {streamId} in it, is not set: the agent sets it for the runtime")?;
    Ok((template.replace("{streamId}", &props.stream_id), props.video))
}

/// OBS's side: a media source.
struct Obs;

struct ObsStream(ObsInput);

impl ObsHandle for ObsStream {
    fn input(&self) -> ObsInput {
        self.0.clone()
    }
}

impl ObsSourcePlugin for Obs {
    fn kind(&self) -> &str {
        KIND
    }

    fn create(&self, source: Source, _context: PluginContext) -> BoxFuture<'_, Result<Box<dyn ObsHandle>, PluginError>> {
        Box::pin(async move {
            let (url, _) = input_url(&source).map_err(PluginError::new)?;
            let settings = json!({
                "input": url,
                "is_local_file": false,
                "buffering_mb": 0,
                "ffmpeg_options": FFMPEG_OPTIONS,
                "hw_decode": true,
                "reconnect_delay_sec": 1,
                "restart_on_activate": false,
                "close_when_inactive": false,
            });
            let settings = settings.as_object().cloned().unwrap_or_default();
            Ok(Box::new(ObsStream(ObsInput { kind: "ffmpeg_source".into(), settings, audio: true })) as Box<dyn ObsHandle>)
        })
    }
}

/// The native runtime's side: a `live` input.
struct Native;

struct NativeStream(native::NativeInput);

impl native::NativeHandle for NativeStream {
    fn input(&self) -> native::NativeInput {
        self.0.clone()
    }
}

impl native::NativeSourcePlugin for Native {
    fn kind(&self) -> &str {
        KIND
    }

    fn create(
        &self,
        source: Source,
        _context: native::PluginContext,
    ) -> BoxFuture<'_, Result<Box<dyn native::NativeHandle>, native::PluginError>> {
        Box::pin(async move {
            let (url, video) = input_url(&source).map_err(native::PluginError::new)?;
            Ok(Box::new(NativeStream(native::NativeInput::live(url, video))) as Box<dyn native::NativeHandle>)
        })
    }
}

#[tokio::main]
async fn main() {
    match native::target().as_deref() {
        Some("native") => native::serve(vec![Arc::new(Native)]).await,
        _ => vignette_obs::process_plugin::serve(vec![Arc::new(Obs)]).await,
    }
}
