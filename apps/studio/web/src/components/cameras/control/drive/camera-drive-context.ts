import { createContext, use, useEffect, useSyncExternalStore } from 'react';
import type { CameraCapabilities, CameraCommand } from '@conservationtv/cameras';
import { createStore, type EnqueueObject, type TriggerObject } from '@xstate/store';
import { useSelector } from '@xstate/store-react';

import {
  driveOf,
  driveStep,
  gamepadConnected,
  gamepadSteering,
  RESTING,
  sameSteering,
  slowdownAt,
  steeringOf,
  STILL,
  stillInputs,
  TICK_MS,
  type DriveLoop,
  type DriveStep,
  type Steering,
  type SteeringInputs,
  type SteeringSource
} from '@/components/cameras/control/drive/camera-steering';
import type { CameraClock } from '@/components/cameras/control/store/camera-store';
import { namedTasks, realClock } from '@/components/cameras/control/store/camera-tasks';

export const ZOOM_SEND_MS = 150;

interface RunOff {
  status: 'off';
}

interface RunOn {
  status: 'on';
  capabilities: CameraCapabilities;
  loop: DriveLoop;
}

export type DriveRun = RunOff | RunOn;

const OFF: DriveRun = { status: 'off' };

interface ZoomIdle {
  status: 'idle';
  sentAt: number | undefined;
}

interface ZoomDragging {
  status: 'dragging';
  to: number;
  sentAt: number | undefined;
}

export type ZoomDrag = ZoomIdle | ZoomDragging;

export interface DriveState {
  /** What each input is asking for now. A gamepad's is what its sticks said at the loop's last turn. */
  inputs: SteeringInputs;
  /** Whether a gamepad is listened to. Off, it does nothing, however it is held. */
  gamepadEnabled: boolean;
  run: DriveRun;
  zoom: ZoomDrag;
  sends: number;
  failure: string | undefined;
}

export interface DriveCamera {
  /** Whether another device holds the camera: nothing is sent it while one does. */
  locked: boolean;
  /** Where its zoom is, 0 to 1, as its agent last said: the further in, the slower it is steered. */
  zoom: number | undefined;
}

export interface DriveSight extends DriveCamera {
  /** What the gamepad's sticks ask for, whether or not it is listened to. */
  gamepad: Steering;
  /** Whether this document has the focus: without it, a gamepad steers nothing here. */
  focused: boolean;
}

export interface DriveStoreOptions {
  /** Send the camera a command through the session as it is when sent. Rejects, in words, if it isn't taken. */
  send: (command: CameraCommand) => Promise<void>;
  camera: () => DriveCamera;
  /** The real clock unless another is given. */
  clock?: CameraClock;
  /** Epoch milliseconds now: the real time unless another is given. */
  now?: () => number;
  /** What the gamepad's sticks ask for: the first connected gamepad's, unless another reader is given. */
  gamepad?: () => Steering;
  focused?: () => boolean;
  /** Listen for the window losing the focus, until what it returns is called. */
  blurs?: (blurred: () => void) => () => void;
}

interface StartedEvent {
  capabilities: CameraCapabilities | null;
}

interface TickedEvent {
  sight: DriveSight;
}

interface SteeredEvent {
  source: SteeringSource;
  steering: Steering;
}

interface GamepadSwitchedEvent {
  enabled: boolean;
}

interface ZoomDraggedEvent {
  zoom: number;
}

interface TookEvent {
  send: number;
}

interface MissedEvent extends TookEvent {
  failure: string;
}

type NoPayload = Record<never, never>;

type DriveEvents = {
  started: StartedEvent;
  stopped: NoPayload;
  ticked: TickedEvent;
  steered: SteeredEvent;
  rested: NoPayload;
  gamepadSwitched: GamepadSwitchedEvent;
  zoomDragged: ZoomDraggedEvent;
  zoomReleased: NoPayload;
  zoomDropped: NoPayload;
  took: TookEvent;
  missed: MissedEvent;
};

type DriveEnqueue = EnqueueObject<DriveState, never, DriveEvents>;
type DriveTrigger = TriggerObject<DriveEvents>;

const TICK = 'tick';
const BLUR = 'blur';

const drivable = (capabilities: CameraCapabilities | null): capabilities is CameraCapabilities =>
  capabilities !== null && capabilities.moves.includes('continuous');

const anySteering = (inputs: SteeringInputs) => steeringOf(inputs) !== STILL;

function withGamepad(state: DriveState, sight: DriveSight): SteeringInputs {
  const listening = state.gamepadEnabled && sight.focused;
  const pad = listening ? sight.gamepad : STILL;
  if (sameSteering(pad, state.inputs.gamepad)) return state.inputs;
  return { ...state.inputs, gamepad: pad };
}

