/** A consumer's namespace and an organisation beneath it: what quotas and usage are kept for. */
export interface Tenant {
  namespace: string;
  organisation: string;
}

/**
 * The tenant a relay root belongs to: its namespace and the segment after it, which consumers give their
 * organisations. Undefined for a root without an organisation segment, such as the bare namespace.
 */
export function tenantOf(root: string): Tenant | undefined {
  const [namespace, organisation] = root.replace(/^\/+/u, '').split('/');
  if (!namespace || !organisation) return undefined;
  return { namespace, organisation };
}

/**
 * A segment of a relay stats tier: narrower than a path segment, which may also hold `~`, and never starting with `.`,
 * so a relay's own `.stats/<namespace>` broadcasts (a legacy token's root during a cutover) never read as a tenant.
 */
const TIER_SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/u;

/**
 * The stats tier a tenant's sessions are counted under on the relays, `<namespace>/<organisation>`: what the relays'
 * `totals.json` keeps each tenant's traffic apart by, and what metering reads back (src/relays/traffic.ts). Undefined,
 * the relay's default tier, for a tenant whose names a tier cannot spell: metering never refuses a session.
 */
export function tierOf(tenant: Tenant | undefined): string | undefined {
  if (tenant === undefined) return undefined;
  if (TIER_SEGMENT.test(tenant.namespace) && TIER_SEGMENT.test(tenant.organisation)) {
    return `${tenant.namespace}/${tenant.organisation}`;
  }
  console.warn(JSON.stringify({ event: 'moq_tier_unspellable', ...tenant }));
  return undefined;
}

/** The tenant a stats tier counts, or undefined for one that is not a tenant's: the default (`""`) or `cluster`. */
export function tenantOfTier(tier: string): Tenant | undefined {
  const segments = tier.split('/');
  if (segments.length !== 2) return undefined;
  const [namespace = '', organisation = ''] = segments;
  return TIER_SEGMENT.test(namespace) && TIER_SEGMENT.test(organisation) ? { namespace, organisation } : undefined;
}

/** The calendar month (UTC) an instant falls in, as its first day: `YYYY-MM-01`. */
export function periodOf(at: Date): string {
  return `${at.toISOString().slice(0, 7)}-01`;
}

/** A `YYYY-MM` month as its period, or undefined if it isn't one. */
export function periodFromMonth(month: string): string | undefined {
  return /^\d{4}-(0[1-9]|1[0-2])$/u.test(month) ? `${month}-01` : undefined;
}
