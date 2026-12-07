import type { Protocol } from '@conservationtv/protocols';
import { z } from 'zod';
import { ApiFailure } from '../errors.ts';
import type { Settings } from '../topology/settings.ts';

export const ConnectionActionSchema = z
  .enum(['read', 'publish'])
  .describe('Whether to read the exposure from its gateway, or publish it there.');
export type ConnectionAction = z.output<typeof ConnectionActionSchema>;

type Protocols<P extends Protocol> = readonly P[];

/** The broadcast a delivery is on a MoQ relay, in hang's format: its catalog lists the pictures it carries. */
export const HANG_BROADCAST = 'live.hang';

/** Connecting to a MoQ relay: dial `relay` at `path`, presenting `token`. */
export interface MoqConnection {
  protocol: 'moq';
  relay: string;
  /** Where on the relay the delivery's broadcasts are, which the token is scoped to: dial `relay` at it. */
  path: string;
  broadcast: string;
  /** Absent when the relay admits every connection. */
  token?: string;
  /**
   * Where `token` goes in the URL dialled. Left out, it is the URL's `jwt` query parameter, as moq-relay reads it;
   * `path`, it is the last segment of the URL's path, after `path`, as Cloudflare's relays read it.
   */
  tokenIn?: 'path';
  /** When the token stops admitting connections; ask again before then. */
  expiresAt?: string;
  /**
   * The other relays that admit `token`, in the order to try them when `relay` cannot be reached: dial one at `path`
   * as `relay` is, and stay on one that answers until the connection is asked for again. Absent with no other.
   */
  fallbacks?: string[];
}

/** A MoQ connection as the versions from before it named `fallbacks`, or where its token goes, answer it. */
export type SingleRelayMoqConnection = Omit<MoqConnection, 'fallbacks' | 'tokenIn'>;

/**
 * The connection as the versions from before a MoQ connection named `fallbacks` answer it: without them. Those
 * versions know a token only as the `jwt` query parameter, so one that goes in the path is answered as the end of
 * `path`, with no token beside it: the URL their callers dial is then the one the relay reads.
 */
export function withoutFallbacks(connection: ConnectionDetails): SingleRelayMoqConnection | UrlConnection {
  if (!('relay' in connection)) return connection;
  const { fallbacks: _fallbacks, tokenIn, ...single } = connection;
  if (tokenIn !== 'path' || single.token === undefined) return single;
  const { token, ...dialled } = single;
  const segments = [single.path, token].filter(segment => segment !== '');
  return { ...dialled, path: segments.join('/') };
}

/**
 * Connecting by URL, such as a WHEP or WHIP endpoint for WebRTC, or an RTSP URL. Present `token` as a bearer token,
 * or where the protocol has no headers (RTSP, RTMP) as its `jwt` query parameter: as a password it is too long for
 * some clients, FFmpeg's among them. A URL that carries its own credential, such as a stream key, has no `token`.
 */
export interface UrlConnection<P extends string = string> {
  protocol: P;
  url: string;
  token?: string;
  expiresAt?: string;
}

/** The connection details for each of a provider's protocols: discriminated by `protocol`. */
export type ConnectionFor<P extends Protocol> = P extends 'moq' ? MoqConnection : UrlConnection<P>;

export type ConnectionDetails = MoqConnection | UrlConnection;

export interface ConnectionDelivery {
  id: string;
}

export interface RequestedConnection {
  organisationId: string;
  gatewayId: string;
  delivery: ConnectionDelivery;
  subject: string;
  action: ConnectionAction;
  protocols: readonly string[];
}

/** What a provider is asked, once one protocol is settled on that it speaks for the action. */
export type ConnectionRequest<Ingest extends Protocol = Protocol, Egress extends Protocol = Protocol> = Omit<
  RequestedConnection,
  'action' | 'protocols'
> &
  (Publishing<Ingest> | Reading<Egress>);

interface Publishing<P extends Protocol> {
  action: 'publish';
  protocol: P;
}

interface Reading<P extends Protocol> {
  action: 'read';
  protocol: P;
}

interface RegisteredSettings<GatewaySettings> {
  settings: GatewaySettings;
}
type ProviderRequest<Ingest extends Protocol, Egress extends Protocol, GatewaySettings> = ConnectionRequest<
  Ingest,
  Egress
> &
  RegisteredSettings<GatewaySettings>;

/** How long a connection's credentials admit it. Callers ask again before they expire. */
export const CONNECTION_LIFETIME_SECONDS = 3_600;

export type Admission = 'streamKey' | 'own';

export type HealthSource = 'agent' | 'unknown';

