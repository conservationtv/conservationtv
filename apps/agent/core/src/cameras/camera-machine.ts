import {
  drivenAxes,
  movedAxes,
  type CameraAxis,
  type CameraCapabilities,
  type CameraCommand,
  type CameraGrantPriority,
  type CameraOptionValues,
  type CameraPosition,
  type Drive as DriveCommand
} from '@conservationtv/cameras';
import type { CameraDriver } from '@conservationtv/cameras/control';
import { getLogger } from '@logtape/logtape';
import { createStore, type EnqueueObject, type ExtractEvents, type Store } from '@xstate/store';
import { Alarms as StateAlarms, type Time, within as withinTime } from '../time.ts';
import type { CameraControlState, CameraHolder } from './control.ts';

const logger = getLogger(['agent', 'cameras']);

export const CAMERA_TIMEOUT_MS = 5_000;
export const HOLD_MS = 15_000;
export const DRIVE_TIMEOUT_MS = 1_500;
export const WATCH_INTERVAL_MS = 1_000;
export const DRIVEN_INTERVAL_MS = 250;
export const OPTIONS_EVERY = 5;
export const RELEASE_STOPS_MS = 5 * 60_000;
const STOPPED_AXES: CameraAxis[] = ['pan', 'tilt', 'zoom'];

export { realTime, type Time } from '../time.ts';

interface Controlled {
  status: 'controlled';
}

interface Releasing {
  status: 'releasing';
  seq: number;
  axes: CameraAxis[];
  tries: number;
  retryAt: number | undefined;
  until: number;
}

interface Released {
  status: 'released';
  moving: CameraAxis[];
}

export type Life = Controlled | Releasing | Released;

interface Free {
  status: 'free';
}

interface Held {
  status: 'held';
  peer: string;
  until: number;
}

/** Who is at the camera's controls. */
export type Hold = Free | Held;

interface Idle {
  status: 'idle';
}

interface Driving {
  status: 'driving';
  since: number;
  deadline: number;
  axes: CameraAxis[];
  latest: CameraAxis[];
}

interface Stopping {
  status: 'stopping';
  seq: number;
  axes: CameraAxis[];
}

export type Drive = Idle | Driving | Stopping;

interface Unwatched {
  status: 'unwatched';
}

interface Watching {
  watchers: number;
  asks: number;
  options: CameraOptionValues;
  told: CameraControlState | undefined;
}

interface Asking extends Watching {
  status: 'asking';
  seq: number;
  stale: boolean;
}

interface Resting extends Watching {
  status: 'resting';
  since: number;
}

export type Watch = Unwatched | Asking | Resting;

interface Unknown {
  status: 'unknown';
}

interface AskingCapabilities {
  status: 'asking';
}

interface Known {
  status: 'known';
  capabilities: CameraCapabilities;
}

export type Capabilities = Unknown | AskingCapabilities | Known;

export interface CameraContext {
  id: string;
  seq: number;
  life: Life;
  hold: Hold;
  drive: Drive;
  watch: Watch;
  capabilities: Capabilities;
}

interface Done {
  status: 'done';
}

interface Failed {
  status: 'failed';
  error: unknown;
}

interface TurnedAway {
  status: 'held';
}

interface Gone {
  status: 'gone';
}

export type Outcome = Done | Failed | TurnedAway | Gone;

type Kind = CameraCommand['kind'];

export interface AtEvent {
  at: number;
}

export interface CommandedEvent extends AtEvent {
  id: string;
  command: CameraCommand;
  peer: string;
  priority: CameraGrantPriority;
}

export interface CommandSettledEvent extends AtEvent {
  id: string;
  /** Its number, in the order commands were sent. */
  seq: number;
  kind: Kind;
  /** The axes it took somewhere of its own, or stopped: a drive on them is over once the camera took it. */
  moved: CameraAxis[];
}

export interface CommandFailedEvent extends CommandSettledEvent {
  error: unknown;
}

