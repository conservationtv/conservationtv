// A world as the plan's facts (apps/studio/api/src/plan/facts.ts), so the plan the mock API answers with is the one
// the API's own planner makes of the same topology: the planner, its reader routes and each kind's gateway record are
// imported, never copied, as the status rule and a show's lineup are.
import { recordOf } from '../../../api/src/gateways/index.ts';
import { plannedStatus } from '../../../api/src/health/status.ts';
import type { Facts, GatewayFact, Origin } from '../../../api/src/plan/facts.ts';
import { agentPlans } from '../../../api/src/plan/duties.ts';
import { plan } from '../../../api/src/plan/plan.ts';
import { proposeDelivery, proposeStream } from '../../../api/src/plan/propose.ts';
import { planGateways, routes } from '../../../api/src/plan/routes.ts';
import { STUDIO_RULES } from '../../../api/src/rules.ts';
import { SettingsSchema } from '../../../api/src/topology/settings.ts';
import { catalogue } from '../../../../../packages/rules/src/index.ts';
import { BUILTIN_GATEWAY_ID } from './generate.ts';
import type {
  DeliveryProposeV1Input,
  PlanProposeV1Input,
  PublishingGetV1Output
} from '@conservationtv/studio-sdk/versions';
import type { World } from './model.ts';

interface Identified {
  id: string;
}

interface Dated extends Identified {
  createdAt: string;
}

const byId = (a: Identified, b: Identified) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const oldestFirst = (a: Dated, b: Dated) =>
  a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : byId(a, b);

/** The world's topology as `loadFacts` reads an organisation's: each list in the order the plan keeps. */
export function factsOf(world: World, organisationId: string): Facts {
  const agents = [...world.agents].sort(byId).map(agent => ({
    id: agent.id,
    name: agent.device?.name ?? agent.id,
    networkId: agent.networkId,
    active: agent.active
  }));
  const builtin: GatewayFact = {
    id: BUILTIN_GATEWAY_ID,
    name: 'conservation.tv',
    networkId: null,
    record: recordOf(BUILTIN_GATEWAY_ID, 'conservationtv', {}, false)
  };
  const own = [...world.gateways].sort(byId).map(({ id, name, kind, networkId, settings }): GatewayFact => ({
    id,
    name,
    networkId,
    // A world's hosted relays are registered with their stats page, as one set up in the studio is.
    record: recordOf(id, kind, SettingsSchema.parse(settings), kind === 'irlrelays')
  }));
  const enabled = new Set(world.cameras.filter(camera => camera.state === 'enabled').map(camera => camera.id));
  const networks = new Map(world.devices.map(device => [device.id, device.networkId]));
  const streams = [...world.streams].sort(byId).map(stream => {
    const origin: Origin =
      stream.sourceDeviceId === null
        ? { kind: 'publisher' }
        : {
            kind: 'camera',
            deviceId: stream.sourceDeviceId,
            networkId: networks.get(stream.sourceDeviceId) ?? null,
            enabled: enabled.has(stream.sourceDeviceId)
          };
    const deliveries = [...stream.exposures].sort(oldestFirst).map(exposure => ({
      id: exposure.id,
      gatewayId: exposure.gatewayId,
      feedDeliveryId: exposure.upstreamExposureId,
      pinnedDeviceId: exposure.publisherDeviceId
    }));
    return { id: stream.id, name: stream.name, origin, deliveries };
  });
  const outputs = [...world.outputs].sort(byId).map(output => ({
    id: output.id,
    name: output.name,
    agentId: output.device?.deviceId ?? null,
    inputGatewayId: output.inputGatewayId,
    previews: [...output.previews].sort(oldestFirst).map(({ id, gatewayId }) => ({ id, gatewayId })),
    forwards: [...output.forwards]
      .sort(oldestFirst)
      .map(({ id, channelId, enabled: on }) => ({ id, channelId, enabled: on }))
  }));
  const cameraIds = world.cameras.map(camera => camera.id).sort();
  return { organisationId, agents, cameraIds, gateways: [builtin, ...own], streams, outputs };
}

/** The organisation's plan, as `organisations.plan.get` answers it. */
export function planOf(world: World, organisationId: string) {
  const facts = factsOf(world, organisationId);
  const planned = plan(facts);
  return { ...planned, routes: routes(facts), gateways: planGateways(facts), agents: agentPlans(planned, facts) };
}

