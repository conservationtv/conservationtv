import type { DeviceIdentity } from '@conservationtv/studio-sdk';
import type { TargetPhase } from '@strangecyan/vignette';
import { obsStack, type ObsStack, type ObsStackLayer, type ObsStackStatus } from '@strangecyan/vignette/obs';
import { BehaviorSubject } from 'rxjs';
import { z } from 'zod';
import type { ObsRuntime } from '../obs/runtime.ts';
import { ctvStreamObs } from './ctv-stream.ts';
import { showStream } from './show-stream.ts';

/**
 * One of the show's layers: by its ID, the vignette stream at `url`, composed by the studio API (followed signed as the
 * device), or elsewhere (`external`: followed as its URL says, unsigned, with vignette's own sources alone).
 */
const ShowLayerSchema = z.object({ id: z.string(), url: z.url(), external: z.boolean() });
type ShowLayer = z.output<typeof ShowLayerSchema>;

/**
 * The show to drive OBS with: its ID, its stream's URL, and its layers shown now, bottom first (src/configuration in
 * the studio API). Without `layers`, from an API before shows had them, the show's stream is its one layer. Present
 * only while the output follows a show under `show` control; without it, nothing in the agent touches OBS's scenes.
 */
export const ShowSpecSchema = z.object({ id: z.string(), url: z.url(), layers: z.array(ShowLayerSchema).optional() });
export type ShowSpec = z.output<typeof ShowSpecSchema>;

export interface ShowStatus {
  /** The show being followed, and how far OBS has caught up with its layers. */
  show: string | null;
  phase: TargetPhase | null;
}

const STOPPED: ShowStatus = { show: null, phase: null };

/** The stack's ID: its scene, `vignette/program`, is what goes on program. Never a show's ID, which are UUIDs. */
const STACK_ID = 'program';

/** The stack driving OBS, the obs-websocket it was made for, and how to stop watching it. */
interface Stacking {
  stack: ObsStack;
  websocket: string;
  watching: () => void;
}

/**
 * The `show` key: vignette's OBS stack, converging the `obs` runtime's OBS to the layers of the show the spec names,
 * each a vignette stream with a target of its own: those the studio API composes followed as the agent's device, with
 * the `ctv-stream` plugin playing the exposures they place from the `obs` runtime's relays; those composed elsewhere
 * followed unsigned, with nothing but vignette's own sources, so they can place none of the organisation's exposures.
 * The stack nests each layer's scenes in one, `vignette/program`, which it puts on program, and which the `obs`
 * runtime's watchdog restores after a crash.
 *
 * The stack is all that converges vignette shows in the agent's OBS, so the scenes of a layer it no longer follows go,
 * and their inputs with them: a layer removed or turned off, the layers of a show the output stopped following, or the
 * single show agents before layers followed. Anything else an operator adds in OBS stays. It reconnects to OBS by itself
 * whenever OBS restarts, so it needs no more of the `obs` key than where OBS is.
 */
export class ShowRuntime {
  readonly status$ = new BehaviorSubject<ShowStatus>(STOPPED);
  private stacking: Stacking | undefined = undefined;
  /** The show the layers are of, as the spec last named it. */
  private showId: string | null = null;

  constructor(
    private readonly obs: ObsRuntime,
    private readonly identity: DeviceIdentity
  ) {}

  /** Follow the spec's layers: each keeps its target while its URL is the same. */
  async execute(spec: ShowSpec): Promise<void> {
    const { stack } = await this.stacked();
    this.showId = spec.id;
    const layers = spec.layers ?? [{ id: spec.id, url: spec.url, external: false }];
    stack.set(layers.map(layer => this.layer(layer)));
    this.report(stack.status);
  }

  /** The key is absent: stop following, leaving OBS's scenes to whatever drives it now. */
  async finalize(): Promise<void> {
    await this.stop();
  }

  dispose(): void {
    void this.stop();
  }

  /** The stack, made for where obs-websocket answers now: again when that moved, or its password changed. */
  private async stacked(): Promise<Stacking> {
    const { url, password } = await this.obs.websocket();
    const websocket = `${url}#${password}`;
    if (this.stacking?.websocket === websocket) return this.stacking;
    await this.stop();
    const stack = obsStack({
      id: STACK_ID,
      prune: true,
      url,
      password,
      dir: this.obs.vignetteDirectory,
      sources: [ctvStreamObs(this.obs.inputs)]
    });
    const watching = stack.subscribe(() => this.report(stack.status));
    this.stacking = { stack, websocket, watching };
    this.obs.driveProgram(() => stack.scene);
    return this.stacking;
  }

  /**
   * A layer of the show as a layer of the stack, keyed by its stream's URL too, so a layer moved elsewhere is followed
   * afresh. The studio API composes a layer under its ID, which is how the stack knows its show ahead; a stream from
   * elsewhere names its own once it connects.
   */
  private layer(layer: ShowLayer): ObsStackLayer {
    const id = `${layer.id} ${layer.url}`;
    if (layer.external) return { id, stream: showStream(layer.url), sources: [] };
    return { id, show: layer.id, stream: showStream(layer.url, this.identity) };
  }

  private async stop(): Promise<void> {
    const stacking = this.stacking;
    this.stacking = undefined;
    if (stacking === undefined) return;
    stacking.watching();
    this.obs.driveProgram(undefined);
    this.showId = null;
    this.status$.next(STOPPED);
    await stacking.stack.dispose();
  }

  /**
   * The stack's status as the key's: the first layer still catching up says where things are, the bottom first; once
   * every layer has, the stack's own scene does.
   */
  private report(status: ObsStackStatus): void {
    const behind = status.layers.find(layer => layer.target.phase !== 'settled');
    const phase = status.phase === 'error' ? 'error' : (behind?.target.phase ?? status.phase);
    this.status$.next({ show: this.showId, phase });
  }
}