export interface AdoptedEvent extends AtEvent {
  axes: CameraAxis[];
}

export interface HaltEvent extends AtEvent {
  seq: number;
}

export interface HaltFailedEvent extends HaltEvent {
  error: unknown;
}

export interface AnsweredEvent extends AtEvent {
  seq: number;
  position: CameraPosition;
  /** Undefined when they weren't asked for. */
  options: CameraOptionValues | undefined;
}

export interface UnansweredEvent extends AtEvent {
  seq: number;
}

export interface CapabilitiesAnsweredEvent extends AtEvent {
  capabilities: CameraCapabilities;
}

export interface CapabilitiesUnansweredEvent extends AtEvent {
  error: unknown;
}

export type CameraEvents = {
  commanded: CommandedEvent;
  commandSucceeded: CommandSettledEvent;
  commandFailed: CommandFailedEvent;
  deadlinePassed: AtEvent;
  haltSucceeded: HaltEvent;
  haltFailed: HaltFailedEvent;
  /** The hold's time came. */
  holdLapsed: AtEvent;
  watcherJoined: AtEvent;
  watcherLeft: AtEvent;
  /** The watch's rest came to its end. */
  restEnded: AtEvent;
  answered: AnsweredEvent;
  unanswered: UnansweredEvent;
  capabilitiesWanted: AtEvent;
  capabilitiesAnswered: CapabilitiesAnsweredEvent;
  capabilitiesUnanswered: CapabilitiesUnansweredEvent;
  released: AtEvent;
  disposed: AtEvent;
  adopted: AdoptedEvent;
  retryDue: AtEvent;
  abandoned: AtEvent;
};

export interface SettledEvent {
  id: string;
  outcome: Outcome;
}

export type CameraEmitted = {
  /** How a command came out. */
  settled: SettledEvent;
  ended: AtEvent;
};

/** What the store's effects reach: the camera, the time, and what calls off what is asked of the camera. */
export interface CameraIO {
  driver: CameraDriver;
  time: Time;
  /** Aborts the reads (asks, and what the camera can do) when the camera is let go of. */
  reads: AbortSignal;
  /** Aborts everything, commands and stops too, when the control is disposed of. */
  ends: AbortSignal;
}

type Enqueue = EnqueueObject<CameraContext, ExtractEvents<CameraEmitted>, CameraEvents>;

export type CameraStore = Store<CameraContext, CameraEvents, ExtractEvents<CameraEmitted>>;

const CONTROLLED: Life = { status: 'controlled' };
const RELEASED: Life = { status: 'released', moving: [] };
const leftMoving = (axes: CameraAxis[]): Life => ({ status: 'released', moving: axes });
const FREE: Hold = { status: 'free' };
const IDLE: Drive = { status: 'idle' };
const UNWATCHED: Watch = { status: 'unwatched' };
const UNKNOWN: Capabilities = { status: 'unknown' };
const DONE: Outcome = { status: 'done' };
const HELD: Outcome = { status: 'held' };
const GONE: Outcome = { status: 'gone' };

export function initialCamera(id: string): CameraContext {
  return { id, seq: 0, life: CONTROLLED, hold: FREE, drive: IDLE, watch: UNWATCHED, capabilities: UNKNOWN };
}

/** Whether a command from this peer, at this priority, is turned away for someone else holding the camera at `at`. */
export function heldAgainst(hold: Hold, peer: string, priority: CameraGrantPriority, at: number): boolean {
  if (priority === 'operator' || hold.status === 'free') return false;
  return hold.until > at && hold.peer !== peer;
}

function standing(hold: Hold, at: number): Hold {
  return hold.status === 'held' && hold.until <= at ? FREE : hold;
}

export function holderOf(hold: Hold): CameraHolder | null {
  if (hold.status === 'free') return null;
  const expiresAt = new Date(hold.until).toISOString();
  return { peer: hold.peer, expiresAt };
}

