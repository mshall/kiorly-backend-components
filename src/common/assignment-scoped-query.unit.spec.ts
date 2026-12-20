import { describe, expect, it } from '@jest/globals';
import type { AuthRoleAssignment } from './auth';
import {
  buildScopeTuples,
  isAssignmentEffective,
  matchScopeTuple,
  narrowScopeTuples,
  ownershipList,
  scopeDimensionUnion,
  scopeTuplesWhere,
  tupleEnforceable,
  tupleMatchesRow,
  tupleWhere,
  type ScopeFieldMap,
  type ScopeTuple,
} from './assignment-scoped-query';

const FIELDS: ScopeFieldMap = { product: 'productScope', country: 'market', organization: 'organizationId', tenant: 'tenantId' };
const seat = (o: Partial<AuthRoleAssignment> & { role: string }): AuthRoleAssignment => ({ productScope: '*', countries: ['EG'], verticals: ['*'], status: 'ACTIVE', ...o });
const build = (assignments: AuthRoleAssignment[], heldRoles?: string[]) =>
  buildScopeTuples(assignments, {
    heldRoles,
    products: (a) => (a.productScope && a.productScope !== '*' ? [a.productScope] : null),
    countries: (a) => (a.countries?.includes('*') ? null : [...(a.countries ?? [])]),
  });

