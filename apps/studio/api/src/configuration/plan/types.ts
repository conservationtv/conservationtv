import type { CarriedDuty } from '@conservationtv/duties';
import type { Protocol } from '@conservationtv/protocols';
import type { CameraCredentials, CameraSettings } from '@conservationtv/cameras';
import type { ChatAudience, StandardCommandName, StandardTarget } from '@conservationtv/chat';
import { z } from 'zod';
import type { CameraState } from '../../cameras/states.ts';
import type { OutputControl } from '../../topology/output-recorder-kinds.ts';
import { RenditionSchema, type Rendition } from '../../topology/renditions.ts';
import type { Settings } from '../../topology/settings.ts';

/** A URL MediaMTX pulls a path from while it is read, such as a camera's, credentials included. */
export interface UrlSource {
  url: string;
}

export interface LocalSource {
  path: string;
}

export type PathSource = UrlSource | LocalSource;

/** A path the agent's MediaMTX serves, as versions 1 and 2 say it: delivering an exposure's `default` rendition. */
export interface PlannedPath {
  name: string;
  exposureId: string;
  rendition: Rendition;
  source: PathSource;
}

/**
 * A path the agent's MediaMTX takes an output's preview on: the output's agent publishes the programme there, with a
 * token `organisations.outputs.previews.connect` signs as the agent for its gateway, and readers read it.
 */
export interface PlannedPreviewPath {
  name: string;
  previewId: string;
}

export interface PlannedProbe {
  subjectId: string;
  url: string;
}

export const PublisherConnectSchema = z
  .object({
    id: z.string(),
    streamId: z.string(),
    exposureId: z.string(),
    action: z.literal('publish'),
    protocol: z.literal('moq')
  })
  .meta({ id: 'PublisherConnect' });
export type PublisherConnect = z.output<typeof PublisherConnectSchema>;

/** One rendition a publisher publishes, as versions 1 to 3 say it: read from `path`, a path its MediaMTX serves. */
export const PublishedRenditionSchema = z
  .object({ rendition: RenditionSchema, path: z.string() })
  .meta({ id: 'PublishedRendition' });
export type PublishedRendition = z.output<typeof PublishedRenditionSchema>;

/**
 * An exposure the agent publishes by MoQ, as versions 1 to 3 say it: the `connect` ask for where to (kept out of the
 * plan, so a renewed token leaves the plan as it was), how its gateway takes the renditions, and where each is read.
 * `tracks`: one broadcast, each rendition a track of it. Only ever `default`, read from the exposure's one path.
 */
export const PlannedPublisherSchema = z
  .object({
    exposureId: z.string(),
    connect: PublisherConnectSchema,
    layout: z.literal('tracks'),
    renditions: z.array(PublishedRenditionSchema)
  })
  .meta({ id: 'Publisher' });
export type PlannedPublisher = z.output<typeof PlannedPublisherSchema>;

/**
 * An exposure the agent publishes by MoQ, from version 4: the `connect` ask for where to (kept out of the plan, so a
 * renewed token leaves the plan as it was), and the `path` of its MediaMTX it reads it from. It publishes one
 * broadcast, whose catalog says what it carries.
 */
export const ExposurePublisherSchema = z
  .object({ exposureId: z.string(), connect: PublisherConnectSchema, path: z.string() })
  .meta({ id: 'ExposurePublisher' });
export type ExposurePublisher = z.output<typeof ExposurePublisherSchema>;

export const StatsConnectSchema = z.object({ id: z.string(), gatewayId: z.string() }).meta({ id: 'StatsConnect' });
export type StatsConnect = z.output<typeof StatsConnectSchema>;

/** How a MediaMTX checks a token: signed by the agent's own identity, issued by this API, for its gateway. */
export const MediamtxAuthSchema = z.object({ issuer: z.string(), audience: z.string() }).meta({ id: 'MediamtxAuth' });
export type MediamtxAuth = z.output<typeof MediamtxAuthSchema>;

export const MediamtxTlsSchema = z
  .object({
    hostname: z.string().describe('The hostname the certificate is for, which clients on the network use.'),
    certificate: z.string().describe('The PEM chain, the certificate first.'),
    privateKey: z.string().describe('The PEM private key, PKCS#8.'),
    notAfter: z.iso.datetime().describe('When the certificate expires; the studio API renews it before then.')
  })
  .meta({ id: 'MediamtxTls' });
