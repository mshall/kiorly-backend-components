import { HttpPortTransport } from '../service-ports/http-port-transport';
import { PORT_DEFS } from '../common/ports/port-definitions';
import { PortError } from '../service-ports/port-contract';
import { PayOwnerPortError, payOwnerKey, type PayOwnerPort } from '../common/ports/pay-owner-port';
import { FixturePayOwner, startFixturePayOwnerServer, type FixtureOwnerServer } from './fixture-pay-owner';
import { RemotePayOwnerPort } from './remote-pay-owner-port';

/**
 * PayOwnerPort CONTRACT (W544): one suite, run against the fixture owner in process AND against the REMOTE client over the real signed HTTP protocol (signature, nonce, idempotent execution, handlers).
 * Everything here is MOCK money: synthetic ids, no PSP, no real funds.
 */
const SECRET = 'w544-test-pair-secret-0123456789abcdef-0123';
const T = (tenantRef: string, key: string) => ({ product: 'provider', tenantRef, idempotencyKey: key });
const deposit = (tenant: string, booking: string, key = payOwnerKey.deposit(booking), amountMinor = 10_000) => ({ ...T(tenant, key), kind: 'DEPOSIT' as const, reference: booking, sub: 'sub_1', amountMinor, currency: 'EGP' });
const code = async (p: Promise<unknown>) => p.then(() => 'OK', (e) => (e instanceof PayOwnerPortError ? `${e.status} ${e.code}` : `?${(e as Error).message}`));

interface Rig { name: string; port: PayOwnerPort; owner: FixturePayOwner; wire?: FixtureOwnerServer; close(): Promise<void> }
const direct = async (): Promise<Rig> => { const owner = new FixturePayOwner(); return { name: 'fixture (in process)', port: owner, owner, close: async () => undefined }; };
const remote = async (): Promise<Rig> => {
  const wire = await startFixturePayOwnerServer({ secret: SECRET });
  const env = { SEPARATION_PEER_SHARED_URL: wire.url, SEPARATION_PORT_SECRET: SECRET, SEPARATION_PORT_CALLER: 'provider' };
  const port = new RemotePayOwnerPort(new HttpPortTransport({ env, retryBudget: false, random: () => 0, sleep: async () => undefined }));
  return { name: 'remote (signed HTTP)', port, owner: wire.owner, wire, close: wire.close };
};

