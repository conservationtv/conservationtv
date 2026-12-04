import { join } from 'node:path';
import { BinaryStore, type Installed } from '@conservationtv/converge/binaries';
import { type ProcessStatus, STOPPED as PROCESS_STOPPED } from '@conservationtv/converge/process';
import { recorderSubject } from '@conservationtv/reports';
import type { Client } from '@conservationtv/studio-sdk';
import { getLogger } from '@logtape/logtape';
import type { StreamMessage } from '@strangecyan/vignette';
import { BehaviorSubject, type Subscription } from 'rxjs';
import { z } from 'zod';
import { type MediamtxManifest, mediamtxBinary } from '../../binaries/mediamtx.ts';
import { type MoqManifest, moqBinary } from '../../binaries/moq.ts';
import { type ObsManifest, obsBinary } from '../../binaries/obs.ts';
import type { NodeCommand } from '../../config.ts';
import { NativeRenderer } from '../native/renderer.ts';
import type { FollowedShow, ProgramRenderer, RenderKind } from '../renderer.ts';
import { InputRelays, type InputsStatus } from './inputs.ts';
import { ObsRenderer, type ObsWebsocket } from './obs-renderer.ts';
import {
  PROGRAM_KEY,
  ProgramMediamtx,
  type ProgramForward,
  type ProgramPorts,
  ProgramPreviewSchema,
  type ProgramStatus
} from './program.ts';
import { ProgramMetrics, type ProgramMetricsStatus } from './program-metrics.ts';
import type { ProgramScene, RecordingState, RecordingTarget, StreamingState } from './watchdog.ts';

const logger = getLogger(['agent', 'obs']);

/** What the programme is encoded as, as the studio API plans it. */
const EncodingSchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  fps: z.number().int().positive(),
  bitrateKbps: z.number().int().positive(),
  keyframeSeconds: z.number().int().positive()
});
export type Encoding = z.output<typeof EncodingSchema>;

/**
 * Who drives OBS's scenes: `show`, the agent's `show` key (output/show/), in the agent's own scene collection, or
 * `external`, something outside the studio, in a collection of its own the agent never touches.
 */
const ControlSchema = z.enum(['show', 'external']);
export type Control = z.output<typeof ControlSchema>;

/**
 * What renders the programme (renderer.ts): `obs`, an OBS of the agent's own, or `native`, vignette's native runtime,
 * which only a show drives. An API from before outputs had a renderer says nothing, which is OBS.
 */
const RenderSchema = z.enum(['obs', 'native']).default('obs');
export type Render = z.output<typeof RenderSchema>;

/**
 * The output to send out (src/configuration in the studio API): the output, its organisation, who drives its scenes and
 * what renders them; how to encode its programme, the channels to forward it to, whose ingests the agent asks for, the
 * previews to publish it to, the recorder recording it, and the subject its reports are about. What the channels'
 * platforms say of them is the `channels` key's to report (output/channels/); following a show is the `show` key's
 * (output/show/).
 */
export const ObsSpecSchema = z.object({
  output: z.object({ id: z.string(), organisationId: z.string(), control: ControlSchema, render: RenderSchema }),
  encoding: EncodingSchema,
  forwards: z.array(z.object({ organisationId: z.string(), channelId: z.string(), forwardId: z.string() })),
  previews: z.array(ProgramPreviewSchema),
  recording: z.object({ recorderId: z.string(), kind: z.string() }).optional(),
  program: z.object({ subjectId: z.string() })
});
export type ObsSpec = z.output<typeof ObsSpecSchema>;

/** How often to ask for the channels' ingests again: a stream key reset on Twitch is picked up within this. */
const INGEST_REFRESH_MS = 30 * 60_000;
/** How soon to ask again when an ingest could not be read. */
const RETRY_MS = 60_000;

