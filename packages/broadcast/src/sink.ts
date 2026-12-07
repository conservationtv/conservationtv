import type { ResolvedAudio, ResolvedVideo } from './resolve.ts';

/** One encoded frame, on the page's clock: microseconds of `performance.now()`, as audio and video share it. */
export interface EncodedFrame {
  data: Uint8Array;
  /** Presentation time in microseconds, `performance.now()`'s epoch (`performance.timeOrigin`). */
  timestamp: number;
  duration: number;
  keyframe: boolean;
}

export interface Encoding {
  width: number;
  height: number;
  frameRate: number;
  bitrate: number;
}

export interface RenditionControl {
  /**
   * Whether it wants this rendition encoded: nothing is encoded until some sink does, and encoding stops once none
   * does. A sink that comes to want a rendition already being encoded for another is written to from its next
   * keyframe, and given its decoder config first.
   */
  want(wanted: boolean): void;
  /** The most its network can take for this rendition, in bits per second; undefined for no opinion. */
  limit(bitrate: number | undefined): void;
}

/** A sink's side of one rendition: told what follows, given its frames, and told when encoding stops. */
export interface EncodedTrack<Config> {
  configure(config: Config, encoding: Encoding): void;
  write(frame: EncodedFrame): void;
  /** Encoding has stopped, or is restarting: the next frame written is a keyframe after a gap. */
  cut(): void;
  close(): void;
}

export interface EncodedSink {
  readonly kind: 'encoded';
  video(rendition: ResolvedVideo, control: RenditionControl): EncodedTrack<VideoDecoderConfig>;
  audio(rendition: ResolvedAudio, control: RenditionControl): EncodedTrack<AudioDecoderConfig>;
}

/** What a rendition should be encoded at now, for the device and the network: `scale` shrinks each side. */
export interface Target {
  /** An explicit bitrate, or undefined for the rendition's quality's own (Mediabunny's, for the size it encodes). */
  bitrate: number | undefined;
  frameRate: number;
  scale: number;
}

export type BroadcastSink = EncodedSink;
