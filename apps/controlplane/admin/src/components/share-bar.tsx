import type { FC } from 'react';
import { cn } from '@conservationtv/ui/lib/utils';

import { formatShare } from '@/lib/format';

/** Where a share sits along the bar, as a CSS percentage. */
const along = (share: number) => `${Math.min(100, Math.max(0, share * 100))}%`;

/** The fill's colour for a share against its limits: red over the hard one, amber over the soft one. */
function fillColour(share: number, soft?: number, hard?: number): string {
  if (hard !== undefined && share > hard) return 'bg-destructive';
  if (soft !== undefined && share > soft) return 'bg-amber-500';
  return 'bg-emerald-500';
}

export interface ShareBarProps {
  /** What the bar measures, for those who cannot see it: "CPU". */
  label: string;
  /** The share in use, as a fraction of the whole. */
  share: number;
  /** The limits it is held to, as fractions; a bar without them has no ticks and stays green. */
  soft?: number;
  hard?: number;
}

/**
 * A share of something a machine has (its CPU, its memory) in use: the bar fills to the share, with ticks at its soft
 * limit (placement prefers relays under it) and its hard one (nothing is placed on a relay past it), and turns amber
 * and red past each.
 */
export const ShareBar: FC<ShareBarProps> = ({ label, share, soft, hard }) => {
  const limits =
    soft === undefined || hard === undefined ? '' : ` of ${formatShare(soft)} soft, ${formatShare(hard)} hard`;
  const text = `${formatShare(share)}${limits}`;
  return (
    <div className="flex min-w-24 flex-col gap-1" title={text}>
      <div
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={1}
        aria-valuenow={share}
        aria-valuetext={text}
        className="relative h-2 overflow-hidden rounded-full bg-muted"
      >
        <div
          className={cn('absolute inset-y-0 left-0 rounded-full', fillColour(share, soft, hard))}
          style={{ width: along(share) }}
        />
        {soft === undefined ? null : (
          <div className="absolute inset-y-0 w-px bg-amber-600/80" style={{ left: along(soft) }} />
        )}
        {hard === undefined ? null : (
          <div className="absolute inset-y-0 w-px bg-destructive" style={{ left: along(hard) }} />
        )}
      </div>
      <span className="text-[0.6875rem] text-custom-text-secondary tabular-nums">{formatShare(share)}</span>
    </div>
  );
};
