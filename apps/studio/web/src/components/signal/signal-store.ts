import type { StoreFromStoreConfig } from '@xstate/store';

interface SignalView {
  open: string[];
  /** A thing whose path stays in full while the rest fades. */
  picked: string | null;
  wide: boolean;
}

interface ToggleEvent {
  depth: number;
  id: string;
}

interface PickEvent {
  id: string;
}

interface MeasureEvent {
  wide: boolean;
}

/** `open` is what's open to begin with. */
export function signalStoreConfig(open: string[]) {
  const context: SignalView = { open, picked: null, wide: true };
  return {
    context,
    on: {
      toggle: (view: SignalView, event: ToggleEvent): SignalView => {
        const above = view.open.slice(0, event.depth);
        return { ...view, open: view.open[event.depth] === event.id ? above : [...above, event.id] };
      },
      pick: (view: SignalView, event: PickEvent): SignalView => ({
        ...view,
        picked: view.picked === event.id ? null : event.id
      }),
      release: (view: SignalView): SignalView => ({ ...view, picked: null }),
      measure: (view: SignalView, event: MeasureEvent): SignalView =>
        view.wide === event.wide ? view : { ...view, wide: event.wide }
    }
  };
}

export type SignalStore = StoreFromStoreConfig<ReturnType<typeof signalStoreConfig>>;
