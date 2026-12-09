import { and, eq } from 'drizzle-orm';
import {
  recordAdmission,
  recordEnd,
  type AdmittedSession,
  type EndedSession,
  type ReportedSession
} from '../ledger/sessions.ts';
import { moment } from '../placement/load.ts';
import { measuredKbps } from '../placement/measured.ts';
import { limitedBy, relayStandings } from '../placement/place.ts';
import { holdsLoad, weightOf, type SessionKind } from '../placement/weights.ts';
import { quotaBreach } from '../tenants/quotas.ts';
import { tenantOf } from '../tenants/tenant.ts';
import { base64url, decodeProtectedHeader, jwtVerify } from 'jose';
import { z } from 'zod';
import { grants, moqSessions } from '../db/schema.ts';
import { MoqPathSchema } from '../grants/identifiers.ts';
import { parseStrictJson } from '@conservationtv/versioned-api/server';
import { MOQ_SIGNING_ALGORITHM } from '../moq/keys.ts';
import { isSubtreePattern, ScopeError, scopeToDialedPath } from '../moq/scope.ts';
import { useEnvironment } from '../env/env.ts';
import { matchesSecret } from '../secrets.ts';
import { STATS_READER_GRANT } from './traffic.ts';

/**
 * How long a peer session outlives gatekeeper being unreachable. Each revalidation extends it, so it bounds only an
 * outage; moq-auth requires a revalidated grant to carry an expiry.
 */
export const MOQ_CLUSTER_GRANT_SECONDS = 24 * 60 * 60;

/** moq-transport Token Type 0: an opaque cluster secret or consumer JWT negotiated out of band. */
const OUT_OF_BAND_TOKEN = 0;

// The parts of moq-auth's `Request` (moq-relay 0.17) this callout reads. The relay may add fields; they're ignored.
const SetupTokenSchema = z.object({ kind: z.int().nonnegative(), value: z.string() });
export type SetupToken = z.output<typeof SetupTokenSchema>;

const MoqAuthRequestSchema = z.object({
  id: z.string().min(1),
  node: z.string(),
  event: z.enum(['connect', 'revalidate', 'end']),
  transport: z.string(),
  path: z.string(),
  query: z.string().nullish(),
  token: SetupTokenSchema.nullish(),
  // `end` only: why the session closed, how long it was admitted, and what it moved (zero where uncounted).
  reason: z.unknown().optional(),
  duration: z.number().nonnegative().optional(),
  bytes: z.object({ sent: z.number().nonnegative(), received: z.number().nonnegative() }).optional()
});
export type MoqAuthRequest = z.output<typeof MoqAuthRequestSchema>;

const SubtreePatternSchema = z.string().refine(isSubtreePattern);
export type SubtreePattern = z.output<typeof SubtreePatternSchema>;

/** Exactly the claims `signMoqToken` sets; moq-relay's own token rules would refuse anything more. */
const MoqTokenClaimsSchema = z.strictObject({
  root: MoqPathSchema,
  publish: z.array(SubtreePatternSchema),
  subscribe: z.array(SubtreePatternSchema),
  iat: z.int(),
  exp: z.int(),
  jti: z.string()
});
export type MoqTokenClaims = z.output<typeof MoqTokenClaimsSchema>;

/** moq-auth's `Grant`: patterns relative to the dialed path, an absolute expiry and a revalidation cadence. */
export interface MoqGrant {
  publish: string[];
  subscribe: string[];
  expires: number;
  revalidate: number;
  /** The stats bucket the session's traffic is counted in; absent for the relay's default. */
  tier?: string;
  peer?: boolean;
}

export interface MoqGranted {
  outcome: 'granted';
  grant: MoqGrant;
}
export interface MoqRefused {
  outcome: 'refused';
  reason: string;
}
export interface MoqNoted {
  outcome: 'noted' | 'unauthenticated' | 'malformed';
}
export type MoqAdmission = MoqGranted | MoqRefused | MoqNoted;

class Refusal extends Error {}

/** The password in HTTP Basic credentials, or undefined if they are absent or malformed. */
function basicPassword(authorization: string | undefined): string | undefined {
  const encoded = /^Basic ([A-Za-z0-9+/]+=*)$/.exec(authorization ?? '')?.[1];
  if (!encoded) return undefined;
  try {
    const bytes = Uint8Array.from(atob(encoded), character => character.charCodeAt(0));
    const decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
    const separator = decoded.indexOf(':');
    return separator === -1 ? undefined : decoded.slice(separator + 1);
  } catch {
    return undefined;
  }
}

/** moq-relay sends its auth URL's userinfo as HTTP Basic credentials; the password is the shared relay key. */
const isRelayToken = (authorization: string | undefined) =>
  matchesSecret(basicPassword(authorization), useEnvironment().variables.MOQ_RELAY_TOKEN);