export type MediamtxTls = z.output<typeof MediamtxTlsSchema>;

/**
 * The `mediamtx` runtime, which a network's active agent runs: the MediaMTX gateway on its network, how it admits
 * readers and publishers (by tokens this API signs as it), and the hostname and certificate it serves TLS with when the
 * deployment issues them (src/gateways/certificates.ts); the paths it serves, what it publishes from them, and the
 * paths outputs publish their previews to.
 */
export interface MediamtxConfiguration {
  gatewayId: string;
  auth: MediamtxAuth;
  tls?: MediamtxTls;
  paths: PlannedPath[];
  publishers: PlannedPublisher[];
  stats: StatsConnect[];
  /**
   * The outputs' previews delivered to its gateway, each a path publishers push to. Agents built from earlier releases
   * don't read it, and serve no previews.
   */
  previews?: PlannedPreviewPath[];
}

/**
 * The `mediamtx` runtime from version 2 of `deviceConfiguration.get`, which also probes the cameras of the streams it
 * delivers. Agents built from earlier releases ask for version 1, and don't probe.
 */
export interface ProbingMediamtxConfiguration extends MediamtxConfiguration {
  probes: PlannedProbe[];
}

/** The output an agent runs: the output, its organisation, and who drives its OBS's scenes. */
export interface ObsOutput {
  id: string;
  organisationId: string;
  control: OutputControl;
}

/**
 * The `obs` runtime, which an output's agent runs (src/db/schemas/outputs.ts): OBS, streaming whatever is on its
 * programme to the programme MediaMTX, which forwards, previews and records it, and plays the exposures OBS reads.
 * Who drives its scenes is `output.control`.
 */
export interface ObsConfiguration {
  output: ObsOutput;
  /** What OBS encodes the programme as, which the programme's fallback slate is encoded as too. */
  encoding: ObsEncoding;
  forwards: ObsForward[];
  /** Where the programme is published to be read from, as an exposure is: each of the output's previews. */
  previews: ObsPreview[];
  recording?: ObsRecording;
  program: ObsProgram;
}

/** How the programme is encoded: H.264 at a constant bitrate with AAC-LC 48 kHz stereo audio, as Twitch takes. */
export interface ObsEncoding {
  width: number;
  height: number;
  fps: number;
  bitrateKbps: number;
  keyframeSeconds: number;
}

/**
 * A channel the programme goes out to: its ingest (server URL and stream key) is read with
 * `organisations.channels.ingest`. `forwardId` names the forward (`forward:<forwardId>`) in what the agent reports
 * about it. `stats` says whether the channel's platform says anything of it (`organisations.channels.stats.get`,
 * Twitch's only), for the agent to report about the channel (`channel:<channelId>`).
 */
export interface ObsForward {
  organisationId: string;
  channelId: string;
  forwardId: string;
  stats: boolean;
}

/**
 * The `connect` ask (`organisations.outputs.previews.connect`) for where an output's agent publishes a preview of its
 * programme, and its token: by MoQ to a gateway that takes it, as tracks of one broadcast, otherwise by RTMP.
 */
export const PreviewConnectSchema = z
  .object({
    id: z.string(),
    outputId: z.string(),
    previewId: z.string(),
    action: z.literal('publish'),
    protocol: z.string()
  })
  .meta({ id: 'PreviewConnect' });
export type PreviewConnect = z.output<typeof PreviewConnectSchema>;

/**
 * A preview the programme is published to: its gateway, and the `connect` ask for where to (kept out of the plan, so a
 * renewed token leaves the plan as it was). `previewId` names it (`preview:<previewId>`) in what the agent reports.
 */
export interface ObsPreview {
  previewId: string;
  gatewayId: string;
  connect: PreviewConnect;
}

/**
 * A preview, from version 3 of `deviceConfiguration.get`, with its `signer`: the key ID (the agent's public ID) of the
 * agent whose key signs tokens for its gateway, the network's active agent for a MediaMTX gateway, so a token kept for it
 * is renewed when another agent takes the gateway over; null for a built-in gateway, or one no agent runs.
 */
export interface SignedObsPreview extends ObsPreview {
  signer: string | null;
}

/** The `obs` runtime, from version 3 of `deviceConfiguration.get`: each preview with its `signer`. */
export interface SignedObsConfiguration extends Omit<ObsConfiguration, 'previews'> {
  previews: SignedObsPreview[];
}

