import type { FC } from 'react';
import { useSuspenseQuery } from '@tanstack/react-query';

import { planRuleListQueryOptions, type Leg, type PlanRule } from '@/queries/plan';

export interface LegDecisionsProps {
  leg: Leg | undefined;
}

/**
 * How a leg was decided: each rule that decided something of it, in the order they did, by what the rule decides and
 * how (`plan.rules.list`). Closed until asked for: what was decided is already said beside it (LegNote).
 */
export const LegDecisions: FC<LegDecisionsProps> = ({ leg }) => {
  const rulesQuery = useSuspenseQuery({
    ...planRuleListQueryOptions(),
    select: (rules: PlanRule[]) => new Map(rules.map(rule => [rule.id, rule]))
  });
  if (leg === undefined || leg.decisions.length === 0) return null;
  // A rule that calls others is recorded after them, so each is listed once, by the first time it decided.
  const decided = [...new Set(leg.decisions.map(decision => decision.rule))];
  return (
    <details className="text-custom-12 text-muted-foreground">
      <summary className="cursor-pointer select-none">How this was decided</summary>
      <dl className="mt-1.5 flex flex-col gap-1.5 border-l border-border pl-3">
        {decided.map(id => (
          <div key={id}>
            <dt className="text-foreground">{rulesQuery.data.get(id)?.title ?? id}</dt>
            <dd>{rulesQuery.data.get(id)?.description}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
};
