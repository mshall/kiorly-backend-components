import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { ExecutionContext } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import { JwtAuthGuard } from './jwt-auth.guard';
import type { TokenVerifier } from './token-verifier';
import type { AuthSessionService } from './auth-session.service';
import { jitGrantCache } from '../ops/control-center-jit';
import {
  assignmentFromJitScope,
  classifyRoleAssignmentClaim,
  effectiveRolesForClaimState,
  isAssignmentEffective,
  resolveRoleAssignments,
  resolveRoleAssignmentsDetailed,
  type RoleAssignment,
} from './scoped-role-assignments';
import { financeDecisionForPrincipal } from './finance-scopes';
import { RESOURCE_PRODUCT, providerScopeWhere, resolveResourceMarkets, resourceScopeTuplesFor } from '../ops/control-center-resource-scope';
import { assertTicketInScope, ticketScopeFor } from '../ops/control-center-tickets';

/**
 * CC-SUP-003 (invalid claims fail closed) + CC-SUP-004 (one canonical AuthUser.assignments across ABAC).
 * Test ids CC-SUP-SEC-009..013 and 020 are pinned in the describe/it titles.
 */

const seat = (over: Record<string, unknown> = {}) => ({
  role: 'support', productScope: 'marketplace', countries: ['EG'], verticals: ['*'], status: 'ACTIVE', ...over,
});

const ADMIN_PATH = '/api/v1/admin/internal/control-center/support-tickets';
const IN_ONE_HOUR = () => new Date(Date.now() + 3_600_000);

type JitFindMany = jest.MockedFunction<(args?: unknown) => Promise<unknown>>;

function harness(
  payload: Record<string, unknown>,
  opts: { path?: string; headers?: Record<string, string>; findMany?: JitFindMany } = {},
) {
  const reflector = { getAllAndOverride: () => undefined } as unknown as Reflector;
  const verifier = {
    verifyAccess: jest.fn<(token: string) => Promise<Record<string, unknown>>>().mockResolvedValue(payload),
  } as unknown as TokenVerifier;
  const sessions = { isRevoked: jest.fn(), touch: jest.fn() } as unknown as AuthSessionService;
  const auditCreate = jest.fn<(args: unknown) => Promise<unknown>>().mockResolvedValue({});
  const findMany = opts.findMany ?? jest.fn<(args?: unknown) => Promise<unknown>>().mockResolvedValue([]);
  const prisma = { controlCenterJitGrant: { findMany }, auditLog: { create: auditCreate } };
  const guard = new JwtAuthGuard(reflector, verifier, sessions, prisma as never);
  const req: Record<string, unknown> = { headers: { authorization: 'Bearer t', ...(opts.headers ?? {}) }, path: opts.path };
  const ctx = {
    getHandler: () => function handler() { /* no route metadata */ },
    getClass: () => class Ctl {},
    switchToHttp: () => ({ getRequest: () => req }),
  } as unknown as ExecutionContext;
  return { run: () => guard.canActivate(ctx), req, auditCreate, findMany };
}

async function expectCode(run: () => Promise<boolean>, code: string): Promise<Record<string, unknown>> {
  try {
    await run();
  } catch (e) {
    const err = e as { code?: string; details?: Record<string, unknown>; extra?: Record<string, unknown> };
    expect(err.code).toBe(code);
    return err as Record<string, unknown>;
  }
  throw new Error(`expected ${code}`);
}

const prevMarkets = process.env.CONTROL_CENTER_MARKETS;
beforeEach(() => {
  jitGrantCache.clear();
  process.env.CONTROL_CENTER_MARKETS = 'EG,SA,AE';
});
afterEach(() => {
  if (prevMarkets === undefined) delete process.env.CONTROL_CENTER_MARKETS;
  else process.env.CONTROL_CENTER_MARKETS = prevMarkets;
});

