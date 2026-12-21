import { describe, expect, it } from '@jest/globals';
import { resolveRoleAssignments } from '../auth/assignments-public';
import {
  RESOURCE_PRODUCT,
  SCOPE_NONE,
  assertRowMarketInScope,
  filterRowsByMarkets,
  marketScopeWhere,
  resolveResourceMarkets,
  resourceFamilyAllowedByRoles,
  resourceScopeFor,
  providerScopeWhere,
  resourceScopeTuplesFor,
} from './control-center-resource-scope';
import type { AuthRoleAssignment } from '../common/auth';

describe('Control Center resource-level ABAC (MP-P0-02)', () => {
  const multi = { CONTROL_CENTER_MARKETS: 'EG,SA,AE' };

  it('EG-only admin cannot resolve SA markets for list/count', () => {
    expect(resolveResourceMarkets({ roles: ['ops_admin'], env: multi })).toEqual(['EG']);
    expect(resolveResourceMarkets({ roles: ['marketplace_super_admin'], requestedMarket: 'SA', env: multi })).toEqual([]);
    expect(resolveResourceMarkets({ roles: ['ops_admin'], requestedMarket: 'EG', env: multi })).toEqual(['EG']);
    expect(assertRowMarketInScope(['EG'], 'SA')).toBe(false);
    expect(assertRowMarketInScope(['EG'], 'EG')).toBe(true);
    expect(assertRowMarketInScope([], 'EG')).toBe(false);
  });

  it('R-06: prefers assignments over flat roles and stays product-bound', () => {
    const assignments = resolveRoleAssignments({
      kxRoles: ['ops_admin', 'kiorly_finance'],
      kxRoleAssignments: [
        { role: 'ops_admin', product: 'marketplace', countries: ['EG'], vertical: '*' },
        { role: 'kiorly_finance', productScope: 'business', countries: ['AE'], verticals: ['*'] },
      ],
      deploymentMarkets: ['EG', 'SA', 'AE'],
    });
    expect(resolveResourceMarkets({
      roles: ['ops_admin', 'kiorly_finance'],
      assignments,
      product: RESOURCE_PRODUCT.bookings,
      env: multi,
    })).toEqual(['EG']);
    expect(resolveResourceMarkets({
      roles: ['ops_admin', 'kiorly_finance'],
      assignments,
      product: RESOURCE_PRODUCT.providers,
      env: multi,
    })).toEqual(['AE']);
    expect(resolveResourceMarkets({
      roles: ['ops_admin', 'kiorly_finance'],
      assignments,
      product: RESOURCE_PRODUCT.bookings,
      requestedMarket: 'SA',
      env: multi,
    })).toEqual([]);
    // Legacy flat (no assignments) unchanged.
    expect(resolveResourceMarkets({ roles: ['ops_admin'], env: multi })).toEqual(['EG']);
  });

  it('missing/invalid country does not expand access (fail closed empty)', () => {
    expect(resolveResourceMarkets({ roles: ['ops_admin'], requestedMarket: 'XX', env: multi })).toEqual([]);
    expect(resolveResourceMarkets({ roles: ['ops_admin'], requestedMarket: '  ', env: multi })).toEqual(['EG']);
    expect(marketScopeWhere([]).market.in).toEqual([SCOPE_NONE]);
    expect(marketScopeWhere(['EG']).market.in).toEqual(['EG']);
  });

  it('platform_owner may list deployment markets; filters drop out-of-scope rows', () => {
    expect(resolveResourceMarkets({ roles: ['platform_owner'], env: multi })).toEqual(['EG', 'SA', 'AE']);
    const rows = [
      { id: 'eg', market: 'EG' },
      { id: 'sa', market: 'SA' },
      { id: 'bad', market: null },
    ];
    expect(filterRowsByMarkets(['EG'], rows).map((r) => r.id)).toEqual(['eg']);
    expect(filterRowsByMarkets([], rows)).toEqual([]);
  });

  it('Marketplace ops cannot see Business-only resource families; Business cannot see Marketplace bookings', () => {
    expect(RESOURCE_PRODUCT.bookings).toBe('marketplace');
    expect(RESOURCE_PRODUCT.providers).toBe('business');
    expect(RESOURCE_PRODUCT.partner_connections).toBe('business');

    expect(resourceFamilyAllowedByRoles(['marketplace_super_admin'], 'bookings', { legacyBroadEnabled: false })).toBe(true);
    expect(resourceFamilyAllowedByRoles(['marketplace_super_admin'], 'providers', { legacyBroadEnabled: false })).toBe(false);
    expect(resourceFamilyAllowedByRoles(['marketplace_super_admin'], 'partner_connections', { legacyBroadEnabled: false })).toBe(false);
    expect(resourceFamilyAllowedByRoles(['marketplace_super_admin'], 'leads', { legacyBroadEnabled: false })).toBe(false);

    expect(resourceFamilyAllowedByRoles(['business_super_admin'], 'providers', { legacyBroadEnabled: false })).toBe(true);
    expect(resourceFamilyAllowedByRoles(['business_super_admin'], 'bookings', { legacyBroadEnabled: false })).toBe(false);
    expect(resourceFamilyAllowedByRoles(['business_super_admin'], 'liquidity', { legacyBroadEnabled: false })).toBe(false);
  });

  it('resourceScopeFor reuses allowedMarketsForRoles when assignments omitted', () => {
    expect(resourceScopeFor(['marketplace_super_admin'], multi).markets).toEqual(['EG']);
    expect(resourceScopeFor(['platform_owner'], multi).markets).toEqual(['EG', 'SA', 'AE']);
  });
});

