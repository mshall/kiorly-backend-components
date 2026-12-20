import { describe, expect, it } from '@jest/globals';
import {
  SCOPE_WILDCARD,
  allowedMarketsForAssignments,
  assignmentAllows,
  assignmentFromJitScope,
  assignmentsFromLegacyRoles,
  evaluateAssignmentAccess,
  marketsForProductVertical,
  parseRoleAssignmentClaims,
  resolveRoleAssignments,
  rolesInContext,
  unauthorizedCartesianMixes,
  type RoleAssignment,
} from './scoped-role-assignments';

/** Founder §7.2 example — two independently scoped seats. */
const FOUNDER_EXAMPLE: RoleAssignment[] = [
  {
    id: 'A',
    role: 'ops_admin',
    productScope: 'marketplace',
    countries: ['EG'],
    verticals: ['pharmacy'],
    status: 'ACTIVE',
  },
  {
    id: 'B',
    role: 'kiorly_finance',
    productScope: 'business',
    countries: ['AE'],
    verticals: ['clinic'],
    status: 'ACTIVE',
  },
];

describe('scoped role assignments (P0 §7.1–7.2)', () => {
  it('allows only the atomic assignment tuples from the founder example', () => {
    expect(assignmentAllows(FOUNDER_EXAMPLE, {
      role: 'ops_admin', product: 'marketplace', country: 'EG', vertical: 'pharmacy',
    })).toBe(true);
    expect(assignmentAllows(FOUNDER_EXAMPLE, {
      role: 'kiorly_finance', product: 'business', country: 'AE', vertical: 'clinic',
    })).toBe(true);
  });

  it('denies unauthorized Cartesian mixes (Marketplace Finance EG, Business Ops AE, …)', () => {
    const denied: Array<{ label: string; ctx: Parameters<typeof assignmentAllows>[1] }> = [
      { label: 'Marketplace Finance EG', ctx: { role: 'kiorly_finance', product: 'marketplace', country: 'EG', vertical: 'pharmacy' } },
      { label: 'Business Operations AE', ctx: { role: 'ops_admin', product: 'business', country: 'AE', vertical: 'clinic' } },
      { label: 'Marketplace Operations AE', ctx: { role: 'ops_admin', product: 'marketplace', country: 'AE', vertical: 'pharmacy' } },
      { label: 'Business Finance EG', ctx: { role: 'kiorly_finance', product: 'business', country: 'EG', vertical: 'clinic' } },
      { label: 'Pharmacy access in AE', ctx: { product: 'marketplace', country: 'AE', vertical: 'pharmacy' } },
      { label: 'Clinic access in EG', ctx: { product: 'business', country: 'EG', vertical: 'clinic' } },
    ];
    for (const d of denied) {
      const r = evaluateAssignmentAccess(FOUNDER_EXAMPLE, d.ctx);
      expect({ label: d.label, allowed: r.allowed, reason: r.reason }).toEqual({
        label: d.label,
        allowed: false,
        reason: 'NO_MATCHING_ASSIGNMENT',
      });
    }
  });

  it('marketsForProductVertical never cross-multiplies countries across products', () => {
    expect(marketsForProductVertical(FOUNDER_EXAMPLE, 'marketplace', 'pharmacy')).toEqual(['EG']);
    expect(marketsForProductVertical(FOUNDER_EXAMPLE, 'business', 'clinic')).toEqual(['AE']);
    expect(marketsForProductVertical(FOUNDER_EXAMPLE, 'marketplace', 'clinic')).toEqual([]);
    expect(marketsForProductVertical(FOUNDER_EXAMPLE, 'business', 'pharmacy')).toEqual([]);
    // Without vertical filter, still product-bound:
    expect(marketsForProductVertical(FOUNDER_EXAMPLE, 'marketplace')).toEqual(['EG']);
    expect(marketsForProductVertical(FOUNDER_EXAMPLE, 'business')).toEqual(['AE']);
  });

  it('allowedMarketsForAssignments intersects deployment and stays product-bound', () => {
    const deployment = ['EG', 'SA', 'AE'];
    expect(allowedMarketsForAssignments(FOUNDER_EXAMPLE, {
      product: 'marketplace', vertical: 'pharmacy', deploymentMarkets: deployment,
    })).toEqual(['EG']);
    expect(allowedMarketsForAssignments(FOUNDER_EXAMPLE, {
      product: 'business', vertical: 'clinic', deploymentMarkets: deployment,
    })).toEqual(['AE']);
    expect(allowedMarketsForAssignments(FOUNDER_EXAMPLE, {
      product: 'marketplace', vertical: 'clinic', deploymentMarkets: deployment,
    })).toEqual([]);
    expect(allowedMarketsForAssignments(FOUNDER_EXAMPLE, { deploymentMarkets: deployment }).sort()).toEqual(['AE', 'EG']);
  });

  it('rolesInContext returns only roles that hold that product×country×vertical together', () => {
    expect(rolesInContext(FOUNDER_EXAMPLE, { product: 'marketplace', country: 'EG', vertical: 'pharmacy' })).toEqual(['ops_admin']);
    expect(rolesInContext(FOUNDER_EXAMPLE, { product: 'business', country: 'AE', vertical: 'clinic' })).toEqual(['kiorly_finance']);
    expect(rolesInContext(FOUNDER_EXAMPLE, { product: 'marketplace', country: 'AE', vertical: 'pharmacy' })).toEqual([]);
    expect(rolesInContext(FOUNDER_EXAMPLE, { product: 'business', country: 'EG', vertical: 'clinic' })).toEqual([]);
  });

  it('unauthorizedCartesianMixes lists every cross-product the evaluator rejects', () => {
    const mixes = unauthorizedCartesianMixes(FOUNDER_EXAMPLE);
    const labels = mixes.map((m) => m.label);
    expect(labels).toEqual(expect.arrayContaining([
      'ops_admin @ marketplace/AE/pharmacy',
      'ops_admin @ business/AE/clinic',
      'kiorly_finance @ marketplace/EG/pharmacy',
      'kiorly_finance @ business/EG/clinic',
    ]));
    // The two legitimate tuples must not appear as "unauthorized".
    expect(labels).not.toContain('ops_admin @ marketplace/EG/pharmacy');
    expect(labels).not.toContain('kiorly_finance @ business/AE/clinic');
  });

  it('parses kx_role_assignments claim without falling back to flat role Cartesian expansion', () => {
    const parsed = parseRoleAssignmentClaims([
      { role: 'ops_admin', product: 'marketplace', country: 'EG', vertical: 'pharmacy' },
      { role: 'kiorly_finance', productScope: 'business', market: 'AE', verticals: ['clinic'] },
    ]);
    expect(parsed).toHaveLength(2);
    expect(assignmentAllows(parsed!, {
      role: 'ops_admin', product: 'marketplace', country: 'AE', vertical: 'pharmacy',
    })).toBe(false);
  });

  it('resolveRoleAssignments prefers structured claim over flat kx_roles', () => {
    const resolved = resolveRoleAssignments({
      kxRoles: ['ops_admin', 'kiorly_finance'], // would be EG/* each if used alone
      kxRoleAssignments: [
        { role: 'ops_admin', product: 'marketplace', countries: ['EG'], vertical: 'pharmacy' },
      ],
    });
    expect(resolved).toHaveLength(1);
    expect(marketsForProductVertical(resolved, 'marketplace', 'pharmacy')).toEqual(['EG']);
    // Flat finance role must not leak AE or EG business finance:
    expect(assignmentAllows(resolved, {
      role: 'kiorly_finance', product: 'business', country: 'EG', vertical: 'clinic',
    })).toBe(false);
  });

  it('legacy flat kx_roles synthesize EG + wildcard vertical per role (no new countries)', () => {
    const legacy = assignmentsFromLegacyRoles(['ops_admin', 'platform_owner'], {
      deploymentMarkets: ['EG', 'SA', 'AE'],
    });
    expect(legacy.find((a) => a.role === 'ops_admin')?.countries).toEqual(['EG']);
    expect(legacy.find((a) => a.role === 'ops_admin')?.verticals).toEqual([SCOPE_WILDCARD]);
    expect(legacy.find((a) => a.role === 'platform_owner')?.countries).toEqual(['EG', 'SA', 'AE']);
  });

  it('maps JIT scopes (#139) into atomic assignments', () => {
    const jit = assignmentFromJitScope({
      role: 'ops_admin',
      product: 'marketplace',
      market: 'EG',
      vertical: 'pharmacy',
      orgId: 'org_1',
    });
    expect(assignmentAllows([jit], {
      role: 'ops_admin', product: 'marketplace', country: 'EG', vertical: 'pharmacy', organization: 'org_1',
    })).toBe(true);
    expect(assignmentAllows([jit], {
      role: 'ops_admin', product: 'marketplace', country: 'AE', vertical: 'pharmacy',
    })).toBe(false);
  });

  it('respects effective window and inactive status', () => {
    const future: RoleAssignment = {
      ...FOUNDER_EXAMPLE[0]!,
      effectiveFrom: '2099-01-01T00:00:00.000Z',
    };
    const suspended: RoleAssignment = { ...FOUNDER_EXAMPLE[0]!, status: 'SUSPENDED' };
    expect(assignmentAllows([future], {
      role: 'ops_admin', product: 'marketplace', country: 'EG', vertical: 'pharmacy',
    })).toBe(false);
    expect(assignmentAllows([suspended], {
      role: 'ops_admin', product: 'marketplace', country: 'EG', vertical: 'pharmacy',
    })).toBe(false);
  });

  it('SEC-01: vertical-restricted seats deny when the client omits vertical', () => {
    expect(evaluateAssignmentAccess(FOUNDER_EXAMPLE, {
      role: 'ops_admin', product: 'marketplace', country: 'EG',
    })).toMatchObject({ allowed: false, reason: 'VERTICAL_REQUIRED' });
    // Explicit vertical still matches the atomic seat.
    expect(assignmentAllows(FOUNDER_EXAMPLE, {
      role: 'ops_admin', product: 'marketplace', country: 'EG', vertical: 'pharmacy',
    })).toBe(true);
    // Opt-out for coarse probes that intentionally ignore vertical.
    expect(assignmentAllows(FOUNDER_EXAMPLE, {
      role: 'ops_admin', product: 'marketplace', country: 'EG', enforceVerticalRestriction: false,
    })).toBe(true);
  });

  it('SEC-01: legalEntity / facility / branch / resourceType stay on the same atomic seat', () => {
    const seats: RoleAssignment[] = [
      {
        role: 'ops_admin',
        productScope: 'marketplace',
        countries: ['EG'],
        verticals: ['pharmacy'],
        legalEntities: ['le_eg'],
        facilities: ['fac_a'],
        branches: ['br_1'],
        resourceTypes: ['booking'],
        status: 'ACTIVE',
        source: 'claim',
      },
      {
        role: 'kiorly_finance',
        productScope: 'business',
        countries: ['AE'],
        verticals: ['clinic'],
        legalEntities: ['le_ae'],
        facilities: ['fac_b'],
        branches: ['br_2'],
        resourceTypes: ['invoice'],
        status: 'ACTIVE',
        source: 'claim',
      },
    ];
    expect(assignmentAllows(seats, {
      role: 'ops_admin', product: 'marketplace', country: 'EG', vertical: 'pharmacy',
      legalEntity: 'le_eg', facility: 'fac_a', branch: 'br_1', resourceType: 'booking',
    })).toBe(true);
    // Cross-seat facility / legalEntity mixes fail (no Cartesian).
    expect(assignmentAllows(seats, {
      role: 'ops_admin', product: 'marketplace', country: 'EG', vertical: 'pharmacy',
      legalEntity: 'le_ae', facility: 'fac_a',
    })).toBe(false);
    expect(assignmentAllows(seats, {
      role: 'ops_admin', product: 'marketplace', country: 'EG', vertical: 'pharmacy',
      facility: 'fac_b',
    })).toBe(false);
  });
});
