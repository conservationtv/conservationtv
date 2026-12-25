import { and, eq, isNull } from 'drizzle-orm';
import { RequestSchema, type Grant as MoqGrant, type Refusal as MoqRefusal, type Request } from '@moq/auth';
import {
  isLive,
  recordAdmission,
  recordAttachment,
  recordCredentialEnd,
  recordCredentialSeen,
  recordEnd,
  type AdmittedSession,
  type EndedSession,
  type ReportedSession
} from '../ledger/sessions.ts';
import { moment } from '../placement/load.ts';
import { measuredKbps } from '../placement/measured.ts';
import { limitedBy, relayStandings } from '../placement/place.ts';
import { holdsLoad, weightOf, type SessionKind } from '../placement/weights.ts';
import { HOLDER_NODES, quotaBreach } from '../tenants/quotas.ts';
import { tenantOf, tierOf } from '../tenants/tenant.ts';
import { base64url, decodeProtectedHeader, errors, jwtVerify, type JWTPayload } from 'jose';
import { z } from 'zod';
import type { Queryable as Database } from '../db/client.ts';
import { grants, moqSessionCredentials, moqSessions } from '../db/schema.ts';
import { MoqPathSchema } from '../grants/identifiers.ts';
import { parseStrictJson } from '@conservationtv/versioned-api/server';
import { MOQ_SIGNING_ALGORITHM } from '../moq/keys.ts';
import { isSubtreePattern, ScopeError, scopeToDialedPath } from '../moq/scope.ts';
import { useEnvironment } from '../env/env.ts';
import { matchesSecret } from '../secrets.ts';
import { PeerClaimsSchema, type PeerClaims } from '../moq/peer-tokens.ts';
import { STATS_READER_GRANT } from './traffic.ts';

/** moq-transport Token Type 0: a peer or consumer JWT negotiated out of band. */
const OUT_OF_BAND_TOKEN = 0;

/** How a relay dials another: by `https://` (WebTransport), `moql://` (raw QUIC), or over WebSocket. */
const PEER_TRANSPORTS = ['webtransport', 'quic', 'websocket'];

/** moq-auth's `Request` (moq-relay 0.22): one per session event, the attached credential's named by `auth`. */
export type MoqAuthRequest = Request;
/** A credential as a SETUP or an in-band AUTH carries it. */
export type SetupToken = NonNullable<MoqAuthRequest['token']>;
export type { MoqGrant };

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

export interface MoqGranted {
  outcome: 'granted';
  grant: MoqGrant;
}
/** Why a session is refused, as moq-auth's refusal tells the client: renew (`expired`), give up, or retry elsewhere. */
export type RefusalKind = MoqRefusal['reason'];
export interface MoqRefused {
  outcome: 'refused';
  kind: RefusalKind;
  reason: string;
  /** The stats tier the relay counts the refusal under: the tenant's, once the credential names one. */
  tier?: string;
}
export interface MoqNoted {
  outcome: 'noted' | 'unauthenticated' | 'malformed';
}
export type MoqAdmission = MoqGranted | MoqRefused | MoqNoted;

/**
 * A refused session: `expired` (renew and retry), `malformed` (a bug: do not retry), `forbidden` (not with this
 * credential) or `refused` (over a quota or a limit: retry later or elsewhere). Counted under `tier` once the tenant
 * is known, so a tenant's refused attempts show in its own stats.
 */
class Refusal extends Error {
  tier: string | undefined = undefined;

  constructor(
    readonly kind: RefusalKind,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
  }
}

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

/**
 * moq-relay sends its auth URL's userinfo as HTTP Basic credentials, and its peer-list URL's the same way; the password
 * is the shared relay key.
 */
export const isRelayToken = (authorization: string | undefined) =>
  matchesSecret(basicPassword(authorization), useEnvironment().variables.MOQ_RELAY_TOKEN);