function stepAt(run: RunOn, inputs: SteeringInputs, sight: DriveSight, at: number): DriveStep {
  if (sight.locked) return { loop: RESTING, command: undefined };
  const listened = steeringOf(inputs);
  const slowdown = slowdownAt(sight.zoom);
  const drive = driveOf(listened, run.capabilities, slowdown);
  return driveStep(run.loop, drive, at);
}

function realBlurs(blurred: () => void): () => void {
  window.addEventListener('blur', blurred);
  return () => window.removeEventListener('blur', blurred);
}

export function createDriveStore(options: DriveStoreOptions) {
  const clock = options.clock ?? realClock;
  const now = options.now ?? Date.now;
  const readGamepad = options.gamepad ?? gamepadSteering;
  const focused = options.focused ?? (() => document.hasFocus());
  const blurs = options.blurs ?? realBlurs;
  const tasks = namedTasks();

  const look = (): DriveSight => ({ ...options.camera(), gamepad: readGamepad(), focused: focused() });

  const armTick = (enq: DriveEnqueue) => {
    enq.effect(({ trigger }) => {
      tasks.start(TICK, () =>
        clock(TICK_MS, () => {
          tasks.stop(TICK);
          trigger.ticked({ sight: look() });
        })
      );
    });
  };

  const dispatch = (state: DriveState, enq: DriveEnqueue, command: CameraCommand): DriveState => {
    const send = state.sends + 1;
    enq.effect(({ trigger }) => void deliver(options.send, command, send, trigger));
    return { ...state, sends: send };
  };

  const halt = (state: DriveState, enq: DriveEnqueue): DriveState => {
    if (state.run.status === 'off') return state;
    enq.effect(() => tasks.stopAll());
    if (state.run.loop.status !== 'driving') return { ...state, run: OFF };
    const camera = options.camera();
    const stopped = camera.locked ? state : dispatch(state, enq, { kind: 'stop' });
    return { ...stopped, run: OFF };
  };

  const release = (state: DriveState, enq: DriveEnqueue): DriveState => {
    if (state.zoom.status !== 'dragging') return state;
    const sent = dispatch(state, enq, { kind: 'moveTo', zoom: state.zoom.to });
    return { ...sent, zoom: { status: 'idle', sentAt: now() } };
  };

  return createStore<DriveState, DriveEvents>({
    context: {
      inputs: stillInputs(),
      gamepadEnabled: true,
      run: OFF,
      zoom: { status: 'idle', sentAt: undefined },
      sends: 0,
      failure: undefined
    },
    on: {
      started: (state, event, enq) => {
        const capabilities = event.capabilities;
        if (!drivable(capabilities)) return halt(state, enq);
        if (state.run.status === 'on') return { ...state, run: { ...state.run, capabilities } };
        armTick(enq);
        enq.effect(({ trigger }) => tasks.start(BLUR, () => blurs(() => trigger.rested())));
        return { ...state, run: { status: 'on', capabilities, loop: RESTING } };
      },
      stopped: (state, _event, enq) => halt(state, enq),
      ticked: (state, event, enq) => {
        const run = state.run;
        if (run.status !== 'on') return state;
        armTick(enq);
        const sight = event.sight;
        const inputs = withGamepad(state, sight);
        const at = now();
        const step = stepAt(run, inputs, sight, at);
        if (step.command === undefined && step.loop === run.loop && inputs === state.inputs) return state;
        const sent = step.command === undefined ? state : dispatch(state, enq, step.command);
        return { ...sent, inputs, run: { ...run, loop: step.loop } };
      },
      /** An input says what it is asking for now: `STILL` once it lets go. */
      steered: (state, event) => {
        if (sameSteering(state.inputs[event.source], event.steering)) return state;
        return { ...state, inputs: { ...state.inputs, [event.source]: event.steering } };
      },
      /**
       * Every input lets go at once, the zoom slider among them: the window lost the focus mid-hold, and will never
       * hear the release. The loop stops the camera at its next turn.
       */
      rested: (state, _event, enq) => {
        const released = release(state, enq);
        if (!anySteering(released.inputs)) return released;
        return { ...released, inputs: stillInputs() };
      },
      gamepadSwitched: (state, event) => {
        if (state.gamepadEnabled === event.enabled) return state;
        const inputs = event.enabled ? state.inputs : { ...state.inputs, gamepad: STILL };
        return { ...state, gamepadEnabled: event.enabled, inputs };
      },
      zoomDragged: (state, event, enq) => {
        const sentAt = state.zoom.sentAt;
        const at = now();
        if (sentAt !== undefined && at - sentAt < ZOOM_SEND_MS) {
          return { ...state, zoom: { status: 'dragging', to: event.zoom, sentAt } };
        }
        const sent = dispatch(state, enq, { kind: 'moveTo', zoom: event.zoom });
        return { ...sent, zoom: { status: 'dragging', to: event.zoom, sentAt: at } };
      },
      zoomReleased: (state, _event, enq) => release(state, enq),
      zoomDropped: state => {
        if (state.zoom.status !== 'dragging') return state;
        return { ...state, zoom: { status: 'idle', sentAt: state.zoom.sentAt } };
      },
      took: (state, event) => {
        if (event.send !== state.sends || state.failure === undefined) return state;
        return { ...state, failure: undefined };
      },
      missed: (state, event) => {
        if (event.send !== state.sends) return state;
        return { ...state, failure: event.failure };
      }
    }
  });
}

