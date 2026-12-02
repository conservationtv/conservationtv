import type { DeviceIdentity } from '@conservationtv/studio-sdk';
import { getLogger } from '@logtape/logtape';
import type { Snapshot, TargetPhase } from '@strangecyan/vignette';
import { BehaviorSubject, type Subscription } from 'rxjs';
import { z } from 'zod';
import type { FollowedShow } from '../renderer.ts';
import type { ObsRuntime } from '../obs/runtime.ts';
import { showStream } from './show-stream.ts';

const logger = getLogger(['agent', 'show']);

/**
 * The show to drive the programme with: the one the output follows, at `url` (src/configuration in the studio API).
 * Present only while the output follows a show under `show` control; without it, nothing in the agent touches the
 * programme's scenes.
 */
export const ShowSpecSchema = z.object({ id: z.string(), url: z.url() });
export type ShowSpec = z.output<typeof ShowSpecSchema>;

export interface ShowStatus {
  /** The show being followed, and how far the renderer has caught up with it. */
  show: string | null;
  phase: TargetPhase | null;
}

const STOPPED: ShowStatus = { show: null, phase: null };

/** The show being followed, by which rendering, and how to stop following it. */
interface Following {
  show: ShowSpec;
  rendering: string;
  followed: FollowedShow;
  watching: () => void;
}

/**
 * The `show` key: the `obs` key's renderer (output/renderer.ts) following the show the spec names, as the agent's
 * device. Under OBS, vignette's OBS target converging the agent's OBS to it, touching only what it made
 * (`vignette/<show>/…` scenes and inputs), so anything an operator adds in OBS stays; under the native runtime, the
 * runtime itself. Either way the `ctv-stream` plugin plays the streams the show places from the `obs` key's relays.
 * It follows again whenever the renderer changes (`ObsRuntime.rendering$`), and waits for one to run. It tells the
 * `obs` key which scene the show is on, for OBS's watchdog to restore after a crash.
 */
export class ShowRuntime {
  readonly status$ = new BehaviorSubject<ShowStatus>(STOPPED);
  private spec: ShowSpec | undefined = undefined;
  private following: Following | undefined = undefined;
  /** Each convergence after the one before: follows and unfollows never overlap. */
  private converging: Promise<void> = Promise.resolve();
  private readonly rendering: Subscription;

  constructor(
    private readonly obs: ObsRuntime,
    private readonly identity: DeviceIdentity
  ) {
    this.rendering = obs.rendering$.subscribe(() => void this.converge());
  }

  /** Follow the spec's show: on with the same target while it is the same show, rendered the same way. */
  execute(spec: ShowSpec): Promise<void> {
    this.spec = spec;
    return this.converge();
  }

  /** The key is absent: stop following, leaving the programme's scenes to whatever drives them now. */
  finalize(): Promise<void> {
    this.spec = undefined;
    return this.converge();
  }

  dispose(): void {
    this.spec = undefined;
    this.rendering.unsubscribe();
    void this.converge();
  }

  private converge(): Promise<void> {
    this.converging = this.converging
      .then(() => this.follow())
      .catch((error: Error) => {
        logger.error('Following the show failed: {error}', { error });
      });
    return this.converging;
  }

  /** Follows the spec's show with the renderer running now, unless it already does; or nothing, without both. */
  private async follow(): Promise<void> {
    const spec = this.spec;
    const rendering = this.obs.rendering$.value;
    if (followsAlready(this.following, spec, rendering?.key)) return;
    await this.unfollow();
    if (spec === undefined || rendering === undefined) {
      this.update({ show: spec?.id ?? null, phase: null });
      return;
    }
    const stream = showStream(spec.url, this.identity, snapshot => {
      const scene = programSceneOf(snapshot);
      this.obs.driveProgram(() => scene);
    });
    const followed = await rendering.follow(stream);
    const { target } = followed;
    const watching = target.subscribe(() => this.update({ phase: target.status.phase }));
    this.following = { show: spec, rendering: rendering.key, followed, watching };
    this.update({ show: spec.id, phase: target.status.phase });
  }

  private async unfollow(): Promise<void> {
    const following = this.following;
    this.following = undefined;
    if (following === undefined) return;
    following.watching();
    this.obs.driveProgram(undefined);
    this.update(STOPPED);
    await following.followed.stop();
  }

  private update(changes: Partial<ShowStatus>): void {
    this.status$.next({ ...this.status$.value, ...changes });
  }
}

/** Whether `following` is the spec's show, rendered as `rendering` says: nothing to do. */
function followsAlready(following: Following | undefined, spec: ShowSpec | undefined, rendering: string | undefined) {
  if (following === undefined || spec === undefined) return false;
  const { show } = following;
  return show.id === spec.id && show.url === spec.url && following.rendering === rendering;
}

/**
 * The OBS scene a snapshot goes out on: its active scene, or its first when it names none, by vignette's name for it
 * (`vignette/<show>/<scene>`, which `@strangecyan/vignette/obs` doesn't export). Undefined for a show with no scenes.
 */
function programSceneOf(snapshot: Snapshot): string | undefined {
  const scene = snapshot.activeScene ?? snapshot.scenes[0]?.id;
  return scene === undefined ? undefined : `vignette/${snapshot.id}/${scene}`;
}
