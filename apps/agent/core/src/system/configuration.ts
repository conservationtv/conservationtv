import { setTimeout as sleep } from 'node:timers/promises';
import { cameraOrigin } from '@conservationtv/cameras';
import type { Client } from '@conservationtv/studio-sdk';
import { getLogger } from '@logtape/logtape';
import { servedGateway, type DutiesConfiguration } from '../gateway/duties.ts';
import { gatewaySpecs, relayTrafficSpec, type GatewayLeases, type GatewaySpecs } from '../gateway/index.ts';
import type { CamerasSpec, ProbesSpec } from '../cameras/index.ts';
import type { RelayTrafficSpec } from '../gateway/relay-traffic/runtime.ts';
import type { PeersSpec } from '../iroh/peers.ts';
import { outputSpecs, type ChatSpec, type OutputLeases, type OutputSpecs } from '../output/index.ts';
import { REPORT_INTERVAL_MS } from '../reporting/sampler.ts';
import { type RelayReach, useRelayReach } from '../relays.ts';
import {
  type AgentPublisher,
  type DeliveringConfiguration,
  type DeviceConfiguration,
  type NegotiatingConfiguration,
  type ObsSection,
  type PublisherAsk,
  type PulledPath,
  type RelaysSection,
  type UrlProbe,
  useStudio
} from '../studio.ts';

const INTERVAL_MS = 30_000;

const logger = getLogger(['agent', 'studio']);

/** The specs the configuration gives each key: absent for a runtime it leaves out. */
export type StudioSpecs = Partial<GatewaySpecs & RelaySpecs & OutputSpecs & ReachSpecs>;

interface RelaySpecs {
  relayTraffic: RelayTrafficSpec;
}

interface ReachSpecs {
  probes: ProbesSpec;
  cameras: CamerasSpec;
  chat: ChatSpec;
  peers: PeersSpec;
}

export type ApplyStudioSpecs = (specs: StudioSpecs) => Promise<void>;

interface Leases {
  gateway: GatewayLeases;
  output: OutputLeases;
}

/**
 * Ask for the configuration now and every `INTERVAL_MS` until `signal` aborts, applying each answer. A failed ask
 * keeps the spec as it was, and is tried again next time. Resolves once stopped.
 */
export async function watchStudioConfiguration(signal: AbortSignal, apply: ApplyStudioSpecs): Promise<void> {
  const studio = useStudio();
  const reach = useRelayReach();
  const leases: Leases = {
    gateway: { publish: new Map(), retries: new Map(), watch: new Map(), stats: new Map() },
    output: { previews: new Map() }
  };
  while (!signal.aborted) {
    try {
      const configuration = await askConfiguration(studio);
      await apply(await studioSpecs(configuration, studio, leases));
    } catch (error) {
      if (!signal.aborted) logger.error('Asking for the configuration failed: {error}', { error });
    }
    await nextAsk(signal, reach);
  }
}

async function nextAsk(signal: AbortSignal, reach: RelayReach): Promise<void> {
  const waiting = new AbortController();
  const forget = reach.onChange(() => waiting.abort());
  try {
    await sleep(INTERVAL_MS, undefined, { signal: AbortSignal.any([signal, waiting.signal]) });
  } catch {
  } finally {
    forget();
  }
}

/**
 * One answer from the studio API, signed as the agent's device: at version 6, which says what the plan has it do and
 * names nothing it runs, where the API serves it; otherwise at version 5, which says what to publish and where but not
 * by which protocol; otherwise at version 4, which serves each exposure at one path and
 * names MoQ for each publisher; otherwise at version 3, which gives the agent its cameras and who signs each preview's
 * tokens; otherwise at version 2, which says what to probe by URL, each preview signed by no one, so its token is kept
 * until it expires; and otherwise at version 1, as an API from before cameras were probed gives it, with nothing to
 * probe. Before version 4 each path and publisher names its rendition (`onePathEach`); before version 5 each publisher
 * and preview the protocol it is published by, which it keeps (`upgraded`).
 */
async function askConfiguration(studio: Client): Promise<DeviceConfiguration> {
  await studio.handshake();
  const { get } = studio.deviceConfiguration;
  if (get.version === 6) return withCameraUrls(fromVersion6(answered(await get.v6())));
  if (get.version === 5) return withCameraUrls(answered(await get.v5()));
  if (get.version === 4) return withCameraUrls(fromVersion4(answered(await get.v4())));
  if (get.version === 3) return fromVersion3(answered(await get.v3()));
  if (get.version === 2) return fromVersion2(answered(await get.v2()));
  return fromVersion1(answered(await get.v1()));
}

