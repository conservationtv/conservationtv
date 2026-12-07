import { createStore, type EnqueueObject } from '@xstate/store';

import { gamepadShoulder } from '@/components/cameras/control/drive/camera-steering';
import type { CameraClock } from '@/components/cameras/control/store/camera-store';
import { namedTasks, realClock } from '@/components/cameras/control/store/camera-tasks';

// A gamepad's shoulder buttons, as a page that steps between cameras hears them: L1 for the one before, R1 for the
// one after, once for each press however long it is held. A page has one of these, above any camera's control
// session, so what was held at the last look is kept across the swap the press itself makes: the button still held
// as the next camera comes on screen is not a second press.
//
// The Gamepad API says nothing as buttons change: the buttons are looked at every SHOULDER_POLL_MS, an effect kept
// under a name so that `stopped` can call it off, and each look is `polled`, carrying what was held and whether this
// document had the focus. A step is said as the emitted event `stepped`, for the page to act on. Time is the clock the
// store is made with, and the buttons and the focus are read through what it is given: the real ones, or fakes.
//
//   idle ── started ──▶ polling·held 0 ── polled: L1 or R1 held (emits `stepped` its way) ──▶ polling·held ±1
//                         ▲                                                                    │  │  ▲
//                         └──── polled: neither held, both, or the document without the focus ─┘  └──┘
//                                                         polled: the other one instead (emits `stepped` its way)
//
//   From polling: stopped ─▶ idle, the poll called off. A look that finds what the last one did changes nothing.

export const SHOULDER_POLL_MS = 50;

interface ShouldersIdle {
  status: 'idle';
}

interface ShouldersPolling {
  status: 'polling';
  held: number;
}

export interface ShoulderState {
  shoulders: ShouldersIdle | ShouldersPolling;
}

export interface ShoulderStoreOptions {
  /** The real clock unless another is given. */
  clock?: CameraClock;
  /** Which shoulder button is held: the first connected gamepad's, unless another reader is given. */
  shoulder?: () => number;
  /** Whether this document has the focus: without it, a press steps nothing here. */
  focused?: () => boolean;
}

interface PolledEvent {
  shoulder: number;
  focused: boolean;
}

interface SteppedEvent {
  by: number;
}

type NoPayload = Record<never, never>;

type ShoulderEvents = {
  started: NoPayload;
  stopped: NoPayload;
  polled: PolledEvent;
};

type ShoulderEmitted = {
  stepped: SteppedEvent;
};

interface SteppedEmitted extends SteppedEvent {
  type: 'stepped';
}

type ShoulderEnqueue = EnqueueObject<ShoulderState, SteppedEmitted, ShoulderEvents>;

const POLL = 'poll';
const IDLE: ShoulderState = { shoulders: { status: 'idle' } };

export function createShoulderStore(options: ShoulderStoreOptions = {}) {
  const clock = options.clock ?? realClock;
  const shoulder = options.shoulder ?? gamepadShoulder;
  const focused = options.focused ?? (() => document.hasFocus());
  const tasks = namedTasks();

  const armPoll = (enq: ShoulderEnqueue) => {
    enq.effect(({ trigger }) => {
      tasks.start(POLL, () =>
        clock(SHOULDER_POLL_MS, () => {
          tasks.stop(POLL);
          trigger.polled({ shoulder: shoulder(), focused: focused() });
        })
      );
    });
  };

  return createStore<ShoulderState, ShoulderEvents, ShoulderEmitted>({
    context: IDLE,
    on: {
      started: (state, _event, enq) => {
        if (state.shoulders.status !== 'idle') return state;
        armPoll(enq);
        return { shoulders: { status: 'polling', held: 0 } };
      },
      stopped: (state, _event, enq) => {
        if (state.shoulders.status === 'idle') return state;
        enq.effect(() => tasks.stopAll());
        return IDLE;
      },
      polled: (state, event, enq) => {
        if (state.shoulders.status !== 'polling') return state;
        armPoll(enq);
        const held = event.focused ? event.shoulder : 0;
        if (held === state.shoulders.held) return state;
        if (held !== 0) enq.emit.stepped({ by: held });
        return { shoulders: { status: 'polling', held } };
      }
    }
  });
}

export type ShoulderStore = ReturnType<typeof createShoulderStore>;
