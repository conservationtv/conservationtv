import { createStore } from '@conservationtv/store';
import { device as devicePrincipal, type Principal } from '@conservationtv/umbrella';
import { and, eq, isNull } from 'drizzle-orm';
import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import { verifySignature, webcrypto, isSignatureError, type Verifier } from 'http-message-sig';
import { verifyContentDigest } from 'httpbis-digest-headers';
import { devices, organisations } from '../db/schema.ts';
import { ApiFailure } from '../errors.ts';
import { trustedTransaction, useDB } from '../db/transaction.ts';
import { useEnvironment } from '../env/env.ts';
import { recordActor, recordDeviceOrganisation } from '../requests/record.ts';
import { traced } from '../tracing/trace.ts';
import type { DeviceKind } from '../topology/device-kinds.ts';
import { enforceRequirement } from '../permissions/enforce.ts';
import { withPrincipal } from './principal.ts';

// Devices authenticate with their own identity (src/topology/identity.ts): each request carries an RFC 9421 HTTP
// Message Signature by the device's Ed25519 key, named by its public ID as `keyid`. The signature must cover the
// method, the URL and an RFC 9530 `Content-Digest` of the body (of empty content, for a request without one), and the
// content type when there is one, with `created` and `expires`, within a minute of signing. The body must match the
// signed digest. Nothing stops a captured request being sent again within that minute: the window bounds a replay, and
// a request carries no secret the TLS it travels over does not already protect. A replay is not always harmless: it
// can store a report batch twice, or put back a value a later PUT replaced. Any route `requirePrincipal` guards accepts
// a device's signature, so this holds for every operation a device may call; one that must not run twice needs its own
// guard. Every failure is `invalid_signature`.

/** The device a request was signed by. */
export interface AuthenticatedDevice {
  id: string;
  organisationId: string;
  kind: DeviceKind;
  /** Its iroh endpoint ID. */
  publicId: string;
  principal: Principal<string, 'device'>;
}

export const [withDevice, useDevice] = createStore<AuthenticatedDevice>('device');

/** How old a signature may be, and how far clocks may disagree, in seconds. */
const MAX_AGE_SECONDS = 60;
const CLOCK_SKEW_SECONDS = 5;

/** A verifier for the device a signature names, carrying that device. */
interface DeviceVerifier extends Verifier {
  device: AuthenticatedDevice;
}

/**
 * The device with this public ID, and a verifier for its key; `invalid_signature` if there is none, or its organisation
 * is deleted.
 */
async function deviceVerifier(publicId: string | undefined): Promise<DeviceVerifier> {
  if (publicId === undefined) throw new ApiFailure('invalid_signature');
  const [row] = await trustedTransaction(
    async () => {
      const db = useDB({ trusted: true });
      return db
        .select({
          id: devices.id,
          organisationId: devices.organisationId,
          kind: devices.kind,
          publicId: devices.publicId,
          publicKey: devices.publicKey
        })
        .from(devices)
        .innerJoin(organisations, eq(organisations.id, devices.organisationId))
        .where(and(eq(devices.publicId, publicId), isNull(organisations.deletedAt)));
    },
    { name: 'device.lookup' }
  );
  if (!row) throw new ApiFailure('invalid_signature');
  const key = await crypto.subtle.importKey('raw', Buffer.from(row.publicKey, 'base64url'), 'Ed25519', false, [
    'verify'
  ]);
  const verifier = webcrypto.verifier(key);
  const principal = devicePrincipal(row.id);
  return {
    ...verifier,
    device: { id: row.id, organisationId: row.organisationId, kind: row.kind, publicId: row.publicId, principal }
  };
}

/** The verified signature over the request, by a known device. */
async function verifiedSignature(request: Request) {
  const environment = useEnvironment();
  const now = Math.floor(environment.clock() / 1000);
  try {
    return await verifySignature<DeviceVerifier>(request, {
      policy: {
        algorithms: ['ed25519'],
        requiredComponents: [
          '@method',
          '@target-uri',
          'content-digest',
          ...(request.headers.has('content-type') ? ['content-type'] : [])
        ],
        requiredParameters: ['keyid', 'created', 'expires'],
        maxAge: MAX_AGE_SECONDS,
        clockSkew: CLOCK_SKEW_SECONDS,
        now
      },
      resolveVerifier: candidate => deviceVerifier(candidate.parameters.keyid)
    });
  } catch (error) {
    if (isSignatureError(error)) throw new ApiFailure('invalid_signature', { cause: error });
    throw error;
  }
}

/** Whether the request body is what the signed `Content-Digest` describes. */
async function bodyMatchesDigest(body: ArrayBuffer, digest: string) {
  // The digest library accepts an empty dictionary as matching anything.
  if (digest.trim() === '') return false;
  try {
    return await verifyContentDigest(body, digest);
  } catch {
    return false;
  }
}

/** The device that signed the request, its body checked; `invalid_signature` otherwise. */
async function signingDevice(c: Context) {
  const signature = await verifiedSignature(c.req.raw);
  const { device } = signature.verifier;
  // The signature covers the digest, so it is present; the body is cached for the handler.
  const body = await c.req.arrayBuffer();
  if (!(await bodyMatchesDigest(body, c.req.header('content-digest') ?? ''))) throw new ApiFailure('invalid_signature');
  return device;
}

/**
 * Require a device's signature on the request (see above), checked in its own `authenticate` span, then what the
 * operation requires of it (`requires`, src/permissions/). Downstream, `useDevice()` is the device, and `usePrincipal()`
 * its principal.
 */
export const requireDevice = createMiddleware(async (c, next) => {
  const device = await traced('authenticate', { 'studio.authentication.method': 'signature' }, () => signingDevice(c));
  recordActor({ principal: device.principal, deviceKind: device.kind });
  recordDeviceOrganisation(device.organisationId);
  await withDevice(device, () =>
    withPrincipal(device.principal, async () => {
      await enforceRequirement();
      await next();
    })
  );
});
