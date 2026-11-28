import type { ComponentProps, FC } from 'react';
import { cn } from '@conservationtv/ui/lib/utils';

// How something is doing, as a dot and a word, as the studio shows it (apps/studio/web/src/components/common/status.tsx).

export type Tone = 'ok' | 'warning' | 'failing' | 'quiet';

const dotColours = {
  ok: 'bg-emerald-500',
  warning: 'bg-amber-500',
  failing: 'bg-destructive',
  quiet: 'bg-muted-foreground/40'
} satisfies Record<Tone, string>;

/** A state as it is shown: its tone, and the words beside the dot. */
export interface Standing {
  tone: Tone;
  label: string;
}

export interface StatusProps extends ComponentProps<'span'> {
  tone: Tone;
}

/** A dot and what it means, written by the caller: `<Status tone="ok">Within budget</Status>`. */
export const Status: FC<StatusProps> = ({ tone, className, children, ...props }) => {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 text-custom-12 whitespace-nowrap',
        tone === 'failing' ? 'text-destructive' : 'text-custom-text-secondary',
        className
      )}
      {...props}
    >
      <span aria-hidden="true" className={cn('inline-block size-1.5 shrink-0 rounded-full', dotColours[tone])} />
      {children}
    </span>
  );
};
