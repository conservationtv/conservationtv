import type { Protocol } from '@conservationtv/protocols';
import { programSubject } from '@conservationtv/reports';
import { cameraOrigin } from '@conservationtv/cameras';
import type { AuthenticatedDevice } from '../../middleware/device.ts';
import { trustedTransaction } from '../../db/transaction.ts';
import { ensureGatewayTls } from '../../gateways/certificates.ts';
import { gatewayProvider } from '../../gateways/index.ts';
import { loadFacts } from '../../plan/load.ts';
import { plan } from '../../plan/plan.ts';
import { credentialsRevision, projectGateway, projectRelays } from '../../plan/project.ts';
import { ONLY_RENDITION } from '../../topology/renditions.ts';
import type { OutputRenderer } from '../../topology/output-recorder-kinds.ts';
import { useEnvironment } from '../../env/env.ts';
import { selectListenedCommands, selectListenedStandardCommands } from '../../services/chat-commands.ts';
import { selectDeviceOutput, selectOutputPlan } from '../../services/outputs.ts';
import { selectStreamKeyDigests } from '../../services/publishing.ts';
import { selectShownLayers } from '../../services/shows.ts';
import {
  mediamtxAuth,
  selectActiveNetwork,
  selectCameras,
  selectExposureSizes,
  selectGatewayIdentity,
  selectGatewayKinds,
  selectGatewaySigners,
  selectNetworkCameras,
  selectPeers,
  selectGatewayAddresses
} from './helpers.ts';
import type {
  AgentDuty,
  CamerasConfiguration,
  ChatConfiguration,
  StandardChatConfiguration,
  ControllingConfiguration,
  DeliveringConfiguration,
  DutiesConfiguration,
  MoqDeviceConfiguration,
  NegotiatingConfiguration,
  ObsConfiguration,
  PlannedCamera,
  PlannedDeviceConfiguration,
  PlannedMediamtxConfiguration,
  PlannedObsConfiguration,
  PlannedPath,
  PlannedProbe,
  ProbingConfiguration,
  RelaysConfiguration,
  ShowConfiguration,
  SignedObsConfiguration,
  TransportedDutiesConfiguration,
  TransportedShowLayer
} from './types.ts';

export type * from './types.ts';

// A device's configuration: what it should be doing, derived from the topology whenever it asks, never stored. Only
// agents have one so far, with a section for each runtime it runs, and none for those it doesn't.
//
// What an agent carries, holds and watches is its part of the organisation's plan (src/plan): the topology is read
// once (`loadFacts`), planned as a pure function of it (`plan`), and the agent's legs are said as what it runs
// (`projectGateway`, `projectRelays`). The network's active agent runs the gateway on its network (`mediamtx`): a path
// for each delivery it holds there, a publisher for each it sends on to another gateway, and a path for each output's
// preview delivered to it. An agent that watches deliveries on relays is given where to read their stats, each
// delivery to watch, and each stats page to poll (`relays`, from version 4). The plan says what to publish and where;
// how is the agent's to ask, by the protocols it can send (`connect`), and the gateway's provider's to settle on
// (src/gateways/provider.ts). Versions before 5 are told MoQ, and only the legs a gateway takes by it
// (src/configuration/protocols.ts); versions before 4 say each path and publisher at the `default` rendition
// (`withPathRenditions`).
//
// An output's agent runs OBS (`obs`): the output's encoding, its enabled forwards, its previews and its recorder, and
// who drives its scenes; and, while the output follows a show under `show` control, the show (`show`), which drives
// them: from version 6, the layers shown now over its base, each a vignette stream its agent stacks in OBS over the
// show's own. While that output goes out to a Twitch channel and the organisation has chat commands, the agent listens to
// the channel's chat for them (`chat`). The active agent also controls the cameras on its network (`cameras`), for
// whoever presents a grant this API signed (src/cameras/grants.ts), and every agent serves the organisation's other
// agents and browsers over iroh (`peers`).
//
// Each publisher carries a revision of what admits its stream (`credentials`): a digest of its key's, for a pushed
// stream, so when the key is replaced or removed the agent asks for a credential again, rather than finding out by
// being refused.
//
// After the plan, outside its transaction since it waits on the network, the gateway's hostname and certificate
// (src/gateways/certificates.ts): pointed at the agent's preferred address, and issued or renewed when due.

