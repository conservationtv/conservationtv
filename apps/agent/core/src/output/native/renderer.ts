import { join } from 'node:path';
import { STOPPED as PROCESS_STOPPED, type ProcessStatus } from '@conservationtv/converge/process';
import { getLogger } from '@logtape/logtape';
import type { StreamMessage } from '@strangecyan/vignette';
import {
  type NativeProcessState,
  type NativeTarget,
  nativeTarget,
  type OutputConfig,
  type OutputState,
  type ProgramConfig,
  type StatsReport
} from '@strangecyan/vignette/native';
import { BehaviorSubject } from 'rxjs';
import type { ObsSpec } from '../obs/runtime.ts';
import type { RecordingState, RecordingTarget, StreamingState } from '../obs/watchdog.ts';
import type { FollowedShow, ProgramRenderer, RenderContext, RendererReading, RendererStatus } from '../renderer.ts';

// The native runtime rendering the programme (docs/native-render.md): vignette's `vignette-native`, which follows the
// show's stream itself, composites, mixes and encodes it, and streams it to the program MediaMTX as OBS would, with a
// recording alongside for a recorder. It runs as the agent's child through `nativeTarget`, which starts it again with
// the show replayed whenever it dies or stops reporting, and is told the encoding and where to stream and record while
// it runs. The `ctv-stream` plugin plays the show's streams from the program MediaMTX, as it does in OBS.
//
// No release of the runtime is pinned yet: the agent's configuration names the executable (`nativeRuntime`), else
// `VIGNETTE_NATIVE_BINARY` does.

const logger = getLogger(['agent', 'native']);

/** The outputs' IDs, in the runtime's configuration and its reports. */
const PROGRAM_OUTPUT = 'program';
const RECORD_OUTPUT = 'record';

/** How often the runtime reports its statistics: as often as OBS is read (program-metrics.ts). */
const STATS_SECONDS = 5;

/** How long the runtime may take to say hello, as OBS may to answer. */
const READY_TIMEOUT_MS = 60_000;

/** The audio bitrate, in kbps: AAC-LC stereo, as OBS's profile has it (obs/settings.ts). */
const AUDIO_BITRATE_KBPS = 160;

const STOPPED: RendererStatus = {
  ...PROCESS_STOPPED,
  version: null,
  installing: false,
  collection: null,
  streaming: null,
  recording: null
};

/** What the native runtime is run with. */
export interface NativeRendererOptions {
  /** A directory of its own: its assets and the files its sources write. */
  directory: string;
  /** The `vignette-native` executable, if there is one. */
  binary: () => string | undefined;
  /** The `ctv-stream` plugin executable, for the show's streams. */
  ctvStream: string;
}

/** The runtime this renderer runs, and what it was started with. */
interface Running {
  target: NativeTarget;
  /** What it was started with: another binary or input template is another runtime. */
  key: string;
  unsubscribe: () => void;
}

/** The native runtime, rendering the programme. */
export class NativeRenderer implements ProgramRenderer {
  readonly kind = 'native' as const;
  readonly status$ = new BehaviorSubject<RendererStatus>(STOPPED);
  readonly reading$ = new BehaviorSubject<RendererReading | null>(null);
  private running: Running | undefined = undefined;
  private program: ProgramConfig = { outputs: [] };
  private recording: RecordingTarget | undefined = undefined;
  /** Frames skipped since the runtime started, as its reports add them up. */
  private renderSkipped = 0;
  private outputSkipped = 0;
  private lastStats: StatsReport | undefined = undefined;

  constructor(private readonly options: NativeRendererOptions) {}

  /**
   * Has the runtime running, encoding as the spec says and streaming to the program MediaMTX, with its recording
   * alongside. A runtime started with another executable or input template is replaced. Resolves once it says hello.
   */
  async ensure(spec: ObsSpec, context: RenderContext, signal: AbortSignal): Promise<void> {
    const binary = this.options.binary();
    if (binary === undefined) {
      throw new Error(
        'No native runtime: name its executable as `nativeRuntime` in the agent’s configuration, or in VIGNETTE_NATIVE_BINARY'
      );
    }
    const { width, height, fps, bitrateKbps, keyframeSeconds } = spec.encoding;
    const stream: OutputConfig = {
      id: PROGRAM_OUTPUT,
      kind: 'stream',
      url: `${context.program.server}/${context.program.key}`
    };
    this.program = {
      encoding: {
        width,
        height,
        frameRate: fps,
        videoKbps: bitrateKbps,
        audioKbps: AUDIO_BITRATE_KBPS,
        keyframeSeconds
      },
      outputs: [stream]
    };
    const key = `${binary}\n${context.inputTemplate}`;
    if (this.running?.key !== key) {
      this.stop();
      this.start(binary, context.inputTemplate, key);
    }
    this.configure();
    await this.ready(signal);
  }

  record(target: RecordingTarget | undefined): void {
    this.recording = target;
    this.configure();
  }

  /**
   * Follows `stream` with the runtime. Once stopped, the runtime is started afresh, rendering nothing, as OBS shows
   * nothing of a show it no longer follows.
   */
  follow(stream: AsyncIterable<StreamMessage>): Promise<FollowedShow> {
    const running = this.running;
    if (running === undefined) return Promise.reject(new Error('The native runtime is not running yet'));
    const stop = running.target.follow(stream);
    return Promise.resolve({
      target: running.target,
      stop: async () => {
        stop();
        if (this.running !== running) return;
        const binary = this.options.binary();
        const [, inputTemplate] = running.key.split('\n');
        await this.finalize();
        if (binary !== undefined && inputTemplate !== undefined) {
          this.start(binary, inputTemplate, running.key);
          this.configure();
        }
      }
    });
  }

