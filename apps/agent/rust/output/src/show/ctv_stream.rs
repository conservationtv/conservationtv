//! The `ctv-stream` source kind (packages/shows) in OBS: a stock media source reading the stream from the program
//! MediaMTX, at `inputs/<stream>`, the path the `obs` key relays it to while something reads it (crate::inputs), as
//! anything driving OBS from outside reads one. Which delivery is read behind that path is the relay's to ask the
//! studio API; the input never changes when the delivery does. A source moved to another stream is another path, so it
//! has no `update`: vignette makes it afresh.
//!
//! It declares no readiness: an `ffmpeg_source` is ready by vignette's default once OBS has decoded its first frame,
//! which is when a slot's `<Pending hold>` (packages/shows) lets the picture it replaced go.
//!
//! The input carries the stream's sound (`audio: true`), so vignette's OBS target converges the source's audio channel
//! on it (volume, mute, sync offset), and mutes it when the source has none.

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

use conservationtv_schema::types::CtvStreamProps;
use serde_json::{Value, json};
use vignette_obs::json::JsonObject;
use vignette_obs::plugin::props;
use vignette_obs::{BoxFuture, ObsHandle, ObsInput, ObsSourcePlugin, PluginContext, PluginError};
use vignette_target::stream::{Item, Snapshot, Source};

use crate::inputs::InputRelays;
use crate::inputs::drawn_sizes::{DrawnSize, PictureSize};

/// The source kind.
pub const CTV_STREAM: &str = "ctv-stream";

/// FFmpeg's options for opening the relay, as OBS passes them on (`ffmpeg_options`): ask the relay to buffer as
/// little as it can (`rtmp_buffer`, in milliseconds), and decide the streams from the first packets rather than
/// probing for seconds. With `buffering_mb` 0, OBS also opens it with FFmpeg's `nobuffer` flag and keeps no network
/// buffer of its own.
const FFMPEG_OPTIONS: &str = "rtmp_buffer=100 probesize=32768 analyzeduration=0";

/// Plays `ctv-stream` sources in vignette's OBS target, from the `obs` key's relays.
pub struct CtvStreamPlugin {
    inputs: Arc<InputRelays>,
}

impl CtvStreamPlugin {
    pub fn new(inputs: Arc<InputRelays>) -> Self {
        Self { inputs }
    }
}

impl ObsSourcePlugin for CtvStreamPlugin {
    fn kind(&self) -> &str {
        CTV_STREAM
    }

    fn create(
        &self,
        source: Source,
        _context: PluginContext,
    ) -> BoxFuture<'_, Result<Box<dyn ObsHandle>, PluginError>> {
        Box::pin(async move {
            let stream: CtvStreamProps = props(&source)?;
            let url = self.inputs.url(&stream.stream_id.to_string());
            Ok(Box::new(RelayInput { url }) as Box<dyn ObsHandle>)
        })
    }
}

/// A media source playing the input's path with as little delay as it can: no buffering of its own, FFmpeg asked for
/// none either, decoded in hardware where it can be. It reconnects quickly, as it must whenever its relay restarts,
/// and whenever MediaMTX restarts.
struct RelayInput {
    url: String,
}

impl ObsHandle for RelayInput {
    fn input(&self) -> ObsInput {
        let settings = json!({
            "input": self.url,
            "is_local_file": false,
            "buffering_mb": 0,
            "ffmpeg_options": FFMPEG_OPTIONS,
            "hw_decode": true,
            "reconnect_delay_sec": 1,
            "restart_on_activate": false,
            "close_when_inactive": false,
        });
        let settings: JsonObject = match settings {
            Value::Object(settings) => settings,
            _ => JsonObject::new(),
        };
        ObsInput {
            kind: "ffmpeg_source".to_owned(),
            settings,
            audio: true,
        }
    }
}

/// How big the show draws each stream it places, by the stream's id, for its relay to send the rendition that suits:
/// the largest any of its pictures is drawn in the scene on programme, in canvas pixels, the whole picture as fitted,
/// so a cropped picture counts at the size its whole would be. A stream placed but not drawn there (in another scene
/// only, hidden, or placed for its sound) is drawn at no size, and gets the smallest rendition; it is switched up at
/// its next keyframe once its scene goes on programme.
pub fn drawn_sizes_of(snapshot: &Snapshot, programme: Option<&str>) -> BTreeMap<String, DrawnSize> {
    let mut streams: HashMap<&str, String> = HashMap::new();
    let mut sizes: BTreeMap<String, PictureSize> = BTreeMap::new();
    for source in &snapshot.sources {
        let Some(stream_id) = stream_of(source) else {
            continue;
        };
        streams.insert(source.id.as_str(), stream_id.clone());
        sizes.insert(
            stream_id,
            PictureSize {
                width: 0.0,
                height: 0.0,
            },
        );
    }
    let sources: HashMap<&str, &Source> = snapshot
        .sources
        .iter()
        .map(|source| (source.id.as_str(), source))
        .collect();
    let scene = snapshot
        .scenes
        .iter()
        .find(|candidate| Some(candidate.id.as_str()) == programme);
    for item in scene
        .map(|scene| scene.items.as_slice())
        .unwrap_or_default()
    {
        let (Some(stream_id), Some(source)) = (
            streams.get(item.source_id.as_str()),
            sources.get(item.source_id.as_str()),
        ) else {
            continue;
        };
        if !drawn(item) {
            continue;
        }
        let size = drawn_size_of(item, source);
        let entry = sizes.entry(stream_id.clone()).or_insert(PictureSize {
            width: 0.0,
            height: 0.0,
        });
        entry.width = entry.width.max(size.width);
        entry.height = entry.height.max(size.height);
    }
    sizes
        .into_iter()
        .map(|(stream, size)| (stream, Some(size)))
        .collect()
}

/// Whether an item is seen at all.
fn drawn(item: &Item) -> bool {
    item.visible && item.opacity > 0.0
}

/// The stream a `ctv-stream` source plays, or `None` for any other source.
fn stream_of(source: &Source) -> Option<String> {
    if source.kind.as_str() != CTV_STREAM {
        return None;
    }
    let stream = source.props.get("streamId")?.as_str()?;
    Some(stream.to_owned())
}

/// The size the item draws its source's whole picture at: its destination, scaled back up past any crop.
fn drawn_size_of(item: &Item, source: &Source) -> PictureSize {
    let destination = &item.placement.destination;
    let crop = &item.placement.source_crop;
    let shown_width = source.size.width - crop.left - crop.right;
    let shown_height = source.size.height - crop.top - crop.bottom;
    if shown_width <= 0.0 || shown_height <= 0.0 {
        return PictureSize {
            width: 0.0,
            height: 0.0,
        };
    }
    PictureSize {
        width: destination.width * source.size.width / shown_width,
        height: destination.height * source.size.height / shown_height,
    }
}
