import type { FC, ReactNode } from 'react';
import { cn } from '@conservationtv/ui/lib/utils';

import { PRESSABLE, pressable } from '@/components/signal/signal-press';
import { useSignalThing, type SignalThing } from '@/components/signal/signal-things';

export interface SignalPlaceProps {
  /** What it stands for, for a page to compose behaviour onto: a column's name, say. */
  thing: SignalThing;
  className?: string;
  children: ReactNode;
}

/**
 * Something drawn around the path that a page can make pressable (a column's name, a network's agent): plain text
 * until a page composes a press onto it (useSignalThing), then pressable by pointer and keyboard.
 */
export const SignalPlace: FC<SignalPlaceProps> = ({ thing, className, children }) => {
  const { onClick, onKeyDown, ...props } = useSignalThing(thing);
  return (
    <div
      {...props}
      {...pressable(onClick, onKeyDown)}
      className={cn(onClick && [PRESSABLE, 'rounded-sm hover:text-foreground'], className)}
    >
      {children}
    </div>
  );
};
