/** A0G-06 P1b: JwtAuthGuard port branch (G1 design sections 6 and 7). With JIT_GRANT_READER bound the guard never touches controlCenterJitGrant and any reader failure grants zero JIT. */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { ExecutionContext } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import type { TokenVerifier } from '../auth/token-verifier';
import type { AuthSessionService } from '../auth/auth-session.service';
import { jitGrantCache } from '../ops/control-center-jit';
import { LocalJitGrantReader } from './local-jit-grant-reader';
import type { JitGrantReader, JitGrantScope, JitReaderGrant } from '../common/ports/jit-grant-port';

const future = (ms = 3_600_000) => new Date(Date.now() + ms).toISOString();
const wire = (over: Partial<JitReaderGrant> = {}): JitReaderGrant => ({
  id: 'g1', roles: ['marketplace_super_admin'], grantedBy: 'approver_1', expiresAt: future(),
  scopeProduct: null, scopeMarket: null, scopeVertical: null, scopeOrgId: null, ...over,
});
const row = (over: Record<string, unknown> = {}) => ({
  id: 'g1', granteeSub: 'admin-merge', grantedBy: 'approver_1', grantedRoles: ['marketplace_super_admin'], reason: 'unit cover',
  status: 'ACTIVE', expiresAt: new Date(Date.now() + 3_600_000), revokedAt: null as Date | null,
  scopeProduct: null as string | null, scopeMarket: null as string | null, scopeVertical: null as string | null, scopeOrgId: null as string | null, ...over,
});

/** Any property touch on controlCenterJitGrant throws loudly: the port branch must make zero local table calls. */
const tableTrapPrisma = () => {
  const auditLog = { create: jest.fn(async () => ({})) };
  const prisma = {
    get controlCenterJitGrant(): never { throw new Error('controlCenterJitGrant table access forbidden in port mode'); },
    auditLog,
  };
  return { prisma, auditLog };
};

type Reader = { activeGrantsFor: jest.Mock<(sub: string, scope: unknown) => Promise<readonly JitReaderGrant[]>> };
function harness(payload: Record<string, unknown>, reader?: Reader, headers: Record<string, string> = {}, opts: { publicRoute?: boolean; noBearer?: boolean; prisma?: unknown } = {}) {
  const reflector = { getAllAndOverride: () => (opts.publicRoute ? true : undefined) } as unknown as Reflector;
  const verifier = { verifyAccess: jest.fn<(token: string) => Promise<Record<string, unknown>>>().mockResolvedValue(payload) } as unknown as TokenVerifier;
  const sessions = { isRevoked: jest.fn(), touch: jest.fn() } as unknown as AuthSessionService;
  const prisma = opts.prisma ?? tableTrapPrisma().prisma;
  const guard = new JwtAuthGuard(reflector, verifier, sessions, prisma as never, reader as unknown as JitGrantReader | undefined);
  const req: Record<string, unknown> = { headers: opts.noBearer ? {} : { authorization: 'Bearer t', ...headers } };
  const ctx = {
    getHandler: () => function handler() { /* no route metadata */ },
    getClass: () => class Ctl {},
    switchToHttp: () => ({ getRequest: () => req }),
  } as unknown as ExecutionContext;
  return { run: () => guard.canActivate(ctx), req };
}
const mockReader = (impl: (sub: string, scope: unknown) => Promise<readonly JitReaderGrant[]>) => ({ activeGrantsFor: jest.fn(impl) });
const jitSeats = (req: Record<string, unknown>) => ((req.user as { assignments?: Array<{ source?: string; effectiveUntil?: unknown }> }).assignments ?? []).filter((a) => a.source === 'jit');