export type GatewayOrigin = 'manual' | 'connected';

export interface GatewayRequest<GatewaySettings = Settings> {
  organisationId: string;
  gatewayId: string;
  settings: GatewaySettings;
}

export interface CredentialsRequest<GatewaySettings = Settings> extends GatewayRequest<GatewaySettings> {
  streamIds: string[];
  deliveryIds: string[];
}

export interface PlayableRequest<GatewaySettings = Settings> extends GatewayRequest<GatewaySettings> {
  deliveryIds: string[];
}

interface ProviderDefinition<Ingest extends Protocol, Egress extends Protocol, GatewaySettings> {
  name: string;
  ingest: Protocols<Ingest>;
  /** How readers read it. */
  egress: Protocols<Egress>;
  connect: (request: ProviderRequest<Ingest, Egress, GatewaySettings>) => Promise<ConnectionFor<Ingest | Egress>>;
  agent?: boolean;
  admission?: Admission;
  credentialsChanged?: (request: CredentialsRequest<GatewaySettings>) => Promise<void>;
  offers?: (settings: GatewaySettings) => readonly Egress[];
  playable?: (request: PlayableRequest<GatewaySettings>) => Promise<Record<string, readonly Egress[]>>;
  health?: HealthSource;
  removal?: (request: GatewayRequest<GatewaySettings>) => Promise<void>;
  stats?: (request: StatsRequest) => Promise<StatsConnection>;
  live?: (request: LiveRequest) => Promise<LiveDeliveries>;
  encoder?: (request: EncoderRequest & RegisteredSettings<GatewaySettings>) => Promise<EncoderServer[]>;
  served?: (registered: ReadonlySet<string>, settings: GatewaySettings) => ReadonlySet<string>;
  singular?: boolean;
}

export interface EncoderRequest {
  organisationId: string;
  gatewayId: string;
  delivery: ConnectionDelivery;
  /** The stream's key, which an encoder admitted by it (`admission: streamKey`) presents. */
  key: string;
}

export interface EncoderField {
  /** What it is, as a key a client can tell it by: `server`, `streamKey`, `bearerToken`, `streamId`, `passphrase`. */
  name: string;
  /** What encoders call it, such as `Stream key`. */
  label: string;
  value: string;
  secret: boolean;
}

/**
 * Where an encoder that only takes a URL (OBS, a phone's streaming app) publishes a delivery by one protocol: `url`
 * whole, for an encoder that takes one URL, and the `fields` an encoder that asks for them apart takes, in the order it
 * asks: OBS's RTMP a server and a stream key, WHIP an endpoint and a bearer token, SRT a stream ID and a passphrase.
 */
export interface EncoderServer {
  protocol: Protocol;
  url: string;
  fields: EncoderField[];
}

/** Which of an organisation's deliveries at one gateway are live, asked for a caller. */
export interface LiveRequest {
  organisationId: string;
  gatewayId: string;
  /** The deliveries asked of, by ID: the organisation's exposures at the gateway. */
  deliveryIds: string[];
  /** Who any credentials are for, recorded by gateways that audit them: `user:<id>` or `device:<id>`. */
  subject: string;
}

/** Whether each delivery asked of is live now, by its ID: null for one the gateway cannot say of. */
export type LiveDeliveries = Record<string, boolean | null>;

export interface StatsRequest {
  organisationId: string;
  /** Who the credentials are for, recorded by gateways that audit them: `user:<id>` or `device:<id>`. */
  subject: string;
}

/**
 * Where to read a MoQ relay's traffic stats about an organisation: dial `relay` at `path`, presenting `token`, and every
 * relay node's stats broadcast is announced beneath it, `node/<node>`, with `publisher.json` (what the node sent) and
 * `subscriber.json` (what it received), each a JSON object of cumulative counters by broadcast path.
 */
export interface StatsConnection {
  protocol: 'moq';
  relay: string;
  path: string;
  token?: string;
  expiresAt?: string;
  fallbacks?: string[];
}

export function withoutStatsFallbacks(connection: StatsConnection): Omit<StatsConnection, 'fallbacks'> {
  const { fallbacks: _fallbacks, ...single } = connection;
  return single;
}

export interface StatsPage {
  format: 'srt-live-server';
  url: string;
}

interface OrganisationProviderDefinition<
  Ingest extends Protocol,
  Egress extends Protocol,
  SettingsSchema extends z.ZodType
