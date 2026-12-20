import { beforeEach, afterEach, describe, expect, it, jest } from '@jest/globals';
import type { ExecutionContext } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import { JwtAuthGuard } from './jwt-auth.guard';
import type { TokenVerifier } from './token-verifier';
import type { AuthSessionService } from './auth-session.service';
import { jitGrantCache } from '../ops/control-center-jit';
import {
  allowedMarketsForAssignments,
  resolveRoleAssignments,
  unauthorizedCartesianMixes,
} from './scoped-role-assignments';

const IN_ONE_HOUR = () => new Date(Date.now() + 3_600_000);
const grant = (over: Record<string, unknown> = {}) => ({
  id: 'g1',
  grantedRoles: ['marketplace_super_admin'],
  expiresAt: IN_ONE_HOUR(),
  revokedAt: null,
  scopeProduct: null,
  scopeMarket: null,
  scopeVertical: null,
  scopeOrgId: null,
  grantedBy: 'approver_1',
  granteeSub: 'admin-merge',
  reason: 'unit cover',
  ...over,
});

type JitFindMany = jest.MockedFunction<(args?: unknown) => Promise<unknown>>;

function harness(payload: Record<string, unknown>, findMany: JitFindMany, headers: Record<string, string> = {}) {
  const reflector = { getAllAndOverride: () => undefined } as unknown as Reflector;
  const verifier = {
    verifyAccess: jest.fn<(token: string) => Promise<Record<string, unknown>>>().mockResolvedValue(payload),
  } as unknown as TokenVerifier;
  const sessions = { isRevoked: jest.fn(), touch: jest.fn() } as unknown as AuthSessionService;
  const prisma = { controlCenterJitGrant: { findMany }, auditLog: { create: jest.fn() } };
  const guard = new JwtAuthGuard(reflector, verifier, sessions, prisma as never);
  const req: Record<string, unknown> = { headers: { authorization: 'Bearer t', ...headers } };
  const ctx = {
    getHandler: () => function handler() { /* no route metadata */ },
    getClass: () => class Ctl {},
    switchToHttp: () => ({ getRequest: () => req }),
  } as unknown as ExecutionContext;
  return { run: () => guard.canActivate(ctx), req };
}

async function expectForbiddenCountry(run: () => Promise<boolean>): Promise<unknown> {
  try {
    await run();
    throw new Error('expected FORBIDDEN_COUNTRY');
  } catch (e) {
    expect(String((e as { code?: string }).code ?? e)).toContain('FORBIDDEN_COUNTRY');
    return e;
  }
}

