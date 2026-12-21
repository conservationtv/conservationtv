import { Suspense, type FC } from 'react';
import { useSuspenseQueries, useSuspenseQuery } from '@tanstack/react-query';
import { Link, Outlet, useSearchParams } from 'react-router';
import { ArrowRightIcon, BroadcastIcon, PlusIcon, TwitchLogoIcon } from '@phosphor-icons/react';
import type { Channel, Output } from '@conservationtv/studio-sdk';
import { Alert, AlertDescription, AlertTitle } from '@conservationtv/ui/components/alert';
import { Button } from '@conservationtv/ui/components/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@conservationtv/ui/components/empty';
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle
} from '@conservationtv/ui/components/item';

import type { Route } from './+types/channels';
import { ChannelPlatformState } from '@/components/channels/platform-state';
import { FormError } from '@/components/common/form-error';
import { BackLink, Page, PageDescription, PageHeader, PageHeading, PageTitle } from '@/components/common/page';
import { PageLoading } from '@/components/common/page-loading';
import { channelListQueryOptions, useConnectTwitch, useDeleteChannel } from '@/queries/channels';
import { organisationSetupQueryOptions } from '@/queries/organisations';
import { outputListQueryOptions } from '@/queries/outputs';
import type { RouteHandle } from '@/lib/page-prefetch';

export const meta: Route.MetaFunction = () => [{ title: 'Channels · conservation.tv studio' }];

/** What the page reads as it opens, started from a link to it before it is pressed (page-prefetch.ts). */
export const handle = {
  prefetch: ({ queryClient, params }) => {
    const { organisationId } = params;
    void queryClient.prefetchQuery(channelListQueryOptions(organisationId));
    void queryClient.prefetchQuery(outputListQueryOptions(organisationId));
  }
} satisfies RouteHandle<Route.ComponentProps['params']>;

/** What the API's Twitch callback says happened, by its `?error=`. */
const CONNECT_ERRORS = new Map([
  ['expired', 'The connection took too long, or was started by someone else. Try again.'],
  ['refused', 'Twitch didn’t give the studio access. Try again, and approve it on Twitch.']
]);
/** Any other failure: Twitch, or keeping what it gave, failed. */
const CONNECT_FAILED = 'Twitch couldn’t be reached, or didn’t answer as expected. Try again in a moment.';

/**
 * Where the organisation's outputs go out to: Twitch channels, connected on Twitch, and any RTMP(S) destination by its
 * server URL and stream key. An output's agent forwards its programme to each channel the output forwards to. Stream
 * keys are never shown again once saved: only output agents read them.
 */
const ChannelsRoute: FC<Route.ComponentProps> = ({ params }) => {
  const { organisationId } = params;
  return (
    <Page>
      <BackLink to="..">Overview</BackLink>
      <PageHeader>
        <PageHeading>
          <PageTitle>Channels</PageTitle>
          <PageDescription>
            Where outputs go out to. An output sends its programme to each channel it forwards to, and keeps them live
            with a holding picture while OBS restarts.
          </PageDescription>
        </PageHeading>
      </PageHeader>
      <ConnectOutcome />
      <Suspense fallback={null}>
        <BackToGetStarted organisationId={organisationId} />
      </Suspense>
      <div className="flex flex-wrap items-center gap-2">
        <ConnectTwitchButton organisationId={organisationId} />
        <Button variant="outline" nativeButton={false} render={<Link to="rtmp/new" />}>
          <PlusIcon />
          Add RTMP destination
        </Button>
      </div>
      <Suspense fallback={<PageLoading />}>
        <ChannelList organisationId={organisationId} />
      </Suspense>
      {/* A dialog routed over the page: adding an RTMP destination at `rtmp/new`. */}
      <Outlet />
    </Page>
  );
};

interface ChannelListProps {
  organisationId: string;
}

