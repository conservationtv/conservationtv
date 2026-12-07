import type { ComponentProps, FC, ReactNode } from 'react';
import { CloudIcon, GlobeIcon, HardDrivesIcon, NetworkIcon } from '@phosphor-icons/react';
import {
  Item,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle
} from '@conservationtv/ui/components/item';
import { cn } from '@conservationtv/ui/lib/utils';

import { StatusLabel } from '@/components/common/status';
import type { Delivery, DeliverySection } from '@/components/streams/stream-detail';
import { statusLabels } from '@/components/streams/topology';

export const DeliveryGroup: FC<ComponentProps<'section'>> = ({ className, ...props }) => {
  return <section className={cn('flex flex-col gap-2', className)} {...props} />;
};

export interface DeliveryGroupHeadingProps {
  section: Pick<DeliverySection, 'networkId' | 'label'>;
}

export const DeliveryGroupHeading: FC<DeliveryGroupHeadingProps> = ({ section }) => {
  return (
    <h3 className="flex items-center gap-2 text-custom-13 text-foreground [&_svg]:size-4 [&_svg]:text-custom-icon-stream">
      {section.networkId === null ? <GlobeIcon aria-hidden="true" /> : <NetworkIcon aria-hidden="true" />}
      {section.label}
    </h3>
  );
};

export const DeliveryRows: FC<ComponentProps<typeof ItemGroup>> = ({ className, ...props }) => {
  return <ItemGroup className={cn('gap-2', className)} {...props} />;
};

export const DeliveryRow: FC<ComponentProps<typeof Item>> = props => {
  return <Item variant="outline" {...props} />;
};

export interface DeliverySummaryProps {
  delivery: Delivery;
  children?: ReactNode;
}

export const DeliverySummary: FC<DeliverySummaryProps> = ({ delivery, children }) => {
  const internet = delivery.gateway?.networkId === null;
  return (
    <>
      <ItemMedia variant="icon">{internet ? <CloudIcon /> : <HardDrivesIcon />}</ItemMedia>
      <ItemContent className="min-w-0">
        <ItemTitle className="flex-wrap">
          {delivery.name}
          <StatusLabel status={delivery.status}>{statusLabels[delivery.status]}</StatusLabel>
        </ItemTitle>
        {children ?? (
          <ItemDescription>
            Takes the stream from {delivery.fedBy}
            {delivery.publisher && `, sent by ${delivery.publisher}`}
          </ItemDescription>
        )}
        {delivery.recorded && <ItemDescription>Has a recorder</ItemDescription>}
      </ItemContent>
    </>
  );
};
