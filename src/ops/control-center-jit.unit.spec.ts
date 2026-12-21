import { beforeEach, describe, expect, it } from '@jest/globals';
import type { AuthUser } from '../common/auth';
import type { PrismaService } from '../prisma/prisma.service';
import {
  JIT_OUTBOX_EXPIRED, JIT_OUTBOX_EXPIRING_SOON, JIT_TTL_MAX_MIN, JitGrantCache, approvalDecision, effectiveJitStatus, grantAppliesTo,
  jitNotifyOutboxEvent, mayCarryJit, planJitRequest, requestDecision,
} from './control-center-jit';
import { ControlCenterJitService } from './control-center-jit.service';

type Rec = Record<string, any>;

/** Minimal in-memory stand-in for the Prisma delegates the JIT service uses. */
function matches(row: Rec, where: Rec = {}): boolean {
  return Object.entries(where).every(([k, cond]) => {
    if (k === 'OR') return (cond as Rec[]).some((w) => matches(row, w));
    const v = row[k];
    if (cond === null) return v === null || v === undefined;
    if (cond instanceof Date || typeof cond !== 'object') return v === cond;
    if ('in' in cond) return (cond.in as unknown[]).includes(v);
    if ('gt' in cond || 'gte' in cond || 'lt' in cond || 'lte' in cond) {
      if (!(v instanceof Date)) return false;
      if ('gt' in cond && !(v.getTime() > (cond.gt as Date).getTime())) return false;
      if ('gte' in cond && !(v.getTime() >= (cond.gte as Date).getTime())) return false;
      if ('lt' in cond && !(v.getTime() < (cond.lt as Date).getTime())) return false;
      if ('lte' in cond && !(v.getTime() <= (cond.lte as Date).getTime())) return false;
      return true;
    }
    if ('hasSome' in cond) return Array.isArray(v) && (cond.hasSome as unknown[]).some((x) => v.includes(x));
    return false;
  });
}
const pick = (row: Rec, select?: Rec) => (select ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k]])) : { ...row });

function fakePrisma() {
  const grants: Rec[] = [];
  const staff: Rec[] = [];
  const audit: Rec[] = [];
  const outbox: Rec[] = [];
  let seq = 0;
  let findManyCalls = 0;
  const db = {
    controlCenterJitGrant: {
      findUnique: async ({ where }: Rec) => { const r = grants.find((g) => g.id === where.id); return r ? { ...r } : null; },
      findFirst: async ({ where, select }: Rec) => { const r = grants.find((g) => matches(g, where)); return r ? pick(r, select) : null; },
      findMany: async ({ where, select, take }: Rec) => { findManyCalls++; return grants.filter((g) => matches(g, where)).slice(0, take ?? 100).map((g) => pick(g, select)); },
      create: async ({ data }: Rec) => {
        const row = {
          id: `jit_${++seq}`, createdAt: new Date(), revokedAt: null, revokedBy: null, approvedBy: null, approvedAt: null, rejectedBy: null, rejectedAt: null,
          decisionNote: null, activatedAt: null, revokeReason: null, scopeVertical: null, scopeOrgId: null, ticketRef: null, ...data,
        };
        grants.push(row); return { ...row };
      },
      updateMany: async ({ where, data }: Rec) => {
        const hit = grants.filter((g) => matches(g, where)); hit.forEach((g) => Object.assign(g, data)); return { count: hit.length };
      },
    },
    internalStaffMember: {
      findFirst: async ({ where, select }: Rec) => { const r = staff.find((s) => matches(s, where)); return r ? pick(r, select) : null; },
    },
    auditLog: { create: async ({ data }: Rec) => { audit.push(data); return data; } },
    outboxEvent: {
      create: async ({ data }: Rec) => {
        // Deduped writes are no-ops in the fake (production uses Prisma P2002 on dedupeKey).
        if (data.dedupeKey && outbox.some((o) => o.dedupeKey === data.dedupeKey)) return null;
        const row = { id: `ob_${outbox.length + 1}`, status: 'PENDING', ...data };
        outbox.push(row);
        return row;
      },
    },
  };
  return { db: db as unknown as PrismaService, grants, staff, audit, outbox, calls: () => findManyCalls };
}

