/**
 * W518: the store on the policy-governance core 1.2.0 (workspace merge f7266dcc) against a REAL PostgreSQL. The early end of a version lives in the append-only log (`CLOSE_WINDOW`, `closesAt`):
 * the `closeWindow` action, the rollback / successor handover, the database guards over the shortened end. No legal value anywhere: synthetic shapes only.
 */
import * as pkg from './index';
import { A, DAY, actor, iso, runFlow, startHarness, type Harness } from './country-policy.testkit';
import { CountryPolicyError } from './country-policy-types';

const HOUR = 3_600_000; const T0 = Date.parse('2027-01-01T00:00:00.000Z');
let h: Harness;
beforeAll(async () => { h = await startHarness(); });
afterAll(async () => { await h?.drop(); });
beforeEach(() => h.clock.set(iso(T0)));

const code = async (p: Promise<unknown>): Promise<string> => { try { await p; return 'NO_ERROR'; } catch (e) { return e instanceof CountryPolicyError ? `${e.code}${e.core ? `/${e.core}` : ''}` : `OTHER:${(e as Error).message}`; } };
const ev = (le: string, asOf: string, op = 'OP_NOACT') => h.svc.evaluate('GEN', { operation: op, country: 'EG', legalEntityId: le, asOf });
const close = (id: string, at: number, over: Partial<{ ticketNo: string; reasonCode: string }> = {}, who = A.approver) => h.svc.closeWindow(who, id, { closesAt: iso(at), ticketNo: 'TICKET-CLOSE-1', reasonCode: 'ROLLBACK', ...over });
const sqlCode = async (p: Promise<unknown>): Promise<string> => { try { await p; return 'NO_ERROR'; } catch (e) { return (e as { code?: string }).code ?? `OTHER:${(e as Error).message}`; } };

describe('the evaluator is the core: no store-level wrapper', () => {
  it('evaluateGuarded is gone from the public surface', () => { expect('evaluateGuarded' in pkg).toBe(false); });
});