describe('JwtAuthGuard Control Center JIT lookup (P0 §9.6)', () => {
  beforeEach(() => {
    jitGrantCache.clear();
  });

  it('never queries the JIT table for patient or provider tokens', async () => {
    for (const roles of [['patient'], ['provider'], ['provider', 'patient'], []]) {
      const findMany = jest.fn<(args?: unknown) => Promise<unknown>>().mockResolvedValue([grant()]);
      const h = harness({ sub: `p-${roles.join('-') || 'none'}`, kx_roles: roles }, findMany);
      await expect(h.run()).resolves.toBe(true);
      expect(findMany).not.toHaveBeenCalled();
      expect((h.req.user as { roles: string[] }).roles).toEqual(roles);
    }
  });

  it('merges an ACTIVE grant into an internal-role token and caches the lookup', async () => {
    const findMany = jest.fn<(args?: unknown) => Promise<unknown>>().mockResolvedValue([grant({ granteeSub: 'admin-merge' })]);
    const h = harness({ sub: 'admin-merge', kx_roles: ['ops_admin'] }, findMany);
    await h.run();
    expect((h.req.user as { roles: string[] }).roles).toEqual(['ops_admin', 'marketplace_super_admin']);
    // resolveActiveJitRoles + use-time elevatingRolesOf re-read
    expect(findMany).toHaveBeenCalledTimes(2);
    expect((findMany.mock.calls[0][0] as { where: unknown }).where).toMatchObject({
      granteeSub: 'admin-merge',
      status: 'ACTIVE',
      revokedAt: null,
    });
    await h.run();
    // PAM lookup is cached; elevatingRolesOf still re-reads once
    expect(findMany).toHaveBeenCalledTimes(3);
  });

  it('a lookup failure grants nothing (fail closed) and is not cached', async () => {
    const findMany = jest.fn<(args?: unknown) => Promise<unknown>>().mockRejectedValue(new Error('db down'));
    const h = harness({ sub: 'admin-dbdown', kx_roles: ['ops_admin'] }, findMany);
    await expect(h.run()).resolves.toBe(true);
    expect((h.req.user as { roles: string[] }).roles).toEqual(['ops_admin']);
    findMany.mockResolvedValue([grant({ granteeSub: 'admin-dbdown' })]);
    await h.run();
    expect((h.req.user as { roles: string[] }).roles).toEqual(['ops_admin', 'marketplace_super_admin']);
  });

  it('does not apply a grant scoped to another market', async () => {
    const findMany = jest
      .fn<(args?: unknown) => Promise<unknown>>()
      .mockResolvedValue([grant({ scopeMarket: 'SA', granteeSub: 'admin-sa' })]);
    const h = harness({ sub: 'admin-sa', kx_roles: ['ops_admin'] }, findMany);
    await h.run();
    expect((h.req.user as { roles: string[] }).roles).toEqual(['ops_admin']);
  });
});

