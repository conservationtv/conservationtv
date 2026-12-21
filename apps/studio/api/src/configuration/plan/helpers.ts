import { and, eq, gt, inArray, ne, or } from 'drizzle-orm';
import { agents, cameras, deviceAddresses, devices, exposures, gateways, organisations } from '../../db/schema.ts';
import { useDB } from '../../db/transaction.ts';
import { useEnvironment } from '../../env/env.ts';
import { AGENT_GATEWAY_KINDS, gatewayStatsPage, PAGED_GATEWAY_KINDS } from '../../gateways/index.ts';
import type { StatsPage } from '../../gateways/provider.ts';
import type { AuthenticatedDevice } from '../../middleware/device.ts';
import type { ExposureSize } from '../../topology/sizes.ts';
import type { MediamtxAuth, PlannedCamera, PlannedPeer } from './types.ts';

// The steps of planning a device's configuration (src/configuration/plan/index.ts).

// Reading what an agent is told beside its part of the plan (src/plan).

/**
 * The gateway on the agent's network that an agent runs (a kind whose provider says so, `agent`: MediaMTX), which the
 * agent runs while it is the network's active agent.
 */
export async function selectLocalGateway(device: AuthenticatedDevice) {
  const db = useDB({ trusted: true });
  const [agent] = await db
    .select({ networkId: agents.networkId, active: agents.active })
    .from(agents)
    .where(eq(agents.id, device.id));
  if (!agent?.active) return undefined;
  const [gateway] = await db
    .select({ id: gateways.id })
    .from(gateways)
    .where(
      and(
        eq(gateways.organisationId, device.organisationId),
        eq(gateways.networkId, agent.networkId),
        inArray(gateways.kind, AGENT_GATEWAY_KINDS)
      )
    )
    .orderBy(gateways.id)
    .limit(1);
  return gateway?.id;
}

/** The network the agent is the active agent of, if it is one: whose cameras it controls. */
export async function selectActiveNetwork(device: AuthenticatedDevice) {
  const db = useDB({ trusted: true });
  const [agent] = await db
    .select({ networkId: agents.networkId, active: agents.active })
    .from(agents)
    .where(eq(agents.id, device.id));
  return agent?.active ? agent.networkId : undefined;
}

/** The cameras named, as they are registered, with their credentials, in the order named: for the agent that pulls them. */
export async function selectCameras(organisationId: string, cameraIds: readonly string[]): Promise<PlannedCamera[]> {
  if (cameraIds.length === 0) return [];
  const db = useDB({ trusted: true });
  const rows = await db
    .select({ id: cameras.id, settings: cameras.settings, credentials: cameras.credentials, state: cameras.state })
    .from(cameras)
    .where(and(eq(cameras.organisationId, organisationId), inArray(cameras.id, [...cameraIds])));
  const found = new Map(rows.map(row => [row.id, row]));
  return cameraIds.flatMap(id => {
    const camera = found.get(id);
    if (camera === undefined) return [];
    const { credentials, ...registered } = camera;
    return [{ ...registered, ...(credentials !== null && { credentials }) }];
  });
}

/** The cameras on a network, as they are registered, with their credentials: for the agent that reaches them. */
export async function selectNetworkCameras(organisationId: string, networkId: string): Promise<PlannedCamera[]> {
  const db = useDB({ trusted: true });
  const rows = await db
    .select({
      id: cameras.id,
      settings: cameras.settings,
      credentials: cameras.credentials,
      state: cameras.state
    })
    .from(cameras)
    .innerJoin(devices, eq(devices.id, cameras.id))
    .where(and(eq(cameras.organisationId, organisationId), eq(devices.networkId, networkId)))
    .orderBy(cameras.id);
  return rows.map(({ credentials, ...camera }) => ({ ...camera, ...(credentials !== null && { credentials }) }));
}

/**
 * The devices the agent serves over iroh: every other agent of its organisation, which may holepunch to it, and every
 * browser, which is served through the relay alone, so it never learns the agent's addresses. Cameras dial no one.
 */
export async function selectPeers(device: AuthenticatedDevice): Promise<PlannedPeer[]> {
  const db = useDB({ trusted: true });
  const rows = await db
    .select({ endpointId: devices.publicId, kind: devices.kind })
    .from(devices)
    .where(
      and(
        eq(devices.organisationId, device.organisationId),
        inArray(devices.kind, ['agent', 'browser']),
        ne(devices.id, device.id)
      )
    )
    .orderBy(devices.id);
  return rows.map(({ endpointId, kind }) => ({ endpointId, allow: { relayed: true, direct: kind === 'agent' } }));
}