describe.each([['fixture', direct], ['remote', remote]] as const)('PayOwnerPort contract: %s', (_n, make) => {
  let r: Rig;
  beforeEach(async () => { r = await make(); });
  afterEach(async () => { await r.close(); });

  it('createIntent is idempotent per key: a retry replays, one intent, one command executed', async () => {
    const a = await r.port.createIntent(deposit('clinic_a', 'bk_1'));
    const b = await r.port.createIntent(deposit('clinic_a', 'bk_1'));
    expect(b.paymentId).toBe(a.paymentId);
    expect(r.owner.intents.size).toBe(1);
    expect(r.owner.executed.createIntent).toBe(1);
  });
  it('the same key with another body is refused (409 IDEMPOTENCY_KEY_REUSED), nothing changes', async () => {
    await r.port.createIntent(deposit('clinic_a', 'bk_1'));
    expect(await code(r.port.createIntent(deposit('clinic_a', 'bk_1', payOwnerKey.deposit('bk_1'), 12_000)))).toBe('409 IDEMPOTENCY_KEY_REUSED');
    expect(r.owner.intents.size).toBe(1);
  });
  it('a second key for the same booking returns the open intent, never a second payment', async () => {
    const a = await r.port.createIntent(deposit('clinic_a', 'bk_1', 'deposit:bk_1:v1'));
    const b = await r.port.createIntent(deposit('clinic_a', 'bk_1', 'deposit:bk_1:v2'));
    expect(b.paymentId).toBe(a.paymentId);
    expect(r.owner.intents.size).toBe(1);
  });
  it('order intents carry the purpose and the partner tenant', async () => {
    const o = await r.port.createIntent({ ...T('ph:p1', 'order-intent:PHARMACY:o1'), kind: 'ORDER', reference: 'o1', purpose: 'PHARMACY', sub: 'sub_1', amountMinor: 5_000, currency: 'EGP' });
    expect(o).toMatchObject({ orderRef: 'o1', tenantRef: 'ph:p1', purpose: 'PHARMACY', status: 'CREATED' });
  });

  describe('tenant isolation: another tenant sees a payment exactly like a missing one', () => {
    it('refund, release, hold, capture, read and create', async () => {
      const a = await r.port.createIntent(deposit('clinic_a', 'bk_1')); r.owner.simulateCapture(a.paymentId);
      expect(await code(r.port.refund({ ...T('clinic_b', 'refund:bk_1:x1'), paymentId: a.paymentId, reason: 'X', amountMinor: 100 }))).toBe('404 PAY_OWNER_NOT_FOUND');
      expect(await code(r.port.refund({ ...T('clinic_b', 'refund:bk_1:x2'), bookingId: 'bk_1', reason: 'X' }))).toBe('404 PAY_OWNER_NOT_FOUND');
      expect(await code(r.port.release({ ...T('clinic_b', 'release:bk_1:C'), bookingId: 'bk_1', kind: 'COMPLETED' }))).toBe('404 PAY_OWNER_NOT_FOUND');
      expect((await r.port.hold({ ...T('clinic_b', 'hold:bk_1:r'), bookingId: 'bk_1', reason: 'r' })).outcome).toBe('NOTHING_TO_HOLD');
      expect((await r.port.capture({ ...T('clinic_b', 'capture:bk_1'), bookingId: 'bk_1' })).outcome).toBe('NOTHING_TO_CAPTURE');
      expect(await r.port.getIntent({ product: 'provider', tenantRef: 'clinic_b', paymentId: a.paymentId })).toBeNull();
      expect(await r.port.getIntent({ product: 'provider', tenantRef: 'clinic_b', bookingId: 'bk_1' })).toBeNull();
      expect(await code(r.port.createIntent(deposit('clinic_b', 'bk_1', 'deposit:bk_1:b')))).toBe('409 PAY_OWNER_TENANT_CONFLICT');
      expect(r.owner.refunds.size).toBe(0);
      expect(r.owner.intents.get(a.paymentId)).toMatchObject({ status: 'CAPTURED', refundedMinor: 0, releasedAt: null });
    });
    it('a payout request answers only the calling tenant\'s payouts', async () => {
      for (const [t, b] of [['clinic_a', 'bk_a'], ['clinic_b', 'bk_b']] as const) { const p = await r.port.createIntent(deposit(t, b)); r.owner.simulateCapture(p.paymentId); await r.port.release({ ...T(t, `release:${b}:C`), bookingId: b, kind: 'COMPLETED' }); }
      const a = await r.port.requestPayout({ ...T('clinic_a', payOwnerKey.payout('clinic_a', '2026-12-25')) });
      expect(a.payouts).toHaveLength(1);
      expect(a.payouts[0]).toMatchObject({ amountMinor: 10_000, status: 'REQUESTED' });
      expect(r.owner.payouts.filter((p) => p.tenantRef === 'clinic_b')).toHaveLength(0);
    });
    it('a pay link token of another tenant is a conflict, never a read of its values', async () => {
      await r.port.createPayLink({ ...T('clinic_a', 'pay-link:tok_1'), token: 'tok_1', amountMinor: 5_000 });
      expect(await code(r.port.createPayLink({ ...T('clinic_b', 'pay-link:tok_1:b'), token: 'tok_1', amountMinor: 5_000 }))).toBe('409 PAY_LINK_CONFLICT');
    });
  });

  describe('money invariants', () => {
    it('refunds never exceed what was captured, partial refunds add up, a replay is one refund', async () => {
      const p = await r.port.createIntent(deposit('clinic_a', 'bk_1')); r.owner.simulateCapture(p.paymentId);
      const k1 = { ...T('clinic_a', 'refund-payment:p:r1:4000'), paymentId: p.paymentId, reason: 'R1', amountMinor: 4_000 };
      const a = await r.port.refund(k1); const a2 = await r.port.refund(k1);
      expect(a).toMatchObject({ outcome: 'REFUNDED', amountMinor: 4_000 }); expect(a2.refundId).toBe(a.refundId);
      expect(await code(r.port.refund({ ...T('clinic_a', 'refund-payment:p:r2:7000'), paymentId: p.paymentId, reason: 'R2', amountMinor: 7_000 }))).toBe('409 PAY_OWNER_REFUND_EXCEEDS');
      const rest = await r.port.refund({ ...T('clinic_a', 'refund-payment:p:r3:all'), paymentId: p.paymentId, reason: 'R3' });
      expect(rest.amountMinor).toBe(6_000);
      expect(r.owner.intents.get(p.paymentId)).toMatchObject({ status: 'REFUNDED', refundedMinor: 10_000 });
      expect(r.owner.refunds.size).toBe(2);
      expect(r.owner.invariants()).toMatchObject({ balanced: true, trialBalanceZero: true, refundedOk: true, refundRowsMatch: true });
    });
    it('a released payment is not refundable and release happens once; the ledger stays balanced', async () => {
      const p = await r.port.createIntent(deposit('clinic_a', 'bk_1')); r.owner.simulateCapture(p.paymentId);
      const rel = { ...T('clinic_a', 'release:bk_1:COMPLETED'), bookingId: 'bk_1', kind: 'COMPLETED' as const };
      expect((await r.port.release(rel)).outcome).toBe('RELEASED'); expect((await r.port.release(rel)).outcome).toBe('RELEASED');
      expect((await r.port.release({ ...rel, idempotencyKey: 'release:bk_1:again' })).outcome).toBe('NOTHING_TO_RELEASE');
      expect((await r.port.refund({ ...T('clinic_a', 'refund:bk_1:late'), bookingId: 'bk_1', reason: 'LATE' })).outcome).toBe('NOTHING_TO_REFUND');
      expect(r.owner.ledger.filter((t) => t.kind.startsWith('RELEASE_'))).toHaveLength(1);
      expect(r.owner.invariants()).toMatchObject({ balanced: true, trialBalanceZero: true });
    });
    it('hold moves the deposit to review once and blocks refund and release', async () => {
      const p = await r.port.createIntent(deposit('clinic_a', 'bk_1')); r.owner.simulateCapture(p.paymentId);
      const h = { ...T('clinic_a', 'hold:bk_1:UNSAFE'), bookingId: 'bk_1', reason: 'UNSAFE' };
      expect((await r.port.hold(h)).outcome).toBe('HELD'); await r.port.hold(h);
      expect(r.owner.ledger.filter((t) => t.kind === 'HOLD_FOR_REVIEW')).toHaveLength(1);
      expect((await r.port.release({ ...T('clinic_a', 'release:bk_1:F'), bookingId: 'bk_1', kind: 'FORFEITED' })).outcome).toBe('NOTHING_TO_RELEASE');
      expect((await r.port.refund({ ...T('clinic_a', 'refund:bk_1:H'), bookingId: 'bk_1', reason: 'H' })).outcome).toBe('NOTHING_TO_REFUND');
      expect(r.owner.invariants()).toMatchObject({ balanced: true, trialBalanceZero: true });
    });
    it('capture is a no-op without an authorised payment and captures an authorised one once', async () => {
      const p = await r.port.createIntent(deposit('clinic_a', 'bk_1'));
      const c = { ...T('clinic_a', 'capture:bk_1'), bookingId: 'bk_1' };
      expect((await r.port.capture(c)).outcome).toBe('NOTHING_TO_CAPTURE');
      r.owner.simulateAuthorize(p.paymentId);
      expect((await r.port.capture({ ...c, idempotencyKey: 'capture:bk_1:2' })).outcome).toBe('QUEUED');
      expect(r.owner.ledger.filter((t) => t.kind === 'CAPTURE')).toHaveLength(1);
    });
    it('a pay link is idempotent per key and conflicts on different values', async () => {
      const l = { ...T('clinic_a', 'pay-link:tok_9'), token: 'tok_9', amountMinor: 5_000, currency: 'EGP' };
      const a = await r.port.createPayLink(l); const b = await r.port.createPayLink(l);
      expect(b).toEqual(a);
      expect(await code(r.port.createPayLink({ ...l, idempotencyKey: 'pay-link:tok_9:v2', amountMinor: 6_000 }))).toBe('409 PAY_LINK_CONFLICT');
    });
  });

  describe('input rules (checked before anything leaves the process and again by the owner)', () => {
    it.each([
      ['a card number key', { cardNumber: '4242424242424242' }],
      ['a security code key', { cvv: '123' }],
      ['a Luhn-valid number in free text', { externalRef: 'order 4242 4242 4242 4242 paid' }],
      ['a nested card object', { meta: { card: { pan: '1' } } }],
    ])('refuses %s with 400 PAY_OWNER_CARD_DATA_REFUSED and sends nothing', async (_t, extra) => {
      const before = r.wire?.requests.length ?? 0;
      expect(await code(r.port.createPayLink({ ...T('clinic_a', 'pay-link:tok_c'), token: 'tok_c', amountMinor: 100, ...extra } as never))).toBe('400 PAY_OWNER_CARD_DATA_REFUSED');
      expect(r.wire?.requests.length ?? 0).toBe(before);
    });
    it('does not mistake an ordinary 16 digit non-card number for card data', async () => {
      expect(await code(r.port.createPayLink({ ...T('clinic_a', 'pay-link:tok_n'), token: 'tok_n', amountMinor: 100, externalRef: 'ref-1234567890123456' }))).toBe('OK');
    });
    it.each([
      ['no key', { idempotencyKey: undefined }], ['a short key', { idempotencyKey: 'abc' }], ['a key with spaces', { idempotencyKey: 'has space in key' }],
      ['a fractional amount', { amountMinor: 10.5 }], ['a zero amount', { amountMinor: 0 }], ['a lower case currency', { currency: 'egp' }], ['no tenant', { tenantRef: undefined }], ['no product', { product: undefined }],
    ])('refuses %s with 400 PAY_OWNER_BAD_INPUT', async (_t, patch) => {
      const before = r.wire?.requests.length ?? 0;
      expect(await code(r.port.createIntent({ ...deposit('clinic_a', 'bk_1'), ...patch } as never))).toBe('400 PAY_OWNER_BAD_INPUT');
      expect(r.owner.intents.size).toBe(0); expect(r.wire?.requests.length ?? 0).toBe(before);
    });
    it('a refund needs exactly one of paymentId and bookingId', async () => {
      expect(await code(r.port.refund({ ...T('clinic_a', 'refund:x:y1y1'), reason: 'R' } as never))).toBe('400 PAY_OWNER_BAD_INPUT');
      expect(await code(r.port.refund({ ...T('clinic_a', 'refund:x:y2y2'), paymentId: 'p', bookingId: 'b', reason: 'R' }))).toBe('400 PAY_OWNER_BAD_INPUT');
    });
  });
});