> extends ProviderDefinition<Ingest, Egress, z.output<SettingsSchema>> {
  settings: SettingsSchema;
  origin?: GatewayOrigin;
  credentials?: z.ZodType<Credentials, Credentials>;
  page?: (credentials: Credentials | null) => StatsPage | null;
  hosted?: boolean;
  identity?: (credentials: Credentials | null) => string | null;
}

interface BuiltinProviderDefinition<
  Kind extends string,
  Ingest extends Protocol,
  Egress extends Protocol
> extends ProviderDefinition<Ingest, Egress, Settings> {
  kind: Kind;
}

/** A provider as the registry uses it: whichever gateway, it settles on the protocol itself, with every default filled. */
export interface GatewayProvider {
  name: string;
  ingest: Protocols<Protocol>;
  egress: Protocols<Protocol>;
  /** The protocols a gateway is read by, given its settings: of `egress`, and none for settings that no longer parse. */
  offers: (settings: Settings) => Protocols<Protocol>;
  /** Connect by the first protocol asked for the action that the gateway speaks, preferring one it serves now. */
  connect: (
    request: RequestedConnection,
    settings: Settings,
    registered: ReadonlySet<string>
  ) => Promise<ConnectionDetails>;
  agent: boolean;
  admission: Admission;
  credentialsChanged?: (request: CredentialsRequest) => Promise<void>;
  playable?: (request: PlayableRequest) => Promise<Record<string, readonly Protocol[]>>;
  health: HealthSource;
  removal?: (request: GatewayRequest) => Promise<void>;
  origin: GatewayOrigin;
  stats?: (request: StatsRequest) => Promise<StatsConnection>;
  live?: (request: LiveRequest) => Promise<LiveDeliveries>;
  /** Absent for a gateway no encoder that only takes a URL publishes to. */
  encoder?: (request: EncoderRequest, settings: Settings) => Promise<EncoderServer[]>;
  /** Absent for a gateway that serves all its protocols always. */
  served?: (registered: ReadonlySet<string>, settings: Settings) => ReadonlySet<string>;
  /** True for a gateway with one place for a stream: absent for one with a place per delivery. */
  singular?: boolean;
}

/**
 * The protocols the gateway is read by (`egress`) or published to (`ingest`) that it has a server for now: those its
 * provider says are served, given what is registered for it, or all of them for a gateway that serves them always. A
 * gateway whose settings no longer parse serves none.
 */
export function servedProtocols(
  gatewayProvider: GatewayProvider,
  side: 'ingest' | 'egress',
  registered: ReadonlySet<string>,
  settings: Settings
): Protocol[] {
  const protocols = side === 'egress' ? gatewayProvider.offers(settings) : gatewayProvider.ingest;
  if (gatewayProvider.served === undefined) return [...protocols];
  try {
    const served = gatewayProvider.served(registered, settings);
    return protocols.filter(protocol => served.has(protocol));
  } catch {
    return [];
  }
}

/**
 * The protocol to connect by: the first the caller asked that the gateway speaks and serves now, else the first it
 * speaks at all, which its provider refuses as `gateway_unavailable` (a server that is not there yet, so ask again);
 * none when it speaks none of them, which is `unsupported_protocol`.
 */
export function negotiate(
  asked: readonly string[],
  spoken: readonly Protocol[],
  served: readonly Protocol[]
): Protocol | undefined {
  const candidates = asked.filter((protocol): protocol is Protocol => spoken.some(spoke => spoke === protocol));
  return candidates.find(protocol => served.includes(protocol)) ?? candidates[0];
}
export type Credentials = Settings;

export interface OrganisationProvider extends GatewayProvider {
  /** Refuses settings a gateway of this kind cannot be registered with, as `invalid_settings`. */
  checkSettings: (settings: Settings) => void;
  /**
   * Refuses credentials a gateway of this kind cannot be registered with (null for none), as `invalid_settings`:
   * any, for a kind that takes none; none, for one that needs them.
   */
  checkCredentials: (credentials: Credentials | null) => void;
  /** Absent for a kind whose relays answer with no stats page. */
  page?: (credentials: Credentials | null) => StatsPage | null;
  /** True for a kind whose gateways are hosted on the internet: absent for one that may be on a network. */
  hosted?: boolean;
  identity?: (credentials: Credentials | null) => string | null;
}

export interface BuiltinProvider<Kind extends string = string> extends GatewayProvider {
  kind: Kind;
}