/** The body as a moq-auth request, or undefined if it isn't strict JSON of that shape. */
function moqAuthRequest(body: string): MoqAuthRequest | undefined {
  try {
    return MoqAuthRequestSchema.parse(parseStrictJson(body));
  } catch {
    return undefined;
  }
}

/** The last non-empty `jwt` query parameter, as `moq auth serve` reads it. */
function queryToken(query: string | null | undefined): string | undefined {
  return new URLSearchParams(query ?? '')
    .getAll('jwt')
    .filter(jwt => jwt !== '')
    .at(-1);
}

/**
 * The credential a session presents: in its SETUP (type 0 only) or as `?jwt=`. Both may be present only if they agree, so a
 * session can't be judged on one credential while presenting another.
 */
function sessionToken(request: MoqAuthRequest): string {
  const query = queryToken(request.query);
  if (!request.token) {
    if (query === undefined) throw new Refusal('no token was presented');
    return query;
  }
  if (request.token.kind !== OUT_OF_BAND_TOKEN) throw new Refusal('unsupported SETUP token type');
  const setup = decodeSetupToken(request.token.value);
  if (query !== undefined && query !== setup) throw new Refusal('the SETUP token and ?jwt= disagree');
  return setup;
}

function decodeSetupToken(value: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(base64url.decode(value));
  } catch (error) {
    throw new Refusal('invalid SETUP token encoding', { cause: error });
  }
}

/** A token gatekeeper signed, with any key still in the keyring, that has not expired. */
async function verifiedClaims(token: string): Promise<MoqTokenClaims> {
  try {
    const { kid } = decodeProtectedHeader(token);
    const key = kid === undefined ? undefined : (await useEnvironment().moqKeys()).verificationKeys.get(kid);
    if (!key) throw new Refusal('the token was not signed by a control-plane key');
    const { payload } = await jwtVerify(token, key, {
      algorithms: [MOQ_SIGNING_ALGORITHM],
      typ: 'JWT',
      currentDate: new Date(useEnvironment().clock())
    });
    return MoqTokenClaimsSchema.parse(payload);
  } catch (error) {
    throw error instanceof Refusal ? error : new Refusal('the token is invalid or expired', { cause: error });
  }
}

/** The grant behind the token, which must still stand: recorded, unrevoked and unexpired. */
async function standingGrant(claims: MoqTokenClaims) {
  const db = await useEnvironment().database();
  const [grant] = await db
    .select({
      revokedAt: grants.revokedAt,
      expiresAt: grants.expiresAt,
      subject: grants.subject,
      moqKind: grants.moqKind,
      moqWeightKbps: grants.moqWeightKbps
    })
    .from(grants)
    .where(eq(grants.id, claims.jti))
    .limit(1);
  if (!grant || grant.revokedAt !== null) throw new Refusal('the grant is unknown or revoked');
  if (grant.expiresAt.getTime() <= useEnvironment().clock()) throw new Refusal('the grant has expired');
  return grant;
}

/** Shared cluster credentials grant only root peer sessions, never public HTTP or scoped consumer sessions. */
function clusterGrant(request: MoqAuthRequest): MoqGrant {
  if (request.path !== '/' || !['quic', 'websocket'].includes(request.transport))
    throw new Refusal('cluster credentials require a root peer session');
  return {
    publish: ['**'],
    subscribe: ['**'],
    expires: Math.floor(useEnvironment().clock() / 1000) + MOQ_CLUSTER_GRANT_SECONDS,
    revalidate: useEnvironment().variables.MOQ_REVALIDATE_SECONDS,
    tier: 'cluster',
    peer: true
  };
}

/** A decision on a session: the grant the relay applies and what the ledger records the session as. */
interface Decision {
  grant: MoqGrant;
  /** Absent for gatekeeper's own stats reads, which the ledger does not keep. */
  admitted?: AdmittedSession;
}

/**
 * Whether a consumer session may start or keep running against its tenant's quotas and, at connect, its relay's hard
 * budget and its machine's hard limits. A revalidation is never refused for the budget: placement protects the sessions already running.
 */
async function assertAdmissible(request: MoqAuthRequest, admitted: AdmittedSession): Promise<void> {
  const environment = useEnvironment();
  const db = await environment.database();
  const at = moment();
  if (admitted.tenant !== undefined) {
    // At revalidation, only sessions older than this one count, so a lowered limit closes the newest first.
    const connectedBefore = request.event === 'revalidate' ? await connectedAt(request.node, request.id) : undefined;
    const breach = await quotaBreach(db, admitted.tenant, admitted.kind, at, {
      node: request.node,
      id: request.id,
      connectedBefore
    });
    if (breach !== undefined) throw new Refusal(`the organisation is over its ${breach} quota`);
  }
  if (request.event !== 'connect' || admitted.weightKbps === 0) return;
  const standing = (await relayStandings(db, at, admitted.grantId)).find(entry => entry.relay.node === request.node);
  // A relay gatekeeper does not place on has no budget it knows of.
  if (standing === undefined) return;
  const limited = limitedBy(standing, 'hard', admitted.weightKbps);
  if (limited === 'budget') throw new Refusal('the relay is over its hard budget');
  if (limited !== undefined) throw new Refusal(`the relay's machine is over its hard ${limited} limit`);
}