describe('closeWindow', () => {
  it('an approver ends an open-ended ACTIVE version early: allowed before, blocked from the instant, with no scheduler run', async () => {
    const f = await runFlow(h); const end = h.clock.now.getTime() + 2 * HOUR;
    const v = await close(f.id, end);
    expect(v.windowEnd).toBe(iso(end)); expect(v.state).toBe('ACTIVE'); expect(v.loggedState).toBe('ACTIVE');
    expect((await ev(f.le, iso(end - 1))).decision).toBe('ALLOWED');
    const at = await ev(f.le, iso(end));
    expect(at).toMatchObject({ decision: 'BLOCKED', activation: 'INACTIVE_EXPIRED', failClosedReason: 'VERSION_EXPIRED' });
    h.clock.set(iso(end)); expect((await h.svc.view(f.id)).state).toBe('EXPIRED');
  });
  it('closing at exactly now is allowed and takes effect at once; the end never moves later, never equals the current end', async () => {
    const f = await runFlow(h, { to: T0 + 10 * HOUR }); const now = h.clock.now.getTime();
    expect(await code(close(f.id, T0 + 10 * HOUR))).toBe('GUARD_FAILED/WINDOW_INVALID');
    expect(await code(close(f.id, T0 + 11 * HOUR))).toBe('GUARD_FAILED/WINDOW_INVALID');
    expect(await code(close(f.id, now - 1))).toBe('GUARD_FAILED/WINDOW_INVALID');
    expect(await code(close(f.id, T0 + 10 * HOUR - 1))).toBe('NO_ERROR');
    expect(await code(close(f.id, T0 + 10 * HOUR - 1))).toBe('GUARD_FAILED/WINDOW_INVALID');
    expect(await code(close(f.id, T0 + 9 * HOUR))).toBe('NO_ERROR');
    expect((await h.svc.view(f.id)).windowEnd).toBe(iso(T0 + 9 * HOUR));
    expect(await code(close(f.id, T0 + 9 * HOUR + 1))).toBe('GUARD_FAILED/WINDOW_INVALID');
    expect(await code(close(f.id, now))).toBe('NO_ERROR');
    expect((await ev(f.le, iso(now))).decision).toBe('BLOCKED');
    expect((await h.svc.view(f.id)).windowEnd).toBe(iso(now));
  });
  it('one approver with fresh step-up, a ticket and a reason; RBAC and agents are refused', async () => {
    const f = await runFlow(h); const end = h.clock.now.getTime() + HOUR;
    expect(await code(close(f.id, end, {}, actor('u-approver', 'approver', { mfaFresh: false })))).toBe('GUARD_FAILED/MFA_REQUIRED');
    expect(await code(close(f.id, end, { ticketNo: '' }))).toBe('GUARD_FAILED/TICKET_REQUIRED');
    expect(await code(close(f.id, end, { reasonCode: ' ' }))).toBe('GUARD_FAILED/REASON_REQUIRED');
    expect(await code(close(f.id, end, {}, A.author))).toBe('FORBIDDEN');
    expect(await code(close(f.id, end, {}, A.suspender))).toBe('FORBIDDEN');
    expect(await code(close(f.id, end, {}, { ...A.approver, kind: 'AGENT' }))).toBe('AGENT_NOT_ALLOWED');
    expect(await code(close(f.id, end, {}, { ...A.sys }))).toBe('AGENT_NOT_ALLOWED');
    expect(await code(h.svc.closeWindow(A.approver, f.id, { closesAt: 'tomorrow', ticketNo: 'T-1', reasonCode: 'R' }))).toBe('VALUE_INVALID');
    expect((await h.svc.view(f.id)).windowEnd).toBeUndefined();
  });
  it('only an ACTIVE or SUSPENDED version can be closed: a draft, a scheduled and a lapsed-by-time version cannot', async () => {
    const d = await runFlow(h, { through: 'draft' }); const s = await runFlow(h, { through: 'scheduled', from: T0 + 5 * HOUR });
    expect(await code(close(d.id, T0 + 3 * HOUR))).toBe('GUARD_FAILED/TRANSITION_NOT_ALLOWED');
    expect(await code(close(s.id, T0 + 6 * HOUR))).toBe('GUARD_FAILED/TRANSITION_NOT_ALLOWED');
    const e = await runFlow(h, { to: T0 + 3 * HOUR }); h.clock.set(iso(T0 + 4 * HOUR));
    expect(await code(close(e.id, T0 + 5 * HOUR))).toBe('GUARD_FAILED/TRANSITION_NOT_ALLOWED');
    expect(await code(close('00000000-0000-0000-0000-000000000000', T0 + 5 * HOUR))).toBe('NOT_FOUND');
  });
  it('a SUSPENDED version can be closed and stays suspended until its end, then expires', async () => {
    const f = await runFlow(h); await h.svc.suspend(A.suspender, f.id, 'INCIDENT'); const end = h.clock.now.getTime() + 3 * HOUR;
    await close(f.id, end);
    expect((await ev(f.le, iso(end - 1)))).toMatchObject({ decision: 'BLOCKED', activation: 'INACTIVE_SUSPENDED' });
    expect((await ev(f.le, iso(end)))).toMatchObject({ decision: 'BLOCKED', activation: 'INACTIVE_EXPIRED' });
  });
  it('the event is hash-chained, carries closesAt, normalises the instant, is audited, and the set verifies', async () => {
    const f = await runFlow(h); const setId = (await h.svc.view(f.id)).setId; const end = h.clock.now.getTime() + 2 * HOUR;
    const noMs = new Date(end).toISOString().replace('.000Z', 'Z');
    await h.svc.closeWindow(A.approver, f.id, { closesAt: noMs, ticketNo: 'TICKET-CLOSE-9', reasonCode: 'ROLLBACK', reasonText: 'successor takes over' });
    const hist = await h.svc.history(A.reader, f.id); const e = hist.events[hist.events.length - 1]!;
    expect(e).toMatchObject({ event: 'CLOSE_WINDOW', from: 'ACTIVE', to: 'ACTIVE', closesAt: iso(end), role: 'APPROVER', actorId: A.approver.id, reasonCode: 'ROLLBACK' });
    expect(hist.audit.some((a) => a.event === 'CLOSE_WINDOW' && a.reasonCode === 'ROLLBACK')).toBe(true);
    expect(await h.svc.verifyIntegrity(setId)).toEqual({ ok: true, problems: [] });
    expect((await h.svc.view(f.id)).windowEnd).toBe(iso(end));
  });
});

