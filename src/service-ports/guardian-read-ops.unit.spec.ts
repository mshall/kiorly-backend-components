import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { guardianMayShare, type DependantLike } from '../passport/passport-core';
import { PatientService } from '../patient/patient.service';
import { PORT_DEFS } from '../common/ports/port-definitions';
import { PortRegistry } from './port-registry';
import { SharedPortHandlers } from './shared-port-handlers';
import { GUARDIAN_DEPENDANTS_MAX, DEPENDANTS_LIVE_MAX } from '../patient/guardian-read-ops';

/**
 * AH-C2 P12-12a (W981): guardian read ops G1 to G4 on the patient-identity port.
 * FIXTURE_TESTED: synthetic ids only (g-synth-N, dep-synth-N), an in-memory Dependant table, no database, no network, no real data.
 * Binding condition C-1 (Kimi, adf7b19ee): G1 `linked` = row exists with the guardian sub and deletedAt null, REGARDLESS of expiry; `expired` = linked and expiresAt <= owner now.
 */
const NOW = new Date('2026-12-28T10:00:00.000Z');
const H = 3600_000;
interface Row { id: string; guardianSub: string; relationship: string; expiresAt: Date | null; deletedAt: Date | null; createdAt: Date; nameEn?: string; dateOfBirth?: Date }
const row = (o: Partial<Row> & { id: string }): Row => ({ guardianSub: 'g-synth-1', relationship: 'CHILD', expiresAt: new Date(NOW.getTime() + 1000 * H), deletedAt: null, createdAt: new Date(NOW.getTime() - 1000 * H), nameEn: 'Synthetic Minor', dateOfBirth: new Date('2015-01-01'), ...o });

/** Minimal in-memory `dependant` delegate: evaluates exactly the where shapes the four ops and the existing sites use ({id, guardianSub, deletedAt:null}, {guardianSub, createdAt:{gt}}, {id:{in}}). */
const delegate = (rows: Row[]) => {
  const match = (r: Row, w: Record<string, unknown> = {}): boolean => Object.entries(w).every(([k, v]) => {
    const cur = (r as unknown as Record<string, unknown>)[k];
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      const o = v as { gt?: Date; in?: unknown[] };
      if (o.gt) return cur instanceof Date && cur > o.gt;
      if (o.in) return o.in.includes(cur);
      return false;
    }
    return cur === v;
  });
  const project = (r: Row, sel?: Record<string, boolean>) => (sel ? Object.fromEntries(Object.keys(sel).filter((k) => sel[k]).map((k) => [k, (r as unknown as Record<string, unknown>)[k]])) : r);
  const calls: Array<{ op: string; args: unknown }> = [];
  return {
    calls,
    findFirst: async (a: { where?: Record<string, unknown>; select?: Record<string, boolean> }) => { calls.push({ op: 'findFirst', args: a }); const r = rows.find((x) => match(x, a.where)); return r ? project(r, a.select) : null; },
    count: async (a: { where?: Record<string, unknown> }) => { calls.push({ op: 'count', args: a }); return rows.filter((x) => match(x, a.where)).length; },
    findMany: async (a: { where?: Record<string, unknown>; select?: Record<string, boolean>; orderBy?: unknown; take?: number }) => { calls.push({ op: 'findMany', args: a }); const m = rows.filter((x) => match(x, a.where)).sort((p, q) => p.createdAt.getTime() - q.createdAt.getTime() || p.id.localeCompare(q.id)).slice(0, a.take ?? Infinity); return m.map((r) => project(r, a.select)); },
  };
};
const service = (rows: Row[]) => { const d = delegate(rows); return { d, svc: new PatientService({ dependant: d } as never, undefined as never, undefined as never, undefined as never, undefined as never, undefined as never) }; };
const handlers = (rows: Row[]) => {
  const { svc, d } = service(rows);
  const registry = new PortRegistry();
  new SharedPortHandlers(registry, svc as never, {} as never, {} as never, {} as never).onModuleInit();
  return { d, call: (op: string, input: unknown) => Promise.resolve(registry.get('patient-identity', op as never)(input as never, {} as never)) };
};
const refusedWith = async (p: Promise<unknown>, status: number) => { await expect(p).rejects.toMatchObject({ status }); };

