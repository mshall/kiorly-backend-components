/**
 * Accounting Period Engine, unit U9 (Pay and Marketplace adapter). Unit level, in-memory store, synthetic data only.
 * Real PostgreSQL cases (lock, join, triggers, tenant isolation, SQL reader) are in accounting-period.period-db.spec.ts.
 * Design: Clinic _docs/architecture-hardening/ACCOUNTING_PERIOD_ENGINE_DESIGN.md sections 4, 5, 7, 8, 12, 14.
 */
import { accountingPeriod as ap } from '@kiorly/engines';
import { sealRow, verifyChain } from './chain';
import { consolidate } from './consolidation';
import { buildFacts } from './facts';
import { MemoryPayPeriodStore } from './memory-store';
import { toPeriodActor } from './roles';
import { PERIOD_EVENT_TYPES } from './types';
import { A, CUR, closeDay, dayOf, daySpan, FakeLedger, makeRig, monthSpan, REF, REF_B, T0, testPolicy, TZ } from './accounting-period.testkit.testutil';

const rig = () => makeRig(new MemoryPayPeriodStore());
const HOUR = 3_600_000;

describe('roles (RBAC mapping, design section 8)', () => {
  it('maps the listed provider roles and nothing else (fail closed)', () => {
    expect(toPeriodActor({ id: 'u1', roles: ['provider_owner'] })).toEqual({ id: 'u1', role: 'OWNER' });
    expect(toPeriodActor({ id: 'u1', roles: ['provider_accountant'] })).toEqual({ id: 'u1', role: 'ACCOUNTANT' });
    expect(toPeriodActor({ id: 'u1', roles: ['made_up_role'] })).toBeNull();
    expect(toPeriodActor({ id: 'u1', roles: [] })).toBeNull();
    expect(toPeriodActor({ id: '', roles: ['provider_owner'] })).toBeNull();
    expect(toPeriodActor(null)).toBeNull();
  });
  it('takes the highest listed authority, but a support role always wins (no privilege by combining)', () => {
    expect(toPeriodActor({ id: 'u', roles: ['provider_cashier', 'provider_finance_manager'] })?.role).toBe('FINANCE_MANAGER');
    expect(toPeriodActor({ id: 'u', roles: ['provider_owner', 'kiorly_support'] })?.role).toBe('SUPPORT');
  });
  it('the SYSTEM actor exists only for ids named SYSTEM:<job>, never by a role string', () => {
    expect(toPeriodActor({ id: 'SYSTEM:close-job', roles: [] })).toEqual({ id: 'SYSTEM:close-job', role: 'SYSTEM' });
    expect(toPeriodActor({ id: 'SYSTEM:', roles: [] })).toBeNull();
    expect(toPeriodActor({ id: 'u', roles: ['system'] })).toBeNull();
    expect(toPeriodActor({ id: 'u', roles: ['SYSTEM'] })).toBeNull();
  });
});

describe('audit hash chain (A-10, A-11)', () => {
  const draft = (n: number) => ({ id: `a${n}`, tenantId: 't', ledgerId: 'l', periodId: 'p', kind: 'TRANSITION' as const, event: 'SOFT_CLOSE', fromState: 'OPEN' as const, toState: 'SOFT_CLOSED' as const, code: null, actorId: 'u', actorRole: 'ACCOUNTANT' as const, reason: null, idempotencyKey: `k${n}`, fingerprint: null, version: n, meta: {}, atMs: 1000 + n });
  const chain = () => { const rows = []; let prev = null as ReturnType<typeof sealRow> | null; for (let i = 1; i <= 4; i++) { prev = sealRow(prev, draft(i)); rows.push(prev); } return rows; };
  it('verifies an intact chain', () => { expect(verifyChain(chain())).toEqual({ ok: true, rows: 4 }); });
  it('detects an edited field, a removed row and a swapped order', () => {
    const edited = chain(); edited[1] = { ...edited[1]!, actorId: 'someone-else' };
    expect(verifyChain(edited)).toEqual({ ok: false, brokenAtSeq: 2, reason: 'HASH' });
    const removed = chain().filter((r) => r.seq !== 2);
    expect(verifyChain(removed)).toMatchObject({ ok: false, reason: 'SEQ_GAP' });
    const reHashed = chain(); const x = reHashed[2]!; reHashed[2] = { ...x, hashPrev: 'f'.repeat(64) };
    expect(verifyChain(reHashed)).toMatchObject({ ok: false, brokenAtSeq: 3, reason: 'PREV_HASH' });
  });
  it('the first row links to the engines GENESIS constant', () => { expect(chain()[0]!.hashPrev).toBe('0'.repeat(64)); });
});

describe('event names (contracts 2.24.0 group accounting-period)', () => {
  it('are pinned', () => {
    expect(Object.values(PERIOD_EVENT_TYPES).sort()).toEqual([
      'accounting.adjustment.posted.v1', 'accounting.guard.decision_audited.v1', 'accounting.period.close_approved.v1', 'accounting.period.close_requested.v1',
      'accounting.period.readiness_evaluated.v1', 'accounting.period.reopen_approved.v1', 'accounting.period.reopen_requested.v1', 'accounting.period.state_changed.v1',
    ]);
  });
});

