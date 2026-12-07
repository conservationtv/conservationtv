import { z } from 'zod';
import { leaseEndpoint, type IrohLease } from '../gatekeeper/grants.ts';
import type { AuthenticatedDevice } from '../middleware/device.ts';

export const RelaySchema = z
  .object({
    url: z.url(),
    quicPort: z.number().int().positive().optional(),
    /** For relays that admit only the endpoints given a token. */
    authToken: z.string().optional()
  })
  .meta({ id: 'Relay' });
export type Relay = z.output<typeof RelaySchema>;

export interface IrohSession {
  /** The only relay the device's endpoint uses, and where it finds every other device. */
  relay: Relay;
  /** What admits the device's endpoint to the relay. */
  lease: IrohLease;
}

/** The iroh session the device starts now, with its endpoint leased on the relay. */
export async function irohSession(device: AuthenticatedDevice): Promise<IrohSession> {
  const { relay, lease } = await leaseEndpoint(device);
  return { relay: { url: relay }, lease };
}
