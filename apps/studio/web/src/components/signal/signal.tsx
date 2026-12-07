import { use, useEffect, useRef, type ComponentProps, type FC, type ReactNode } from 'react';
import { useSelector, useStore } from '@xstate/store-react';
import { cn } from '@conservationtv/ui/lib/utils';

import { SignalBroadcastLayerContext, type SignalBroadcastParts } from '@/components/signal/signal-broadcast-layer';
import {
  SignalFocusContext,
  SignalStoreContext,
  SignalTopologyContext,
  useSignalStore
} from '@/components/signal/signal-context';
import { signalStoreConfig } from '@/components/signal/signal-store';
import type { SignalSystem } from '@/components/signal/signal-system';
import { SignalThingsContext, type SignalThingLayer } from '@/components/signal/signal-things';
import { focusOf, topologyOf } from '@/components/signal/signal-topology';

const MAP_WIDTH_REMS = 53;

/** Rems in CSS pixels, at the document's font size, as container queries count them. */
function remsInPixels(rems: number): number {
  return rems * Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
}

export interface SignalProps {
  /** What to draw. */
  system: SignalSystem;
  defaultOpen?: string[];
  children: ReactNode;
}

/**
 * The view's root. It keeps how the view is being looked at (what's open, what's picked), works out what's wired to
 * what from the system and what's open, once, and gives both to everything inside.
 */
export const Signal: FC<SignalProps> = ({ system, defaultOpen = [], children }) => {
  const store = useStore(signalStoreConfig(defaultOpen));
  const open = useSelector(store, snapshot => snapshot.context.open);
  const picked = useSelector(store, snapshot => snapshot.context.picked);
  const topology = topologyOf(system, open);
  const focus = focusOf(topology, picked);
  return (
    <SignalStoreContext value={store}>
      <SignalTopologyContext value={topology}>
        <SignalFocusContext value={focus}>{children}</SignalFocusContext>
      </SignalTopologyContext>
    </SignalStoreContext>
  );
};

export interface SignalThingsProps {
  props: SignalThingLayer;
  children: ReactNode;
}

/**
 * Composes behaviour onto every thing on the view inside it (a channel, a broadcast, a source), over whatever's
 * composed outside it: what a press does, what a hover does. With none, a press picks.
 */
export const SignalThings: FC<SignalThingsProps> = ({ props, children }) => {
  const outer = use(SignalThingsContext);
  return <SignalThingsContext value={[...outer, props]}>{children}</SignalThingsContext>;
};

export interface SignalBroadcastLayerProps extends SignalBroadcastParts {
  children: ReactNode;
}

export const SignalBroadcastLayer: FC<SignalBroadcastLayerProps> = ({ actions, body, children }) => {
  return <SignalBroadcastLayerContext value={{ actions, body }}>{children}</SignalBroadcastLayerContext>;
};

export interface SignalCanvasProps extends ComponentProps<'div'> {}

/**
 * Where the map or the stack goes. A press on the empty page lets go of the pick. It is the container SignalWide and
 * SignalNarrow measure, so what goes in it can choose by the room it has rather than by the window, and it tells the
 * view the same (useSignalLayout), for what follows the layout outside it.
 */
export const SignalCanvas: FC<SignalCanvasProps> = ({ className, ...props }) => {
  const store = useSignalStore();
  const measured = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const canvas = measured.current;
    if (!canvas) return;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      store.trigger.measure({ wide: entry.contentRect.width >= remsInPixels(MAP_WIDTH_REMS) });
    });
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [store]);
  return (
    <div
      ref={measured}
      className={cn('@container/signal flex-1 px-4 py-6 lg:px-8 lg:py-8', className)}
      onClick={() => store.trigger.release()}
      {...props}
    />
  );
};

export interface SignalWideProps extends ComponentProps<'div'> {}

export const SignalWide: FC<SignalWideProps> = ({ className, ...props }) => {
  return <div className={cn('@max-[53rem]/signal:hidden', className)} {...props} />;
};

export interface SignalNarrowProps extends ComponentProps<'div'> {}

export const SignalNarrow: FC<SignalNarrowProps> = ({ className, ...props }) => {
  return <div className={cn('@min-[53rem]/signal:hidden', className)} {...props} />;
};
