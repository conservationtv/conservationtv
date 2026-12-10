import { and, eq, sql } from 'drizzle-orm';
import { cameras, exposures, gateways, outputPreviews, outputs, streams } from '../db/schema.ts';
import { ApiFailure } from '../errors.ts';
import { useDB } from '../db/transaction.ts';
import { isBuiltinGateway, isSingularGateway } from '../gateways/index.ts';
import { loadTopology } from '../plan/load.ts';
import { legInto, plan } from '../plan/plan.ts';
import { RefusalRule } from '../plan/rules.ts';
import { madeSizes, takesSizes } from './sizes.ts';

// What the database cannot check about exposures and previews on its own. Two kinds of check.
//
// Whether a delivery can ever run is the plan's to say, and nothing here says it again: after a write, the plan is made
// of the topology as the write leaves it, and the write is refused if the leg it made has a permanent reason against
// it (`delivery.refusal`, src/plan/rules.ts). So what a write refuses is what the studio was shown would not run
// (`organisations.plan.propose`), by the same rules. Reasons that may yet lift refuse nothing.
//
// What is left is the database's own integrity. A gateway is a built-in gateway's slug or one of its organisation's,
// so no foreign key holds it: it must name a gateway that exists, and a gateway cannot go while exposures or previews
// use it, or an output reads from it. A chain of upstreams must never loop. An exposure's gateway is what it was made
// at, and never changes (src/topology/immutable.ts). Each check runs after the write it guards, so a principal who may
// not write has already been refused by row-level security, and takes the lock that serialises it with the writes it
// races. Where one write takes several, it takes them in one order: its stream's chain lock, then the gateway's row,
// then a singular gateway's own.

/**
 * Refuses a gateway that is not there for the organisation (`invalid_reference`): what an exposure or a preview is
 * placed at, or an output reads from. Whether it is singular, for what is placed there.
 */
export async function checkGateway(organisationId: string, gatewayId: string): Promise<boolean> {
  const db = useDB();
  if (isBuiltinGateway(gatewayId)) return false;
  // Shares the gateway's row lock, so its concurrent removal, or a change of its kind, waits for this write, or this
  // for it.
  const [gateway] = await db
    .select({ id: gateways.id, kind: gateways.kind })
    .from(gateways)
    .where(and(eq(gateways.organisationId, organisationId), eq(gateways.id, gatewayId)))
    .for('share');
  if (!gateway) throw new ApiFailure('invalid_reference');
  return isSingularGateway(gateway.id, gateway.kind);
}

/**
 * Refuses a delivery, already written, that the plan says can never run (`delivery.refusal`): an exposure, or an
 * output's preview, by its ID. `invalid_reference` for a gateway that is not there, or a camera pinned to send;
 * `unsupported_delivery` for one its gateway has no place for; `in_use` for a gateway that already holds another.
 * Takes the gateway's locks first, so of two deliveries placed at once at a gateway that holds one, the second sees
 * the first: after the stream's chain lock wherever both are taken (`checkChain`), never before it.
 */
export async function checkPlanned(organisationId: string, gatewayId: string, deliveryId: string) {
  const db = useDB();
  const singular = await checkGateway(organisationId, gatewayId);
  if (singular) {
    await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`singular-gateway:${gatewayId}`}, 0))`);
  }
  const facts = await loadTopology(organisationId);
  const leg = legInto(plan(facts), deliveryId);
  if (leg === undefined) return;
  const refusal = RefusalRule({ reasons: leg.reasons });
  if (refusal === null) return;
  const cause = leg.reasons.map(reason => reason.code).join(', ');
  throw new ApiFailure(refusal, { cause });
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

/**
 * Refuses sizes, already written, at a gateway that carries one picture (`sizes_not_carried`): any but one published
 * to by MoQ (src/topology/sizes.ts). None are always taken.
 */
export async function checkSizes(organisationId: string, gatewayId: string, sizes: readonly number[]) {
  if (sizes.length === 0) return;
  const facts = await loadTopology(organisationId);
  const gateway = facts.gateways.find(candidate => candidate.id === gatewayId);
  if (gateway === undefined || !takesSizes(gateway.record.accepts)) throw new ApiFailure('sizes_not_carried');
}

/**
 * The sizes the exposure carries that are made by `moq transcode` (`madeSizes`), by it and its stream's source camera:
 * none for an exposure with no sizes. Trusted code: in a member's session, row-level security could hide the camera
 * (a member without the cameras role), whose own sizes would then all read as made.
 */
export async function selectMadeSizes(organisationId: string, exposureId: string): Promise<number[]> {
  const db = useDB({ trusted: true });
  const [row] = await db
    .select({ sizes: exposures.sizes, settings: cameras.settings })
    .from(exposures)
    .innerJoin(streams, and(eq(streams.organisationId, exposures.organisationId), eq(streams.id, exposures.streamId)))
    .leftJoin(cameras, and(eq(cameras.organisationId, streams.organisationId), eq(cameras.id, streams.sourceDeviceId)))
    .where(and(eq(exposures.organisationId, organisationId), eq(exposures.id, exposureId)));
  if (row === undefined || row.sizes.length === 0) return [];
  return madeSizes(row.sizes, row.settings ?? undefined);
}