  async finalize(): Promise<void> {
    const running = this.running;
    this.running = undefined;
    if (running === undefined) return;
    running.unsubscribe();
    await running.target.dispose();
    this.reading$.next(null);
    this.status$.next(STOPPED);
  }

  dispose(): void {
    void this.finalize();
  }

  /** Starts the runtime, with its reports watched. */
  private start(binary: string, inputTemplate: string, key: string): void {
    const target = nativeTarget({
      binary,
      dir: join(this.options.directory, 'vignette'),
      sources: [{ binary: this.options.ctvStream }],
      env: { CTV_INPUT_URL: inputTemplate },
      statsSeconds: STATS_SECONDS
    });
    this.renderSkipped = 0;
    this.outputSkipped = 0;
    this.lastStats = undefined;
    const unsubscribe = target.subscribe(() => this.observe(target));
    this.running = { target, key, unsubscribe };
    this.observe(target);
  }

  /** Stops the runtime it runs now, without waiting. */
  private stop(): void {
    void this.finalize().catch((error: Error) => {
      logger.warn('Stopping the native runtime failed: {error}', { error });
    });
  }

  /** Tells the runtime the encoding and outputs as they are now. */
  private configure(): void {
    const recording = this.recording;
    const outputs = [...this.program.outputs];
    if (recording !== undefined) outputs.push({ id: RECORD_OUTPUT, kind: 'record', directory: recording.directory });
    this.running?.target.configure({ ...this.program, outputs });
  }

  /** Resolves once the runtime has said hello; rejects if it doesn't within `READY_TIMEOUT_MS`, or `signal` aborts. */
  private ready(signal: AbortSignal): Promise<void> {
    const target = this.running?.target;
    if (target === undefined) return Promise.reject(new Error('The native runtime is not running'));
    if (target.process.phase === 'running') return Promise.resolve();
    return new Promise((resolve, reject) => {
      const done = (error?: Error) => {
        clearTimeout(timer);
        unsubscribe();
        signal.removeEventListener('abort', aborted);
        if (error === undefined) resolve();
        else reject(error);
      };
      const timer = setTimeout(() => done(new Error('The native runtime did not start in time')), READY_TIMEOUT_MS);
      const aborted = () => done(new Error('Stopped'));
      signal.addEventListener('abort', aborted, { once: true });
      const unsubscribe = target.subscribe(() => {
        if (target.process.phase === 'running') done();
        else if (target.process.phase === 'failed') done(new Error(target.process.lastExit ?? 'failed'));
      });
    });
  }

  /** The runtime's state and reports, as this renderer's status and reading. */
  private observe(target: NativeTarget): void {
    if (this.running?.target !== target) return;
    const { process, outputs, stats } = target;
    const recording = this.recording === undefined ? null : recordingOf(outputs[RECORD_OUTPUT]);
    this.status$.next({
      ...processStatusOf(process),
      version: process.hello?.version ?? null,
      installing: false,
      collection: null,
      streaming: streamingOf(outputs[PROGRAM_OUTPUT]),
      recording
    });
    if (stats === this.lastStats) return;
    this.lastStats = stats;
    if (stats === undefined) {
      this.reading$.next(null);
      return;
    }
    // The reports count skipped frames per interval; the reading, since the runtime started.
    this.renderSkipped += stats.lateFrames;
    this.outputSkipped += stats.droppedFrames;
    this.reading$.next(this.readingOf(stats, outputs));
  }

  /** A report, as a reading. */
  private readingOf(stats: StatsReport, outputs: Readonly<Record<string, OutputState>>): RendererReading {
    const program = outputs[PROGRAM_OUTPUT];
    return {
      at: Date.now(),
      fps: stats.fps,
      renderSkipped: this.renderSkipped,
      outputSkipped: this.outputSkipped,
      congestion: stats.outputs[PROGRAM_OUTPUT]?.congestion ?? 0,
      reconnecting: program !== undefined && program.phase !== 'open',
      record: this.recording === undefined ? undefined : recordReadingOf(stats, outputs[RECORD_OUTPUT])
    };
  }
}

/** The recording, as read from its output's state and a report. */
function recordReadingOf(stats: StatsReport, output: OutputState | undefined) {
  return { active: output?.phase === 'open', bytes: stats.outputs[RECORD_OUTPUT]?.bytes ?? 0 };
}

/** The runtime's process, as a process's status. */
function processStatusOf(process: NativeProcessState): ProcessStatus {
  const states = {
    starting: 'starting',
    running: 'running',
    restarting: 'crashed',
    failed: 'crashed',
    stopped: 'stopped'
  } as const satisfies Record<NativeProcessState['phase'], ProcessStatus['state']>;
  return {
    state: states[process.phase],
    pid: process.pid ?? null,
    restarts: process.restarts,
    lastError: process.lastExit ?? null
  };
}

/** Whether the programme streams, from its output's state. */
function streamingOf(output: OutputState | undefined): StreamingState {
  if (output === undefined) return null;
  const states = {
    open: 'streaming',
    'retry-wait': 'reconnecting',
    connecting: 'starting',
    closed: null
  } as const satisfies Record<OutputState['phase'], StreamingState>;
  return states[output.phase];
}

/** Whether the programme is recorded, from its output's state. */
function recordingOf(output: OutputState | undefined): RecordingState {
  if (output === undefined) return 'starting';
  const states = {
    open: 'recording',
    'retry-wait': 'starting',
    connecting: 'starting',
    closed: 'stopping'
  } as const satisfies Record<OutputState['phase'], RecordingState>;
  return states[output.phase];
}
