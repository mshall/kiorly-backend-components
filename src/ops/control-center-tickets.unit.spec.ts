import { describe, expect, it } from '@jest/globals';
import {
  resolveRoleAssignments,
  unauthorizedCartesianMixes,
} from '../auth/assignments-public';
import {
  assertTicketInScope,
  decideTicketAssignee,
  decideTicketCreateScope,
  narrowTicketScope,
  parseTicketProductScope,
  supportTicketFreeTextBlocked,
  supportTicketFreeTextWarnings,
  ticketProductScopesForRoles,
  ticketProductsForAssignment,
  ticketScopeFor,
  ticketScopeWhere,
} from './control-center-tickets';
import type { AuthRoleAssignment } from '../common/auth';

describe('Control Center support ticket isolation', () => {
  it('maps roles to product scopes without Cartesian expansion', () => {
    expect(ticketProductScopesForRoles(['platform_owner'])).toEqual(['marketplace', 'business', 'global']);
    expect(ticketProductScopesForRoles(['support', 'ops_admin'])).toEqual(['marketplace']);
    expect(ticketProductScopesForRoles(['marketplace_super_admin'])).toEqual(['marketplace']);
    expect(ticketProductScopesForRoles(['business_super_admin'])).toEqual(['business']);
    expect(ticketProductScopesForRoles(['kiorly_support'])).toEqual(['business']);
    expect(ticketProductScopesForRoles(['finance'])).toEqual(['global']);
  });

  it('fails closed for roles without a ticket scope', () => {
    expect(ticketProductScopesForRoles([])).toEqual([]);
    expect(ticketProductScopesForRoles(['patient'])).toEqual([]);
    expect(ticketScopeWhere(ticketScopeFor(['patient']))).toEqual({ OR: [] });
  });

  it('builds one tuple per legacy flat role (EG-only for non-owners)', () => {
    const env = { CONTROL_CENTER_MARKETS: 'EG,SA,AE' };
    const mx = ticketScopeFor(['support'], env);
    expect(mx.source).toBe('legacy-roles');
    expect(mx.markets).toEqual(['EG']);
    expect(mx.productScopes).toEqual(['marketplace']);
    expect(ticketScopeWhere(mx)).toEqual({ OR: [{ productScope: { in: ['marketplace'] }, market: { in: ['EG'] } }] });
    const owner = ticketScopeFor(['platform_owner'], env);
    expect(owner.markets).toEqual(['EG', 'SA', 'AE']);
  });

  it('R-06: synthetic kx_role_assignments deny SA; legacy flat token still EG-only', () => {
    const env = { CONTROL_CENTER_MARKETS: 'EG,SA,AE' };
    const claim = resolveRoleAssignments({
      kxRoles: ['support', 'platform_owner'],
      kxRoleAssignments: [{
        role: 'support', productScope: 'marketplace', countries: ['EG'], verticals: ['*'], status: 'ACTIVE',
      }],
      deploymentMarkets: ['EG', 'SA', 'AE'],
    });
    const scoped = ticketScopeFor(['support', 'platform_owner'], env, claim);
    expect(scoped.markets).toEqual(['EG']);
    expect(assertTicketInScope(scoped, { productScope: 'marketplace', market: 'SA' })).toBe(false);
    expect(assertTicketInScope(scoped, { productScope: 'marketplace', market: 'EG' })).toBe(true);

    // Legacy flat (no assignments arg) keeps today's EG pilot for department seats.
    const legacy = ticketScopeFor(['support'], env);
    expect(legacy.markets).toEqual(['EG']);
    expect(assertTicketInScope(legacy, { productScope: 'marketplace', market: 'SA' })).toBe(false);
  });

  it('R-06: assignments do not form a cross-product Cartesian market union for tickets', () => {
    const env = { CONTROL_CENTER_MARKETS: 'EG,SA,AE' };
    const assignments = resolveRoleAssignments({
      kxRoles: ['ops_admin', 'kiorly_finance'],
      kxRoleAssignments: [
        { role: 'ops_admin', product: 'marketplace', countries: ['EG'], vertical: 'pharmacy' },
        { role: 'kiorly_finance', productScope: 'business', countries: ['AE'], verticals: ['clinic'] },
      ],
      deploymentMarkets: ['EG', 'SA', 'AE'],
    });
    // ticketScopeFor uses the flat assignment-market union (no product filter) — still no SA invented.
    const scope = ticketScopeFor(['ops_admin', 'kiorly_finance'], env, assignments);
    expect(scope.markets.sort()).toEqual(['AE', 'EG']);
    expect(scope.markets).not.toContain('SA');
    expect(unauthorizedCartesianMixes(assignments).map((m) => m.label)).toEqual(expect.arrayContaining([
      'ops_admin @ marketplace/AE/pharmacy',
      'kiorly_finance @ business/EG/clinic',
    ]));
  });

  it('rejects out-of-scope rows and unauthorized productScope filters', () => {
    const scope = ticketScopeFor(['support']);
    expect(assertTicketInScope(scope, { productScope: 'marketplace', market: 'EG' })).toBe(true);
    expect(assertTicketInScope(scope, { productScope: 'business', market: 'EG' })).toBe(false);
    expect(assertTicketInScope(scope, { productScope: 'marketplace', market: 'SA' })).toBe(false);
    expect(parseTicketProductScope('business', scope.productScopes)).toBeNull();
    expect(parseTicketProductScope('marketplace', scope.productScopes)).toBe('marketplace');
  });

  it('emits free-text findings and hard-blocks sensitive paste (not PHI detection)', () => {
    const w = supportTicketFreeTextWarnings('Call +201012345678 about prescription', 'email me at a@b.com');
    expect(w.some((x) => /phone/i.test(x))).toBe(true);
    expect(w.some((x) => /email/i.test(x))).toBe(true);
    expect(w.some((x) => /clinical/i.test(x))).toBe(true);
    expect(supportTicketFreeTextBlocked('Call +201012345678 about prescription', 'email me at a@b.com')).toBe(true);
    expect(supportTicketFreeTextWarnings('Payment failed for booking', null)).toEqual([]);
    expect(supportTicketFreeTextBlocked('Payment failed for booking', null)).toBe(false);
  });

  it('hard-blocks Arabic-Indic phones, tatweel-split clinical Arabic, and grouped +20 (not NLP)', () => {
    expect(supportTicketFreeTextBlocked('اتصل على ٠١٠١٢٣٤٥٦٧٨', null)).toBe(true);
    expect(supportTicketFreeTextBlocked('تـشـخـيـص المريض', null)).toBe(true);
    expect(supportTicketFreeTextBlocked('Call +20 101 234 5678 about payment', null)).toBe(true);
    expect(supportTicketFreeTextBlocked('Booking 2026-12-13 10:30 failed', null)).toBe(false);
  });

  describe('CC-SUP-002 assignment tuples (org / tenant ownership)', () => {
    const env = { CONTROL_CENTER_MARKETS: 'EG,SA' };
    const orgSeat: AuthRoleAssignment = {
      role: 'support', productScope: 'marketplace', countries: ['EG'], verticals: ['*'], organizations: ['org_a'], status: 'ACTIVE',
    };
    const tenantSeat: AuthRoleAssignment = {
      role: 'kiorly_support', productScope: 'business', countries: ['SA'], verticals: ['*'], tenants: ['tn_b'], status: 'ACTIVE',
    };

    it('org-restricted seat: one tuple, unowned and foreign-org rows denied', () => {
      const scope = ticketScopeFor({ roles: ['support'], assignments: [orgSeat] }, env);
      expect(scope.source).toBe('assignments');
      expect(ticketScopeWhere(scope)).toEqual({
        OR: [{ productScope: { in: ['marketplace'] }, market: { in: ['EG'] }, organizationId: { in: ['org_a'] } }],
      });
      expect(assertTicketInScope(scope, { productScope: 'marketplace', market: 'EG', organizationId: 'org_a' })).toBe(true);
      expect(assertTicketInScope(scope, { productScope: 'marketplace', market: 'EG', organizationId: 'org_other' })).toBe(false);
      expect(assertTicketInScope(scope, { productScope: 'marketplace', market: 'EG', organizationId: null })).toBe(false);
    });

    it('two seats never cross-multiply product × market × org × tenant', () => {
      // Seats from one principal (mixed-family tokens are refused by the guard; the builder must still be tuple-safe).
      const scope = ticketScopeFor({ roles: ['support', 'kiorly_support'], assignments: [orgSeat, tenantSeat] }, env);
      expect(scope.productScopes).toEqual(['marketplace', 'business']);
      expect(scope.markets).toEqual(['EG', 'SA']);
      expect(ticketScopeWhere(scope).OR).toHaveLength(2);
      expect(assertTicketInScope(scope, { productScope: 'business', market: 'SA', tenantId: 'tn_b' })).toBe(true);
      expect(assertTicketInScope(scope, { productScope: 'business', market: 'EG', tenantId: 'tn_b' })).toBe(false);
      expect(assertTicketInScope(scope, { productScope: 'marketplace', market: 'SA', organizationId: 'org_a' })).toBe(false);
      expect(assertTicketInScope(scope, { productScope: 'business', market: 'SA', organizationId: 'org_a' })).toBe(false);
    });

    it('a wildcard org on one seat does not lift another seat org restriction', () => {
      const wildMx: AuthRoleAssignment = { role: 'ops_admin', productScope: 'marketplace', countries: ['EG'], verticals: ['*'], status: 'ACTIVE' };
      const bzOrg: AuthRoleAssignment = { role: 'kiorly_support', productScope: 'business', countries: ['EG'], verticals: ['*'], organizations: ['org_b'], status: 'ACTIVE' };
      const scope = ticketScopeFor({ roles: ['ops_admin', 'kiorly_support'], assignments: [wildMx, bzOrg] }, env);
      expect(assertTicketInScope(scope, { productScope: 'marketplace', market: 'EG', organizationId: 'org_any' })).toBe(true);
      expect(assertTicketInScope(scope, { productScope: 'business', market: 'EG', organizationId: 'org_any' })).toBe(false);
      expect(assertTicketInScope(scope, { productScope: 'business', market: 'EG', organizationId: 'org_b' })).toBe(true);
    });

    it('seat product narrows the role scopes; seats for roles not held are ignored', () => {
      expect(ticketProductsForAssignment({ role: 'platform_owner', productScope: 'business', countries: ['EG'], verticals: ['*'] })).toEqual(['business']);
      expect(ticketProductsForAssignment({ role: 'platform_owner', productScope: 'global', countries: ['EG'], verticals: ['*'] })).toEqual(['marketplace', 'business', 'global']);
      expect(ticketProductsForAssignment({ role: 'support', productScope: 'business', countries: ['EG'], verticals: ['*'] })).toEqual([]);
      const ghost = ticketScopeFor({ roles: ['support'], assignments: [{ ...orgSeat, role: 'platform_owner', organizations: undefined }] }, env);
      expect(ghost.tuples).toEqual([]);
      expect(ticketScopeWhere(ghost)).toEqual({ OR: [] });
    });

    it('productScope filter narrows tuples only', () => {
      const scope = ticketScopeFor({ roles: ['support', 'kiorly_support'], assignments: [orgSeat, tenantSeat] }, env);
      const bz = narrowTicketScope(scope, 'business');
      expect(bz.tuples.map((t) => t.role)).toEqual(['kiorly_support']);
      expect(bz.markets).toEqual(['SA']);
    });
  });

  describe('CC-SUP-005 create + assignee decisions', () => {
    const env = { CONTROL_CENTER_MARKETS: 'EG,SA' };
    const orgSeat: AuthRoleAssignment = { role: 'support', productScope: 'marketplace', countries: ['EG'], verticals: ['*'], organizations: ['org_a'], status: 'ACTIVE' };
    const tenantSeat: AuthRoleAssignment = { role: 'kiorly_support', productScope: 'business', countries: ['EG'], verticals: ['*'], tenants: ['tn_a'], status: 'ACTIVE' };

    it('org-restricted staff cannot omit organizationId; tenant-restricted staff cannot omit tenantId', () => {
      const org = ticketScopeFor({ roles: ['support'], assignments: [orgSeat] }, env);
      expect(decideTicketCreateScope(org, { productScope: 'marketplace', market: 'EG' })).toEqual({ ok: false, code: 'ORGANIZATION_REQUIRED' });
      expect(decideTicketCreateScope(org, { productScope: 'marketplace', market: 'EG', organizationId: 'org_x' })).toEqual({ ok: false, code: 'FORBIDDEN_ORGANIZATION' });
      expect(decideTicketCreateScope(org, { productScope: 'marketplace', market: 'EG', organizationId: 'org_a' })).toMatchObject({ ok: true });
      expect(decideTicketCreateScope(org, { productScope: 'marketplace', market: 'SA', organizationId: 'org_a' })).toEqual({ ok: false, code: 'FORBIDDEN_SCOPE_TUPLE' });
      const tn = ticketScopeFor({ roles: ['kiorly_support'], assignments: [tenantSeat] }, env);
      expect(decideTicketCreateScope(tn, { productScope: 'business', market: 'EG' })).toEqual({ ok: false, code: 'TENANT_REQUIRED' });
      expect(decideTicketCreateScope(tn, { productScope: 'business', market: 'EG', tenantId: 'tn_x' })).toEqual({ ok: false, code: 'FORBIDDEN_TENANT' });
      expect(decideTicketCreateScope(tn, { productScope: 'business', market: 'EG', tenantId: 'tn_a' })).toMatchObject({ ok: true });
    });

    it('legacy flat roles may still create unowned tickets', () => {
      expect(decideTicketCreateScope(ticketScopeFor(['support'], env), { productScope: 'marketplace', market: 'EG' })).toMatchObject({ ok: true });
    });

    it('assignee must cover the exact ticket scope; owned tickets need assignment evidence (CC-SUP-SEC-016)', () => {
      const owned = { productScope: 'marketplace', market: 'EG', organizationId: 'org_a', tenantId: null };
      const unowned = { productScope: 'marketplace', market: 'EG', organizationId: null, tenantId: null };
      expect(decideTicketAssignee({ roles: [] }, unowned, env)).toEqual({ ok: false, reason: 'NO_ROLES' });
      expect(decideTicketAssignee({ roles: ['support'] }, unowned, env)).toEqual({ ok: true });
      expect(decideTicketAssignee({ roles: ['support'] }, owned, env)).toEqual({ ok: false, reason: 'ASSIGNMENT_EVIDENCE_REQUIRED' });
      expect(decideTicketAssignee({ roles: ['support'], assignments: [orgSeat] }, owned, env)).toEqual({ ok: true });
      expect(decideTicketAssignee({ roles: ['support'], assignments: [{ ...orgSeat, organizations: ['org_b'] }] }, owned, env))
        .toEqual({ ok: false, reason: 'OUT_OF_SCOPE' });
      expect(decideTicketAssignee({ roles: ['kiorly_support'] }, unowned, env)).toEqual({ ok: false, reason: 'OUT_OF_SCOPE' });
      expect(decideTicketAssignee({ roles: ['platform_owner'] }, owned, env)).toEqual({ ok: true });
    });
  });
});
