//! The `ctv-stream` source kind (packages/shows) in vignette's native runtime: a process plugin
//! (`vignette_native_process::plugin`), which is the agent's own executable. The runtime starts a plugin as
//! `<executable>` alone (`--source <executable>`), with `VIGNETTE_PLUGIN_TARGET=native` and the runtime's environment,
//! so the executable acts as the plugin when that environment says so ([`requested`]), or when started as
//! `<agent> native-source`.
//!
//! Each source plays the program MediaMTX's `inputs/<stream>` live, the path the `obs` key relays the stream to while
//! something reads it (crate::inputs), as OBS's `ctv-stream` input does: by [`INPUTS_ENV`], the inputs' template
//! (`rtmp://127.0.0.1:<port>/inputs/{streamId}`), which the runtime's environment carries. Layout changes keep the player.
//! Changing streams or switching between sound-only and video playback needs a new player.
//!
//! A `live` input with video is ready once the runtime has drawn its first frame, which is when a slot's
//! `<Pending hold>` (packages/shows) lets the picture it replaced go, as with OBS's media source. It plays the
//! stream's sound too.

use std::process::ExitCode;
use std::sync::Arc;

use conservationtv_schema::types::CtvStreamProps;
use vignette_native_process::plugin::{
    NativeHandle, NativeInput, NativeSourcePlugin, PluginContext, PluginError, serve,
};
use vignette_target::BoxFuture;
use vignette_target::kernel::Updated;
use vignette_target::stream::Source;

use crate::show::ctv_stream::CTV_STREAM;

/// The subcommand that runs the plugin.
pub const COMMAND: &str = "native-source";
/// The environment variable carrying the inputs' template, with `{streamId}` in place of the stream.
pub const INPUTS_ENV: &str = "CTV_AGENT_NATIVE_INPUTS";
/// What the template has in place of the stream.
const STREAM_PLACEHOLDER: &str = "{streamId}";

/// Whether this process was started as the plugin: as `<agent> native-source`, or by the native runtime, whose
/// environment names the inputs.
pub fn requested(arguments: &[String]) -> bool {
    if arguments.get(1).map(String::as_str) == Some(COMMAND) {
        return true;
    }
    vignette_native_process::plugin::target().as_deref() == Some("native")
        && std::env::var_os(INPUTS_ENV).is_some_and(|inputs| !inputs.is_empty())
}

/// Serves the plugin on stdio until the runtime lets it go.
pub fn run() -> ExitCode {
    let Some(inputs) = std::env::var(INPUTS_ENV)
        .ok()
        .filter(|inputs| inputs.contains(STREAM_PLACEHOLDER))
    else {
        eprintln!("ctv-stream: {INPUTS_ENV} must name the inputs' template");
        return ExitCode::FAILURE;
    };
    let runtime = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("ctv-stream: {error}");
            return ExitCode::FAILURE;
        }
    };
    runtime.block_on(serve(vec![Arc::new(CtvStreamSource { inputs })]));
    ExitCode::SUCCESS
}

/// Plays `ctv-stream` sources from the program MediaMTX's inputs.
struct CtvStreamSource {
    inputs: String,
}

impl NativeSourcePlugin for CtvStreamSource {
    fn kind(&self) -> &str {
        CTV_STREAM
    }

    fn create(
        &self,
        source: Source,
        _context: PluginContext,
    ) -> BoxFuture<'_, Result<Box<dyn NativeHandle>, PluginError>> {
        Box::pin(async move {
            let props = parse(source)?;
            let url = self
                .inputs
                .replace(STREAM_PLACEHOLDER, &props.stream_id.to_string());
            Ok(Box::new(RelayInput {
                url,
                stream: props.stream_id,
                video: props.video,
            }) as Box<dyn NativeHandle>)
        })
    }
}

fn parse(source: Source) -> Result<CtvStreamProps, PluginError> {
    serde_json::from_value(serde_json::Value::Object(source.props)).map_err(|error| {
        PluginError::new(format!("Source '{}' has invalid props: {error}", source.id))
    })
}

/// A source playing its input's path live, reopened whenever it ends: as its relay or MediaMTX restarts.
struct RelayInput {
    url: String,
    stream: uuid::Uuid,
    video: bool,
}

impl NativeHandle for RelayInput {
    fn input(&self) -> NativeInput {
        NativeInput::live(self.url.clone(), self.video)
    }

    fn update(&mut self, source: Source) -> BoxFuture<'_, Result<Updated, PluginError>> {
        Box::pin(async move {
            let props = parse(source)?;
            let unchanged = props.stream_id == self.stream && props.video == self.video;
            Ok(if unchanged {
                Updated::Applied
            } else {
                Updated::Recreate
            })
        })
    }
}
