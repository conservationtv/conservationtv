import type { ComponentProps, FC } from 'react';
import { cn } from '@conservationtv/ui/lib/utils';

export type Tone = 'ok' | 'warning' | 'failing' | 'quiet';

const dotColours = {
  ok: 'bg-emerald-500',
  warning: 'bg-amber-500',
  failing: 'bg-destructive',
  quiet: 'bg-muted-foreground/40'
} satisfies Record<Tone, string>;

export interface Standing {
  tone: Tone;
  label: string;
}

export interface StatusProps extends ComponentProps<'span'> {
  tone: Tone;
}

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
