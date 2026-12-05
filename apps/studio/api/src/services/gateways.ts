import { and, eq, sql } from 'drizzle-orm';
import { gatewayCertificates, gateways } from '../db/schema.ts';
import { trustedTransaction, useDB } from '../db/transaction.ts';
import { ApiFailure } from '../errors.ts';
import {
  checkGatewayCredentials,
  checkGatewayNetwork,
  checkGatewaySettings,
  gatewayIdentity,
  gatewayKind,
  originOf
} from '../gateways/index.ts';
import type { Credentials } from '../gateways/provider.ts';
import { checkGatewayUnused } from '../topology/exposures.ts';
import { checkImmutable } from '../topology/immutable.ts';
import type { Settings } from '../topology/settings.ts';
import { unchanged } from '../topology/transaction.ts';

// An organisation's own gateways. The built-in gateways (src/gateways/index.ts) are the deployment's, never rows, so
// they are listed beside these by the routes, not here. A gateway's kind is what it was made as, and never changes.
// Its settings are checked against its kind whenever they change, and its credentials whenever they are given.
// Credentials are written, but never read back here: request sessions cannot select them, and only its provider reads
// them, by trusted code.

/** A gateway as it is returned: never its credentials, nor what is made from them. */
const GATEWAY_RETURNING = {
  id: gateways.id,
  builtin: sql<boolean>`false`,
  name: gateways.name,
  kind: gateways.kind,
  networkId: gateways.networkId,
  settings: gateways.settings,
  createdAt: gateways.createdAt
};

export interface GatewayFilter {
  /** Only gateways on this network. */
  networkId?: string;
}

export interface NewGateway {
  name: string;
  kind: string;
  networkId: string | null;
  settings: Settings;
  credentials?: Credentials | null;
}

export interface GatewayChanges {
  name?: string;
  kind?: string;
  networkId?: string | null;
  settings?: Settings;
  /** New credentials, or null to clear them: absent to keep what it has. */
  credentials?: Credentials | null;
}

/**
 * The organisation's gateways, oldest first, each with its hostname and certificate (`tls`) once it has been given one
 * (src/gateways/certificates.ts): null until then, and for every gateway when the deployment has no GATEWAY_DOMAIN.
 */
export async function listGateways(organisationId: string, filter: GatewayFilter) {
  const db = useDB();
  const rows = await db
    .select({
      id: gateways.id,
      builtin: sql<boolean>`false`,
      name: gateways.name,
      kind: gateways.kind,
      networkId: gateways.networkId,
      settings: gateways.settings,
      createdAt: gateways.createdAt,
      tls: {
        hostname: gatewayCertificates.hostname,
        address: gatewayCertificates.address,
        issuedAt: gatewayCertificates.issuedAt,
        notAfter: gatewayCertificates.notAfter,
        attemptedAt: gatewayCertificates.attemptedAt,
        error: gatewayCertificates.error
      }
    })
    .from(gateways)
    .leftJoin(gatewayCertificates, eq(gatewayCertificates.gatewayId, gateways.id))
    .where(
      and(
        eq(gateways.organisationId, organisationId),
        filter.networkId === undefined ? undefined : eq(gateways.networkId, filter.networkId)
      )
    )
    .orderBy(gateways.id);
  return rows;
}

/** One of the organisation's gateways, if it is visible, with its hostname and certificate as the list has them. */
export async function getGateway(organisationId: string, gatewayId: string) {
  const db = useDB();
  const [row] = await db
    .select({
      id: gateways.id,
      builtin: sql<boolean>`false`,
      name: gateways.name,
      kind: gateways.kind,
      networkId: gateways.networkId,
      settings: gateways.settings,
      createdAt: gateways.createdAt,
      tls: {
        hostname: gatewayCertificates.hostname,
        address: gatewayCertificates.address,
        issuedAt: gatewayCertificates.issuedAt,
        notAfter: gatewayCertificates.notAfter,
        attemptedAt: gatewayCertificates.attemptedAt,
        error: gatewayCertificates.error
      }
    })
    .from(gateways)
    .leftJoin(gatewayCertificates, eq(gatewayCertificates.gatewayId, gateways.id))
    .where(and(eq(gateways.organisationId, organisationId), eq(gateways.id, gatewayId)));
  return row;
}

/**
 * Add a gateway: `invalid_settings` or `unsupported_gateway` if its kind cannot take its settings, credentials or
 * network, `conflict` for one that stands for what another of the organisation's does, as the same relay twice.
 */