export function stateOf(position: CameraPosition, options: CameraOptionValues, hold: Hold, at: number) {
  const holder = holderOf(hold);
  const observedAt = new Date(at).toISOString();
  return { position, options, holder, observedAt } satisfies CameraControlState;
}

function saidOf(state: CameraControlState | undefined): string {
  if (state === undefined) return '';
  return JSON.stringify([state.position, state.options, state.holder?.peer]);
}

/** The state told to whoever watches the camera, if anyone does and it has answered. */
export function toldOf(context: CameraContext): CameraControlState | undefined {
  return context.watch.status === 'unwatched' ? undefined : context.watch.told;
}

function retold(context: CameraContext): CameraContext {
  const { watch, hold } = context;
  if (watch.status === 'unwatched' || watch.told === undefined) return context;
  const holder = holderOf(hold);
  const was = watch.told.holder?.peer ?? null;
  if (was === (holder?.peer ?? null)) return context;
  const told = { ...watch.told, holder };
  return { ...context, watch: { ...watch, told } };
}

function axesOf(drive: Drive): CameraAxis[] {
  return drive.status === 'idle' ? [] : drive.axes;
}

const without = (axes: readonly CameraAxis[], gone: readonly CameraAxis[]) => axes.filter(axis => !gone.includes(axis));
const union = (axes: readonly CameraAxis[], more: readonly CameraAxis[]) => [...axes, ...without(more, axes)];

function quieted(drive: Drive, seq: number, at: number, took: boolean): Drive {
  if (drive.status !== 'driving' || drive.since !== seq) return drive;
  const axes = took ? drive.axes.filter(axis => drive.latest.includes(axis)) : drive.axes;
  if (axes.length === 0) return IDLE;
  return { ...drive, axes, deadline: at + DRIVE_TIMEOUT_MS };
}

function replaced(drive: Drive, seq: number, moved: readonly CameraAxis[]): Drive {
  if (drive.status === 'idle') return drive;
  const after = drive.status === 'driving' ? drive.since : drive.seq;
  if (seq <= after) return drive;
  const axes = without(drive.axes, moved);
  return axes.length === 0 ? IDLE : { ...drive, axes };
}

/**
 * The command as it is sent: a drive names only the axes it moves and those it stops, so a move to a place on any
 * other axis carries on; a stop stops every axis, focus only while it is driven.
 */
function sentOf(command: CameraCommand, driven: readonly CameraAxis[]): CameraCommand {
  if (command.kind !== 'drive') return command;
  const named = union(drivenAxes(command), driven);
  const sent: DriveCommand = { kind: 'drive' };
  for (const axis of named) sent[axis] = command[axis] ?? 0;
  return sent;
}

function movedBy(command: CameraCommand, driven: readonly CameraAxis[]): CameraAxis[] {
  if (command.kind === 'stop') return stopAxes(driven);
  return movedAxes(command);
}

function driving(drive: Drive, sent: CameraCommand, seq: number, at: number): Drive {
  const latest = sent.kind === 'drive' ? drivenAxes(sent) : [];
  const axes = union(axesOf(drive), latest);
  if (axes.length === 0) return drive;
  return { status: 'driving', since: seq, deadline: at + CAMERA_TIMEOUT_MS + DRIVE_TIMEOUT_MS, axes, latest };
}

function leftOf(life: Life): CameraAxis[] {
  if (life.status === 'releasing') return life.axes;
  return life.status === 'released' ? life.moving : [];
}

function stopAxes(driven: readonly CameraAxis[]): CameraAxis[] {
  return union(STOPPED_AXES, driven);
}

function restOf(drive: Drive): number {
  return drive.status === 'idle' ? WATCH_INTERVAL_MS : DRIVEN_INTERVAL_MS;
}

/** What the store is to be woken for, and when (epoch milliseconds), as its state says. */
export interface CameraAlarms {
  hold?: number;
  drive?: number;
  watch?: number;
  release?: number;
}