/** The channels, each with the outputs forwarding to it; or that there are none yet. */
const ChannelList: FC<ChannelListProps> = ({ organisationId }) => {
  const [channelsQuery, outputsQuery] = useSuspenseQueries({
    queries: [channelListQueryOptions(organisationId), outputListQueryOptions(organisationId)]
  });
  const { channels } = channelsQuery.data;
  return channels.length ? (
    <ItemGroup className="gap-2">
      {channels.map(channel => (
        <ChannelRow
          key={channel.id}
          organisationId={organisationId}
          channel={channel}
          outputs={outputsQuery.data.filter(output =>
            output.forwards.some(forward => forward.channelId === channel.id)
          )}
        />
      ))}
    </ItemGroup>
  ) : (
    <Empty className="border">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <BroadcastIcon />
        </EmptyMedia>
        <EmptyTitle>No channels yet</EmptyTitle>
        <EmptyDescription>Connect a Twitch channel, or add an RTMP destination, to send an output to.</EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
};

export default ChannelsRoute;

interface BackToGetStartedProps {
  organisationId: string;
}

/**
 * While getting started is at connecting channels, the way back to it: connecting Twitch comes back here, from Twitch,
 * rather than to where it was started.
 */
const BackToGetStarted: FC<BackToGetStartedProps> = ({ organisationId }) => {
  const { data: setup } = useSuspenseQuery(organisationSetupQueryOptions(organisationId));
  if (setup.step !== 'channels') return null;
  return (
    <div>
      <Button nativeButton={false} render={<Link to="../get-started" relative="path" />}>
        Back to getting started
        <ArrowRightIcon />
      </Button>
    </div>
  );
};

/** The outcome of connecting Twitch, which the API's callback returns with; dismissed by clearing it from the URL. */
const ConnectOutcome: FC = () => {
  const [search, setSearch] = useSearchParams();
  const error = search.get('error');
  const connected = search.get('connected');
  if (!error && !connected) return null;
  const dismiss = () => setSearch({}, { replace: true });
  const message = error ? (CONNECT_ERRORS.get(error) ?? CONNECT_FAILED) : undefined;
  return (
    <Alert variant={error ? 'destructive' : 'default'}>
      <TwitchLogoIcon />
      <AlertTitle>{error ? 'Couldn’t connect Twitch' : 'Twitch connected'}</AlertTitle>
      <AlertDescription>
        {message ?? 'An output forwarded to it goes out to it whenever the output is running.'}{' '}
        <button type="button" className="underline underline-offset-2" onClick={dismiss}>
          Dismiss
        </button>
      </AlertDescription>
    </Alert>
  );
};

interface ConnectTwitchButtonProps {
  organisationId: string;
}

const ConnectTwitchButton: FC<ConnectTwitchButtonProps> = ({ organisationId }) => {
  const connect = useConnectTwitch(organisationId);
  return (
    <div className="flex flex-col gap-1">
      <Button loading={connect.isPending} onClick={() => connect.mutate()}>
        <TwitchLogoIcon />
        Connect Twitch
      </Button>
      <FormError error={connect.error} />
    </div>
  );
};

interface ChannelRowProps {
  organisationId: string;
  channel: Channel;
  /** The outputs forwarded to it, on or off. */
  outputs: Output[];
}

/** A channel: what it is, what its platform last said of it, the outputs that go out on it, and removing it. */
const ChannelRow: FC<ChannelRowProps> = ({ organisationId, channel, outputs }) => {
  const remove = useDeleteChannel(organisationId);
  return (
    <Item variant="outline">
      <ItemMedia variant="icon">{channel.kind === 'twitch' ? <TwitchLogoIcon /> : <BroadcastIcon />}</ItemMedia>
      <ItemContent>
        <ItemTitle className="flex-wrap">
          {channel.name}
          <Suspense fallback={null}>
            <ChannelPlatformState channelId={channel.id} />
          </Suspense>
        </ItemTitle>
        <ItemDescription>
          {channel.kind === 'twitch' && channel.externalLogin
            ? `twitch.tv/${channel.externalLogin}`
            : 'RTMP destination'}
        </ItemDescription>
        <ChannelOutputs channelId={channel.id} outputs={outputs} />
        <FormError error={remove.error} />
      </ItemContent>
      <ItemActions>
        <Button variant="ghost" size="sm" loading={remove.isPending} onClick={() => remove.mutate(channel.id)}>
          Remove
        </Button>
      </ItemActions>
    </Item>
  );
};

interface ChannelOutputsProps {
  channelId: string;
  /** The outputs forwarded to the channel. */
  outputs: Output[];
}

/** Which outputs go out on the channel, each opening its page, and which of them have it switched off. */
const ChannelOutputs: FC<ChannelOutputsProps> = ({ channelId, outputs }) => {
  if (outputs.length === 0) {
    return <ItemDescription>No output goes out on it. Add it to an output from the output’s page.</ItemDescription>;
  }
  return (
    <ItemDescription>
      On{' '}
      {outputs.map((output, index) => {
        const enabled = output.forwards.some(forward => forward.channelId === channelId && forward.enabled);
        return (
          <span key={output.id}>
            {index > 0 && ', '}
            <Link
              to={`../outputs/${output.id}`}
              relative="path"
              className="text-foreground underline underline-offset-2"
            >
              {output.name}
            </Link>
            {!enabled && ' (off)'}
          </span>
        );
      })}
    </ItemDescription>
  );
};