export async function createGateway(organisationId: string, payload: NewGateway) {
  const db = useDB();
  const credentials = payload.credentials ?? null;
  const [row] = await db
    .insert(gateways)
    .values({
      organisationId,
      name: payload.name,
      kind: payload.kind,
      networkId: payload.networkId,
      settings: payload.settings,
      credentials,
      identity: gatewayIdentity(payload.kind, credentials)
    })
    .returning(GATEWAY_RETURNING);
  checkGatewaySettings(row!.kind, row!.settings);
  checkGatewayCredentials(row!.kind, credentials);
  checkGatewayNetwork(row!.kind, row!.networkId);
  return row!;
}

/**
 * Change the gateway: `forbidden` or `not_found` when the write reaches no row, and its kind's refusal when a change
 * to its settings, credentials or network leaves them unfit. Its kind is what it was made as (`immutable` for another:
 * src/topology/immutable.ts). Credentials replace what it had whole, and say again what it stands for (`conflict` for
 * what another of the organisation's does). A gateway made by its kind's own connection flow (`origin: connected`)
 * only changes its name: `unsupported_gateway` for anything else.
 */
export async function updateGateway(organisationId: string, gatewayId: string, changes: GatewayChanges) {
  const db = useDB();
  const [row] = await db
    .update(gateways)
    // With nothing of its own to change, as when only its credentials are, it is written as it is, so whether the
    // caller may is decided the same.
    .set({ name: changes.name ?? sql`${gateways.name}`, networkId: changes.networkId, settings: changes.settings })
    .where(and(eq(gateways.organisationId, organisationId), eq(gateways.id, gatewayId)))
    .returning(GATEWAY_RETURNING);
  if (!row) throw await unchanged(gateways.id, gatewayId);
  checkImmutable(changes.kind, row.kind);
  // Its kind, given, is what it has, which changes nothing.
  const { name: _name, kind: _kind, ...made } = changes;
  const changesMade = Object.values(made).some(change => change !== undefined);
  if (changesMade && originOf(row.id, row.kind) === 'connected') throw new ApiFailure('unsupported_gateway');
  checkGatewayNetwork(row.kind, row.networkId);
  if (changes.settings !== undefined) checkGatewaySettings(row.kind, row.settings);
  if (changes.credentials === undefined) return row;
  // Written once its kind, which says what they must be, is known: what it had cannot be read back here.
  checkGatewayCredentials(row.kind, changes.credentials);
  const identity = gatewayIdentity(row.kind, changes.credentials);
  await db
    .update(gateways)
    .set({ credentials: changes.credentials, identity })
    .where(and(eq(gateways.organisationId, organisationId), eq(gateways.id, row.id)));
  return row;
}

/**
 * The gateway's credentials, read by trusted code for its provider alone, never for a caller: null when it has none,
 * or it is not the organisation's.
 */
export async function selectGatewayCredentials(organisationId: string, gatewayId: string) {
  const rows = await trustedTransaction(
    () => {
      const db = useDB({ trusted: true });
      return db
        .select({ credentials: gateways.credentials })
        .from(gateways)
        .where(and(eq(gateways.organisationId, organisationId), eq(gateways.id, gatewayId)));
    },
    { name: 'gateway.credentials' }
  );
  return rows[0]?.credentials ?? null;
}

/**
 * Remove the gateway: `forbidden` or `not_found` when the write reaches no row, `in_use` while exposures use it. With
 * what its kind cleans up outside this database once the removal is committed (`removeGatewayOutside`).
 */
export async function deleteGateway(organisationId: string, gatewayId: string) {
  const db = useDB();
  const deleted = await db
    .delete(gateways)
    .where(and(eq(gateways.organisationId, organisationId), eq(gateways.id, gatewayId)))
    .returning({ id: gateways.id, kind: gateways.kind, settings: gateways.settings });
  if (deleted.length === 0) throw await unchanged(gateways.id, gatewayId);
  await checkGatewayUnused(gatewayId);
  return deleted[0]!;
}

/** A gateway as it was removed: what its kind's `removal` is asked with. */
export interface RemovedGateway {
  id: string;
  kind: string;
  settings: Settings;
}

/**
 * Clean up what the removed gateway's kind keeps outside this database (`removal`, src/gateways/provider.ts), after
 * the removal is committed: a failure is logged, not the caller's, since the gateway is gone either way.
 */
export async function removeGatewayOutside(organisationId: string, gateway: RemovedGateway) {
  try {
    const removal = gatewayKind(gateway.kind).removal;
    await removal?.({ organisationId, gatewayId: gateway.id, settings: gateway.settings });
  } catch (error) {
    console.warn(JSON.stringify({ event: 'gateway_removal_failed', gatewayId: gateway.id, cause: String(error) }));
  }
}