/**
 * A device's configuration as planned, with its gateway's duties as the plan says them, and the layers of the show
 * its output follows and what draws its output's programme, which the versions from 6 tell it.
 */
interface PlannedDevice {
  configuration: PlannedDeviceConfiguration;
  duties?: AgentDuty[];
  layers?: TransportedShowLayer[];
  renderer?: OutputRenderer;
}

/** The signing device's configuration, read by trusted code: a device principal cannot read the topology. */
async function planDevice(device: AuthenticatedDevice): Promise<PlannedDevice> {
  if (device.kind !== 'agent') {
    throw new Error('Currently planning configuration is only supported for agents.');
  }
  // One after the other: each is a trusted transaction, on the one admin connection.
  const { gateway, relays } = await planTopology(device);
  const { obs, show, layers, renderer, chat } = await planOutput(device);
  const { cameras, peers } = await planReach(device, gateway?.cameras ?? []);
  const configuration = { mediamtx: gateway?.configuration, relays, cameras, obs, show, chat, peers };
  return { configuration, duties: gateway?.duties, layers, renderer };
}

/** The signing device's configuration as the released versions say it, each its own way. */
export async function planConfiguration(device: AuthenticatedDevice): Promise<PlannedDeviceConfiguration> {
  const { configuration } = await planDevice(device);
  return configuration;
}

/**
 * The signing device's configuration as version 7 returns it: what the plan has it do, in the plan's words, with
 * nothing named for what it runs. The same plan as the versions before it are said from.
 */
export async function planDuties(device: AuthenticatedDevice): Promise<TransportedDutiesConfiguration> {
  const { configuration, duties, layers, renderer } = await planDevice(device);
  const { mediamtx, obs, show, ...rest } = withNegotiation(configuration);
  const told: TransportedDutiesConfiguration = rest;
  if (obs !== undefined) told.output = { ...obs, renderer: renderer ?? 'obs' };
  if (show !== undefined) told.show = { ...show, layers: layers ?? [] };
  if (mediamtx === undefined || duties === undefined) return told;
  const { gatewayId, auth, tls, probes, previews } = mediamtx;
  told.gateway = {
    gatewayId,
    organisationId: device.organisationId,
    auth,
    ...(tls !== undefined && { tls }),
    duties,
    cameraIds: probes.map(probe => probe.cameraId),
    previewIds: (previews ?? []).map(preview => preview.previewId)
  };
  return told;
}

/**
 * The configuration as version 6 returns it: the show's layers without their transports. Agents that ask for it follow
 * every layer by WebSocket, so a stream followed any other way is left out of what they are told.
 */
export function withWebSocketLayers({ show, ...rest }: TransportedDutiesConfiguration): DutiesConfiguration {
  if (show === undefined) return rest;
  const layers = show.layers
    .filter(layer => layer.transport === 'websocket')
    .map(({ transport: _transport, ...layer }) => layer);
  return { ...rest, show: { ...show, layers } };
}

/**
 * The configuration as version 5 returns it: as planned, without what the plan keeps for earlier versions, the gateways'
 * ingest and the stats asks `relays` has.
 */
export function withNegotiation(configuration: PlannedDeviceConfiguration): NegotiatingConfiguration {
  const { mediamtx, obs, ...rest } = configuration;
  const negotiating: NegotiatingConfiguration = rest;
  if (obs !== undefined) {
    const previews = obs.previews.map(({ ingest: _ingest, ...preview }) => preview);
    negotiating.obs = { ...obs, previews };
  }
  if (mediamtx !== undefined) {
    const { stats: _stats, publishers, ...delivering } = mediamtx;
    negotiating.mediamtx = {
      ...delivering,
      publishers: publishers.map(({ ingest: _ingest, ...publisher }) => publisher)
    };
  }
  return negotiating;
}

/** The configuration as version 4 returns it: where to read the relays' stats is `relays`'s alone. */
export function withRelays(configuration: MoqDeviceConfiguration): DeliveringConfiguration {
  const { mediamtx, ...rest } = configuration;
  if (mediamtx === undefined) return rest;
  const { stats: _stats, ...delivering } = mediamtx;
  return { ...rest, mediamtx: delivering };
}

