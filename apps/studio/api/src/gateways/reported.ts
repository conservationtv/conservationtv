import { exposureSubject, type MetricDefinition } from '@conservationtv/reports';
import { trustedTransaction } from '../db/transaction.ts';
import { latestPoints } from '../services/subjects.ts';
import type { LiveDeliveries } from './provider.ts';

const REPORT_SECONDS = 45;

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
