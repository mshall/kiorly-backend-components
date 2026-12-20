import { describe, expect, it } from '@jest/globals';
import type { AuthRoleAssignment } from './auth';
import {
  ALL_ABAC_DIMENSIONS,
  DIMENSION_PLANE,
  OBLIGATION_DIMENSIONS,
  QUERY_SCOPE_DIMENSIONS,
  assertDimensionCatalogIntegrity,
  assertNoSilentRestrictionDrop,
  evaluateAbacAccess,
  obligationsFromAssignment,
  unauthorizedExtendedCartesianMixes,
  unenforceableRestrictedDimensions,
} from './abac-dimensions';
import {
  META_EVAL_DIMENSIONS,
  buildScopeTuples,
  scopeTuplesWhere,
  type ScopeFieldMap,
} from './assignment-scoped-query';

const seat = (o: Partial<AuthRoleAssignment> & { role: string }): AuthRoleAssignment => ({
  productScope: 'marketplace',
  countries: ['EG'],
  verticals: ['*'],
  status: 'ACTIVE',
  source: 'claim',
  ...o,
});

describe('SEC-01 ABAC dimension catalog', () => {
  it('partitions query / obligation / meta without gaps or duplicates', () => {
    expect(() => assertDimensionCatalogIntegrity()).not.toThrow();
    expect(ALL_ABAC_DIMENSIONS).toEqual([
      ...QUERY_SCOPE_DIMENSIONS,
      ...OBLIGATION_DIMENSIONS,
      ...META_EVAL_DIMENSIONS,
    ]);
    expect(QUERY_SCOPE_DIMENSIONS).toEqual([
      'product', 'country', 'organization', 'tenant',
      'vertical', 'legalEntity', 'facility', 'branch', 'resourceType', 'resourceId',
    ]);
    expect(OBLIGATION_DIMENSIONS).toEqual([
      'dataClassification', 'sessionAssurance', 'approvalRequired',
    ]);
    expect(META_EVAL_DIMENSIONS).toEqual(['effectivity']);
    for (const dim of ALL_ABAC_DIMENSIONS) {
      expect(DIMENSION_PLANE[dim]).toBeTruthy();
    }
  });

  it('fitness: restricted dimensions without a field map entry are unenforceable (no silent drop)', () => {
    const [t] = buildScopeTuples([
      seat({ role: 'support', verticals: ['pharmacy'], legalEntities: ['le_eg'], facilities: ['fac_1'] }),
    ], {
      products: () => ['marketplace'],
      countries: () => ['EG'],
    });
    expect(t!.vertical).toEqual(['pharmacy']);
    expect(t!.legalEntity).toEqual(['le_eg']);
    expect(t!.facility).toEqual(['fac_1']);

    const ticketFields: ScopeFieldMap = {
      product: 'productScope', country: 'market', organization: 'organizationId', tenant: 'tenantId',
    };
    expect(unenforceableRestrictedDimensions(t!, ticketFields).sort()).toEqual([
      'facility', 'legalEntity', 'vertical',
    ]);
    expect(() => assertNoSilentRestrictionDrop(t!, ticketFields)).toThrow(/silent restriction drop/);

    // Full map can enforce every restriction on the tuple.
    const full: ScopeFieldMap = {
      ...ticketFields,
      vertical: 'vertical',
      legalEntity: 'legalEntityId',
      facility: 'facilityId',
    };
    expect(unenforceableRestrictedDimensions(t!, full)).toEqual([]);
    expect(() => assertNoSilentRestrictionDrop(t!, full)).not.toThrow();
    expect(scopeTuplesWhere([t!], full).OR[0]).toEqual({
      productScope: { in: ['marketplace'] },
      market: { in: ['EG'] },
      vertical: { in: ['pharmacy'] },
      legalEntityId: { in: ['le_eg'] },
      facilityId: { in: ['fac_1'] },
    });
  });
});