/** The body as a moq-auth request, or undefined if it isn't strict JSON of that shape. */
function moqAuthRequest(body: string): MoqAuthRequest | undefined {
  try {
    const parsed = RequestSchema.safeParse(parseStrictJson(body));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** The last non-empty `jwt` query parameter, as `moq auth serve` reads it. */
function queryToken(query: string | undefined): string | undefined {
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
    if (query === undefined) throw new Refusal('malformed', 'no token was presented');
    return query;
  }
  if (request.token.kind !== OUT_OF_BAND_TOKEN) throw new Refusal('malformed', 'unsupported SETUP token type');
  const setup = decodeSetupToken(request.token.value);
  if (query !== undefined && query !== setup) throw new Refusal('malformed', 'the SETUP token and ?jwt= disagree');
  return setup;
}

/** The attached credential an event is about (`auth`), or undefined when it is about the connection itself. */
const attachedAuth = (request: MoqAuthRequest) => (request.event === 'connect' ? undefined : request.auth);

/**
 * The credential an event is about: an attached one from `token` alone, which carries it while `query` still holds the
 * connection's first (`?jwt=`), else the connection's own.
 */
function credentialOf(request: MoqAuthRequest): string {
  if (attachedAuth(request) === undefined) return sessionToken(request);
  if (request.token?.kind !== OUT_OF_BAND_TOKEN) {
    throw new Refusal('malformed', 'an attached credential rides its out-of-band token');
  }
  return decodeSetupToken(request.token.value);
}

function decodeSetupToken(value: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(base64url.decode(value));
  } catch (error) {
    throw new Refusal('malformed', 'invalid SETUP token encoding', { cause: error });
  }
}

/** A token gatekeeper signed, with any key still in the keyring, that has not expired: its claims, unread. */
async function verifiedPayload(token: string): Promise<JWTPayload> {
  try {
    const { kid } = decodeProtectedHeader(token);
    const key = kid === undefined ? undefined : (await useEnvironment().moqKeys()).verificationKeys.get(kid);
    if (!key) throw new Refusal('forbidden', 'the token was not signed by a control-plane key');
    const { payload } = await jwtVerify(token, key, {
      algorithms: [MOQ_SIGNING_ALGORITHM],
      typ: 'JWT',
      currentDate: new Date(useEnvironment().clock())
    });
    return payload;
  } catch (error) {
    // Why the claims were not taken: expired (renew), forged or invalid (not with this token), or not a token at all.
    if (error instanceof Refusal) throw error;
    if (error instanceof errors.JWTExpired) throw new Refusal('expired', 'the token has expired', { cause: error });
    if (error instanceof errors.JWSSignatureVerificationFailed || error instanceof errors.JWTClaimValidationFailed) {
      throw new Refusal('forbidden', 'the token is invalid', { cause: error });
    }
    throw new Refusal('malformed', 'the token is not a control-plane token', { cause: error });
  }
}

/** A verified token's claims as `schema` reads them; claims of another shape are not a control-plane token's. */
function claimsAs<Claims>(schema: z.ZodType<Claims>, payload: JWTPayload): Claims {
  const parsed = schema.safeParse(payload);
  if (!parsed.success)
    throw new Refusal('malformed', 'the token is not a control-plane token', { cause: parsed.error });
  return parsed.data;
}

/** The grant behind the token, which must still stand: recorded, unrevoked and unexpired. */
async function standingGrant(claims: MoqTokenClaims) {
  const db = await useEnvironment().database();
  const [grant] = await db
    .select({
      revokedAt: grants.revokedAt,
      expiresAt: grants.expiresAt,
      lineage: grants.lineage,
      namespace: grants.namespace,
      subject: grants.subject,
      moqKind: grants.moqKind,
      moqWeightKbps: grants.moqWeightKbps
    })
    .from(grants)
    .where(eq(grants.id, claims.jti))
    .limit(1);
  if (!grant || grant.revokedAt !== null) throw new Refusal('forbidden', 'the grant is unknown or revoked');
  if (grant.expiresAt.getTime() <= useEnvironment().clock()) throw new Refusal('expired', 'the grant has expired');
  return grant;
}

