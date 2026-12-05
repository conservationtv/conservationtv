import type { ComponentProps, FC } from 'react';
import { useSuspenseQuery } from '@tanstack/react-query';
import { BroadcastIcon, TwitchLogoIcon } from '@phosphor-icons/react';
import { Link } from 'react-router';
import { cn } from '@conservationtv/ui/lib/utils';

import { Section, SectionDescription, SectionHeader, SectionHeading, SectionTitle } from '@/components/common/page';
import {
  channelWeeksOf,
  formatOnAir,
  formatViewers,
  weekChannelsOf,
  weekSubjectsOf,
  type ChannelWeek,
  type ChannelWeeks,
  type WeekChannel
} from '@/components/overview/channel-week';
import { ChannelWeekDays, ChannelWeekSparkline } from '@/components/overview/channel-week-sparkline';
import { useOrganisationId } from '@/hooks/use-organisation';
import { channelWeekQueryOptions } from '@/queries/channels';
import { topologyQueryOptions } from '@/queries/topology';

// The overview's channels: the organisation as its audience has it, a channel at a time. One row a
// channel: who it is, its week as a sparkline (viewers over when it was on air), and the week in three figures: time on
// air, the most that watched, and the mean while on air. Rows share one set of columns, so the weeks line up under the
// days named above them. Where there's no room for columns, a row stacks, and its figures carry their own labels.

/** The columns every row keeps to, where the page has room for them. */
const COLUMNS = '@2xl/page:grid-cols-[13rem_minmax(0,1fr)_14rem] @2xl/page:items-center';
/** The figures' columns, within theirs. */
const FIGURES = '@2xl/page:grid @2xl/page:grid-cols-[5.5rem_1fr_1fr] @2xl/page:gap-x-2';

/** The organisation's channels' weeks, under the signal map; nothing without channels. */
export const OverviewChannels: FC = () => {
  const organisationId = useOrganisationId();
  const channelsQuery = useSuspenseQuery({ ...topologyQueryOptions(organisationId), select: weekChannelsOf });
  if (channelsQuery.data.length === 0) return null;
  return <ChannelWeeksSection channels={channelsQuery.data} />;
};

interface ChannelWeeksSectionProps {
  channels: WeekChannel[];
}

/** The channels' weeks, read together. */
const ChannelWeeksSection: FC<ChannelWeeksSectionProps> = ({ channels }) => {
  const organisationId = useOrganisationId();
  const weeksQuery = useSuspenseQuery({
    ...channelWeekQueryOptions(organisationId, weekSubjectsOf(channels)),
    select: read => channelWeeksOf(read, channels)
  });
  const weeks = weeksQuery.data;
  return (
    <Section>
      <SectionHeader>
        <SectionHeading>
          <SectionTitle>Channels this week</SectionTitle>
          <SectionDescription>
            Who watched over the last seven days, above a rule that is solid while each channel was on air.
          </SectionDescription>
        </SectionHeading>
      </SectionHeader>
      <div className="rounded-lg border bg-card">
        <div
          aria-hidden="true"
          className={cn(
            'hidden gap-x-6 border-b px-4 pt-2.5 pb-2 text-custom-11 tracking-(--tracking-custom-label) text-custom-text-secondary @2xl/page:grid',
            COLUMNS
          )}
        >
          <span>Channel</span>
          <ChannelWeekDays weeks={weeks} />
          <div className={cn(FIGURES, 'text-right')}>
            <span>On air</span>
            <span>Peak</span>
            <span>Average</span>
          </div>
        </div>
        <ul className="divide-y">
          {weeks.weeks.map(week => (
            <li
              key={week.channel.id}
              className="first:*:rounded-t-lg last:*:rounded-b-lg @2xl/page:first:*:rounded-t-none"
            >
              <ChannelWeekRow weeks={weeks} week={week} />
            </li>
          ))}
        </ul>
      </div>
    </Section>
  );
};

interface ChannelWeekRowProps {
  weeks: ChannelWeeks;
  week: ChannelWeek;
}

