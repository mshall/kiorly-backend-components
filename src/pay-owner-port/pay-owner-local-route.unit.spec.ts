import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ApiError } from '../common/errors';
import { HttpPortTransport, PortRegistry } from '../service-ports/service-ports-public';
import { PAY_OWNER_OPS, PAY_OWNER_PORT_NAME, PayOwnerPortError, payOwnerKey, payOwnerPortMode, safeKey, type PayOwnerPort } from '../common/ports/pay-owner-port';
import { LocalPayOwnerPort, type IntentRow, type PayOwnerPayService, type RefundRow } from './local-pay-owner-port';
import { PayOwnerPortHandlers } from './pay-owner-port-handlers';
import { PayOwnerPortModule, assertPayOwnerPortConfig } from './pay-owner-port.module';
import { DENIED_METHODS, ROUTED_METHODS, installPayOwnerRoute } from './pay-owner-route';
import { RemotePayOwnerPort } from './remote-pay-owner-port';
import { FixturePayOwner, startFixturePayOwnerServer } from './fixture-pay-owner';

const SECRET = 'w544-test-pair-secret-0123456789abcdef-0123';
const T = (tenantRef: string, key: string) => ({ product: 'provider', tenantRef, idempotencyKey: key });
const code = async (p: Promise<unknown>) => p.then(() => 'OK', (e) => `${(e as { status?: number }).status} ${(e as { code?: string }).code}`);

/** A fake PayService: records every call so a test can prove what the owner executed. */
function fakePay() {
  const calls: Array<[string, unknown[]]> = [];
  const rows = new Map<string, IntentRow>();
  const rec = <T>(n: string, v: T) => (...a: unknown[]) => { calls.push([n, a]); return Promise.resolve(v); };
  const pay: PayOwnerPayService = {
    createDepositIntent: async (i) => { calls.push(['createDepositIntent', [i]]); const r: IntentRow = { id: 'pay_1', bookingId: i.bookingId, clinicId: i.clinicId, sub: i.sub, status: 'CREATED', amountMinor: i.amountMinor, currency: i.currency }; rows.set(r.id, r); return r; },
    createOrderIntent: async (i) => { calls.push(['createOrderIntent', [i]]); const r: IntentRow = { id: 'pay_2', orderRef: i.orderRef, clinicId: i.partnerId, sub: i.sub, status: 'CREATED', amountMinor: i.amountMinor, currency: i.currency, purpose: i.purpose }; rows.set(r.id, r); return r; },
    getIntent: async (id) => { const r = rows.get(id); if (!r) throw new ApiError(404, 'PAYMENT_NOT_FOUND', 'Payment not found'); return r; },
    intentForBooking: async (b) => [...rows.values()].find((r) => r.bookingId === b) ?? null,
    refund: async (id, o) => { calls.push(['refund', [id, o]]); return { id: 'rf_1', paymentId: id, amountMinor: o.amountMinor ?? 100, status: 'SUCCEEDED' } as RefundRow; },
    refundOrder: async (id, reason) => { calls.push(['refundOrder', [id, reason]]); return { id: 'rf_2', paymentId: id, amountMinor: 100, status: 'SUCCEEDED' } as RefundRow; },
    refundForBooking: async (b, reason, o) => { calls.push(['refundForBooking', [b, reason, o]]); return { id: 'rf_3', paymentId: 'pay_1', amountMinor: 100, status: 'SUCCEEDED' } as RefundRow; },
    releaseForBooking: rec('releaseForBooking', 'COMPLETED') as never, releaseOrder: rec('releaseOrder', 'RELEASED') as never, holdForReview: async (b, r) => { calls.push(['holdForReview', [b, r]]); return rows.get('pay_1') ?? null; },
    captureOnConfirmation: async (b) => { calls.push(['captureOnConfirmation', [b]]); return 'QUEUED'; },
    runPayouts: async () => ({ payouts: [{ payoutRef: 'po_a', clinicId: 'clinic_a', amountMinor: 900 }, { payoutRef: 'po_b', clinicId: 'clinic_b', amountMinor: 700 }] }),
    createPayLink: async (i) => ({ token: i.token, clinicId: i.clinicId, amountMinor: i.amountMinor, currency: i.currency ?? 'EGP', status: 'OPEN', expiresAt: new Date(0) }),
  };
  return { pay, calls, rows };
}

