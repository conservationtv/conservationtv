import type { Server } from 'node:net';
import { z } from 'zod';

const AddressSchema = z.object({ port: z.number() });
type Address = z.output<typeof AddressSchema>;

/** The port a listening server was given. */
export function portOf(server: Server): number {
  const address: Address = AddressSchema.parse(server.address());
  return address.port;
}