/** An answer, or the error it was, thrown. */
function answered<Answer>(answer: Answer | Error): Answer {
  if (answer instanceof Error) throw answer;
  return answer;
}

/** A publisher as versions before 5 give it, once it reads one path: by the protocol it is published by. */
interface ToldPublisher {
  exposureId: string;
  connect: PublisherAsk;
  path: string;
}

/**
 * Publishers from before version 5 as the agent works from them: each keeping the protocol it was told, at a gateway
 * those versions don't name, with credentials they say nothing of, so nothing but expiry renews them, as before.
 */
function upgraded(publishers: readonly ToldPublisher[]): AgentPublisher[] {
  return publishers.map(({ exposureId, connect, path }) => ({
    exposureId,
    gatewayId: '',
    connect,
    path,
    credentials: 'none'
  }));
}

function fromVersion6(configuration: DutiesConfiguration): UpgradedConfiguration {
  const { gateway, output, ...rest } = configuration;
  const told: UpgradedConfiguration = { ...rest };
  if (output !== undefined) told.obs = output;
  if (gateway !== undefined) told.mediamtx = servedGateway(gateway);
  return told;
}

function fromVersion4(configuration: DeliveringConfiguration): UpgradedConfiguration {
  const { mediamtx, ...rest } = configuration;
  if (mediamtx === undefined) return rest;
  return { ...rest, mediamtx: { ...mediamtx, publishers: upgraded(mediamtx.publishers) } };
}

function fromVersion3(configuration: VersionAnswer<'v3'>): DeviceConfiguration {
  const { mediamtx, chat, ...others } = configuration;
  const rest = { ...others, chat: chat === undefined ? undefined : { ...chat, standard: [] } };
  if (mediamtx === undefined) return withCameraUrls(rest);
  const { stats, publishers, ...section } = onePathEach(mediamtx);
  const upgradedSection = { ...section, publishers: upgraded(publishers) };
  return withCameraUrls({ ...rest, mediamtx: upgradedSection, relays: publishedRelays(stats) });
}

function fromVersion2({ mediamtx, obs, show }: VersionAnswer<'v2'>): DeviceConfiguration {
  if (mediamtx === undefined) return { obs: obs && unsigned(obs), show };
  const { stats, publishers, ...section } = onePathEach(mediamtx);
  const told = { ...section, publishers: upgraded(publishers) };
  return { mediamtx: told, relays: publishedRelays(stats), obs: obs && unsigned(obs), show };
}

function fromVersion1({ mediamtx, obs, show }: VersionAnswer<'v1'>): DeviceConfiguration {
  if (mediamtx === undefined) return { obs: obs && unsigned(obs), show };
  const { stats, publishers, ...section } = onePathEach(mediamtx);
  const told = { ...section, publishers: upgraded(publishers), probes: [] };
  return { mediamtx: told, relays: publishedRelays(stats), obs: obs && unsigned(obs), show };
}

/**
 * The `relays` section, from the stats a version before 4 names in its `mediamtx` section: those of the gateways the
 * agent publishes to, with nothing to watch, since those versions cover only what the agent publishes.
 */
function publishedRelays(stats: RelaysSection['stats']): RelaysSection | undefined {
  return stats.length === 0 ? undefined : { stats, watched: [] };
}

/** What a version of `deviceConfiguration.get` answers. */
type VersionAnswer<Version extends 'v1' | 'v2' | 'v3'> = Exclude<
  Awaited<ReturnType<Client['deviceConfiguration']['get'][Version]>>,
  Error
>;

type UnsignedObsSection = NonNullable<
  Exclude<Awaited<ReturnType<Client['deviceConfiguration']['get']['v2']>>, Error>['obs']
>;

function unsigned(obs: UnsignedObsSection): ObsSection {
  return { ...obs, previews: obs.previews.map(preview => ({ ...preview, signer: null })) };
}

/** What versions before 4 call the one rendition every path and publisher delivers. */
const ONLY_RENDITION = 'default';

interface RenditionPath {
  rendition: string;
}

interface PublishedRendition {
  rendition: string;
  path: string;
}

/** A publisher as versions before 4 give it: each rendition it publishes. */
interface RenditionPublisher<Connect> {
  exposureId: string;
  connect: Connect;
  renditions: PublishedRendition[];
}

/** The `mediamtx` section as versions before 4 give it. */
interface RenditionSection<Path extends RenditionPath, Connect> {
  paths: Path[];
  publishers: RenditionPublisher<Connect>[];
}

