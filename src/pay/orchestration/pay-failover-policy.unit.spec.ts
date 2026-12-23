import { ProviderError } from '../../common/providers/http';
import { registerAdapter } from './adapter-registry';
import { validateControlPlane } from './control-plane';
import { FakePayDb, fakeControlPlane } from './pay-orchestrator.fake-db';
import { attemptViews, failoverVerdict } from './pay-failover-gate';
import { PayOrchestratorService } from './pay-orchestrator.service';

/** W65 gap 3: failover only through an approved pair (default none), only after failures that prove nothing happened, never from UNKNOWN. Mock provider: scripted per account, counts calls. */
const calls: string[] = []; const script = new Map<string, Array<'ok' | 'unauthorized' | 'rate_limited' | 'timeout'>>();
registerAdapter({ adapter: 'flaky', version: '1.0.0', description: 'W65 test adapter', webhookPath: '/x' }, (account) => ({
  name: 'kiorly_pay', capabilities: { capture: true, void: true, status: true, partialRefund: true, hostedCheckout: true, cardFacts: false },
  async createCheckout(i: { paymentId: string }) {
    calls.push(account.id); const o = script.get(account.id)?.shift() ?? 'ok';
    if (o === 'unauthorized') throw new ProviderError('UNAUTHORIZED', false, 401);
    if (o === 'rate_limited') throw new ProviderError('RATE_LIMITED', true, 429);
    if (o === 'timeout') throw new ProviderError('TIMEOUT', true);
    return { pspRef: `ref_${account.id}_${i.paymentId}`, checkoutUrl: `https://synthetic.invalid/${account.id}` };
  },
  verifyWebhook: () => null,
} as never));
const POLICY = { version: 'p1', pairs: [{ from: 'acct_A', to: 'acct_B', country: 'EG', method: 'card' }] };
const plane = (failoverPolicy?: unknown) => { const cp = fakeControlPlane({}, ['acct_A', 'acct_B']); cp.doc.providers[0]!.adapter = 'flaky'; if (failoverPolicy) (cp.doc as never as { failoverPolicy: unknown }).failoverPolicy = failoverPolicy; return cp; };
const seed = (db: FakePayDb) => db.intents.set('pay_1', { id: 'pay_1', product: 'kiorly-clinic', clinicId: 'org_1', idempotencyKey: 'kiorly-clinic:org_1:k1', merchantId: 'm1', amountMinor: 10_000, currency: 'EGP', captureMode: 'AUTO', status: 'CREATED', pspRef: null });
const run = async (cp: ReturnType<typeof plane>, first: 'unauthorized' | 'rate_limited' | 'timeout') => {
  calls.length = 0; script.clear(); script.set('acct_A', [first]);
  const db = new FakePayDb(); seed(db);
  const svc = new PayOrchestratorService(db as never, { queueProductEvent: async () => undefined } as never, { inForce: async () => cp, suspendedTargets: async () => new Set() } as never, {} as never, {} as never);
  const out = await svc.confirm('pay_1', { method: 'card', tenantRef: 'org_1', product: 'kiorly-clinic' });
  return { out, db, calls: [...calls] };
};

