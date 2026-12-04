import { and, eq, ne, sql } from 'drizzle-orm';
import { exposures, gateways, outputPreviews, outputs } from '../db/schema.ts';
import { ApiFailure } from '../errors.ts';
import { useDB } from '../db/transaction.ts';
import { isBuiltinGateway, isSingularGateway } from '../gateways/index.ts';

// What the database cannot check about exposures on its own. An exposure's gateway, as a show's preview's, is a built-in
// gateway's slug or one of its organisation's gateways, so no foreign key holds it: it must name a gateway that exists,
// and a gateway cannot go while exposures or previews use it, or an output reads from it. A chain of upstreams must
// never loop. A singular gateway (src/gateways/provider.ts), with one place for a delivery, holds one exposure or
// preview at a time. Each check runs after the write it guards, so a principal who may not write has already been
// refused by row-level security, and takes the lock that serialises it with the writes it races. Where one write takes
// several, it takes them in one order: its stream's chain lock, then the gateway's row, then a singular gateway's own.

/**
 * Refuses an exposure or preview whose gateway is not there for its organisation (`invalid_reference`), or, placed at
 * a singular gateway, one that would share it with another delivery (`in_use`). `delivery` is the exposure or preview
 * placed there: its ID once written, null for one about to be, and absent for what only reads from the gateway, such as
 * an output's input.
 */
export async function checkGateway(organisationId: string, gatewayId: string, delivery?: string | null) {
  const db = useDB();
  if (isBuiltinGateway(gatewayId)) return;
  // Shares the gateway's row lock, so its concurrent removal, or a change of its kind, waits for this write, or this
  // for it.
  const [gateway] = await db
    .select({ id: gateways.id, kind: gateways.kind })
    .from(gateways)
    .where(and(eq(gateways.organisationId, organisationId), eq(gateways.id, gatewayId)))
    .for('share');
  if (!gateway) throw new ApiFailure('invalid_reference');
  if (delivery === undefined || !isSingularGateway(gateway.id, gateway.kind)) return;
  // Deliveries are placed at a singular gateway one at a time, so of two placed at once the second sees the first.
  // Taken after the stream's chain lock wherever both are (`checkChain`, src/gateways/publish.ts), never before it.
  await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`singular-gateway:${gatewayId}`}, 0))`);
  await checkVacant(gatewayId, delivery);
}

/**
 * Refuses a gateway, whose kind has just changed in this transaction, that holds more deliveries than its kind has
 * places for (`in_use`): a singular one with more than one exposure or preview. The change holds the gateway's row,
 * so every delivery placed there is either already written, and counted, or waits and is checked against the new kind.
 */
export async function checkGatewayHolds(gatewayId: string, kind: string) {
  if (!isSingularGateway(gatewayId, kind)) return;
  const db = useDB();
  const held = await db.select({ id: exposures.id }).from(exposures).where(eq(exposures.gatewayId, gatewayId)).limit(2);
  const previewed = await db
    .select({ id: outputPreviews.id })
    .from(outputPreviews)
    .where(eq(outputPreviews.gatewayId, gatewayId))
    .limit(2);
  if (held.length + previewed.length > 1) {
    throw new ApiFailure('in_use', { cause: 'The gateway holds more than one delivery' });
  }
}

/** Refuses a delivery at a singular gateway that already holds another: an exposure or a preview but this one. */
async function checkVacant(gatewayId: string, delivery: string | null) {
  const db = useDB();
  const [exposure] = await db
    .select({ id: exposures.id })
    .from(exposures)
    .where(and(eq(exposures.gatewayId, gatewayId), delivery === null ? undefined : ne(exposures.id, delivery)))
    .limit(1);
  if (exposure) throw new ApiFailure('in_use', { cause: 'The gateway holds another exposure' });
  const [preview] = await db
    .select({ id: outputPreviews.id })
    .from(outputPreviews)
    .where(
      and(eq(outputPreviews.gatewayId, gatewayId), delivery === null ? undefined : ne(outputPreviews.id, delivery))
    )
    .limit(1);
  if (preview) throw new ApiFailure('in_use', { cause: 'The gateway holds a preview' });
}

/**
 * Refuses removing a gateway, already deleted in this transaction, that exposures or previews still use, or that an
 * output reads every stream from.
 */
export async function checkGatewayUnused(gatewayId: string) {
  const db = useDB();
  const [used] = await db
    .select({ id: exposures.id })
    .from(exposures)
    .where(eq(exposures.gatewayId, gatewayId))
    .limit(1);
  if (used) throw new ApiFailure('in_use');
  const [previewed] = await db
    .select({ id: outputPreviews.id })
    .from(outputPreviews)
    .where(eq(outputPreviews.gatewayId, gatewayId))
    .limit(1);
  if (previewed) throw new ApiFailure('in_use');
  const [input] = await db
    .select({ id: outputs.id })
    .from(outputs)
    .where(eq(outputs.inputGatewayId, gatewayId))
    .limit(1);
  if (input) throw new ApiFailure('in_use');
}

/** Refuses an exposure whose upstream chain, already written, leads back to it. */
export async function checkChain(streamId: string, exposureId: string) {
  const db = useDB();
  // Upstreams change one stream's chain at a time: two concurrent changes could otherwise each close half a loop.
  await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`exposure-chain:${streamId}`}, 0))`);
  const { rows } = await db.execute(sql`
    with recursive chain(id) as (
      select ${exposures.upstreamExposureId} from ${exposures} where ${exposures.id} = ${exposureId}
      union
      select ${exposures.upstreamExposureId} from ${exposures} join chain on ${exposures.id} = chain.id
    )
    select 1 from chain where id = ${exposureId} limit 1
  `);
  if (rows.length > 0) throw new ApiFailure('exposure_cycle');
}
