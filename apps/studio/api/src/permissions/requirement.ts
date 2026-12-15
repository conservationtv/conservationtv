import type { OperationRoute, PermissionsExtension } from '@conservationtv/versioned-api/server';
import { isPermission, type Permission } from './vocabulary.ts';

// What an operation requires of its caller, declared beside the rest of its description:
//
//   describeRoute({ operationId: 'organisations.cameras.create', ...requires('cameras.create', 'devices.create'), … })
//
// It is published in the OpenAPI document as `x-permissions`, so the SDK, the CLI and the docs say what each operation
// needs, and enforced once the caller is authenticated (src/permissions/enforce.ts), before the operation's own
// handlers run: no handler checks it again. `requires` needs every permission it names, `requiresAny` one of them. The
// permissions are held at the organisation the operation's path names (`/organisations/:id/…`), the only scope roles
// are given at.

/** One or more permissions. */
export type Permissions = readonly [Permission, ...Permission[]];

/** Every one of the permissions. */
export interface AllOf {
  allOf: Permission[];
}
/** Any one of the permissions. */
export interface AnyOf {
  anyOf: Permission[];
}
/** A requirement as the OpenAPI document carries it, under `x-permissions`. */
export type PermissionRequirement = AllOf | AnyOf;

/** Require every one of `permissions`: spread into an operation's `describeRoute`, beside `operationVersion`. */
export function requires(...permissions: Permissions): PermissionsExtension<Permission> {
  return { 'x-permissions': allOf(...permissions) };
}

/** Require any one of `permissions`: spread into an operation's `describeRoute`, beside `operationVersion`. */
export function requiresAny(...permissions: Permissions): PermissionsExtension<Permission> {
  return { 'x-permissions': { anyOf: [...permissions] } };
}

/** Every one of `permissions`, as a requirement. */
export function allOf(...permissions: Permissions): AllOf {
  return { allOf: [...permissions] };
}

/** Each operation's requirement, its names checked the first time a request reaches it: it never changes. */
const checked = new WeakMap<OperationRoute, PermissionRequirement | null>();

/** The names of a declared requirement, each checked against the studio's permissions: thrown on an unknown one. */
function known(names: readonly string[]): Permission[] {
  return names.map(name => {
    if (!isPermission(name)) throw new Error(`Unknown permission: ${name}`);
    return name;
  });
}

/** The requirement an operation declares, if any, as the studio's permissions. */
export function declaredRequirement(operation: OperationRoute): PermissionRequirement | undefined {
  const cached = checked.get(operation);
  if (cached !== undefined) return cached ?? undefined;
  const declared = operation.requires;
  let requirement: PermissionRequirement | null = null;
  if (declared && 'anyOf' in declared) requirement = { anyOf: known(declared.anyOf) };
  else if (declared) requirement = { allOf: known(declared.allOf) };
  checked.set(operation, requirement);
  return requirement ?? undefined;
}

/** Whether permissions held meet a requirement. */
export function satisfies(held: ReadonlySet<Permission>, requirement: PermissionRequirement): boolean {
  if ('anyOf' in requirement) return requirement.anyOf.some(permission => held.has(permission));
  return requirement.allOf.every(permission => held.has(permission));
}
