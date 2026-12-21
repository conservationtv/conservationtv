import { exposureSubject, type MetricDefinition } from '@conservationtv/reports';
import { trustedTransaction } from '../db/transaction.ts';
import { latestPoints } from '../services/subjects.ts';
import type { LiveDeliveries } from './provider.ts';

// Which deliveries are live by what an agent last reported of them, for a gateway whose own source of truth is an
// agent's reports: a MediaMTX gateway's paths, as the agent running it says they are, and a relay's stats page, as the
// agent covering it reads it. Read by trusted code, for deliveries the caller has already seen.

/**
 * How recent a report must be to say whether a delivery is live: the slowest an agent reports while nothing changes
 * (three minutes), and two of its looks (fifteen seconds each), since a quiet batch is stamped with its newest summary's
 * time, which can be a look before it is sent. A delivery that stops is news, sent within a look, so this never
 * holds a stopped one live.
 */
const REPORT_SECONDS = 210;

/**
 * Whether each delivery is live, by the last value reported of `metric` about it, a boolean one: any of its series at
 * 1. Null for one with no report so recent.
 */
export async function reportedDeliveries(
  organisationId: string,
  deliveryIds: readonly string[],
  metric: MetricDefinition
): Promise<LiveDeliveries> {
  const subjectIds = deliveryIds.map(exposureSubject);
  const { name, unit } = metric;
  const points = await trustedTransaction(
    () => latestPoints(organisationId, { subjectIds, name, unit, seconds: REPORT_SECONDS }),
    { name: 'gateway.live' }
  );
  return Object.fromEntries(
    deliveryIds.map(deliveryId => {
      const series = points.filter(point => point.subjectId === exposureSubject(deliveryId));
      return [deliveryId, series.length === 0 ? null : series.some(each => each.last >= 1)];
    })
  );
}