describe('JwtAuthGuard with JIT_GRANT_READER bound (port mode)', () => {
  beforeEach(() => { jitGrantCache.clear(); jest.restoreAllMocks(); });

  it('merges a reader grant into an eligible internal token, sets the scoped seat with a Date effectiveUntil, and never touches the local table', async () => {
    const reader = mockReader(async () => [wire()]);
    const h = harness({ sub: 'admin-merge', kx_roles: ['ops_admin'] }, reader);
    await expect(h.run()).resolves.toBe(true);
    expect(reader.activeGrantsFor).toHaveBeenCalledWith('admin-merge', { workspace: null, market: null });
    const user = h.req.user as { roles: string[]; assignments: Array<{ role: string; source?: string; effectiveUntil?: unknown; countries?: string[] }> };
    expect(user.roles).toEqual(['ops_admin', 'marketplace_super_admin']);
    expect(h.req.controlCenterElevation).toEqual({ tokenRoles: ['ops_admin'], jitGrantIds: ['g1'] });
    const seats = jitSeats(h.req);
    expect(seats).toHaveLength(1);
    expect(seats[0]).toMatchObject({ role: 'marketplace_super_admin', source: 'jit', countries: ['EG'] });
    expect((seats[0] as { effectiveUntil?: unknown }).effectiveUntil).toBeInstanceOf(Date);
  });

  it('passes the raw route workspace/market scope (same keys as the legacy path) and applies a grant scoped to the uppercased request market', async () => {
    const reader = mockReader(async () => [wire({ scopeMarket: 'EG' })]);
    const h = harness({ sub: 'admin-merge', kx_roles: ['ops_admin'] }, reader, { 'x-kiorly-market': 'eg' });
    await expect(h.run()).resolves.toBe(true);
    expect(reader.activeGrantsFor).toHaveBeenCalledWith('admin-merge', { workspace: null, market: 'eg' });
    expect((h.req.user as { roles: string[] }).roles).toEqual(['ops_admin', 'marketplace_super_admin']);
    expect(jitSeats(h.req)[0]).toMatchObject({ role: 'marketplace_super_admin', countries: ['EG'] });
    expect(h.req.controlCenterElevation).toEqual({ tokenRoles: ['ops_admin'], jitGrantIds: ['g1'] });
  });

  it('never calls the reader for patients, providers, partner roles, empty tokens, a structured claim stripped to non-internal roles, public routes or a missing bearer', async () => {
    const cases: Array<[string, Record<string, unknown>, Parameters<typeof harness>[3]]> = [
      ['patient', { sub: 'p1', kx_roles: ['patient'] }, {}],
      ['provider', { sub: 'p2', kx_roles: ['provider', 'patient'] }, {}],
      ['no roles', { sub: 'p3', kx_roles: [] }, {}],
      ['structured EMPTY claim strips ops_admin', { sub: 'p4', kx_roles: ['ops_admin'], kx_role_assignments: [] }, {}],
      ['public route', { sub: 'p5', kx_roles: ['ops_admin'] }, { publicRoute: true }],
    ];
    for (const [_name, payload, opts] of cases) {
      const reader = mockReader(async () => { throw new Error('reader must not be called'); });
      const h = harness(payload, reader, {}, opts);
      await expect(h.run()).resolves.toBe(true);
      expect(reader.activeGrantsFor).not.toHaveBeenCalled();
      expect((h.req.user as { roles: string[] } | undefined)?.roles ?? []).not.toContain('marketplace_super_admin');
    }
    const reader = mockReader(async () => { throw new Error('reader must not be called'); });
    const noBearer = harness({ sub: 'p6', kx_roles: ['ops_admin'] }, reader, {}, { noBearer: true });
    await expect(noBearer.run()).rejects.toMatchObject({ status: 401 });
    expect(reader.activeGrantsFor).not.toHaveBeenCalled();
  });

  it('any reader rejection yields zero JIT roles, keeps tokenRoles, returns no 503 to the caller and never falls back to local Prisma', async () => {
    for (const rejection of [new Error('owner down'), Object.assign(new Error('unavailable'), { status: 503, code: 'JIT_GRANT_UNAVAILABLE' }), 'not even an Error']) {
      const reader = mockReader(async () => { throw rejection; });
      const h = harness({ sub: 'admin-merge', kx_roles: ['ops_admin'] }, reader);
      await expect(h.run()).resolves.toBe(true);
      const user = h.req.user as { roles: string[] };
      expect(user.roles).toEqual(['ops_admin']);
      expect(jitSeats(h.req)).toEqual([]);
      expect(h.req.controlCenterElevation).toEqual({ tokenRoles: ['ops_admin'], jitGrantIds: [] });
    }
  });

  it('a verified empty answer resolves to zero JIT (still one reader call)', async () => {
    const reader = mockReader(async () => []);
    const h = harness({ sub: 'admin-merge', kx_roles: ['ops_admin'] }, reader);
    await expect(h.run()).resolves.toBe(true);
    expect(reader.activeGrantsFor).toHaveBeenCalledTimes(1);
    expect((h.req.user as { roles: string[] }).roles).toEqual(['ops_admin']);
    expect(jitSeats(h.req)).toEqual([]);
    expect(h.req.controlCenterElevation).toEqual({ tokenRoles: ['ops_admin'], jitGrantIds: [] });
  });

  it('defence in depth against a custom/malicious reader: self-granted, ineligible roles, expired item and out-of-scope item are all dropped', async () => {
    const reader = mockReader(async () => [
      wire({ id: 'self', grantedBy: 'admin-merge' }),
      wire({ id: 'roles', roles: ['platform_owner', 'clinician'] }),
      wire({ id: 'expired', expiresAt: new Date(Date.now() - 1000).toISOString() }),
      wire({ id: 'scope', scopeMarket: 'SA' }),
      wire({ id: 'nodate', expiresAt: 'not-a-date' }),
    ]);
    const h = harness({ sub: 'admin-merge', kx_roles: ['ops_admin'] }, reader);
    await expect(h.run()).resolves.toBe(true);
    expect((h.req.user as { roles: string[] }).roles).toEqual(['ops_admin']);
    expect(jitSeats(h.req)).toEqual([]);
    expect(h.req.controlCenterElevation).toEqual({ tokenRoles: ['ops_admin'], jitGrantIds: [] });
  });

  it('keeps only the valid items of a mixed custom-reader answer and dedupes repeated grant ids', async () => {
    const reader = mockReader(async () => [
      wire({ id: 'bad-self', grantedBy: 'admin-merge' }),
      wire({ id: 'g1' }),
      wire({ id: 'g1' }),
      wire({ id: 'bad-role', roles: ['platform_owner'] }),
    ]);
    const h = harness({ sub: 'admin-merge', kx_roles: ['ops_admin'] }, reader);
    await expect(h.run()).resolves.toBe(true);
    expect((h.req.user as { roles: string[] }).roles).toEqual(['ops_admin', 'marketplace_super_admin']);
    expect(jitSeats(h.req)).toHaveLength(1);
    expect(h.req.controlCenterElevation).toEqual({ tokenRoles: ['ops_admin'], jitGrantIds: ['g1'] });
  });

  it('a grant whose only roles are ineligible contributes no seat and no audit id', async () => {
    const reader = mockReader(async () => [wire({ roles: ['platform_owner', 'clinician'] })]);
    const h = harness({ sub: 'admin-merge', kx_roles: ['ops_admin'] }, reader);
    await expect(h.run()).resolves.toBe(true);
    expect((h.req.user as { roles: string[] }).roles).toEqual(['ops_admin']);
    expect(jitSeats(h.req)).toEqual([]);
    expect(h.req.controlCenterElevation).toEqual({ tokenRoles: ['ops_admin'], jitGrantIds: [] });
  });

  it('a multi-role single grant pushes the grant id exactly once and builds two JIT seats (both Date effectiveUntil)', async () => {
    const reader = mockReader(async () => [wire({ id: 'g-multi', roles: ['marketplace_super_admin', 'business_super_admin'] })]);
    const h = harness({ sub: 'admin-merge', kx_roles: ['ops_admin'] }, reader);
    const outcome = await h.run().then(() => null, (e: any) => e);
    // The two product-super roles mix families: the existing post-JIT rule still refuses with FORBIDDEN_MIXED_ROLES (no bypass added by the port).
    expect(outcome).not.toBeNull();
    expect(String(outcome?.code ?? outcome?.message ?? outcome)).toContain('FORBIDDEN_MIXED_ROLES');
    expect(h.req.controlCenterElevation).toEqual({ tokenRoles: ['ops_admin'], jitGrantIds: ['g-multi'] });
    const seats = jitSeats(h.req);
    expect(seats).toHaveLength(2);
    expect(seats.every((s) => s.effectiveUntil instanceof Date)).toBe(true);
    expect(new Set(seats.map((s) => (s as { role?: string }).role))).toEqual(new Set(['marketplace_super_admin', 'business_super_admin']));
  });

  it('revocation between two requests is honoured on the very next request by the reader (zero guard-side grant cache), with CONTROL_CENTER_JIT_CACHE_MS=30000', async () => {
    const prev = process.env.CONTROL_CENTER_JIT_CACHE_MS; process.env.CONTROL_CENTER_JIT_CACHE_MS = '30000';
    try {
      const rows = [row()];
      const local = new LocalJitGrantReader({ controlCenterJitGrant: { findMany: async (args: any) => rows.filter((g) => g.granteeSub === args.where.granteeSub && g.revokedAt === args.where.revokedAt && g.status === args.where.status && g.expiresAt.getTime() > args.where.expiresAt.gt.getTime()) } } as never);
      const reader = { activeGrantsFor: jest.fn((sub: string, scope: unknown) => local.activeGrantsFor(sub, scope as JitGrantScope)) };
      const first = harness({ sub: 'admin-merge', kx_roles: ['ops_admin'] }, reader as unknown as Reader);
      await expect(first.run()).resolves.toBe(true);
      expect((first.req.user as { roles: string[] }).roles).toEqual(['ops_admin', 'marketplace_super_admin']);
      expect(first.req.controlCenterElevation).toEqual({ tokenRoles: ['ops_admin'], jitGrantIds: ['g1'] });
      rows[0].revokedAt = new Date();
      const second = harness({ sub: 'admin-merge', kx_roles: ['ops_admin'] }, reader as unknown as Reader);
      await expect(second.run()).resolves.toBe(true);
      expect((second.req.user as { roles: string[] }).roles).toEqual(['ops_admin']);
      expect(jitSeats(second.req)).toEqual([]);
      expect(second.req.controlCenterElevation).toEqual({ tokenRoles: ['ops_admin'], jitGrantIds: [] });
      expect(reader.activeGrantsFor).toHaveBeenCalledTimes(2);
    } finally { if (prev === undefined) delete process.env.CONTROL_CENTER_JIT_CACHE_MS; else process.env.CONTROL_CENTER_JIT_CACHE_MS = prev; }
  });

  it('contract parity: for an ordinary fixture the port-mode guard produces the same roles, assignments and elevation record as the unbound legacy guard', async () => {
    const rows = [
      row({ id: 'parity-1', expiresAt: new Date(Date.now() + 1_800_000) }),
      row({ id: 'parity-2', expiresAt: new Date(Date.now() + 3_600_000), grantedRoles: ['marketplace_super_admin'], scopeProduct: 'marketplace', scopeMarket: 'EG' }),
    ];
    const payload = { sub: 'admin-merge', kx_roles: ['ops_admin'] };
    const headers = { 'x-kiorly-market': 'EG' };

    // legacy (unbound) guard: 4 constructor args, prisma mock returns rows for both queries
    const findMany = jest.fn(async () => rows);
    const legacy = harness(payload, undefined, headers, { prisma: { controlCenterJitGrant: { findMany }, auditLog: { create: jest.fn() } } });
    await expect(legacy.run()).resolves.toBe(true);

    jitGrantCache.clear();
    const local = new LocalJitGrantReader({ controlCenterJitGrant: { findMany: async (args: any) => rows
      .filter((g) => g.granteeSub === args.where.granteeSub && g.status === args.where.status && g.revokedAt === args.where.revokedAt && g.expiresAt.getTime() > args.where.expiresAt.gt.getTime())
      .sort((a, b) => a.expiresAt.getTime() - b.expiresAt.getTime() || (a.id < b.id ? -1 : 1)) } } as never);
    const reader = { activeGrantsFor: jest.fn((sub: string, scope: unknown) => local.activeGrantsFor(sub, scope as JitGrantScope)) };
    const port = harness(payload, reader as unknown as Reader, headers);
    await expect(port.run()).resolves.toBe(true);
    const u1 = legacy.req.user as { roles: string[]; assignments: any[] };
    const u2 = port.req.user as { roles: string[]; assignments: any[] };
    expect(u2.roles).toEqual(u1.roles);
    expect(u2.assignments).toEqual(u1.assignments);
    expect(port.req.controlCenterElevation).toEqual(legacy.req.controlCenterElevation);
  });
});
