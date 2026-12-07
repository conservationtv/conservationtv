import {
  admits,
  CameraCredentialsSchema,
  CameraSettingsSchema,
  moveOf,
  type CameraCapabilities,
  type CameraCommand,
  type CameraOptionValues,
  type CameraPosition
} from '@conservationtv/cameras';
import { cameraDriver, type CameraDriver, UnsupportedCommand } from '@conservationtv/cameras/control';
import { createStore } from '@conservationtv/store';
import { BehaviorSubject, Observable } from 'rxjs';
import { z } from 'zod';
import {
  Alarms,
  CAMERA_TIMEOUT_MS,
  cameraStore,
  type CameraContext,
  type CameraStore,
  heldAgainst,
  ledgerStore,
  realTime,
  settlement,
  spentAlready,
  stateOf,
  type Time,
  toldOf,
  until
} from './camera-machine.ts';
import { type Admitted, GrantRefused } from './grants.ts';

const CameraSpecSchema = z.object({
  id: z.string(),
  settings: CameraSettingsSchema,
  credentials: CameraCredentialsSchema.optional(),
  state: z.enum(['enabled', 'locked', 'disabled'])
});
type CameraSpec = z.output<typeof CameraSpecSchema>;

export const CamerasSpecSchema = z.object({
  issuer: z.string(),
  cameras: z.array(CameraSpecSchema)
});
export type CamerasSpec = z.output<typeof CamerasSpecSchema>;

/** A camera the agent doesn't control: not one of its cameras, or not `enabled`. */
export class UnknownCamera extends Error {
  constructor(cameraId: string) {
    super(`No camera ${cameraId} is controlled here`);
    this.name = 'UnknownCamera';
  }
}

/** A command turned away because someone is at the camera's controls. */
export class CameraHeld extends Error {
  constructor() {
    super('Someone is at the camera’s controls');
    this.name = 'CameraHeld';
  }
}

export interface CameraHolder {
  peer: string;
  expiresAt: string;
}

export interface CameraControlState {
  position: CameraPosition;
  options: CameraOptionValues;
  holder: CameraHolder | null;
  observedAt: string;
}

/** A camera the agent controls, and what it can do: null while it hasn't answered. */
export interface ControlledCamera {
  id: string;
  capabilities: CameraCapabilities | null;
}

/** The runtime's status: how many cameras it controls, and who holds each that is held. */
export interface CamerasStatus {
  cameras: number;
  held: Record<string, string>;
}

/** What a camera control is built with: the real clock, timers and drivers unless told otherwise. */
export interface CameraControlOptions {
  time?: Time;
  driverOf?: (camera: CamerasSpec['cameras'][number]) => CameraDriver;
}

interface Controlled {
  id: string;
  registration: string;
  driver: CameraDriver;
  /** Everything known of it, and every change to it. */
  store: CameraStore;
  alarms: Alarms;
  reads: AbortController;
  ends: AbortController;
  watched: Observable<CameraControlState>;
  unfollow: () => void;
}

export class CameraControl {
  readonly status$ = new BehaviorSubject<CamerasStatus>({ cameras: 0, held: {} });
  private issuer = '';
  private readonly cameras = new Map<string, Controlled>();
  /**
   * Cameras let go of while they may be moving, by ID: still being sent stops (camera-machine.ts), or given up on. One
   * that comes back under a new registration is stopped by its new driver instead.
   */
  private readonly letGo = new Map<string, Controlled>();
  private readonly ledger = ledgerStore();
  private readonly time: Time;
  private readonly driverOf: (camera: CameraSpec) => CameraDriver;

  constructor(options: CameraControlOptions = {}) {
    this.time = options.time ?? realTime;
    this.driverOf = options.driverOf ?? (camera => cameraDriver(camera.settings, camera.credentials));
  }

  get grantIssuer(): string {
    return this.issuer;
  }

