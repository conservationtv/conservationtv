import { and, eq, sql } from 'drizzle-orm';
import { gatewayCertificates, gateways } from '../db/schema.ts';
import { trustedTransaction, useDB } from '../db/transaction.ts';
import { checkGatewayCredentials, checkGatewaySettings } from '../gateways/index.ts';
import type { Credentials } from '../gateways/provider.ts';
import { checkGatewayHolds, checkGatewayUnused } from '../topology/exposures.ts';
import type { Settings } from '../topology/settings.ts';
import { unchanged } from '../topology/transaction.ts';

// An organisation's own gateways. The built-in gateways (src/gateways/index.ts) are the deployment's, never rows, so
// they are listed beside these by the routes, not here. A gateway's settings are checked against its kind whenever
// either changes, and its credentials whenever they are given or its kind changes. Credentials are written, but never
// read back here: request sessions cannot select them, and only its provider reads them, by trusted code.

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
export function listGateways(organisationId: string, filter: GatewayFilter) {
  const db = useDB();
  return db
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

/** Add a gateway: `invalid_settings` or `unsupported_gateway` if its kind cannot take its settings or credentials. */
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
      credentials
    })
    .returning({
      id: gateways.id,
      builtin: sql<boolean>`false`,
      name: gateways.name,
      kind: gateways.kind,
      networkId: gateways.networkId,
      settings: gateways.settings,
      createdAt: gateways.createdAt
    });
  checkGatewaySettings(row!.kind, row!.settings);
  checkGatewayCredentials(row!.kind, credentials);
  return row!;
}

/**
 * Change the gateway: `forbidden` or `not_found` when the write reaches no row, its kind's refusal when a change to
 * its kind or settings leaves them unfit, and `in_use` for a change to a singular kind while it holds more than one
 * delivery.
 */
export async function updateGateway(organisationId: string, gatewayId: string, changes: GatewayChanges) {
  const db = useDB();
  const [row] = await db
    .update(gateways)
    .set({
      name: changes.name,
      kind: changes.kind,
      networkId: changes.networkId,
      settings: changes.settings,
      // A change of kind leaves none of the old kind's behind.
      credentials: changes.credentials ?? (changes.kind === undefined ? undefined : null)
    })
    .where(and(eq(gateways.organisationId, organisationId), eq(gateways.id, gatewayId)))
    .returning({
      id: gateways.id,
      builtin: sql<boolean>`false`,
      name: gateways.name,
      kind: gateways.kind,
      networkId: gateways.networkId,
      settings: gateways.settings,
      createdAt: gateways.createdAt
    });
  if (!row) throw await unchanged(gateways.id, gatewayId);
  // Only a change to what its kind reads, the kind itself or its settings, can make them unfit.
  if (changes.kind !== undefined || changes.settings !== undefined) checkGatewaySettings(row.kind, row.settings);
  // What it has cannot be read back here, so a new kind is checked with what it is given, or none: a kind that needs
  // credentials is given them as it is changed to.
  if (changes.kind !== undefined || changes.credentials !== undefined) {
    checkGatewayCredentials(row.kind, changes.credentials ?? null);
  }
  // A kind with fewer places than the gateway already holds deliveries is refused.
  if (changes.kind !== undefined) await checkGatewayHolds(row.id, row.kind);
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

/** Remove the gateway: `forbidden` or `not_found` when the write reaches no row, `in_use` while exposures use it. */
export async function deleteGateway(organisationId: string, gatewayId: string) {
  const db = useDB();
  const deleted = await db
    .delete(gateways)
    .where(and(eq(gateways.organisationId, organisationId), eq(gateways.id, gatewayId)))
    .returning({ id: gateways.id });
  if (deleted.length === 0) throw await unchanged(gateways.id, gatewayId);
  await checkGatewayUnused(gatewayId);
}
