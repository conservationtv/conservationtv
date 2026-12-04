import { ApiFailure } from '../errors.ts';

// What a resource is made as: a gateway's kind, the gateway an exposure delivers to, a recorder's kind, whether a
// stream comes from a source or is pushed. Changing one would make the resource something else under the same ID, with
// everything that names it left pointing at what it no longer is, so none can be changed: the resource is removed and
// another made. A released operation version that takes such a field still does, and is refused only when it names
// something other than what the resource has (`immutable`).

/** Refuses a change of what a resource was made as: `given` something other than what it has, `stored`. */
export function checkImmutable<Value>(given: Value | undefined, stored: Value): void {
  if (given !== undefined && given !== stored) throw new ApiFailure('immutable');
}
