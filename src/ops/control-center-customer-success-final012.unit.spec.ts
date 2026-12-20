/**
 * FINAL-012: Customer Success assignment-tuple isolation (no ownershipIdsFromAssignments unions).
 * Two seats must never synthesize a third via market × org × tenant Cartesian product.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from '@jest/globals';
import type { AuthRoleAssignment } from '../common/auth';
import {
  assertCsOrgInScope,
  csAssigneeOrgInScope,
  csOrgRowInScope,
  csScopeFor,
  CS_PRODUCT,
} from './control-center-customer-success-scope';

const env = { CONTROL_CENTER_MARKETS: 'EG,SA,AE' };

const seat = (
  countries: string[],
  extra: Partial<AuthRoleAssignment> = {},
): AuthRoleAssignment => ({
  role: 'kiorly_support',
  productScope: 'business',
  countries,
  verticals: ['*'],
  status: 'ACTIVE',
  ...extra,
});

describe('FINAL-012 customer success assignment-tuple isolation', () => {
  it('service source uses csScopeFor and does not import ownership-id unions', () => {
    const src = readFileSync(join(__dirname, 'control-center-customer-success.service.ts'), 'utf8');
    expect(src).not.toMatch(/import\s*\{[^}]*\bownershipIdsFromAssignments\b[^}]*\}/);
    expect(src).toMatch(/\bcsScopeFor\b/);
    expect(src).toMatch(/\bcsOrgRowInScope\b/);
  });

  it('OrgA+TenantA and OrgB+TenantB seats never authorize OrgA+TenantB or OrgB+TenantA', () => {
    const scope = csScopeFor(
      {
        roles: ['kiorly_support'],
        assignments: [
          seat(['EG'], { organizations: ['org_a'], tenants: ['tn_a'] }),
          seat(['EG'], { organizations: ['org_b'], tenants: ['tn_b'] }),
        ],
      },
      env,
    );
    expect(scope.source).toBe('assignments');
    expect(scope.tuples).toHaveLength(2);

    expect(csOrgRowInScope(scope, { orgRef: 'tn_a', market: 'EG', canonicalOrgId: 'org_a' })).toBe(true);
    expect(csOrgRowInScope(scope, { orgRef: 'tn_b', market: 'EG', canonicalOrgId: 'org_b' })).toBe(true);

    // Cartesian mixes that ownership-id unions would allow:
    expect(csOrgRowInScope(scope, { orgRef: 'tn_b', market: 'EG', canonicalOrgId: 'org_a' })).toBe(false);
    expect(csOrgRowInScope(scope, { orgRef: 'tn_a', market: 'EG', canonicalOrgId: 'org_b' })).toBe(false);
  });

  it('market × org seats do not cross-multiply (EG×org_b / SA×org_a denied)', () => {
    const scope = csScopeFor(
      {
        roles: ['kiorly_support'],
        assignments: [
          seat(['EG'], { organizations: ['org_a'] }),
          seat(['SA'], { organizations: ['org_b'] }),
        ],
      },
      env,
    );
    expect(assertCsOrgInScope(scope, {
      productScope: CS_PRODUCT, market: 'EG', organizationId: 'org_a', tenantId: 'tn_a',
    })).toBe(true);
    expect(assertCsOrgInScope(scope, {
      productScope: CS_PRODUCT, market: 'SA', organizationId: 'org_b', tenantId: 'tn_b',
    })).toBe(true);
    expect(assertCsOrgInScope(scope, {
      productScope: CS_PRODUCT, market: 'EG', organizationId: 'org_b', tenantId: 'tn_b',
    })).toBe(false);
    expect(assertCsOrgInScope(scope, {
      productScope: CS_PRODUCT, market: 'SA', organizationId: 'org_a', tenantId: 'tn_a',
    })).toBe(false);
  });

  it('a wildcard on one seat does not lift the other seat’s restriction', () => {
    const scope = csScopeFor(
      {
        roles: ['kiorly_support'],
        assignments: [
          seat(['EG'], { organizations: ['*'] }),
          seat(['SA'], { organizations: ['org_b'] }),
        ],
      },
      env,
    );
    expect(csOrgRowInScope(scope, { orgRef: 'tn_any', market: 'EG', canonicalOrgId: 'org_a' })).toBe(true);
    expect(csOrgRowInScope(scope, { orgRef: 'tn_b', market: 'SA', canonicalOrgId: 'org_b' })).toBe(true);
    expect(csOrgRowInScope(scope, { orgRef: 'tn_a', market: 'SA', canonicalOrgId: 'org_a' })).toBe(false);
  });

  it('org-restricted seats fail closed when the CS org has no canonical mapping', () => {
    const scope = csScopeFor(
      {
        roles: ['kiorly_support'],
        assignments: [seat(['EG'], { organizations: ['org_a'] })],
      },
      env,
    );
    expect(csOrgRowInScope(scope, { orgRef: 'tn_a', market: 'EG', canonicalOrgId: null })).toBe(false);
    expect(csOrgRowInScope(scope, { orgRef: 'tn_a', market: 'EG', canonicalOrgId: 'org_a' })).toBe(true);
  });

  it('R11-19: assignee vertical / tenant restrictions fail closed on the organisation row', () => {
    const dental = csScopeFor(
      { roles: ['kiorly_support'], assignments: [seat(['EG'], { verticals: ['dental'], tenants: ['tn_a'] })] },
      env,
    );
    expect(csAssigneeOrgInScope(dental, { orgRef: 'tn_a', market: 'EG', product: 'DENTAL' })).toBe(true);
    expect(csAssigneeOrgInScope(dental, { orgRef: 'tn_a', market: 'EG', product: 'LAB' })).toBe(false);
    expect(csAssigneeOrgInScope(dental, { orgRef: 'tn_b', market: 'EG', product: 'DENTAL' })).toBe(false);
  });
});
