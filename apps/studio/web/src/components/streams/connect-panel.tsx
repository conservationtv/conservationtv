import { isProtocol, protocolLabelOf, type Protocol } from '@conservationtv/protocols';
import { Suspense, useState, type FC } from 'react';
import { useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { CloudIcon, HardDrivesIcon } from '@phosphor-icons/react';
import { Button } from '@conservationtv/ui/components/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@conservationtv/ui/components/empty';
import {
  Item,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle
} from '@conservationtv/ui/components/item';
import { Skeleton } from '@conservationtv/ui/components/skeleton';
import { cn } from '@conservationtv/ui/lib/utils';

import { CopyButton } from '@conservationtv/ui/common/copy-button';
import { FormError } from '@/components/common/form-error';
import { Section, SectionDescription, SectionHeader, SectionHeading, SectionTitle } from '@/components/common/page';
import { StatusLabel } from '@/components/common/status';
import { LegNote } from '@/components/plan/leg-note';
import type { PlanNames } from '@/components/plan/words';
import { AddExposureDialog, type ExposureChoices } from '@/components/streams/exposure-dialogs';
import type { Delivery } from '@/components/streams/stream-detail';
import { statusLabels } from '@/components/streams/topology';
import { useOrganisationId } from '@/hooks/use-organisation';
import { usePermissionCheck } from '@/hooks/use-permission-check';
import { legsOf, planQueryOptions, type Leg } from '@/queries/plan';
import { deliveryPublishingQueryOptions, useReplaceStreamKey, type DeliveryPublishing } from '@/queries/publishing';

// Connect: how the stream gets to each of its deliveries, as the Outputs tab is how it is read from them. The plan
// (queries/plan.ts) says who carries each: where an agent or a pinned device does, there is nothing to connect, and
// the delivery is shown as it is planned; where someone outside the organisation does (an encoder, a backpack), the
// delivery gives what to paste into it, on asking, to those who may publish. Nothing here makes a delivery or a key
// by being looked at: deliveries are added as anywhere else, and a key is made on a press.

export interface ConnectPanelProps {
  deliveries: Delivery[];
  choices: ExposureChoices;
  names: PlanNames;
}

/** Each of the stream's deliveries, with what publishes it or what to publish it with. */
export const ConnectPanel: FC<ConnectPanelProps> = ({ deliveries, choices, names }) => {
  const organisationId = useOrganisationId();
  const canCreateExposures = usePermissionCheck('exposures.create');
  const { stream } = choices;
  const legsQuery = useSuspenseQuery({
    ...planQueryOptions(organisationId),
    select: plan => legsOf(plan, 'stream', stream.id)
  });
  const pushed = stream.sourceDeviceId === null;
  return (
    <Section>
      <SectionHeader>
        <SectionHeading>
          <SectionTitle>Publishing</SectionTitle>
          <SectionDescription>
            {pushed
              ? 'Nothing of the organisation’s makes this stream: it is published to. Each delivery that takes it from outside gives what to paste into an encoder, a phone’s streaming app or a backpack.'
              : 'This stream comes from a camera, so its connectors publish it and there is nothing to connect. Each delivery is shown as it is planned.'}
          </SectionDescription>
        </SectionHeading>
        {canCreateExposures && <AddExposureDialog choices={choices} />}
      </SectionHeader>
      {deliveries.length > 0 ? (
        <ItemGroup className="gap-2">
          {deliveries.map(delivery => (
            <ConnectDelivery
              key={delivery.exposure.id}
              streamId={stream.id}
              delivery={delivery}
              leg={legsQuery.data.get(delivery.exposure.id)}
              names={names}
            />
          ))}
        </ItemGroup>
      ) : (
        <Empty className="border">
          <EmptyHeader>
            <EmptyTitle>Nowhere to publish it yet</EmptyTitle>
            <EmptyDescription>
              {canCreateExposures
                ? 'Add a delivery to a gateway first: on one of your networks, on conservation.tv, or to a relay.'
                : 'An administrator adds a delivery to a gateway first: on a network, on conservation.tv, or to a relay.'}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
    </Section>
  );
};

interface ConnectDeliveryProps {
  streamId: string;
  delivery: Delivery;
  leg: Leg | undefined;
  names: PlanNames;
}

/**
 * One delivery: its gateway and status and what the plan says of it; then, for one someone outside publishes, what to
 * publish it with. One an agent or a pinned device carries is dimmed: it is there to be seen, not connected to.
 */
const ConnectDelivery: FC<ConnectDeliveryProps> = ({ streamId, delivery, leg, names }) => {
  const canPublish = usePermissionCheck('streamKeys.create');
  const external = leg?.carrier?.kind === 'external';
  const internet = delivery.gateway?.networkId === null;
  return (
    <Item variant="outline" className="flex-col flex-nowrap items-stretch gap-0 p-0">
      <div className={cn('flex items-start gap-2.5 px-5 py-3.5', !external && 'opacity-60')}>
        <ItemMedia variant="icon">{internet ? <CloudIcon /> : <HardDrivesIcon />}</ItemMedia>
        <ItemContent className="min-w-0">
          <ItemTitle className="flex-wrap">
            {delivery.name}
            <StatusLabel status={delivery.status}>{statusLabels[delivery.status]}</StatusLabel>
          </ItemTitle>
          <LegNote leg={leg} names={names} />
        </ItemContent>
      </div>
      {external && leg.runs && (
        <div className="flex flex-col gap-3 border-t border-border px-5 py-3.5">
          {canPublish ? (
            <PublishDetails streamId={streamId} exposureId={delivery.exposure.id} />
          ) : (
            <p className="text-custom-12 text-muted-foreground">
              Those who may publish are shown what to connect with here.
            </p>
          )}
        </div>
      )}
    </Item>
  );
};

interface PublishDetailsProps {
  streamId: string;
  exposureId: string;
}

/** What to publish one delivery with, read only once it is asked for: each read of it is recorded. */
const PublishDetails: FC<PublishDetailsProps> = ({ streamId, exposureId }) => {
  const [shown, setShown] = useState(false);
  if (!shown) {
    return (
      <Button variant="outline" size="sm" className="self-start" onClick={() => setShown(true)}>
        Show connection details
      </Button>
    );
  }
  return (
    <Suspense fallback={<Skeleton className="h-16 w-full" />}>
      <PublishServers streamId={streamId} exposureId={exposureId} />
    </Suspense>
  );
};

/**
 * Where an encoder takes a protocol, for those one has a service of its own for: the rest are named alone. What to
 * paste is the API's to say (`fields`), so a protocol the studio has no words for still lays out.
 */
const ENCODER_SERVICES = new Map<Protocol, string>([
  ['rtmps', 'OBS: “Custom…” service'],
  ['rtmp', 'OBS: “Custom…” service'],
  ['webrtc', 'WHIP; OBS: “WHIP” service'],
  ['srt', 'OBS: “Custom…” service'],
  ['srtla', 'bonded; Moblin, IRL Pro, BELABOX']
]);

/** What a protocol is called to its person, and where an encoder takes it. */
function protocolName(protocol: string): string {
  const label = protocolLabelOf(protocol);
  const service = isProtocol(protocol) ? ENCODER_SERVICES.get(protocol) : undefined;
  return service === undefined ? label : `${label} (${service})`;
}

/** The delivery's servers and the stream's key, as they stand, and making or replacing the key. */
const PublishServers: FC<PublishDetailsProps> = ({ streamId, exposureId }) => {
  const organisationId = useOrganisationId();
  const client = useQueryClient();
  const options = deliveryPublishingQueryOptions(organisationId, streamId, exposureId);
  const publishingQuery = useSuspenseQuery(options);
  const replace = useReplaceStreamKey(organisationId, streamId);
  const publishing = publishingQuery.data;
  const keyed = publishing.admission === 'streamKey';
  const rekey = async () => {
    await replace.mutateAsync();
    // The key is the stream's, so every delivery of it shows the new one.
    await client.invalidateQueries({ queryKey: ['publishing', organisationId, streamId] });
  };
  return (
    <>
      <PublishNote publishing={publishing} />
      {publishing.servers.length > 0 && (
        <ItemGroup className="gap-2">
          {publishing.servers.map(server => (
            <EncoderServer key={server.protocol} server={server} />
          ))}
        </ItemGroup>
      )}
      {keyed && publishing.encoders && (
        <>
          <Button variant="outline" size="sm" className="self-start" loading={replace.isPending} onClick={rekey}>
            {publishing.key === null ? 'Make a stream key' : 'Replace key'}
          </Button>
          {publishing.key !== null && (
            <p className="text-custom-12 text-muted-foreground">
              The key is the stream’s, the same at every delivery that takes one. Replacing it refuses an encoder with
              the old one from its next connection, within about half a minute.
            </p>
          )}
        </>
      )}
      <FormError error={replace.error} />
    </>
  );
};

interface PublishNoteProps {
  publishing: DeliveryPublishing;
}

/** Why there is nothing to paste, where there is nothing. */
const PublishNote: FC<PublishNoteProps> = ({ publishing }) => {
  if (publishing.servers.length > 0) return null;
  if (!publishing.encoders) {
    return (
      <p className="text-custom-12 text-muted-foreground">
        This gateway takes it only from the studio: go live from a browser, or add a delivery to a gateway an encoder
        can publish to and feed this one from it.
      </p>
    );
  }
  if (publishing.admission === 'streamKey' && publishing.key === null) {
    return (
      <p className="text-custom-12 text-muted-foreground">
        The stream has no key yet. Make one to publish it from an encoder: it lasts until it is replaced.
      </p>
    );
  }
  return (
    <p className="text-custom-12 text-muted-foreground">
      None of this gateway’s servers is known yet: they are, once a connector is running it.
    </p>
  );
};

/** Where an encoder publishes by one protocol, as the API gives it. */
type Server = DeliveryPublishing['servers'][number];

interface EncoderServerProps {
  server: Server;
}

/**
 * What to paste for one protocol: each value the API names, in the order an encoder asks for them (a server and a
 * stream key apart for OBS's RTMP, an endpoint and a bearer token for WHIP, a stream ID and a passphrase for SRT),
 * secrets hidden until shown; or the whole URL, for a protocol it names none for.
 */
const EncoderServer: FC<EncoderServerProps> = ({ server }) => (
  <Item variant="outline" className="items-start">
    <ItemContent className="min-w-0 gap-2">
      <ItemTitle>{protocolName(server.protocol)}</ItemTitle>
      {server.fields.length === 0 ? (
        <EncoderValue label="URL" value={server.url} secret />
      ) : (
        server.fields.map(field => (
          <EncoderValue key={field.name} label={field.label} value={field.value} secret={field.secret} />
        ))
      )}
    </ItemContent>
  </Item>
);

interface EncoderValueProps {
  label: string;
  value: string;
  /** Hidden until shown, as a stream key is. */
  secret?: boolean;
}

/** One value to paste into an encoder, with a button that copies it; a secret one hidden until shown. */
const EncoderValue: FC<EncoderValueProps> = ({ label, value, secret = false }) => {
  const [shown, setShown] = useState(!secret);
  return (
    <ItemDescription className="flex min-w-0 items-center gap-2 text-custom-12">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <code className="min-w-0 flex-1 truncate font-mono text-foreground">{shown ? value : '••••••••••••'}</code>
      {secret && (
        <Button variant="ghost" size="xs" onClick={() => setShown(!shown)}>
          {shown ? 'Hide' : 'Show'}
        </Button>
      )}
      <CopyButton value={value} label={`Copy ${label.toLowerCase()}`} />
    </ItemDescription>
  );
};