describe('PayOwnerPort REMOTE: failure, timeout and retry (no partial money state, no duplicate on retry)', () => {
  let r: Rig;
  const fast = (wire: FixtureOwnerServer, o: { retries?: number; deadlineMs?: number } = {}) => new RemotePayOwnerPort(new HttpPortTransport({ env: { SEPARATION_PEER_SHARED_URL: wire.url, SEPARATION_PORT_SECRET: SECRET, SEPARATION_PORT_CALLER: 'provider' }, retryBudget: false, random: () => 0, sleep: async () => undefined, ...o }));
  beforeEach(async () => { r = await remote(); });
  afterEach(async () => { await r.close(); });

  it('a failure BEFORE the commit leaves nothing behind and the retry with the same key succeeds once', async () => {
    const p = fast(r.wire!, { retries: 0 }); let first = true;
    r.owner.failBeforeCommit = () => (first ? ((first = false), true) : false);
    const e = await p.createIntent(deposit('clinic_a', 'bk_1')).catch((x) => x);
    expect(e).toMatchObject({ status: 503, code: 'PAY_OWNER_UNAVAILABLE', retrySameKey: true });
    expect(r.owner.intents.size).toBe(0); expect(r.owner.ledger).toHaveLength(0);
    const ok = await p.createIntent(deposit('clinic_a', 'bk_1'));
    expect(ok.status).toBe('CREATED'); expect(r.owner.intents.size).toBe(1); expect(r.owner.executed.createIntent).toBe(1);
  });
  it('the answer is lost AFTER the commit: the transport retries with the SAME key and the owner replays, one refund', async () => {
    const created = await r.port.createIntent(deposit('clinic_a', 'bk_1')); r.owner.simulateCapture(created.paymentId);
    r.wire!.dropResponseAfterCommit.add('refund');
    const p = fast(r.wire!, { retries: 2 });
    const v = await p.refund({ ...T('clinic_a', 'refund-payment:p:lost:all'), paymentId: created.paymentId, reason: 'LOST' });
    expect(v).toMatchObject({ outcome: 'REFUNDED', amountMinor: 10_000 });
    const sent = r.wire!.requests.filter((q) => q.op === 'refund'); expect(sent).toHaveLength(2); expect(new Set(sent.map((q) => q.key)).size).toBe(1);
    expect(r.owner.refunds.size).toBe(1); expect(r.owner.executed.refund).toBe(1);
    expect(r.owner.invariants()).toMatchObject({ balanced: true, trialBalanceZero: true, refundRowsMatch: true });
  });
  it('with no retry left the caller gets a typed unavailable (retry the same key); the later retry replays, never a second effect', async () => {
    const created = await r.port.createIntent(deposit('clinic_a', 'bk_1')); r.owner.simulateCapture(created.paymentId);
    r.wire!.dropResponseAfterCommit.add('refund');
    const cmd = { ...T('clinic_a', 'refund-payment:p:lost2:all'), paymentId: created.paymentId, reason: 'LOST2' };
    const e = await fast(r.wire!, { retries: 0 }).refund(cmd).catch((x) => x);
    expect(e).toMatchObject({ status: 503, code: 'PAY_OWNER_UNAVAILABLE', retrySameKey: true });
    expect(r.owner.refunds.size).toBe(1); // the money moved once; the caller does not know yet
    const again = await fast(r.wire!).refund(cmd);
    expect(again.outcome).toBe('REFUNDED'); expect(r.owner.refunds.size).toBe(1); expect(r.owner.intents.get(created.paymentId)!.refundedMinor).toBe(10_000);
  });
  it('a timeout (owner slow) is a typed unavailable; the owner finishes, the retry with the same key replays one intent', async () => {
    r.wire!.stallMs.set('createIntent', 150);
    const e = await fast(r.wire!, { retries: 0, deadlineMs: 40 }).createIntent(deposit('clinic_a', 'bk_1')).catch((x) => x);
    expect(e).toMatchObject({ status: 503, code: 'PAY_OWNER_UNAVAILABLE', retrySameKey: true });
    await new Promise((res) => setTimeout(res, 300)); r.wire!.stallMs.clear();
    const ok = await fast(r.wire!).createIntent(deposit('clinic_a', 'bk_1'));
    expect(ok.status).toBe('CREATED'); expect(r.owner.intents.size).toBe(1); expect(r.owner.executed.createIntent).toBe(1);
  });
  it('an owner that is not configured is a typed unavailable and nothing is sent', async () => {
    const e = await new RemotePayOwnerPort(new HttpPortTransport({ env: {} })).createIntent(deposit('clinic_a', 'bk_1')).catch((x) => x);
    expect(e).toMatchObject({ status: 503, code: 'PAY_OWNER_UNAVAILABLE', retrySameKey: true });
    expect(r.wire!.requests).toHaveLength(0);
  });
  it('a wrong pair secret is refused by the owner (401, definitive, not retried) and nothing runs', async () => {
    const bad = new RemotePayOwnerPort(new HttpPortTransport({ env: { SEPARATION_PEER_SHARED_URL: r.wire!.url, SEPARATION_PORT_SECRET: 'x'.repeat(40), SEPARATION_PORT_CALLER: 'provider' }, retryBudget: false }));
    const e = await bad.createIntent(deposit('clinic_a', 'bk_1')).catch((x) => x);
    expect(e).toMatchObject({ status: 401, retrySameKey: false }); expect(r.owner.intents.size).toBe(0); expect(r.wire!.requests).toHaveLength(0);
  });
  it('a caller that is not on the owner allow-list is refused (403) and nothing runs', async () => {
    const wire = await startFixturePayOwnerServer({ secret: SECRET, callers: ['marketplace'] });
    try {
      const e = await fast(wire).createIntent(deposit('clinic_a', 'bk_1')).catch((x) => x);
      expect(e).toMatchObject({ status: 403, code: 'CALLER_NOT_ALLOWED' }); expect(wire.owner.intents.size).toBe(0);
    } finally { await wire.close(); }
  });
  it('the idempotency header must equal the command key (an attacker cannot replay a command under another key)', async () => {
    const t = new HttpPortTransport({ env: { SEPARATION_PEER_SHARED_URL: r.wire!.url, SEPARATION_PORT_SECRET: SECRET, SEPARATION_PORT_CALLER: 'provider' }, retryBudget: false });
    const e = await t.call(PORT_DEFS['pay-owner'], 'createIntent', deposit('clinic_a', 'bk_1'), 'a-different-key-1234').catch((x) => x);
    expect(e).toBeInstanceOf(PortError); expect(e).toMatchObject({ status: 400, code: 'PAY_OWNER_BAD_INPUT' }); expect(r.owner.intents.size).toBe(0);
  });
  it('the owner side re-validates: a card field posted straight to the wire is refused', async () => {
    const t = new HttpPortTransport({ env: { SEPARATION_PEER_SHARED_URL: r.wire!.url, SEPARATION_PORT_SECRET: SECRET, SEPARATION_PORT_CALLER: 'provider' }, retryBudget: false });
    const e = await t.call(PORT_DEFS['pay-owner'], 'createPayLink', { ...T('clinic_a', 'pay-link:tok_w'), token: 'tok_w', amountMinor: 100, cvv: '123' }, 'pay-link:tok_w').catch((x) => x);
    expect(e).toMatchObject({ status: 400, code: 'PAY_OWNER_CARD_DATA_REFUSED' });
  });
});

