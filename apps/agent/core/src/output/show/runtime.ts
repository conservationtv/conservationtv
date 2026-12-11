import type { DeviceIdentity } from '@conservationtv/studio-sdk';
import type { Snapshot, TargetPhase } from '@strangecyan/vignette';
import { obsStack, type ObsStack, type ObsStackLayer, type ObsStackStatus } from '@strangecyan/vignette/obs';
import { BehaviorSubject } from 'rxjs';
import { z } from 'zod';
import type { DrawnSize } from '../obs/drawn-sizes.ts';
import type { ObsRuntime } from '../obs/runtime.ts';
import { ctvStreamObs, drawnSizesOf } from './ctv-stream.ts';
import { showStream } from './show-stream.ts';

/**
 * One of the show's layers: by its ID, the vignette stream at `url`, composed by the studio API (followed signed as the
 * device), or elsewhere (`external`: followed as its URL says, unsigned, with vignette's own sources alone).
 */
const ShowLayerSchema = z.object({ id: z.string(), url: z.url(), external: z.boolean() });
type ShowLayer = z.output<typeof ShowLayerSchema>;

/**
 * The show to drive OBS with: its ID, its stream's URL, which is its base, and the layers shown now over that base,
 * bottom first (src/configuration in the studio API). Without `layers`, from an API before shows had them, the base is
 * all there is. Present only while the output follows a show under `show` control; without it, nothing in the agent
 * touches OBS's scenes.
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
 * The `show` key: vignette's OBS stack, converging the `obs` runtime's OBS to the show the spec names: its base, the
 * grid, at the bottom, under the show's ID as agents before layers followed it, so its scenes carry over, and its
 * layers over it. Each is a vignette stream with a target of its own: those the studio API composes followed as the
 * agent's device, with the `ctv-stream` plugin playing the exposures they place from the `obs` runtime's relays; those
 * composed elsewhere followed unsigned, with nothing but vignette's own sources, so they can place none of the
 * organisation's exposures.
 * The stack nests each layer's scenes in one, `vignette/program`, which it puts on program, and which the `obs`
 * runtime's watchdog restores after a crash.
 *
 * The stack is all that converges vignette shows in the agent's OBS, so the scenes of a layer it no longer follows go,
 * and their inputs with them: a layer removed or turned off, or the base and layers of a show the output stopped
 * following. Anything else an operator adds in OBS stays. It reconnects to OBS by itself
 * whenever OBS restarts, so it needs no more of the `obs` key than where OBS is.
 *
 * It tells the `obs` runtime's relays how big each exposure is drawn, for them to send the rendition that suits: the
 * largest any layer the studio API composes draws it at, on the scene that layer goes out on. A stream from elsewhere
 * places none of the organisation's exposures, so it draws none.
 */
export class ShowRuntime {
  readonly status$ = new BehaviorSubject<ShowStatus>(STOPPED);
  private stacking: Stacking | undefined = undefined;
  /** The show the layers are of, as the spec last named it. */
  private showId: string | null = null;
  /** How big each layer the studio API composes draws each exposure, by the stack's layer ID, from its last snapshot. */
  private readonly drawn = new Map<string, ReadonlyMap<string, DrawnSize>>();

  constructor(
    private readonly obs: ObsRuntime,
    private readonly identity: DeviceIdentity
  ) {}

  /** Follow the spec's base, and its layers over it: each keeps its target while its URL is the same. */
  async execute(spec: ShowSpec): Promise<void> {
    const { stack } = await this.stacked();
    this.showId = spec.id;
    const base: ShowLayer = { id: spec.id, url: spec.url, external: false };
    const layers = [base, ...(spec.layers ?? [])].map(layer => this.layer(layer));
    const ids = new Set(layers.map(layer => layer.id));
    for (const id of this.drawn.keys()) if (!ids.has(id)) this.drawn.delete(id);
    stack.set(layers);
    this.draw();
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
    const stream = showStream(layer.url, this.identity, snapshot => {
      this.drawn.set(id, drawnSizesOf(snapshot, programmeOf(snapshot)));
      this.draw();
    });
    return { id, show: layer.id, stream };
  }

  /** Every exposure the layers draw, at the largest any of them draws it: none drawn while nothing is followed. */
  private draw(): void {
    if (this.stacking === undefined) return this.obs.inputs.draw(undefined);
    const sizes = new Map<string, DrawnSize>();
    for (const layer of this.drawn.values()) {
      for (const [streamId, size] of layer) sizes.set(streamId, larger(sizes.get(streamId), size));
    }
    this.obs.inputs.draw(sizes);
  }

  private async stop(): Promise<void> {
    const stacking = this.stacking;
    this.stacking = undefined;
    if (stacking === undefined) return;
    stacking.watching();
    this.obs.driveProgram(undefined);
    this.drawn.clear();
    this.obs.inputs.draw(undefined);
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

/** The id of the scene a snapshot goes out on: its active scene, or its first when it names none. */
function programmeOf(snapshot: Snapshot): string | undefined {
  return snapshot.activeScene ?? snapshot.scenes[0]?.id;
}

/**
 * The larger of two drawn sizes in each dimension; `null` (sent the best) wins, and a stream no layer has drawn yet
 * takes the other's.
 */
function larger(a: DrawnSize | undefined, b: DrawnSize): DrawnSize {
  if (a === undefined) return b;
  if (a === null || b === null) return null;
  return { width: Math.max(a.width, b.width), height: Math.max(a.height, b.height) };
}