const owner: AuthUser = { sub: 'owner_1', roles: ['platform_owner'] };
const owner2: AuthUser = { sub: 'owner_2', roles: ['platform_owner'] };
const supportAgent: AuthUser = { sub: 'agent_1', roles: ['support'] };
const patient: AuthUser = { sub: 'patient_1', roles: ['patient'] };

async function rejects(p: Promise<unknown>): Promise<string> {
  try { await p; } catch (e) { return ((e as { getResponse?: () => Rec }).getResponse?.()?.code as string) ?? String(e); }
  throw new Error('expected a rejection');
}

describe('Control Center JIT/PAM pure helpers', () => {
  it('plans a scoped product-super request and refuses legacy broad / invalid roles, mixed families, wrong product, foreign country and short reasons', () => {
    const ok = planJitRequest({ roles: ['marketplace_super_admin'], reason: 'Incident INC-42 queue drain', scope: { product: 'marketplace', market: 'EG', vertical: 'clinic', orgId: 'org_123' }, ttlMinutes: 99999 });
    expect(ok.ok && ok.plan).toMatchObject({ roles: ['marketplace_super_admin'], brand: 'marketplace', scope: { product: 'marketplace', market: 'EG', vertical: 'clinic', orgId: 'org_123' }, ttlMinutes: JIT_TTL_MAX_MIN });
    const code = (b: Rec) => { const r = planJitRequest(b); return r.ok ? 'OK' : r.error.code; };
    const reason = 'Incident INC-42 queue drain';
    // R-01×R-09: legacy broad seats cannot be requested/activated via JIT
    expect(code({ roles: ['ops_admin'], reason })).toBe('ROLE_INVALID');
    expect(code({ roles: ['finance'], reason })).toBe('ROLE_INVALID');
    expect(code({ roles: ['support'], reason })).toBe('ROLE_INVALID');
    expect(code({ roles: ['growth_admin'], reason })).toBe('ROLE_INVALID');
    expect(code({ roles: ['patient'], reason })).toBe('ROLE_INVALID');
    expect(code({ roles: ['super_admin'], reason })).toBe('ROLE_INVALID');
    expect(code({ roles: ['platform_owner'], reason })).toBe('ROLE_INVALID');
    expect(code({ roles: ['marketplace_super_admin', 'business_super_admin'], reason })).toBe('MIXED_ROLES');
    expect(code({ roles: ['business_super_admin'], reason, scope: { product: 'marketplace' } })).toBe('SCOPE_ROLE_MISMATCH');
    expect(code({ roles: ['marketplace_super_admin'], reason, scope: { market: 'SA' } })).toBe('FORBIDDEN_COUNTRY');
    expect(code({ roles: ['marketplace_super_admin'], reason, scope: { vertical: 'casino' } })).toBe('SCOPE_INVALID');
    expect(code({ roles: ['marketplace_super_admin'], reason: 'short' })).toBe('REASON_REQUIRED');
  });

  it('maker-checker: the approver is a break-glass holder who is neither requester nor grantee', () => {
    const row = { granteeSub: 'agent_1', requestedBy: 'owner_1', grantedBy: 'owner_1', requestedRoles: ['marketplace_super_admin'] };
    expect(approvalDecision(owner2, row)).toEqual({ ok: true });
    expect(approvalDecision({ sub: 'agent_1', roles: ['platform_owner'] }, row)).toMatchObject({ ok: false, code: 'SELF_APPROVAL' });
    expect(approvalDecision(owner, row)).toMatchObject({ ok: false, code: 'SECOND_PERSON_REQUIRED' });
    expect(approvalDecision({ sub: 'm_1', roles: ['marketplace_super_admin'] }, row)).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(requestDecision(supportAgent, 'agent_1')).toMatchObject({ ok: false, code: 'SELF_JIT' });
    expect(requestDecision(owner, 'owner_1')).toMatchObject({ ok: false, code: 'SELF_JIT' });
    expect(requestDecision(supportAgent, 'agent_9')).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(requestDecision(owner, 'agent_9')).toEqual({ ok: true });
  });

  it('effective status turns open rows past their window into EXPIRED and revoked rows into REVOKED', () => {
    const past = new Date(Date.now() - 1000); const future = new Date(Date.now() + 60_000);
    expect(effectiveJitStatus({ status: 'ACTIVE', expiresAt: past, revokedAt: null })).toBe('EXPIRED');
    expect(effectiveJitStatus({ status: 'PENDING_APPROVAL', expiresAt: past, revokedAt: null })).toBe('EXPIRED');
    expect(effectiveJitStatus({ status: 'ACTIVE', expiresAt: future, revokedAt: new Date() })).toBe('REVOKED');
    expect(effectiveJitStatus({ status: 'REJECTED', expiresAt: future, revokedAt: new Date() })).toBe('REJECTED');
  });

  it('jitNotifyOutboxEvent builds mock-delivery outbox shapes for EXPIRED and EXPIRING_SOON (R-09)', () => {
    const expiresAt = new Date('2026-12-13T12:00:00.000Z');
    const now = new Date('2026-12-13T11:45:00.000Z');
    const row = {
      id: 'jit_42', granteeSub: 'agent_1', grantedRoles: ['marketplace_super_admin'], requestedRoles: ['marketplace_super_admin'],
      expiresAt, scopeProduct: 'marketplace', scopeMarket: 'EG',
    };
    const expired = jitNotifyOutboxEvent(row, 'EXPIRED', now);
    expect(expired).toEqual({
      type: JIT_OUTBOX_EXPIRED,
      aggregateType: 'ControlCenterJitGrant',
      aggregateId: 'jit_42',
      target: 'INTERNAL',
      dedupeKey: 'cc:jit:expired:jit_42',
      payload: {
        kind: 'EXPIRED', grantId: 'jit_42', granteeSub: 'agent_1', roles: ['marketplace_super_admin'],
        expiresAt: '2026-12-13T12:00:00.000Z', notifiedAt: '2026-12-13T11:45:00.000Z',
        scopeProduct: 'marketplace', scopeMarket: 'EG', delivery: 'mock',
      },
    });
    const warn = jitNotifyOutboxEvent({ ...row, grantedRoles: [] }, 'EXPIRING_SOON', now);
    expect(warn.type).toBe(JIT_OUTBOX_EXPIRING_SOON);
    expect(warn.dedupeKey).toBe('cc:jit:expiring:jit_42');
    expect(warn.payload).toMatchObject({ kind: 'EXPIRING_SOON', roles: ['marketplace_super_admin'], delivery: 'mock' });
  });

  it('scope filter fails closed for market, product workspace, vertical and organisation', () => {
    const g = { scopeProduct: 'marketplace', scopeMarket: 'EG', scopeVertical: null, scopeOrgId: null };
    expect(grantAppliesTo(g, { market: 'EG', workspace: 'marketplace' })).toBe(true);
    expect(grantAppliesTo(g, { market: 'SA', workspace: 'marketplace' })).toBe(false);
    expect(grantAppliesTo(g, { market: 'EG', workspace: 'global' })).toBe(false);
    expect(grantAppliesTo(g, { market: 'EG', workspace: 'business' })).toBe(false);
    expect(grantAppliesTo({ ...g, scopeProduct: 'global' }, { workspace: 'global' })).toBe(true);
    expect(grantAppliesTo({ ...g, scopeOrgId: 'org_1' }, { workspace: 'marketplace' })).toBe(false);
    expect(grantAppliesTo({ ...g, scopeOrgId: 'org_1' }, { workspace: 'marketplace', orgId: 'org_1' })).toBe(true);
    expect(grantAppliesTo({ ...g, scopeVertical: 'lab' }, { workspace: 'marketplace', vertical: 'clinic' })).toBe(false);
    expect(grantAppliesTo({ scopeProduct: null, scopeMarket: null, scopeVertical: null, scopeOrgId: null }, {})).toBe(true);
  });

  it('only internal-role tokens may carry JIT; the cache is bounded by TTL and the earliest expiry', () => {
    const internal = (r: string) => ['support', 'marketplace_super_admin'].includes(r);
    expect(mayCarryJit(['patient'], internal)).toBe(false);
    expect(mayCarryJit(['doctor', 'support'], internal)).toBe(true);
    const c = new JitGrantCache<{ expiresAt: Date }>(10_000);
    const t0 = 1_000_000;
    c.set('a', [{ expiresAt: new Date(t0 + 4_000) }], t0);
    expect(c.get('a', t0 + 3_000)).toHaveLength(1);
    expect(c.get('a', t0 + 4_000)).toBeUndefined();
    expect(new JitGrantCache(120_000).ttlMs).toBe(30_000);
  });
});

