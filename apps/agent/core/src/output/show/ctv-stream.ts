import type { CtvStream } from '@conservationtv/shows/ctv-stream';
import type { Item, Snapshot, Source } from '@strangecyan/vignette';
import type { ObsInput, ObsSourcePlugin } from '@strangecyan/vignette/obs';
import { z } from 'zod';
import type { DrawnSize, PictureSize } from '../obs/drawn-sizes.ts';
import type { InputRelays } from '../obs/inputs.ts';

// The `ctv-stream` source kind (packages/shows) in OBS: a stock media source reading the stream from the program
// MediaMTX, at `inputs/<stream>`, the path the `obs` runtime relays it to while something reads it (../obs/inputs.ts),
// as anything driving OBS from outside reads one. Which delivery is read behind that path is the relay's to ask the
// studio API (`organisations.streams.connect`), which admits the read for what the show places
// (apps/studio/api/src/gateways/connect.ts); the input never changes when the delivery does. A source moved to
// another stream is another path, so it has no `update`: vignette makes it afresh.
//
// It declares no readiness: an `ffmpeg_source` is ready by vignette's default once OBS has decoded its first frame,
// which is when a slot's `<Pending hold>` (packages/shows) lets the picture it replaced go.
//
// The input carries the stream's sound (`audio: true`), so vignette's OBS target converges the source's audio channel
// on it (volume, mute, sync offset), and mutes it when the source has none (`audio={false}`). A stream placed only for
// its sound (a source without a picture) needs nothing different here: vignette places a pictureless source's input
// as an enabled 1×1 item outside the canvas, which OBS still mixes while its scene is on programme.

/**
 * FFmpeg's options for opening the relay, as OBS passes them on (`ffmpeg_options`): ask the relay to buffer as little
 * as it can (`rtmp_buffer`, in milliseconds), and decide the streams from the first packets rather than probing for
 * seconds. Checked against `moq export rtmp`, and against MediaMTX forwarding an RTSP or an RTMP pull (../obs/pull.ts):
 * H.264 and AAC are still both found. With `buffering_mb` 0, OBS also opens it with FFmpeg's `nobuffer` flag and keeps
 * no network buffer of its own.
 */
const FFMPEG_OPTIONS = 'rtmp_buffer=100 probesize=32768 analyzeduration=0';

/** Plays `ctv-stream` sources in vignette's OBS target, from the `obs` runtime's relays. */
export function ctvStreamObs(inputs: InputRelays): ObsSourcePlugin<typeof CtvStream> {
  return {
    kind: 'ctv-stream',
    create(source) {
      const url = inputs.url(source.props.streamId);
      return { input: relayInput(url) };
    }
  };
}

/**
 * A media source playing the input's path with as little delay as it can: no buffering of its own, FFmpeg asked for
 * none either, decoded in hardware where it can be. It reconnects quickly, as it must whenever its relay restarts on
 * renewing its session, and whenever MediaMTX restarts.
 */
function relayInput(url: string): ObsInput {
  return {
    kind: 'ffmpeg_source',
    settings: {
      input: url,
      is_local_file: false,
      buffering_mb: 0,
      ffmpeg_options: FFMPEG_OPTIONS,
      hw_decode: true,
      reconnect_delay_sec: 1,
      restart_on_activate: false,
      close_when_inactive: false
    },
    audio: true
  };
}

/** What the size of a stream's picture needs of a `ctv-stream` source's props: which stream it is. */
const StreamPropsSchema = z.object({ streamId: z.string() });
type StreamProps = z.output<typeof StreamPropsSchema>;

/**
 * How big the show draws each stream it places, by the stream's id, for its relay to send the rendition that suits
 * (../obs/drawn-sizes.ts): the largest any of its pictures is drawn in the scene on programme, in canvas pixels, the
 * whole picture as fitted, so a cropped picture counts at the size its whole would be. A stream placed but not drawn
 * there (in another scene only, hidden, or placed for its sound) is drawn at no size, and gets the smallest rendition;
 * it is switched up at its next keyframe once its scene goes on programme.
 */
export function drawnSizesOf(snapshot: Snapshot, programme: string | undefined): Map<string, DrawnSize> {
  const streams = new Map<string, string>();
  const sizes = new Map<string, PictureSize>();
  for (const source of snapshot.sources) {
    const streamId = streamOf(source);
    if (streamId === undefined) continue;
    streams.set(source.id, streamId);
    sizes.set(streamId, { width: 0, height: 0 });
  }
  const sources = new Map(snapshot.sources.map(source => [source.id, source]));
  const scene = snapshot.scenes.find(candidate => candidate.id === programme);
  for (const item of scene?.items ?? []) {
    const streamId = streams.get(item.sourceId);
    const source = sources.get(item.sourceId);
    if (streamId === undefined || source === undefined || !drawn(item)) continue;
    sizes.set(streamId, larger(sizes.get(streamId), drawnSizeOf(item, source)));
  }
  return sizes;
}

/** Whether an item is seen at all. */
function drawn(item: Item): boolean {
  return item.visible && item.opacity > 0;
}

/** The larger of two sizes in each dimension. */
function larger(a: PictureSize | undefined, b: PictureSize): PictureSize {
  return { width: Math.max(a?.width ?? 0, b.width), height: Math.max(a?.height ?? 0, b.height) };
}

/** The stream a `ctv-stream` source plays, or undefined for any other source. */
function streamOf(source: Source): StreamProps['streamId'] | undefined {
  if (source.kind !== 'ctv-stream') return undefined;
  return StreamPropsSchema.safeParse(source.props).data?.streamId;
}

/** The size the item draws its source's whole picture at: its destination, scaled back up past any crop. */
function drawnSizeOf(item: Item, source: Source): PictureSize {
  const { destination, sourceCrop } = item.placement;
  const shownWidth = source.size.width - sourceCrop.left - sourceCrop.right;
  const shownHeight = source.size.height - sourceCrop.top - sourceCrop.bottom;
  if (shownWidth <= 0 || shownHeight <= 0) return { width: 0, height: 0 };
  return {
    width: (destination.width * source.size.width) / shownWidth,
    height: (destination.height * source.size.height) / shownHeight
  };
}
