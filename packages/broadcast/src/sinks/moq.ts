import * as Publish from '@moq/publish';
import type { Net } from '@moq/publish';

import { avccToAnnexB, parseAvcC, type AvcParameters } from '../bitstream.ts';
import type { ResolvedAudio, ResolvedVideo } from '../resolve.ts';
import type { EncodedSink, EncodedTrack, Encoding, RenditionControl } from '../sink.ts';

// A MoQ broadcast as an encoded sink: each rendition a track on a `@moq/publish` Broadcast, in the catalog while
// its config is known, wanted while a subscriber is attached (the relay's demand), and limited to its share of the
// connection's estimated send rate. Frames go out in hang's legacy container, H.264 rewritten as Annex B with its
// parameter sets in-band, as `@moq/publish`'s own encoder sends it, so readers see no difference but the picture.
//
// The broadcast and its connection stay the caller's: closing the sink unregisters its renditions only.

export interface MoqSinkOptions {
  bandwidth?: Publish.Signals.Getter<Net.Bandwidth.Handle | undefined>;
}

/** hang's own idea of a track producer: the same class, from its own copy of `@moq/net`. */
type HangTrack = ConstructorParameters<typeof Publish.Hang.Container.Legacy.Producer>[0];

/**
 * A broadcast's track as hang's container takes it. `@moq/hang` resolves its own copy of `@moq/net` (another `zod`
 * peer), whose classes are the same but, with private fields, not the same type; `@moq/publish` hands one to the
 * other the same way at runtime.
 */
function asHangTrack(track: Net.Track.Producer): HangTrack {
  // SAFETY: the same class from two installs of the same version of @moq/net; only its type identity differs, and
  // the two declarations share no type to narrow through.
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- two copies of one class, as above.
  return track as unknown as HangTrack;
}

type VideoEntry = Publish.Hang.Catalog.VideoConfig;

type AudioEntry = Publish.Hang.Catalog.AudioConfig;

const PROVISIONAL_CODEC = {
  avc: 'avc1.640028',
  hevc: 'hev1.1.6.L120.B0',
  vp9: 'vp09.00.40.08',
  av1: 'av01.0.08M.08',
  vp8: 'vp8'
} satisfies Record<ResolvedVideo['codec'], string>;

/**
 * A video rendition's entry from its resolved settings alone: its bitrate is the encoder's to say (Mediabunny's, from
 * the quality and the size), so it is left out until then.
 */
function provisionalVideo(resolved: ResolvedVideo): VideoEntry {
  const u53 = Publish.Hang.Catalog.u53;
  return {
    codec: PROVISIONAL_CODEC[resolved.codec],
    container: { kind: 'legacy' },
    codedWidth: u53(resolved.width),
    codedHeight: u53(resolved.height),
    framerate: resolved.frameRate,
    optimizeForLatency: true
  };
}

function provisionalAudio(resolved: ResolvedAudio): AudioEntry {
  const u53 = Publish.Hang.Catalog.u53;
  return {
    codec: resolved.codec === 'opus' ? 'opus' : 'mp4a.40.2',
    container: { kind: 'legacy' },
    sampleRate: u53(resolved.sampleRate),
    numberOfChannels: u53(resolved.channels),
    bitrate: u53(resolved.bitrate)
  };
}