/**
 * The configuration as version 3 returns it: each path delivering its exposure's `default` rendition, and each
 * publisher publishing that one rendition from it, which agents from before version 4 join into the broadcast readers
 * watch, as they would several.
 */
export function withPathRenditions(configuration: MoqDeviceConfiguration): ControllingConfiguration {
  // Those agents follow the stats of the gateways they publish to, and watch nothing: `relays` is not theirs.
  const { mediamtx, relays: _relays, chat: planned, ...withoutChat } = configuration;
  const chat = planned && withoutStandard(planned);
  const rest = chat === undefined ? withoutChat : { ...withoutChat, chat };
  if (mediamtx === undefined) return rest;
  // Those agents pull every path from somewhere: a pushed one, and whatever publishes from it, is left out.
  const pushed = new Set(mediamtx.paths.filter(path => 'push' in path.source).map(path => path.name));
  const paths = mediamtx.paths.flatMap(({ source, ...path }) =>
    'push' in source ? [] : [{ ...path, source, rendition: ONLY_RENDITION }]
  );
  const read = mediamtx.publishers.filter(publisher => !pushed.has(publisher.path));
  const publishers = read.map(({ exposureId, connect, path }) => ({
    exposureId,
    connect,
    layout: 'tracks' as const,
    renditions: [{ rendition: ONLY_RENDITION, path }]
  }));
  return { ...rest, mediamtx: { ...mediamtx, paths, publishers } };
}

/**
 * The `chat` runtime as version 3 says it: the organisation's own commands alone, and none without any, as it was
 * before the standard commands.
 */
function withoutStandard(chat: StandardChatConfiguration): ChatConfiguration | undefined {
  const { standard: _standard, ...own } = chat;
  return own.commands.length === 0 ? undefined : own;
}

/**
 * The configuration as versions before 3 return it: each camera a path is pulled from, or probed at, as the URL its
 * driver gives, credentials included, which those agents pull as it is; and without what they don't read.
 */
export function withCameraUrls(configuration: ControllingConfiguration): ProbingConfiguration {
  const { mediamtx, show } = configuration;
  const obs = configuration.obs && withoutSigners(configuration.obs);
  if (mediamtx === undefined) return { obs, show };
  const cameras = new Map((configuration.cameras?.cameras ?? []).map(camera => [camera.id, camera]));
  const origin = (cameraId: string) => {
    const camera = cameras.get(cameraId)!;
    return cameraOrigin(camera.settings, camera.credentials);
  };
  const paths: PlannedPath[] = mediamtx.paths.map(({ source, ...path }) => ({
    ...path,
    source: 'cameraId' in source ? { url: origin(source.cameraId) } : { path: source.path }
  }));
  const probes: PlannedProbe[] = mediamtx.probes.map(({ subjectId, cameraId }) => ({
    subjectId,
    url: origin(cameraId)
  }));
  return { mediamtx: { ...mediamtx, paths, probes }, obs, show };
}

/** The `obs` runtime as versions before 3 return it: as it was before previews said who signs their tokens. */
function withoutSigners(obs: SignedObsConfiguration): ObsConfiguration {
  const previews = obs.previews.map(({ previewId, gatewayId, connect }) => ({ previewId, gatewayId, connect }));
  return { ...obs, previews };
}

/** The `mediamtx` runtime, with the cameras its paths and probes name. */
interface PlannedGateway {
  configuration: PlannedMediamtxConfiguration;
  duties: AgentDuty[];
  cameras: PlannedCamera[];
}

/** Who and what the agent reaches: the cameras it controls and pulls from, and the peers it serves. */
interface PlannedReach {
  cameras?: CamerasConfiguration;
  peers: ControllingConfiguration['peers'];
}

/**
 * The `cameras` runtime, for a network's active agent: the cameras on its network, and those `sources` its streams are
 * pulled from, each once; and the peers any agent serves.
 */