describe('LocalPayOwnerPort (the owner side, today\'s behaviour behind the port)', () => {
  it('delegates deposits and orders to PayService with the tenant as clinic or partner', async () => {
    const { pay, calls } = fakePay(); const p = LocalPayOwnerPort.over(pay);
    const d = await p.createIntent({ ...T('clinic_a', 'deposit:bk_1'), kind: 'DEPOSIT', reference: 'bk_1', sub: 's', amountMinor: 1000, currency: 'EGP', rewardMinor: 100 });
    expect(d).toMatchObject({ paymentId: 'pay_1', tenantRef: 'clinic_a', bookingId: 'bk_1' });
    expect(calls[0]).toEqual(['createDepositIntent', [{ bookingId: 'bk_1', sub: 's', clinicId: 'clinic_a', amountMinor: 1000, currency: 'EGP', rewardMinor: 100 }]]);
    await p.createIntent({ ...T('ph:p1', 'order-intent:PHARMACY:o1'), kind: 'ORDER', reference: 'o1', purpose: 'PHARMACY', sub: 's', amountMinor: 500, currency: 'EGP' });
    expect(calls[1]).toEqual(['createOrderIntent', [{ orderRef: 'o1', purpose: 'PHARMACY', sub: 's', partnerId: 'ph:p1', amountMinor: 500, currency: 'EGP' }]]);
  });
  it('another tenant\'s booking is a conflict on create and a 404 on every read or command; PayService is not called', async () => {
    const { pay, calls } = fakePay(); const p = LocalPayOwnerPort.over(pay);
    await p.createIntent({ ...T('clinic_a', 'deposit:bk_1'), kind: 'DEPOSIT', reference: 'bk_1', sub: 's', amountMinor: 1000, currency: 'EGP' }); calls.length = 0;
    expect(await code(p.createIntent({ ...T('clinic_b', 'deposit:bk_1:b'), kind: 'DEPOSIT', reference: 'bk_1', sub: 's', amountMinor: 1000, currency: 'EGP' }))).toBe('409 PAY_OWNER_TENANT_CONFLICT');
    expect(await code(p.refund({ ...T('clinic_b', 'refund:bk_1:x1x1'), bookingId: 'bk_1', reason: 'X' }))).toBe('404 PAY_OWNER_NOT_FOUND');
    expect(await code(p.refund({ ...T('clinic_b', 'refund:bk_1:x2x2'), paymentId: 'pay_1', reason: 'X', amountMinor: 10 }))).toBe('404 PAY_OWNER_NOT_FOUND');
    expect(await code(p.release({ ...T('clinic_b', 'release:bk_1:C1'), bookingId: 'bk_1', kind: 'COMPLETED' }))).toBe('404 PAY_OWNER_NOT_FOUND');
    expect((await p.capture({ ...T('clinic_b', 'capture:bk_1:c'), bookingId: 'bk_1' })).outcome).toBe('NOTHING_TO_CAPTURE');
    expect((await p.hold({ ...T('clinic_b', 'hold:bk_1:rr'), bookingId: 'bk_1', reason: 'r' })).outcome).toBe('NOTHING_TO_HOLD');
    expect(await p.getIntent({ product: 'provider', tenantRef: 'clinic_b', paymentId: 'pay_1' })).toBeNull();
    expect(calls).toEqual([]);
  });
  it('picks the right PayService method: booking refund, amount refund (with the port key), order refund; releases; capture; hold', async () => {
    const { pay, calls } = fakePay(); const p = LocalPayOwnerPort.over(pay);
    await p.createIntent({ ...T('clinic_a', 'deposit:bk_1'), kind: 'DEPOSIT', reference: 'bk_1', sub: 's', amountMinor: 1000, currency: 'EGP' }); calls.length = 0;
    await p.refund({ ...T('clinic_a', 'refund:bk_1:CANCEL'), bookingId: 'bk_1', reason: 'CANCEL', destination: 'CREDIT', source: 'PATIENT_CANCEL' });
    await p.refund({ ...T('clinic_a', 'refund-payment:p:r:50'), paymentId: 'pay_1', reason: 'PART', amountMinor: 50 });
    await p.refund({ ...T('clinic_a', 'refund-order:pay_1:REJECTED'), paymentId: 'pay_1', reason: 'REJECTED' });
    await p.release({ ...T('clinic_a', 'release:bk_1:COMPLETED'), bookingId: 'bk_1', kind: 'COMPLETED' });
    await p.release({ ...T('clinic_a', 'release-order:pay_1:90'), paymentId: 'pay_1', kind: 'COMPLETED', feeMinor: 90 });
    await p.capture({ ...T('clinic_a', 'capture:bk_1'), bookingId: 'bk_1' }); await p.hold({ ...T('clinic_a', 'hold:bk_1:UNSAFE'), bookingId: 'bk_1', reason: 'UNSAFE' });
    expect(calls.map((c) => c[0])).toEqual(['refundForBooking', 'refund', 'refundOrder', 'releaseForBooking', 'releaseOrder', 'captureOnConfirmation', 'holdForReview']);
    expect(calls[0][1]).toEqual(['bk_1', 'CANCEL', { destination: 'CREDIT', source: 'PATIENT_CANCEL' }]);
    expect(calls[1][1]).toEqual(['pay_1', { reason: 'PART', idempotencyKey: 'refund-payment:p:r:50', amountMinor: 50 }]);
  });
  it('a payout request answers only the calling tenant\'s payouts', async () => {
    const p = LocalPayOwnerPort.over(fakePay().pay);
    expect((await p.requestPayout({ ...T('clinic_a', 'payout-request:a:ANY:d1') })).payouts).toEqual([{ payoutRef: 'po_a', amountMinor: 900, currency: 'EGP', status: 'REQUESTED' }]);
  });
  it('a PayService 4xx crosses as the same status and code (the owner\'s own answer)', async () => {
    const { pay } = fakePay(); pay.refund = async () => { throw new ApiError(409, 'REFUND_EXCEEDS', 'too much'); };
    const p = LocalPayOwnerPort.over(pay);
    await p.createIntent({ ...T('clinic_a', 'deposit:bk_1'), kind: 'DEPOSIT', reference: 'bk_1', sub: 's', amountMinor: 1000, currency: 'EGP' });
    expect(await code(p.refund({ ...T('clinic_a', 'refund-payment:p:z:9'), paymentId: 'pay_1', reason: 'Z', amountMinor: 9 }))).toBe('409 REFUND_EXCEEDS');
  });
});

