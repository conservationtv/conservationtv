import type { Installed } from '@conservationtv/converge/binaries';
import { AttachedProcess, STOPPED as PROCESS_STOPPED } from '@conservationtv/converge/process';
import type { Client } from '@conservationtv/studio-sdk';
import { getLogger } from '@logtape/logtape';
import type { StreamMessage } from '@strangecyan/vignette';
import { obsTarget } from '@strangecyan/vignette/obs';
import { BehaviorSubject, type Subscription } from 'rxjs';
import { type ObsManifest, obsBinary } from '../../binaries/obs.ts';
import type { FollowedShow, ProgramRenderer, RenderContext, RendererReading, RendererStatus } from '../renderer.ts';
import { listening } from './loopback.ts';
import type { Control, ObsSpec } from './runtime.ts';
import { obsLaunch, websocketPassword, writeObsProfile, writeObsSettings } from './settings.ts';
import { type ObsReading, type ProgramScene, type RecordingTarget, StreamingWatchdog } from './watchdog.ts';

// OBS rendering the programme: an OBS of the agent's own, installed by it, started with a configuration it writes
// (obs-websocket on its port, with its password, and the scene collection of the output's control), streaming to the
// program MediaMTX, and kept streaming (and recording, with a recorder) by the watchdog. What is on screen is the show's
// (vignette's OBS target, which `follow` connects) or, under `external` control, whatever drives OBS from outside,
// which reads how to reach it from the studio API, as this reports it. OBS runs on Windows and macOS only
// (binaries/obs.ts).
//
// Stopping OBS is something it takes for a crash, so each launch clears that first (settings.ts).

const logger = getLogger(['agent', 'obs']);

/** The scene collection OBS runs under each control: never the same, so neither overwrites the other's scenes. */
const COLLECTIONS = { show: 'vignette', external: 'external' } as const satisfies Record<Control, string>;

/** OBS's executable name, as `ps` reports it. */
const PROCESS_NAME = process.platform === 'win32' ? 'obs64' : 'OBS';

/** A first start scans plugins, and macOS checks a new app: OBS may take a while to answer. */
const READY_TIMEOUT_MS = 60_000;

/** How soon to try again when how to reach OBS could not be reported. */
const RETRY_MS = 60_000;

const STOPPED: RendererStatus = {
  ...PROCESS_STOPPED,
  version: null,
  installing: false,
  collection: null,
  streaming: null,
  recording: null
};

/** What reporting how to drive OBS from outside sends (`organisations.outputs.control.report`). */
interface ControlReport {
  id: string;
  outputId: string;
  websocketPort: number;
  websocketPassword: string;
  sceneCollection: string;
  inputUrl: string;
}

/** Where obs-websocket answers on this machine, and its password. */
export interface ObsWebsocket {
  url: string;
  password: string;
}

/** What OBS is run with. */
export interface ObsRendererOptions {
  /** The `obs` key's directory: OBS's log and pidfile, its macOS home, and its websocket password are kept there. */
  directory: string;
  /** Where vignette's OBS target keeps the files OBS loads for its sources. */
  vignetteDirectory: string;
  /** The OBS release to run. */
  binary: ObsManifest;
  /** The port obs-websocket serves on. */
  websocketPort: number;
  /** The `ctv-stream` plugin executable, for the show's streams. */
  ctvStream: string;
  /** The studio API, as the agent's device, to report how to drive OBS. */
  studio: Client;
  /** Installs a release, if it isn't already. */
  install: (binary: typeof obsBinary, manifest: ObsManifest, signal: AbortSignal) => Promise<Installed>;
}

/** OBS, rendering the programme. */
export class ObsRenderer implements ProgramRenderer {
  readonly kind = 'obs' as const;
  readonly status$ = new BehaviorSubject<RendererStatus>(STOPPED);
  readonly reading$ = new BehaviorSubject<RendererReading | null>(null);
  private readonly process: AttachedProcess;
  private readonly watching: Subscription[];
  private watchdog: StreamingWatchdog | undefined = undefined;
  /** The scene whatever drives OBS has on program: what the watchdog restores, and none to leave scenes alone. */
  private programScene: ProgramScene | undefined = undefined;
  /** Where the show's sources read streams, as last ensured. */
  private inputTemplate: string | undefined = undefined;
  /** What was last reported of how to drive OBS, and when to try reporting again after a failure. */
  private reported: string | undefined = undefined;
  private reporting: ReturnType<typeof setTimeout> | undefined = undefined;

  constructor(private readonly options: ObsRendererOptions) {
    this.process = new AttachedProcess(options.directory, {
      name: PROCESS_NAME,
      probe: signal => listening(options.websocketPort, signal),
      readyTimeoutMs: READY_TIMEOUT_MS
    });
    this.watching = [this.process.status$.subscribe(status => this.update(status))];
  }

  /** Where obs-websocket answers on this machine, and its password. */
  async websocket(): Promise<ObsWebsocket> {
    const password = await websocketPassword(this.options.directory);
    return { url: `ws://127.0.0.1:${String(this.options.websocketPort)}`, password };
  }

  /** Restore `scene` to program whenever OBS comes back on its empty starting scene; with none, leave scenes alone. */
  driveProgram(scene: ProgramScene | undefined): void {
    this.programScene = scene;
  }