beforeEach(() => { jest.useFakeTimers(); jest.setSystemTime(NOW); });
afterEach(() => { jest.useRealTimers(); });

describe('the four ops are declared read only on the SHARED patient-identity port', () => {
  it('declares guardianFacts, guardianSummary, dependantsLive, guardianDependantIds with mutating false and keeps the old four', () => {
    const ops = PORT_DEFS['patient-identity'].ops as Record<string, { mutating: boolean }>;
    for (const n of ['guardianFacts', 'guardianSummary', 'dependantsLive', 'guardianDependantIds']) expect(ops[n]).toMatchObject({ mutating: false });
    expect(Object.keys(ops)).toEqual(expect.arrayContaining(['resolveSubject', 'resolveSubjects', 'consentCheck', 'guardianCheck']));
  });
});

describe('G1 guardianFacts: definition pinned by condition C-1', () => {
  const rows = [
    row({ id: 'dep-synth-1' }),                                                                  // live
    row({ id: 'dep-synth-2', expiresAt: new Date(NOW.getTime() - 1) }),                          // expired
    row({ id: 'dep-synth-3', expiresAt: new Date(NOW.getTime()) }),                              // expiresAt == now: expired (assertGuardian uses <=)
    row({ id: 'dep-synth-4', deletedAt: new Date(NOW.getTime() - H) }),                          // deleted
    row({ id: 'dep-synth-5', guardianSub: 'g-synth-2' }),                                        // other guardian
    row({ id: 'dep-synth-6', expiresAt: null }),                                                 // no expiry
    row({ id: 'dep-synth-7', expiresAt: new Date(NOW.getTime() + 1) }),                          // one ms before expiry: live
  ];
  const facts = (dependantId: unknown, sub: unknown = 'g-synth-1') => handlers(rows).call('guardianFacts', { sub, dependantId });
  it('live link: linked, not expired, OK', async () => { expect(await facts('dep-synth-1')).toEqual({ linked: true, expired: false, code: 'OK' }); });
  it('expired link stays LINKED (D2 needs 403 expired, not 404) and is expired; boundary expiresAt == now is expired, one ms earlier is live', async () => {
    expect(await facts('dep-synth-2')).toEqual({ linked: true, expired: true, code: 'GUARDIAN_ACCESS_EXPIRED' });
    expect(await facts('dep-synth-3')).toEqual({ linked: true, expired: true, code: 'GUARDIAN_ACCESS_EXPIRED' });
    expect(await facts('dep-synth-7')).toEqual({ linked: true, expired: false, code: 'OK' });
  });
  it('no expiry is live; deleted, other guardian and unknown id are all NOT_GUARDIAN with expired false (nothing distinguishes them)', async () => {
    expect(await facts('dep-synth-6')).toEqual({ linked: true, expired: false, code: 'OK' });
    for (const id of ['dep-synth-4', 'dep-synth-5', 'dep-unknown']) expect(await facts(id)).toEqual({ linked: false, expired: false, code: 'NOT_GUARDIAN' });
  });
  it('fails closed without a read on a missing or non-string subject or dependantId', async () => {
    const t = handlers(rows);
    for (const i of [{}, { sub: 'g-synth-1' }, { dependantId: 'dep-synth-1' }, { sub: '', dependantId: 'dep-synth-1' }, { sub: 'g-synth-1', dependantId: '  ' }, { sub: 7, dependantId: 'dep-synth-1' }, { sub: 'g-synth-1', dependantId: {} }]) {
      expect(await t.call('guardianFacts', i)).toEqual({ linked: false, expired: false, code: 'NOT_GUARDIAN' });
    }
    expect(t.d.calls).toHaveLength(0);
  });
  it('reads only the columns it needs (expiresAt): no name, no date of birth, no relationship is selected or returned', async () => {
    const t = handlers(rows);
    const r = await t.call('guardianFacts', { sub: 'g-synth-1', dependantId: 'dep-synth-1' });
    expect(Object.keys(r as object).sort()).toEqual(['code', 'expired', 'linked']);
    expect(JSON.stringify(r)).not.toMatch(/Synthetic|2015|CHILD|expiresAt/);
    expect(t.d.calls[0]!.args).toMatchObject({ where: { id: 'dep-synth-1', guardianSub: 'g-synth-1', deletedAt: null }, select: { expiresAt: true } });
  });
  it('an unexpected read failure propagates (never a guess)', async () => {
    const registry = new PortRegistry();
    const svc = new PatientService({ dependant: { findFirst: async () => { throw new Error('db down'); } } } as never, undefined as never, undefined as never, undefined as never, undefined as never, undefined as never);
    new SharedPortHandlers(registry, svc as never, {} as never, {} as never, {} as never).onModuleInit();
    await expect(Promise.resolve(registry.get('patient-identity', 'guardianFacts')({ sub: 'g-synth-1', dependantId: 'dep-synth-1' } as never, {} as never))).rejects.toThrow('db down');
  });
});

