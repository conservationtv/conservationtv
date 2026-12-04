import { createStore } from '@conservationtv/store';
import { createMiddleware } from 'hono/factory';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { z } from 'zod';
import { useEnvironment } from '../env/env.ts';
import { GatekeeperError } from '../errors.ts';

/** The administrator a request acts as: an Access user's email, or an Access service token's client ID. */
export interface Administrator {
  identity: string;
  /** How Access authenticated them: a person signed in, or a service token (Pulumi, CI, the CLI). */
  kind: 'user' | 'service' | 'development';
}

const AccessClaimsSchema = z.object({
  email: z.string().min(1).optional(),
  common_name: z.string().min(1).optional()
});
type AccessClaims = z.output<typeof AccessClaimsSchema>;

const AdministratorStore = createStore<Administrator>('administrator');
export const [withAdministrator, useAdministrator] = AdministratorStore;

// Isolate-wide: jose caches the team's signing keys and refetches them when an unknown `kid` appears.
const keySets = new Map<string, JWTVerifyGetKey>();

function teamKeys(teamDomain: string): JWTVerifyGetKey {
  let keys = keySets.get(teamDomain);
  if (keys === undefined) {
    keys = createRemoteJWKSet(new URL('/cdn-cgi/access/certs', teamDomain));
    keySets.set(teamDomain, keys);
  }
  return keys;
}

/** The Access JWT: the header Access adds to every request it lets through, or its cookie on the UI's own requests. */
function accessToken(header: string | undefined, cookie: string | undefined): string | undefined {
  if (header) return header;
  return /(?:^|;\s*)CF_Authorization=([^;]+)/u.exec(cookie ?? '')?.[1];
}

/** The claims of an Access JWT signed by the team's keys, for this application, and unexpired. */
async function verifiedClaims(token: string, teamDomain: string, audience: string): Promise<AccessClaims> {
  try {
    const { payload } = await jwtVerify(token, teamKeys(teamDomain), {
      issuer: new URL(teamDomain).origin,
      audience,
      algorithms: ['RS256'],
      currentDate: new Date(useEnvironment().clock())
    });
    return AccessClaimsSchema.parse(payload);
  } catch (error) {
    throw new GatekeeperError('access_denied', { cause: error });
  }
}

/**
 * Admin routes are behind Cloudflare Access, and gatekeeper verifies the Access JWT itself (its signature by the team's
 * keys, its issuer and the application's audience), so a request that reaches the Worker another way is refused too.
 * Locally, `ADMIN_DEV_IDENTITY` stands in for Access; it cannot be set alongside it.
 */
export const requireAdministrator = createMiddleware(async (c, next) => {
  const { ACCESS_TEAM_DOMAIN, ACCESS_AUD, ADMIN_DEV_IDENTITY } = useEnvironment().variables;
  if (ADMIN_DEV_IDENTITY !== undefined) {
    await withAdministrator({ identity: ADMIN_DEV_IDENTITY, kind: 'development' }, next);
    return;
  }
  if (ACCESS_TEAM_DOMAIN === undefined || ACCESS_AUD === undefined) throw new GatekeeperError('access_denied');
  const token = accessToken(c.req.header('cf-access-jwt-assertion'), c.req.header('cookie'));
  if (token === undefined) throw new GatekeeperError('access_denied');
  const claims = await verifiedClaims(token, ACCESS_TEAM_DOMAIN, ACCESS_AUD);
  // A person's token names their email; a service token's names its client ID as `common_name`.
  if (claims.email !== undefined) await withAdministrator({ identity: claims.email, kind: 'user' }, next);
  else if (claims.common_name !== undefined) {
    await withAdministrator({ identity: claims.common_name, kind: 'service' }, next);
  } else throw new GatekeeperError('access_denied', { cause: 'No identity in the Access JWT' });
});