describe('CC-SUP-002 provider-backed resources use assignment tuples', () => {
  const env = { CONTROL_CENTER_MARKETS: 'EG,SA' };
  const business = (role: string) => role === 'business_super_admin' || role.startsWith('kiorly_');
  const seat = (o: Partial<AuthRoleAssignment>): AuthRoleAssignment => ({ role: 'kiorly_support', productScope: 'business', countries: ['EG'], verticals: ['*'], status: 'ACTIVE', ...o });

  it('legacy flat roles keep the single market-only scope', () => {
    const s = resourceScopeTuplesFor({ roles: ['business_super_admin'], family: 'providers', roleCanAccess: business, env });
    expect(s.source).toBe('legacy-roles');
    expect(providerScopeWhere(s)).toEqual({ OR: [{ market: { in: ['EG'] } }] });
  });

  it('EG × tn_a and SA × tn_b never become SA × tn_a (CC-SUP-SEC-017/018 providers)', () => {
    const s = resourceScopeTuplesFor({
      roles: ['kiorly_support'],
      assignments: [seat({ countries: ['EG'], tenants: ['tn_a'] }), seat({ countries: ['SA'], tenants: ['tn_b'] })],
      family: 'providers', roleCanAccess: business, env,
    });
    expect(s.markets).toEqual(['EG', 'SA']);
    expect(providerScopeWhere(s)).toEqual({
      OR: [{ market: { in: ['EG'] }, tenantId: { in: ['tn_a'] } }, { market: { in: ['SA'] }, tenantId: { in: ['tn_b'] } }],
    });
    const sa = resourceScopeTuplesFor({
      roles: ['kiorly_support'],
      assignments: [seat({ countries: ['EG'], tenants: ['tn_a'] }), seat({ countries: ['SA'], tenants: ['tn_b'] })],
      family: 'providers', roleCanAccess: business, requestedMarket: 'SA', env,
    });
    expect(providerScopeWhere(sa)).toEqual({ OR: [{ market: { in: ['SA'] }, tenantId: { in: ['tn_b'] } }] });
  });

  it('roles that cannot open the family, roles not held, or org-only restrictions add nothing (fail closed)', () => {
    const s = resourceScopeTuplesFor({
      roles: ['kiorly_support', 'marketing'],
      assignments: [
        seat({ role: 'marketing', productScope: 'marketplace' }),
        seat({ role: 'business_super_admin' }),
        seat({ organizations: ['org_a'] }),
      ],
      family: 'providers', roleCanAccess: business, env,
    });
    expect(providerScopeWhere(s)).toEqual({ OR: [] });
  });

  it('FINAL-GAP-03: structured marketplace seat cannot reach business providers via roleCanAccess alone', () => {
    // LEGACY_BROAD makes ops_admin pass roleCanAccess for business, but the claim seat is marketplace-bound.
    const structured = resourceScopeTuplesFor({
      roles: ['ops_admin'],
      assignments: [seat({ role: 'ops_admin', productScope: 'marketplace', countries: ['EG'], source: 'claim' })],
      family: 'providers', roleCanAccess: (r) => r === 'ops_admin', env,
    });
    expect(providerScopeWhere(structured)).toEqual({ OR: [] });
  });

  it('FINAL-GAP-03: legacy-synthesized seats stay product-unbound (assignmentCoversProduct wildcard)', () => {
    const legacy = resourceScopeTuplesFor({
      roles: ['ops_admin'],
      assignments: [seat({ role: 'ops_admin', productScope: 'marketplace', countries: ['EG'], source: 'legacy' })],
      family: 'providers', roleCanAccess: (r) => r === 'ops_admin', env,
    });
    expect(providerScopeWhere(legacy)).toEqual({ OR: [{ market: { in: ['EG'] } }] });
  });

  it('FINAL-GAP-03: one seat must cover role workspace + family product + country (+ tenant); omit market only narrows', () => {
    const seats = [
      seat({ role: 'ops_admin', productScope: 'marketplace', countries: ['EG'], source: 'claim' }),
      seat({ role: 'kiorly_support', productScope: 'business', countries: ['SA'], tenants: ['tn_b'], source: 'claim' }),
    ];
    const all = resourceScopeTuplesFor({
      roles: ['ops_admin', 'kiorly_support'],
      assignments: seats,
      family: 'providers',
      roleCanAccess: business,
      env,
    });
    // Marketplace ops_admin seat dropped; only the business support seat remains (SA × tn_b).
    expect(providerScopeWhere(all)).toEqual({ OR: [{ market: { in: ['SA'] }, tenantId: { in: ['tn_b'] } }] });
    const eg = resourceScopeTuplesFor({
      roles: ['ops_admin', 'kiorly_support'],
      assignments: seats,
      family: 'providers',
      roleCanAccess: business,
      requestedMarket: 'EG',
      env,
    });
    // Requesting EG does not fall back to the marketplace seat or broaden to all markets.
    expect(providerScopeWhere(eg)).toEqual({ OR: [] });
  });
});
