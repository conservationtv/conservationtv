import { and, eq, isNull } from 'drizzle-orm';
import { createMiddleware } from 'hono/factory';
import { consumers } from '../db/schema.ts';
import { useEnvironment } from '../env/env.ts';
import { GatekeeperError } from '../errors.ts';
import { withConsumer } from '../grants/consumer.ts';
import { tokenDigest } from '../secrets.ts';

/**
 * Only one of the environment's consumers, presenting its token as a bearer token, may exchange grants or read and set
 * its own tenants' state. Consumers are kept in the database by their token's digest; a suspended one is refused.
 */
export const requireConsumer = createMiddleware(async (c, next) => {
  // No token, an unknown digest and a suspended consumer are all refused alike, as `invalid_token`.
  const presented = /^Bearer (.+)$/.exec(c.req.header('authorization') ?? '')?.[1];
  if (presented === undefined) throw new GatekeeperError('invalid_token');
  const digest = await tokenDigest(presented);
  const db = await useEnvironment().database();
  const [consumer] = await db
    .select({ namespace: consumers.namespace })
    .from(consumers)
    .where(and(eq(consumers.tokenDigest, digest), isNull(consumers.suspendedAt)))
    .limit(1);
  if (consumer === undefined) throw new GatekeeperError('invalid_token');
  await withConsumer({ namespace: consumer.namespace }, next);
});