/** The room the runtime is given, and the releases it runs. */
export interface ObsRuntimeOptions {
  /** A directory of its own: binaries under `binaries/`, OBS's log and pidfile, its macOS home, and relays. */
  directory: string;
  /** The OBS release to run. */
  binary: ObsManifest;
  /** The moq CLI release streams delivered by MoQ are relayed by. */
  moq: MoqManifest;
  /** The MediaMTX release the programme and the streams go through, and streams delivered by URL are pulled by. */
  mediamtx: MediamtxManifest;
  /** Where the program MediaMTX listens, on loopback. */
  programPorts: ProgramPorts;
  /** The port obs-websocket serves on, on this machine. */
  websocketPort: number;
  /** How the program MediaMTX runs the input relays' launcher. */
  node: NodeCommand;
  /** The studio API, as the agent's device, for read sessions, the channels' ingests, and reporting control. */
  studio: Client;
  /** The `ctv-stream` source plugin, which either renderer plays the show's streams with. */
  ctvStream: string;
  /** The native runtime's executable, when there is one. */
  nativeRuntime: () => string | undefined;
}

export interface ObsStatus extends ProcessStatus {
  /** What renders the programme. */
  render: RenderKind | null;
  /** The version of OBS (or the native runtime) running, or being started. */
  version: string | null;
  /** Whether a binary is being downloaded and checked. */
  installing: boolean;
  /** The output being sent out, who drives its scenes, and the scene collection OBS runs for it (none natively). */
  output: string | null;
  control: Control | null;
  collection: string | null;
  /** Whether the programme is being streamed. */
  streaming: StreamingState;
  /** Whether the programme is being recorded, while the output has a recorder. */
  recording: RecordingState | null;
  /** The program MediaMTX, and the channels and previews it sends to. */
  program: ProgramStatus | null;
  /** The streams relayed for the renderer to play. */
  inputs: InputsStatus;
  /** The programme's reports. */
  reports: ProgramMetricsStatus | null;
}

const STOPPED: ObsStatus = {
  ...PROCESS_STOPPED,
  render: null,
  version: null,
  installing: false,
  output: null,
  control: null,
  collection: null,
  streaming: null,
  recording: null,
  program: null,
  inputs: { reading: {} },
  reports: null
};

/** The only recorder kind there is: the renderer recording the programme alongside streaming it. */
const RENDERER_RECORDER = 'obs';

/** What the `show` key follows the show with, and when it is to follow it again: whenever this changes. */
export interface Rendering {
  /** Which renderer, and what it renders with: another one is another target to follow with. */
  readonly key: string;
  follow(stream: AsyncIterable<StreamMessage>): Promise<FollowedShow>;
}

/**
 * The `obs` key: the output's programme, rendered by OBS or by vignette's native runtime as the spec's `render` says
 * (renderer.ts), and everything around it either way: the program MediaMTX the renderer streams to, which forwards,
 * previews and falls back to its offline segment while the renderer is gone; the streams the renderer plays, relayed
 * into the same MediaMTX (inputs.ts); and the programme's reports, from the MediaMTX and the renderer's reading. What
 * is on screen is the `show` key's, through `rendering$`, or under `external` control something outside the studio's.
 */
export class ObsRuntime {
  readonly status$ = new BehaviorSubject<ObsStatus>(STOPPED);
  /** How the `show` key follows the show now: none until a renderer runs. */
  readonly rendering$ = new BehaviorSubject<Rendering | undefined>(undefined);
  /** The streams the renderer plays, relayed while it reads them: what the `show` key's sources read too. */
  readonly inputs: InputRelays;
  private readonly binaries: BinaryStore;
  private readonly program: ProgramMediamtx;
  private readonly metrics: ProgramMetrics;
  private readonly watching: Subscription[];
  private readonly obs: ObsRenderer;
  private readonly native: NativeRenderer;
  /** The renderer running now, and what follows its status. */
  private renderer: ProgramRenderer | undefined = undefined;
  private rendererWatch: Subscription | undefined = undefined;
  private forwards: ObsSpec['forwards'] = [];
  private refresh: ReturnType<typeof setTimeout> | undefined = undefined;

