import { and, eq, inArray } from 'drizzle-orm';
import { exposures, gateways } from '../db/schema.ts';
import { trustedTransaction, useDB } from '../db/transaction.ts';
import { BUILTIN_GATEWAYS, gatewayProvider, isBuiltinGateway } from '../gateways/index.ts';
import type { Settings } from '../topology/settings.ts';

// The one place where what admits a stream changes (docs/shows.md, Stream keys): every path that replaces or removes a
// stream's key, or drops a member's personal streams' keys once they may no longer publish, says so here once its
// transaction is committed. Each gateway that delivers those streams and admits encoders by secrets of its own
// (`admission: own`) replaces them, through its provider's `credentialsChanged` (src/gateways/provider.ts). A gateway
// admitting by the stream's key needs nothing: the agent running it is told the new key's digest by its next
// configuration. Whatever publishes a delivery onward learns of it from its configuration too, by the publisher's
// `credentials` revision (src/configuration/plan), and asks for a credential again.

/** One delivery of the streams, with its gateway as its provider is asked of it. */
interface ChangedDelivery {
  id: string;
  gatewayId: string;
  streamId: string;
  kind: string;
  settings: Settings;
}

/** The streams' deliveries and their gateways: trusted code, since the hooks run for whoever changed the key. */
async function selectDeliveries(organisationId: string, streamIds: readonly string[]): Promise<ChangedDelivery[]> {
  const db = useDB({ trusted: true });
  const rows = await db
    .select({
      id: exposures.id,
      gatewayId: exposures.gatewayId,
      streamId: exposures.streamId,
      kind: gateways.kind,
      settings: gateways.settings
    })
    .from(exposures)
    .leftJoin(gateways, eq(gateways.id, exposures.gatewayId))
    .where(and(eq(exposures.organisationId, organisationId), inArray(exposures.streamId, [...streamIds])))
    .orderBy(exposures.id);
  return rows.flatMap(row => {
    if (isBuiltinGateway(row.gatewayId)) {
      return [{ ...row, kind: BUILTIN_GATEWAYS[row.gatewayId].kind, settings: {} }];
    }
    return row.kind === null || row.settings === null ? [] : [{ ...row, kind: row.kind, settings: row.settings }];
  });
}

/**
 * What admits the streams changed: each gateway delivering them whose provider has secrets of its own replaces them.
 * Run after the change is committed; a gateway that fails is logged, not the caller's, since the change stands: its
 * publisher is refused, and asks again.
 */
export async function streamCredentialsChanged(organisationId: string, streamIds: readonly string[]): Promise<void> {
  if (streamIds.length === 0) return;
  const deliveries = await trustedTransaction(() => selectDeliveries(organisationId, streamIds), {
    name: 'credentials.deliveries'
  });
  const byGateway = Map.groupBy(deliveries, delivery => delivery.gatewayId);
  await Promise.all(
    [...byGateway].map(async ([gatewayId, at]) => {
      const { kind, settings } = at[0]!;
      try {
        const changed = gatewayProvider(gatewayId, kind).credentialsChanged;
        if (changed === undefined) return;
        const changedStreams = [...new Set(at.map(delivery => delivery.streamId))];
        const deliveryIds = at.map(delivery => delivery.id);
        await changed({ organisationId, gatewayId, settings, streamIds: changedStreams, deliveryIds });
      } catch (error) {
        console.warn(JSON.stringify({ event: 'credentials_change_failed', gatewayId, cause: String(error) }));
      }
    })
  );
}
