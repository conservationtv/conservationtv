import { z } from 'zod';
import { CameraCommandSchema, type CameraCommand } from './contract.ts';

export const CAMERA_GRANT_CLAIM = 'camera_grant';

/** The header a command's grant is presented in. */
export const CAMERA_GRANT_HEADER = 'Camera-Grant';

/** How grants are signed: by the serving agent's Ed25519 identity, as JOSE names it. */
export const CAMERA_GRANT_ALGORITHM = 'EdDSA';

/**
 * Whose command it is, when two would move the same camera: an `operator`, a person at the controls, takes it from
 * `automation` (a chat command, say), whose commands are turned away while an operator holds it.
 */
export const CAMERA_GRANT_PRIORITIES = ['operator', 'automation'] as const;
export type CameraGrantPriority = (typeof CAMERA_GRANT_PRIORITIES)[number];

const CameraGrantScopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('control') }),
  z.strictObject({ kind: z.literal('command'), command: CameraCommandSchema })
]);
export type CameraGrantScope = z.output<typeof CameraGrantScopeSchema>;

export const CameraGrantSchema = z.strictObject({
  cameraId: z.uuid(),
  scope: CameraGrantScopeSchema,
  priority: z.enum(CAMERA_GRANT_PRIORITIES)
});
export type CameraGrant = z.output<typeof CameraGrantSchema>;

function canonical(command: CameraCommand): string {
  const members = Object.entries(command).filter(([, value]) => value !== undefined);
  return JSON.stringify(members.toSorted(([a], [b]) => a.localeCompare(b)));
}

/** Whether the grant admits the command. */
export function admits(grant: CameraGrant, command: CameraCommand): boolean {
  if (grant.scope.kind === 'control') return true;
  return canonical(grant.scope.command) === canonical(command);
}