  constructor(private readonly options: ObsRuntimeOptions) {
    this.binaries = new BinaryStore({ directory: join(options.directory, 'binaries') });
    this.program = new ProgramMediamtx(join(options.directory, 'program'), options.programPorts, options.node.env);
    this.inputs = new InputRelays({
      studio: options.studio,
      program: this.program,
      node: options.node.path,
      directory: join(options.directory, 'inputs')
    });
    this.metrics = new ProgramMetrics(this.program, () => this.renderer?.reading$.value ?? null);
    this.obs = new ObsRenderer({
      directory: options.directory,
      vignetteDirectory: this.vignetteDirectory,
      binary: options.binary,
      websocketPort: options.websocketPort,
      ctvStream: options.ctvStream,
      studio: options.studio,
      install: (binary, manifest, signal) => this.installed(binary, manifest, signal)
    });
    this.native = new NativeRenderer({
      directory: join(options.directory, 'native'),
      binary: options.nativeRuntime,
      ctvStream: options.ctvStream
    });
    this.watching = [
      this.program.status$.subscribe(program => this.update({ program })),
      this.inputs.status$.subscribe(inputs => this.update({ inputs })),
      this.metrics.status$.subscribe(reports => this.update({ reports }))
    ];
  }

  /** Where vignette's OBS target keeps the files OBS loads for its sources. */
  get vignetteDirectory(): string {
    return join(this.options.directory, 'vignette');
  }

  /** Where obs-websocket answers on this machine, and its password. */
  websocket(): Promise<ObsWebsocket> {
    return this.obs.websocket();
  }

  /** Restore `scene` to program whenever OBS comes back on its empty starting scene; with none, leave scenes alone. */
  driveProgram(scene: ProgramScene | undefined): void {
    this.obs.driveProgram(scene);
  }

  /**
   * Installs moq and MediaMTX if need be; has the program MediaMTX running, forwarding to the spec's channels,
   * publishing to its previews, and relaying the streams the renderer reads; then the spec's renderer streaming to it
   * (and recording, with a recorder), in place of the other if that ran; and the programme's reports. Resolves once the
   * renderer runs.
   */
  async execute(spec: ObsSpec, signal: AbortSignal): Promise<void> {
    const { output } = spec;
    this.update({ output: output.id, control: output.control, render: output.render });
    const moq = await this.installed(moqBinary, this.options.moq, signal);
    const mediamtx = await this.installed(mediamtxBinary, this.options.mediamtx, signal);
    await this.program.ensure(mediamtx, moq.path, signal);
    await this.forward(spec.forwards);
    await this.program.setPreviews(spec.previews);
    await this.inputs.serve(output.organisationId, { moq: moq.path, mediamtx: mediamtx.path });
    const renderer = await this.switchTo(output.render);
    const inputTemplate = this.program.inputTemplate;
    const programTarget = { server: this.program.server, key: PROGRAM_KEY };
    await renderer.ensure(spec, { program: programTarget, inputTemplate, encoding: spec.encoding }, signal);
    const recording = this.recordingTarget(spec.recording);
    renderer.record(recording);
    const recorder = recording === undefined ? undefined : recorderSubject(recording.recorderId);
    this.metrics.apply({ program: spec.program.subjectId, recorder });
    // The `show` key follows the show again whenever the renderer, or what its sources read with, changes.
    const key = `${renderer.kind}\n${inputTemplate}\n${this.program.server}`;
    if (this.rendering$.value?.key !== key) {
      this.rendering$.next({ key, follow: stream => renderer.follow(stream) });
    }
    for (const binary of [moq, mediamtx]) await this.binaries.prune(binary, { spare: 1 });
  }

  /** The renderer of `kind`, the other stopped first if it ran. */
  private async switchTo(kind: RenderKind): Promise<ProgramRenderer> {
    const renderer = kind === 'native' ? this.native : this.obs;
    if (this.renderer === renderer) return renderer;
    const previous = this.renderer;
    this.renderer = renderer;
    this.rendererWatch?.unsubscribe();
    if (previous !== undefined) {
      logger.info('Rendering the programme with {kind} instead', { kind });
      this.rendering$.next(undefined);
      await previous.finalize();
    }
    this.rendererWatch = renderer.status$.subscribe(status => this.update(status));
    return renderer;
  }