describe('equality fixture: one decision across assertGuardian, guardianCheck, guardianMayShare, the inline filter and G1', () => {
  const table = [
    row({ id: 'dep-synth-1' }), row({ id: 'dep-synth-2', expiresAt: new Date(NOW.getTime() - 1) }), row({ id: 'dep-synth-3', expiresAt: new Date(NOW.getTime()) }),
    row({ id: 'dep-synth-4', deletedAt: new Date(NOW.getTime() - H) }), row({ id: 'dep-synth-5', guardianSub: 'g-synth-2' }), row({ id: 'dep-synth-6', expiresAt: null }),
    row({ id: 'dep-synth-7', expiresAt: new Date(NOW.getTime() + 1) }),
  ];
  const cases: Array<[string, string, string]> = [
    ['exists', 'dep-synth-1', 'g-synth-1'], ['expired', 'dep-synth-2', 'g-synth-1'], ['expires at now', 'dep-synth-3', 'g-synth-1'], ['deleted', 'dep-synth-4', 'g-synth-1'],
    ['wrong guardian (row owner)', 'dep-synth-5', 'g-synth-1'], ['row of the other guardian, right actor', 'dep-synth-5', 'g-synth-2'], ['no expiry', 'dep-synth-6', 'g-synth-1'],
    ['one ms before expiry', 'dep-synth-7', 'g-synth-1'], ['unknown id', 'dep-unknown', 'g-synth-1'], ['unknown guardian', 'dep-synth-1', 'g-synth-9'],
  ];
  for (const [name, depId, actor] of cases) {
    it(`${name}: every implementation decides the same`, async () => {
      const t = handlers(table); const { svc } = service(table);
      // 1. the existing assertGuardian (the guardianCheck source)
      let assertCode = 'OK';
      try { await svc.assertGuardian(actor, depId); } catch (e) { assertCode = (e as { code: string }).code; }
      // 2. the existing guardianCheck port op
      const check = (await t.call('guardianCheck', { sub: actor, dependantId: depId })) as { allowed: boolean };
      // 3. the inline Marketplace filter {id, guardianSub, deletedAt:null} (D9, D12, D16 decide on existence only) and D2's expiry split
      const inline = table.find((r) => r.id === depId && r.guardianSub === actor && r.deletedAt === null) ?? null;
      const inlineExpired = !!inline && !!inline.expiresAt && inline.expiresAt <= NOW;
      // 4. guardianMayShare over the same row (B1, B3, B5 decide on this)
      const dep = table.find((r) => r.id === depId) ?? null;
      const share = guardianMayShare(dep as DependantLike | null, actor, NOW);
      // G1
      const g1 = (await t.call('guardianFacts', { sub: actor, dependantId: depId })) as { linked: boolean; expired: boolean; code: string };
      expect(g1.code).toBe(assertCode);                                   // same reason code as assertGuardian
      expect(g1.linked && !g1.expired).toBe(check.allowed);               // guardianCheck stays linked && !expired
      expect(g1.linked).toBe(!!inline);                                   // linked is the inline filter, expiry ignored (C-1)
      expect(g1.expired).toBe(inlineExpired);                             // expired is the D2 split
      expect(g1.linked && !g1.expired).toBe(share.allowed);               // guardianMayShare agrees on the decision
      if (share.allowed) expect(share.code).toBe('OK');
    });
  }
  it('documented divergence: guardianMayShare also refuses a link that has not started (createdAt after now); G1 and assertGuardian do not read createdAt', async () => {
    const future = [row({ id: 'dep-synth-8', createdAt: new Date(NOW.getTime() + H) })];
    const g1 = (await handlers(future).call('guardianFacts', { sub: 'g-synth-1', dependantId: 'dep-synth-8' })) as { linked: boolean; expired: boolean };
    expect(g1).toMatchObject({ linked: true, expired: false });
    await expect(service(future).svc.assertGuardian('g-synth-1', 'dep-synth-8')).resolves.toBeDefined();
    expect(guardianMayShare(future[0] as DependantLike, 'g-synth-1', NOW).allowed).toBe(false); // UNVERIFIED in production: createdAt is set by the database default, so it is never in the future
  });
});