/** The ledger's subject for a relay's peer sessions: which relay dialed. */
export const peerSubject = (from: string) => `relay:${from}`;

/**
 * A peer token admits only the relay it names (`from`) to the relay it names (`to`), for a root peer session, never
 * public HTTP or a scoped consumer session, and only while both are configured relays. The grant lasts as long as the
 * token: a link outlives gatekeeper being unreachable for at most that, and the dialer presents the next token in band
 * (`attach`) well before then, which must be for the session's own link.
 */
async function peerGrant(request: MoqAuthRequest, claims: PeerClaims): Promise<MoqGrant> {
  if (claims.to !== request.node) throw new Refusal('forbidden', 'the peer token is for another relay');
  if (request.path !== '/' || !PEER_TRANSPORTS.includes(request.transport)) {
    throw new Refusal('forbidden', 'a peer token admits a root peer session');
  }
  const relays = useEnvironment().variables.MOQ_RELAYS;
  if (!relays.some(relay => relay.node === claims.from) || !relays.some(relay => relay.node === claims.to)) {
    throw new Refusal('forbidden', 'the peer token is for a relay that is no longer configured');
  }
  if (request.event === 'attach') {
    const session = await attachedTo(request);
    if (!session) throw new Refusal('refused', 'the session the credential attaches to is not running');
    if (session.subject !== peerSubject(claims.from)) {
      throw new Refusal('forbidden', "the peer token is not the session's to renew");
    }
  }
  return {
    publish: [''],
    subscribe: [''],
    expires: claims.exp,
    revalidate: useEnvironment().variables.MOQ_REVALIDATE_SECONDS,
    tier: 'cluster',
    link: 'peer'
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
 * budget and its machine's hard limits. A revalidation, or a credential attached to a running session, is never
 * refused for the budget: placement protects the sessions already running. The grant's chain (`lineage`) counts once
 * against the session quota however many sessions it runs: a dual-homed holder's link to each of two relays, or, during
 * a relay's handoff, the old session draining while its holder reconnects to the new generation.
 */
async function assertAdmissible(request: MoqAuthRequest, admitted: AdmittedSession, lineage?: string): Promise<void> {
  const environment = useEnvironment();
  const db = await environment.database();
  const at = moment();
  if (admitted.tenant !== undefined) {
    // Past its connect, only sessions older than this one count, so a lowered limit closes the newest first.
    const connectedBefore = request.event === 'connect' ? undefined : await connectedAt(request.node, request.id);
    const breach = await quotaBreach(db, admitted.tenant, admitted.kind, at, {
      node: request.node,
      id: request.id,
      connectedBefore,
      lineage
    });
    if (breach !== undefined) throw new Refusal('refused', `the organisation is over its ${breach} quota`);
  }
  if (request.event !== 'connect' || admitted.weightKbps === 0) return;
  const standing = (await relayStandings(db, at, admitted.grantId)).find(entry => entry.relay.node === request.node);
  // A relay gatekeeper does not place on has no budget it knows of.
  if (standing === undefined) return;
  const limited = limitedBy(standing, 'hard', admitted.weightKbps);
  if (limited === 'budget') throw new Refusal('refused', 'the relay is over its hard budget');
  if (limited !== undefined) throw new Refusal('refused', `the relay's machine is over its hard ${limited} limit`);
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
    throw error instanceof ScopeError ? new Refusal('forbidden', error.message) : error;
  }
}

/**
 * What a session is expected to carry: at its connect, what the relays measured of the broadcasts on the path it
 * dialed, or nothing for a standby link (`standsBy`); otherwise what its grant was placed with, or its kind's default.
 */
async function expectedKbps(
  request: MoqAuthRequest,
  kind: SessionKind,
  placed: number | null,
  lineage: string
): Promise<number> {
  const fallback = placed ?? weightOf(kind);
  if (request.event !== 'connect') return fallback;
  const db = await useEnvironment().database();
  if (await standsBy(db, request.node, lineage)) return 0;
  return (await measuredKbps(db, request.path, kind)) ?? fallback;
}

/**
 * Whether a connecting session is its holder's standby link: its chain of grants (`lineage`) already has live sessions
 * on exactly one other relay, and none on this one. A dual-homed publisher or reader carries media over one link at a
 * time, so the standby is weighed at nothing rather than reserving its broadcast twice; whichever link carries the
 * media shows up in its relay's measured load within a couple of samples. A session of the chain on this relay makes
 * the new one a handoff to the relay's next generation, which replaces that session and is weighed as any other; so is
 * a link to a third relay (beyond `HOLDER_NODES`), which is no standby and also counts against the quota apart.
 */
async function standsBy(db: Database, node: string, lineage: string): Promise<boolean> {
  const at = moment();
  const live = await db
    .selectDistinct({ node: moqSessions.node })
    .from(moqSessions)
    .innerJoin(grants, eq(grants.id, moqSessions.grantId))
    .where(and(eq(grants.lineage, lineage), isLive(at)));
  const nodes = live.map(session => session.node);
  return nodes.length > 0 && nodes.length < HOLDER_NODES && !nodes.includes(node);
}

/**
 * A relay node's stats broadcast, as the relay's `/fetch` route asks about it: the node's own,
 * `.stats/node/<node>`, or one root's view of it, `.stats/root/<root, its slashes escaped>/node/<node>`.
 */
const STATS_BROADCAST = /^\.stats\/(?:root\/(?:[^/\\]|\\.)+\/)?node\/[^/]+$/u;

/**
 * The stats broadcast a request reads over the relay's one-shot HTTP routes, if it is such a read: only gatekeeper's own
 * reader is granted one. A consumer's path starts with its namespace, so it is never one.
 */
function statsBroadcastOf(request: MoqAuthRequest): string | undefined {
  const broadcast = request.path.replace(/^\/+/u, '');
  return request.transport === 'http' && STATS_BROADCAST.test(broadcast) ? broadcast : undefined;
}

/**
 * Gatekeeper's own read of a relay's stats (traffic.ts): a token it signed for itself, with no grant behind it, good
 * only for one node's stats broadcast over the relay's one-shot HTTP routes. `/fetch` reads the broadcast at the
 * grant's root, whatever the URL says, so the grant roots it at the broadcast asked for, once that is one.
 */
function statsReaderGrant(request: MoqAuthRequest, claims: MoqTokenClaims): MoqGrant {
  const broadcast = statsBroadcastOf(request);
  if (!broadcast?.startsWith(`${claims.root}/`)) {
    throw new Refusal('forbidden', "the stats reader reads a node's stats broadcast only, over HTTP");
  }
  return {
    root: broadcast,
    publish: [],
    subscribe: [''],
    expires: claims.exp,
    revalidate: useEnvironment().variables.MOQ_REVALIDATE_SECONDS
  };
}

/** The grant a token stands for, as `standingGrant` reads it. */
type StandingGrant = Awaited<ReturnType<typeof standingGrant>>;

/** The open session a credential attaches to, as the ledger has it, with the chains (lineages) it already runs on. */
async function attachedTo(request: MoqAuthRequest) {
  const db = await useEnvironment().database();
  const [session] = await db
    .select({
      namespace: moqSessions.namespace,
      organisation: moqSessions.organisation,
      subject: moqSessions.subject,
      kind: moqSessions.kind,
      weightKbps: moqSessions.weightKbps,
      lineage: grants.lineage
    })
    .from(moqSessions)
    .leftJoin(grants, eq(grants.id, moqSessions.grantId))
    .where(and(eq(moqSessions.node, request.node), eq(moqSessions.id, request.id), isNull(moqSessions.endedAt)))
    .limit(1);
  if (!session) return undefined;
  const attached = await db
    .select({ lineage: grants.lineage })
    .from(moqSessionCredentials)
    .innerJoin(grants, eq(grants.id, moqSessionCredentials.grantId))
    .where(
      and(
        eq(moqSessionCredentials.node, request.node),
        eq(moqSessionCredentials.sessionId, request.id),
        isNull(moqSessionCredentials.endedAt)
      )
    );
  const lineages = attached.map(row => row.lineage);
  if (session.lineage !== null) lineages.push(session.lineage);
  return { ...session, lineages };
}

/**
 * The session a credential attached in band joins, which it must belong to: the same tenant (the relay already keeps
 * it to the session's root, and `scopedPermissions` to the dialed path) and the same chain of grants, or the same
 * subject of the same consumer. A holder may renew its own credential, never graft another's onto its session.
 */
async function joinedSession(request: MoqAuthRequest, claims: MoqTokenClaims, grant: StandingGrant) {
  const session = await attachedTo(request);
  if (!session) throw new Refusal('refused', 'the session the credential attaches to is not running');
  const tenant = tenantOf(claims.root);
  if (tenant?.namespace !== session.namespace || tenant?.organisation !== session.organisation) {
    throw new Refusal('forbidden', "the credential is for another tenant than the session's");
  }
  const sameLineage = session.lineages.includes(grant.lineage);
  const sameSubject = grant.namespace === session.namespace && grant.subject === session.subject;
  if (!sameLineage && !sameSubject) throw new Refusal('forbidden', "the credential is not the session's to renew");
  return session;
}

/**
 * What a consumer token admits: its scoped permissions, weighed by its kind. An attached credential is weighed as
 * the session it joins, adding nothing to what that session carries.
 */
async function consumerDecision(request: MoqAuthRequest, claims: MoqTokenClaims): Promise<Decision> {
  const tier = tierOf(tenantOf(claims.root));
  try {
    return await consumerGrant(request, claims, tier);
  } catch (error) {
    if (error instanceof Refusal) error.tier = tier;
    throw error;
  }
}

/** What a grant's sessions are: grants from before the ledger carry no kind, and are weighed by what they may do. */
const grantKind = (grant: StandingGrant, claims: MoqTokenClaims): SessionKind =>
  grant.moqKind ?? (claims.publish.length > 0 ? 'publisher' : 'viewer');

/**
 * A consumer session's grant, counted in its tenant's stats tier and labelled with its credential's root (one
 * delivery), so the relays keep each tenant's traffic, and each delivery's presence, apart. A tenant's tier never
 * changes for a running session (the relay would end it on one tier and start it on another): every credential the
 * session holds is its tenant's.
 */
async function consumerGrant(
  request: MoqAuthRequest,
  claims: MoqTokenClaims,
  tier: string | undefined
): Promise<Decision> {
  const grant = await standingGrant(claims);
  const permissions = scopedPermissions(claims, request.path);
  // A credential attached in band, at its attach and every revalidation of it, is judged as the session it joins.
  const joined = attachedAuth(request) === undefined ? undefined : await joinedSession(request, claims, grant);
  const kind: SessionKind = joined?.kind ?? grantKind(grant, claims);
  const weightKbps = holdsLoad(request.transport)
    ? await expectedKbps(request, kind, grant.moqWeightKbps, grant.lineage)
    : 0;
  const admitted: AdmittedSession = {
    grantId: claims.jti,
    tenant: tenantOf(claims.root),
    subject: grant.subject,
    kind,
    weightKbps: joined?.weightKbps ?? weightKbps
  };
  await assertAdmissible(request, admitted, joined?.lineage ?? grant.lineage);
  return {
    grant: {
      ...permissions,
      expires: claims.exp,
      revalidate: useEnvironment().variables.MOQ_REVALIDATE_SECONDS,
      tier,
      label: claims.root
    },
    admitted
  };
}

/**
 * Every credential is a token gatekeeper signed, checked for its signature, key and expiry before anything is read of
 * it. Then by what it is: a peer token (`use: 'peer'`) admits one relay's link to another; gatekeeper's own stats
 * reader reads one node's stats; any other is a consumer's, with its recorded, scoped grant.
 */
async function decide(request: MoqAuthRequest): Promise<Decision> {
  const payload = await verifiedPayload(credentialOf(request));
  if (payload.use === 'peer') {
    const claims = claimsAs(PeerClaimsSchema, payload);
    const admitted: AdmittedSession = { kind: 'peer', weightKbps: 0, subject: peerSubject(claims.from) };
    return { grant: await peerGrant(request, claims), admitted };
  }
  const claims = claimsAs(MoqTokenClaimsSchema, payload);
  if (claims.jti === STATS_READER_GRANT) return { grant: statsReaderGrant(request, claims) };
  return consumerDecision(request, claims);
}

/** What sets an `end` apart from the other events. */
interface EndEvent {
  event: 'end';
}
type EndRequest = Extract<MoqAuthRequest, EndEvent>;

/** How an ended session ended. */
function endOf(request: EndRequest): EndedSession {
  return {
    reason: request.reason,
    durationSeconds: request.duration,
    bytesSent: request.bytes.sent,
    bytesReceived: request.bytes.received
  };
}

const reported = (request: MoqAuthRequest): ReportedSession => ({
  node: request.node,
  id: request.id,
  path: request.path,
  transport: request.transport
});

/**
 * Keep the ledger's record of a decision: the session itself on its connect and revalidations, or the credential
 * attached to it (`auth`) on that credential's attach and revalidations. Gatekeeper's own stats reads are not kept.
 */
async function record(request: Exclude<MoqAuthRequest, EndRequest>, decision: Decision): Promise<void> {
  const { admitted } = decision;
  if (!admitted) return;
  const session = reported(request);
  const auth = attachedAuth(request);
  if (request.event === 'connect') return recordAdmission(session, admitted, 'connect');
  if (auth === undefined) return recordAdmission(session, admitted, 'revalidate');
  if (request.event === 'attach' && admitted.grantId !== undefined) {
    return recordAttachment(session, auth, admitted.grantId);
  }
  return recordCredentialSeen(session, auth, admitted.grantId);
}

/**
 * Keep the ledger's record of an end: the attached credential's (`auth`), or the session's own. The end of gatekeeper's
 * own stats read has nothing to close, as `record` kept nothing of it; the scheduled run that read it keeps the relay
 * heard from instead (`recordRelayTraffic`).
 */
async function recordEnded(request: EndRequest): Promise<void> {
  const session = reported(request);
  if (request.auth !== undefined) return recordCredentialEnd(session, request.auth, request.reason);
  if (statsBroadcastOf(request) !== undefined) return;
  return recordEnd(session, endOf(request));
}

/**
 * moq-relay's `--auth-url` callout. Cluster sessions present a peer token for their link; consumer tokens are verified
 * against the control plane's keys and their recorded grants on connect and revalidation. The relay itself
 * authenticates every callback with the shared relay key.
 *
 * A session holds one or more credentials: its own, and any attached in band (moq-lite-07 AUTH) to renew it, each named
 * by `auth` on its `attach`, `revalidate` and `end`. An attached credential must belong to the session it joins; its
 * `end` ends only it, while the session's own `end` ends them all.
 */
export async function admitMoqSession(authorization: string | undefined, body: string): Promise<MoqAdmission> {
  if (!(await isRelayToken(authorization))) return { outcome: 'unauthenticated' };
  const request = moqAuthRequest(body);
  if (!request) return { outcome: 'malformed' };
  if (request.event === 'end') {
    await recordEnded(request);
    return { outcome: 'noted' };
  }
  try {
    const decision = await decide(request);
    await record(request, decision);
    return { outcome: 'granted', grant: decision.grant };
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    return { outcome: 'refused', kind: error.kind, reason: error.message, tier: error.tier };
  }
}
