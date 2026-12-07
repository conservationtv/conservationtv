import type { FC, ReactNode } from 'react';
import { useSuspenseQuery } from '@tanstack/react-query';
import { Button } from '@conservationtv/ui/components/button';
import { FieldDescription } from '@conservationtv/ui/components/field';

import { LegNote } from '@/components/plan/leg-note';
import type { PlanNames } from '@/components/plan/words';
import { useOrganisationId } from '@/hooks/use-organisation';
import { deliveryProposalQueryOptions, type DeliveryAsk } from '@/queries/plan';

export interface DeliveryProposalNoteProps {
  ask: DeliveryAsk;
  names: PlanNames;
}

export const DeliveryProposalNote: FC<DeliveryProposalNoteProps> = ({ ask, names }) => {
  const organisationId = useOrganisationId();
  const proposalQuery = useSuspenseQuery(deliveryProposalQueryOptions(organisationId, ask));
  const { leg } = proposalQuery.data;
  return (
    <div className="flex flex-col gap-1">
      <LegNote leg={leg} names={names} />
      {leg.runs && leg.carrier?.kind === 'external' && (
        <FieldDescription>What to connect with is on the stream’s Connect tab once this is saved.</FieldDescription>
      )}
    </div>
  );
};

export interface DeliveryProposalSubmitProps {
  ask: DeliveryAsk;
  loading: boolean;
  children: ReactNode;
}

export const DeliveryProposalSubmit: FC<DeliveryProposalSubmitProps> = ({ ask, loading, children }) => {
  const organisationId = useOrganisationId();
  const proposalQuery = useSuspenseQuery(deliveryProposalQueryOptions(organisationId, ask));
  return (
    <Button type="submit" loading={loading} disabled={proposalQuery.data.refusal !== null}>
      {children}
    </Button>
  );
};