/** Each part of the state that waits on the clock sets its own alarm, independently: a hold, a drive, a resting watch, a stop being retried. */
export function alarmsOf(context: CameraContext): CameraAlarms {
  const { hold, drive, watch } = context;
  const alarms: CameraAlarms = {};
  if (hold.status === 'held') alarms.hold = hold.until;
  if (drive.status === 'driving') alarms.drive = drive.deadline;
  if (watch.status === 'resting') alarms.watch = watch.since + restOf(drive);
  const { life } = context;
  if (life.status === 'releasing' && life.retryAt !== undefined) alarms.release = life.retryAt;
  return alarms;
}

function within<T>(time: Time, ms: number, also: AbortSignal, work: (signal: AbortSignal) => Promise<T>) {
  return withinTime(time, ms, also, work, 'The camera took too long');
}

function carry(driver: CameraDriver, command: CameraCommand, moved: CameraAxis[], signal: AbortSignal): Promise<void> {
  switch (command.kind) {
    case 'moveTo':
      return driver.moveTo(command, signal);
    case 'moveBy':
      return driver.moveBy(command, signal);
    case 'moveToPoint':
      return driver.moveToPoint(command, signal);
    case 'moveToRegion':
      return driver.moveToRegion(command, signal);
    case 'drive':
      return driver.drive(command, signal);
    case 'stop':
      return driver.stop(moved, signal);
    case 'configure':
      return driver.configure(command.key, command.value, signal);
    case 'run':
      return driver.run(command.action, signal);
  }
}