type TenantLookupFn = (q: Record<string, unknown>) => Promise<{ tenantRef: string; bookingId: string | null } | null>;
const lookupTenant = (port: PayOwnerPort, q: Record<string, unknown>) => (port as unknown as { getPaymentTenant: TenantLookupFn }).getPaymentTenant(q);

describe('getPaymentTenant (F4 Option A): minimal tenant key by paymentId, fail closed, never a money effect', () => {
  describe.each([['fixture', direct], ['remote', remote]] as const)('mode %s', (_n, make) => {
    let r: Rig;
    beforeEach(async () => { r = await make(); });
    afterEach(async () => { await r.close(); });

    it('returns exactly { tenantRef, bookingId } (no amount, card, status or sub fields), with no tenantRef or idempotency key required on input', async () => {
      const d = await r.port.createIntent(deposit('clinic_a', 'bk_tenant_1'));
      const o = await r.port.createIntent({ ...T('ph:p1', 'order-intent:PHARMACY:o_tenant_1'), kind: 'ORDER', reference: 'o_tenant_1', purpose: 'PHARMACY', sub: 'sub_1', amountMinor: 5_000, currency: 'EGP' });
      const beforeLedger = r.owner.ledger.length;
      const v1 = await lookupTenant(r.port, { product: 'marketplace', paymentId: d.paymentId });
      expect(v1).toEqual({ tenantRef: 'clinic_a', bookingId: 'bk_tenant_1' });
      expect(Object.keys(v1!).sort()).toEqual(['bookingId', 'tenantRef']);
      const v2 = await lookupTenant(r.port, { product: 'marketplace', paymentId: o.paymentId });
      expect(v2).toEqual({ tenantRef: 'ph:p1', bookingId: null });
      expect(Object.keys(v2!).sort()).toEqual(['bookingId', 'tenantRef']);
      expect(r.owner.ledger).toHaveLength(beforeLedger); // pure read, zero ledger movement
      if (r.wire) {
        const calls = r.wire.requests.filter((x) => x.op === 'getPaymentTenant');
        expect(calls.length).toBeGreaterThanOrEqual(2);
        expect(calls.every((x) => x.key === undefined)).toBe(true); // no idempotency header sent or demanded
      }
    });

    it('unknown payment returns null; a spoofed tenantRef in the query never overrides the owner tenant', async () => {
      expect(await lookupTenant(r.port, { product: 'marketplace', paymentId: 'pay_does_not_exist' })).toBeNull();
      const d = await r.port.createIntent(deposit('clinic_a', 'bk_spoof_1'));
      expect(await lookupTenant(r.port, { product: 'marketplace', paymentId: d.paymentId, tenantRef: 'clinic_attacker' })).toEqual({ tenantRef: 'clinic_a', bookingId: 'bk_spoof_1' });
    });

    it('wrong or missing product and malformed paymentId are refused 400 before the owner lookup, never a money call', async () => {
      const d = await r.port.createIntent(deposit('clinic_a', 'bk_badprod_1'));
      for (const badQ of [
        { paymentId: d.paymentId },
        { product: '', paymentId: d.paymentId },
        { product: 'bad product with spaces', paymentId: d.paymentId },
        { product: undefined, paymentId: d.paymentId },
      ]) {
        const codeVal = await lookupTenant(r.port, badQ).then(() => 'OK', (e) => `${(e as { status?: number }).status} ${(e as { code?: string }).code}`);
        expect(codeVal).toBe('400 PAY_OWNER_BAD_INPUT');
      }
      for (const badPid of [undefined, '', 'has spaces', 'x'.repeat(121)]) {
        const codeVal = await lookupTenant(r.port, { product: 'marketplace', paymentId: badPid }).then(() => 'OK', (e) => `${(e as { status?: number }).status} ${(e as { code?: string }).code}`);
        expect(codeVal).toBe('400 PAY_OWNER_BAD_INPUT');
      }
      expect(r.owner.executed.createIntent).toBe(1); // no extra intent or money op ran
      expect(await r.port.getIntent({ product: 'provider', tenantRef: 'clinic_a', paymentId: d.paymentId })).not.toBeNull();
    });
  });

  it('REMOTE owner unreachable or down fails closed with 503 PAY_OWNER_UNAVAILABLE (never null, never a local fallback)', async () => {
    const wire = await startFixturePayOwnerServer({ secret: SECRET });
    const port = new RemotePayOwnerPort(new HttpPortTransport({ env: { SEPARATION_PEER_SHARED_URL: wire.url, SEPARATION_PORT_SECRET: SECRET, SEPARATION_PORT_CALLER: 'provider' }, retryBudget: false, random: () => 0, sleep: async () => undefined }));
    await wire.close();
    const e = await lookupTenant(port, { product: 'marketplace', paymentId: 'pay_any' }).then(() => 'OK', (x) => x);
    expect(e).toBeInstanceOf(PayOwnerPortError);
    expect((e as PayOwnerPortError).status).toBe(503);
    expect((e as PayOwnerPortError).code).toBe('PAY_OWNER_UNAVAILABLE');
  });
});