describe('owner-side handlers (the served port)', () => {
  it('registers every operation of the port and runs the command through the owner', async () => {
    const registry = new PortRegistry(); const owner = new FixturePayOwner();
    new PayOwnerPortHandlers(registry, owner).onModuleInit();
    expect(registry.wired()).toEqual(Object.keys(PAY_OWNER_OPS).map((o) => `${PAY_OWNER_PORT_NAME}.${o}`).sort());
    const v = await registry.get(PAY_OWNER_PORT_NAME, 'createIntent')({ ...T('clinic_a', 'deposit:bk_1'), kind: 'DEPOSIT', reference: 'bk_1', sub: 's', amountMinor: 1000, currency: 'EGP' }, { port: PAY_OWNER_PORT_NAME, op: 'createIntent', idempotencyKey: 'deposit:bk_1', remote: true });
    expect((v as { status: string }).status).toBe('CREATED');
  });
  it('refuses to serve when this service does not own the ledger (REMOTE port or none)', async () => {
    const remote = new RemotePayOwnerPort(new HttpPortTransport({ env: {} }));
    const h = new PayOwnerPortHandlers(undefined, remote).handler('createIntent');
    await expect(h({ ...T('clinic_a', 'deposit:bk_1'), kind: 'DEPOSIT', reference: 'bk_1', sub: 's', amountMinor: 1000, currency: 'EGP' }, { port: PAY_OWNER_PORT_NAME, op: 'createIntent', idempotencyKey: 'deposit:bk_1', remote: true })).rejects.toMatchObject({ status: 503, code: 'PAY_OWNER_NOT_LOCAL' });
    await expect(new PayOwnerPortHandlers().handler('getIntent')({}, { port: PAY_OWNER_PORT_NAME, op: 'getIntent', remote: true })).rejects.toMatchObject({ status: 503 });
  });
});