describe('CC-SUP-002 assignment-preserving scoped query builder', () => {
  // Founder example: marketplace × EG × org_a and business × SA × tenant tn_b. A naive set union would allow every mix.
  const tuples = build([
    seat({ role: 'support', productScope: 'marketplace', countries: ['EG'], organizations: ['org_a'] }),
    seat({ role: 'kiorly_support', productScope: 'business', countries: ['SA'], tenants: ['tn_b'] }),
  ]);

  it('emits an OR of complete tuples, never independent { in } lists per dimension', () => {
    expect(scopeTuplesWhere(tuples, FIELDS)).toEqual({
      OR: [
        { productScope: { in: ['marketplace'] }, market: { in: ['EG'] }, organizationId: { in: ['org_a'] } },
        { productScope: { in: ['business'] }, market: { in: ['SA'] }, tenantId: { in: ['tn_b'] } },
      ],
    });
  });

  it('rejects every Cartesian mix of the two seats (CC-SUP-SEC-006..008)', () => {
    const allowed = (row: Record<string, unknown>) => matchScopeTuple(tuples, FIELDS, row) !== null;
    expect(allowed({ productScope: 'marketplace', market: 'EG', organizationId: 'org_a' })).toBe(true);
    expect(allowed({ productScope: 'business', market: 'SA', tenantId: 'tn_b' })).toBe(true);
    // product of seat 1 × country of seat 2
    expect(allowed({ productScope: 'marketplace', market: 'SA', organizationId: 'org_a' })).toBe(false);
    // product of seat 2 × country of seat 1
    expect(allowed({ productScope: 'business', market: 'EG', tenantId: 'tn_b' })).toBe(false);
    // org of seat 1 on seat 2's product/country: seat 2 has no org restriction but its tenant restriction still applies
    expect(allowed({ productScope: 'business', market: 'SA', organizationId: 'org_a' })).toBe(false);
    // tenant of seat 2 on seat 1's product/country: seat 1's org restriction still applies
    expect(allowed({ productScope: 'marketplace', market: 'EG', tenantId: 'tn_b' })).toBe(false);
  });

  it('a wildcard on one seat never lifts another seat restriction', () => {
    const t = build([
      seat({ role: 'support', productScope: 'marketplace', countries: ['EG'], organizations: ['*'], tenants: ['tn_a'] }),
      seat({ role: 'kiorly_support', productScope: 'business', countries: ['EG'], organizations: ['org_b'] }),
    ]);
    expect(t.map((x) => [x.organization, x.tenant])).toEqual([[null, ['tn_a']], [['org_b'], null]]);
    // business × org_c would be allowed if seat 1's org wildcard leaked into seat 2.
    expect(matchScopeTuple(t, FIELDS, { productScope: 'business', market: 'EG', organizationId: 'org_c' })).toBeNull();
    // marketplace × tn_z would be allowed if seat 2's unrestricted tenants leaked into seat 1.
    expect(matchScopeTuple(t, FIELDS, { productScope: 'marketplace', market: 'EG', tenantId: 'tn_z' })).toBeNull();
    expect(matchScopeTuple(t, FIELDS, { productScope: 'business', market: 'EG', organizationId: 'org_b', tenantId: 'tn_any' })?.role).toBe('kiorly_support');
  });

  it('a restricted dimension needs the row value present (unowned rows are outside org/tenant seats — CC-SUP-SEC-014)', () => {
    const [orgSeat] = build([seat({ role: 'support', productScope: 'marketplace', organizations: ['org_a'] })]);
    expect(tupleMatchesRow(orgSeat!, FIELDS, { productScope: 'marketplace', market: 'EG', organizationId: null })).toBe(false);
    expect(tupleMatchesRow(orgSeat!, FIELDS, { productScope: 'marketplace', market: 'EG' })).toBe(false);
  });

  it('fails closed: no tuples, empty allow-lists, or a restriction the model cannot carry', () => {
    expect(scopeTuplesWhere([], FIELDS)).toEqual({ OR: [] });
    const empty: ScopeTuple = { role: 'x', product: [], country: null, organization: null, tenant: null, source: 'assignment' };
    expect(tupleWhere(empty, FIELDS)).toBeNull();
    const orgOnly: ScopeTuple = { role: 'x', product: null, country: ['EG'], organization: ['org_a'], tenant: null, source: 'assignment' };
    expect(tupleEnforceable(orgOnly, { country: 'market', tenant: 'tenantId' })).toBe(false);
    expect(scopeTuplesWhere([orgOnly], { country: 'market', tenant: 'tenantId' })).toEqual({ OR: [] });
    expect(tupleMatchesRow(orgOnly, { country: 'market' }, { market: 'EG', organizationId: 'org_a' })).toBe(false);
  });

  it('drops inactive / expired seats and seats whose role is no longer held', () => {
    const past = new Date(Date.now() - 86_400_000).toISOString();
    expect(isAssignmentEffective({ status: 'SUSPENDED' })).toBe(false);
    expect(isAssignmentEffective({ effectiveUntil: past })).toBe(false);
    const t = build([
      seat({ role: 'support', productScope: 'marketplace', status: 'REVOKED' }),
      seat({ role: 'support', productScope: 'marketplace', effectiveUntil: past }),
      seat({ role: 'ops_admin', productScope: 'marketplace' }),
    ], ['support']);
    expect(t).toEqual([]);
  });

  it('normalizes ownership wildcards and dedupes identical tuples', () => {
    expect(ownershipList(undefined, 'organization')).toBeNull();
    expect(ownershipList(['*', 'org_a'], 'organization')).toBeNull();
    expect(ownershipList([' org_a ', 'org_a'], 'organization')).toEqual(['org_a']);
    const dup = build([seat({ role: 'support', productScope: 'marketplace' }), seat({ role: 'ops_admin', productScope: 'marketplace' })]);
    expect(scopeTuplesWhere(dup, FIELDS).OR).toHaveLength(1);
  });

  it('narrowing only shrinks and drops tuples that do not allow the value', () => {
    const narrowed = narrowScopeTuples(tuples, 'country', 'sa');
    expect(narrowed).toHaveLength(1);
    expect(narrowed[0]).toMatchObject({ role: 'kiorly_support', country: ['SA'] });
    expect(narrowScopeTuples(tuples, 'country', 'AE')).toEqual([]);
    const wild: ScopeTuple = { role: 'x', product: null, country: null, organization: null, tenant: null, source: 'assignment' };
    expect(narrowScopeTuples([wild], 'product', 'business')[0]!.product).toEqual(['business']);
  });

  it('dimension unions are display-only (null when some tuple is unrestricted)', () => {
    expect(scopeDimensionUnion(tuples, 'country')).toEqual(['EG', 'SA']);
    expect(scopeDimensionUnion(tuples, 'organization')).toBeNull();
  });

  it('SEC-01: vertical (and extended) restrictions project onto tuples; unmapped fields fail closed', () => {
    const t = build([
      seat({ role: 'support', productScope: 'marketplace', countries: ['EG'], verticals: ['pharmacy'], branches: ['br_1'] }),
      seat({ role: 'ops_admin', productScope: 'marketplace', countries: ['EG'], verticals: ['*'] }),
    ]);
    expect(t[0]!.vertical).toEqual(['pharmacy']);
    expect(t[0]!.branch).toEqual(['br_1']);
    expect(t[1]!.vertical).toBeNull();
    // Ticket field map cannot carry vertical/branch ⇒ restricted seat contributes no rows (no silent drop).
    expect(scopeTuplesWhere([t[0]!], FIELDS)).toEqual({ OR: [] });
    expect(tupleEnforceable(t[0]!, FIELDS)).toBe(false);
    // Unrestricted extended dims still work on the legacy four-column map.
    expect(tupleEnforceable(t[1]!, FIELDS)).toBe(true);
    expect(scopeTuplesWhere([t[1]!], FIELDS).OR).toEqual([
      { productScope: { in: ['marketplace'] }, market: { in: ['EG'] } },
    ]);
  });
});