export function cameraStore(id: string, io: CameraIO): CameraStore {
  const { driver, time, reads, ends } = io;

  function halt(seq: number, axes: CameraAxis[], enq: Enqueue): void {
    enq.effect(({ trigger }) => {
      const stopped = within(time, CAMERA_TIMEOUT_MS, ends, signal => driver.stop(axes, signal));
      void stopped.then(
        () => trigger.haltSucceeded({ seq, at: time.now() }),
        error => trigger.haltFailed({ seq, error, at: time.now() })
      );
    });
  }

  function ask(context: CameraContext, watching: Watching, refresh: boolean, enq: Enqueue): CameraContext {
    const seq = context.seq + 1;
    const readOptions = refresh || watching.asks % OPTIONS_EVERY === 0;
    enq.effect(({ trigger }) => {
      const read = within(time, CAMERA_TIMEOUT_MS, reads, async signal => {
        const options = readOptions ? await driver.options(signal) : undefined;
        const position = await driver.position(signal);
        return { position, options };
      });
      void read.then(
        ({ position, options }) => trigger.answered({ seq, position, options, at: time.now() }),
        () => trigger.unanswered({ seq, at: time.now() })
      );
    });
    const { watchers, asks, options, told } = watching;
    const watch: Asking = { status: 'asking', watchers, asks: asks + 1, options, told, seq, stale: false };
    return { ...context, seq, watch };
  }

  function asked(
    context: CameraContext,
    watch: Asking,
    told: CameraControlState | undefined,
    at: number,
    enq: Enqueue
  ) {
    const { watchers, asks, options } = watch;
    if (watch.stale) return ask(context, { watchers, asks, options, told }, true, enq);
    const resting: Resting = { status: 'resting', watchers, asks, options, told, since: at };
    return { ...context, watch: resting };
  }

  function refreshed(context: CameraContext, enq: Enqueue): CameraContext {
    const { watch } = context;
    if (watch.status === 'unwatched') return context;
    if (watch.status === 'asking') return { ...context, watch: { ...watch, stale: true } };
    return ask(context, watch, true, enq);
  }

  return createStore<CameraContext, CameraEvents, CameraEmitted>({
    context: initialCamera(id),
    on: {
      commanded: (context, event, enq) => {
        const { id: commandId, command, peer, priority, at } = event;
        if (context.life.status !== 'controlled') {
          enq.emit.settled({ id: commandId, outcome: GONE });
          return context;
        }
        if (heldAgainst(context.hold, peer, priority, at)) {
          enq.emit.settled({ id: commandId, outcome: HELD });
          return context;
        }
        const seq = context.seq + 1;
        const { kind } = command;
        const now = standing(context.hold, at);
        const hold: Hold = priority === 'operator' ? { status: 'held', peer, until: at + HOLD_MS } : now;
        const driven = axesOf(context.drive);
        const sent = sentOf(command, driven);
        const moved = movedBy(command, driven);
        const drive = kind === 'drive' ? driving(context.drive, sent, seq, at) : context.drive;
        enq.effect(({ trigger }) => {
          const carried = within(time, CAMERA_TIMEOUT_MS, ends, signal => carry(driver, sent, moved, signal));
          void carried.then(
            () => trigger.commandSucceeded({ id: commandId, seq, kind, moved, at: time.now() }),
            error => trigger.commandFailed({ id: commandId, seq, kind, moved, error, at: time.now() })
          );
        });
        return retold({ ...context, seq, hold, drive });
      },
      commandSucceeded: (context, event, enq) => {
        const { id: commandId, seq, kind, at } = event;
        enq.emit.settled({ id: commandId, outcome: DONE });
        if (context.life.status !== 'controlled') return context;
        if (kind === 'drive') return { ...context, drive: quieted(context.drive, seq, at, true) };
        if (kind === 'configure' || kind === 'run') return refreshed(context, enq);
        const drive = replaced(context.drive, seq, event.moved);
        return refreshed({ ...context, drive }, enq);
      },
      commandFailed: (context, event, enq) => {
        const { id: commandId, seq, kind, error, at } = event;
        enq.emit.settled({ id: commandId, outcome: { status: 'failed', error } });
        if (context.life.status !== 'controlled' || kind !== 'drive') return context;
        return { ...context, drive: quieted(context.drive, seq, at, false) };
      },
      deadlinePassed: (context, event, enq) => {
        const { drive, life } = context;
        if (life.status !== 'controlled' || drive.status !== 'driving' || drive.deadline > event.at) return context;
        const seq = context.seq + 1;
        const { axes } = drive;
        halt(seq, axes, enq);
        return { ...context, seq, drive: { status: 'stopping', seq, axes } };
      },
      haltSucceeded: (context, event) => {
        const { drive, life } = context;
        if (life.status === 'releasing' && life.seq === event.seq) return { ...context, life: RELEASED };
        if (drive.status !== 'stopping' || drive.seq !== event.seq) return context;
        return { ...context, drive: IDLE };
      },
      haltFailed: (context, event, enq) => {
        const { seq, error, at } = event;
        const { drive, life } = context;
        const mine =
          (life.status === 'releasing' && life.seq === seq) || (drive.status === 'stopping' && drive.seq === seq);
        if (!mine) return context;
        if (life.status === 'releasing') {
          if (at >= life.until) {
            enq.effect(() =>
              logger.error('Camera {cameraId} was let go of still moving: {error}', { cameraId: id, error })
            );
            return { ...context, life: leftMoving(life.axes) };
          }
          if (life.tries === 1)
            enq.effect(() =>
              logger.error('Camera {cameraId} could not be stopped, trying again: {error}', { cameraId: id, error })
            );
          return { ...context, life: { ...life, retryAt: at + DRIVE_TIMEOUT_MS } };
        }
        enq.effect(() => logger.error('Camera {cameraId} could not be stopped: {error}', { cameraId: id, error }));
        if (drive.status !== 'stopping') return context;
        const { axes } = drive;
        return {
          ...context,
          drive: { status: 'driving', since: seq, deadline: at + DRIVE_TIMEOUT_MS, axes, latest: axes }
        };
      },
      holdLapsed: (context, event) => {
        const hold = standing(context.hold, event.at);
        if (hold === context.hold) return context;
        return retold({ ...context, hold });
      },
      watcherJoined: (context, _event, enq) => {
        const { watch, life } = context;
        if (life.status !== 'controlled') return context;
        if (watch.status !== 'unwatched') return { ...context, watch: { ...watch, watchers: watch.watchers + 1 } };
        return ask(context, { watchers: 1, asks: 0, options: {}, told: undefined }, false, enq);
      },
      watcherLeft: context => {
        const { watch } = context;
        if (watch.status === 'unwatched') return context;
        if (watch.watchers > 1) return { ...context, watch: { ...watch, watchers: watch.watchers - 1 } };
        return { ...context, watch: UNWATCHED };
      },
      restEnded: (context, event, enq) => {
        const { watch, drive } = context;
        if (watch.status !== 'resting' || watch.since + restOf(drive) > event.at) return context;
        return ask(context, watch, false, enq);
      },
      answered: (context, event, enq) => {
        const { seq, position, at } = event;
        const { watch } = context;
        if (watch.status !== 'asking' || watch.seq !== seq) return context;
        const hold = standing(context.hold, at);
        const options = event.options ?? watch.options;
        const state = stateOf(position, options, hold, at);
        const news = saidOf(state) !== saidOf(watch.told);
        const told = news ? state : watch.told;
        const next = asked({ ...context, hold }, { ...watch, options }, told, at, enq);
        return retold(next);
      },
      unanswered: (context, event, enq) => {
        const { watch } = context;
        if (watch.status !== 'asking' || watch.seq !== event.seq) return context;
        return asked(context, watch, watch.told, event.at, enq);
      },
      capabilitiesWanted: (context, _event, enq) => {
        if (context.life.status !== 'controlled' || context.capabilities.status !== 'unknown') return context;
        enq.effect(({ trigger }) => {
          const asked = within(time, CAMERA_TIMEOUT_MS, reads, signal => driver.capabilities(signal));
          void asked.then(
            capabilities => trigger.capabilitiesAnswered({ capabilities, at: time.now() }),
            error => trigger.capabilitiesUnanswered({ error, at: time.now() })
          );
        });
        return { ...context, capabilities: { status: 'asking' } };
      },
      capabilitiesAnswered: (context, event) => {
        if (context.capabilities.status !== 'asking') return context;
        return { ...context, capabilities: { status: 'known', capabilities: event.capabilities } };
      },
      capabilitiesUnanswered: (context, event, enq) => {
        if (context.capabilities.status !== 'asking') return context;
        const { error } = event;
        enq.effect(() => logger.warn('Camera {cameraId} did not say what it can do: {error}', { cameraId: id, error }));
        return { ...context, capabilities: UNKNOWN };
      },
      released: (context, event, enq) => {
        const { drive, life } = context;
        if (life.status !== 'controlled') return context;
        enq.emit.ended({ at: event.at });
        const capabilities = context.capabilities.status === 'asking' ? UNKNOWN : context.capabilities;
        const forgotten = { ...context, hold: FREE, drive: IDLE, watch: UNWATCHED, capabilities };
        if (drive.status === 'idle') return { ...forgotten, life: RELEASED };
        const { axes } = drive;
        const until = event.at + RELEASE_STOPS_MS;
        if (drive.status === 'stopping') {
          const life: Life = { status: 'releasing', seq: drive.seq, axes, tries: 1, retryAt: undefined, until };
          return { ...forgotten, life };
        }
        const seq = context.seq + 1;
        halt(seq, axes, enq);
        return { ...forgotten, seq, life: { status: 'releasing', seq, axes, tries: 1, retryAt: undefined, until } };
      },
      retryDue: (context, event, enq) => {
        const { life } = context;
        if (life.status !== 'releasing' || life.retryAt === undefined || life.retryAt > event.at) return context;
        const seq = context.seq + 1;
        halt(seq, life.axes, enq);
        return { ...context, seq, life: { ...life, seq, tries: life.tries + 1, retryAt: undefined } };
      },
      abandoned: context => {
        const { life } = context;
        if (life.status !== 'releasing') return context;
        return { ...context, life: leftMoving(life.axes) };
      },
      adopted: (context, event) => {
        if (context.life.status !== 'controlled' || context.drive.status !== 'idle') return context;
        const { axes } = event;
        const drive: Drive = { status: 'driving', since: context.seq, deadline: event.at, axes, latest: axes };
        return { ...context, drive };
      },
      disposed: (context, event, enq) => {
        if (context.life.status === 'controlled') enq.emit.ended({ at: event.at });
        const capabilities = context.capabilities.status === 'asking' ? UNKNOWN : context.capabilities;
        const life: Life = { status: 'released', moving: union(axesOf(context.drive), leftOf(context.life)) };
        return { ...context, life, hold: FREE, drive: IDLE, watch: UNWATCHED, capabilities };
      }
    }
  });
}