  /**
   * Installs OBS if need be; writes its settings and the agent's profile, streaming to the program MediaMTX, and has it
   * running on the collection of the spec's control; then the watchdog keeping it streaming, and how to drive it
   * reported. Resolves once OBS answers.
   */
  async ensure(spec: ObsSpec, context: RenderContext, signal: AbortSignal): Promise<void> {
    if (process.platform !== 'win32' && process.platform !== 'darwin') {
      throw new Error(`OBS agents run on Windows and macOS, not ${process.platform}`);
    }
    const { directory, websocketPort } = this.options;
    const { output } = spec;
    const collection = COLLECTIONS[output.control];
    this.update({ collection });
    this.inputTemplate = context.inputTemplate;
    const installed = await this.installed(signal);
    this.update({ version: installed.version });
    const { password } = await this.websocket();
    const launch = obsLaunch(installed.path, directory, collection);
    await writeObsSettings(launch.config, websocketPort, password);
    await writeObsProfile(launch.config, spec.encoding, context.program, collection);
    // Another collection is another launch: OBS is restarted into it. So is another server, which OBS reads from its
    // profile only as it starts: the program MediaMTX was started again on another port, its own being taken.
    const key = `${installed.id}:${collection}:${context.program.server}`;
    await this.process.ensure(
      { key, binary: installed.path, args: launch.args, cwd: launch.cwd, env: launch.env },
      signal
    );
    this.watch(password);
    void this.report({
      id: output.organisationId,
      outputId: output.id,
      websocketPort,
      websocketPassword: password,
      sceneCollection: collection,
      inputUrl: context.inputTemplate
    });
  }

  /** The installed OBS, downloading it if need be. */
  private async installed(signal: AbortSignal): Promise<Installed> {
    this.update({ installing: true });
    try {
      return await this.options.install(obsBinary, this.options.binary, signal);
    } finally {
      this.update({ installing: false });
    }
  }

  record(target: RecordingTarget | undefined): void {
    this.watchdog?.record(target);
  }

  /**
   * Vignette's OBS target, converging this OBS to the stream's show: it touches only what it made (`vignette/<show>/…`
   * scenes and inputs), so anything an operator adds in OBS stays, and reconnects to OBS by itself whenever OBS
   * restarts. The `ctv-stream` plugin plays the show's streams from the program MediaMTX.
   */
  async follow(stream: AsyncIterable<StreamMessage>): Promise<FollowedShow> {
    const { url, password } = await this.websocket();
    const target = obsTarget({
      url,
      password,
      dir: this.options.vignetteDirectory,
      sources: [{ binary: this.options.ctvStream }],
      env: this.inputTemplate === undefined ? {} : { CTV_INPUT_URL: this.inputTemplate }
    });
    const stop = target.follow(stream);
    return {
      target,
      stop: async () => {
        stop();
        await target.dispose();
      }
    };
  }

  /**
   * Report how to drive OBS from outside, when it differs from what was last reported: tried again a minute on if the
   * studio API doesn't take it.
   */
  private async report(report: ControlReport): Promise<void> {
    clearTimeout(this.reporting);
    const text = JSON.stringify(report);
    if (text === this.reported) return;
    const result = await this.options.studio.organisations.outputs.control.report
      .v1(report)
      .catch((error: Error) => error);
    if (result instanceof Error) {
      logger.warn('How to drive OBS could not be reported: {error}', { error: result });
      this.reporting = setTimeout(() => void this.report(report), RETRY_MS);
      return;
    }
    this.reported = text;
  }

  /** The watchdog keeping OBS streaming, made once with the password it connects with. */
  private watch(password: string): void {
    if (this.watchdog !== undefined) return;
    const url = `ws://127.0.0.1:${String(this.options.websocketPort)}`;
    const watchdog = new StreamingWatchdog(url, password, () => this.programScene?.());
    this.watching.push(
      watchdog.state$.subscribe(streaming => this.update({ streaming })),
      watchdog.recording$.subscribe(recording => this.update({ recording })),
      watchdog.reading$.subscribe(reading => this.reading$.next(reading && readingOf(reading)))
    );
    watchdog.start();
    this.watchdog = watchdog;
  }

  /** Stop watching OBS, and stop it. */
  async finalize(): Promise<void> {
    clearTimeout(this.reporting);
    this.reported = undefined;
    await this.watchdog?.stop();
    this.watchdog = undefined;
    await this.process.stop();
    this.update({ collection: null });
  }

  dispose(): void {
    clearTimeout(this.reporting);
    void this.watchdog?.stop();
    for (const subscription of this.watching) subscription.unsubscribe();
    this.process.dispose();
  }

  private update(changes: Partial<RendererStatus>): void {
    this.status$.next({ ...this.status$.value, ...changes });
  }
}

/** One check of obs-websocket, as a renderer's reading. */
function readingOf({ at, stats, stream, record }: ObsReading): RendererReading {
  return {
    at,
    fps: stats.activeFps,
    renderSkipped: stats.renderSkippedFrames,
    outputSkipped: stats.outputSkippedFrames,
    congestion: stream.outputCongestion,
    reconnecting: stream.outputReconnecting,
    record: record && { active: record.outputActive, bytes: record.outputBytes }
  };
}