  /**
   * Forward the programme to the channels' ingests, asked for now and again every half hour. A channel whose ingest
   * can't be read keeps the ingest it last had, if any, and is asked for again a minute on.
   */
  private async forward(forwards: ObsSpec['forwards']): Promise<void> {
    clearTimeout(this.refresh);
    this.forwards = forwards;
    const known = new Map(this.program.forwardsNow().map(forward => [forward.channelId, forward]));
    const resolved: ProgramForward[] = [];
    let failed = false;
    for (const forward of forwards) {
      const ingest = await this.ingest(forward).catch(logIngestFailure(forward.channelId));
      if (ingest === undefined) failed = true;
      const using = ingest ?? known.get(forward.channelId);
      if (using !== undefined) resolved.push({ ...using, forwardId: forward.forwardId });
    }
    await this.program.setForwards(resolved);
    const delay = failed ? RETRY_MS : INGEST_REFRESH_MS;
    this.refresh = setTimeout(() => void this.forward(this.forwards), delay);
  }

  /** The channel's ingest, as the device: a stream key it keeps in memory only. */
  private async ingest(forward: ObsSpec['forwards'][number]): Promise<ProgramForward> {
    const { studio } = this.options;
    const ingest = await studio.organisations.channels.ingest.v1({
      id: forward.organisationId,
      channelId: forward.channelId
    });
    if (ingest instanceof Error) throw ingest;
    return { forwardId: forward.forwardId, channelId: forward.channelId, url: ingest.url, key: ingest.key };
  }

  /**
   * Where the renderer records for the spec's recorder: a directory of the recorder's own in the runtime's. None
   * without a recorder, or for a kind this agent doesn't know.
   */
  private recordingTarget(recording: ObsSpec['recording']): RecordingTarget | undefined {
    if (recording === undefined) return undefined;
    const { recorderId, kind } = recording;
    if (kind !== RENDERER_RECORDER) {
      logger.error('Recorder {recorderId} is of a kind this agent cannot record: {kind}', { recorderId, kind });
      return undefined;
    }
    return { recorderId, directory: join(this.options.directory, 'recordings', recorderId) };
  }

  /** The install of `manifest`, downloading it if need be. */
  private async installed(
    binary: typeof obsBinary | typeof moqBinary | typeof mediamtxBinary,
    manifest: ObsManifest | MoqManifest | MediamtxManifest,
    signal: AbortSignal
  ): Promise<Installed> {
    const found = await this.binaries.find(manifest);
    if (found !== undefined) return found;
    this.update({ installing: true });
    try {
      const installed = await this.binaries.install(binary, manifest, signal);
      if (binary === obsBinary) await this.binaries.prune(installed, { spare: 1 });
      return installed;
    } finally {
      this.update({ installing: false });
    }
  }

  /** The key is absent: stop relaying, the renderer, then the program MediaMTX. */
  async finalize(): Promise<void> {
    clearTimeout(this.refresh);
    this.rendering$.next(undefined);
    this.metrics.stop();
    await this.inputs.stop();
    this.rendererWatch?.unsubscribe();
    this.rendererWatch = undefined;
    await this.renderer?.finalize();
    this.renderer = undefined;
    await this.program.stop();
    this.status$.next({ ...STOPPED, inputs: this.status$.value.inputs });
  }

  /** The agent is stopping, and the renderer and the program MediaMTX go with it. */
  dispose(): void {
    clearTimeout(this.refresh);
    this.metrics.stop();
    this.inputs.dispose();
    this.rendererWatch?.unsubscribe();
    for (const subscription of this.watching) subscription.unsubscribe();
    this.obs.dispose();
    this.native.dispose();
    this.program.dispose();
  }

  private update(changes: Partial<ObsStatus>): void {
    this.status$.next({ ...this.status$.value, ...changes });
  }
}

/** Logs a channel's ingest failing, for a promise's `catch`: the forward keeps the ingest it last had. */
function logIngestFailure(channelId: string) {
  return (error: Error): undefined => {
    logger.error('The ingest for channel {channelId} is unavailable: {error}', { channelId, error });
    return undefined;
  };
}