/** The context once it satisfies `done`: at once if it already does. */
export function until(store: CameraStore, done: (context: CameraContext) => boolean): Promise<CameraContext> {
  const snapshot = store.getSnapshot();
  if (done(snapshot.context)) return Promise.resolve(snapshot.context);
  return new Promise(resolve => {
    const following = store.subscribe(next => {
      if (!done(next.context)) return;
      following.unsubscribe();
      resolve(next.context);
    });
  });
}

export function settlement(store: CameraStore, id: string): Promise<Outcome> {
  return new Promise(resolve => {
    const following = store.on('settled', settled => {
      if (settled.id !== id) return;
      following.unsubscribe();
      resolve(settled.outcome);
    });
  });
}

type AlarmName = keyof CameraAlarms;

const ALARM_NAMES: AlarmName[] = ['hold', 'drive', 'watch', 'release'];

const RINGS = { hold: 'holdLapsed', drive: 'deadlinePassed', watch: 'restEnded', release: 'retryDue' } as const;

/**
 * The timers a camera's store is woken by, kept to what its state says (`alarmsOf`) each time it changes: an alarm
 * the state no longer wants is cancelled, and one at a new time set for it. They are the store's only timers.
 */
export class Alarms extends StateAlarms<AlarmName> {
  constructor(store: CameraStore, time: Time) {
    super(
      time,
      () => wantedOf(store),
      (name, at) => store.send({ type: RINGS[name], at })
    );
  }
}

