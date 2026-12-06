import { createHmac } from 'node:crypto';
import { signingKey } from '../db/encrypted.ts';
import { ApiFailure } from '../errors.ts';
import type { GatewayRecord } from '../plan/facts.ts';
import type { Settings } from '../topology/settings.ts';
import { cloudflareMoq } from './cloudflare-moq.ts';
import { conservationtv } from './conservationtv.ts';
import { irlrelays } from './irlrelays.ts';
import { mediamtx } from './mediamtx.ts';
import type { Credentials, GatewayOrigin, GatewayProvider, OrganisationProvider, StatsPage } from './provider.ts';

// Every gateway provider (src/gateways/provider.ts), and so every gateway this API connects callers to.

/**
 * The built-in gateways, by the slug that is their ID: always on the internet, configured by the deployment. Removing
 * one that exposures still use strands them: migrate them first.
 */
export const BUILTIN_GATEWAYS = { conservationtv };

/** The kinds of gateway organisations register, by kind: the only kinds there are. */
export const GATEWAY_KINDS = { mediamtx, irlrelays, 'cloudflare/moq': cloudflareMoq } satisfies Record<
  string,
  OrganisationProvider
>;

/** An object's keys, as the non-empty tuple `z.enum` takes. */
function keysOf<Registry extends Record<string, GatewayProvider>>(registry: Registry) {
  // SAFETY: each registry lists at least one provider.
  return Object.keys(registry) as [keyof Registry & string, ...(keyof Registry & string)[]];
}

export type BuiltinGatewayId = keyof typeof BUILTIN_GATEWAYS;
/** The built-in gateways' slugs, for the schemas that accept them. */
export const BUILTIN_GATEWAY_IDS = keysOf(BUILTIN_GATEWAYS);

export type GatewayKind = keyof typeof GATEWAY_KINDS;
/** The kinds organisations register gateways of. */
export const GATEWAY_KIND_IDS = keysOf(GATEWAY_KINDS);

// SAFETY: MediaMTX, a kind made from settings, is always registered, so at least one is left.
const manualKindIds = GATEWAY_KIND_IDS.filter(kind => GATEWAY_KINDS[kind].origin === 'manual') as [
  GatewayKind,
  ...GatewayKind[]
];

/**
 * The kinds `organisations.gateways.create` makes from settings (`origin: manual`), for its body's enum: a kind made by
 * a connection flow of its own is left out. Adding one is additive to the operations that take them.
 */
export const MANUAL_GATEWAY_KIND_IDS = manualKindIds;

/** The kinds the network's active agent runs, as the plan and the endpoints it registers look for its gateway. */
export const AGENT_GATEWAY_KINDS: string[] = GATEWAY_KIND_IDS.filter(kind => GATEWAY_KINDS[kind].agent);

export function isBuiltinGateway(gatewayId: string): gatewayId is BuiltinGatewayId {
  return Object.hasOwn(BUILTIN_GATEWAYS, gatewayId);
}

/** The provider of an organisation's gateways of this kind; `unsupported_gateway` if there is none. */
export function gatewayKind(kind: string): OrganisationProvider {
  if (!Object.hasOwn(GATEWAY_KINDS, kind)) throw new ApiFailure('unsupported_gateway');
  // SAFETY: `kind` is one of GATEWAY_KINDS' own keys.
  return GATEWAY_KINDS[kind as GatewayKind];
}

/** A gateway's provider: its own if it is built in, otherwise its kind's; `unsupported_gateway` if it has none. */
export function gatewayProvider(gatewayId: string, kind: string): GatewayProvider {
  if (isBuiltinGateway(gatewayId)) return BUILTIN_GATEWAYS[gatewayId];
  return gatewayKind(kind);
}

/**
 * Refuses settings an organisation's gateway of this kind cannot be registered with (`invalid_settings`), or a kind
 * there is no provider for (`unsupported_gateway`), which only a gateway older than its kind's removal can have.
 */
export function checkGatewaySettings(kind: string, settings: Settings) {
  const provider = gatewayKind(kind);
  provider.checkSettings(settings);
}

/** A gateway, by its ID and its kind. */
interface KindedGateway {
  id: string;
  kind: string;
}

/**
 * The gateway with how it was made beside its kind, as the gateway routes return it from version 2: `manual`, from
 * settings, or `connected`, by a flow of its kind's own; so a client can tell them apart without knowing every kind.
 */
export function withOrigin<Gateway extends KindedGateway>(gateway: Gateway) {
  return { ...gateway, origin: originOf(gateway.id, gateway.kind) };
}

