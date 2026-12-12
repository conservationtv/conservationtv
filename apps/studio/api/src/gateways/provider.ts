import type { Protocol } from '@conservationtv/protocols';
import { z } from 'zod';
import { ApiFailure } from '../errors.ts';
import type { Settings } from '../topology/settings.ts';

// A gateway provider is everything this API knows about one kind of gateway: what it is called, how a publisher
// delivers to it (its ingest protocols) and how readers read it (its egress protocols), what an organisation registers
// it with (its settings), and how a caller connects to a delivery there, a stream's exposure or a show's preview: where,
// and with what credential. A caller names the protocols it can send or play, in its order of preference; the registry
// settles on one the provider speaks (`negotiate`), and the provider is asked by that one alone. Built-in gateways are
// providers too, configured by the deployment instead of by settings.
//
// What sets one kind apart from another is declared, each with a default, so a new kind says only how it differs:
//
//   agent        whether the network's active agent runs it, as it runs MediaMTX (false): serving its protocols,
//                registering where (src/services/gateway-endpoints.ts), signing its tokens and reporting its health;
//   admission    how an encoder is admitted: by the stream's key (`streamKey`, the default), which the agent running it
//                checks; or `own`, by secrets the provider makes, which `credentialsChanged` replaces;
//   credentialsChanged  what the provider does when what admits a stream changes (a key replaced or removed): none;
//   offers       which of its egress protocols a gateway of the kind is read by, given its settings: all of them, by
//                default. What the plan routes readers by and what a read negotiates among, so the two agree;
//   playable     which egress protocols each delivery can be read by now: all it serves, by default;
//   live         which deliveries are live now, from the gateway's own source of truth: none says;
//   health       where a delivery's health comes from: `agent`, what the agent delivering it reports (the default for
//                a kind an agent runs), or `unknown`, which no report can say of, so it is shown as unknown, not idle;
//   removal      what to clean up outside this database when a gateway of the kind is deleted: nothing;
//   origin       `manual`, made from settings by `organisations.gateways.create` (the default), or `connected`, made
//                by a flow of the kind's own, whose `update` changes only its name;
//   encoder      what an encoder that only takes a URL is given to paste, for a kind it can publish to: none;
//   served       which of its protocols it has a server for now, given what is registered for it: all, always;
//   singular     whether it has one place for a stream alone, rather than one per delivery: false. A singular gateway
//                holds one exposure at a time, takes no previews, and is published to only when it is named;
//   stats, page  where an agent reads the gateway's relay stats, by MoQ for a built-in relay (`stats`) or a page to
//                poll for an organisation's own (`page`), either of which has an agent cover each delivery there: none.
//
// And of an organisation's kinds alone:
//
//   credentials  the secrets a gateway of the kind is registered with, written but never read back by request
//                sessions: none, so any given are refused;
//   hosted       whether its gateways are someone else's, on the internet, never on a network of the organisation's:
//                false;
//   identity     what a gateway registered with its credentials stands for outside this API, unique per organisation,
//                so one relay is never registered twice: nothing.
//
// Define one in its own file with `provider.organisation` or `provider.builtin`, and list it in src/gateways/index.ts.

export const ConnectionActionSchema = z
  .enum(['read', 'publish'])
  .describe('Whether to read the exposure from its gateway, or publish it there.');
export type ConnectionAction = z.output<typeof ConnectionActionSchema>;

/** The protocols one side of a gateway speaks. */
type Protocols<P extends Protocol> = readonly P[];

/** The broadcast a delivery is on a MoQ relay, in hang's format: its catalog lists the pictures it carries. */
export const HANG_BROADCAST = 'live.hang';

/**
 * The broadcast upstream's `moq transcode` publishes beside a delivery's `HANG_BROADCAST` (its default `--output`): the
 * made sizes, and a reference to every picture and sound of the broadcast it reads, so a reader of it has them all.
 */
