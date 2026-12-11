import { SignJWT } from 'jose';
import { z } from 'zod';
import { useEnvironment } from '../env/env.ts';
import { newId } from '../ids.ts';
import { MOQ_SIGNING_ALGORITHM } from './keys.ts';

// A peer token admits one relay to another, and only there: the relay `from` dialing the relay `to`. Gatekeeper hands
// it out in `from`'s peer list (src/relays/peers.ts); `from` presents it to `to`, which passes it to gatekeeper's
// callout opaque, so only gatekeeper reads it and its claims are gatekeeper's own. Signed with the keyring consumer
// tokens are, and told apart from them by `use`.

/** How long a peer token lasts. A link outlives gatekeeper being unreachable for at most this. */
export const PEER_TOKEN_SECONDS = 60 * 60;

/** How long before its expiry a peer token is replaced in the peer list, which the dialer then presents in band. */
export const PEER_RENEW_BEFORE_SECONDS = 20 * 60;

/** Exactly the claims `signPeerToken` sets. */
export const PeerClaimsSchema = z.strictObject({
  use: z.literal('peer'),
  /** The relay that dials, by its node name. */
  from: z.string().min(1),
  /** The relay it dials, and the only relay that may admit it. */
  to: z.string().min(1),
  iat: z.int(),
  exp: z.int(),
  jti: z.string()
});
export type PeerClaims = z.output<typeof PeerClaimsSchema>;

/** A signed peer token and when it expires, in seconds since the epoch. */
export interface PeerToken {
  token: string;
  expiresAt: number;
}

/** Sign a token admitting the relay `from` to the relay `to`, from now for `PEER_TOKEN_SECONDS`. */
export async function signPeerToken(from: string, to: string): Promise<PeerToken> {
  const environment = useEnvironment();
  const keyring = await environment.moqKeys();
  const now = environment.clock();
  const issuedAt = Math.floor(now / 1000);
  const expiresAt = issuedAt + PEER_TOKEN_SECONDS;
  const token = await new SignJWT({ use: 'peer', from, to })
    .setProtectedHeader({ alg: MOQ_SIGNING_ALGORITHM, kid: keyring.activeKeyId, typ: 'JWT' })
    .setIssuedAt(issuedAt)
    .setExpirationTime(expiresAt)
    .setJti(newId('lnk', now))
    .sign(keyring.signingKey);
  return { token, expiresAt };
}
