import { Suspense, type FC } from 'react';
import { useSuspenseQuery } from '@tanstack/react-query';
import { CloudIcon, HardDrivesIcon } from '@phosphor-icons/react';
import { Link } from 'react-router';
import type { Stream } from '@conservationtv/studio-sdk';
import { Button } from '@conservationtv/ui/components/button';
import { Item, ItemContent, ItemGroup, ItemMedia, ItemTitle } from '@conservationtv/ui/components/item';

import { Section, SectionDescription, SectionHeader, SectionHeading, SectionTitle } from '@/components/common/page';
import { PlannedLeg } from '@/components/plan/planned-leg';
import { useOrganisationId } from '@/hooks/use-organisation';
import { usePermissionCheck } from '@/hooks/use-permission-check';
import { gatewayListQueryOptions } from '@/queries/gateways';

// A camera's stream on the camera's page: where it is delivered, and what the plan says of each delivery. A camera
// comes with its stream, so most people never need the stream's own page, which is one link away for changing where
// it goes, recording it, or reading it from outside.

export interface CameraDeliveryProps {
  /** The streams that come from the camera: one, unless more were made by hand, or none if it was removed. */
  streams: Stream[];
}

/** Where the camera's picture goes: each of its streams' deliveries, or a way to give it a stream if it has none. */
export const CameraDelivery: FC<CameraDeliveryProps> = ({ streams }) => {
  const canCreateStreams = usePermissionCheck('streams.create', 'exposures.create');
  if (streams.length === 0) {
    return (
      <Section>
        <SectionHeader>
          <SectionHeading>
            <SectionTitle>Delivery</SectionTitle>
            <SectionDescription>This camera has no stream, so its picture goes nowhere.</SectionDescription>
          </SectionHeading>
          {canCreateStreams && (
            <Button variant="outline" nativeButton={false} render={<Link to="../../streams/new" relative="path" />}>
              Add a stream
            </Button>
          )}
        </SectionHeader>
      </Section>
    );
  }
  return (
    <>
      {streams.map(stream => (
        <Section key={stream.id}>
          <SectionHeader>
            <SectionHeading>
              <SectionTitle>{streams.length === 1 ? 'Delivery' : `Delivery of ${stream.name}`}</SectionTitle>
              <SectionDescription>Where its picture goes, and who sends it there.</SectionDescription>
            </SectionHeading>
            <Button
              variant="outline"
              nativeButton={false}
              render={<Link to={`../../streams/${stream.id}`} relative="path" />}
            >
              Stream settings
            </Button>
          </SectionHeader>
          <Suspense fallback={null}>
            <StreamDeliveries stream={stream} />
          </Suspense>
        </Section>
      ))}
    </>
  );
};

interface StreamDeliveriesProps {
  stream: Stream;
}

/** The stream's deliveries, each named for its gateway, with what the plan says of it. */
const StreamDeliveries: FC<StreamDeliveriesProps> = ({ stream }) => {
  const organisationId = useOrganisationId();
  const gatewaysQuery = useSuspenseQuery(gatewayListQueryOptions(organisationId));
  if (stream.exposures.length === 0) {
    return <p className="text-custom-13 text-muted-foreground">It is delivered nowhere yet.</p>;
  }
  return (
    <ItemGroup className="gap-2">
      {stream.exposures.map(exposure => {
        // Named for its gateway, with a cloud for one off site: a gateway no longer listed still shows its plan.
        const gateway = gatewaysQuery.data.find(candidate => candidate.id === exposure.gatewayId);
        return (
          <Item key={exposure.id} variant="outline">
            <ItemMedia variant="icon">{gateway?.networkId === null ? <CloudIcon /> : <HardDrivesIcon />}</ItemMedia>
            <ItemContent className="min-w-0">
              <ItemTitle>{gateway?.name ?? 'Unknown gateway'}</ItemTitle>
              <PlannedLeg deliveryId={exposure.id} />
            </ItemContent>
          </Item>
        );
      })}
    </ItemGroup>
  );
};
