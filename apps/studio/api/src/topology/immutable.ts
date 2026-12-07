import { ApiFailure } from '../errors.ts';

/** Refuses a change of what a resource was made as: `given` something other than what it has, `stored`. */
export function checkImmutable<Value>(given: Value | undefined, stored: Value): void {
  if (given !== undefined && given !== stored) throw new ApiFailure('immutable');
}
