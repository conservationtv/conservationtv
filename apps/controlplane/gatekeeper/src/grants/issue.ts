import { and, desc, eq, gte, isNull } from 'drizzle-orm';
import type { Transaction } from '../db/client.ts';
import { grants, irohLeases, moqSessions } from '../db/schema.ts';
import { useEnvironment } from '../env/env.ts';
import { useConsumer } from './consumer.ts';
import { newId } from '../ids.ts';
import { signMoqToken } from '../moq/tokens.ts';
import {
  type Grant,
  type IrohRequest,
  type MoqPathList,
  type MoqRequest,
  PROTOCOL_MAX_LIFETIME_SECONDS
} from './grant.ts';
import type { MoqRelay } from '../env/config.ts';
import { GatekeeperError } from '../errors.ts';
import { moment, type Moment } from '../placement/load.ts';
import { measuredKbps } from '../placement/measured.ts';
import { placeCredential } from '../placement/place.ts';
import { kindOf, type SessionKind, weightOf } from '../placement/weights.ts';
import { quotaBreach } from '../tenants/quotas.ts';
import { tenantOf, type Tenant } from '../tenants/tenant.ts';

export interface MoqCredential {
  /** The relay to dial: the nearest with room for it. Any relay in the cluster admits the token, since each asks gatekeeper. */
  relay: string;
  /** The relay's node, as gatekeeper's records and the relays' stats name it. */
  node: string;
  /**
   * The other relays, in the order to try them when `relay` cannot be reached: each admits the token as `relay` does.
   * Stay on one that answers until the credential is renewed. Always given; optional so that a consumer built against
   * this answer still reads one from a gatekeeper released before it.
   */
  fallbacks?: FallbackRelay[];
  /** The root to dial: the requested root beneath the consumer's namespace. */
  root: string;
  /** A control-plane-signed moq-relay token. Treat it as a secret. */
  token: string;
  expires_at: string;
}

/** A relay to dial when the one a credential is placed on cannot be reached: its URL, and its node. */
export interface FallbackRelay {
  relay: string;
  node: string;
}

export interface IrohCredential {
  /**
   * The relay the lease admits the endpoint to. Every endpoint gets the same URL, so each finds the others there; its
   * hostname resolves to whichever relay is in use.
   */
  relay: string;
  endpoint_id: string;
  lease_id: string;
  expires_at: string;
}

export interface Credentials {
  moq?: MoqCredential;
  iroh?: IrohCredential;
}

export interface GrantExchangeResult {
  grant_id: string;
  subject: string;
  issued_at: string;
  expires_at: string;
  credentials: Credentials;
}

interface Issuance {
  grant: Grant;
  grantId: string;
  issuedAt: Date;
  expiresAt: Date;
}

const timestamp = (date: Date) => date.toISOString().replace(/\.\d{3}Z$/, 'Z');

/** The lowest of the requested, environment and protocol lifetimes. */
const lifetimeSeconds = (grant: Grant) =>
  Math.min(grant.expires_in, useEnvironment().variables.MAX_CREDENTIAL_LIFETIME_SECONDS, PROTOCOL_MAX_LIFETIME_SECONDS);

async function leaseEndpoint(tx: Transaction, issuance: Issuance, iroh: IrohRequest): Promise<IrohCredential> {
  const leaseId = newId('irl', issuance.issuedAt.getTime());
  await tx.insert(irohLeases).values({
    id: leaseId,
    endpointId: iroh.endpoint_id,
    grantId: issuance.grantId,
    subject: issuance.grant.subject,
    expiresAt: issuance.expiresAt,
    createdAt: issuance.issuedAt
  });
  const relay = useEnvironment().variables.IROH_RELAY_URL;
  return { relay, endpoint_id: iroh.endpoint_id, lease_id: leaseId, expires_at: timestamp(issuance.expiresAt) };
}

/** Where a relay mounts the stats of the root a session is scoped to, read-only: beneath the root (`[stats] roots`). */
const STATS_MOUNT = '.stats';

/** What a capability's token may subscribe to: as asked, or for stats, the root's stats mount alone. */
const subscriptionsOf = (moq: MoqRequest): MoqPathList => (moq.stats ? [STATS_MOUNT] : moq.subscribe);

/** A token for `root`, the requested root beneath the consumer's namespace, on the relay it was placed on. */
async function moqCredential(issuance: Issuance, placed: PlacedMoq): Promise<MoqCredential> {
  const { request: moq, root, relay } = placed;
  const token = await signMoqToken({
    grantId: issuance.grantId,
    root,
    publish: moq.publish,
    subscribe: subscriptionsOf(moq),
    issuedAt: issuance.issuedAt.getTime() / 1000,
    expiresAt: issuance.expiresAt.getTime() / 1000
  });
  const fallbacks = placed.fallbacks.map(fallback => ({ relay: fallback.url, node: fallback.node }));
  return { relay: relay.url, node: relay.node, fallbacks, root, token, expires_at: timestamp(issuance.expiresAt) };
}

/** What the exchange checks of a MoQ capability before placing it: its tenant's quotas, from version 2. */
export interface IssueOptions {
  enforceQuotas: boolean;
}