/** A channel's week at a glance, opening where the channel is sent from. */
const ChannelWeekRow: FC<ChannelWeekRowProps> = ({ weeks, week }) => {
  const organisationId = useOrganisationId();
  const { channel } = week;
  const share = week.onAirSeconds / ((weeks.to - weeks.from) / 1000);
  return (
    <Link
      to={`/organisations/${organisationId}/${channel.page}`}
      aria-label={`${channel.handle} on ${channel.platformName}: ${summaryOf(week)}`}
      className={cn(
        'grid grid-cols-1 gap-x-6 gap-y-3 px-4 py-3.5 outline-none transition-colors hover:bg-foreground/[0.025] focus-visible:ring-2 focus-visible:ring-custom-focus-ring focus-visible:ring-inset',
        COLUMNS
      )}
    >
      <div className="flex min-w-0 items-center gap-3">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-md border text-custom-icon-stream [&_svg]:size-4">
          {channel.platform === 'twitch' ? <TwitchLogoIcon aria-hidden="true" /> : <BroadcastIcon aria-hidden="true" />}
        </span>
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="truncate text-custom-13 font-medium text-foreground">{channel.handle}</span>
          <ChannelStanding week={week} />
        </div>
      </div>
      <ChannelWeekSparkline weeks={weeks} week={week} />
      <dl className={cn('flex flex-wrap gap-x-6 gap-y-1', FIGURES)}>
        <Figure label="On air">
          {week.onAirSeconds >= 60 ? (
            <>
              {formatOnAir(week.onAirSeconds)}
              <span className="ml-1.5 font-normal text-custom-text-secondary">{formatShare(share)}</span>
            </>
          ) : (
            <Nothing />
          )}
        </Figure>
        {week.peak === undefined ? (
          <div
            className="text-custom-12 text-custom-text-secondary @2xl/page:col-span-2 @2xl/page:text-right"
            title={`${channel.platformName} doesn’t say how many are watching.`}
          >
            No viewer counts
          </div>
        ) : (
          <>
            <Figure label="Peak">{formatViewers(week.peak)}</Figure>
            <Figure label="Average">{week.average === undefined ? <Nothing /> : formatViewers(week.average)}</Figure>
          </>
        )}
      </dl>
    </Link>
  );
};

interface ChannelStandingProps {
  week: ChannelWeek;
}

/** Under a channel's name: that it is live, and to how many; otherwise where it is, or why its week is empty. */
const ChannelStanding: FC<ChannelStandingProps> = ({ week }) => {
  const { channel } = week;
  if (week.liveNow) {
    return (
      <span className="flex items-center gap-1.5 truncate text-custom-12 text-custom-text-secondary">
        <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-emerald-500" />
        {week.viewersNow === undefined ? 'On air now' : `Live · ${formatViewers(week.viewersNow)} watching`}
      </span>
    );
  }
  return (
    <span className="truncate text-custom-12 text-custom-text-secondary">
      {channel.platformName}
      {channel.forwardIds.length === 0
        ? ' · no broadcast sends to it'
        : week.buckets.length === 0
          ? ' · nothing sent this week'
          : ''}
    </span>
  );
};

interface FigureProps extends ComponentProps<'div'> {
  label: string;
}

/** One of the week's figures: labelled in place where rows stack, and by the column's heading where they don't. */
const Figure: FC<FigureProps> = ({ label, children, className, ...props }) => {
  return (
    <div className={cn('flex items-baseline gap-1.5 @2xl/page:justify-end', className)} {...props}>
      <dt className="text-custom-12 text-custom-text-secondary @2xl/page:sr-only">{label}</dt>
      <dd className="text-custom-13 font-medium whitespace-nowrap text-foreground tabular-nums">{children}</dd>
    </div>
  );
};

/** A figure there is nothing to say for. */
const Nothing: FC = () => {
  return <span className="font-normal text-custom-text-secondary">—</span>;
};

/** A share of the week: "19%"; under one, said so rather than as none. */
function formatShare(share: number): string {
  const percent = Math.round(share * 100);
  return percent < 1 ? '<1%' : `${percent}%`;
}

/** A channel's week in a sentence, for what can't see its sparkline. */
function summaryOf(week: ChannelWeek): string {
  if (week.onAirSeconds < 60) return 'not on air in the last seven days';
  const onAir = `on air ${formatOnAir(week.onAirSeconds)} of the last seven days`;
  if (week.peak === undefined) return onAir;
  const average = week.average === undefined ? '' : `, ${formatViewers(week.average)} on average`;
  return `${onAir}, ${formatViewers(week.peak)} viewers at its peak${average}`;
}