describe('approved failover policy in confirm()', () => {
  it('DEFAULT (no policy): A refuses before acting, the payment FAILS, B is never called', async () => {
    const r = await run(plane(), 'unauthorized');
    expect(r.calls).toEqual(['acct_A']); expect(r.out.status).toBe('FAILED'); expect(r.db.attempts).toHaveLength(1);
  });
  it('approved pair A>B (EG, card): B is called once and the payment gets B\'s session', async () => {
    const r = await run(plane(POLICY), 'unauthorized');
    expect(r.calls).toEqual(['acct_A', 'acct_B']); expect(r.out.status).toBe('CREATED'); expect(r.out.pspRef).toBe('ref_acct_B_pay_1');
    expect(r.db.attempts.map((a) => [a.providerAccountId, a.state])).toEqual([['acct_A', 'FAILED'], ['acct_B', 'SUCCEEDED']]);
    expect(new Set(r.db.attempts.map((a) => a.idempotencyKey)).size).toBe(2);
  });
  it('a pair for another country or method approves nothing here', async () => {
    for (const pair of [{ from: 'acct_A', to: 'acct_B', country: 'SA' }, { from: 'acct_A', to: 'acct_B', method: 'wallet' }, { from: 'acct_B', to: 'acct_A' }]) {
      const r = await run(plane({ version: 'x', pairs: [pair] }), 'unauthorized'); expect(r.calls).toEqual(['acct_A']); expect(r.out.status).toBe('FAILED');
    }
  });
  it('UNKNOWN (timeout after submit) is NEVER failed over, even with an approved pair', async () => {
    const r = await run(plane(POLICY), 'timeout');
    expect(r.calls).toEqual(['acct_A']); expect(r.out.status).toBe('UNKNOWN'); expect(r.db.attempts[0]!.state).toBe('UNKNOWN');
  });
  it('RETRYABLE (rate limit) does not fail over with a default pair; it does only when the pair lists RETRYABLE', async () => {
    expect((await run(plane(POLICY), 'rate_limited')).calls).toEqual(['acct_A']);
    const r = await run(plane({ version: 'p2', pairs: [{ from: 'acct_A', to: 'acct_B', onClasses: ['RETRYABLE'] }] }), 'rate_limited');
    expect(r.calls).toEqual(['acct_A', 'acct_B']);
  });
});

describe('policy document and gate', () => {
  it('validateControlPlane rejects a policy that approves UNKNOWN, names an unknown account, or pairs an account with itself', () => {
    const base = plane().doc; const fp = (d: unknown) => validateControlPlane(d).filter((x) => x.startsWith('/failoverPolicy'));
    expect(fp({ ...base, failoverPolicy: POLICY })).toEqual([]);
    expect(fp({ ...base, failoverPolicy: { version: 'x', pairs: [{ from: 'acct_A', to: 'acct_B', onClasses: ['UNKNOWN'] }] } }).join()).toContain('cannot be approved');
    expect(fp({ ...base, failoverPolicy: { version: 'x', pairs: [{ from: 'acct_A', to: 'acct_Z' }] } }).join()).toContain('unknown provider account acct_Z');
    expect(fp({ ...base, failoverPolicy: { version: 'x', pairs: [{ from: 'acct_A', to: 'acct_A' }] } }).join()).toContain('itself');
  });
  it('attempt rows map fail-closed: unknown states are UNKNOWN; a created session is still pending; STARTED is in flight', () => {
    const rows = [{ id: 'a', providerId: 'p', providerAccountId: 'A', state: 'STARTED', idempotencyKey: 'k' }, { id: 'b', providerId: 'p', providerAccountId: 'A', state: 'WEIRD', idempotencyKey: 'k2' }, { id: 'c', providerId: 'p', providerAccountId: 'A', state: 'SUCCEEDED', idempotencyKey: 'k3' }];
    expect(attemptViews(rows).map((x) => x.status)).toEqual(['SUBMITTED', 'UNKNOWN', 'PENDING']);
  });
  it('the database-history check refuses a move while an attempt is STARTED, UNKNOWN, or when the pair is not approved', () => {
    const scope = { country: 'EG', method: 'card' };
    const failed = { id: 'a1', providerId: 'p', providerAccountId: 'acct_A', state: 'FAILED', failureClass: 'DEFINITIVE', idempotencyKey: 'k1' };
    expect(failoverVerdict(POLICY, [failed], 'acct_B', scope).kind).toBe('ALLOW_NEW_ATTEMPT');
    expect(failoverVerdict(undefined, [failed], 'acct_B', scope).kind).toBe('NO_FAILOVER');
    expect(failoverVerdict(POLICY, [failed, { ...failed, id: 'a2', providerAccountId: 'acct_B', state: 'STARTED', failureClass: null, idempotencyKey: 'k2' }], 'acct_C', scope).kind).toBe('WAIT_IN_FLIGHT');
    expect(failoverVerdict(POLICY, [{ ...failed, state: 'UNKNOWN', failureClass: 'UNKNOWN' }], 'acct_B', scope).kind).toBe('RECONCILE');
  });
});