/** What the organisation's status reads of its plan, as the API's status route gives it. */
export function plannedStatusOf(world: World, organisationId: string) {
  const facts = factsOf(world, organisationId);
  const planned = plan(facts);
  return plannedStatus(planned, agentPlans(planned, facts));
}

/** A value that is plainly not a real secret, the same each time for the same delivery. */
const sample = (what: string, id: string) => `scenario-${what}-${id.slice(0, 8)}`;

/**
 * What an encoder publishes a pushed stream's delivery with, as `organisations.streams.exposures.publishing.get`
 * answers it: undefined for a delivery the world has not, or of a stream with a source of its own. Which gateways take
 * encoders and how each admits one are the gateway's record's; the addresses and the key are made up, and say so.
 */
export function publishingOf(world: World, streamId: string, exposureId: string): PublishingGetV1Output | undefined {
  const stream = world.streams.find(candidate => candidate.id === streamId);
  const exposure = stream?.exposures.find(candidate => candidate.id === exposureId);
  if (stream === undefined || exposure === undefined || stream.sourceDeviceId !== null) return undefined;
  const { gatewayId } = exposure;
  const gateway = world.gateways.find(candidate => candidate.id === gatewayId);
  const publishing = { exposureId, gatewayId, keyCreatedAt: stream.createdAt };
  // The built-in gateway is published to only from the studio.
  if (gateway === undefined) return { ...publishing, encoders: false, admission: 'streamKey', key: null, servers: [] };
  const host = gateway.tls?.hostname ?? 'relay.example';
  if (gateway.kind === 'irlrelays') {
    // Only the pair it is used by, SRT's: published by SRTLA or SRT.
    const servers: PublishingGetV1Output['servers'] = [
      { protocol: 'srtla', url: `srtla://${host}:4002?streamid=${sample('publish', gatewayId)}`, fields: [] },
      { protocol: 'srt', url: `srt://${host}:4001?streamid=${sample('publish', gatewayId)}`, fields: [] }
    ];
    return { ...publishing, encoders: true, admission: 'own', key: null, servers };
  }
  const key = sample('key', streamId);
  const servers: PublishingGetV1Output['servers'] = [
    {
      protocol: 'rtmps',
      url: `rtmps://${host}/${exposureId}/live`,
      fields: [
        { name: 'server', label: 'Server', value: `rtmps://${host}/${exposureId}`, secret: false },
        { name: 'key', label: 'Stream key', value: `live?key=${key}`, secret: true }
      ]
    }
  ];
  return { ...publishing, encoders: true, admission: 'streamKey', key, servers };
}

/** A stream that is not made yet, as `organisations.plan.propose` is asked of it. */
type StreamAsk = Omit<PlanProposeV1Input, 'id'>;

/** What the stream asked for would be made with, as `organisations.plan.propose` answers it: the API's own proposal. */
export function proposalOf(world: World, organisationId: string, ask: StreamAsk) {
  const facts = factsOf(world, organisationId);
  const sourceDeviceId = ask.sourceDeviceId ?? null;
  const device = world.devices.find(candidate => candidate.id === sourceDeviceId);
  const camera = world.cameras.find(candidate => candidate.id === sourceDeviceId);
  const origin: Origin =
    sourceDeviceId === null
      ? { kind: 'publisher' }
      : {
          kind: 'camera',
          deviceId: sourceDeviceId,
          networkId: device?.networkId ?? null,
          enabled: camera?.state === 'enabled'
        };
  return proposeStream(facts, {
    origin,
    gatewayIds: ask.gatewayIds ?? [],
    publisherDeviceId: ask.publisherDeviceId ?? null
  });
}

/** One delivery to make or change, as `organisations.plan.deliveries.propose` is asked of it. */
type DeliveryAsk = Omit<DeliveryProposeV1Input, 'id'>;

/** How the plan would move the delivery asked for, as the API answers it: undefined for a stream not there. */
export function deliveryProposalOf(world: World, organisationId: string, ask: DeliveryAsk) {
  return proposeDelivery(factsOf(world, organisationId), {
    streamId: ask.streamId,
    deliveryId: ask.exposureId ?? null,
    gatewayId: ask.gatewayId,
    feedDeliveryId: ask.upstreamExposureId ?? null,
    pinnedDeviceId: ask.publisherDeviceId ?? null
  });
}

/** The rules plans are made by, as `plan.rules.list` answers: the API's own. */
export function planRules() {
  return catalogue(STUDIO_RULES);
}
