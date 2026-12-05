import type { FC, ReactNode } from 'react';
import { useSuspenseQuery } from '@tanstack/react-query';
import { Button } from '@conservationtv/ui/components/button';
import { FieldDescription } from '@conservationtv/ui/components/field';

import { LegNote } from '@/components/plan/leg-note';
import type { PlanNames } from '@/components/plan/words';
import { useOrganisationId } from '@/hooks/use-organisation';
import { deliveryProposalQueryOptions, type DeliveryAsk } from '@/queries/plan';

// A delivery as the plan would have it, before it is written (`organisations.plan.deliveries.propose`): what a form
// that makes or changes one shows under its fields, and what its button waits on. The API decides the proposal and
// the write by the same rules, so nothing here says what a gateway takes: a choice that could never run is shown with
// the plan's reason, and cannot be sent. Both parts read one query, so they are placed under one Suspense.
//
//   <DeliveryProposalNote ask names />    who would send it and report on it, or why it could not run
//   <DeliveryProposalSubmit ask loading>  the form's button, off while the write would be refused

export interface DeliveryProposalNoteProps {
  ask: DeliveryAsk;
  names: PlanNames;
}

/** What the plan says of the delivery asked for, and where to connect from for one a publisher sends. */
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

/** The form's submit button: off while the plan says the write would be refused. */
export const DeliveryProposalSubmit: FC<DeliveryProposalSubmitProps> = ({ ask, loading, children }) => {
  const organisationId = useOrganisationId();
  const proposalQuery = useSuspenseQuery(deliveryProposalQueryOptions(organisationId, ask));
  return (
    <Button type="submit" loading={loading} disabled={proposalQuery.data.refusal !== null}>
      {children}
    </Button>
  );
};