function wantedOf(store: CameraStore): Map<AlarmName, number> {
  const snapshot = store.getSnapshot();
  const alarms = alarmsOf(snapshot.context);
  const wanted = new Map<AlarmName, number>();
  for (const name of ALARM_NAMES) {
    const at = alarms[name];
    if (at !== undefined) wanted.set(name, at);
  }
  return wanted;
}

/** The grants for one command already used, by ID, each until it would have expired anyway. */
export interface LedgerContext {
  used: Record<string, number>;
}

export interface SpentEvent extends AtEvent {
  id: string;
  expiresAt: number;
}

export type LedgerEvents = {
  /** A grant for one command is used, at `at`: those that have expired by then are forgotten. */
  spent: SpentEvent;
  cleared: AtEvent;
};

type LedgerEmitted = Record<never, never>;

/** Whether a grant for one command has been used, as of `at`. */
export function spentAlready(ledger: LedgerContext, id: string, at: number): boolean {
  const expiresAt = ledger.used[id];
  return expiresAt !== undefined && expiresAt > at;
}

export function ledgerStore() {
  return createStore<LedgerContext, LedgerEvents, LedgerEmitted>({
    context: { used: {} },
    on: {
      spent: (context, event) => {
        const { id, expiresAt, at } = event;
        const entries = Object.entries(context.used);
        const live = entries.filter(([, until]) => until > at);
        const used = Object.fromEntries(live);
        used[id] = expiresAt;
        return { used };
      },
      cleared: () => ({ used: {} })
    }
  });
}

export type LedgerStore = ReturnType<typeof ledgerStore>;
