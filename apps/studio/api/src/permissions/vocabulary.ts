import { authorization } from '../access.ts';
import type * as schema from '../db/schema.ts';

// Every permission is one action on one protected table, named `<resource>.<action>`: `cameras.edit`, `streams.read`.
// Most actions are row-level security's own (each maps to SQL operations, and the database enforces it on every
// query). Some map to no SQL operation at all, such as `cameras.operate`: nothing in the database checks them, and the
// API does instead, from what an operation `requires` (./requirement.ts). Both kinds come from the same grants, so a
// role is one bundle of either, and a client asks once what it may do (`organisations.access.get`) whichever kind
// each is.

type Schema = typeof schema;

/** What umbrella says of a protected table: its resource name and its actions. */
interface DescribedAccess<Name extends string, Actions> {
  name: Name;
  actions: Actions;
}

/** A table with an access definition. */
interface Protected<Name extends string, Actions> {
  $access: DescribedAccess<Name, Actions>;
}

/** One table's permissions, from its access definition: none for a table without one. */
type PermissionsOf<T> =
  T extends Protected<infer Name extends string, infer Actions> ? `${Name}.${keyof Actions & string}` : never;

/** Every permission the studio knows, as a union: a typo is a type error wherever one is named. */
export type Permission = { [K in keyof Schema]: PermissionsOf<Schema[K]> }[keyof Schema];

/** Every permission the compiled definitions name, sorted. */
function compiledPermissions(): [Permission, ...Permission[]] {
  const catalog = authorization.catalog();
  const names = catalog.resources.flatMap(resource =>
    resource.actions.map(action => `${resource.name}.${action.name}`)
  );
  names.sort();
  // SAFETY: the catalog is compiled from the same schema `Permission` is read from, each action named as it is there.
  return names as [Permission, ...Permission[]];
}

/** The same permissions at runtime, for the OpenAPI document's enum and for checking a name. */
export const PERMISSIONS = compiledPermissions();

const KNOWN = new Set<string>(PERMISSIONS);

/** Whether `value` names a permission the studio knows. */
export function isPermission(value: string): value is Permission {
  return KNOWN.has(value);
}