export const TRANSCODE_BROADCAST = `${HANG_BROADCAST}/transcode.hang`;

/** Connecting to a MoQ relay: dial `relay` at `path`, presenting `token`. */
export interface MoqConnection {
  protocol: 'moq';
  relay: string;
  /** Where on the relay the delivery's broadcasts are, which the token is scoped to: dial `relay` at it. */
  path: string;
  /**
   * The delivery's broadcast under `path`, whose catalog lists its picture, and where the publisher can give them,
   * smaller ones beside it: a reader picks by the size it needs.
   */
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
  /** When the credential stops admitting connections; ask again before then. Absent for one that lasts. */
  expiresAt?: string;
}

/** The connection details for each of a provider's protocols: discriminated by `protocol`. */
export type ConnectionFor<P extends Protocol> = P extends 'moq' ? MoqConnection : UrlConnection<P>;

/** The connection details a caller is given. */
export type ConnectionDetails = MoqConnection | UrlConnection;

/** What is being connected to at the gateway: a stream's exposure or a show's preview, by its ID, which names where it is there. */
export interface ConnectionDelivery {
  id: string;
  /**
   * Whether it carries made sizes (src/topology/sizes.ts, `madeSizes`), which `moq transcode` publishes beside its
   * broadcast on a MoQ relay: what a reader there watches, rather than the broadcast alone. Left out, it carries none.
   */
  made?: boolean;
}

/**
 * A connection as a caller asks for it: to one delivery, for one caller, by an action and the protocols it can send or
 * play, in its order of preference, unchecked against the gateway and the delivery.
 */