describe('classifyRoleAssignmentClaim — explicit claim states (CC-SUP-003)', () => {
  it('LEGACY_ABSENT only when the claim key is missing', () => {
    expect(classifyRoleAssignmentClaim(undefined).state).toBe('LEGACY_ABSENT');
    expect(classifyRoleAssignmentClaim(null)).toMatchObject({ state: 'INVALID', error: 'CLAIM_NULL' });
  });

  it('STRUCTURED_VALID for well-formed seats with at least one in force', () => {
    const r = classifyRoleAssignmentClaim([seat(), seat({ status: 'REVOKED', countries: ['SA'] })]);
    expect(r.state).toBe('STRUCTURED_VALID');
    expect(r.assignments.every((a) => a.source === 'claim')).toBe(true);
  });

  it('CC-SUP-SEC-009: empty claim is EMPTY (not legacy) and resolves to no seats', () => {
    expect(classifyRoleAssignmentClaim([]).state).toBe('EMPTY');
    const r = resolveRoleAssignmentsDetailed({ kxRoles: ['platform_owner'], kxRoleAssignments: [], deploymentMarkets: ['EG', 'SA'] });
    expect(r).toEqual({ state: 'EMPTY', assignments: [] });
    expect(effectiveRolesForClaimState(['platform_owner', 'patient'], r)).toEqual(['patient']);
  });

  it('CC-SUP-SEC-010: malformed claims are INVALID — one bad row poisons the whole claim', () => {
    const cases: Array<[unknown, string]> = [
      ['ops_admin', 'CLAIM_NOT_ARRAY'],
      [{ role: 'ops_admin' }, 'CLAIM_NOT_ARRAY'],
      [[seat(), 'garbage'], 'ROW_NOT_OBJECT'],
      [[seat({ role: '' })], 'ROLE_MISSING'],
      [[seat({ role: 42 })], 'ROLE_MISSING'],
      [[seat({ status: 'GODMODE' })], 'STATUS_INVALID'],
      [[{ role: 'support', productScope: 'marketplace', verticals: ['*'] }], 'COUNTRIES_MISSING'],
      [[seat({ countries: [] })], 'COUNTRIES_MISSING'],
      [[seat({ countries: ['EGYPT'] })], 'COUNTRY_INVALID'],
      [[seat({ countries: 'EG' })], 'COUNTRY_INVALID'],
      [[seat({ countries: ['*'] })], 'COUNTRY_WILDCARD_NOT_GOVERNANCE'],
      [[seat({ verticals: ['spa'] })], 'VERTICAL_INVALID'],
      [[seat({ verticals: [] })], 'VERTICAL_INVALID'],
      [[seat({ productScope: 'everything' })], 'PRODUCT_INVALID'],
      [[seat({ productScope: '*' })], 'PRODUCT_BROADENS_ROLE'],
      [[seat({ productScope: 'business' })], 'PRODUCT_BROADENS_ROLE'],
      [[seat({ organizations: [] })], 'LIST_INVALID'],
      [[seat({ tenants: ['tn_a', ''] })], 'LIST_INVALID'],
      [[seat({ resources: 'lst_1' })], 'LIST_INVALID'],
    ];
    for (const [claim, error] of cases) {
      const r = classifyRoleAssignmentClaim(claim);
      expect({ claim, state: r.state, error: r.error, n: r.assignments.length }).toEqual({ claim, state: 'INVALID', error, n: 0 });
    }
    // Governance may hold a wildcard country; a global role may be narrowed to one product.
    expect(classifyRoleAssignmentClaim([seat({ role: 'platform_owner', productScope: 'global', countries: ['*'] })]).state).toBe('STRUCTURED_VALID');
    expect(classifyRoleAssignmentClaim([seat({ role: 'finance', productScope: 'marketplace' })]).state).toBe('STRUCTURED_VALID');
  });

  it('CC-SUP-SEC-010: an INVALID claim never reconstructs seats or roles from flat kx_roles', () => {
    const r = resolveRoleAssignmentsDetailed({
      kxRoles: ['platform_owner', 'ops_admin'],
      kxRoleAssignments: [seat({ status: 'GODMODE' })],
      deploymentMarkets: ['EG', 'SA', 'AE'],
      extra: [assignmentFromJitScope({ role: 'marketplace_super_admin', product: 'marketplace', market: 'EG' })],
    });
    expect(r).toMatchObject({ state: 'INVALID', assignments: [], error: 'STATUS_INVALID' });
    expect(resolveRoleAssignments({ kxRoles: ['platform_owner'], kxRoleAssignments: 'x' })).toEqual([]);
    expect(effectiveRolesForClaimState(['platform_owner', 'ops_admin'], r)).toEqual([]);
  });

  it('CC-SUP-SEC-011: invalid dates and inverted windows are INVALID; set-but-unparseable bounds fail closed', () => {
    expect(classifyRoleAssignmentClaim([seat({ effectiveUntil: 'not-a-date' })])).toMatchObject({ state: 'INVALID', error: 'DATE_INVALID' });
    expect(classifyRoleAssignmentClaim([seat({ effectiveFrom: '' })])).toMatchObject({ state: 'INVALID', error: 'DATE_INVALID' });
    expect(classifyRoleAssignmentClaim([seat({ effectiveFrom: { y: 2026 } })])).toMatchObject({ state: 'INVALID', error: 'DATE_INVALID' });
    expect(classifyRoleAssignmentClaim([seat({ effectiveFrom: '2026-12-01T00:00:00Z', effectiveUntil: '2026-11-01T00:00:00Z' })]))
      .toMatchObject({ state: 'INVALID', error: 'WINDOW_INVALID' });
    // Previously an unparseable bound read as "no bound" (open-ended seat). Now it is never in force.
    const garbage: RoleAssignment = { role: 'support', productScope: 'marketplace', countries: ['EG'], verticals: ['*'], effectiveUntil: 'soon' };
    expect(isAssignmentEffective(garbage)).toBe(false);
    expect(isAssignmentEffective({ ...garbage, effectiveUntil: null, effectiveFrom: 'yesterday' })).toBe(false);
  });

  it('CC-SUP-SEC-012: all seats revoked/suspended ⇒ REVOKED; all past their window ⇒ EXPIRED; both fail closed', () => {
    const revoked = classifyRoleAssignmentClaim([seat({ status: 'REVOKED' }), seat({ status: 'SUSPENDED', countries: ['SA'] })]);
    expect(revoked.state).toBe('REVOKED');
    const expired = classifyRoleAssignmentClaim([seat({ effectiveUntil: '2020-01-01T00:00:00Z' })]);
    expect(expired.state).toBe('EXPIRED');
    expect(classifyRoleAssignmentClaim([seat({ status: 'EXPIRED' })]).state).toBe('EXPIRED');
    expect(classifyRoleAssignmentClaim([seat({ effectiveFrom: '2099-01-01T00:00:00Z' })]).state).toBe('EXPIRED');
    for (const claim of [[seat({ status: 'REVOKED' })], [seat({ effectiveUntil: '2020-01-01T00:00:00Z' })]]) {
      const r = resolveRoleAssignmentsDetailed({
        kxRoles: ['support', 'platform_owner'],
        kxRoleAssignments: claim,
        extra: [assignmentFromJitScope({ role: 'marketplace_super_admin', product: 'marketplace', market: 'EG' })],
      });
      expect(r.assignments.some((a) => a.source === 'jit')).toBe(false);
      expect(effectiveRolesForClaimState(['support', 'platform_owner'], r)).toEqual([]);
    }
  });

  it('CC-SUP-SEC-020: under STRUCTURED_VALID, internal roles are exactly the seats in force', () => {
    const r = resolveRoleAssignmentsDetailed({
      kxRoles: ['support', 'platform_owner', 'ops_admin', 'patient'],
      kxRoleAssignments: [seat(), seat({ role: 'ops_admin', status: 'REVOKED' })],
    });
    expect(r.state).toBe('STRUCTURED_VALID');
    expect(effectiveRolesForClaimState(['support', 'platform_owner', 'ops_admin', 'patient'], r).sort()).toEqual(['patient', 'support']);
  });
});