describe('rollback and successor handover: close the old version at the successor start, schedule, activate, SUPERSEDE', () => {
  it('without a close the successor cannot be scheduled; after the close it takes over at the exact instant, by sweep', async () => {
    const v1 = await runFlow(h, { values: { 'x.legal': { days: 30 } } }); const X = h.clock.now.getTime() + 4 * HOUR;
    const v2 = await runFlow(h, { le: v1.le, through: 'approved', from: X, values: { 'x.legal': { days: 14 } }, supersedesId: v1.id });
    expect(await code(h.svc.schedule(A.approver, v2.id))).toBe('GUARD_FAILED/VERSION_CONFLICT');
    await close(v1.id, X);
    await h.svc.schedule(A.approver, v2.id);
    const days = async (t: number) => (await ev(v1.le, iso(t))).values['x.legal']?.value;
    expect(await days(X - 1)).toEqual({ days: 30 }); expect(await days(X)).toEqual({ days: 14 });
    h.clock.set(iso(X - HOUR)); expect((await h.svc.sweep(A.sys, { domain: 'GEN' })).activated).not.toContain(v2.id);
    h.clock.set(iso(X)); const s = await h.svc.sweep(A.sys, { domain: 'GEN' });
    expect(s.activated).toContain(v2.id); expect(s.superseded).toContain(v1.id);
    expect((await h.svc.view(v1.id)).loggedState).toBe('SUPERSEDED'); expect((await h.svc.view(v2.id)).state).toBe('ACTIVE');
    expect(await days(X + HOUR)).toEqual({ days: 14 });
    expect(await h.svc.verifyIntegrity((await h.svc.view(v1.id)).setId)).toEqual({ ok: true, problems: [] });
  });
  it('an approver activating the successor supersedes the closed predecessor too', async () => {
    const v1 = await runFlow(h); const X = h.clock.now.getTime() + 2 * HOUR;
    const v2 = await runFlow(h, { le: v1.le, through: 'approved', from: X, values: { 'x.legal': { days: 7 } } });
    await close(v1.id, X); await h.svc.schedule(A.approver, v2.id);
    h.clock.set(iso(X + 1000)); await h.svc.activate(A.approver, v2.id);
    expect((await h.svc.view(v1.id)).loggedState).toBe('SUPERSEDED'); expect((await h.svc.view(v2.id)).state).toBe('ACTIVE');
    expect((await ev(v1.le, iso(X + 1000))).values['x.legal']?.value).toEqual({ days: 7 });
  });
  it('a successor that starts AFTER the close leaves a gap that is blocked, never the old value; one that starts BEFORE it conflicts', async () => {
    const v1 = await runFlow(h); const E = h.clock.now.getTime() + 2 * HOUR;
    const late = await runFlow(h, { le: v1.le, through: 'approved', from: E + 2 * HOUR });
    await close(v1.id, E); await h.svc.schedule(A.approver, late.id);
    expect((await ev(v1.le, iso(E + HOUR))).decision).toBe('BLOCKED');
    expect((await ev(v1.le, iso(E + 2 * HOUR))).decision).toBe('ALLOWED'); // scheduled and not yet swept: the lazy rule already answers ACTIVE at the successor's own start
    const early = await runFlow(h, { le: v1.le, through: 'approved', from: E - HOUR });
    expect(await code(h.svc.schedule(A.approver, early.id))).toBe('GUARD_FAILED/VERSION_CONFLICT');
  });
});