export interface RequestedConnection {
  organisationId: string;
  gatewayId: string;
  delivery: ConnectionDelivery;
  /** Who the credentials are for, recorded by gateways that audit them: `user:<id>` or `device:<id>`. */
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

/** A provider is asked with the settings its gateway was registered with, already validated: none for a built-in one. */
interface RegisteredSettings<GatewaySettings> {
  settings: GatewaySettings;
}
type ProviderRequest<Ingest extends Protocol, Egress extends Protocol, GatewaySettings> = ConnectionRequest<
  Ingest,
  Egress
> &
  RegisteredSettings<GatewaySettings>;

/**
 * How long a connection's credentials admit it, where a renewal means a new connection (a URL carrying its token, a
 * gateway checking it only at connect). Callers ask again before they expire.
 */
export const CONNECTION_LIFETIME_SECONDS = 3_600;

/**
 * How long a conservation.tv relay's credentials admit a connection. Every holder presents its renewal in band on the
 * live session (moq-lite-07 AUTH), so a short one costs no reconnects. Bounded below by the agent's configuration poll
 * (a renewal must be asked for well inside it, apps/agent/rust/core/src/studio.rs) and by gatekeeper's cost per exchange.
 */
export const MOQ_CONNECTION_LIFETIME_SECONDS = 900;

/** How an encoder is admitted at a gateway: by the stream's key, or by secrets the provider makes of its own. */
export type Admission = 'streamKey' | 'own';

/** Where a delivery's health comes from: what the agent delivering it reports, or nothing that can say. */
export type HealthSource = 'agent' | 'unknown';

/** How a gateway is made: by `organisations.gateways.create`, from settings, or by a connection flow of its kind's own. */
export type GatewayOrigin = 'manual' | 'connected';

/** One gateway of the kind, as a hook that is not about one connection is asked of it. */
export interface GatewayRequest<GatewaySettings = Settings> {
  organisationId: string;
  gatewayId: string;
  settings: GatewaySettings;
}

/** Streams whose credentials changed (a key replaced or removed), with their deliveries at one gateway. */
export interface CredentialsRequest<GatewaySettings = Settings> extends GatewayRequest<GatewaySettings> {
  streamIds: string[];
  /** The deliveries of those streams at the gateway, by ID. */
  deliveryIds: string[];
}

/** Some of an organisation's deliveries at one gateway, asked which protocols each can be read by now. */
export interface PlayableRequest<GatewaySettings = Settings> extends GatewayRequest<GatewaySettings> {
  deliveryIds: string[];
}

/** What every provider is defined with: its protocols on each side, how to connect, and how it differs from the defaults. */
interface ProviderDefinition<Ingest extends Protocol, Egress extends Protocol, GatewaySettings> {
  name: string;
  /** How a publisher delivers to the gateway. */
  ingest: Protocols<Ingest>;
  /** How readers read it. */
  egress: Protocols<Egress>;
  connect: (request: ProviderRequest<Ingest, Egress, GatewaySettings>) => Promise<ConnectionFor<Ingest | Egress>>;
  /** Whether the network's active agent runs the gateway. False when left out. */
  agent?: boolean;
  /** How an encoder is admitted. `streamKey` when left out; `own` needs `credentialsChanged`. */
  admission?: Admission;
  /** Replaces the provider's own secrets for streams whose credentials changed. */
  credentialsChanged?: (request: CredentialsRequest<GatewaySettings>) => Promise<void>;
  /** Which of its egress protocols a gateway of the kind is read by, given its settings; all of them when left out. */
  offers?: (settings: GatewaySettings) => readonly Egress[];
  /** Which egress protocols each delivery can be read by now; every one it serves when left out. */
  playable?: (request: PlayableRequest<GatewaySettings>) => Promise<Record<string, readonly Egress[]>>;
  /** Where a delivery's health comes from. `agent` when an agent runs it, otherwise `unknown`, when left out. */
  health?: HealthSource;
  /** Cleans up outside this database once a gateway of the kind is deleted. */
  removal?: (request: GatewayRequest<GatewaySettings>) => Promise<void>;
  /** Where the gateway's traffic stats about an organisation are read, for a gateway that publishes them. */
  stats?: (request: StatsRequest) => Promise<StatsConnection>;
  /** Which of an organisation's deliveries at the gateway are live now, for a gateway that can say. */
  live?: (request: LiveRequest) => Promise<LiveDeliveries>;
  /** Where an encoder publishes a delivery, for a gateway an encoder that only takes a URL can publish to. */
  encoder?: (request: EncoderRequest & RegisteredSettings<GatewaySettings>) => Promise<EncoderServer[]>;
  /**
   * Which of its protocols the gateway has a server for now, for a gateway whose servers are registered by whatever runs
   * it (src/services/gateway-endpoints.ts): given the protocols registered for it, the ones a connection by would not
   * be refused as `gateway_unavailable`. Absent for a gateway that serves all of them always.
   */
  served?: (registered: ReadonlySet<string>, settings: GatewaySettings) => ReadonlySet<string>;
  /**
   * Whether the gateway has one place for a stream, such as a hosted relay with one publish address, rather than one
   * per delivery. A singular gateway holds one exposure at a time and takes no previews (src/topology/exposures.ts),
   * and is only published to when it is named (src/gateways/publish.ts), never chosen.
   */
  singular?: boolean;
}

/** What an encoder is to be given for publishing one delivery. */
export interface EncoderRequest {
  organisationId: string;
  gatewayId: string;
  delivery: ConnectionDelivery;
  /** The stream's key, which an encoder admitted by it (`admission: streamKey`) presents. */
  key: string;
}

/** One value an encoder is given to paste for a protocol, named as encoders name it. */
export interface EncoderField {
  /** What it is, as a key a client can tell it by: `server`, `streamKey`, `bearerToken`, `streamId`, `passphrase`. */
  name: string;
  /** What encoders call it, such as `Stream key`. */
  label: string;
  value: string;
  /** Whether it admits the encoder, so is shown hidden until asked for. */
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

/** Stats asked for: an organisation's, for a caller. */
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
  /** The other relays that admit `token`, in the order to try them when `relay` cannot be reached. */
  fallbacks?: string[];
}

/** Where to read stats as version 1 answers it: the one relay. */
export function withoutStatsFallbacks(connection: StatsConnection): Omit<StatsConnection, 'fallbacks'> {
  const { fallbacks: _fallbacks, ...single } = connection;
  return single;
}

/**
 * A stats page a gateway's relay answers with, which an agent polls to report what the relay has: an SRT Live Server's
 * (NOALBS's `SrtLiveServer` stream server), `publishers` by publisher while something publishes.
 */
export interface StatsPage {
  format: 'srt-live-server';
  url: string;
}

interface OrganisationProviderDefinition<
  Ingest extends Protocol,
  Egress extends Protocol,
  SettingsSchema extends z.ZodType
> extends ProviderDefinition<Ingest, Egress, z.output<SettingsSchema>> {
  /** What an organisation registers a gateway of this kind with, checked whenever its settings change. */
  settings: SettingsSchema;
  /** How a gateway of the kind is made. `manual` when left out. */
  origin?: GatewayOrigin;
  /**
   * The secrets a gateway of this kind is registered with, checked whenever they are given: absent for a kind that has
   * none, whose gateways are refused any. The provider reads them itself, by trusted code (`gatewayCredentials`).
   */
  credentials?: z.ZodType<Credentials, Credentials>;
  /**
   * The stats page of a gateway registered with these credentials, for a kind whose relays answer with one: null for
   * a gateway registered without. Every delivery at a gateway with one is covered by an agent of the organisation's,
   * which polls it and reports what it says (the plan's `observer`, src/plan/plan.ts). Its URL is a
   * secret: only trusted code asks, for an agent's configuration.
   */
  page?: (credentials: Credentials | null) => StatsPage | null;
  /**
   * Whether gateways of this kind are someone else's, run on the internet, such as a hosted relay: never on a network
   * of the organisation's, where its agent would be taken to run it.
   */
  hosted?: boolean;
  /**
   * What a gateway registered with these credentials stands for outside this API, for a kind whose gateways do: a
   * hosted relay's own address, say. Two gateways of an organisation's cannot stand for the same thing, so one relay
   * with one place is never registered as two. Null for a gateway registered with nothing to tell it by.
   */
  identity?: (credentials: Credentials | null) => string | null;
}

interface BuiltinProviderDefinition<
  Kind extends string,
  Ingest extends Protocol,
  Egress extends Protocol
> extends ProviderDefinition<Ingest, Egress, Settings> {
  /** The implementation, as the gateway routes list it beside organisations' gateways. */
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
  /** Absent for a gateway that publishes no traffic stats. */
  stats?: (request: StatsRequest) => Promise<StatsConnection>;
  /** Absent for a gateway that cannot say what is live on it. */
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
/** A gateway's secrets, as they are stored: a JSON object, whose shape is its kind's. */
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
  /** Absent for a kind whose gateways stand for nothing outside this API. */
  identity?: (credentials: Credentials | null) => string | null;
}

export interface BuiltinProvider<Kind extends string = string> extends GatewayProvider {
  kind: Kind;
}

/**
 * The registry's `connect` for a definition: the settings parsed, and one protocol settled on of those the caller
 * asked, refusing when the provider speaks none of them for the action.
 */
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

/** The capabilities a definition declares, with each default filled. */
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
  /** A kind of gateway organisations register, with settings of their own. */
  organisation<const Ingest extends Protocol, const Egress extends Protocol, SettingsSchema extends z.ZodType>(
    definition: OrganisationProviderDefinition<Ingest, Egress, SettingsSchema>
  ): OrganisationProvider {
    const { name, ingest, egress, live, stats, encoder, served, credentialsChanged, playable, removal } = definition;
    const { singular, page, hosted, identity } = definition;
    const { settings: schema, credentials } = definition;
    const parse = (settings: Settings) => {
      // Settings were checked when they were written; a gateway that fails now predates a change to its kind.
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
  /** A gateway every organisation can deliver to, configured by the deployment. */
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