/**
 * The output's recorder: `obs`, OBS recording the programme alongside streaming it, into the agent's data directory,
 * with the recorder's `params`. `recorderId` names it (`recorder:<recorderId>`) in what the agent reports.
 */
export interface ObsRecording {
  recorderId: string;
  kind: string;
  params: Settings;
}

export interface ObsProgram {
  subjectId: string;
}

/**
 * The `show` runtime, which an output's agent runs while the output follows a show under `show` control: the show,
 * and the request a WebSocket follows it by, to sign as the device. It drives the `obs` runtime's OBS.
 */
export interface ShowConfiguration {
  id: string;
  /** The `https:` (or, locally, `http:`) URL of the show's stream: signed as it is, and dialled as `wss:` (`ws:`). */
  url: string;
}

/** What a device runs: each runtime it is to run, by its key. A runtime left out is one it doesn't. */
export interface PlannedConfiguration {
  mediamtx?: MediamtxConfiguration;
  obs?: ObsConfiguration;
  show?: ShowConfiguration;
}

/** What a device runs, from version 2 of `deviceConfiguration.get`. */
export interface ProbingConfiguration {
  mediamtx?: ProbingMediamtxConfiguration;
  obs?: ObsConfiguration;
  show?: ShowConfiguration;
}

// From version 3 the agent is given its cameras as they are registered, and builds what it pulls from them itself
// (`@conservationtv/cameras`): it needs their settings and credentials to control them anyway.

/** A camera a path is pulled from: one of the configuration's `cameras`. */
export interface CameraSource {
  cameraId: string;
}

/**
 * Another path of the same MediaMTX, from version 3. A type of its own, though it says what `LocalSource` does: the
 * contracts of versions 1 and 2 are frozen with their union in the order TypeScript meets `UrlSource` and
 * `LocalSource` in, which sharing `LocalSource` with this union would change.
 */
export interface PathReference {
  path: string;
}

/** Where a path gets its media, from version 3: a camera of the configuration's, or another of its paths. */
export type CameraPathSource = CameraSource | PathReference;

export interface CameraPlannedPath {
  name: string;
  exposureId: string;
  rendition: Rendition;
  source: CameraPathSource;
}

export interface CameraProbe {
  subjectId: string;
  cameraId: string;
}

/** The `mediamtx` runtime from version 3 of `deviceConfiguration.get`, whose paths and probes name cameras. */
export interface CameraMediamtxConfiguration extends Omit<MediamtxConfiguration, 'paths'> {
  paths: CameraPlannedPath[];
  probes: CameraProbe[];
}

export interface PlannedCamera {
  id: string;
  settings: CameraSettings;
  credentials?: CameraCredentials;
  /** Only an `enabled` camera is pulled from, probed or controlled. */
  state: CameraState;
}

export interface CameraGrantIssuer {
  issuer: string;
}

export interface CamerasConfiguration {
  cameras: PlannedCamera[];
  grants: CameraGrantIssuer;
}

/** A channel whose chat the agent listens to: a Twitch channel, by its login. */
export interface ChatChannel {
  channelId: string;
  platform: 'twitch';
  login: string;
}

export interface ListenedCommand {
  id: string;
  name: string;
  audience: ChatAudience;
  cooldownSeconds: number;
}

/**
 * The `chat` runtime as version 3 says it, for an output's agent while the output listens to a Twitch channel's chat
 * and the organisation has commands of its own: the channels to listen to, and the commands to tell this API were used
 * (`organisations.chatCommands.trigger`).
 */
export interface ChatConfiguration {
  organisationId: string;
  channels: ChatChannel[];
  commands: ListenedCommand[];
}

/**
 * A standard command the agent listens for (`@conservationtv/chat`): every word it is used by, and who may use it and
 * how long it rests on each camera or show it acts on (`target`), so the agent need not tell this API of a use that
 * would come to nothing. This API decides both again when told.
 */
export interface ListenedStandardCommand {
  name: StandardCommandName;
  words: string[];
  audience: ChatAudience;
  cooldownSeconds: number;
  target: StandardTarget;
}

export interface StandardChatConfiguration extends ChatConfiguration {
  standard: ListenedStandardCommand[];
}

export interface PeerAllowance {
  /** Through the relay, without learning the agent's IP addresses. */
  relayed: boolean;
  direct: boolean;
}

export interface PlannedPeer {
  endpointId: string;
  allow: PeerAllowance;
}