describe('database guards over the shortened end (proposal SQL)', () => {
  const evRow = (versionId: string, seq: number, event: string, closesAt: string | null, at = iso(T0)) => h.pool.query(
    `INSERT INTO "CountryPolicyEvent" ("versionId","seq","event","fromState","toState","at","actorId","role","reasonCode","parameterKey","prevHash","hash","closesAt") VALUES ($1,$2,$3,'ACTIVE','ACTIVE',$4::timestamptz,'u','APPROVER','R',NULL,'p','h',$5::timestamptz)`, [versionId, seq, event, at, closesAt]);
  const nextSeq = async (id: string) => Number((await h.pool.query(`SELECT COALESCE(MAX("seq"),0)+1 AS n FROM "CountryPolicyEvent" WHERE "versionId" = $1`, [id])).rows[0].n);
  it('a CLOSE_WINDOW row needs closesAt, and only a CLOSE_WINDOW row may carry one', async () => {
    const f = await runFlow(h); const s = await nextSeq(f.id);
    expect(await sqlCode(evRow(f.id, s, 'CLOSE_WINDOW', null))).toBe('23514');
    expect(await sqlCode(evRow(f.id, s, 'SUSPEND', iso(T0 + 5 * HOUR)))).toBe('23514');
  });
  it('the shortened end can only move earlier and never before the event itself; the cache follows the log', async () => {
    const f = await runFlow(h, { to: T0 + 10 * HOUR }); let s = await nextSeq(f.id); const cache = async () => (await h.pool.query(`SELECT "closesAt" FROM "CountryPolicyVersion" WHERE "id" = $1`, [f.id])).rows[0].closesAt as Date | null;
    expect(await cache()).toBeNull();
    expect(await sqlCode(evRow(f.id, s, 'CLOSE_WINDOW', iso(T0 + 11 * HOUR)))).toBe('23000');
    expect(await sqlCode(evRow(f.id, s, 'CLOSE_WINDOW', iso(T0 + 10 * HOUR)))).toBe('23000');
    expect(await sqlCode(evRow(f.id, s, 'CLOSE_WINDOW', iso(T0 + 30 * 60_000), iso(T0 + HOUR)))).toBe('23000');
    expect(await sqlCode(evRow(f.id, s, 'CLOSE_WINDOW', iso(T0 + 8 * HOUR)))).toBe('NO_ERROR'); s += 1;
    expect((await cache())?.toISOString()).toBe(iso(T0 + 8 * HOUR));
    expect(await sqlCode(evRow(f.id, s, 'CLOSE_WINDOW', iso(T0 + 9 * HOUR)))).toBe('23000');
    expect(await sqlCode(evRow(f.id, s, 'CLOSE_WINDOW', iso(T0 + 7 * HOUR)))).toBe('NO_ERROR');
    expect((await cache())?.toISOString()).toBe(iso(T0 + 7 * HOUR));
    expect(await sqlCode(h.pool.query(`UPDATE "CountryPolicyVersion" SET "closesAt" = $2::timestamptz WHERE "id" = $1`, [f.id, iso(T0 + 9 * HOUR)]))).toBe('23000');
    expect(await sqlCode(h.pool.query(`UPDATE "CountryPolicyVersion" SET "closesAt" = NULL WHERE "id" = $1`, [f.id]))).toBe('23000');
  });
  it('two operational versions of one set cannot overlap, and the overlap test uses the shortened end', async () => {
    const v1 = await runFlow(h); const X = h.clock.now.getTime() + 3 * HOUR;
    const v2 = await runFlow(h, { le: v1.le, through: 'approved', from: X });
    const mark = (id: string) => h.pool.query(`UPDATE "CountryPolicyVersion" SET "currentState" = 'SCHEDULED' WHERE "id" = $1`, [id]);
    expect(await sqlCode(mark(v2.id))).toBe('23P01');
    await close(v1.id, X);
    expect(await sqlCode(mark(v2.id))).toBe('NO_ERROR');
    const v3 = await runFlow(h, { le: v1.le, through: 'approved', from: X - HOUR });
    expect(await sqlCode(h.pool.query(`UPDATE "CountryPolicyVersion" SET "currentState" = 'APPROVED' WHERE "id" = $1`, [v3.id]))).toBe('NO_ERROR');
    expect(await sqlCode(h.pool.query(`UPDATE "CountryPolicyVersion" SET "currentState" = 'SCHEDULED' WHERE "id" = $1`, [v3.id]))).toBe('23P01');
  });
  it('verifyIntegrity flags a cache that disagrees with the log', async () => {
    const f = await runFlow(h); await close(f.id, h.clock.now.getTime() + HOUR);
    const setId = (await h.svc.view(f.id)).setId;
    expect((await h.svc.verifyIntegrity(setId)).ok).toBe(true);
    await h.pool.query(`ALTER TABLE "CountryPolicyVersion" DISABLE TRIGGER "CountryPolicyVersion_fixed"`);
    try { await h.pool.query(`UPDATE "CountryPolicyVersion" SET "closesAt" = "closesAt" + interval '1 hour' WHERE "id" = $1`, [f.id]); } finally { await h.pool.query(`ALTER TABLE "CountryPolicyVersion" ENABLE TRIGGER "CountryPolicyVersion_fixed"`); }
    expect((await h.svc.verifyIntegrity(setId)).problems).toContain(`WINDOW_END_CACHE:${f.id}`);
  });
});

void DAY;
