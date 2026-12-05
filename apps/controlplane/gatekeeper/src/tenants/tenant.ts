import { STATS_PREFIX } from '../grants/identifiers.ts';

/** A consumer's namespace and an organisation beneath it: what quotas and usage are kept for. */
export interface Tenant {
  namespace: string;
  organisation: string;
}

/**
 * The tenant a relay root belongs to: its namespace and the segment after it, which consumers give their
 * organisations. Stats roots (`.stats/<namespace>/<organisation>/…`) belong to the tenant they report on. Undefined
 * for a root without an organisation segment, such as the bare namespace.
 */
export function tenantOf(root: string): Tenant | undefined {
  const segments = root.replace(/^\/+/u, '').split('/');
  if (segments[0] === STATS_PREFIX) segments.shift();
  const [namespace, organisation] = segments;
  if (!namespace || !organisation) return undefined;
  return { namespace, organisation };
}

/** The calendar month (UTC) an instant falls in, as its first day: `YYYY-MM-01`. */
export function periodOf(at: Date): string {
  return `${at.toISOString().slice(0, 7)}-01`;
}

/** A `YYYY-MM` month as its period, or undefined if it isn't one. */
export function periodFromMonth(month: string): string | undefined {
  return /^\d{4}-(0[1-9]|1[0-2])$/u.test(month) ? `${month}-01` : undefined;
}
