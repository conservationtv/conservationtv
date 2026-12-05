import type { FC } from 'react';
import { WarningIcon } from '@phosphor-icons/react';

import { carrierText, observerText, reasonText, type PlanNames } from '@/components/plan/words';
import type { Leg } from '@/queries/plan';

export interface LegNoteProps {
  /** The leg the plan has for this delivery: undefined for one the plan has not caught up with. */
  leg: Leg | undefined;
  names: PlanNames;
}

/**
 * What the plan says of one delivery, under its row: who moves it, from what and to which gateway, and who reports its health, or, for one the topology
 * stops, each reason why. Nothing here is observed: how it is doing is its status, beside its name.
 */
export const LegNote: FC<LegNoteProps> = ({ leg, names }) => {
  if (leg === undefined) return null;
  if (leg.runs) {
    return (
      <p className="text-custom-12 text-muted-foreground">
        {carrierText(leg, names)} {observerText(leg, names)}
      </p>
    );
  }
  // A reason that stands until the delivery is changed makes the rest moot: fixing them would not let it run.
  const permanent = leg.reasons.filter(reason => reason.permanent);
  const reasons = permanent.length > 0 ? permanent : leg.reasons;
  return (
    <ul className="flex flex-col gap-0.5 text-custom-12 text-destructive">
      {reasons.map(reason => (
        <li key={`${reason.code}:${reason.about}`} className="flex items-start gap-1.5">
          <WarningIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span>Cannot run: {reasonText(reason, names)}</span>
        </li>
      ))}
    </ul>
  );
};