function connector<Ingest extends Protocol, Egress extends Protocol, GatewaySettings>(
  definition: ProviderDefinition<Ingest, Egress, GatewaySettings>,
  parseSettings: (settings: Settings) => GatewaySettings,
  servedOf: (registered: ReadonlySet<string>, settings: Settings) => ReadonlySet<string> | undefined
): GatewayProvider['connect'] {
  return async (request, settings, registered) => {
    const parsed = parseSettings(settings);
    const spoken: Protocols<Protocol> =
      request.action === 'read' ? (definition.offers?.(parsed) ?? definition.egress) : definition.ingest;
    const served = servedOf(registered, settings);
    const protocol = negotiate(
      request.protocols,
      spoken,
      served === undefined ? spoken : spoken.filter(p => served.has(p))
    );
    if (protocol === undefined) throw new ApiFailure('unsupported_protocol');
    const { protocols: _protocols, ...asked } = request;
    // SAFETY: `protocol` is one the provider speaks for the action: an ingest protocol to publish, an egress one to read.
    const narrowed = { ...asked, protocol, settings: parsed } as ProviderRequest<Ingest, Egress, GatewaySettings>;
    return definition.connect(narrowed);
  };
}

function capabilities<Ingest extends Protocol, Egress extends Protocol, GatewaySettings>(
  definition: ProviderDefinition<Ingest, Egress, GatewaySettings>
) {
  const agent = definition.agent ?? false;
  const admission = definition.admission ?? 'streamKey';
  if (admission === 'own' && definition.credentialsChanged === undefined) {
    throw new Error(`${definition.name} admits encoders by its own secrets, so must replace them (credentialsChanged)`);
  }
  return {
    agent,
    admission,
    health: definition.health ?? (agent ? 'agent' : 'unknown')
  } as const;
}

export const provider = {
  organisation<const Ingest extends Protocol, const Egress extends Protocol, SettingsSchema extends z.ZodType>(
    definition: OrganisationProviderDefinition<Ingest, Egress, SettingsSchema>
  ): OrganisationProvider {
    const { name, ingest, egress, live, stats, encoder, served, credentialsChanged, playable, removal } = definition;
    const { singular, page, hosted, identity } = definition;
    const { settings: schema, credentials } = definition;
    const parse = (settings: Settings) => {
      const parsed = schema.safeParse(settings);
      if (!parsed.success) throw new ApiFailure('gateway_unavailable', { cause: parsed.error });
      return parsed.data;
    };
    const servedOf = (registered: ReadonlySet<string>, settings: Settings) =>
      served && served(registered, parse(settings));
    const offers = (settings: Settings) => {
      const parsed = schema.safeParse(settings);
      if (!parsed.success) return [];
      return definition.offers?.(parsed.data) ?? egress;
    };
    const withSettings = <Request extends RegisteredSettings<Settings>>(request: Request) => ({
      ...request,
      settings: parse(request.settings)
    });
    return {
      name,
      ingest,
      egress,
      offers,
      ...capabilities(definition),
      origin: definition.origin ?? 'manual',
      live,
      stats,
      encoder: encoder && ((request, settings) => encoder({ ...request, settings: parse(settings) })),
      served: served && ((registered, settings) => served(registered, parse(settings))),
      credentialsChanged: credentialsChanged && (request => credentialsChanged(withSettings(request))),
      playable: playable && (request => playable(withSettings(request))),
      removal: removal && (request => removal(withSettings(request))),
      singular,
      page,
      hosted,
      identity,
      checkSettings: settings => {
        const parsed = schema.safeParse(settings);
        if (!parsed.success) throw new ApiFailure('invalid_settings', { cause: parsed.error });
      },
      checkCredentials: given => {
        if (credentials === undefined) {
          if (given !== null) throw new ApiFailure('invalid_settings', { cause: 'This kind takes no credentials' });
          return;
        }
        const parsed = credentials.safeParse(given);
        if (!parsed.success) throw new ApiFailure('invalid_settings', { cause: parsed.error });
      },
      connect: connector(definition, parse, servedOf)
    };
  },
  builtin<const Kind extends string, const Ingest extends Protocol, const Egress extends Protocol>(
    definition: BuiltinProviderDefinition<Kind, Ingest, Egress>
  ): BuiltinProvider<Kind> {
    const { name, kind, ingest, egress, stats, live, encoder, served, credentialsChanged, playable, removal } =
      definition;
    const { singular } = definition;
    return {
      name,
      kind,
      ingest,
      egress,
      offers: settings => definition.offers?.(settings) ?? egress,
      ...capabilities(definition),
      origin: 'manual',
      stats,
      live,
      encoder: encoder && ((request, settings) => encoder({ ...request, settings })),
      served,
      credentialsChanged,
      playable,
      removal,
      singular,
      connect: connector(
        definition,
        settings => settings,
        (registered, settings) => served?.(registered, settings)
      )
    };
  }
};
