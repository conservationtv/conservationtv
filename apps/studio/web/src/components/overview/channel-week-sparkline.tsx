import { useState, type FC, type PointerEvent } from 'react';
import { cn } from '@conservationtv/ui/lib/utils';

import {
  bucketAt,
  formatMoment,
  formatViewers,
  weekDaysOf,
  weekRunsOf,
  type ChannelWeek,
  type ChannelWeeks,
  type WeekBucket,
  type WeekRun
} from '@/components/overview/channel-week';

// A channel's week as a sparkline: its viewers as a line over a faint fill, on a scale of its own that fits its
// highest quarter hour (the peak beside it says what that is), above a rule that is solid while it was on air. A
// channel whose platform counts nobody has the rule alone. Drawn in the text's ink, as one series needs no colour.

/** The drawing's box: stretched to the width it is given, so strokes are kept from scaling. */
const WIDTH = 1000;
const HEIGHT = 40;
/** Where the viewers' line may reach, and where it stands. */
const PLOT_TOP = 3;
const PLOT_BASE = 30;
/** The rule that says when it was on air. */
const RULE_TOP = 35;
const RULE_HEIGHT = 3;

/** A bucket's viewers, where there is something to draw: counted, and either watched or on air. */
function drawnViewers(bucket: WeekBucket): number | undefined {
  if (bucket.viewers === undefined) return undefined;
  return bucket.viewers > 0 || bucket.live > 0 ? bucket.viewers : undefined;
}

/** A bucket's time on air, where it had any. */
function drawnLive(bucket: WeekBucket): number | undefined {
  return bucket.live > 0 ? bucket.live : undefined;
}

const round = (value: number) => Math.round(value * 100) / 100;

/** A run of viewers as steps, a bucket wide each: the line along their tops. */
function linePath(run: WeekRun, bucketWidth: number, top: number): string {
  return run.values
    .map((value, index) => {
      const x = run.start * WIDTH + index * bucketWidth;
      const y = PLOT_BASE - (value / top) * (PLOT_BASE - PLOT_TOP);
      const end = Math.min(x + bucketWidth, run.end * WIDTH);
      return `${index === 0 ? 'M' : 'L'}${round(x)},${round(y)}H${round(end)}`;
    })
    .join('');
}

/** The run's line, closed down to where it stands: what is filled beneath it. */
function areaPath(run: WeekRun, bucketWidth: number, top: number): string {
  return `${linePath(run, bucketWidth, top)}V${PLOT_BASE}H${round(run.start * WIDTH)}Z`;
}

/** What a moment of the week says, under the pointer. */
function readingOf(bucket: WeekBucket | undefined): string {
  if (bucket === undefined) return 'Nothing reported';
  if (bucket.live === 0) return 'Off air';
  if (bucket.viewers === undefined) return 'On air';
  return `${formatViewers(bucket.viewers)} watching`;
}

export interface ChannelWeekSparklineProps {
  weeks: ChannelWeeks;
  week: ChannelWeek;
  className?: string;
}

/** A channel's week: its viewers over when it was on air. Resting the pointer on it reads the quarter hour beneath. */
export const ChannelWeekSparkline: FC<ChannelWeekSparklineProps> = ({ weeks, week, className }) => {
  // Where the pointer is across it, from 0 to 1.
  const [pointer, setPointer] = useState<number | undefined>(undefined);
  const span = weeks.to - weeks.from;
  const bucketWidth = ((weeks.step * 1000) / span) * WIDTH;
  const viewerRuns = weekRunsOf(weeks, week.buckets, drawnViewers);
  const liveRuns = weekRunsOf(weeks, week.buckets, drawnLive);
  const top = Math.max(1, ...viewerRuns.flatMap(run => run.values));
  // The days' edges within the week: the first day starts where the week does, which isn't drawn.
  const midnights = weekDaysOf(weeks.from, weeks.to)
    .slice(1)
    .map(day => day.start);

  const at = pointer === undefined ? undefined : weeks.from + pointer * span;
  const bucket = at === undefined ? undefined : bucketAt(weeks, week.buckets, at);

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    if (box.width === 0) return;
    setPointer(Math.min(Math.max((event.clientX - box.left) / box.width, 0), 1));
  };

  return (
    <div
      className={cn('relative h-10 touch-pan-y text-foreground', className)}
      onPointerMove={onPointerMove}
      onPointerLeave={() => setPointer(undefined)}
    >
      <svg
        aria-hidden="true"
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        preserveAspectRatio="none"
        className="size-full overflow-visible"
      >
        {midnights.map(start => (
          <line
            key={start}
            x1={start * WIDTH}
            x2={start * WIDTH}
            y1={0}
            y2={RULE_TOP + RULE_HEIGHT}
            className="stroke-border"
            strokeWidth={1}
            strokeDasharray="1 3"
            vectorEffect="non-scaling-stroke"
          />
        ))}
        {viewerRuns.map(run => (
          <g key={run.start}>
            <path d={areaPath(run, bucketWidth, top)} fill="currentColor" fillOpacity={0.09} />
            <path
              d={linePath(run, bucketWidth, top)}
              fill="none"
              stroke="currentColor"
              strokeOpacity={0.8}
              strokeWidth={1.25}
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
            />
          </g>
        ))}
        <rect x={0} y={RULE_TOP + 1} width={WIDTH} height={1} className="fill-border" />
        {liveRuns.map(run => (
          <rect
            key={run.start}
            x={round(run.start * WIDTH)}
            y={RULE_TOP}
            width={round(Math.max((run.end - run.start) * WIDTH, 1))}
            height={RULE_HEIGHT}
            fill="currentColor"
            fillOpacity={0.62}
          />
        ))}
      </svg>
      {pointer !== undefined && at !== undefined && (
        <>
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 w-px bg-foreground/35"
            style={{ left: `${pointer * 100}%` }}
          />
          <div
            aria-hidden="true"
            className="pointer-events-none absolute bottom-full z-10 mb-1 -translate-x-1/2 rounded-md bg-custom-tooltip px-2 py-1 text-custom-11 whitespace-nowrap text-custom-tooltip-foreground tabular-nums shadow-sm"
            style={{ left: `clamp(4.5rem, ${pointer * 100}%, calc(100% - 4.5rem))` }}
          >
            <span className="opacity-70">{formatMoment(at)}</span>
            <span className="mx-1.5 opacity-40">·</span>
            <span className="font-medium">{readingOf(bucket)}</span>
          </div>
        </>
      )}
    </div>
  );
};

export interface ChannelWeekDaysProps {
  weeks: ChannelWeeks;
  className?: string;
}

/** The week's days, named over where each falls in the sparklines beneath; a part day too short for its name has none. */
export const ChannelWeekDays: FC<ChannelWeekDaysProps> = ({ weeks, className }) => {
  const days = weekDaysOf(weeks.from, weeks.to);
  return (
    <div aria-hidden="true" className={cn('relative h-4', className)}>
      {days
        .filter(day => day.end - day.start > 0.06)
        .map(day => (
          <span
            key={day.start}
            className="absolute top-0 -translate-x-1/2"
            style={{ left: `${((day.start + day.end) / 2) * 100}%` }}
          >
            {day.label}
          </span>
        ))}
    </div>
  );
};