describe('JwtAuthGuard fail-closed claim states (CC-SUP-003)', () => {
  it('CC-SUP-SEC-009: empty claim → 403 FORBIDDEN_ASSIGNMENT_CLAIM on an admin surface, audited', async () => {
    const h = harness({ sub: 'cc-empty', kx_roles: ['platform_owner'], kx_role_assignments: [] }, { path: ADMIN_PATH });
    const err = await expectCode(h.run, 'FORBIDDEN_ASSIGNMENT_CLAIM');
    expect(JSON.stringify(err)).toContain('EMPTY');
    expect(h.auditCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        action: 'auth.denied.FORBIDDEN_ASSIGNMENT_CLAIM',
        metadata: expect.objectContaining({ claimState: 'EMPTY', roles: ['platform_owner'] }),
      }),
    }));
    expect((h.req.user as { roles: string[]; assignments: unknown[] })).toMatchObject({ roles: [], assignments: [], assignmentClaimState: 'EMPTY' });
  });

  it('CC-SUP-SEC-010: malformed claim → 403 with the parse reason in the audit row', async () => {
    for (const claim of [[seat({ status: 'GODMODE' })], 'ops_admin', null, [seat({ countries: ['*'] })]]) {
      const h = harness({ sub: 'cc-bad', kx_roles: ['platform_owner', 'ops_admin'], kx_role_assignments: claim }, { path: ADMIN_PATH });
      await expectCode(h.run, 'FORBIDDEN_ASSIGNMENT_CLAIM');
      const meta = (h.auditCreate.mock.calls[0]![0] as { data: { metadata: Record<string, unknown> } }).data.metadata;
      expect(meta.claimState).toBe('INVALID');
      expect(typeof meta.claimError).toBe('string');
    }
  });

  it('CC-SUP-SEC-011: invalid dates → 403 (never an open-ended seat)', async () => {
    const h = harness({ sub: 'cc-date', kx_roles: ['support'], kx_role_assignments: [seat({ effectiveUntil: 'eventually' })] }, { path: ADMIN_PATH });
    await expectCode(h.run, 'FORBIDDEN_ASSIGNMENT_CLAIM');
  });

  it('CC-SUP-SEC-012: revoked / expired claim → 403', async () => {
    for (const s of [seat({ status: 'REVOKED' }), seat({ effectiveUntil: '2020-01-01T00:00:00Z' })]) {
      const h = harness({ sub: 'cc-rev', kx_roles: ['support', 'platform_owner'], kx_role_assignments: [s] }, { path: ADMIN_PATH });
      const err = await expectCode(h.run, 'FORBIDDEN_ASSIGNMENT_CLAIM');
      expect(JSON.stringify(err)).toMatch(/REVOKED|EXPIRED/);
    }
  });

  it('non-admin traffic with a broken claim keeps only non-internal roles (patient routes still work)', async () => {
    const h = harness({ sub: 'cc-patient', kx_roles: ['patient', 'ops_admin'], kx_role_assignments: [] });
    await expect(h.run()).resolves.toBe(true);
    expect((h.req.user as { roles: string[] }).roles).toEqual(['patient']);
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('CC-SUP-SEC-020: legacy flat kx_roles cannot override a structured denial', async () => {
    // platform_owner in kx_roles would allow SA via legacy synthesis; the structured support@EG seat is authoritative.
    const sa = harness(
      { sub: 'cc-override', kx_roles: ['support', 'platform_owner'], kx_role_assignments: [seat()] },
      { headers: { 'x-kiorly-market': 'SA' } },
    );
    await expectCode(sa.run, 'FORBIDDEN_COUNTRY');
    expect((sa.req.user as { roles: string[] }).roles).toEqual(['support']);

    // A revoked ops_admin seat next to a valid support seat: ops_admin is gone even though kx_roles still lists it.
    const eg = harness(
      { sub: 'cc-override-2', kx_roles: ['support', 'ops_admin'], kx_role_assignments: [seat(), seat({ role: 'ops_admin', status: 'REVOKED' })] },
      { headers: { 'x-kiorly-market': 'EG' } },
    );
    await expect(eg.run()).resolves.toBe(true);
    expect((eg.req.user as { roles: string[] }).roles).toEqual(['support']);
  });

  it('legacy fallback stays governed compatibility when the claim is truly absent', async () => {
    const h = harness({ sub: 'cc-legacy', kx_roles: ['platform_owner'] }, { headers: { 'x-kiorly-market': 'SA' } });
    await expect(h.run()).resolves.toBe(true);
    expect(h.req.user).toMatchObject({ roles: ['platform_owner'], assignmentClaimState: 'LEGACY_ABSENT' });
    expect((h.req.user as { assignments: RoleAssignment[] }).assignments[0]).toMatchObject({ source: 'legacy', countries: ['EG', 'SA', 'AE'] });
  });
});

