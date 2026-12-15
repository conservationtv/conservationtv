import type { FC } from 'react';
import { cn } from '@conservationtv/ui/lib/utils';

import type { Relay } from '@/queries/relays';
import { formatKbps } from '@/lib/format';

const fillColours = {
  ok: 'bg-emerald-500',
  over_soft: 'bg-amber-500',
  over_hard: 'bg-destructive',
  silent: 'bg-muted-foreground/40',
  isolated: 'bg-muted-foreground/40',
  draining: 'bg-muted-foreground/40'
} satisfies Record<Relay['state'], string>;

/** Where a value sits along the bar, as a CSS percentage of its full scale. */
const along = (value: number, scale: number) => `${Math.min(100, (value / scale) * 100)}%`;

export interface LoadBarProps {
  relay: Relay;
}

/**
 * A relay's expected load against its budgets: the bar fills to the load, coloured by its state, with ticks at the soft
 * budget (placement prefers relays under it) and the hard one (placement passes over a relay past it). It is scaled to
 * the relay's capacity, or further where a budget or the load is beyond it.
 */
export const LoadBar: FC<LoadBarProps> = ({ relay }) => {
  const scale = Math.max(relay.capacity_kbps, relay.hard_budget_kbps, relay.load_kbps, 1);
  const label = `${formatKbps(relay.load_kbps)} of ${formatKbps(relay.soft_budget_kbps)} soft, ${formatKbps(relay.hard_budget_kbps)} hard`;
  return (
    <div className="flex min-w-40 flex-col gap-1" title={label}>
      <div
        role="meter"
        aria-label="Load"
        aria-valuemin={0}
        aria-valuemax={relay.hard_budget_kbps}
        aria-valuenow={relay.load_kbps}
        aria-valuetext={label}
        className="relative h-2 overflow-hidden rounded-full bg-muted"
      >
        <div
          className={cn('absolute inset-y-0 left-0 rounded-full', fillColours[relay.state])}
          style={{ width: along(relay.load_kbps, scale) }}
        />
        <div
          className="absolute inset-y-0 w-px bg-amber-600/80"
          style={{ left: along(relay.soft_budget_kbps, scale) }}
        />
        <div
          className="absolute inset-y-0 w-px bg-destructive"
          style={{ left: along(relay.hard_budget_kbps, scale) }}
        />
      </div>
      <span className="text-[0.6875rem] text-custom-text-secondary tabular-nums">{formatKbps(relay.load_kbps)}</span>
    </div>
  );
};
