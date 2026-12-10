import { describe, expect, it } from 'vitest';
import { tenantOfTier, tierOf } from '../src/tenants/tenant.ts';

describe('stats tiers', () => {
  it("spells a tenant's tier, and reads a tenant back from it", () => {
    expect(tierOf({ namespace: 'test', organisation: 'org1' })).toBe('test/org1');
    expect(tenantOfTier('test/org1')).toEqual({ namespace: 'test', organisation: 'org1' });
    expect(tenantOfTier('test/org.1')).toEqual({ namespace: 'test', organisation: 'org.1' });
  });

  it("never reads a relay's own .stats broadcasts as a tenant", () => {
    expect(tierOf({ namespace: '.stats', organisation: 'org1' })).toBeUndefined();
    expect(tierOf({ namespace: 'test', organisation: '.hidden' })).toBeUndefined();
    expect(tenantOfTier('.stats/org1')).toBeUndefined();
    expect(tenantOfTier('test/.stats')).toBeUndefined();
    expect(tenantOfTier('cluster')).toBeUndefined();
    expect(tenantOfTier('')).toBeUndefined();
  });
});