describe('ControlCenterJitService lifecycle', () => {
  let f: ReturnType<typeof fakePrisma>;
  let svc: ControlCenterJitService;
  const body = { roles: ['marketplace_super_admin'], reason: 'Incident INC-42: drain stuck booking queue', scope: { product: 'marketplace', market: 'EG' }, ttlMinutes: 30, ticketRef: 'INC-42' };
  /** Break-glass files the request for a verified workforce member (self-JIT is refused). */
  const forAgent = { ...body, granteeSub: 'agent_1' };

  beforeEach(() => {
    f = fakePrisma();
    svc = new ControlCenterJitService(f.db);
    svc.cache.clear();
    f.staff.push({ id: 'staff_1', passportSub: 'agent_1', status: 'ACTIVE', brand: 'marketplace', roles: ['support'] });
  });

  it('refuses legacy broad roles at request time (R-01×R-09 residual)', async () => {
    for (const role of ['ops_admin', 'finance', 'support', 'growth_admin'] as const) {
      expect(await rejects(svc.request(owner, { ...forAgent, roles: [role] }))).toBe('ROLE_INVALID');
    }
    expect(f.grants).toHaveLength(0);
  });

  it('request → approve → activate → resolve → revoke, with nothing elevated before activation', async () => {
    expect(await rejects(svc.request(supportAgent, body))).toBe('SELF_JIT');
    const req = await svc.request(owner, forAgent);
    expect(req).toMatchObject({ status: 'PENDING_APPROVAL', grantedRoles: [], requestedRoles: ['marketplace_super_admin'], staffMemberId: 'staff_1', scopeMarket: 'EG' });
    expect(await svc.resolveJitRoles('agent_1', supportAgent.roles, { workspace: 'marketplace' })).toEqual([]);
    expect(await rejects(svc.request(owner, forAgent))).toBe('JIT_DUPLICATE');

    expect(await rejects(svc.approve(supportAgent, req.id, {}))).toBe('SELF_APPROVAL');
    expect(await rejects(svc.approve(owner, req.id, {}))).toBe('SECOND_PERSON_REQUIRED');
    const appr = await svc.approve(owner2, req.id, { note: 'ok for INC-42' });
    expect(appr).toMatchObject({ status: 'APPROVED', approvedBy: 'owner_2', grantedRoles: [] });
    expect(await svc.resolveJitRoles('agent_1', supportAgent.roles, { workspace: 'marketplace' })).toEqual([]);

    expect(await rejects(svc.activate(owner, req.id))).toBe('FORBIDDEN');
    const act = await svc.activate(supportAgent, req.id);
    expect(act.status).toBe('ACTIVE');
    expect(act.grantedRoles).toEqual(['marketplace_super_admin']);
    const ttlMs = act.expiresAt.getTime() - act.activatedAt!.getTime();
    expect(ttlMs).toBe(30 * 60_000);

    expect(await svc.resolveJitRoles('agent_1', supportAgent.roles, { workspace: 'marketplace', market: 'EG' })).toEqual(['marketplace_super_admin']);
    expect(await svc.resolveJitRoles('agent_1', supportAgent.roles, { workspace: 'global' })).toEqual([]);
    expect(await svc.resolveJitRoles('agent_1', supportAgent.roles, { workspace: 'marketplace', market: 'SA' })).toEqual([]);

    const rev = await svc.revoke(owner2, req.id, { reason: 'incident closed' });
    expect(rev).toMatchObject({ status: 'REVOKED', revokedBy: 'owner_2', revokeReason: 'incident closed' });
    expect(await svc.resolveJitRoles('agent_1', supportAgent.roles, { workspace: 'marketplace' })).toEqual([]);
    expect(f.audit.map((a) => a.action)).toEqual(['internal.jit_requested', 'internal.jit_approved', 'internal.jit_activated', 'internal.jit_revoked']);
  });

  it('refuses unverified or offboarded workforce, and re-checks the directory at approval and activation', async () => {
    expect(await rejects(svc.request(owner, { ...body, granteeSub: 'stranger_1' }))).toBe('WORKFORCE_UNVERIFIED');
    expect(await rejects(svc.request(owner, { ...body, roles: ['business_super_admin'], scope: { product: 'business' }, granteeSub: 'agent_1' }))).toBe('WORKFORCE_UNVERIFIED');
    const req = await svc.request(owner, forAgent);
    f.staff[0]!.status = 'OFFBOARDED';
    expect(await rejects(svc.approve(owner2, req.id, {}))).toBe('WORKFORCE_UNVERIFIED');
  });

  it('a platform owner who files a request for someone needs a second platform owner to approve it', async () => {
    const req = await svc.request(owner, forAgent);
    expect(await rejects(svc.approve(owner, req.id, {}))).toBe('SECOND_PERSON_REQUIRED');
    expect((await svc.approve(owner2, req.id, {})).status).toBe('APPROVED');
  });

  it('R-13: CONTROL_CENTER_ELEVATION_ENABLED=false refuses approve (and request/activate) while reject stays available', async () => {
    const req = await svc.request(owner, forAgent);
    const prev = process.env.CONTROL_CENTER_ELEVATION_ENABLED;
    process.env.CONTROL_CENTER_ELEVATION_ENABLED = 'false';
    try {
      expect(await rejects(svc.approve(owner2, req.id, {}))).toBe('FEATURE_DISABLED');
      expect(await rejects(svc.request(owner, { ...forAgent, roles: ['finance'] }))).toBe('FEATURE_DISABLED');
      expect(await rejects(svc.activate(supportAgent, req.id))).toBe('FEATURE_DISABLED');
      // Ending an elevation/request must remain possible during the freeze.
      expect((await svc.reject(owner2, req.id, { note: 'freeze refuse' })).status).toBe('REJECTED');
    } finally {
      if (prev === undefined) delete process.env.CONTROL_CENTER_ELEVATION_ENABLED;
      else process.env.CONTROL_CENTER_ELEVATION_ENABLED = prev;
    }
  });

  it('expiry is enforced server-side: expired approvals cannot activate, expired grants stop resolving and are swept', async () => {
    const req = await svc.request(owner, forAgent);
    await svc.approve(owner2, req.id, {});
    f.grants[0]!.expiresAt = new Date(Date.now() - 1);
    expect(await rejects(svc.activate(supportAgent, req.id))).toBe('JIT_NOT_APPROVED');

    // Second grant uses the same product-super role (legacy finance is no longer JIT-grantable)
    const req2 = await svc.request(owner, { ...forAgent, ticketRef: 'INC-43' });
    await svc.approve(owner2, req2.id, {});
    await svc.activate(supportAgent, req2.id);
    svc.cache.clear();
    f.grants[1]!.expiresAt = new Date(Date.now() - 1);
    expect(await svc.resolveJitRoles('agent_1', supportAgent.roles, { workspace: 'marketplace' })).toEqual([]);
    expect(await svc.sweepExpired()).toBe(2);
    expect(f.grants.map((g) => g.status)).toEqual(['EXPIRED', 'EXPIRED']);
    // R-09: one mock outbox notify per expired grant (record-only; no live messaging)
    expect(f.outbox).toHaveLength(2);
    expect(f.outbox.every((o) => o.type === JIT_OUTBOX_EXPIRED && o.target === 'INTERNAL' && o.payload.delivery === 'mock')).toBe(true);
    expect(f.outbox.map((o) => o.aggregateId).sort()).toEqual([req.id, req2.id].sort());
    expect(f.outbox.map((o) => o.dedupeKey).sort()).toEqual([`cc:jit:expired:${req.id}`, `cc:jit:expired:${req2.id}`].sort());
    expect(f.audit.some((a) => a.action === 'internal.jit_expired' && a.metadata?.count === 2)).toBe(true);
    // Idempotent: a second sweep does not duplicate outbox rows
    expect(await svc.sweepExpired()).toBe(0);
    expect(f.outbox).toHaveLength(2);
  });

  it('sweep stubs a T-15m EXPIRING_SOON mock outbox for still-ACTIVE grants (R-09)', async () => {
    const req = await svc.request(owner, forAgent);
    await svc.approve(owner2, req.id, {});
    await svc.activate(supportAgent, req.id);
    const now = new Date();
    f.grants[0]!.expiresAt = new Date(now.getTime() + 10 * 60_000); // 10 minutes left
    expect(await svc.sweepExpired(now)).toBe(0);
    expect(f.grants[0]!.status).toBe('ACTIVE');
    expect(f.outbox).toHaveLength(1);
    expect(f.outbox[0]).toMatchObject({
      type: JIT_OUTBOX_EXPIRING_SOON,
      aggregateId: req.id,
      target: 'INTERNAL',
      dedupeKey: `cc:jit:expiring:${req.id}`,
      payload: { kind: 'EXPIRING_SOON', grantId: req.id, granteeSub: 'agent_1', roles: ['marketplace_super_admin'], delivery: 'mock' },
    });
    expect(await svc.sweepExpired(now)).toBe(0);
    expect(f.outbox).toHaveLength(1);
  });

  it('reject and cancel close requests; only the right people may do them', async () => {
    const a = await svc.request(owner, forAgent);
    expect(await rejects(svc.reject(supportAgent, a.id, { note: 'nope' }))).toBe('FORBIDDEN');
    expect(await rejects(svc.reject(owner, a.id, { note: 'not justified' }))).toBe('USE_CANCEL');
    expect((await svc.reject(owner2, a.id, { note: 'not justified' })).status).toBe('REJECTED');
    const b = await svc.request(owner, forAgent);
    expect(await rejects(svc.cancel({ sub: 'agent_9', roles: ['support'] }, b.id))).toBe('FORBIDDEN');
    expect((await svc.cancel(supportAgent, b.id)).status).toBe('CANCELLED');
  });

  it('offboarding closes every open request and grant of the person', async () => {
    const a = await svc.request(owner, forAgent);
    await svc.approve(owner2, a.id, {});
    await svc.activate(supportAgent, a.id);
    // Second open row uses the other product-super (legacy finance is no longer JIT-grantable)
    f.staff.push({ id: 'staff_k', passportSub: 'agent_1', status: 'ACTIVE', brand: 'kiorly', roles: ['kiorly_support'] });
    await svc.request(owner, {
      ...forAgent,
      roles: ['business_super_admin'],
      scope: { product: 'business', market: 'EG' },
      ticketRef: 'INC-44',
    });
    expect(await svc.resolveJitRoles('agent_1', supportAgent.roles, { workspace: 'marketplace' })).toEqual(['marketplace_super_admin']);
    expect(await svc.revokeAllForGrantee('hr_1', 'agent_1', 'offboarded: left')).toBe(2);
    expect(f.grants.every((g) => g.status === 'REVOKED' && g.revokedAt)).toBe(true);
    expect(await svc.resolveJitRoles('agent_1', supportAgent.roles, { workspace: 'marketplace' })).toEqual([]);
  });

  it('never queries the JIT table for patient tokens and caches admin lookups', async () => {
    await svc.resolveJitRoles('patient_1', patient.roles);
    await svc.resolveJitRoles('patient_1', patient.roles);
    expect(f.calls()).toBe(0);
    await svc.resolveJitRoles('agent_1', supportAgent.roles);
    await svc.resolveJitRoles('agent_1', supportAgent.roles);
    expect(f.calls()).toBe(1);
  });
});
