import { and, eq, gt, isNull } from 'drizzle-orm';
import { grants, irohLeases } from '../db/schema.ts';
import { EndpointIdSchema } from '../grants/identifiers.ts';
import { useEnvironment } from '../env/env.ts';
import { matchesSecret } from '../secrets.ts';
import { activeIrohRelay } from './iroh-active.ts';

export type RelayAdmission = 'allow' | 'deny' | 'unauthenticated';

/** iroh-relay sends its `access.http.bearer_token` as a standard bearer credential. */
const isRelayToken = (authorization: string | undefined) =>
  matchesSecret(/^Bearer (.+)$/.exec(authorization ?? '')?.[1], useEnvironment().variables.IROH_RELAY_TOKEN);

/**
 * The Iroh relay's access callout. Admits an endpoint only while it holds an active, unexpired lease whose grant has
 * not been revoked, for an endpoint that isn't denied, and only on the relay in use: `node` is the relay asking, as
 * its callout's URL names it, and one standing by admits no one, so every endpoint is on the same relay
 * (iroh-active.ts). A relay that does not name itself is asked no such thing.
 */
export async function admitIrohEndpoint(
  authorization: string | undefined,
  endpointHeader: string | undefined,
  node: string | undefined
): Promise<RelayAdmission> {
  if (!(await isRelayToken(authorization))) return 'unauthenticated';
  const endpoint = EndpointIdSchema.safeParse(endpointHeader);
  const { variables, clock } = useEnvironment();
  if (!endpoint.success || variables.DENIED_IROH_ENDPOINTS.includes(endpoint.data)) return 'deny';
  const db = await useEnvironment().database();
  if (node !== undefined) {
    const active = await activeIrohRelay(db);
    if (active !== undefined && active.node !== node) return 'deny';
  }
  const [lease] = await db
    .select({ id: irohLeases.id })
    .from(irohLeases)
    .innerJoin(grants, eq(grants.id, irohLeases.grantId))
    .where(
      and(
        eq(irohLeases.endpointId, endpoint.data),
        eq(irohLeases.status, 'active'),
        gt(irohLeases.expiresAt, new Date(clock())),
        isNull(grants.revokedAt)
      )
    )
    .limit(1);
  return lease ? 'allow' : 'deny';
}
