import { roleAssignments } from '@conservationtv/umbrella';
import { account, deviceCode, passkey, session, verification } from './schemas/auth.ts';

// Everything drizzle-kit migrates: Better Auth's tables, umbrella's grants table, and the access definitions in
// schemas/. Request sessions reach only the protected tables; the rest belong to Better Auth, on the admin connection.
export { account, deviceCode as deviceCodes, passkey as passkeys, roleAssignments, session, verification };
export * from './schemas/users.ts';
export * from './schemas/organisations.ts';
export * from './schemas/invitations.ts';
export * from './schemas/networks.ts';
export * from './schemas/devices.ts';
export * from './schemas/device-addresses.ts';
export * from './schemas/cameras.ts';
export * from './schemas/browsers.ts';
export * from './schemas/agents.ts';
export * from './schemas/decisions.ts';
export * from './schemas/gateways.ts';
export * from './schemas/gateway-certificates.ts';
export * from './schemas/gateway-endpoints.ts';
export * from './schemas/streams.ts';
export * from './schemas/publishing.ts';
export * from './schemas/shows.ts';
export * from './schemas/outputs.ts';
export * from './schemas/channels.ts';
export * from './schemas/chat-commands.ts';
export * from './schemas/observations.ts';
export * from './schemas/metrics.ts';
export * from './schemas/logs.ts';
export * from './schemas/audit.ts';
