import { HttpError, type Client, type Grant } from '@conservationtv/controlplane-sdk';
import { ApiFailure, type ApiFailureCode } from '../errors.ts';
import type { AuthenticatedDevice } from '../middleware/device.ts';
import { useEnvironment } from '../env/env.ts';
import { callerLocation } from '../requests/record.ts';

// Credentials from gatekeeper, which names the relays and admits callers to them. Gatekeeper trusts this API as its
// environment's consumer, by GATEKEEPER_TOKEN, and each credential names the relay it is for.
//
//   Iroh leases: its iroh relay admits an endpoint only while gatekeeper holds an active lease for the endpoint ID,
//   which the relay's handshake has already proven the device owns, so a lease is never presented by the device:
//   issuing it is enough.
//
//   MoQ tokens: its MoQ relay admits a connection by a token scoped to a path (src/gateways/conservationtv.ts).
//   Gatekeeper places each on the relay nearest the caller (the edge's position for the request) with room for what
//   its sessions carry, and refuses one when the organisation, the path's first segment, is over a quota it keeps.

/**
 * How long a lease admits the endpoint. The relay checks only on connect: a connected endpoint outlives its lease, but
 * cannot reconnect after it without a new session. Gatekeeper may shorten it to its environment's ceiling.
 */
const LEASE_LIFETIME_SECONDS = 3_600;

type GrantRequest = Parameters<Client['grants']['exchange']['v2']>[0];

/** What a MoQ credential's sessions carry, which gatekeeper weighs against its relays' budgets. */
type MoqKind = NonNullable<NonNullable<GrantRequest['requested_capabilities']['moq']>['kind']>;

/** Gatekeeper's refusals of what was asked for, rather than failures: an endpoint it denies, or a quota. */
const REFUSALS = new Set(['invalid_endpoint_id', 'quota_exceeded']);

/** Whether gatekeeper refused what was asked for, rather than failing. */
const isRefusal = (error: Error) => error instanceof HttpError && REFUSALS.has(error.code ?? '');

/**
 * Exchange a grant, placed near the caller where the edge says where they are. `forbidden` if gatekeeper will not
 * admit what was asked for (an endpoint it denies, or the organisation over a quota); `unavailable` for any other
 * failure, which is gatekeeper's or this API's, never the caller's, including every relay being at its limit, which
 * passes once sessions end.
 */
async function exchange(grant: GrantRequest, unavailable: ApiFailureCode): Promise<Grant> {
  const environment = useEnvironment();
  const location = callerLocation();
  // Without a position from the edge, gatekeeper places by load alone.
  const request: GrantRequest = location === undefined ? grant : { ...grant, location };
  try {
    const client = await environment.gatekeeper.client();
    // PREVIEW ONLY (not in any PR): staging's gatekeeper still runs main and serves only v1, so ask by v1, without
    // the caller's position or what the MoQ sessions carry, which v1 doesn't take.
    const { location: _location, ...v1Request } = request;
    const moq = v1Request.requested_capabilities.moq;
    const v1Capabilities =
      moq === undefined
        ? v1Request.requested_capabilities
        : {
            ...v1Request.requested_capabilities,
            moq: { root: moq.root, publish: moq.publish, subscribe: moq.subscribe }
          };
    const result = await client.grants.exchange.v1({ ...v1Request, requested_capabilities: v1Capabilities });
    if (!(result instanceof Error)) {
      // v1 names no relay node; this API doesn't read it, so the relay stands in.
      const v1Moq = result.credentials.moq;
      const credentials = { ...result.credentials, moq: v1Moq && { ...v1Moq, node: v1Moq.relay } };
      return { ...result, credentials };
    }
    throw new ApiFailure(isRefusal(result) ? 'forbidden' : unavailable, { cause: result });
  } catch (cause) {
    // The ApiFailure thrown above passes through; anything else is gatekeeper being unreachable.
    if (cause instanceof ApiFailure) throw cause;
    throw new ApiFailure(unavailable, { cause });
  }
}

/** The lease admitting a device's endpoint to the relay. */
export interface IrohLease {
  id: string;
  /** Gatekeeper's audit record of the exchange, which revoking the lease would name. */
  grantId: string;
  /** After this, the relay refuses new connections from the endpoint until it is leased again. */
  expiresAt: string;
}

/** Lease the device's endpoint, on the relay gatekeeper names; `relay_unavailable` if it cannot be had. */
export async function leaseEndpoint(device: AuthenticatedDevice) {
  const request: GrantRequest = {
    subject: `device:${device.id}`,
    requested_capabilities: { iroh: { endpoint_id: device.publicId, action: 'connect' } },
    expires_in: LEASE_LIFETIME_SECONDS
  };
  const result = await exchange(request, 'relay_unavailable');
  const lease = result.credentials.iroh;
  if (lease === undefined) throw new ApiFailure('relay_unavailable', { cause: 'Gatekeeper issued no Iroh lease' });
  const issued: IrohLease = { id: lease.lease_id, grantId: result.grant_id, expiresAt: lease.expires_at };
  return { relay: lease.relay, lease: issued };
}

/**
 * A MoQ token for the subject at the path: to subscribe to everything under it, and to publish there too when it is a
 * publisher, which reads back what it publishes to see the relay has it. A `monitor` only checks, briefly. The one token covers every broadcast under
 * the path, whatever sizes of picture they carry. `gateway_unavailable` if it cannot be had.
 */
export async function moqToken(subject: string, path: string, kind: MoqKind, lifetimeSeconds: number) {
  const publish = kind === 'publisher';
  const request: GrantRequest = {
    subject,
    requested_capabilities: { moq: { root: path, publish: publish ? [''] : [], subscribe: [''], kind } },
    expires_in: lifetimeSeconds
  };
  const result = await exchange(request, 'gateway_unavailable');
  const credential = result.credentials.moq;
  if (credential === undefined)
    throw new ApiFailure('gateway_unavailable', { cause: 'Gatekeeper issued no MoQ token' });
  return credential;
}

/**
 * A read-only token for the relays' traffic stats about `root`: gatekeeper roots it where the relays publish them for
 * this environment's consumer, `.stats/<namespace>/<root>`, so it reaches no other consumer's or root's traffic.
 */
export async function moqStatsToken(subject: string, root: string, lifetimeSeconds: number) {
  const request: GrantRequest = {
    subject,
    requested_capabilities: { moq: { root, publish: [], subscribe: [''], stats: true } },
    expires_in: lifetimeSeconds
  };
  const result = await exchange(request, 'gateway_unavailable');
  const credential = result.credentials.moq;
  if (credential === undefined)
    throw new ApiFailure('gateway_unavailable', { cause: 'Gatekeeper issued no MoQ stats token' });
  return credential;
}