/**
 * Who signs tokens for each of the organisation's gateways that an agent runs: the key ID (public ID) of the active agent
 * on its network, as src/gateways/mediamtx.ts signs with, by gateway ID. A built-in gateway, or one no agent is active
 * for, is absent.
 */
export async function selectGatewaySigners(organisationId: string) {
  const db = useDB({ trusted: true });
  const rows = await db
    .select({ gatewayId: gateways.id, signer: devices.publicId })
    .from(gateways)
    .innerJoin(
      agents,
      and(eq(agents.organisationId, gateways.organisationId), eq(agents.networkId, gateways.networkId))
    )
    .innerJoin(devices, eq(devices.id, agents.id))
    .where(and(eq(gateways.organisationId, organisationId), eq(agents.active, true)));
  return new Map(rows.map(row => [row.gatewayId, row.signer]));
}

/** The gateway and the names its hostname is made from (src/gateways/certificates.ts). */
export async function selectGatewayIdentity(gatewayId: string) {
  const db = useDB({ trusted: true });
  const [row] = await db
    .select({
      id: gateways.id,
      organisationId: gateways.organisationId,
      name: gateways.name,
      organisationName: organisations.name
    })
    .from(gateways)
    .innerJoin(organisations, eq(organisations.id, gateways.organisationId))
    .where(eq(gateways.id, gatewayId));
  return row!;
}

/**
 * Where the agent's gateway's hostname should point: the address the agent last reported its default route leaves by,
 * and those of the agents standing by for its network (priority above zero), any of which may come to run the gateway.
 */
export async function selectGatewayAddresses(deviceId: string): Promise<string[]> {
  const db = useDB({ trusted: true });
  const [agent] = await db.select({ networkId: agents.networkId }).from(agents).where(eq(agents.id, deviceId));
  if (agent === undefined) return [];
  const rows = await db
    .select({ address: deviceAddresses.address })
    .from(deviceAddresses)
    .innerJoin(agents, eq(agents.id, deviceAddresses.deviceId))
    .where(
      and(
        eq(agents.networkId, agent.networkId),
        eq(deviceAddresses.preferred, true),
        or(eq(agents.id, deviceId), gt(agents.priority, 0))
      )
    );
  return rows.map(row => row.address);
}

/**
 * The stats page of each of the organisation's gateways that has one, by gateway: those of a kind whose relays answer
 * with one (`page`, src/gateways/provider.ts), registered with where it is. Read from their credentials, by trusted
 * code: a page's URL is a secret.
 */
export async function selectStatsPages(organisationId: string): Promise<Map<string, StatsPage>> {
  if (PAGED_GATEWAY_KINDS.length === 0) return new Map();
  const db = useDB({ trusted: true });
  const rows = await db
    .select({ id: gateways.id, kind: gateways.kind, credentials: gateways.credentials })
    .from(gateways)
    .where(and(eq(gateways.organisationId, organisationId), inArray(gateways.kind, PAGED_GATEWAY_KINDS)))
    .orderBy(gateways.id);
  const pages = new Map<string, StatsPage>();
  for (const { id, kind, credentials } of rows) {
    const page = gatewayStatsPage(kind, credentials);
    if (page !== null) pages.set(id, page);
  }
  return pages;
}

/** The kind of each of the organisation's own gateways, by ID: a built-in gateway's slug says what it is. */
export async function selectGatewayKinds(organisationId: string) {
  const db = useDB({ trusted: true });
  const rows = await db
    .select({ id: gateways.id, kind: gateways.kind })
    .from(gateways)
    .where(eq(gateways.organisationId, organisationId));
  return new Map(rows.map(row => [row.id, row.kind]));
}

/**
 * How tokens are checked by the agent's MediaMTX: as src/gateways/mediamtx.ts signs them, with the agent's own key,
 * for its gateway.
 */
export function mediamtxAuth(gatewayId: string): MediamtxAuth {
  const environment = useEnvironment();
  return { issuer: environment.variables.APP_URL, audience: gatewayId };
}

/** The sizes each of these exposures carries beside its source's picture, by exposure: those with none left out. */
export async function selectExposureSizes(exposureIds: readonly string[]): Promise<Map<string, ExposureSize[]>> {
  if (exposureIds.length === 0) return new Map();
  const db = useDB({ trusted: true });
  const rows = await db
    .select({ id: exposures.id, sizes: exposures.sizes })
    .from(exposures)
    .where(inArray(exposures.id, [...exposureIds]));
  return new Map(rows.filter(row => row.sizes.length > 0).map(row => [row.id, row.sizes]));
}