/** A MoQ capability placed on a relay: its root beneath the namespace, its tenant, and what its sessions weigh. */
interface PlacedMoq {
  request: MoqRequest;
  root: string;
  tenant: Tenant | undefined;
  kind: SessionKind;
  weightKbps: number;
  relay: MoqRelay;
  /** The other relays, in the order to try them if `relay` cannot be reached. */
  fallbacks: MoqRelay[];
  /** Whether it renews a live session where that session is: nothing is reserved for it. */
  held: boolean;
}

/** Whose live session a credential may renew: its subject, at its root beneath its tenant, of its kind. */
interface Holder {
  namespace: string;
  organisation: string;
  subject: string;
  root: string;
  kind: SessionKind;
}

/**
 * The relay a live session of this holder is on, if any: the newest still open and revalidating. A renewal stays
 * there, unreserved, so its holder presents it in band on the session it already has. The kind keeps a subject's
 * publisher and its viewers of the same root apart.
 */
async function heldRelay(tx: Transaction, holder: Holder, at: Moment): Promise<string | undefined> {
  const [session] = await tx
    .select({ node: moqSessions.node })
    .from(moqSessions)
    .where(
      and(
        isNull(moqSessions.endedAt),
        gte(moqSessions.lastSeenAt, at.freshSince),
        eq(moqSessions.namespace, holder.namespace),
        eq(moqSessions.organisation, holder.organisation),
        eq(moqSessions.subject, holder.subject),
        eq(moqSessions.path, `/${holder.root}`),
        eq(moqSessions.kind, holder.kind)
      )
    )
    .orderBy(desc(moqSessions.connectedAt))
    .limit(1);
  return session?.node;
}

/**
 * Check a MoQ capability's tenant against its quotas (from version 2), then place it on a relay. Consumers sharing the
 * relays may ask for the same root; each gets its own beneath its namespace. A stats capability is placed at the same
 * root, where each relay mounts its view of the root's traffic (packages/fleet's relayApp), and counts as its tenant's.
 */
async function placeMoq(tx: Transaction, grant: Grant, options: IssueOptions): Promise<PlacedMoq | undefined> {
  const request = grant.requested_capabilities.moq;
  if (request === undefined) return undefined;
  const root = `${useConsumer().namespace}/${request.root}`;
  const tenant = tenantOf(root);
  const kind = kindOf(request);
  // What the relays measured of the broadcasts on its path, or its kind's default for a path they have not carried.
  const weightKbps = (await measuredKbps(tx, `/${root}`, kind)) ?? weightOf(kind);
  if (options.enforceQuotas && tenant !== undefined) {
    const breach = await quotaBreach(tx, tenant, kind, moment());
    if (breach !== undefined) throw new GatekeeperError('quota_exceeded', { cause: `Over its ${breach} quota` });
  }
  const tenantPrefix = tenant && `${tenant.namespace}/${tenant.organisation}/`;
  const held =
    tenant === undefined ? undefined : await heldRelay(tx, { ...tenant, subject: grant.subject, root, kind }, moment());
  const placement = await placeCredential(tx, {
    root,
    tenantPrefix,
    kind,
    weightKbps,
    location: grant.location,
    held
  });
  return { request, root, tenant, kind, weightKbps, ...placement };
}

/**
 * What the grant audit record keeps of a placed MoQ capability, reserving its weight on its relay until then, unless it
 * renews a session already counted there.
 */
function moqColumns(moq: PlacedMoq, reservedUntil: Date) {
  return {
    organisation: moq.tenant?.organisation,
    moqRoot: moq.root,
    moqPublish: moq.request.publish,
    moqSubscribe: subscriptionsOf(moq.request),
    moqKind: moq.kind,
    moqWeightKbps: moq.weightKbps,
    moqNode: moq.relay.node,
    moqReservedUntil: moq.held ? null : reservedUntil
  };
}

/**
 * The grant audit record, the MoQ token (placed on a relay, whose headroom it reserves until a session of it
 * connects) and the Iroh lease succeed or fail together.
 */
export async function issueCredentials(grant: Grant, options: IssueOptions): Promise<GrantExchangeResult> {
  const environment = useEnvironment();
  const consumer = useConsumer();
  const now = Math.floor(environment.clock() / 1000) * 1000;
  const issuedAt = new Date(now);
  const expiresAt = new Date(now + lifetimeSeconds(grant) * 1000);
  const { iroh } = grant.requested_capabilities;
  const issuance = { grant, grantId: newId('grt', now), issuedAt, expiresAt };
  const reservedUntil = new Date(now + environment.variables.MOQ_RESERVATION_SECONDS * 1000);
  const db = await environment.database();
  return db.transaction(async tx => {
    const moq = await placeMoq(tx, grant, options);
    // The audit record first, as the lease references it; each requested capability then adds its own credential.
    await tx.insert(grants).values({
      id: issuance.grantId,
      // Its own chain until it is attached in band to a session of another, whose chain it then joins.
      lineage: issuance.grantId,
      namespace: consumer.namespace,
      subject: grant.subject,
      irohEndpointId: iroh?.endpoint_id,
      issuedAt,
      expiresAt,
      ...(moq && moqColumns(moq, reservedUntil))
    });
    const credentials: Credentials = {};
    if (moq) credentials.moq = await moqCredential(issuance, moq);
    if (iroh) credentials.iroh = await leaseEndpoint(tx, issuance, iroh);
    return {
      grant_id: issuance.grantId,
      subject: grant.subject,
      issued_at: timestamp(issuedAt),
      expires_at: timestamp(expiresAt),
      credentials
    };
  });
}