  /** Control the spec's enabled cameras from now on: one whose registration changed gets a new driver. */
  async apply(spec: CamerasSpec): Promise<void> {
    this.issuer = spec.issuer;
    const enabled = new Map(
      spec.cameras.filter(camera => camera.state === 'enabled').map(camera => [camera.id, camera])
    );
    for (const [id, camera] of this.cameras) {
      const next = enabled.get(id);
      if (next !== undefined && registrationOf(next) === camera.registration) continue;
      this.release(camera);
    }
    const at = this.time.now();
    for (const [id, camera] of enabled) {
      if (this.cameras.has(id)) continue;
      const controlled = this.controlled(id, camera);
      this.cameras.set(id, controlled);
      const left = this.letGo.get(id);
      if (left === undefined) continue;
      this.letGo.delete(id);
      left.store.trigger.abandoned({ at });
      const { life } = left.store.getSnapshot().context;
      const axes = life.status === 'released' ? life.moving : [];
      if (axes.length > 0) controlled.store.trigger.adopted({ axes, at });
    }
    this.derive();
  }

  /**
   * Stop controlling every camera, stopping any that is being driven: waiting up to CAMERA_TIMEOUT_MS for the stops to
   * be taken. Those that aren't are sent stops again for a while after (camera-machine.ts).
   */
  async teardown(): Promise<void> {
    for (const camera of this.cameras.values()) this.release(camera);
    const at = this.time.now();
    this.ledger.trigger.cleared({ at });
    this.derive();
    const stopped = Promise.all([...this.letGo.values()].map(camera => until(camera.store, stoppedTrying)));
    let cancel = () => {};
    const waited = new Promise<void>(resolve => (cancel = this.time.after(CAMERA_TIMEOUT_MS, resolve)));
    await Promise.race([stopped, waited]);
    cancel();
  }

  /** Stop everything at once: nothing more is said to any camera, and no timer is left set. */
  dispose(): void {
    const at = this.time.now();
    for (const camera of [...this.cameras.values(), ...this.letGo.values()]) {
      camera.store.trigger.disposed({ at });
      camera.ends.abort();
      camera.reads.abort();
    }
    this.letGo.clear();
  }

  async list(): Promise<ControlledCamera[]> {
    const cameras = [...this.cameras.values()];
    return Promise.all(
      cameras.map(async camera => {
        const capabilities = await this.capabilities(camera);
        return { id: camera.id, capabilities: capabilities ?? null };
      })
    );
  }

  /** The camera as it is now, asked of the camera. */
  async state(cameraId: string): Promise<CameraControlState> {
    const camera = this.require(cameraId);
    const { driver } = camera;
    const timeout = new AbortController();
    const cancel = this.time.after(CAMERA_TIMEOUT_MS, () => timeout.abort());
    const signal = AbortSignal.any([timeout.signal, camera.ends.signal]);
    try {
      const position = await driver.position(signal);
      const options = await driver.options(signal);
      const snapshot = camera.store.getSnapshot();
      const at = this.time.now();
      return stateOf(position, options, snapshot.context.hold, at);
    } finally {
      cancel();
    }
  }

  /** The camera's state from now on, each time it changes, starting with what it is: until unsubscribed. */
  watch(cameraId: string): Observable<CameraControlState> {
    const camera = this.require(cameraId);
    return camera.watched;
  }

  /** Carry out a command its grant admits: `GrantRefused`, `CameraHeld` or `UnsupportedCommand` otherwise. */
  async run(cameraId: string, command: CameraCommand, admitted: Admitted): Promise<void> {
    const camera = this.require(cameraId);
    const { grant, holder } = admitted;
    if (grant.cameraId !== cameraId) throw new GrantRefused('it is for another camera');
    if (!admits(grant, command)) throw new GrantRefused('it is for another command');
    await this.requireCapable(camera, command);
    const at = this.time.now();
    const { store } = camera;
    const { context } = store.getSnapshot();
    if (context.life.status !== 'controlled') throw new UnknownCamera(cameraId);
    if (heldAgainst(context.hold, holder, grant.priority, at)) throw new CameraHeld();
    if (grant.scope.kind === 'command') this.spend(admitted, at);
    const id = crypto.randomUUID();
    const settled = settlement(store, id);
    store.trigger.commanded({ id, command, peer: holder, priority: grant.priority, at });
    const outcome = await settled;
    switch (outcome.status) {
      case 'done':
        return;
      case 'held':
        throw new CameraHeld();
      case 'gone':
        throw new UnknownCamera(cameraId);
      case 'failed':
        throw outcome.error;
    }
  }

  private require(cameraId: string): Controlled {
    const camera = this.cameras.get(cameraId);
    if (camera === undefined) throw new UnknownCamera(cameraId);
    return camera;
  }