/** How a gateway of the kind was made, as the gateway routes say beside it: `manual` for a kind with no provider. */
export function originOf(gatewayId: string, kind: string): GatewayOrigin {
  try {
    return gatewayProvider(gatewayId, kind).origin;
  } catch {
    return 'manual';
  }
}

/**
 * Refuses credentials an organisation's gateway of this kind cannot be registered with (`invalid_settings`): any, for a
 * kind that takes none, and none, for one that needs them.
 */
export function checkGatewayCredentials(kind: string, credentials: Credentials | null) {
  const provider = gatewayKind(kind);
  provider.checkCredentials(credentials);
}

/**
 * Refuses a network for an organisation's gateway of a kind that is hosted on the internet (`invalid_settings`): such
 * a gateway is on none.
 */
export function checkGatewayNetwork(kind: string, networkId: string | null) {
  const provider = gatewayKind(kind);
  if (provider.hosted === true && networkId !== null) {
    throw new ApiFailure('invalid_settings', { cause: 'This kind is hosted on the internet, on no network' });
  }
}

/**
 * What tells an organisation's gateway, registered with these credentials, from its others (`identity`,
 * src/gateways/provider.ts): a keyed digest of what it stands for, so the column says nothing of the secret it is made
 * from. Null for a kind whose gateways stand for nothing outside this API, or one registered with nothing to tell by.
 */
export function gatewayIdentity(kind: string, credentials: Credentials | null): string | null {
  const provider = gatewayKind(kind);
  const identity = provider.identity?.(credentials) ?? null;
  if (identity === null) return null;
  return createHmac('sha256', signingKey('gateway.identity')).update(`${kind}\n${identity}`).digest('hex');
}

/** Whether the gateway holds one stream's exposure at a time (`singular`): false for one with no provider. */
export function isSingularGateway(gatewayId: string, kind: string): boolean {
  try {
    return gatewayProvider(gatewayId, kind).singular === true;
  } catch {
    return false;
  }
}

/** The kinds whose relays answer with a stats page (`page`), which an agent polls: none of the others. */
export const PAGED_GATEWAY_KINDS: string[] = GATEWAY_KIND_IDS.filter(kind => gatewayKind(kind).page !== undefined);

/** The stats page of an organisation's gateway, registered with these credentials: null for one with none. */
export function gatewayStatsPage(kind: string, credentials: Credentials | null): StatsPage | null {
  if (!Object.hasOwn(GATEWAY_KINDS, kind)) return null;
  const provider = gatewayKind(kind);
  return provider.page?.(credentials) ?? null;
}

/** A built-in gateway as the gateway routes return it, in the shape of an organisation's own. */
export interface BuiltinGatewayListing {
  id: BuiltinGatewayId;
  builtin: true;
  name: string;
  kind: string;
  networkId: null;
  settings: Settings;
  createdAt: null;
}

/** The built-in gateways as the gateway routes return them, beside an organisation's own. */
export const builtinGateways = BUILTIN_GATEWAY_IDS.map((id): BuiltinGatewayListing => ({
  id,
  builtin: true,
  name: BUILTIN_GATEWAYS[id].name,
  kind: BUILTIN_GATEWAYS[id].kind,
  networkId: null,
  settings: {},
  createdAt: null
}));

/**
 * What a gateway is, as the plan reads it (src/plan/facts.ts): from its kind's provider alone, so the plan never asks
 * what kind it is. `settings` are what it is registered with, which decide what it is read by; `paged` is whether it is
 * registered with a stats page. A kind with no provider is somewhere nothing
 * is published to or read from.
 */
export function recordOf(gatewayId: string, kind: string, settings: Settings, paged: boolean): GatewayRecord {
  if (!isBuiltinGateway(gatewayId) && !Object.hasOwn(GATEWAY_KINDS, kind)) {
    return { accepts: [], offers: [], capacity: 'many', host: 'hosted', observed: 'none' };
  }
  const provider = gatewayProvider(gatewayId, kind);
  const host = provider.agent ? 'agent' : isBuiltinGateway(gatewayId) ? 'platform' : 'hosted';
  const watched = paged ? 'statsPage' : provider.agent ? 'hostAgent' : 'none';
  return {
    accepts: provider.ingest,
    offers: provider.offers(settings),
    capacity: provider.singular === true ? 'one' : 'many',
    host,
    observed: provider.stats === undefined ? watched : 'stats'
  };
}