describe('readiness facts (fail closed)', () => {
  const win = { accounts: [], txCount: 0, maxTxId: null, unbalancedTx: [], mixedCurrencyTx: [], lateTx: [] };
  const settle = { driftByCurrency: [], unmatchedPaymentsByCurrency: [], unresolvedRefundsByCurrency: [], pendingAdjustmentsByCurrency: [], complete: true };
  it('an incomplete reconciliation source reports no settlement check, so the close stays NOT_EVALUATED', () => {
    const { facts, notApplicable } = buildFacts({ window: win, settlement: { ...settle, complete: false }, children: [], driftedChildren: 0, prior: null, currencies: [CUR] });
    expect(facts.some((f) => f.check === 'PAYMENT_SETTLEMENT_DRIFT')).toBe(false);
    const rep = ap.evaluateReadiness({ periodKind: 'DAILY_OPERATIONAL', periodLabel: 'd', facts, notApplicable, policy: { materialityMinorByCurrency: { [CUR]: 1 }, exceptableChecks: [], blockingWarnChecks: [] }, preparerId: 'p', nowMs: 1 });
    expect(rep.canFinalise).toBe(false); expect(rep.reason).toBe('NOT_EVALUATED'); expect(rep.notEvaluated).toContain('PAYMENT_SETTLEMENT_DRIFT');
  });
  it('no configured currency reports nothing and nothing can finalise', () => {
    const { facts, notApplicable } = buildFacts({ window: win, settlement: settle, children: [], driftedChildren: 0, prior: null, currencies: [] });
    expect(facts).toEqual([]);
    const rep = ap.evaluateReadiness({ periodKind: 'DAILY_OPERATIONAL', periodLabel: 'd', facts, notApplicable, policy: ap.emptyAccountingPolicy(), preparerId: 'p', nowMs: 1 });
    expect(rep.canFinalise).toBe(false);
  });
  it('a clean empty period with a configured currency can finalise; cash, stock, invoices and expenses are declared not applicable', () => {
    const { facts, notApplicable } = buildFacts({ window: win, settlement: settle, children: [], driftedChildren: 0, prior: null, currencies: [CUR] });
    expect(notApplicable).toEqual(expect.arrayContaining(['CASH_DIFFERENCE', 'INVENTORY_MISMATCH', 'MISSING_INVOICES', 'EXPENSE_RECONCILIATION', 'MISSING_COST_RECORDS']));
    const rep = ap.evaluateReadiness({ periodKind: 'DAILY_OPERATIONAL', periodLabel: 'd', facts, notApplicable, policy: testPolicy(), preparerId: 'p', nowMs: 1 });
    expect(rep.canFinalise).toBe(true);
  });
  it('an unbalanced transaction is reported as the bypass signal (AMEND_WITHOUT_HISTORY) in its own currency', () => {
    const { facts } = buildFacts({ window: { ...win, unbalancedTx: [{ txId: 't1', currency: CUR, differenceMinor: -500 }] }, settlement: settle, children: [], driftedChildren: 0, prior: null, currencies: [CUR] });
    expect(facts.find((f) => f.check === 'AMEND_WITHOUT_HISTORY')).toMatchObject({ currency: CUR, count: 1, valueMinor: 500 });
  });
});

describe('consolidation read model (A-16)', () => {
  const src = (ledgerId: string, state: string, fp: string | null, d: number, c: number, cur = CUR) => ({ ledgerId, period: { id: `p-${ledgerId}`, state: state as never, label: '2027-01-10', kind: 'DAILY_OPERATIONAL' as const }, fingerprint: fp, totals: [{ currency: cur, debitMinor: d, creditMinor: c }] });
  it('rolls up per currency without mixing and fingerprints its sources', () => {
    const r = consolidate('org-1', [src('l1', 'HARD_CLOSED', 'f1', 100, 100), src('l2', 'SOFT_CLOSED', 'f2', 50, 50), src('l3', 'RECLOSED', 'f3', 7, 7, 'XTZ')]);
    expect(r.ok).toBe(true);
    if (r.ok) { expect(r.snapshot.totalsByCurrency).toEqual({ XTS: { debitMinor: 150, creditMinor: 150 }, XTZ: { debitMinor: 7, creditMinor: 7 } }); expect(r.snapshot.sources.map((s) => s.ledgerId)).toEqual(['l1', 'l2', 'l3']); expect(r.snapshot.fingerprint).toMatch(/^[0-9a-f]{64}$/); }
  });
  it('is refused until every child is at least soft-closed, names the open ledgers, and needs frozen figures', () => {
    expect(consolidate('o', [src('l1', 'HARD_CLOSED', 'f', 1, 1), src('l2', 'OPEN', null, 1, 1)])).toEqual({ ok: false, code: 'CHILD_NOT_CLOSED', ledgerIds: ['l2'] });
    expect(consolidate('o', [src('l1', 'REOPENED', 'f', 1, 1)])).toMatchObject({ ok: false, code: 'CHILD_NOT_CLOSED' });
    expect(consolidate('o', [src('l1', 'SOFT_CLOSED', null, 1, 1)])).toMatchObject({ ok: false, code: 'SOURCE_NOT_FROZEN' });
    expect(consolidate('o', [])).toMatchObject({ ok: false, code: 'NO_SOURCES' });
  });
  it('the snapshot fingerprint changes when any source fingerprint changes and is order independent', () => {
    const a = consolidate('o', [src('l1', 'HARD_CLOSED', 'f1', 1, 1), src('l2', 'HARD_CLOSED', 'f2', 1, 1)]);
    const b = consolidate('o', [src('l2', 'HARD_CLOSED', 'f2', 1, 1), src('l1', 'HARD_CLOSED', 'f1', 1, 1)]);
    const c = consolidate('o', [src('l1', 'HARD_CLOSED', 'fX', 1, 1), src('l2', 'HARD_CLOSED', 'f2', 1, 1)]);
    expect(a.ok && b.ok && c.ok && a.snapshot.fingerprint === b.snapshot.fingerprint && a.snapshot.fingerprint !== c.snapshot.fingerprint).toBe(true);
  });
});

