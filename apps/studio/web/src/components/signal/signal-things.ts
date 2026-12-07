import { createContext, use, useEffect, useRef, type ComponentProps } from 'react';

import { useSignalStore } from '@/components/signal/signal-context';
import type { SignalStore } from '@/components/signal/signal-store';

export type SignalPathKind = 'channel' | 'broadcast' | 'camera' | 'ingest';

export type SignalColumnId = 'channels' | 'broadcasts' | 'sources';

export interface SignalPathThing {
  kind: SignalPathKind;
  id: string;
}

export interface SignalColumnThing {
  kind: 'column';
  id: SignalColumnId;
}

export interface SignalPlaceThing {
  kind: 'gateway' | 'agent';
  id: string;
}

export type SignalThing = SignalPathThing | SignalColumnThing | SignalPlaceThing;

/** Whether a thing is on the signal's path: what a press picks, and whose path can be previewed. */
export function onPath(thing: SignalThing): thing is SignalPathThing {
  return thing.kind !== 'column' && thing.kind !== 'gateway' && thing.kind !== 'agent';
}

/**
 * What a thing gets: its handlers and attributes (`onClick`, `onPointerEnter`, `aria-label`, …), as any element takes
 * them. A thing with an `onClick` is pressable, by pointer and keyboard. Not its look: the view keeps its classes.
 */
export type SignalThingProps = Omit<ComponentProps<'div'>, 'className' | 'style' | 'children'>;

/** A page's behaviour for things: from what's composed above it (`inherited`), what a thing gets now. */
export type SignalThingLayer = (thing: SignalThing, inherited: SignalThingProps) => SignalThingProps;

export const SignalThingsContext = createContext<readonly SignalThingLayer[]>([]);

function picking(store: SignalStore, thing: SignalThing): SignalThingProps {
  if (!onPath(thing)) return {};
  return { onClick: () => store.trigger.pick({ id: thing.id }) };
}

/** What this thing gets: picking (for one on the path), then each composed layer from the outermost in. */
export function useSignalThing(thing: SignalThing): SignalThingProps {
  const store = useSignalStore();
  const layers = use(SignalThingsContext);
  return layers.reduce((inherited, layer) => layer(thing, inherited), picking(store, thing));
}

// Following a path by hovering: an optional piece for a page whose press does something else.

/** How soon a thing next along previews, after one has: moving between things, it follows straight on. */
const WARM_FOR = 300;

/**
 * Hover props that pick a thing once the pointer has rested on it for `delay` milliseconds, and let go as it leaves:
 * its path, previewed. A mouse's only; a touch has no hover to rest. Moving straight on to another thing previews that
 * at once. Nothing for what isn't on the path: it has none.
 */
export function useSignalHoverPreview(delay: number): (thing: SignalThing) => SignalThingProps {
  const store = useSignalStore();
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const warmUntil = useRef(0);
  useEffect(() => () => clearTimeout(timer.current), []);
  const preview = (id: string) => {
    if (store.getSnapshot().context.picked !== id) store.trigger.pick({ id });
  };
  return thing => {
    if (!onPath(thing)) return {};
    return {
      onPointerEnter: event => {
        if (event.pointerType !== 'mouse') return;
        clearTimeout(timer.current);
        if (Date.now() < warmUntil.current) preview(thing.id);
        else timer.current = setTimeout(() => preview(thing.id), delay);
      },
      onPointerLeave: event => {
        if (event.pointerType !== 'mouse') return;
        clearTimeout(timer.current);
        if (store.getSnapshot().context.picked !== thing.id) return;
        warmUntil.current = Date.now() + WARM_FOR;
        store.trigger.release();
      }
    };
  };
}
