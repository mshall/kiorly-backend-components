/** A0G-06 P1b: LocalJitGrantReader evaluates use-time policy and scope on the SAME row (G1 design sections 4 and 9.1). */
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import { LocalJitGrantReader } from './local-jit-grant-reader';

const SUB = 'admin-jit';
const future = (ms = 3_600_000) => new Date(Date.now() + ms);
const row = (over: Record<string, unknown> = {}) => ({
  id: 'g1', granteeSub: SUB, grantedBy: 'approver_1', grantedRoles: ['marketplace_super_admin'], reason: 'unit cover',
  status: 'ACTIVE', expiresAt: future(), revokedAt: null as Date | null,
  scopeProduct: null as string | null, scopeMarket: null as string | null, scopeVertical: null as string | null, scopeOrgId: null as string | null,
  ...over,
});

type Call = { where: any; orderBy: any; take: number; select: Record<string, boolean> };
function fakePrisma(rows: any[]) {
  const calls: Call[] = [];
  return {
    calls,
    controlCenterJitGrant: {
      findMany: async (args: Call) => {
        calls.push(args);
        const w = args.where;
        let out = rows.filter((g) => (w.granteeSub === undefined || g.granteeSub === w.granteeSub)
          && (w.status === undefined || g.status === w.status)
          && (w.revokedAt === undefined || g.revokedAt === w.revokedAt)
          && (!w.expiresAt?.gt || (g.expiresAt instanceof Date && g.expiresAt.getTime() > w.expiresAt.gt.getTime())));
        const ords = Array.isArray(args.orderBy) ? args.orderBy : [args.orderBy];
        out = [...out].sort((a, b) => {
          for (const o of ords) {
            const [k, dir] = Object.entries(o)[0] as [string, string];
            const av = a[k]; const bv = b[k];
            const cmp = av instanceof Date ? av.getTime() - bv.getTime() : av < bv ? -1 : av > bv ? 1 : 0;
            if (cmp) return dir === 'desc' ? -cmp : cmp;
          }
          return 0;
        });
        return typeof args.take === 'number' ? out.slice(0, args.take) : out;
      },
    },
  };
}
const readerOver = (rows: any[]) => { const p = fakePrisma(rows); return { prisma: p, reader: new LocalJitGrantReader(p as never) }; };