/** When the ledger has a session connecting, or undefined if it has none. */
async function connectedAt(node: string, id: string): Promise<Date | undefined> {
  const db = await useEnvironment().database();
  const [session] = await db
    .select({ connectedAt: moqSessions.connectedAt })
    .from(moqSessions)
    .where(and(eq(moqSessions.node, node), eq(moqSessions.id, id)))
    .limit(1);
  return session?.connectedAt;
}

/** The token's permissions, relative to the path the session dialed: refused outside its root. */
function scopedPermissions(claims: MoqTokenClaims, path: string) {
  try {
    return scopeToDialedPath(claims.root, claims, path);
  } catch (error) {
    throw error instanceof ScopeError ? new Refusal(error.message) : error;
  }
}

/**
 * What a session is expected to carry: at its connect, what the relays measured of the broadcasts on the path it
 * dialed; otherwise what its grant was placed with, or its kind's default.
 */
async function expectedKbps(request: MoqAuthRequest, kind: SessionKind, placed: number | null): Promise<number> {
  const fallback = placed ?? weightOf(kind);
  if (request.event !== 'connect') return fallback;
  const db = await useEnvironment().database();
  return (await measuredKbps(db, request.path, kind)) ?? fallback;
}

/**
 * Gatekeeper's own read of a relay's stats (traffic.ts): a token it signed for itself, with no grant behind it, good
 * only for the relay's one-shot HTTP routes.
 */
function statsReaderGrant(request: MoqAuthRequest, claims: MoqTokenClaims): MoqGrant {
  if (request.transport !== 'http') throw new Refusal('the stats reader reads over HTTP only');
  return {
    ...scopedPermissions(claims, request.path),
    expires: claims.exp,
    revalidate: useEnvironment().variables.MOQ_REVALIDATE_SECONDS
  };
}

// The shared secret authorizes cluster peers; consumer JWTs retain their recorded, scoped grants.
async function decide(request: MoqAuthRequest): Promise<Decision> {
  const token = sessionToken(request);
  if (await matchesSecret(token, useEnvironment().variables.MOQ_CLUSTER_TOKEN)) {
    return { grant: clusterGrant(request), admitted: { kind: 'peer', weightKbps: 0 } };
  }
  const claims = await verifiedClaims(token);
  if (claims.jti === STATS_READER_GRANT) return { grant: statsReaderGrant(request, claims) };
  const grant = await standingGrant(claims);
  const permissions = scopedPermissions(claims, request.path);
  // Grants from before the ledger carry no kind: they are weighed by what they may do.
  const kind: SessionKind = grant.moqKind ?? (claims.publish.length > 0 ? 'publisher' : 'viewer');
  const weightKbps = holdsLoad(request.transport) ? await expectedKbps(request, kind, grant.moqWeightKbps) : 0;
  const admitted: AdmittedSession = {
    grantId: claims.jti,
    tenant: tenantOf(claims.root),
    subject: grant.subject,
    kind,
    weightKbps
  };
  await assertAdmissible(request, admitted);
  return {
    grant: {
      ...permissions,
      expires: claims.exp,
      // No tier: the relay counts the session in its default one, whose stats tracks its HTTP routes can serve.
      revalidate: useEnvironment().variables.MOQ_REVALIDATE_SECONDS
    },
    admitted
  };
}

/** How an ended session ended, with what the relay left unreported (bytes on uncounted transports) as nothing. */
function endOf(request: MoqAuthRequest): EndedSession {
  return {
    reason: String(request.reason ?? 'unknown'),
    durationSeconds: request.duration ?? 0,
    bytesSent: request.bytes?.sent ?? 0,
    bytesReceived: request.bytes?.received ?? 0
  };
}

const reported = (request: MoqAuthRequest): ReportedSession => ({
  node: request.node,
  id: request.id,
  path: request.path,
  transport: request.transport
});

/**
 * moq-relay's `--auth-url` callout. Cluster sessions present the shared peer secret; consumer tokens are verified
 * against the control plane's keys and their recorded grants on connect and revalidation.
 * `end` is acknowledged. The relay itself authenticates every callback with the shared relay key.
 */
export async function admitMoqSession(authorization: string | undefined, body: string): Promise<MoqAdmission> {
  if (!(await isRelayToken(authorization))) return { outcome: 'unauthenticated' };
  const request = moqAuthRequest(body);
  if (!request) return { outcome: 'malformed' };
  if (request.event === 'end') {
    await recordEnd(reported(request), endOf(request));
    return { outcome: 'noted' };
  }
  try {
    const decision = await decide(request);
    if (decision.admitted) await recordAdmission(reported(request), decision.admitted, request.event);
    return { outcome: 'granted', grant: decision.grant };
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    return { outcome: 'refused', reason: error.message };
  }
}