/**
 * A `mediamtx` section from before version 4 as version 4 says it: each exposure's `default` path, and each publisher
 * reading that. An API from before the renditions went may name others, which nothing reads now: they are left out.
 */
function onePathEach<Path extends RenditionPath, Connect, Section extends object>(
  mediamtx: Section & RenditionSection<Path, Connect>
) {
  const { paths, publishers, ...rest } = mediamtx;
  const delivered = paths
    .filter(path => path.rendition === ONLY_RENDITION)
    .map(({ rendition: _rendition, ...path }) => path);
  const published = publishers.flatMap(({ exposureId, connect, renditions }) => {
    const read = renditions.find(({ rendition }) => rendition === ONLY_RENDITION);
    return read === undefined ? [] : [{ exposureId, connect, path: read.path }];
  });
  return { ...rest, paths: delivered, publishers: published };
}

function withCameraUrls(configuration: UpgradedConfiguration): DeviceConfiguration {
  const { mediamtx, ...rest } = configuration;
  if (mediamtx === undefined) return rest;
  const cameras = new Map((configuration.cameras?.cameras ?? []).map(camera => [camera.id, camera]));
  const origin = (cameraId: string) => {
    const camera = cameras.get(cameraId);
    return camera === undefined ? undefined : cameraOrigin(camera.settings, camera.credentials);
  };
  const paths = mediamtx.paths.flatMap(path => pulledPath(path, origin));
  const probes: UrlProbe[] = [];
  for (const { subjectId, cameraId } of mediamtx.probes) {
    const url = origin(cameraId);
    if (url !== undefined) probes.push({ subjectId, url });
  }
  return { ...rest, mediamtx: { ...mediamtx, paths, probes } };
}

/** A path as versions 4 and 5 give it. */
type DeliveringPath = NonNullable<NegotiatingConfiguration['mediamtx']>['paths'][number];

type NegotiatingMediamtx = NonNullable<NegotiatingConfiguration['mediamtx']>;

interface UpgradedConfiguration extends Omit<NegotiatingConfiguration, 'mediamtx' | 'obs'> {
  mediamtx?: UpgradedMediamtx;
  obs?: ObsSection;
}

interface UpgradedMediamtx extends Omit<NegotiatingMediamtx, 'publishers'> {
  publishers: AgentPublisher[];
}

function pulledPath(
  { source, ...path }: DeliveringPath,
  origin: (cameraId: string) => string | undefined
): PulledPath[] {
  if ('push' in source) {
    const { keySha256 } = source.push;
    return [keySha256 === null ? path : { ...path, keySha256 }];
  }
  if ('path' in source) return [{ ...path, source }];
  const url = origin(source.cameraId);
  return url === undefined ? [] : [{ ...path, source: { url } }];
}

async function studioSpecs(configuration: DeviceConfiguration, studio: Client, leases: Leases): Promise<StudioSpecs> {
  let specs: StudioSpecs = {};
  if (configuration.mediamtx !== undefined) {
    const gateway = await gatewaySpecs(configuration.mediamtx, studio, leases.gateway);
    specs = { ...specs, ...gateway };
    const cameras = configuration.mediamtx.probes;
    if (cameras.length > 0) specs = { ...specs, probes: { intervalMs: REPORT_INTERVAL_MS, cameras } };
  } else leases.gateway.publish.clear();
  const publishers = specs.streams?.publishers ?? [];
  const relayTraffic = await relayTrafficSpec(configuration.relays, publishers, studio, leases.gateway);
  if (relayTraffic !== undefined) specs = { ...specs, relayTraffic };
  if (configuration.obs !== undefined) {
    const output = await outputSpecs(configuration.obs, configuration.show, studio, leases.output);
    specs = { ...specs, ...output };
  } else leases.output.previews.clear();
  return { ...specs, ...reachSpecs(configuration) };
}

/**
 * The `cameras`, `chat` and `peers` specs, of the sections of the same names: each left out with its section, as all
 * are by a studio API from before version 3. Without `peers` the agent serves anyone, as it did then.
 */
function reachSpecs({ cameras, chat, peers }: DeviceConfiguration): Partial<ReachSpecs> {
  const specs: Partial<ReachSpecs> = {};
  if (cameras !== undefined) specs.cameras = { issuer: cameras.grants.issuer, cameras: cameras.cameras };
  if (chat !== undefined) specs.chat = chat;
  if (peers !== undefined) specs.peers = { peers };
  return specs;
}