async function planReach(device: AuthenticatedDevice, sources: PlannedCamera[]): Promise<PlannedReach> {
  const { peers, local } = await trustedTransaction(
    async () => {
      const networkId = await selectActiveNetwork(device);
      const onNetwork = networkId === undefined ? [] : await selectNetworkCameras(device.organisationId, networkId);
      return { peers: await selectPeers(device), local: onNetwork };
    },
    { name: 'configuration.reach' }
  );
  const cameras = new Map([...sources, ...local].map(camera => [camera.id, camera]));
  if (cameras.size === 0) return { peers };
  const environment = useEnvironment();
  return { cameras: { cameras: [...cameras.values()], grants: { issuer: environment.variables.APP_URL } }, peers };
}

/** The agent's part of the plan: the gateway it runs, if it runs one, and what it watches on relays. */
interface PlannedTopology {
  gateway?: PlannedGateway;
  relays?: RelaysConfiguration;
}

/**
 * The agent's part of the organisation's plan (src/plan): the `mediamtx` runtime, for the network's active agent on a
 * network with a gateway an agent runs, its streams' paths and publishers and a path for each output's preview
 * delivered there; and the `relays` runtime, for an agent that watches deliveries on relays. The topology is read once
 * and planned from that alone; what an agent is told beside the plan (key digests, stats pages, its cameras as they
 * are registered) is read in the same transaction.
 */
async function planTopology(device: AuthenticatedDevice): Promise<PlannedTopology> {
  const planned = await trustedTransaction(
    async () => {
      const { facts, pages } = await loadFacts(device.organisationId);
      const organisationPlan = plan(facts);
      const pushed = facts.streams.filter(stream => stream.origin.kind === 'publisher').map(stream => stream.id);
      const keyDigests = await selectStreamKeyDigests(pushed);
      const projected = projectGateway(organisationPlan, facts, device.id, keyDigests);
      const published = new Set((projected?.publishers ?? []).map(publisher => publisher.exposureId));
      const relays = projectRelays(organisationPlan, facts, device.id, published, pages);
      if (projected === undefined) return { relays };

      const { gatewayId, previews, duties: planned, ...runs } = projected;
      const sent = planned.filter(duty => duty.does === 'send').map(duty => duty.deliveryId);
      const sized = await selectExposureSizes(sent);
      const duties = planned.map(({ deliveryId, streamId, does, source, gatewayId: at }): AgentDuty => {
        const keySha256 = keyDigests.get(streamId);
        const admission = { revision: credentialsRevision(keySha256), keySha256: keySha256 ?? null };
        const sizes = does === 'send' ? (sized.get(deliveryId) ?? []) : [];
        return { deliveryId, streamId, does, source, gatewayId: at, admission, sizes };
      });
      const configuration: PlannedMediamtxConfiguration = { gatewayId, auth: mediamtxAuth(gatewayId), ...runs };
      configuration.previews = previews;
      const gateway = await selectGatewayIdentity(gatewayId);
      const addresses = await selectGatewayAddresses(device.id);
      const cameras = await selectCameras(device.organisationId, namedCameras(configuration));
      return { relays, configuration, duties, gateway, addresses, cameras };
    },
    { name: 'configuration.topology' }
  );
  const { relays, configuration, duties, gateway, addresses, cameras } = planned;
  if (configuration === undefined) return { relays };

  const tls = await ensureGatewayTls(gateway, addresses);
  if (tls !== undefined) configuration.tls = tls;
  return { relays, gateway: { configuration, duties, cameras } };
}

/** The cameras the planned paths and probes name, each once, in the order they are first named. */
function namedCameras(configuration: PlannedMediamtxConfiguration): string[] {
  const named = new Set<string>();
  for (const { source } of configuration.paths) if ('cameraId' in source) named.add(source.cameraId);
  for (const probe of configuration.probes) named.add(probe.cameraId);
  return [...named];
}

/**
 * The output's runtimes, for the agent it runs on: `obs`, with what draws its programme, and `show` while it follows a
 * show, with its layers.
 */
interface PlannedOutput {
  obs?: PlannedObsConfiguration;
  renderer?: OutputRenderer;
  show?: ShowConfiguration;
  layers?: TransportedShowLayer[];
  chat?: StandardChatConfiguration;
}

/**
 * The `obs` runtime, for an output's agent: the output, how its programme is encoded and where it goes; and the `show`
 * runtime, for the show it follows under `show` control, where the show is followed.
 */
