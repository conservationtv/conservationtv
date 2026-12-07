import type { Admission, IncomingPeer } from '@strangecyan/iroh-http-node';
import { z } from 'zod';

export const PeerSchema = z.object({
  endpointId: z.string().regex(/^[0-9a-f]{64}$/, 'Expected a lowercase hex Ed25519 public key'),
  allow: z.object({
    relayed: z.boolean(),
    direct: z.boolean()
  })
});
export type Peer = z.output<typeof PeerSchema>;

export const PeersSchema = z.array(PeerSchema);
export type Peers = z.output<typeof PeersSchema>;

export function decide(peers: Peers | undefined, peer: IncomingPeer): Admission {
  if (peers === undefined) return 'direct';
  if (peer.kind === 'ip') return 'direct';
  if (peer.kind !== 'relay') return 'refuse';
  const entry = peers.find(candidate => candidate.endpointId === peer.endpointId);
  if (entry?.allow.direct) return 'direct';
  if (entry?.allow.relayed) return 'relayed';
  return 'refuse';
}