/**
 * What a device runs, from version 3 of `deviceConfiguration.get`: with its `cameras`, the `chat` it listens to, and
 * the `peers` it serves, which is every other agent and browser of its organisation, browsers through the relay only.
 */
export interface ControllingConfiguration {
  mediamtx?: CameraMediamtxConfiguration;
  cameras?: CamerasConfiguration;
  obs?: SignedObsConfiguration;
  show?: ShowConfiguration;
  chat?: ChatConfiguration;
  peers: PlannedPeer[];
}

export interface PathPush {
  /**
   * An encoder presenting the stream's key whose SHA-256, in lowercase hex, this is: the digest alone, never the key.
   * Null while the stream has no key, when only token holders push.
   */
  keySha256: string | null;
}

/** A path publishers push to, from version 4: a pushed stream's ingest, a stream with no source device of its own. */
export interface PushSource {
  push: PathPush;
}

/**
 * A path the agent's MediaMTX serves, from version 4: the one delivering an exposure, from a camera or another path,
 * or pushed to by its publisher. Versions before 4 are told of no pushed path, nor of anything read from one.
 */
export interface ServedPath {
  name: string;
  exposureId: string;
  source: CameraPathSource | PushSource;
}

/**
 * The `mediamtx` runtime from version 4: a path for each exposure, and a publisher reading one for each it publishes.
 * Where to read the relays' stats is no longer its own: it is the `relays` runtime's.
 */
export interface DeliveringMediamtxConfiguration extends Omit<
  CameraMediamtxConfiguration,
  'paths' | 'publishers' | 'stats'
> {
  paths: ServedPath[];
  publishers: ExposurePublisher[];
}

/**
 * The `connect` ask (`organisations.streams.exposures.connect`) for reading an exposure an agent covers but does not
 * publish: only to read its catalog back through the relay, which says whether the relay has it.
 */
export const WatchConnectSchema = z
  .object({
    id: z.string(),
    streamId: z.string(),
    exposureId: z.string(),
    action: z.literal('read'),
    protocol: z.literal('moq')
  })
  .meta({ id: 'WatchConnect' });
export type WatchConnect = z.output<typeof WatchConnectSchema>;

/** An exposure an agent covers but does not publish, and the `connect` ask to watch it on the relay by. */
export const WatchedExposureSchema = z
  .object({ exposureId: z.string(), connect: WatchConnectSchema })
  .meta({ id: 'WatchedExposure' });
export type WatchedExposure = z.output<typeof WatchedExposureSchema>;

/**
 * An exposure an agent covers on a relay that answers with a stats page (src/gateways/provider.ts, `page`), such as an
 * IRLrelays relay: the page to poll, a secret, and how it answers. The relay has the exposure while the page says
 * something publishes to it.
 */
export const RelayPageSchema = z
  .object({ exposureId: z.string(), format: z.literal('srt-live-server'), url: z.url() })
  .meta({ id: 'RelayPage' });
export type RelayPage = z.output<typeof RelayPageSchema>;

/**
 * The `relays` runtime, from version 4: for an agent that covers some of its organisation's exposures on a gateway
 * whose relays publish stats (the plan's `observer`, src/plan/plan.ts), where to read those stats, and
 * each exposure it covers but does not publish. It reports what the relays carry of every exposure it covers, and
 * whether they have it: those it publishes from its `mediamtx` runtime's publishers, the others by watching them, or,
 * on a relay that answers with a stats page, by polling it (`pages`: absent with none, and not read by agents from
 * before it).
 */
export interface RelaysConfiguration {
  stats: StatsConnect[];
  watched: WatchedExposure[];
  pages?: RelayPage[];
}

export interface DeliveringConfiguration extends Omit<ControllingConfiguration, 'mediamtx' | 'chat'> {
  mediamtx?: DeliveringMediamtxConfiguration;
  relays?: RelaysConfiguration;
  chat?: StandardChatConfiguration;
}

/**
 * The `mediamtx` runtime as versions before 5 are told it (src/configuration/protocols.ts): as version 4 says it,
 * with the stats asks versions before it are told.
 */
export interface MoqMediamtxConfiguration extends DeliveringMediamtxConfiguration {
  stats: StatsConnect[];
}

/** A device's configuration as versions before 5 are told it, which each says its own way. */
export interface MoqDeviceConfiguration extends Omit<DeliveringConfiguration, 'mediamtx'> {
  mediamtx?: MoqMediamtxConfiguration;
}

