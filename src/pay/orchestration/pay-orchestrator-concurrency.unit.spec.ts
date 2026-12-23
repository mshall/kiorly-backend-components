import { SyntheticPspAdapter } from './adapter-registry';
import { PayOrchestratorService } from './pay-orchestrator.service';
import { FakePayDb, fakeControlPlane } from './pay-orchestrator.fake-db';

/**
 * W65 gap 1: two simultaneous confirm() calls for one payment must produce exactly one submitted attempt and one provider call.
 * Harness: in-memory store with a faithful advisory-lock model and interleaving awaits (no Postgres in this repo's unit project; the lock itself is Postgres behaviour).
 */
const seedIntent = (db: FakePayDb, id = 'pay_1') => db.intents.set(id, { id, product: 'kiorly-clinic', clinicId: 'org_1', idempotencyKey: 'kiorly-clinic:org_1:k1', merchantId: 'm1', amountMinor: 10_000, currency: 'EGP', captureMode: 'AUTO', status: 'CREATED', pspRef: null, method: null });
const make = (db: FakePayDb, cp = fakeControlPlane()) => {
  const pay = { queueProductEvent: async () => undefined } as never;
  const cps = { inForce: async () => cp, suspendedTargets: async () => new Set<string>() } as never;
  return new PayOrchestratorService(db as never, pay, cps, {} as never, {} as never);
};
const opts = { method: 'card' as const, tenantRef: 'org_1', product: 'kiorly-clinic' };

describe('confirm(): one order, one submitted attempt', () => {
  beforeEach(() => SyntheticPspAdapter.reset());

  it('two simultaneous confirms: exactly one attempt row and one provider call', async () => {
    const db = new FakePayDb({ lock: true }); seedIntent(db); const svc = make(db);
    const [a, b] = await Promise.all([svc.confirm('pay_1', opts), svc.confirm('pay_1', opts)]);
    expect(db.attempts).toHaveLength(1);
    expect(SyntheticPspAdapter.calls.filter((c) => c.op === 'checkout')).toHaveLength(1);
    expect(a.pspRef).toBeTruthy(); expect(b.id).toBe('pay_1');
  });
  it('twenty simultaneous confirms: still one attempt and one provider call', async () => {
    const db = new FakePayDb({ lock: true }); seedIntent(db); const svc = make(db);
    await Promise.all(Array.from({ length: 20 }, () => svc.confirm('pay_1', opts)));
    expect(db.attempts).toHaveLength(1); expect(SyntheticPspAdapter.calls.filter((c) => c.op === 'checkout')).toHaveLength(1);
  });
  it('two payments confirmed together do not block each other (lock is per payment)', async () => {
    const db = new FakePayDb({ lock: true }); seedIntent(db, 'pay_1'); seedIntent(db, 'pay_2'); db.intents.get('pay_2')!.idempotencyKey = 'kiorly-clinic:org_1:k2'; const svc = make(db);
    await Promise.all([svc.confirm('pay_1', opts), svc.confirm('pay_2', opts)]);
    expect(db.attempts.map((x) => x.paymentId).sort()).toEqual(['pay_1', 'pay_2']);
  });
  it('a timeout (UNKNOWN) followed by simultaneous confirms: no second call to any provider', async () => {
    const db = new FakePayDb({ lock: true }); seedIntent(db); const svc = make(db, fakeControlPlane({}, ['acct_A', 'acct_B']));
    SyntheticPspAdapter.script.set('acct_A', ['timeout']);
    await Promise.all([svc.confirm('pay_1', opts), svc.confirm('pay_1', opts), svc.confirm('pay_1', opts)]);
    await svc.confirm('pay_1', opts);
    expect(SyntheticPspAdapter.calls.filter((c) => c.op === 'checkout')).toHaveLength(1);
    expect(db.intents.get('pay_1')!.status).toBe('UNKNOWN'); expect(db.attempts[0]!.state).toBe('UNKNOWN');
  });
  it('NEGATIVE CONTROL: with the lock removed the harness does see the race (so the passing runs above mean something)', async () => {
    const db = new FakePayDb({ lock: false }); seedIntent(db); const svc = make(db);
    await Promise.all([svc.confirm('pay_1', opts), svc.confirm('pay_1', opts)]);
    expect(SyntheticPspAdapter.calls.filter((c) => c.op === 'checkout').length).toBeGreaterThan(1);
  });
});
