import type { FC } from 'react';
import { useSuspenseQueries } from '@tanstack/react-query';

import { LegDecisions } from '@/components/plan/leg-decisions';
import { LegNote } from '@/components/plan/leg-note';
import { useOrganisationId } from '@/hooks/use-organisation';
import { deviceListQueryOptions } from '@/queries/devices';
import { outputListQueryOptions } from '@/queries/outputs';
import { planQueryOptions } from '@/queries/plan';

export interface PlannedLegProps {
  /** The delivery the leg arrives as: an exposure's, a preview's or a forward's ID. */
  deliveryId: string;
}

/**
 * What the plan says of one delivery, wherever a row for it is drawn: who carries and watches it, or why it cannot
 * run, and how that was decided. It reads the plan and the names it needs from the cache, so a row only places it.
 */
export const PlannedLeg: FC<PlannedLegProps> = ({ deliveryId }) => {
  const organisationId = useOrganisationId();
  const [planQuery, devicesQuery, outputsQuery] = useSuspenseQueries({
    queries: [
      planQueryOptions(organisationId),
      deviceListQueryOptions(organisationId),
      outputListQueryOptions(organisationId)
    ]
  });
  const leg = planQuery.data.legs.find(candidate => candidate.id === deliveryId);
  const names = new Map([
    ...devicesQuery.data.map(device => [device.id, device.name] as const),
    ...outputsQuery.data.map(output => [output.id, output.name] as const),
    ...planQuery.data.gateways.map(gateway => [gateway.id, gateway.name] as const)
  ]);
  return (
    <>
      <LegNote leg={leg} names={names} />
      <LegDecisions leg={leg} />
    </>
  );
};