describe('mode and configuration (default OFF-safe)', () => {
  it('PAY_OWNER_PORT_REMOTE: unset or false is LOCAL, true is REMOTE, anything else is a start-up error', () => {
    expect(payOwnerPortMode({})).toBe('LOCAL'); expect(payOwnerPortMode({ PAY_OWNER_PORT_REMOTE: 'false' })).toBe('LOCAL'); expect(payOwnerPortMode({ PAY_OWNER_PORT_REMOTE: ' TRUE ' })).toBe('REMOTE');
    expect(() => payOwnerPortMode({ PAY_OWNER_PORT_REMOTE: 'yes' })).toThrow(/true or false/);
  });
  it('REMOTE without the owner URL or the pair secret refuses to boot and names only the missing settings', () => {
    expect(assertPayOwnerPortConfig({})).toBe('LOCAL');
    expect(() => assertPayOwnerPortConfig({ PAY_OWNER_PORT_REMOTE: 'true' })).toThrow(/SEPARATION_PEER_SHARED_URL.*SEPARATION_PORT_SECRET/s);
    expect(() => assertPayOwnerPortConfig({ PAY_OWNER_PORT_REMOTE: 'true', SEPARATION_PEER_SHARED_URL: 'http://owner', SEPARATION_PORT_SECRET: 'short' })).toThrow(/SEPARATION_PORT_SECRET/);
    expect(assertPayOwnerPortConfig({ PAY_OWNER_PORT_REMOTE: 'true', SEPARATION_PEER_SHARED_URL: 'http://owner', SEPARATION_PORT_SECRET: SECRET })).toBe('REMOTE');
  });
  it('the module in the default mode installs no route (behaviour unchanged) and REMOTE needs the route options', () => {
    const local = PayOwnerPortModule.register({ env: {} });
    expect(JSON.stringify((local.providers ?? []).map((x) => (typeof x === 'function' ? x.name : (x as { provide?: unknown }).provide?.toString())))).not.toMatch(/Installer/);
    const env = { PAY_OWNER_PORT_REMOTE: 'true', SEPARATION_PEER_SHARED_URL: 'http://owner', SEPARATION_PORT_SECRET: SECRET };
    expect(() => PayOwnerPortModule.register({ env })).toThrow(/route options/);
    const remote = PayOwnerPortModule.register({ env, route: { product: 'provider', tenantOfBooking: async () => null, tenantOfPayment: async () => null } });
    const viaFactory = PayOwnerPortModule.register({ env, route: { inject: ['X'], useFactory: () => ({ product: 'provider', tenantOfBooking: async () => null, tenantOfPayment: async () => null }) } });
    expect(JSON.stringify(viaFactory.providers?.map((x) => Object.keys(x as object)))).toContain('useFactory');
    expect(remote.providers?.map((x) => (typeof x === 'function' ? x.name : ''))).toContain('PayOwnerRouteInstaller');
  });
  it('safeKey keeps a free-text key part safe and unique', () => {
    expect(safeKey('refund:bk_1:CANCEL')).toBe('refund:bk_1:CANCEL');
    const a = payOwnerKey.refundOrder('pay_1', 'PAID AFTER ORDER CLOSED'), b = payOwnerKey.refundOrder('pay_1', 'PAID AFTER ORDER-CLOSED');
    expect(a).toMatch(/^[A-Za-z0-9][A-Za-z0-9:_.\-@~]{7,119}$/); expect(a).not.toBe(b);
    expect(payOwnerKey.refundOrder('p', 'x'.repeat(300)).length).toBeLessThanOrEqual(120);
  });
});