describe('G2 guardianSummary', () => {
  const rows = [
    row({ id: 'dep-synth-1', createdAt: new Date('2026-01-01T00:00:00Z') }), row({ id: 'dep-synth-2', createdAt: new Date('2026-06-01T00:00:00Z') }),
    row({ id: 'dep-synth-3', createdAt: new Date('2026-06-01T00:00:00Z'), deletedAt: new Date('2026-07-01T00:00:00Z') }), row({ id: 'dep-synth-4', guardianSub: 'g-synth-2', createdAt: new Date('2026-06-02T00:00:00Z') }),
  ];
  it('count is every row of the guardian (D4 does not filter deletedAt today); countSince is createdAt strictly after since (D3 uses gt)', async () => {
    const t = handlers(rows);
    expect(await t.call('guardianSummary', { sub: 'g-synth-1' })).toEqual({ count: 3 });
    expect(await t.call('guardianSummary', { sub: 'g-synth-1', since: '2026-06-01T00:00:00.000Z' })).toEqual({ count: 3, countSince: 0 });
    expect(await t.call('guardianSummary', { sub: 'g-synth-1', since: '2026-05-31T23:59:59.999Z' })).toEqual({ count: 3, countSince: 2 });
    expect(await t.call('guardianSummary', { sub: 'g-synth-2' })).toEqual({ count: 1 });
    expect(await t.call('guardianSummary', { sub: 'g-nobody' })).toEqual({ count: 0 });
  });
  it('a blank sub is zero without a read; a bad since is a 400 without a read', async () => {
    const t = handlers(rows);
    for (const sub of [undefined, '', '  ', 7]) expect(await t.call('guardianSummary', { sub })).toEqual({ count: 0 });
    for (const since of ['not-a-date', 7, {}, '']) await refusedWith(t.call('guardianSummary', { sub: 'g-synth-1', since }), 400);
    expect(t.d.calls).toHaveLength(0);
  });
  it('returns only counts', async () => { expect(JSON.stringify(await handlers(rows).call('guardianSummary', { sub: 'g-synth-1', since: '2026-01-01T00:00:00Z' }))).not.toMatch(/dep-synth|Synthetic/); });
});