function hex(source: AllowSharedBufferSource): string {
  const bytes = ArrayBuffer.isView(source)
    ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
    : new Uint8Array(source);
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

function follow(
  rendition: Publish.Rendition<unknown>,
  max: Publish.Signals.Getter<number | undefined>,
  control: RenditionControl,
  options: MoqSinkOptions,
  open: (track: Net.Track.Producer | undefined) => void
): Publish.Signals.Effect {
  const effect = new Publish.Signals.Effect();
  effect.run(inner => {
    const track = inner.get(rendition.track);
    open(track);
    control.want(track !== undefined);
  });
  effect.run(inner => {
    const track = inner.get(rendition.track);
    const handle = options.bandwidth === undefined ? undefined : inner.get(options.bandwidth);
    const most = inner.get(max);
    if (track === undefined || handle === undefined || most === undefined) return;
    const reservation = handle.reserve(track, most);
    inner.cleanup(() => {
      reservation.close();
      control.limit(undefined);
    });
    inner.run(granted => control.limit(granted.get(reservation.grant)));
  });
  return effect;
}

function reserveUpTo(most: Publish.Signals.Signal<number | undefined>, bitrate: number): void {
  const before = most.peek();
  if (bitrate > 0 && (before === undefined || bitrate > before)) most.set(bitrate);
}

function videoTrack(
  broadcast: Publish.Broadcast,
  resolved: ResolvedVideo,
  control: RenditionControl,
  options: MoqSinkOptions
): EncodedTrack<VideoDecoderConfig> {
  const rendition = broadcast.video(resolved.name);
  rendition.config.set(provisionalVideo(resolved));
  const Legacy = Publish.Hang.Container.Legacy;
  let producer: InstanceType<typeof Legacy.Producer> | undefined = undefined;
  // A producer must start at a keyframe; one opened mid-stream waits for the next.
  let started = false;
  let avc: AvcParameters | undefined = undefined;
  const most = new Publish.Signals.Signal<number | undefined>(undefined);
  const effect = follow(rendition, most, control, options, track => {
    const previous = producer;
    producer = track === undefined ? undefined : new Legacy.Producer(asHangTrack(track), new Legacy.Format('video'));
    started = false;
    if (previous !== undefined && track === undefined) {
      try {
        previous.cut();
      } catch {}
    }
  });
  return {
    configure: (config: VideoDecoderConfig, encoding: Encoding) => {
      const description = config.description;
      const isAvc = config.codec.startsWith('avc1') || config.codec.startsWith('avc3');
      avc = isAvc && description !== undefined ? parseAvcC(description) : undefined;
      const u53 = Publish.Hang.Catalog.u53;
      const entry: VideoEntry = {
        codec: config.codec,
        container: { kind: 'legacy' },
        codedWidth: u53(config.codedWidth ?? encoding.width),
        codedHeight: u53(config.codedHeight ?? encoding.height),
        framerate: encoding.frameRate,
        bitrate: u53(encoding.bitrate),
        optimizeForLatency: true
      };
      // Annex B carries its parameter sets in-band; anything else is described as its encoder described it.
      if (avc === undefined && description !== undefined) entry.description = hex(description);
      rendition.config.set(entry);
      reserveUpTo(most, encoding.bitrate);
    },
    write: frame => {
      if (producer === undefined) return;
      if (!started && !frame.keyframe) return;
      started = true;
      const data = avc === undefined ? frame.data : avccToAnnexB(frame.data, avc, frame.keyframe);
      try {
        producer.encode(data, Publish.Net.Time.Micro(frame.timestamp), frame.keyframe);
      } catch {
        // A frame behind the live edge (encoding restarted on a clock that went back), or a closed track: the next
        // keyframe starts afresh.
        started = false;
      }
    },
    cut: () => {
      started = false;
      try {
        producer?.cut();
      } catch {}
    },
    close: () => {
      effect.close();
      rendition.close();
    }
  };
}

/** The audio side: every frame its own group, as `@moq/publish` sends sound. */
function audioTrack(
  broadcast: Publish.Broadcast,
  resolved: ResolvedAudio,
  control: RenditionControl,
  options: MoqSinkOptions
): EncodedTrack<AudioDecoderConfig> {
  const rendition = broadcast.audio(resolved.name);
  rendition.config.set(provisionalAudio(resolved));
  let track: Net.Track.Producer | undefined = undefined;
  const most = new Publish.Signals.Signal<number | undefined>(resolved.bitrate);
  const effect = follow(rendition, most, control, options, next => {
    track = next;
  });
  return {
    configure: config => {
      const u53 = Publish.Hang.Catalog.u53;
      const entry: AudioEntry = {
        codec: config.codec,
        container: { kind: 'legacy' },
        sampleRate: u53(config.sampleRate),
        numberOfChannels: u53(config.numberOfChannels),
        bitrate: u53(resolved.bitrate)
      };
      if (config.description !== undefined) entry.description = hex(config.description);
      rendition.config.set(entry);
    },
    write: frame => {
      if (track === undefined || track.closed.peek() !== undefined) return;
      const timestamp = Publish.Net.Time.Micro(frame.timestamp);
      track.writeFrame({
        payload: Publish.Hang.Container.Legacy.encodeFrame(frame.data, timestamp),
        timestamp: Publish.Net.Time.Timestamp.fromMicros(frame.timestamp)
      });
    },
    cut: () => undefined,
    close: () => {
      effect.close();
      rendition.close();
    }
  };
}

export function moqSink(broadcast: Publish.Broadcast, options: MoqSinkOptions = {}): EncodedSink {
  return {
    kind: 'encoded',
    video: (rendition, control) => videoTrack(broadcast, rendition, control, options),
    audio: (rendition, control) => audioTrack(broadcast, rendition, control, options)
  };
}