describe('the route: PayService money writes go to the owner, never to this database', () => {
  const setup = async () => {
    const wire = await startFixturePayOwnerServer({ secret: SECRET });
    const env = { SEPARATION_PEER_SHARED_URL: wire.url, SEPARATION_PORT_SECRET: SECRET, SEPARATION_PORT_CALLER: 'provider' };
    const port: PayOwnerPort = new RemotePayOwnerPort(new HttpPortTransport({ env, retryBudget: false, random: () => 0, sleep: async () => undefined }));
    const local: string[] = [];
    const svc: Record<string, unknown> = {};
    for (const n of [...ROUTED_METHODS, ...DENIED_METHODS, 'runPayouts', 'pollPending']) svc[n] = async () => { local.push(n); return 'LOCAL'; };
    const tenants = { bookings: new Map([['bk_1', 'clinic_a']]), payments: new Map<string, string>() };
    const inst = installPayOwnerRoute(svc, port, { product: 'provider', tenantOfBooking: async (b) => tenants.bookings.get(b), tenantOfPayment: async (p) => tenants.payments.get(p) });
    return { wire, svc: svc as Record<string, (...a: any[]) => Promise<any>>, local, inst, tenants };
  };

  it('routes the deposit, refund, release, capture, hold and reads to the owner and executes NOTHING locally', async () => {
    const { wire, svc, local, tenants } = await setup();
    try {
      const i = await svc.createDepositIntent({ bookingId: 'bk_1', sub: 's', clinicId: 'clinic_a', amountMinor: 10_000, currency: 'EGP' });
      expect(i).toMatchObject({ bookingId: 'bk_1', clinicId: 'clinic_a', status: 'CREATED', amountMinor: 10_000, rewardMinor: 0 }); expect(typeof i.id).toBe('string');
      expect((await svc.createDepositIntent({ bookingId: 'bk_1', sub: 's', clinicId: 'clinic_a', amountMinor: 10_000, currency: 'EGP' })).id).toBe(i.id); // a retry is the same payment
      expect(wire.owner.intents.size).toBe(1);
      wire.owner.simulateCapture(i.id); tenants.payments.set(i.id, 'clinic_a');
      expect((await svc.intentForBooking('bk_1')).id).toBe(i.id); expect(await svc.intentForBooking('bk_unknown')).toBeNull(); expect((await svc.getIntent(i.id)).status).toBe('CAPTURED');
      await expect(svc.getIntent('pay_other')).rejects.toMatchObject({ status: 404, code: 'PAYMENT_NOT_FOUND' });
      const rf = await svc.refund(i.id, { reason: 'PART', amountMinor: 2_000, idempotencyKey: 'refund-partial:' + i.id });
      expect(rf).toMatchObject({ amountMinor: 2_000, status: 'SUCCEEDED' });
      expect(await svc.refundForBooking('bk_1', 'CANCELLED')).toMatchObject({ amountMinor: 8_000 });
      expect(await svc.refundForBooking('bk_1', 'CANCELLED_AGAIN')).toBeNull(); // nothing left to refund: the same short answer PayService gives
      expect(wire.owner.intents.get(i.id)).toMatchObject({ status: 'REFUNDED', refundedMinor: 10_000 });
      expect(await svc.captureOnConfirmation('bk_1')).toBe('NOTHING_TO_CAPTURE');
      expect(await svc.releaseForBooking('bk_1', 'COMPLETED')).toBeNull();
      expect(await svc.holdForReview('bk_1', 'UNSAFE')).toBeNull();
      expect(wire.owner.invariants()).toMatchObject({ balanced: true, trialBalanceZero: true, refundRowsMatch: true });
      expect(local).toEqual([]); // not one routed method ran its original
    } finally { await wire.close(); }
  });
  it('an order intent, an order refund and an order release go through the order tenant', async () => {
    const { wire, svc, tenants, local } = await setup();
    try {
      const o = await svc.createOrderIntent({ orderRef: 'o1', purpose: 'LAB', sub: 's', partnerId: 'lab:l1', amountMinor: 4_000, currency: 'EGP' });
      expect(o).toMatchObject({ orderRef: 'o1', clinicId: 'lab:l1', purpose: 'LAB' });
      wire.owner.simulateCapture(o.id); tenants.payments.set(o.id, 'lab:l1');
      expect(await svc.releaseOrder(o.id, { feeMinor: 400 })).toBe('RELEASED');
      expect(await svc.refundOrder(o.id, 'LATE')).toBeNull();
      expect(wire.owner.invariants()).toMatchObject({ balanced: true, trialBalanceZero: true });
      expect(wire.owner.invariants().balances).toMatchObject({ 'PAYABLE:lab:l1': -3_600, KIORLY_FEE: -400 });
      await expect(svc.createOrderIntent({ orderRef: 'o2', purpose: 'SURGICAL_FEE', sub: 's', partnerId: 'ra:x', amountMinor: 1, currency: 'EGP' })).rejects.toMatchObject({ status: 503, code: 'PAY_OWNER_ROUTE_NOT_AVAILABLE' });
      expect(local).toEqual([]);
    } finally { await wire.close(); }
  });
  it('a booking or payment this service cannot place is a 404, not a guess, and nothing is sent', async () => {
    const { wire, svc } = await setup();
    try {
      await expect(svc.refundForBooking('bk_unknown', 'X')).rejects.toMatchObject({ status: 404, code: 'PAY_OWNER_NOT_FOUND' });
      await expect(svc.refundOrder('pay_unknown', 'X')).rejects.toMatchObject({ status: 404, code: 'PAY_OWNER_NOT_FOUND' });
      expect(wire.requests).toHaveLength(0);
    } finally { await wire.close(); }
  });
  it('an owner that does not answer is a typed 503 ApiError that says retry with the same key; the key is stable across retries', async () => {
    const { wire, svc } = await setup();
    try {
      wire.dropResponseAfterCommit.add('createIntent');
      const e = await svc.createDepositIntent({ bookingId: 'bk_1', sub: 's', clinicId: 'clinic_a', amountMinor: 10_000, currency: 'EGP' }).catch((x: unknown) => x);
      // the transport retried the same key inside the call: the owner replayed it, so this succeeds with ONE intent
      expect(e).not.toBeInstanceOf(Error);
      expect(wire.owner.intents.size).toBe(1);
      const keys = wire.requests.filter((r) => r.op === 'createIntent').map((r) => r.key); expect(new Set(keys).size).toBe(1);
      await wire.close();
      const down = await svc.createDepositIntent({ bookingId: 'bk_2', sub: 's', clinicId: 'clinic_a', amountMinor: 1_000, currency: 'EGP' }).catch((x: unknown) => x);
      expect(down).toBeInstanceOf(ApiError); expect(down).toMatchObject({ status: 503 }); expect((down as ApiError).getResponse()).toMatchObject({ code: 'PAY_OWNER_UNAVAILABLE', retrySameKey: true });
    } finally { await wire.close().catch(() => undefined); }
  });
  it('owner and operator flows are DENIED with a typed 503 and the original never runs', async () => {
    const { wire, svc, local, inst } = await setup();
    try {
      for (const n of DENIED_METHODS) await expect(svc[n]()).rejects.toMatchObject({ status: 503, code: 'PAY_OWNER_ROUTE_NOT_AVAILABLE' });
      expect(inst.denied.sort()).toEqual([...DENIED_METHODS].sort()); expect(local).toEqual([]);
      expect(await svc.runPayouts()).toBe('LOCAL'); // not routed and not denied: the owner's own jobs run (or are idle) exactly as before
    } finally { await wire.close(); }
  });
  it('uninstall restores every original (rollback without a restart)', async () => {
    const { wire, svc, inst, local } = await setup();
    try { inst.uninstall(); expect(await svc.createDepositIntent()).toBe('LOCAL'); expect(await svc.reviewRelease()).toBe('LOCAL'); expect(local).toEqual(['createDepositIntent', 'reviewRelease']); expect(wire.requests).toHaveLength(0); } finally { await wire.close(); }
  });
});