async function deliver(
  send: DriveStoreOptions['send'],
  command: CameraCommand,
  number: number,
  trigger: DriveTrigger
): Promise<void> {
  try {
    await send(command);
  } catch (error) {
    trigger.missed({ send: number, failure: error instanceof Error ? error.message : String(error) });
    return;
  }
  trigger.took({ send: number });
}

export type DriveStore = ReturnType<typeof createDriveStore>;

export function drivingOf(state: DriveState): boolean {
  return state.run.status === 'on' && state.run.loop.status === 'driving';
}

/** Where the zoom slider is dragged to, 0 to 1, or null while it isn't. */
export function draggedZoomOf(state: DriveState): number | null {
  return state.zoom.status === 'dragging' ? state.zoom.to : null;
}

export const DriveStoreContext = createContext<DriveStore | null>(null);

function outsideDrive(): never {
  throw new Error('This is only for components under a camera’s control session (<CameraControl>).');
}

export function useDriveStore(): DriveStore {
  return use(DriveStoreContext) ?? outsideDrive();
}

/**
 * Steering as one of the loop's inputs: what it returns says what the input asks for now. The input lets go by
 * itself when the part that holds it is taken away, so a control removed mid-hold never leaves the camera turning.
 */
export function useSteer(source: SteeringSource): (steering: Steering) => void {
  const store = useDriveStore();
  useEffect(() => () => store.trigger.steered({ source, steering: STILL }), [store, source]);
  return steering => store.trigger.steered({ source, steering });
}

export function useSteering(): Steering {
  const store = useDriveStore();
  return useSelector(store, snapshot => steeringOf(snapshot.context.inputs));
}

export function useDriveFailure(): string | undefined {
  const store = useDriveStore();
  return useSelector(store, snapshot => snapshot.context.failure);
}

/** The zoom slider as an input: where it is dragged to, if it is, and how to say it is dragged and let go. */
export interface CameraZoomDrag {
  /** Where the slider is dragged to, 0 to 1, or null while it isn't. */
  dragged: number | null;
  /** Say the slider is pressed or dragged to a place, 0 to 1. */
  drag: (zoom: number) => void;
  /** Say the slider is let go. */
  release: () => void;
}

/**
 * The zoom slider, as the store has it. A slider taken away mid-drag is let go without sending anything more, so one
 * put back starts afresh.
 */
export function useZoomDrag(): CameraZoomDrag {
  const store = useDriveStore();
  const dragged = useSelector(store, snapshot => draggedZoomOf(snapshot.context));
  useEffect(() => () => store.trigger.zoomDropped(), [store]);
  return {
    dragged,
    drag: zoom => store.trigger.zoomDragged({ zoom }),
    release: () => store.trigger.zoomReleased()
  };
}

function subscribeToGamepads(changed: () => void): () => void {
  window.addEventListener('gamepadconnected', changed);
  window.addEventListener('gamepaddisconnected', changed);
  return () => {
    window.removeEventListener('gamepadconnected', changed);
    window.removeEventListener('gamepaddisconnected', changed);
  };
}

/** A gamepad, as the loop sees it, and its switch. It steers only while it is both connected and switched on. */
export interface CameraGamepad {
  connected: boolean;
  enabled: boolean;
  setEnabled: (enabled: boolean) => void;
}

export function useGamepad(): CameraGamepad {
  const store = useDriveStore();
  const enabled = useSelector(store, snapshot => snapshot.context.gamepadEnabled);
  const connected = useSyncExternalStore(subscribeToGamepads, gamepadConnected, () => false);
  return { connected, enabled, setEnabled: next => store.trigger.gamepadSwitched({ enabled: next }) };
}