async function planOutput(device: AuthenticatedDevice): Promise<PlannedOutput> {
  const planned = await trustedTransaction(
    async () => {
      const output = await selectDeviceOutput(device.id);
      if (output === undefined) return undefined;
      const plan = await selectOutputPlan(output.outputId);
      const gatewayKinds = await selectGatewayKinds(output.organisationId);
      const commands = await selectListenedCommands(output.organisationId);
      const standard = await selectListenedStandardCommands(output.organisationId);
      const signers = await selectGatewaySigners(output.organisationId);
      const shown = output.showId === null ? [] : await selectShownLayers(output.organisationId, output.showId);
      return { output, plan: plan!, gatewayKinds, commands, standard, signers, shown };
    },
    { name: 'configuration.output' }
  );
  if (planned === undefined) return {};
  const { output, plan, gatewayKinds, commands, standard, signers, shown } = planned;
  const { outputId, organisationId, control, showId, renderer } = output;
  const { forwards, controlChannels, previews, recorders, ...encoding } = plan;
  const [recorder] = recorders;
  const obs: PlannedObsConfiguration = {
    output: { id: outputId, organisationId, control },
    encoding,
    forwards: forwards.map(forward => ({
      organisationId,
      channelId: forward.channelId,
      forwardId: forward.id,
      stats: forward.channel?.kind === 'twitch'
    })),
    previews: previews.map(preview => ({
      previewId: preview.id,
      gatewayId: preview.gatewayId,
      signer: signers.get(preview.gatewayId) ?? null,
      connect: { id: organisationId, outputId, previewId: preview.id, action: 'publish' },
      ingest: ingestOf(preview.gatewayId, gatewayKinds)
    })),
    ...(recorder && { recording: { recorderId: recorder.id, kind: recorder.kind, params: recorder.params } }),
    program: { subjectId: programSubject(outputId) }
  };
  const chat = planChat(organisationId, [...forwards, ...controlChannels], commands, standard);
  if (control !== 'show' || showId === null) return { obs, renderer, chat };
  const environment = useEnvironment();
  const apiUrl = environment.variables.APP_URL;
  const show = `/organisations/${organisationId}/shows/${showId}`;
  const url = new URL(`${show}/follow`, apiUrl);
  const layers = shown.map((layer): TransportedShowLayer => {
    const { id, url, transport } = layer;
    if (url !== null && transport !== null) return { id, url, transport, external: true };
    const follow = new URL(`${show}/layers/${id}/follow`, apiUrl);
    return { id, url: follow.href, transport: 'websocket', external: false };
  });
  return { obs, renderer, show: { id: showId, url: url.href }, layers, chat };
}

/**
 * A channel whose chat controls an output, as planning reads it: one it forwards to, or one of its control channels.
 */
type ChatChannelInput = Pick<
  NonNullable<Awaited<ReturnType<typeof selectOutputPlan>>>['forwards'][number],
  'channelId' | 'channel'
>;

/**
 * The `chat` runtime: the Twitch channels whose chat controls the output, the ones it goes out to and its control
 * channels, each read by the channel's login once, and the commands to listen for there. None without a channel, or
 * with nothing to listen for.
 */
function planChat(
  organisationId: string,
  inputs: ChatChannelInput[],
  commands: StandardChatConfiguration['commands'],
  standard: StandardChatConfiguration['standard']
): StandardChatConfiguration | undefined {
  const channels: StandardChatConfiguration['channels'] = [];
  for (const { channelId, channel } of inputs) {
    // Only Twitch chat is listened to, by the channel's login; a channel both forwarded to and controlling, once.
    if (channel?.kind !== 'twitch' || channel.externalLogin === null) continue;
    if (channels.some(listened => listened.channelId === channelId)) continue;
    channels.push({ channelId, platform: 'twitch', login: channel.externalLogin });
  }
  if (channels.length === 0 || commands.length + standard.length === 0) return undefined;
  return { organisationId, channels, commands, standard };
}

/** What the gateway is published to by: none for a kind with no provider, whose deliveries nothing publishes. */
function ingestOf(gatewayId: string, gatewayKinds: Map<string, string>): readonly Protocol[] {
  try {
    return gatewayProvider(gatewayId, gatewayKinds.get(gatewayId) ?? '').ingest;
  } catch {
    return [];
  }
}