describe('SEC-01 action auth vs query vs obligations', () => {
  const founder: AuthRoleAssignment[] = [
    seat({
      role: 'ops_admin',
      productScope: 'marketplace',
      countries: ['EG'],
      verticals: ['pharmacy'],
      legalEntities: ['le_eg'],
      facilities: ['fac_a'],
    }),
    seat({
      role: 'kiorly_finance',
      productScope: 'business',
      countries: ['AE'],
      verticals: ['clinic'],
      legalEntities: ['le_ae'],
      facilities: ['fac_b'],
    }),
  ];

  it('one seat authorizes the whole operation; unauthorized Cartesian mixes fail', () => {
    expect(evaluateAbacAccess(founder, {
      product: 'marketplace', country: 'EG', vertical: 'pharmacy', legalEntity: 'le_eg', facility: 'fac_a',
    }).allowed).toBe(true);
    expect(evaluateAbacAccess(founder, {
      product: 'business', country: 'AE', vertical: 'clinic', legalEntity: 'le_ae', facility: 'fac_b',
    }).allowed).toBe(true);

    // product of seat 1 × country of seat 2
    expect(evaluateAbacAccess(founder, {
      product: 'marketplace', country: 'AE', vertical: 'pharmacy', legalEntity: 'le_eg', facility: 'fac_a',
    }).allowed).toBe(false);
    // legalEntity of seat 1 on seat 2's product/country/vertical
    expect(evaluateAbacAccess(founder, {
      product: 'business', country: 'AE', vertical: 'clinic', legalEntity: 'le_eg', facility: 'fac_b',
    }).allowed).toBe(false);
    // facility of seat 2 on seat 1
    expect(evaluateAbacAccess(founder, {
      product: 'marketplace', country: 'EG', vertical: 'pharmacy', legalEntity: 'le_eg', facility: 'fac_b',
    }).allowed).toBe(false);

    const mixes = unauthorizedExtendedCartesianMixes(founder);
    expect(mixes.length).toBeGreaterThan(0);
    expect(mixes.some((m) => m.label.startsWith('marketplace/AE/'))).toBe(true);
    expect(mixes.some((m) => m.label === 'marketplace/EG/pharmacy/le_eg/fac_a')).toBe(false);
  });

  it('vertical restriction is enforced when the client omits vertical', () => {
    const omit = evaluateAbacAccess(founder, { product: 'marketplace', country: 'EG' });
    expect(omit.allowed).toBe(false);
    expect(omit.reason).toBe('VERTICAL_REQUIRED');

    // Wildcard vertical seat still authorizes when vertical is omitted.
    const wild = [seat({ role: 'support', productScope: 'marketplace', countries: ['EG'], verticals: ['*'] })];
    expect(evaluateAbacAccess(wild, { product: 'marketplace', country: 'EG' }).allowed).toBe(true);
  });

  it('separates session obligations from action authorization', () => {
    const gated = seat({
      role: 'ops_admin',
      productScope: 'marketplace',
      countries: ['EG'],
      verticals: ['pharmacy'],
      sessionAssurance: 'mfa',
      approvalRequired: true,
      dataClassifications: ['OPERATIONAL', 'FINANCIAL'],
    });
    expect(obligationsFromAssignment(gated).map((o) => o.kind).sort()).toEqual([
      'approvalRequired', 'dataClassification', 'sessionAssurance',
    ]);

    const denied = evaluateAbacAccess([gated], {
      product: 'marketplace', country: 'EG', vertical: 'pharmacy',
    });
    expect(denied.allowed).toBe(false);
    expect(denied.reason).toBe('OBLIGATION_UNSATISFIED');
    expect(denied.obligations.length).toBeGreaterThan(0);

    const allowed = evaluateAbacAccess([gated], {
      product: 'marketplace',
      country: 'EG',
      vertical: 'pharmacy',
      sessionAssurance: 'mfa',
      approvalRef: 'apr_1',
      dataClassification: 'OPERATIONAL',
    });
    expect(allowed.allowed).toBe(true);
    expect(allowed.obligations.map((o) => o.kind)).toEqual(expect.arrayContaining([
      'sessionAssurance', 'approvalRequired', 'dataClassification',
    ]));
  });

  it('query restrictions stay OR-of-complete-tuples (no Cartesian filter)', () => {
    const tuples = buildScopeTuples(founder, {
      products: (a) => (a.productScope === '*' ? null : [String(a.productScope)]),
      countries: (a) => [...a.countries],
    });
    const fields: ScopeFieldMap = {
      product: 'productScope',
      country: 'market',
      vertical: 'vertical',
      legalEntity: 'legalEntityId',
      facility: 'facilityId',
    };
    expect(scopeTuplesWhere(tuples, fields)).toEqual({
      OR: [
        {
          productScope: { in: ['marketplace'] },
          market: { in: ['EG'] },
          vertical: { in: ['pharmacy'] },
          legalEntityId: { in: ['le_eg'] },
          facilityId: { in: ['fac_a'] },
        },
        {
          productScope: { in: ['business'] },
          market: { in: ['AE'] },
          vertical: { in: ['clinic'] },
          legalEntityId: { in: ['le_ae'] },
          facilityId: { in: ['fac_b'] },
        },
      ],
    });
  });
});
