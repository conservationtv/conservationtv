import type { ProcessStatus } from '@conservationtv/converge/process';
import type { StreamMessage, Target } from '@strangecyan/vignette';
import type { BehaviorSubject } from 'rxjs';
import type { Encoding, ObsSpec } from './obs/runtime.ts';
import type { RecordingState, RecordingTarget, StreamingState } from './obs/watchdog.ts';

// What renders an output's programme (docs/native-render.md): OBS, or vignette's native runtime. Either streams the
// programme to the program MediaMTX, which forwards, previews and falls back to its offline segment as it does for
// either; records it alongside, for a recorder; follows the show, while the output follows one; and is read for the
// programme's reports. Everything else the `obs` key runs (the program MediaMTX, the input relays, the forwards and
// previews, the reports) is the same for both (obs/runtime.ts).

/** Which renderer: the output's `render`. */
export type RenderKind = ObsSpec['output']['render'];

/** Where the programme is streamed: the program MediaMTX's RTMP server and the stream key of its `show/program` path. */
export interface ProgramTarget {
  server: string;
  key: string;
}

/** What a renderer is given to render with, besides the spec. */
export interface RenderContext {
  /** Where to stream the programme. */
  program: ProgramTarget;
  /** Where its sources read a stream from the program MediaMTX, with `{streamId}` in place of the stream. */
  inputTemplate: string;
  /** How the programme is encoded. */
  encoding: Encoding;
}

/**
 * What a renderer read of itself, at a time: frames rendered a second; frames it skipped rendering and encoding since
 * it started, which only ever grow while it runs; how congested and whether reconnecting its stream to the program
 * MediaMTX is; and its recording, while it has a recorder.
 */
export interface RendererReading {
  at: number;
  fps: number;
  renderSkipped: number;
  outputSkipped: number;
  congestion: number;
  reconnecting: boolean;
  record: RecordReading | undefined;
}

/** A recording, as read: whether it is being made, and how big it is so far. */
export interface RecordReading {
  active: boolean;
  bytes: number;
}

/** What a renderer says of itself, for the `obs` key's status. */
export interface RendererStatus extends ProcessStatus {
  /** Its version, once known. */
  version: string | null;
  /** Whether it is being downloaded and checked. */
  installing: boolean;
  /** The scene collection OBS runs; none for the native runtime. */
  collection: string | null;
  streaming: StreamingState;
  recording: RecordingState | null;
}

/** A show being followed by the renderer: its target's status, and how to stop following it. */
export interface FollowedShow {
  readonly target: Target;
  stop(): Promise<void>;
}

/** What renders the programme. */
export interface ProgramRenderer {
  readonly kind: RenderKind;
  /** Its latest reading, or null while it has none. */
  readonly reading$: BehaviorSubject<RendererReading | null>;
  readonly status$: BehaviorSubject<RendererStatus>;
  /**
   * Has it running as `spec` says, streaming to `context.program`: installing it if need be. Resolves once it runs.
   * Called again with every spec; changes only what changed.
   */
  ensure(spec: ObsSpec, context: RenderContext, signal: AbortSignal): Promise<void>;
  /** Record alongside streaming into the target's directory from now on, or with none, stop. */
  record(target: RecordingTarget | undefined): void;
  /**
   * Follow `stream`: what drives the programme's scenes. Rejects while the renderer isn't running yet. `onScene` is
   * told each snapshot's OBS scene, for OBS's watchdog.
   */
  follow(stream: AsyncIterable<StreamMessage>): Promise<FollowedShow>;
  /** Stop it, and wait. */
  finalize(): Promise<void>;
  /** The agent is stopping. */
  dispose(): void;
}
