import { and, eq } from 'drizzle-orm';
import { agents, cameras, devices, gateways } from '../db/schema.ts';
import { useDB } from '../db/transaction.ts';
import { BUILTIN_GATEWAY_IDS, BUILTIN_GATEWAYS, gatewayStatsPage, recordOf } from '../gateways/index.ts';
import type { StatsPage } from '../gateways/provider.ts';
import type { Facts, GatewayFact, Origin } from './facts.ts';

// Reading an organisation's topology as the plan's facts (src/plan/facts.ts): the only part of planning that touches
// the database. Two readers. `loadFacts` is trusted code, inside the caller's trusted transaction: a device cannot read
// the topology, and a plan is of the whole organisation, whoever asks. What is secret stays beside the facts, never in
// them. `loadTopology` reads the same as the caller, inside its request transaction, so a write can be planned with
// what it has just written (src/topology/planned.ts): it reads no credentials, which a request cannot, so it does not
// know which gateways have a stats page, and says only what does not depend on that.

/** An organisation's facts, and the secrets of its topology that only what is handed to an agent may carry. */
export interface LoadedFacts {
  facts: Facts;
  /** The stats page of each of the organisation's gateways registered with one, by gateway: its URL is a secret. */
  pages: Map<string, StatsPage>;
}

type Reader = ReturnType<typeof useDB>;

/** The organisation's topology, read once, each list in the order the plan keeps. */
export async function loadFacts(organisationId: string): Promise<LoadedFacts> {
  const db = useDB({ trusted: true });
  const gatewayRows = await db
    .select({
      id: gateways.id,
      name: gateways.name,
      kind: gateways.kind,
      networkId: gateways.networkId,
      settings: gateways.settings,
      credentials: gateways.credentials
    })
    .from(gateways)
    .where(eq(gateways.organisationId, organisationId))
    .orderBy(gateways.id);
  const pages = new Map<string, StatsPage>();
  const own = gatewayRows.map(({ credentials, kind, settings, ...gateway }): GatewayFact => {
    const page = gatewayStatsPage(kind, credentials);
    if (page !== null) pages.set(gateway.id, page);
    return { ...gateway, record: recordOf(gateway.id, kind, settings, page !== null) };
  });
  return { facts: await readFacts(db, organisationId, own), pages };
}

/**
 * The organisation's topology as the caller reads it, in the transaction it is in: what a write is planned with
 * (src/topology/planned.ts). No gateway is known to have a stats page, so who reports on a delivery may differ from
 * the plan an agent is told; what stops a delivery does not.
 */
export async function loadTopology(organisationId: string): Promise<Facts> {
  const db = useDB();
  const gatewayRows = await db
    .select({
      id: gateways.id,
      name: gateways.name,
      kind: gateways.kind,
      networkId: gateways.networkId,
      settings: gateways.settings
    })
    .from(gateways)
    .where(eq(gateways.organisationId, organisationId))
    .orderBy(gateways.id);
  const own = gatewayRows.map(({ kind, settings, ...gateway }): GatewayFact => ({
    ...gateway,
    record: recordOf(gateway.id, kind, settings, false)
  }));
  return readFacts(db, organisationId, own);
}

/** Everything but the organisation's own gateways, which each reader reads its own way. */
async function readFacts(db: Reader, organisationId: string, own: GatewayFact[]): Promise<Facts> {
  const agentRows = await db
    .select({ id: agents.id, name: devices.name, networkId: agents.networkId, active: agents.active })
    .from(agents)
    .innerJoin(devices, eq(devices.id, agents.id))
    .where(eq(agents.organisationId, organisationId))
    .orderBy(agents.id);
  const cameraRows = await db
    .select({ id: cameras.id })
    .from(cameras)
    .where(eq(cameras.organisationId, organisationId))
    .orderBy(cameras.id);
  const builtin = BUILTIN_GATEWAY_IDS.map((id): GatewayFact => {
    const { name, kind } = BUILTIN_GATEWAYS[id];
    return { id, name, networkId: null, record: recordOf(id, kind, {}, false) };
  });

  const streamRows = await db.query.streams.findMany({
    columns: { id: true, name: true, sourceDeviceId: true },
    with: {
      sourceDevice: { columns: { networkId: true }, with: { camera: { columns: { state: true } } } },
      exposures: {
        columns: { id: true, gatewayId: true, upstreamExposureId: true, publisherDeviceId: true },
        orderBy: { id: 'asc' }
      }
    },
    where: { organisationId },
    orderBy: { id: 'asc' }
  });
  const streams = streamRows.map(({ id, name, sourceDeviceId, sourceDevice, exposures }) => {
    // Only a camera can be pulled from, and only while it is switched on.
    const enabled = sourceDevice?.camera?.state === 'enabled';
    const origin: Origin =
      sourceDeviceId === null
        ? { kind: 'publisher' }
        : { kind: 'camera', deviceId: sourceDeviceId, networkId: sourceDevice?.networkId ?? null, enabled };
    const deliveries = exposures.map(exposure => ({
      id: exposure.id,
      gatewayId: exposure.gatewayId,
      feedDeliveryId: exposure.upstreamExposureId,
      pinnedDeviceId: exposure.publisherDeviceId
    }));
    return { id, name, origin, deliveries };
  });

  const outputRows = await db.query.outputs.findMany({
    columns: { id: true, name: true, inputGatewayId: true },
    with: {
      device: { columns: { deviceId: true } },
      previews: { columns: { id: true, gatewayId: true }, orderBy: { id: 'asc' } },
      forwards: { columns: { id: true, channelId: true, enabled: true }, orderBy: { id: 'asc' } }
    },
    where: { organisationId },
    orderBy: { id: 'asc' }
  });
  const outputs = outputRows.map(({ device, ...output }) => ({ ...output, agentId: device?.deviceId ?? null }));

  const cameraIds = cameraRows.map(camera => camera.id);
  return { organisationId, agents: agentRows, cameraIds, gateways: [...builtin, ...own], streams, outputs };
}

/**
 * Where a stream that is not made yet would come from: the camera named, as the facts say a stream's origin, or a
 * publisher for none. A device that is no camera, or not the organisation's, is a camera that is not switched on.
 */
export async function loadOrigin(organisationId: string, sourceDeviceId: string | null): Promise<Origin> {
  if (sourceDeviceId === null) return { kind: 'publisher' };
  const db = useDB({ trusted: true });
  const [row] = await db
    .select({ networkId: devices.networkId, state: cameras.state })
    .from(devices)
    .leftJoin(cameras, eq(cameras.id, devices.id))
    .where(and(eq(devices.organisationId, organisationId), eq(devices.id, sourceDeviceId)));
  return {
    kind: 'camera',
    deviceId: sourceDeviceId,
    networkId: row?.networkId ?? null,
    enabled: row?.state === 'enabled'
  };
}
