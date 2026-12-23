import { SyntheticPspAdapter } from './adapter-registry';
import { FakePayDb, fakeControlPlane } from './pay-orchestrator.fake-db';
import { PayOrchestratorService } from './pay-orchestrator.service';
import { DEFAULT_STALE_MS, MIN_STALE_MS, startedSweeperOn, sweepStartedAttempts } from './pay-started-sweeper';

/** W65 gap 4: stale STARTED attempts become UNKNOWN (never resent, never failed), bounded, idempotent, fake clock, OFF by default. */
const ON = { KX_PAY_STARTED_SWEEPER: 'true' } as NodeJS.ProcessEnv;
const T0 = new Date('2026-12-23T12:00:00Z'); const at = (min: number) => () => new Date(T0.getTime() + min * 60_000);
const att = (db: FakePayDb, id: string, startedMinAgo: number, o: Record<string, unknown> = {}) => db.attempts.push({ id, paymentId: `pay_${id}`, providerAccountId: 'acct_A', state: 'STARTED', startedAt: new Date(T0.getTime() - startedMinAgo * 60_000), ...o });
const intent = (db: FakePayDb, id: string, status = 'PROCESSING') => db.intents.set(`pay_${id}`, { id: `pay_${id}`, status, providerAccountId: null });

describe('STARTED-attempt sweeper', () => {
  it('is OFF by default: with the flag unset nothing is read or written', async () => {
    const db = new FakePayDb(); att(db, 'a', 120); intent(db, 'a');
    expect(startedSweeperOn({} as never)).toBe(false);
    expect(await sweepStartedAttempts(db as never, { now: at(0), env: {} as never })).toEqual({ checked: 0, swept: 0, skipped: 0 });
    expect(db.attempts[0]!.state).toBe('STARTED'); expect(db.intents.get('pay_a')!.status).toBe('PROCESSING'); expect(db.audit).toHaveLength(0);
  });
  it('sweeps only attempts older than the threshold (fake clock): 9 min is left, 11 min is swept', async () => {
    const db = new FakePayDb(); att(db, 'young', 9); att(db, 'old', 11); intent(db, 'young'); intent(db, 'old');
    const r = await sweepStartedAttempts(db as never, { now: at(0), env: ON });
    expect(r).toEqual({ checked: 1, swept: 1, skipped: 0 });
    expect(db.attempts.map((a) => [a.id, a.state])).toEqual([['young', 'STARTED'], ['old', 'UNKNOWN']]);
    expect(db.intents.get('pay_young')!.status).toBe('PROCESSING'); expect(db.intents.get('pay_old')).toMatchObject({ status: 'UNKNOWN', providerAccountId: 'acct_A' });
    expect(db.attempts[1]).toMatchObject({ failureClass: 'UNKNOWN', failureCode: 'STARTED_STALE_SWEPT' }); expect(db.audit.map((x) => x.action)).toEqual(['pay.started_attempt_swept']);
    // time passes: the young one becomes stale at the next run
    expect((await sweepStartedAttempts(db as never, { now: at(2), env: ON })).swept).toBe(1);
  });
  it('is idempotent: running again changes nothing and writes no second audit row', async () => {
    const db = new FakePayDb(); att(db, 'a', 60); intent(db, 'a');
    await sweepStartedAttempts(db as never, { now: at(0), env: ON }); const snap = JSON.stringify([db.attempts, [...db.intents.values()], db.audit]);
    expect(await sweepStartedAttempts(db as never, { now: at(5), env: ON })).toEqual({ checked: 0, swept: 0, skipped: 0 });
    expect(JSON.stringify([db.attempts, [...db.intents.values()], db.audit])).toBe(snap);
  });
  it('a concurrent sweep or a call that finished meanwhile is skipped (conditional on state = STARTED)', async () => {
    const db = new FakePayDb(); att(db, 'a', 60); intent(db, 'a');
    const [x, y] = await Promise.all([sweepStartedAttempts(db as never, { now: at(0), env: ON }), sweepStartedAttempts(db as never, { now: at(0), env: ON })]);
    expect(x.swept + y.swept).toBe(1); expect(db.audit).toHaveLength(1);
  });
  it('is bounded: at most `limit` per run, oldest first; the floor stops a tiny threshold from sweeping live calls', async () => {
    const db = new FakePayDb(); for (let i = 0; i < 7; i++) { att(db, `a${i}`, 100 - i); intent(db, `a${i}`); }
    const r = await sweepStartedAttempts(db as never, { now: at(0), env: ON, limit: 3 });
    expect(r.swept).toBe(3); expect(db.attempts.filter((a) => a.state === 'UNKNOWN').map((a) => a.id)).toEqual(['a0', 'a1', 'a2']);
    const db2 = new FakePayDb(); att(db2, 'live', 1); intent(db2, 'live');
    expect((await sweepStartedAttempts(db2 as never, { now: at(0), env: ON, staleAfterMs: 1 })).swept).toBe(0); // floor 2 min
    expect(MIN_STALE_MS).toBe(120_000); expect(DEFAULT_STALE_MS).toBe(600_000);
  });
  it('never fails an attempt or resends: no provider call, intents not in PROCESSING are untouched, other states are not swept', async () => {
    SyntheticPspAdapter.reset();
    const db = new FakePayDb(); att(db, 'a', 60); intent(db, 'a', 'CREATED'); att(db, 'b', 60, { state: 'SUCCEEDED' }); att(db, 'c', 60, { state: 'FAILED' });
    await sweepStartedAttempts(db as never, { now: at(0), env: ON });
    expect(db.attempts.map((a) => a.state)).toEqual(['UNKNOWN', 'SUCCEEDED', 'FAILED']); expect(db.intents.get('pay_a')!.status).toBe('CREATED');
    expect(SyntheticPspAdapter.calls).toHaveLength(0); expect(db.attempts.some((a) => a.state === 'FAILED' && a.id === 'a')).toBe(false);
  });
});