describe('LocalJitGrantReader (owner-side, same row for scope and use-time policy)', () => {
  afterEach(() => { jest.restoreAllMocks(); });

  it('queries ACTIVE live grants of one subject deterministically and returns wire rows without justification text', async () => {
    const { prisma, reader } = readerOver([row()]);
    const out = await reader.activeGrantsFor(SUB, {});
    expect(out).toHaveLength(1);
    expect(Object.keys(out[0]).sort()).toEqual(['expiresAt', 'grantedBy', 'id', 'roles', 'scopeMarket', 'scopeOrgId', 'scopeProduct', 'scopeVertical']);
    expect(out[0]).toMatchObject({ id: 'g1', roles: ['marketplace_super_admin'], grantedBy: 'approver_1', scopeProduct: null, scopeMarket: null, scopeVertical: null, scopeOrgId: null });
    expect(out[0].expiresAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(JSON.stringify(out)).not.toContain('unit cover');
    const c = prisma.calls[0];
    expect(c.where).toMatchObject({ granteeSub: SUB, status: 'ACTIVE', revokedAt: null });
    expect(c.where.expiresAt.gt).toBeInstanceOf(Date);
    expect(c.orderBy).toEqual([{ expiresAt: 'asc' }, { id: 'asc' }]);
    expect(c.take).toBe(20);
    expect(Object.keys(c.select).sort()).toEqual(['expiresAt', 'grantedBy', 'grantedRoles', 'granteeSub', 'id', 'reason', 'revokedAt', 'scopeMarket', 'scopeOrgId', 'scopeProduct', 'scopeVertical']);
    expect(c.select.decisionNote).toBeUndefined();
    expect(c.select.ticketRef).toBeUndefined();
  });

  it('refuses SELF_GRANTED (same sub or empty granter) and NO_JUSTIFICATION at the boundary, logging only event/grantId/rejected', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { reader } = readerOver([
      row({ id: 'self', grantedBy: SUB }),
      row({ id: 'empty-granter', grantedBy: '' }),
      row({ id: 'short-reason', reason: 'ab' }),
      row({ id: 'min-reason', reason: 'abc' }),
    ]);
    const out = await reader.activeGrantsFor(SUB, {});
    expect(out.map((g) => g.id)).toEqual(['min-reason']);
    const logged = warn.mock.calls.map((c) => String(c[0]));
    const parsed = logged.map((s) => JSON.parse(s));
    expect(parsed).toContainEqual({ event: 'CONTROL_CENTER_JIT_GRANT_REFUSED', grantId: 'self', rejected: ['SELF_GRANTED'] });
    expect(parsed).toContainEqual({ event: 'CONTROL_CENTER_JIT_GRANT_REFUSED', grantId: 'empty-granter', rejected: ['SELF_GRANTED'] });
    expect(parsed).toContainEqual({ event: 'CONTROL_CENTER_JIT_GRANT_REFUSED', grantId: 'short-reason', rejected: ['NO_JUSTIFICATION'] });
    for (const s of logged) { expect(s).not.toContain('unit cover'); expect(s).not.toContain('abc'); expect(s).not.toContain(SUB); }
  });

  it('filters ineligible roles individually and keeps a grant id only when at least one elevatable role survives', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { reader } = readerOver([
      row({ id: 'mixed', grantedRoles: ['marketplace_super_admin', 'platform_owner', 'super_admin', 'clinician', 'marketplace_super_admin'] }),
      row({ id: 'none', grantedRoles: ['platform_owner', 'clinician'] }),
    ]);
    const out = await reader.activeGrantsFor(SUB, {});
    expect(out.map((g) => ({ id: g.id, roles: g.roles }))).toEqual([{ id: 'mixed', roles: ['marketplace_super_admin'] }]);
    const parsed = warn.mock.calls.map((c) => JSON.parse(String(c[0])));
    expect(parsed).toContainEqual({ event: 'CONTROL_CENTER_JIT_GRANT_REFUSED', grantId: 'mixed', rejected: ['INELIGIBLE_ROLE'] });
    expect(parsed).toContainEqual({ event: 'CONTROL_CENTER_JIT_GRANT_REFUSED', grantId: 'none', rejected: ['INELIGIBLE_ROLE'] });
  });

  it('never returns non-ACTIVE, revoked or expired rows (query filter is authoritative)', async () => {
    const { reader } = readerOver([
      row({ id: 'active' }),
      row({ id: 'pending', status: 'PENDING_APPROVAL' }),
      row({ id: 'approved', status: 'APPROVED' }),
      row({ id: 'revoked', revokedAt: new Date() }),
      row({ id: 'expired', expiresAt: new Date(Date.now() - 1000) }),
    ]);
    const out = await reader.activeGrantsFor(SUB, {});
    expect(out.map((g) => g.id)).toEqual(['active']);
  });

  it('scope matrix: market default EG and case-insensitive, product vs workspace, vertical/org only when supplied', async () => {
    const mk = () => readerOver([
      row({ id: 'eg', scopeMarket: 'EG' }),
      row({ id: 'sa', scopeMarket: 'SA' }),
      row({ id: 'product-biz', scopeProduct: 'business' }),
      row({ id: 'product-mkt', scopeProduct: 'marketplace' }),
      row({ id: 'global', scopeProduct: 'global' }),
      row({ id: 'v1', scopeVertical: 'dental' }),
      row({ id: 'o1', scopeOrgId: 'org_1' }),
    ]).reader;
    const ids = async (scope: object) => (await mk().activeGrantsFor(SUB, scope)).map((g) => g.id);
    expect(await ids({})).toEqual(expect.arrayContaining(['eg', 'product-biz', 'product-mkt', 'global']));
    expect(await ids({})).not.toEqual(expect.arrayContaining(['sa']));
    expect(await ids({ market: 'EG' })).toEqual(expect.arrayContaining(['eg']));
    expect(await ids({ market: 'eg' })).toEqual(expect.arrayContaining(['eg']));
    expect(await ids({ market: 'SA' })).toEqual(expect.arrayContaining(['sa']));
    expect(await ids({ market: 'SA' })).not.toEqual(expect.arrayContaining(['eg']));
    expect(await ids({ workspace: 'marketplace' })).toEqual(expect.arrayContaining(['product-mkt', 'global']));
    expect(await ids({ workspace: 'marketplace' })).not.toEqual(expect.arrayContaining(['product-biz']));
    expect(await ids({ workspace: 'business' })).toEqual(expect.arrayContaining(['product-biz', 'global']));
    expect(await ids({ workspace: 'business' })).not.toEqual(expect.arrayContaining(['product-mkt']));
    expect(await ids({})).not.toEqual(expect.arrayContaining(['v1', 'o1']));
    expect(await ids({ vertical: 'dental' })).toEqual(expect.arrayContaining(['v1']));
    expect(await ids({ vertical: 'DENTAL' })).toEqual(expect.arrayContaining(['v1']));
    expect(await ids({ orgId: 'org_1' })).toEqual(expect.arrayContaining(['o1']));
    expect(await ids({ orgId: 'org_2' })).not.toEqual(expect.arrayContaining(['o1']));
  });

  it('cross-scope overlap regression: out-of-scope grant A never supplies a seat or audit id for the same role (only grant B applies)', async () => {
    const { reader } = readerOver([
      row({ id: 'grant-A-SA', scopeMarket: 'SA', grantedRoles: ['marketplace_super_admin'] }),
      row({ id: 'grant-B-EG', scopeMarket: 'EG', grantedRoles: ['marketplace_super_admin'] }),
    ]);
    const out = await reader.activeGrantsFor(SUB, { market: 'EG', workspace: null });
    expect(out.map((g) => g.id)).toEqual(['grant-B-EG']);
    expect(out[0].scopeMarket).toBe('EG');
  });

  it('caps and orders 21 qualifying rows to 20 by expiresAt asc then id asc', async () => {
    const base = Date.now() + 60_000;
    const rows = Array.from({ length: 21 }, (_, i) => row({ id: `g-${String(i).padStart(2, '0')}`, expiresAt: new Date(base + i * 1_000) }));
    // same expiry tie-break on id for two rows
    rows[1].expiresAt = rows[0].expiresAt;
    const { reader } = readerOver(rows);
    const out = await reader.activeGrantsFor(SUB, {});
    expect(out).toHaveLength(20);
    expect(out[0].id).toBe('g-00');
    expect(out[1].id).toBe('g-01');
    expect(out.map((g) => g.id)).not.toContain('g-20');
    for (let i = 1; i < out.length; i++) expect(Date.parse(out[i].expiresAt)).toBeGreaterThanOrEqual(Date.parse(out[i - 1].expiresAt));
  });

  it('defence in depth: a NOT_LIVE row returned by a misbehaving store is still refused by elevatingRolesOf', async () => {
    const p = { controlCenterJitGrant: { findMany: async () => [row({ id: 'revoked-but-returned', revokedAt: new Date() }), row({ id: 'ok' })] } };
    const reader = new LocalJitGrantReader(p as never);
    const out = await reader.activeGrantsFor(SUB, {});
    expect(out.map((g) => g.id)).toEqual(['ok']);
  });
});