/**
 * The `connect` ask (`organisations.streams.exposures.connect`, version 3) for where a publisher publishes, from
 * version 5: the agent adds the protocols it can send.
 */
export const PublishConnectSchema = z
  .object({ id: z.string(), streamId: z.string(), exposureId: z.string(), action: z.literal('publish') })
  .meta({ id: 'PublishConnect' });
export type PublishConnect = z.output<typeof PublishConnectSchema>;

/**
 * An exposure the agent publishes, from version 5: the `connect` ask for where to (kept out of the plan, so a renewed
 * credential leaves the plan as it was), the gateway it is delivered to, the `path` of its MediaMTX it reads it from,
 * and the revision of what admits it (`credentials`): when that changes, as when the stream's key is replaced, a
 * credential kept for it is asked for again.
 */
export const DeliveryPublisherSchema = z
  .object({
    exposureId: z.string(),
    gatewayId: z.string(),
    connect: PublishConnectSchema,
    path: z.string(),
    credentials: z.string()
  })
  .meta({ id: 'DeliveryPublisher' });
export type DeliveryPublisher = z.output<typeof DeliveryPublisherSchema>;

/** The `mediamtx` runtime from version 5: each publisher by what and where it publishes, not how. */
export interface NegotiatingMediamtxConfiguration extends Omit<DeliveringMediamtxConfiguration, 'publishers'> {
  publishers: DeliveryPublisher[];
}

export const PreviewPublishConnectSchema = z
  .object({ id: z.string(), outputId: z.string(), previewId: z.string(), action: z.literal('publish') })
  .meta({ id: 'PreviewPublishConnect' });
export type PreviewPublishConnect = z.output<typeof PreviewPublishConnectSchema>;

export interface NegotiatingObsPreview extends Omit<SignedObsPreview, 'connect'> {
  connect: PreviewPublishConnect;
}

/** The `obs` runtime, from version 5: each preview by what and where it publishes, not how. */
export interface NegotiatingObsConfiguration extends Omit<SignedObsConfiguration, 'previews'> {
  previews: NegotiatingObsPreview[];
}

export interface NegotiatingConfiguration extends Omit<DeliveringConfiguration, 'mediamtx' | 'obs'> {
  mediamtx?: NegotiatingMediamtxConfiguration;
  obs?: NegotiatingObsConfiguration;
}

/**
 * What the gateway something is delivered to is published by, which the plan does not choose from: kept beside a
 * publisher or a preview for the versions that are told one protocol (src/configuration/protocols.ts), and left out of
 * what any version returns.
 */
export interface GatewayIngest {
  ingest: readonly Protocol[];
}

export interface PlannedDeliveryPublisher extends DeliveryPublisher, GatewayIngest {}

export interface PlannedObsPreview extends NegotiatingObsPreview, GatewayIngest {}

/** The `mediamtx` runtime as planned: as version 5 says it, with the stats asks versions before 4 are told. */
export interface PlannedMediamtxConfiguration extends Omit<NegotiatingMediamtxConfiguration, 'publishers'> {
  publishers: PlannedDeliveryPublisher[];
  stats: StatsConnect[];
}

export interface PlannedObsConfiguration extends Omit<NegotiatingObsConfiguration, 'previews'> {
  previews: PlannedObsPreview[];
}

export interface PlannedDeviceConfiguration extends Omit<NegotiatingConfiguration, 'mediamtx' | 'obs'> {
  mediamtx?: PlannedMediamtxConfiguration;
  obs?: PlannedObsConfiguration;
}

/** What admits a duty's stream: the revision a credential was asked under, and the digest of its key if it has one. */
export interface DutyAdmission {
  revision: string;
  keySha256: string | null;
}

export interface AgentDuty extends CarriedDuty {
  admission: DutyAdmission;
}

/**
 * The `gateway` section from version 6: the gateway the agent runs, how it checks readers' tokens, its certificate,
 * and what the plan has it do there, in the plan's words. What it runs to do them is the agent's own.
 */
export interface GatewayDutiesConfiguration {
  gatewayId: string;
  organisationId: string;
  auth: MediamtxAuth;
  tls?: MediamtxTls;
  duties: AgentDuty[];
  cameraIds: string[];
  previewIds: string[];
}

export interface DutiesConfiguration extends Omit<NegotiatingConfiguration, 'mediamtx' | 'obs'> {
  gateway?: GatewayDutiesConfiguration;
  output?: NegotiatingObsConfiguration;
}