describe('JIT seats keep their grant scope (CC-SUP-SEC-013)', () => {
  const jitGrant = (over: Record<string, unknown> = {}) => ({
    id: 'g-jit', grantedRoles: ['marketplace_super_admin'], expiresAt: IN_ONE_HOUR(), revokedAt: null,
    scopeProduct: 'marketplace', scopeMarket: 'EG', scopeVertical: null, scopeOrgId: null,
    grantedBy: 'approver_1', granteeSub: 'cc-jit', reason: 'incident 4411 triage', ...over,
  });

  it('a JIT role is represented only by its scoped seat — never an unrestricted synthesized seat', async () => {
    const findMany = jest.fn<(args?: unknown) => Promise<unknown>>().mockResolvedValue([jitGrant()]);
    const h = harness({ sub: 'cc-jit', kx_roles: ['marketing'] }, { findMany, headers: { 'x-kiorly-market': 'EG' } });
    await expect(h.run()).resolves.toBe(true);
    const u = h.req.user as { roles: string[]; assignments: RoleAssignment[] };
    expect(u.roles).toEqual(['marketing', 'marketplace_super_admin']);
    const mx = u.assignments.filter((a) => a.role === 'marketplace_super_admin');
    expect(mx).toEqual([expect.objectContaining({ source: 'jit', productScope: 'marketplace', countries: ['EG'] })]);
    expect(u.assignments.find((a) => a.role === 'marketing')).toMatchObject({ source: 'legacy' });
  });

  it('a pre-PAM grant without a market is pinned to the request market, never "*"', async () => {
    const findMany = jest.fn<(args?: unknown) => Promise<unknown>>().mockResolvedValue([jitGrant({ scopeMarket: null, scopeProduct: null })]);
    const h = harness({ sub: 'cc-jit', kx_roles: ['marketing'] }, { findMany, headers: { 'x-kiorly-market': 'EG' } });
    await h.run();
    const u = h.req.user as { assignments: RoleAssignment[] };
    expect(u.assignments.find((a) => a.source === 'jit')).toMatchObject({ countries: ['EG'], productScope: 'marketplace' });
    expect(assignmentFromJitScope({ role: 'marketplace_super_admin', product: 'marketplace', market: '*' }).countries).toEqual([]);
  });

  it('the audit-field fallback path also seats JIT roles on the request market only', async () => {
    const findMany = jest.fn<(args?: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce([jitGrant()])
      .mockRejectedValueOnce(new Error('column missing'));
    const h = harness({ sub: 'cc-jit', kx_roles: ['marketing'] }, { findMany, headers: { 'x-kiorly-market': 'EG' } });
    await h.run();
    const u = h.req.user as { roles: string[]; assignments: RoleAssignment[] };
    expect(u.roles).toContain('marketplace_super_admin');
    expect(u.assignments.filter((a) => a.role === 'marketplace_super_admin'))
      .toEqual([expect.objectContaining({ source: 'jit', countries: ['EG'] })]);
  });

  it('a structured claim keeps JIT seats scoped and appended (not flattened into product-super)', () => {
    const jit = assignmentFromJitScope({ role: 'business_super_admin', product: 'business', market: 'EG', orgId: 'org_a' });
    const r = resolveRoleAssignments({
      kxRoleAssignments: [seat({ role: 'kiorly_support', productScope: 'business' })],
      extra: [jit],
    });
    // Org-narrowed JIT seat: provider rows carry no organization, so its tuple matches no provider.
    const jitProviders = resourceScopeTuplesFor({ roles: ['business_super_admin'], assignments: [jit], family: 'providers', roleCanAccess: () => true });
    expect(providerScopeWhere(jitProviders)).toEqual({ OR: [] });
    // Tickets: the JIT seat reaches only org_a rows.
    const scope = ticketScopeFor({ roles: ['kiorly_support', 'business_super_admin'], assignments: r });
    expect(assertTicketInScope(scope, { productScope: 'business', market: 'EG', organizationId: 'org_b' })).toBe(true); // via kiorly_support seat
    const jitOnly = ticketScopeFor({ roles: ['business_super_admin'], assignments: [jit] });
    expect(assertTicketInScope(jitOnly, { productScope: 'business', market: 'EG', organizationId: 'org_a' })).toBe(true);
    expect(assertTicketInScope(jitOnly, { productScope: 'business', market: 'EG', organizationId: 'org_b' })).toBe(false);
    expect(assertTicketInScope(jitOnly, { productScope: 'marketplace', market: 'EG', organizationId: 'org_a' })).toBe(false);
  });
});

describe('Canonical assignments across ABAC call sites (CC-SUP-004)', () => {
  const env = { CONTROL_CENTER_MARKETS: 'EG,SA,AE' };
  const claim = (rows: Array<Record<string, unknown>>) => resolveRoleAssignments({ kxRoleAssignments: rows, deploymentMarkets: ['EG', 'SA', 'AE'] });

  it('ops lists bind structured seats to the resource product; legacy seats stay product-unbound', () => {
    const structured = claim([seat({ role: 'ops_admin', countries: ['EG'] })]);
    expect(resolveResourceMarkets({ roles: ['ops_admin'], assignments: structured, product: RESOURCE_PRODUCT.bookings, env })).toEqual(['EG']);
    expect(resolveResourceMarkets({ roles: ['ops_admin'], assignments: structured, product: RESOURCE_PRODUCT.providers, env })).toEqual([]);
    // FINAL-GAP-03: tuple scope matches market helper — roleCanAccess alone must not reopen business providers.
    const roleOk = () => true;
    expect(providerScopeWhere(resourceScopeTuplesFor({
      roles: ['ops_admin'], assignments: structured, family: 'providers', roleCanAccess: roleOk, env,
    }))).toEqual({ OR: [] });
    expect(providerScopeWhere(resourceScopeTuplesFor({
      roles: ['ops_admin'], assignments: structured, family: 'bookings', roleCanAccess: roleOk, env,
    }))).toEqual({ OR: [{ market: { in: ['EG'] } }] });
    const legacy = resolveRoleAssignments({ kxRoles: ['ops_admin'], deploymentMarkets: ['EG', 'SA', 'AE'] });
    expect(resolveResourceMarkets({ roles: ['ops_admin'], assignments: legacy, product: RESOURCE_PRODUCT.providers, env })).toEqual(['EG']);
    expect(providerScopeWhere(resourceScopeTuplesFor({
      roles: ['ops_admin'], assignments: legacy, family: 'providers', roleCanAccess: roleOk, env,
    }))).toEqual({ OR: [{ market: { in: ['EG'] } }] });
    // Fail-closed claim: the guard attaches no seats and strips internal roles, so nothing is reachable.
    expect(resolveResourceMarkets({ roles: [], assignments: [], product: RESOURCE_PRODUCT.bookings, env })).toEqual([]);
  });

  it('tenant seats become atomic provider tuples; org-narrowed seats match no provider', () => {
    const seats = claim([
      seat({ role: 'business_super_admin', productScope: 'business', countries: ['EG'], tenants: ['tn_a'] }),
      seat({ role: 'business_super_admin', productScope: 'business', countries: ['AE'] }),
      seat({ role: 'business_super_admin', productScope: 'business', countries: ['SA'], organizations: ['org_a'] }),
    ]);
    const scope = (requestedMarket?: string) => resourceScopeTuplesFor({
      roles: ['business_super_admin'], assignments: seats, family: 'providers', roleCanAccess: () => true, requestedMarket, env,
    });
    expect(providerScopeWhere(scope())).toEqual({ OR: [{ market: { in: ['EG'] }, tenantId: { in: ['tn_a'] } }, { market: { in: ['AE'] } }] });
    expect(providerScopeWhere(scope('eg'))).toEqual({ OR: [{ market: { in: ['EG'] }, tenantId: { in: ['tn_a'] } }] });
    // A fail-closed claim yields no tuples (guard attaches no seats and strips internal roles).
    expect(providerScopeWhere(resourceScopeTuplesFor({ roles: [], assignments: [], family: 'providers', roleCanAccess: () => true, env }))).toEqual({ OR: [] });
  });

  it('ticket seats are OR-ed atomically — an org-narrowed EG seat plus an open SA seat never yields open EG', () => {
    const seats = claim([
      seat({ countries: ['EG'], organizations: ['org_a'] }),
      seat({ countries: ['SA'] }),
    ]);
    const scope = ticketScopeFor({ roles: ['support'], assignments: seats }, env);
    expect(assertTicketInScope(scope, { productScope: 'marketplace', market: 'EG', organizationId: 'org_a' })).toBe(true);
    expect(assertTicketInScope(scope, { productScope: 'marketplace', market: 'SA', organizationId: 'org_z' })).toBe(true);
    expect(assertTicketInScope(scope, { productScope: 'marketplace', market: 'EG', organizationId: 'org_z' })).toBe(false);
  });

  it('FinanceScopeGuard decides on seats in force for the scope product and authorized market', () => {
    const route = 'GET admin/fee-statements'; // BUSINESS_FINANCE
    const seats = claim([seat({ role: 'kiorly_finance', productScope: 'business', countries: ['AE'] })]);
    expect(financeDecisionForPrincipal({ roles: ['kiorly_finance'], assignments: seats }, route, { market: 'AE' }).ok).toBe(true);
    expect(financeDecisionForPrincipal({ roles: ['kiorly_finance'], assignments: seats }, route, { market: 'EG' }).ok).toBe(false);
    // A role with no seat (empty claim) holds no finance scope even if kx_roles lists it.
    expect(financeDecisionForPrincipal({ roles: ['platform_owner'], assignments: [] }, 'POST admin/payouts/run', { market: 'EG' }).ok).toBe(false);
    // A revoked seat grants nothing.
    const revoked = claim([seat({ role: 'kiorly_finance', productScope: 'business', status: 'REVOKED' }), seat({ role: 'kiorly_support', productScope: 'business' })]);
    expect(financeDecisionForPrincipal({ roles: ['kiorly_finance', 'kiorly_support'], assignments: revoked }, route, { market: 'EG' }).ok).toBe(false);
    // Legacy ops_admin (claim absent) keeps every scope while LEGACY_BROAD is on — governed compatibility, product-unbound seat.
    const legacy = resolveRoleAssignments({ kxRoles: ['ops_admin'] });
    expect(financeDecisionForPrincipal({ roles: ['ops_admin'], assignments: legacy }, route, { market: 'EG' }).ok).toBe(true);
    // JIT business seat in EG grants BUSINESS_FINANCE in EG only.
    const jit = [assignmentFromJitScope({ role: 'business_super_admin', product: 'business', market: 'EG' })];
    expect(financeDecisionForPrincipal({ roles: ['business_super_admin'], assignments: jit }, 'POST admin/fee-statements', { market: 'EG' }).ok).toBe(true);
    expect(financeDecisionForPrincipal({ roles: ['business_super_admin'], assignments: jit }, 'POST admin/fee-statements', { market: 'AE' }).ok).toBe(false);
  });
});