describe('end to end: crash between the committed attempt and the provider answer', () => {
  it('confirm() refuses to resend while STARTED; after the sweep the original provider is asked (inquiry) and the payment resolves; no second submission ever', async () => {
    SyntheticPspAdapter.reset();
    const db = new FakePayDb(); db.intents.set('pay_1', { id: 'pay_1', product: 'kiorly-clinic', clinicId: 'org_1', idempotencyKey: 'k', merchantId: 'm1', amountMinor: 10_000, currency: 'EGP', captureMode: 'AUTO', status: 'PROCESSING', pspRef: null, providerAccountId: null });
    db.attempts.push({ id: 'pat_1', paymentId: 'pay_1', seq: 1, operation: 'CREATE_SESSION', providerAccountId: 'acct_A', providerId: 'syn', state: 'STARTED', startedAt: new Date(T0.getTime() - 3600_000), idempotencyKey: 'pay_1:session:1' });
    const cp = fakeControlPlane();
    const svc = new PayOrchestratorService(db as never, { queueProductEvent: async () => undefined, pollOne: async () => undefined } as never, { inForce: async () => cp, suspendedTargets: async () => new Set() } as never, {} as never, {} as never);
    db.intents.get('pay_1')!.status = 'CREATED'; // a retried confirm sees the payment as claimable but with an attempt in flight
    await svc.confirm('pay_1', { method: 'card', tenantRef: 'org_1', product: 'kiorly-clinic' });
    expect(SyntheticPspAdapter.calls.filter((c) => c.op === 'checkout')).toHaveLength(0); expect(db.attempts).toHaveLength(1);
    db.intents.get('pay_1')!.status = 'PROCESSING';
    await sweepStartedAttempts(db as never, { now: at(0), env: ON });
    expect(db.attempts[0]!.state).toBe('UNKNOWN'); expect(db.intents.get('pay_1')!.status).toBe('UNKNOWN');
    SyntheticPspAdapter.state.set('pay_1', { state: 'PENDING', amountMinor: 10_000, currency: 'EGP', pspRef: 'syn_ref' });
    const r = await svc.resolveUnknown();
    expect(r.resolved).toBe(1); expect(db.attempts[0]).toMatchObject({ state: 'SUCCEEDED', resolvedBy: 'INQUIRY' }); expect(db.intents.get('pay_1')).toMatchObject({ status: 'CREATED', pspRef: 'syn_ref' });
    expect(SyntheticPspAdapter.calls.filter((c) => c.op === 'checkout')).toHaveLength(0); // never re-sent
  });
});