describe('G3 dependantsLive', () => {
  const rows = [row({ id: 'dep-synth-1' }), row({ id: 'dep-synth-2', expiresAt: new Date(NOW.getTime() - 1) }), row({ id: 'dep-synth-3', deletedAt: new Date(NOW.getTime() - H) }), row({ id: 'dep-synth-4', expiresAt: null }), row({ id: 'dep-synth-5', guardianSub: 'g-synth-2' })];
  it('live = exists, not deleted, not expired (the exact rule of reward-expiry endLeftMembers); unknown is not live; one answer per position, duplicates included', async () => {
    const r = await handlers(rows).call('dependantsLive', { ids: ['dep-synth-1', 'dep-synth-2', 'dep-synth-3', 'dep-unknown', 'dep-synth-4', 'dep-synth-1', 'dep-synth-5'] });
    expect(r).toEqual({ items: [{ id: 'dep-synth-1', live: true }, { id: 'dep-synth-2', live: false }, { id: 'dep-synth-3', live: false }, { id: 'dep-unknown', live: false }, { id: 'dep-synth-4', live: true }, { id: 'dep-synth-1', live: true }, { id: 'dep-synth-5', live: true }] });
  });
  it('one read for the whole batch, selecting only liveness columns', async () => {
    const t = handlers(rows); await t.call('dependantsLive', { ids: ['dep-synth-1', 'dep-synth-2'] });
    expect(t.d.calls).toHaveLength(1);
    expect(t.d.calls[0]!.args).toMatchObject({ select: { id: true, expiresAt: true, deletedAt: true } });
    expect(Object.keys((t.d.calls[0]!.args as { select: object }).select).sort()).toEqual(['deletedAt', 'expiresAt', 'id']);
  });
  it('cap is the literal 100; empty, non-array, over the cap, a non-string or blank id is a 400 with no read (never a partial answer)', async () => {
    expect(DEPENDANTS_LIVE_MAX).toBe(100);
    const t = handlers(rows);
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `dep-synth-${i}`);
    for (const bad of [undefined, null, 'a', {}, [], ids(101), ['dep-synth-1', 7], ['dep-synth-1', ''], ['dep-synth-1', '  ']]) await refusedWith(t.call('dependantsLive', { ids: bad }), 400);
    expect(t.d.calls).toHaveLength(0);
    await expect(t.call('dependantsLive', { ids: ids(100) })).resolves.toBeDefined();
  });
});

describe('G4 guardianDependantIds', () => {
  const rows = [
    row({ id: 'dep-synth-1', createdAt: new Date('2026-01-01T00:00:00Z') }), row({ id: 'dep-synth-2', createdAt: new Date('2026-02-01T00:00:00Z'), expiresAt: new Date(NOW.getTime() - 1) }),
    row({ id: 'dep-synth-3', createdAt: new Date('2026-03-01T00:00:00Z'), deletedAt: new Date('2026-04-01T00:00:00Z') }), row({ id: 'dep-synth-4', guardianSub: 'g-synth-2' }),
  ];
  it('returns the guardian links that are not deleted (the D13 filter) as opaque ids with an expired flag, oldest first; nothing else', async () => {
    const r = await handlers(rows).call('guardianDependantIds', { sub: 'g-synth-1' });
    expect(r).toEqual({ items: [{ id: 'dep-synth-1', expired: false }, { id: 'dep-synth-2', expired: true }] });
    expect(JSON.stringify(r)).not.toMatch(/Synthetic|2015|CHILD|g-synth/);
  });
  it('unknown or blank guardian: empty list (blank without a read)', async () => {
    const t = handlers(rows);
    expect(await t.call('guardianDependantIds', { sub: 'g-nobody' })).toEqual({ items: [] });
    for (const sub of [undefined, '', '  ', 7]) expect(await t.call('guardianDependantIds', { sub })).toEqual({ items: [] });
    expect(t.d.calls).toHaveLength(1);
  });
  it('refuses on truncation instead of answering a partial list of authorised ids (413-class refusal, never a silent cut)', async () => {
    expect(GUARDIAN_DEPENDANTS_MAX).toBe(100);
    const many = Array.from({ length: 101 }, (_, i) => row({ id: `dep-synth-${String(i).padStart(3, '0')}`, createdAt: new Date(2026, 0, 1, 0, i) }));
    await refusedWith(handlers(many).call('guardianDependantIds', { sub: 'g-synth-1' }), 413);
    await expect(handlers(many.slice(0, 100)).call('guardianDependantIds', { sub: 'g-synth-1' })).resolves.toMatchObject({ items: expect.any(Array) });
    expect(((await handlers(many.slice(0, 100)).call('guardianDependantIds', { sub: 'g-synth-1' })) as { items: unknown[] }).items).toHaveLength(100);
  });
});
