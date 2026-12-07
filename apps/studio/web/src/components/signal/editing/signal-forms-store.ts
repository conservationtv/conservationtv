import { createContext, use } from 'react';
import type { StoreFromStoreConfig } from '@xstate/store';
import { useSelector } from '@xstate/store-react';

import type { SignalThing } from '@/components/signal/signal-things';

/** Something there is, by what it is and which. */
interface ExistingTarget<Kind extends string> {
  kind: Kind;
  id: string;
}

/** Something to add. */
interface NewTarget<Kind extends string> {
  kind: Kind;
}

interface NewCameraTarget {
  kind: 'add-camera';
  network: string;
}

export type SignalTarget =
  | SignalThing
  | ExistingTarget<'network'>
  | ExistingTarget<'subgroup'>
  | NewTarget<'add-channel'>
  | NewTarget<'add-broadcast'>
  | NewTarget<'add-source'>
  | NewTarget<'add-network'>
  | NewTarget<'add-ingest'>
  | NewCameraTarget;

/** A target as one word: the same for the same thing, different for any other. */
export const targetKey = (target: SignalTarget) => `${target.kind}-${'id' in target ? target.id : ''}`;

interface SignalFormsState {
  target: SignalTarget | null;
  shown: boolean;
}

interface OpenEvent {
  target: SignalTarget;
}

const initial: SignalFormsState = { target: null, shown: false };

export const signalFormsStoreConfig = {
  context: initial,
  on: {
    open: (state: SignalFormsState, event: OpenEvent): SignalFormsState => ({
      ...state,
      target: event.target,
      shown: true
    }),
    /** Put it away. */
    close: (state: SignalFormsState): SignalFormsState => ({ ...state, shown: false })
  }
};

export type SignalFormsStore = StoreFromStoreConfig<typeof signalFormsStoreConfig>;

export const SignalFormsContext = createContext<SignalFormsStore | null>(null);

export function useSignalForms(): SignalFormsStore {
  const store = use(SignalFormsContext);
  if (!store) throw new Error('A signal form part is outside <SignalForms>');
  return store;
}

export function useOpenSignalForm(): (target: SignalTarget) => void {
  const store = useSignalForms();
  return target => store.trigger.open({ target });
}

export function useSignalFormsState(): SignalFormsState {
  const store = useSignalForms();
  const target = useSelector(store, snapshot => snapshot.context.target);
  const shown = useSelector(store, snapshot => snapshot.context.shown);
  return { target, shown };
}

/**
 * The target one form is for. The surface gives each form its own, so a form on its way out goes on showing what it
 * showed, whatever has been put up since.
 */
export const SignalFormTargetContext = createContext<SignalTarget | null>(null);

export function useSignalFormTarget(): SignalTarget | null {
  return use(SignalFormTargetContext);
}