  private controlled(id: string, spec: CameraSpec): Controlled {
    const driver = this.driverOf(spec);
    const reads = new AbortController();
    const ends = new AbortController();
    const { time } = this;
    const store = cameraStore(id, { driver, time, reads: reads.signal, ends: ends.signal });
    const alarms = new Alarms(store, time);
    store.subscribe(() => alarms.sync());
    const following = store.subscribe(() => this.derive());
    const unfollow = () => following.unsubscribe();
    const watched = this.watching(store);
    return { id, registration: registrationOf(spec), driver, store, alarms, reads, ends, watched, unfollow };
  }

  /**
   * Stop the camera if it may be moving, and forget it. One that may be moving is kept among those let go of until it
   * has been stopped, which nothing here waits for: its stops go on in its store, without holding up the next apply.
   */
  private release(camera: Controlled): void {
    this.cameras.delete(camera.id);
    const at = this.time.now();
    camera.store.trigger.released({ at });
    camera.reads.abort();
    camera.unfollow();
    if (stopped(camera.store.getSnapshot().context)) return;
    this.letGo.set(camera.id, camera);
    void until(camera.store, stoppedTrying).then(context => {
      if (stopped(context) && this.letGo.get(camera.id) === camera) this.letGo.delete(camera.id);
    });
  }

  private async capabilities(camera: Controlled): Promise<CameraCapabilities | undefined> {
    const at = this.time.now();
    camera.store.trigger.capabilitiesWanted({ at });
    const context = await until(camera.store, next => next.capabilities.status !== 'asking');
    const { capabilities } = context;
    return capabilities.status === 'known' ? capabilities.capabilities : undefined;
  }

  /** Refuses a move the camera never offered, before anything is sent to it. */
  private async requireCapable(camera: Controlled, command: CameraCommand): Promise<void> {
    const move = moveOf(command);
    if (move === undefined) return;
    const capabilities = await this.capabilities(camera);
    if (capabilities !== undefined && !capabilities.moves.includes(move)) throw new UnsupportedCommand(command.kind);
  }

  /** Use up a grant that admits one command: `GrantRefused` if it already was. */
  private spend(admitted: Admitted, at: number): void {
    const { id, expiresAt } = admitted;
    const snapshot = this.ledger.getSnapshot();
    if (spentAlready(snapshot.context, id, at)) throw new GrantRefused('it has been used');
    this.ledger.trigger.spent({ id, expiresAt, at });
  }

  /**
   * The camera's state while anyone watches it, as its store tells it: the latest replayed to whoever starts
   * watching, then each that differs, until they leave or the camera is no longer controlled. The store asks the
   * camera once however many watch, and stops when the last one leaves.
   */
  private watching(store: CameraStore): Observable<CameraControlState> {
    const { time } = this;
    return new Observable<CameraControlState>(subscriber => {
      const { context } = store.getSnapshot();
      if (context.life.status !== 'controlled') {
        subscriber.complete();
        return;
      }
      let last: CameraControlState | undefined = undefined;
      const tell = (told: CameraControlState | undefined) => {
        if (told === undefined || told === last) return;
        last = told;
        subscriber.next(told);
      };
      const ended = store.on('ended', () => subscriber.complete());
      store.trigger.watcherJoined({ at: time.now() });
      const current = store.getSnapshot();
      tell(toldOf(current.context));
      const following = store.subscribe(next => tell(toldOf(next.context)));
      return () => {
        following.unsubscribe();
        ended.unsubscribe();
        store.trigger.watcherLeft({ at: time.now() });
      };
    });
  }

  /** The status, as the stores say it: published when it changes. */
  private derive(): void {
    const held: Record<string, string> = {};
    for (const [id, camera] of this.cameras) {
      const { hold } = camera.store.getSnapshot().context;
      if (hold.status === 'held') held[id] = hold.peer;
    }
    const status = { cameras: this.cameras.size, held };
    const current = this.status$.getValue();
    if (JSON.stringify(current) === JSON.stringify(status)) return;
    this.status$.next(status);
  }
}

function registrationOf(spec: CameraSpec): string {
  return JSON.stringify([spec.settings, spec.credentials]);
}

export const [withCameraControl, useCameraControl] = createStore<CameraControl>('cameraControl');

function stopped(context: CameraContext): boolean {
  return context.life.status === 'released' && context.life.moving.length === 0;
}

function stoppedTrying(context: CameraContext): boolean {
  return context.life.status === 'released';
}