describe('JwtAuthGuard R-06 kx_role_assignments country ABAC', () => {
  const prevMarkets = process.env.CONTROL_CENTER_MARKETS;

  beforeEach(() => {
    jitGrantCache.clear();
    process.env.CONTROL_CENTER_MARKETS = 'EG,SA,AE';
  });

  afterEach(() => {
    if (prevMarkets === undefined) delete process.env.CONTROL_CENTER_MARKETS;
    else process.env.CONTROL_CENTER_MARKETS = prevMarkets;
  });

  it('attaches resolved assignments on AuthUser (claim path)', async () => {
    const findMany = jest.fn<(args?: unknown) => Promise<unknown>>().mockResolvedValue([]);
    const h = harness(
      {
        sub: 'ops-attach',
        kx_roles: ['ops_admin'],
        kx_role_assignments: [{
          role: 'ops_admin', productScope: 'marketplace', countries: ['EG'], verticals: ['*'], status: 'ACTIVE',
        }],
      },
      findMany,
      { 'x-kiorly-market': 'EG' },
    );
    await expect(h.run()).resolves.toBe(true);
    const user = h.req.user as { roles: string[]; assignments?: Array<{ role: string; countries: string[] }> };
    expect(user.roles).toEqual(['ops_admin']);
    expect(user.assignments).toEqual([
      expect.objectContaining({ role: 'ops_admin', countries: ['EG'], productScope: 'marketplace' }),
    ]);
  });

  it('EG-only fixture claim denies SA even when deployment lists SA', async () => {
    const findMany = jest.fn<(args?: unknown) => Promise<unknown>>().mockResolvedValue([]);
    const h = harness(
      {
        sub: 'ops-eg',
        kx_roles: ['ops_admin'],
        kx_role_assignments: [{
          role: 'ops_admin', productScope: 'marketplace', countries: ['EG'], verticals: ['*'], status: 'ACTIVE',
        }],
      },
      findMany,
      { 'x-kiorly-market': 'SA' },
    );
    await expectForbiddenCountry(h.run);
  });

  it('prefers assignments claim over flat kx_roles governance expansion', async () => {
    const findMany = jest.fn<(args?: unknown) => Promise<unknown>>().mockResolvedValue([]);
    // Flat platform_owner would allow SA via synthesized governance seats; EG-only claim must win.
    const h = harness(
      {
        sub: 'owner-claim',
        kx_roles: ['platform_owner', 'super_admin'],
        kx_role_assignments: [{
          role: 'platform_owner', productScope: 'global', countries: ['EG'], verticals: ['*'], status: 'ACTIVE',
        }],
      },
      findMany,
      { 'x-kiorly-market': 'SA' },
    );
    await expectForbiddenCountry(h.run);

    const ok = harness(
      {
        sub: 'owner-flat',
        kx_roles: ['platform_owner'],
        // no kx_role_assignments → synthesize governance seats from flat roles (deployment markets)
      },
      findMany,
      { 'x-kiorly-market': 'SA' },
    );
    await expect(ok.run()).resolves.toBe(true);
    expect(ok.req.authorizedMarket).toBe('SA');
    const user = ok.req.user as { assignments?: Array<{ role: string; countries: string[] }> };
    expect(user.assignments?.some((a) => a.role === 'platform_owner')).toBe(true);
    expect(user.assignments?.[0]?.countries).toEqual(expect.arrayContaining(['EG', 'SA', 'AE']));
  });

  it('legacy flat department token stays EG-only (synthesized assignments)', async () => {
    const findMany = jest.fn<(args?: unknown) => Promise<unknown>>().mockResolvedValue([]);
    const deny = harness(
      { sub: 'ops-flat-sa', kx_roles: ['ops_admin'] },
      findMany,
      { 'x-kiorly-market': 'SA' },
    );
    await expectForbiddenCountry(deny.run);

    const ok = harness(
      { sub: 'ops-flat-eg', kx_roles: ['ops_admin'] },
      findMany,
      { 'x-kiorly-market': 'EG' },
    );
    await expect(ok.run()).resolves.toBe(true);
    expect(ok.req.authorizedMarket).toBe('EG');
    const user = ok.req.user as { assignments?: Array<{ role: string; countries: string[] }> };
    expect(user.assignments).toEqual([
      expect.objectContaining({ role: 'ops_admin', countries: ['EG'] }),
    ]);
  });

  it('allows EG for EG-only seat claim', async () => {
    const findMany = jest.fn<(args?: unknown) => Promise<unknown>>().mockResolvedValue([]);
    const h = harness(
      {
        sub: 'ops-eg-ok',
        kx_roles: ['ops_admin'],
        kx_role_assignments: [{
          role: 'ops_admin', productScope: 'marketplace', countries: ['EG'], verticals: ['*'], status: 'ACTIVE',
        }],
      },
      findMany,
      { 'x-kiorly-market': 'EG' },
    );
    await expect(h.run()).resolves.toBe(true);
    expect(h.req.authorizedMarket).toBe('EG');
  });

  it('does not form a product×country Cartesian mix beyond seat tuples', () => {
    const assignments = resolveRoleAssignments({
      kxRoles: ['ops_admin', 'kiorly_finance'],
      kxRoleAssignments: [
        { role: 'ops_admin', product: 'marketplace', countries: ['EG'], vertical: 'pharmacy' },
        { role: 'kiorly_finance', productScope: 'business', countries: ['AE'], verticals: ['clinic'] },
      ],
      deploymentMarkets: ['EG', 'SA', 'AE'],
    });
    expect(allowedMarketsForAssignments(assignments, {
      product: 'marketplace', vertical: 'pharmacy', deploymentMarkets: ['EG', 'SA', 'AE'],
    })).toEqual(['EG']);
    expect(allowedMarketsForAssignments(assignments, {
      product: 'business', vertical: 'clinic', deploymentMarkets: ['EG', 'SA', 'AE'],
    })).toEqual(['AE']);
    expect(allowedMarketsForAssignments(assignments, {
      product: 'marketplace', vertical: 'clinic', deploymentMarkets: ['EG', 'SA', 'AE'],
    })).toEqual([]);
    const mixes = unauthorizedCartesianMixes(assignments);
    expect(mixes.map((m) => m.label)).toEqual(expect.arrayContaining([
      'ops_admin @ marketplace/AE/pharmacy',
      'kiorly_finance @ business/EG/clinic',
    ]));
  });
});