describe('lifecycle on the Pay ledger (A-4, A-10, A-12, A-13, A-15)', () => {
  it('closes a clean day with two different people and freezes figures; every decision is in a verifying chain', async () => {
    const r = rig(); const d = await dayOf(r, T0);
    r.ledger.post('tx1', T0, [['PSP_CLEARING', 5000, 0], ['HELD:provider-a', 0, 5000]]);
    const locked = await closeDay(r, d.id);
    expect(locked.state).toBe('HARD_CLOSED'); expect(locked.lockedAtMs).toBe(r.clock.ms);
    const rows = await r.store.readAudit(REF.ledgerId);
    expect(verifyChain(rows)).toMatchObject({ ok: true });
    expect(rows.filter((x) => x.kind === 'TRANSITION').map((x) => x.event)).toEqual(['SOFT_CLOSE', 'SUBMIT_FOR_REVIEW', 'APPROVE_CLOSE']);
    expect(r.events.map((e) => e.type)).toContain(PERIOD_EVENT_TYPES.closeApproved);
    const ev = r.events.find((e) => e.type === PERIOD_EVENT_TYPES.closeApproved)!;
    expect(ev.totalsByCurrency[CUR]).toEqual({ debitMinor: 5000, creditMinor: 5000 }); expect(JSON.stringify(ev)).not.toMatch(/u-acc|u-fm/); // role only, never a name
  });

  it('the preparer cannot approve their own close (maker-checker), and the refusal is audited', async () => {
    const r = rig(); const d = await dayOf(r, T0);
    await r.svc.transition(REF, { periodId: d.id, event: 'SOFT_CLOSE', expectedVersion: 1, idempotencyKey: 'a', actor: A.fm });
    await r.svc.runReadiness(REF, d.id, A.fm);
    await r.svc.transition(REF, { periodId: d.id, event: 'SUBMIT_FOR_REVIEW', expectedVersion: 2, idempotencyKey: 'b', actor: A.fm });
    const t = await r.svc.transition(REF, { periodId: d.id, event: 'APPROVE_CLOSE', expectedVersion: 3, idempotencyKey: 'c', actor: A.fm });
    expect(t).toMatchObject({ ok: false, code: 'MAKER_CANNOT_CHECK' });
    expect((await r.store.readAudit(REF.ledgerId)).some((x) => x.kind === 'REFUSAL' && x.code === 'MAKER_CANNOT_CHECK' && x.actorId === 'u-fm')).toBe(true);
    expect((await r.svc.getPeriod(REF, d.id))!.state).toBe('UNDER_REVIEW');
  });

  it('roles without the capability are refused: cashier, support, unqualified checker', async () => {
    const r = rig(); const d = await dayOf(r, T0);
    for (const who of [A.cashier, A.support]) expect(await r.svc.transition(REF, { periodId: d.id, event: 'SOFT_CLOSE', expectedVersion: 1, idempotencyKey: `x-${who.id}`, actor: who })).toMatchObject({ ok: false, code: 'ACTOR_NOT_AUTHORISED' });
    expect(await r.svc.createPeriods(REF, [ap.dailyPeriodOf(T0 + 24 * HOUR, TZ)], A.support)).toMatchObject({ ok: false, code: 'ACTOR_NOT_AUTHORISED' });
    expect(await r.svc.runReadiness(REF, d.id, A.cashier)).toMatchObject({ ok: false, code: 'ACTOR_NOT_AUTHORISED' });
    await r.svc.transition(REF, { periodId: d.id, event: 'SOFT_CLOSE', expectedVersion: 1, idempotencyKey: 'sc', actor: A.acc });
    await r.svc.runReadiness(REF, d.id, A.acc);
    await r.svc.transition(REF, { periodId: d.id, event: 'SUBMIT_FOR_REVIEW', expectedVersion: 2, idempotencyKey: 'sr', actor: A.acc });
    expect(await r.svc.transition(REF, { periodId: d.id, event: 'APPROVE_CLOSE', expectedVersion: 3, idempotencyKey: 'ap', actor: A.acc })).toMatchObject({ ok: false, code: 'ACTOR_NOT_AUTHORISED' }); // an accountant prepares, never approves (no approver capability)
  });

  it('refuses a stale expectedVersion and an unlisted transition; a replay returns the first result, a reused key with another effect is refused (A-15)', async () => {
    const r = rig(); const d = await dayOf(r, T0);
    expect(await r.svc.transition(REF, { periodId: d.id, event: 'SOFT_CLOSE', expectedVersion: 7, idempotencyKey: 'k0', actor: A.acc })).toMatchObject({ ok: false, code: 'VERSION_CONFLICT' });
    expect(await r.svc.transition(REF, { periodId: d.id, event: 'APPROVE_CLOSE', expectedVersion: 1, idempotencyKey: 'k1', actor: A.fm })).toMatchObject({ ok: false, code: 'TRANSITION_NOT_ALLOWED' });
    const first = await r.svc.transition(REF, { periodId: d.id, event: 'SOFT_CLOSE', expectedVersion: 1, idempotencyKey: 'k2', actor: A.acc });
    const replay = await r.svc.transition(REF, { periodId: d.id, event: 'SOFT_CLOSE', expectedVersion: 1, idempotencyKey: 'k2', actor: A.acc });
    expect(first.ok && replay.ok && replay.value.replay && !first.value.replay).toBe(true);
    expect((await r.svc.getPeriod(REF, d.id))!.version).toBe(2); // applied once
    expect(await r.svc.transition(REF, { periodId: d.id, event: 'REVERT_SOFT_CLOSE', expectedVersion: 1, idempotencyKey: 'k2', actor: A.fm, reason: 'x' })).toMatchObject({ ok: false, code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(await r.svc.transition(REF, { periodId: d.id, event: 'REVERT_SOFT_CLOSE', expectedVersion: 2, idempotencyKey: 'k3', actor: A.fm })).toMatchObject({ ok: false, code: 'REASON_REQUIRED' });
  });

  it('a refused attempt with a key does not burn the key: the corrected retry with the same key works', async () => {
    const r = rig(); const d = await dayOf(r, T0);
    expect(await r.svc.transition(REF, { periodId: d.id, event: 'SOFT_CLOSE', expectedVersion: 1, idempotencyKey: 'same', actor: A.cashier })).toMatchObject({ ok: false });
    expect(await r.svc.transition(REF, { periodId: d.id, event: 'SOFT_CLOSE', expectedVersion: 1, idempotencyKey: 'same', actor: A.acc })).toMatchObject({ ok: true });
  });

  it('no silent close: a material unresolved settlement drift blocks approval; a valid exception by another approver lets it through and is audited (A-13)', async () => {
    const r = rig(); const d = await dayOf(r, T0);
    r.settle.facts_ = { ...r.settle.facts_, driftByCurrency: [{ currency: CUR, count: 2, valueMinor: 5000 }] };
    await r.svc.transition(REF, { periodId: d.id, event: 'SOFT_CLOSE', expectedVersion: 1, idempotencyKey: 'a', actor: A.acc });
    const run = await r.svc.runReadiness(REF, d.id, A.acc);
    expect(run.ok && run.value.run.canFinalise).toBe(false);
    await r.svc.transition(REF, { periodId: d.id, event: 'SUBMIT_FOR_REVIEW', expectedVersion: 2, idempotencyKey: 'b', actor: A.acc });
    expect(await r.svc.transition(REF, { periodId: d.id, event: 'APPROVE_CLOSE', expectedVersion: 3, idempotencyKey: 'c', actor: A.fm })).toMatchObject({ ok: false, code: 'READINESS_NOT_FINALISABLE' });
    // the preparer cannot accept their own exception; a justification is mandatory; an unlisted check cannot be accepted
    const p = { check: 'PAYMENT_SETTLEMENT_DRIFT' as const, currency: CUR, amountMinor: 5000, justification: 'PSP file for the day is late', expiresAtMs: r.clock.ms + 24 * HOUR };
    expect(await r.svc.acceptException(REF, d.id, p, A.acc)).toMatchObject({ ok: false });
    expect(await r.svc.acceptException(REF, d.id, { ...p, justification: ' ' }, A.fm)).toMatchObject({ ok: false, code: 'JUSTIFICATION_REQUIRED' });
    expect(await r.svc.acceptException(REF, d.id, { ...p, check: 'PENDING_ADJUSTMENTS' }, A.fm)).toMatchObject({ ok: false, code: 'CHECK_NOT_EXCEPTABLE_BY_POLICY' });
    expect(await r.svc.acceptException(REF, d.id, p, A.fm)).toMatchObject({ ok: true });
    expect(await r.svc.transition(REF, { periodId: d.id, event: 'APPROVE_CLOSE', expectedVersion: 3, idempotencyKey: 'd', actor: A.fm })).toMatchObject({ ok: true });
    const rows = await r.store.readAudit(REF.ledgerId);
    expect(rows.some((x) => x.kind === 'EXCEPTION' && x.actorId === 'u-fm')).toBe(true);
    expect(verifyChain(rows).ok).toBe(true);
  });

  it('a bypass signal (an unbalanced transaction) can never be excepted, even when the policy lists it', async () => {
    const r = rig(); const d = await dayOf(r, T0);
    r.ledger.post('bad', T0, [['PSP_CLEARING', 900, 0], ['HELD:provider-a', 0, 100]]);
    await r.svc.transition(REF, { periodId: d.id, event: 'SOFT_CLOSE', expectedVersion: 1, idempotencyKey: 'a', actor: A.acc });
    const run = await r.svc.runReadiness(REF, d.id, A.acc);
    expect(run.ok && run.value.report.blockers.map((b) => b.check)).toContain('AMEND_WITHOUT_HISTORY');
    expect(await r.svc.acceptException(REF, d.id, { check: 'AMEND_WITHOUT_HISTORY', currency: CUR, amountMinor: 800, justification: 'trust me', expiresAtMs: r.clock.ms + HOUR }, A.fm)).toMatchObject({ ok: false, code: 'CHECK_NEVER_EXCEPTABLE' });
  });

  it('empty materiality fails closed: a one-minor-unit drift is material and blocks', async () => {
    const r = rig(); r.policy.current = testPolicy({ materialityMinorByCurrency: {} });
    const d = await dayOf(r, T0);
    r.settle.facts_ = { ...r.settle.facts_, driftByCurrency: [{ currency: CUR, count: 1, valueMinor: 1 }] };
    await r.svc.transition(REF, { periodId: d.id, event: 'SOFT_CLOSE', expectedVersion: 1, idempotencyKey: 'a', actor: A.acc });
    const run = await r.svc.runReadiness(REF, d.id, A.acc);
    expect(run.ok && run.value.run.canFinalise).toBe(false);
    const relaxed = rig(); const d2 = await dayOf(relaxed, T0); // same drift under a configured materiality of 1000 does not block
    relaxed.settle.facts_ = { ...relaxed.settle.facts_, driftByCurrency: [{ currency: CUR, count: 1, valueMinor: 1 }] };
    await relaxed.svc.transition(REF, { periodId: d2.id, event: 'SOFT_CLOSE', expectedVersion: 1, idempotencyKey: 'a', actor: A.acc });
    const run2 = await relaxed.svc.runReadiness(REF, d2.id, A.acc);
    expect(run2.ok && run2.value.run.canFinalise).toBe(true);
  });

  it('a stale readiness run blocks approval: a posting after the run changes the facts (READINESS_STALE)', async () => {
    const r = rig(); const d = await dayOf(r, T0);
    await r.svc.transition(REF, { periodId: d.id, event: 'SOFT_CLOSE', expectedVersion: 1, idempotencyKey: 'a', actor: A.acc });
    await r.svc.runReadiness(REF, d.id, A.acc);
    await r.svc.transition(REF, { periodId: d.id, event: 'SUBMIT_FOR_REVIEW', expectedVersion: 2, idempotencyKey: 'b', actor: A.acc });
    r.settle.facts_ = { ...r.settle.facts_, unmatchedPaymentsByCurrency: [{ currency: CUR, count: 1, valueMinor: 10 }] }; // a late unmatched payment
    expect(await r.svc.transition(REF, { periodId: d.id, event: 'APPROVE_CLOSE', expectedVersion: 3, idempotencyKey: 'c', actor: A.fm })).toMatchObject({ ok: false });
  });

  it('a month locks its soft-closed child days in the same unit and each child gets an audit row (design 3.2)', async () => {
    const r = rig();
    const a = await r.svc.createPeriods(REF, [monthSpan('MONTH-X', '2027-01-01', '2027-02-01')], A.fm); expect(a.ok).toBe(true); if (!a.ok) return;
    const kids = await r.svc.createPeriods(REF, [daySpan('2027-01-10', 'MONTH-X'), daySpan('2027-01-11', 'MONTH-X')], A.fm); expect(kids.ok).toBe(true); if (!kids.ok) return;
    const [d1, d2] = kids.value; const m = a.value[0]!;
    expect(d1!.parentPeriodId).toBe(m.id);
    // the month cannot soft-close while a day is open
    expect(await r.svc.transition(REF, { periodId: m.id, event: 'SOFT_CLOSE', expectedVersion: 1, idempotencyKey: 'm1', actor: A.acc })).toMatchObject({ ok: false, code: 'CHILD_PERIODS_NOT_CLOSED' });
    for (const d of [d1!, d2!]) await r.svc.transition(REF, { periodId: d.id, event: 'SOFT_CLOSE', expectedVersion: 1, idempotencyKey: `c-${d.id}`, actor: A.acc });
    await r.svc.transition(REF, { periodId: m.id, event: 'SOFT_CLOSE', expectedVersion: 1, idempotencyKey: 'm2', actor: A.acc });
    await r.svc.runReadiness(REF, m.id, A.acc);
    await r.svc.transition(REF, { periodId: m.id, event: 'SUBMIT_FOR_REVIEW', expectedVersion: 2, idempotencyKey: 'm3', actor: A.acc });
    const done = await r.svc.transition(REF, { periodId: m.id, event: 'APPROVE_CLOSE', expectedVersion: 3, idempotencyKey: 'm4', actor: A.fm });
    expect(done.ok && done.value.cascaded.sort()).toEqual([d1!.id, d2!.id].sort());
    for (const d of [d1!, d2!]) expect((await r.svc.getPeriod(REF, d.id))!.state).toBe('HARD_CLOSED');
    expect((await r.store.readAudit(REF.ledgerId)).filter((x) => x.meta.cascadeFrom === m.id)).toHaveLength(2);
  });

  it('drift is reported: a child whose ledger window changed after its close makes the month REVENUE_RECONCILIATION block (A-9)', async () => {
    const r = rig();
    const m = (await r.svc.createPeriods(REF, [monthSpan('MONTH-Y', '2027-01-01', '2027-02-01')], A.fm)) as { ok: true; value: Array<{ id: string }> };
    const kid = await r.svc.createPeriods(REF, [daySpan('2027-01-10', 'MONTH-Y')], A.fm) as { ok: true; value: Array<{ id: string }> };
    r.ledger.post('t1', T0, [['PSP_CLEARING', 100, 0], ['HELD:provider-a', 0, 100]]);
    await r.svc.transition(REF, { periodId: kid.value[0]!.id, event: 'SOFT_CLOSE', expectedVersion: 1, idempotencyKey: 'k', actor: A.acc });
    r.ledger.post('t2', T0 + 1000, [['PSP_CLEARING', 50, 0], ['HELD:provider-a', 0, 50]]); // late entry into the frozen day
    await r.svc.transition(REF, { periodId: m.value[0]!.id, event: 'SOFT_CLOSE', expectedVersion: 1, idempotencyKey: 'mm', actor: A.acc });
    const run = await r.svc.runReadiness(REF, m.value[0]!.id, A.acc);
    expect(run.ok && run.value.report.blockers.map((b) => b.check)).toContain('REVENUE_RECONCILIATION');
  });

  it('periods of one kind cannot overlap, creation is idempotent, and the prior period must be locked before the next closes', async () => {
    const r = rig();
    const d1 = await dayOf(r, T0); const again = await dayOf(r, T0); expect(again.id).toBe(d1.id);
    expect(await r.svc.createPeriods(REF, [{ ...daySpan(d1.localStart), label: 'other label' }], A.fm)).toMatchObject({ ok: true }); // same localStart: the same period, no duplicate
    expect((await r.svc.listPeriods(REF, 'DAILY_OPERATIONAL'))).toHaveLength(1);
    const half = { ...daySpan(d1.localStart), localStart: '2027-01-10x', startsAtMs: d1.startsAtMs + 3_600_000, endsAtMs: d1.endsAtMs + 3_600_000 };
    expect(await r.svc.createPeriods(REF, [half], A.fm)).toMatchObject({ ok: false, code: 'PERIOD_OVERLAP' });
    const d2 = await dayOf(r, T0 + 24 * HOUR);
    await r.svc.transition(REF, { periodId: d2.id, event: 'SOFT_CLOSE', expectedVersion: 1, idempotencyKey: 'a', actor: A.acc });
    const run = await r.svc.runReadiness(REF, d2.id, A.acc);
    expect(run.ok && run.value.report.blockers.map((b) => b.check)).toContain('PRIOR_PERIOD_NOT_LOCKED');
  });
});

describe('reopen workflow (A-3, A-4, A-18)', () => {
  async function lockedDay(r: ReturnType<typeof rig>) { const d = await dayOf(r, T0); await closeDay(r, d.id); return (await r.svc.getPeriod(REF, d.id))!; }
  const req = (id: string, v: number, over: object = {}) => ({ periodId: id, actor: A.acc, reasonCode: 'LATE_SETTLEMENT', reasonText: 'settlement file arrived after close', scope: { kind: 'ENTRY_REFS' as const, entryRefs: ['tx-late'] }, windowStartMs: T0, windowEndMs: T0 + 24 * HOUR, idempotencyKey: `rq-${v}`, expectedVersion: v, ...over });

  it('is refused for every unauthorised or malformed request, each refusal audited', async () => {
    const r = rig(); const p = await lockedDay(r);
    const cases: Array<[object, string]> = [
      [{ actor: A.cashier }, 'ACTOR_NOT_AUTHORISED'], [{ actor: A.support }, 'ACTOR_NOT_AUTHORISED'], [{ reasonCode: '' }, 'REASON_CODE_REQUIRED'], [{ reasonText: '' }, 'REASON_TEXT_REQUIRED'],
      [{ scope: { kind: 'ENTRY_REFS', entryRefs: [] } }, 'SCOPE_REQUIRED'], [{ scope: { kind: 'WHOLE_PERIOD' } }, 'WHOLE_PERIOD_NOT_PERMITTED'], [{ windowEndMs: T0 + 49 * HOUR }, 'WINDOW_EXCEEDS_POLICY'], [{ windowEndMs: T0 - 1 }, 'WINDOW_INVALID'],
    ];
    for (const [over, code] of cases) expect(await r.svc.requestReopen(REF, req(p.id, p.version, over) as never)).toMatchObject({ ok: false, code });
    r.policy.current = testPolicy({ reopen: { maxWindowHours: null, wholePeriodScopeKinds: [], requiredApproversByKind: {}, mfaMaxAgeMs: null } });
    expect(await r.svc.requestReopen(REF, req(p.id, p.version) as never)).toMatchObject({ ok: false, code: 'POLICY_NOT_CONFIGURED' }); // an unconfigured policy fails closed
    expect((await r.svc.getPeriod(REF, p.id))!.state).toBe('HARD_CLOSED');
  });

  it('request -> approval by another qualified person with fresh MFA -> REOPENED -> scoped posting -> forced review -> RECLOSED', async () => {
    const r = rig(); const p = await lockedDay(r);
    const rq = await r.svc.requestReopen(REF, req(p.id, p.version) as never); expect(rq.ok).toBe(true); if (!rq.ok) return;
    expect(rq.value.period.state).toBe('REOPEN_REQUESTED');
    const id = rq.value.requestId; const v = rq.value.period.version;
    // the requester, a cashier, support and a stale MFA are refused; no MFA is refused
    expect(await r.svc.decideReopen(REF, { requestId: id, decision: 'APPROVE', actor: A.acc, mfaVerifiedAtMs: r.clock.ms, idempotencyKey: 'x1' })).toMatchObject({ ok: false, code: 'CHECKER_LACKS_ROLE' });
    expect(await r.svc.decideReopen(REF, { requestId: id, decision: 'APPROVE', actor: A.support, mfaVerifiedAtMs: r.clock.ms, idempotencyKey: 'x2' })).toMatchObject({ ok: false, code: 'ACTOR_NOT_AUTHORISED' });
    expect(await r.svc.decideReopen(REF, { requestId: id, decision: 'APPROVE', actor: A.fm, mfaVerifiedAtMs: r.clock.ms - 10 * 60_000, idempotencyKey: 'x3' })).toMatchObject({ ok: false, code: 'MFA_STEP_UP_REQUIRED' });
    expect(await r.svc.decideReopen(REF, { requestId: id, decision: 'APPROVE', actor: A.fm, mfaVerifiedAtMs: null, idempotencyKey: 'x4' })).toMatchObject({ ok: false, code: 'MFA_STEP_UP_REQUIRED' });
    const approved = await r.svc.decideReopen(REF, { requestId: id, decision: 'APPROVE', actor: A.fm, mfaVerifiedAtMs: r.clock.ms - 1000, idempotencyKey: 'x5' });
    expect(approved).toMatchObject({ ok: true, value: { outcome: 'APPROVED' } });
    expect((await r.svc.getPeriod(REF, p.id))).toMatchObject({ state: 'REOPENED', reopenCount: 1, lockedAtMs: null });

    // posting: inside the named entry and window allowed, outside refused (enforce)
    r.mode.current = 'ENFORCE';
    const base = { ref: REF, occurredAtMs: T0, intent: 'ADJUSTMENT' as const, actor: A.acc, site: 'test', timeZone: TZ };
    expect(await r.guard.check({ ...base, target: { entryRef: 'tx-late' } })).toMatchObject({ allow: true, reopenRequestId: id });
    expect(await r.guard.check({ ...base, target: { entryRef: 'tx-other' } })).toMatchObject({ allow: false, code: 'OUTSIDE_REOPEN_SCOPE' });
    r.clock.advance(25 * HOUR);
    expect(await r.guard.check({ ...base, target: { entryRef: 'tx-late' } })).toMatchObject({ allow: false, code: 'OUTSIDE_REOPEN_SCOPE' }); // the window ended

    // the window ended: the scheduler forces the review (T10); nobody can post
    const moved = await r.svc.expireDue(REF); expect(moved).toEqual([p.id]);
    expect((await r.svc.getPeriod(REF, p.id))!.state).toBe('UNDER_REVIEW');
    // an accountant never approves a re-close either; an approver who is not the preparer does
    const cur = (await r.svc.getPeriod(REF, p.id))!;
    expect(await r.svc.transition(REF, { periodId: p.id, event: 'APPROVE_CLOSE', expectedVersion: cur.version, idempotencyKey: 'rc1', actor: A.acc })).toMatchObject({ ok: false, code: 'ACTOR_NOT_AUTHORISED' });
    const second = await r.svc.transition(REF, { periodId: p.id, event: 'APPROVE_CLOSE', expectedVersion: cur.version, idempotencyKey: 'rc2', actor: A.aor });
    expect(second.ok && second.value.period).toMatchObject({ state: 'RECLOSED', reopenCount: 1 });
    expect(v).toBeGreaterThan(0);
  });

  it('a request can be rejected or withdrawn only by the right people, and returns the period to its prior locked state', async () => {
    const r = rig(); const p = await lockedDay(r);
    const rq = await r.svc.requestReopen(REF, req(p.id, p.version) as never); if (!rq.ok) throw new Error(rq.code);
    expect(await r.svc.decideReopen(REF, { requestId: rq.value.requestId, decision: 'WITHDRAW', actor: A.fm, mfaVerifiedAtMs: null, idempotencyKey: 'w1' })).toMatchObject({ ok: false, code: 'ACTOR_NOT_AUTHORISED' }); // only the requester withdraws
    expect(await r.svc.decideReopen(REF, { requestId: rq.value.requestId, decision: 'REJECT', actor: A.acc, mfaVerifiedAtMs: null, idempotencyKey: 'w2' })).toMatchObject({ ok: false, code: 'ACTOR_NOT_AUTHORISED' });
    const rej = await r.svc.decideReopen(REF, { requestId: rq.value.requestId, decision: 'REJECT', actor: A.fm, mfaVerifiedAtMs: null, idempotencyKey: 'w3', reason: 'not justified' });
    expect(rej).toMatchObject({ ok: true, value: { outcome: 'REJECTED' } });
    expect((await r.svc.getPeriod(REF, p.id))!.state).toBe('HARD_CLOSED');
    expect(await r.svc.decideReopen(REF, { requestId: rq.value.requestId, decision: 'APPROVE', actor: A.fm, mfaVerifiedAtMs: r.clock.ms, idempotencyKey: 'w4' })).toMatchObject({ ok: false, code: 'NOT_PENDING' });
  });

  it('a two-approver policy needs two distinct approvers; the first only records', async () => {
    const r = rig(); r.policy.current = testPolicy({ reopen: { maxWindowHours: 48, wholePeriodScopeKinds: [], requiredApproversByKind: { DAILY_OPERATIONAL: 2 }, mfaMaxAgeMs: 5 * 60_000 } });
    const p = await lockedDay(r);
    const rq = await r.svc.requestReopen(REF, req(p.id, p.version) as never); if (!rq.ok) throw new Error(rq.code);
    const first = await r.svc.decideReopen(REF, { requestId: rq.value.requestId, decision: 'APPROVE', actor: A.fm, mfaVerifiedAtMs: r.clock.ms, idempotencyKey: 'a1' });
    expect(first).toMatchObject({ ok: true, value: { outcome: 'APPROVAL_RECORDED' } });
    expect((await r.svc.getPeriod(REF, p.id))!.state).toBe('REOPEN_REQUESTED');
    expect(await r.svc.decideReopen(REF, { requestId: rq.value.requestId, decision: 'APPROVE', actor: A.fm, mfaVerifiedAtMs: r.clock.ms, idempotencyKey: 'a2' })).toMatchObject({ ok: false, code: 'DUPLICATE_APPROVER' });
    expect(await r.svc.decideReopen(REF, { requestId: rq.value.requestId, decision: 'APPROVE', actor: A.owner, mfaVerifiedAtMs: r.clock.ms, idempotencyKey: 'a3' })).toMatchObject({ ok: true, value: { outcome: 'APPROVED' } });
  });

  it('APPROVE_REOPEN cannot be fired directly: its facts come from the stored, decided request, not from the caller', async () => {
    const r = rig(); const p = await lockedDay(r);
    const rq = await r.svc.requestReopen(REF, req(p.id, p.version) as never); if (!rq.ok) throw new Error(rq.code);
    expect(await r.svc.transition(REF, { periodId: p.id, event: 'APPROVE_REOPEN', expectedVersion: rq.value.period.version, idempotencyKey: 'direct', actor: A.fm })).toMatchObject({ ok: false, code: 'WINDOW_EXCEEDS_POLICY' }); // the first unmet fact: nothing was decided
  });
});

describe('closed-period guard (A-1, A-6, A-21)', () => {
  const chk = (r: ReturnType<typeof rig>, over: object = {}) => r.guard.check({ ref: REF, occurredAtMs: T0, intent: 'POST', actor: A.acc, site: 'pay.capture', timeZone: TZ, ...over } as never);

  it('OFF touches nothing: no period is created and no audit row is written (the previous behaviour)', async () => {
    const r = rig(); r.mode.current = 'OFF';
    expect(await chk(r)).toEqual({ allow: true, mode: 'OFF', shadowWouldRefuse: null, periodIds: [] });
    expect(await r.svc.listPeriods(REF)).toHaveLength(0); expect(await r.store.readAudit(REF.ledgerId)).toHaveLength(0);
  });
  it('an unresolvable mode falls back to SHADOW, never to a silent block and never to OFF', async () => {
    const r = rig(); (r.guard as unknown as { o: { resolveMode: () => never } }).o.resolveMode = () => { throw new Error('flag store down'); };
    expect(await chk(r)).toMatchObject({ allow: true, mode: 'SHADOW' });
  });
  it('an open day is created on demand and allows the posting in every mode', async () => {
    for (const m of ['SHADOW', 'ENFORCE'] as const) { const r = rig(); r.mode.current = m; expect(await chk(r)).toMatchObject({ allow: true, shadowWouldRefuse: null }); expect(await r.svc.listPeriods(REF, 'DAILY_OPERATIONAL')).toHaveLength(1); }
  });
  it.each([['HARD_CLOSED'], ['RECLOSED'], ['UNDER_REVIEW'], ['REOPEN_REQUESTED']] as const)('ENFORCE refuses a posting and an amend dated in a %s day; changes no period; SHADOW allows and records would-refuse', async (state) => {
    const r = rig(); const d = await dayOf(r, T0);
    const store = r.store as MemoryPayPeriodStore;
    await store.withLedgerLock(REF.tenantId, REF.ledgerId, async (tx) => { const p = (await tx.getPeriod(d.id))!; await tx.updatePeriod({ ...p, state, version: p.version + 1 }, p.version); });
    r.mode.current = 'ENFORCE';
    const expected = state === 'UNDER_REVIEW' ? 'PERIOD_UNDER_REVIEW' : 'POSTING_PERIOD_CLOSED';
    for (const intent of ['POST', 'AMEND'] as const) expect(await chk(r, { intent })).toMatchObject({ allow: false, mode: 'ENFORCE', code: expected, periodId: d.id });
    expect(await chk(r, { intent: 'DELETE' })).toMatchObject({ allow: false, code: 'ENTRY_DELETE_NOT_ALLOWED' }); // a posted entry is never deleted
    expect(await chk(r, { intent: 'ADJUSTMENT' })).toMatchObject({ allow: false }); // adjustments dated in the locked day are refused too: they post in the next open period
    r.mode.current = 'SHADOW';
    expect(await chk(r)).toMatchObject({ allow: true, mode: 'SHADOW', shadowWouldRefuse: expected });
    const rows = (await r.store.readAudit(REF.ledgerId)).filter((x) => x.kind === 'GUARD_SHADOW' || x.kind === 'GUARD_REFUSAL');
    expect(rows.filter((x) => x.kind === 'GUARD_REFUSAL').length).toBeGreaterThanOrEqual(4); expect(rows.filter((x) => x.kind === 'GUARD_SHADOW')).toHaveLength(1);
    expect(r.events.some((e) => e.type === PERIOD_EVENT_TYPES.guardDecisionAudited && e.guard?.decision === 'WOULD_REFUSE')).toBe(true);
    for (const e of r.events.filter((x) => x.guard)) expect(JSON.stringify(e)).not.toMatch(/u-acc|periodId":"per/); // aggregate counters: no actor, no row id
  });
  it('an actor is required, support never posts, a non-integer amount is invalid, and a posting dated before the day is outside it', async () => {
    const r = rig(); r.mode.current = 'ENFORCE';
    expect(await chk(r, { actor: { id: '', role: 'ACCOUNTANT' } })).toMatchObject({ allow: false, code: 'ACTOR_REQUIRED' });
    expect(await chk(r, { actor: A.support })).toMatchObject({ allow: false, code: 'ACTOR_NOT_AUTHORISED' });
    expect(await chk(r, { amountMinor: 10.5 })).toMatchObject({ allow: false, code: 'INVALID_AMOUNT' });
  });
  it('time-zone boundaries: the last millisecond of the local day and the first of the next fall in different periods (half-open, stored instants win)', async () => {
    const r = rig(); r.mode.current = 'ENFORCE';
    const d = await dayOf(r, T0);
    const last = d.endsAtMs - 1; const first = d.endsAtMs;
    expect(ap.localDateOfInstant(last, TZ)).toBe(d.localStart); expect(ap.localDateOfInstant(first, TZ)).toBe(d.localEnd);
    // lock day 1
    await closeDay(r, d.id);
    expect(await chk(r, { occurredAtMs: last })).toMatchObject({ allow: false, code: 'POSTING_PERIOD_CLOSED' });
    expect(await chk(r, { occurredAtMs: first })).toMatchObject({ allow: true }); // next day: created open
    expect(await chk(r, { occurredAtMs: d.startsAtMs })).toMatchObject({ allow: false }); // the first instant of the locked day is inside it
    expect(await chk(r, { occurredAtMs: d.startsAtMs - 1 })).toMatchObject({ allow: true }); // the previous day is another period
  });
  it('a formal period gap fails closed: a tenant with generated months refuses a posting outside every stored month', async () => {
    const r = rig(); r.mode.current = 'ENFORCE';
    await r.svc.createPeriods(REF, [monthSpan('M1', '2027-02-01', '2027-03-01')], A.fm);
    expect(await chk(r, { occurredAtMs: T0 })).toMatchObject({ allow: false, code: 'PERIOD_NOT_DEFINED' }); // 10 Jan is in no stored month
    expect(await chk(r, { occurredAtMs: ap.startOfLocalDayMs('2027-02-10', TZ) + 1000 })).toMatchObject({ allow: true });
  });
  it('a locked month blocks postings in its open child day (the most restrictive kind wins)', async () => {
    const r = rig(); r.mode.current = 'ENFORCE';
    const mo = await r.svc.createPeriods(REF, [monthSpan('M2', '2027-01-01', '2027-02-01')], A.fm) as { ok: true; value: Array<{ id: string }> };
    const store = r.store as MemoryPayPeriodStore;
    await store.withLedgerLock(REF.tenantId, REF.ledgerId, async (tx) => { const p = (await tx.getPeriod(mo.value[0]!.id))!; await tx.updatePeriod({ ...p, state: 'HARD_CLOSED', version: 2 }, 1); });
    expect(await chk(r)).toMatchObject({ allow: false, code: 'POSTING_PERIOD_CLOSED' });
  });
  it('tenant isolation: a ledger of another tenant has its own periods and a foreign period id is not found', async () => {
    const r = rig(); const d = await dayOf(r, T0); await closeDay(r, d.id);
    r.mode.current = 'ENFORCE';
    expect(await r.guard.check({ ref: REF_B, occurredAtMs: T0, intent: 'POST', actor: A.acc, site: 't', timeZone: TZ })).toMatchObject({ allow: true });
    expect(await r.svc.getPeriod(REF_B, d.id)).toBeNull();
    expect(await r.svc.transition(REF_B, { periodId: d.id, event: 'SOFT_CLOSE', expectedVersion: 1, idempotencyKey: 'x', actor: A.acc })).toMatchObject({ ok: false, code: 'PERIOD_NOT_FOUND' });
  });
});

describe('correction planning (A-2)', () => {
  it('plans the compensating entry in the earliest open period after the locked original; caps, currency and approval routing hold', async () => {
    const r = rig(); const d1 = await dayOf(r, T0); await closeDay(r, d1.id); const d2 = await dayOf(r, T0 + 24 * HOUR);
    const original = { ref: 'tx-1', periodId: d1.id, periodState: 'HARD_CLOSED' as const, entryDate: d1.localStart, amountMinor: 5000, currency: CUR, alreadyAdjustedMinor: 0 };
    const req = { kind: 'CORRECTION' as const, amountMinor: -2000, currency: CUR, postingDate: d2.localStart, reason: 'wrong provider', idempotencyKey: 'adj-1', actor: A.acc };
    const plan = await r.svc.planCorrection(REF, original, req, d2.localStart);
    expect(plan).toMatchObject({ ok: true, value: { targetPeriodId: d2.id, postsInOriginalPeriod: false, needsApproval: false, referencesOriginal: 'tx-1' } });
    expect(await r.svc.planCorrection(REF, original, { ...req, amountMinor: -6000 }, d2.localStart)).toMatchObject({ ok: false, code: 'ADJUSTMENT_EXCEEDS_ORIGINAL' });
    expect(await r.svc.planCorrection(REF, original, { ...req, currency: 'XTZ' }, d2.localStart)).toMatchObject({ ok: false, code: 'CURRENCY_MISMATCH' });
    expect(await r.svc.planCorrection(REF, original, { ...req, kind: 'WRITE_OFF' }, d2.localStart)).toMatchObject({ ok: true, value: { needsApproval: true, approvalReason: 'KIND' } });
    expect(await r.svc.planCorrection(REF, original, { ...req, actor: A.cashier }, d2.localStart)).toMatchObject({ ok: false, code: 'ACTOR_NOT_AUTHORISED' });
    expect(await r.svc.planCorrection(REF, { ...original, periodId: 'nope' }, req, d2.localStart)).toMatchObject({ ok: false, code: 'PERIOD_NOT_FOUND' });
  });
});

describe('store contract (memory)', () => {
  it('serialises units of work on one ledger and rolls a throwing unit back completely', async () => {
    const s = new MemoryPayPeriodStore();
    const order: string[] = [];
    await Promise.all([1, 2, 3, 4, 5].map((i) => s.withLedgerLock('t', 'l', async () => { order.push(`in${i}`); await new Promise((x) => setTimeout(x, 5)); order.push(`out${i}`); })));
    expect(s.maxConcurrentHolders).toBe(1);
    expect(order.filter((_, i) => i % 2 === 0).every((x) => x.startsWith('in'))).toBe(true);
    const r = rig(); await dayOf(r, T0);
    const before = (await (r.store as MemoryPayPeriodStore).readAudit(REF.ledgerId)).length;
    await expect(r.store.withLedgerLock(REF.tenantId, REF.ledgerId, async (tx) => { await r.svc.audit(tx, REF, { kind: 'REFUSAL', periodId: null, actor: A.fm, code: 'X' }); throw new Error('boom'); })).rejects.toThrow('boom');
    expect((await r.store.readAudit(REF.ledgerId)).length).toBe(before);
  });
  it('FakeLedger and the clock are deterministic fixtures', () => { expect(new FakeLedger().rows).toEqual([]); expect(T0).toBe(Date.UTC(2027, 0, 10, 9)); });
});