describe('getPaymentTenant on LocalPayOwnerPort and through the routed money path (F4 Option A)', () => {
  const gpt = (p: PayOwnerPort, q: Record<string, unknown>) => (p as unknown as { getPaymentTenant(q: Record<string, unknown>): Promise<{ tenantRef: string; bookingId: string | null } | null> }).getPaymentTenant(q);

  it('LOCAL PayService read: returns only the 2 tenant keys, maps 404 to null, and on owner read failure throws 503 PAY_OWNER_UNAVAILABLE without any money call', async () => {
    const { pay, calls } = fakePay();
    pay.getIntent = async (id: string) => {
      if (id === 'pay_found') return { id, clinicId: 'clinic_a', bookingId: 'bk_9', sub: 'sub_secret', status: 'CAPTURED', amountMinor: 54321, currency: 'EGP', purpose: 'DEPOSIT' } as IntentRow;
      if (id === 'pay_order') return { id, clinicId: 'lab:l1', orderRef: 'o1', sub: null, status: 'CREATED', amountMinor: 999, currency: 'EGP', purpose: 'LAB' } as IntentRow;
      if (id === 'pay_down') throw new Error('database connection refused');
      if (id === 'pay_badrow') return { id, clinicId: '', bookingId: 'bk_bad', sub: null, status: 'CREATED', amountMinor: 100, currency: 'EGP' } as IntentRow;
      if (id === 'pay_refunded') return { id, clinicId: 'clinic_r', bookingId: 'bk_r', sub: 'sub_1', status: 'REFUNDED', amountMinor: 500, currency: 'EGP' } as IntentRow;
      throw new ApiError(404, 'PAYMENT_NOT_FOUND', 'Payment not found');
    };
    const p = LocalPayOwnerPort.over(pay);
    const v = await gpt(p, { product: 'marketplace', paymentId: 'pay_found' });
    expect(v).toEqual({ tenantRef: 'clinic_a', bookingId: 'bk_9' });
    expect(await gpt(p, { product: 'marketplace', paymentId: 'pay_found', tenantRef: 'clinic_attacker' })).toEqual({ tenantRef: 'clinic_a', bookingId: 'bk_9' }); // spoofed caller tenantRef never overrides owner clinicId on LocalPayOwnerPort
    expect(Object.keys(v!).sort()).toEqual(['bookingId', 'tenantRef']);
    for (const k of ['amountMinor', 'status', 'sub', 'purpose', 'currency', 'psp', 'checkoutUrl']) expect(v).not.toHaveProperty(k);
    expect(await gpt(p, { product: 'marketplace', paymentId: 'pay_order' })).toEqual({ tenantRef: 'lab:l1', bookingId: null });
    expect(await gpt(p, { product: 'marketplace', paymentId: 'pay_refunded' })).toEqual({ tenantRef: 'clinic_r', bookingId: 'bk_r' }); // terminal REFUNDED status still resolves tenant for refund routing
    expect(await gpt(p, { product: 'marketplace', paymentId: 'pay_missing' })).toBeNull();
    expect(await code(gpt(p, { product: 'marketplace', paymentId: 'pay_down' }))).toBe('503 PAY_OWNER_UNAVAILABLE');
    await expect(gpt(p, { product: 'marketplace', paymentId: 'pay_badrow' })).rejects.toMatchObject({ status: 503, code: 'PAY_OWNER_UNAVAILABLE' }); // existing row with empty clinicId is a data failure, never null
    const moneyCalls = calls.filter((c) => !['getIntent', 'intentForBooking'].includes(c[0] as string));
    expect(moneyCalls).toEqual([]);
  });

  it('wrong or missing product and malformed paymentId never reach PayService.getIntent (0 lookups, 0 money calls)', async () => {
    const { pay } = fakePay();
    let lookups = 0;
    const orig = pay.getIntent;
    pay.getIntent = async (id: string) => { lookups++; return orig(id); };
    const p = LocalPayOwnerPort.over(pay);
    for (const q of [
      { paymentId: 'pay_1' },
      { product: '', paymentId: 'pay_1' },
      { product: 'not a safe id', paymentId: 'pay_1' },
      { product: 'marketplace', paymentId: '' },
      { product: 'marketplace', paymentId: 'bad/id' },
    ]) {
      expect(await code(gpt(p, q))).toBe('400 PAY_OWNER_BAD_INPUT');
    }
    expect(lookups).toBe(0);
    // tenantRef is NOT required on input, unlike getIntent
    expect(await gpt(p, { product: 'marketplace', paymentId: 'pay_x' })).toBeNull();
    expect(lookups).toBe(1);
  });

  it('PAY_OWNER_OPS marks getPaymentTenant non-mutating and PORT_DEFS carries it as a non-mutating read', async () => {
    expect((PAY_OWNER_OPS as Record<string, boolean>).getPaymentTenant).toBe(false);
    const { PORT_DEFS } = await import('../common/ports/port-definitions');
    expect((PORT_DEFS['pay-owner'].ops as Record<string, { mutating: boolean }>).getPaymentTenant?.mutating).toBe(false);
  });

  it('RemotePayOwnerPort projects only the 2 tenant keys from a chatty answer and fails closed 503 on a malformed tenantRef answer', async () => {
    const mk = (answer: unknown) => new RemotePayOwnerPort({ call: async () => answer } as unknown as ConstructorParameters<typeof RemotePayOwnerPort>[0]);
    const v = await gpt(mk({ tenantRef: 'clinic_a', bookingId: null, amountMinor: 777, status: 'CAPTURED' }), { product: 'marketplace', paymentId: 'pay_x' });
    expect(v).toEqual({ tenantRef: 'clinic_a', bookingId: null });
    expect(Object.keys(v!).sort()).toEqual(['bookingId', 'tenantRef']);
    expect(await code(gpt(mk({ tenantRef: '', amountMinor: 777 }), { product: 'marketplace', paymentId: 'pay_x' }))).toBe('503 PAY_OWNER_UNAVAILABLE');
    expect(await code(gpt(mk(null), { product: 'marketplace', paymentId: 'pay_x' }))).toBe('OK');
    expect(await gpt(mk(null), { product: 'marketplace', paymentId: 'pay_x' })).toBeNull();
  });

  it('route integration: tenantOfPayment from getPaymentTenant routes refund by real owner tenant, null gives 404 PAY_OWNER_NOT_FOUND with 0 refund calls, 503 stops before refund', async () => {
    const state = { tenant: { tenantRef: 'clinic_a', bookingId: 'bk_1' } as { tenantRef: string; bookingId: string | null } | null, down: false };
    const refundCalls: unknown[] = [];
    const port = {
      mode: 'REMOTE' as const,
      getPaymentTenant: async (q: { product: string; paymentId: string }) => {
        if (state.down) throw new PayOwnerPortError(503, 'PAY_OWNER_UNAVAILABLE', 'owner down');
        return state.tenant;
      },
      refund: async (c: unknown) => { refundCalls.push(c); return { outcome: 'REFUNDED', paymentId: 'pay_x', refundId: 'rf_1', amountMinor: 100, status: 'SUCCEEDED', reason: 'R' }; },
    } as unknown as PayOwnerPort;
    const localRan: string[] = [];
    const svc: Record<string, unknown> = {};
    for (const n of [...ROUTED_METHODS, ...DENIED_METHODS]) svc[n] = async () => { localRan.push(n); return 'LOCAL'; };
    const inst = installPayOwnerRoute(svc, port, {
      product: 'marketplace',
      tenantOfBooking: async () => null,
      tenantOfPayment: async (paymentId: string) => (await gpt(port, { product: 'marketplace', paymentId }))?.tenantRef ?? null,
    });
    try {
      const callSvc = svc as Record<string, (...a: any[]) => Promise<any>>;
      const ok = await callSvc.refund('pay_x', { reason: 'R', amountMinor: 100, idempotencyKey: 'refund-key:pay_x:1' });
      expect(ok).toMatchObject({ status: 'SUCCEEDED' });
      expect(refundCalls).toHaveLength(1);
      expect((refundCalls[0] as { tenantRef: string }).tenantRef).toBe('clinic_a');

      state.tenant = null;
      await expect(callSvc.refund('pay_unknown', { reason: 'R', amountMinor: 100, idempotencyKey: 'refund-key:pay_unknown:1' })).rejects.toMatchObject({ status: 404, code: 'PAY_OWNER_NOT_FOUND' });
      expect(refundCalls).toHaveLength(1); // no money call on unknown payment

      state.down = true;
      await expect(callSvc.refund('pay_x', { reason: 'R', amountMinor: 100, idempotencyKey: 'refund-key:pay_x:2' })).rejects.toMatchObject({ status: 503, code: 'PAY_OWNER_UNAVAILABLE' });
      expect(refundCalls).toHaveLength(1); // no money call on owner down
      expect(localRan).toEqual([]); // never fell back to local DB money code
    } finally { inst.uninstall(); }
  });

  it('RemotePayOwnerPort over real HttpPortTransport loopback HTTP: only {result:null} gives null; malformed/empty 200 and stale-owner 404s fail 503; 400/401/403 validation preserved', async () => {
    const responses = [
      { key: 'ok', status: 200, body: JSON.stringify({ result: { tenantRef: 'clinic_a', bookingId: 'bk_1', amountMinor: 50 } }) },
      { key: 'null', status: 200, body: JSON.stringify({ result: null }) },
      { key: 'emptyobj', status: 200, body: JSON.stringify({}) },
      { key: 'emptybody', status: 200, body: '' },
      { key: 'html', status: 200, body: '<html>ok</html>' },
      { key: 'undefResult', status: 200, body: JSON.stringify({ result: undefined }) },
      { key: 'str', status: 200, body: JSON.stringify({ result: 'oops' }) },
      { key: 'notServed', status: 404, body: JSON.stringify({ code: 'PORT_NOT_SERVED' }) },
      { key: 'unknownOp', status: 404, body: JSON.stringify({ code: 'PORT_UNKNOWN_OP' }) },
      { key: 'rejected', status: 404, body: JSON.stringify({ code: 'PORT_REJECTED' }) },
      { key: 'badInput', status: 400, body: JSON.stringify({ code: 'PAY_OWNER_BAD_INPUT' }) },
      { key: 'cardData', status: 400, body: JSON.stringify({ code: 'PAY_OWNER_CARD_DATA_REFUSED' }) },
      { key: 'forbidden', status: 403, body: JSON.stringify({ code: 'CALLER_NOT_ALLOWED' }) },
      { key: 'unauth', status: 401, body: JSON.stringify({ code: 'BAD_SIGNATURE' }) },
      { key: 'conflict', status: 409, body: JSON.stringify({ code: 'IDEMPOTENCY_KEY_REUSED' }) },
    ];
    let mode = 'ok';
    const server = createServer((_req, res) => {
      const r = responses.find((x) => x.key === mode)!;
      res.statusCode = r.status;
      res.setHeader('content-type', 'application/json');
      res.end(r.body);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const remote = new RemotePayOwnerPort(new HttpPortTransport({ env: { SEPARATION_PEER_SHARED_URL: url, SEPARATION_PORT_SECRET: SECRET, SEPARATION_PORT_CALLER: 'marketplace' }, retryBudget: false, random: () => 0, sleep: async () => undefined } as never));
      const call = async (k: string) => { mode = k; return gpt(remote as unknown as PayOwnerPort, { product: 'marketplace', paymentId: 'pay_x' }); };
      expect(await call('ok')).toEqual({ tenantRef: 'clinic_a', bookingId: 'bk_1' });
      expect(await call('null')).toBeNull();
      for (const k of ['emptyobj', 'emptybody', 'html', 'undefResult', 'str', 'notServed', 'unknownOp', 'rejected', 'conflict']) {
        await expect(call(k)).rejects.toMatchObject({ status: 503, code: 'PAY_OWNER_UNAVAILABLE' });
      }
      await expect(call('badInput')).rejects.toMatchObject({ status: 400, code: 'PAY_OWNER_BAD_INPUT' });
      await expect(call('cardData')).rejects.toMatchObject({ status: 400, code: 'PAY_OWNER_CARD_DATA_REFUSED' });
      await expect(call('forbidden')).rejects.toMatchObject({ status: 403 });
      await expect(call('unauth')).rejects.toMatchObject({ status: 401 });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

});
