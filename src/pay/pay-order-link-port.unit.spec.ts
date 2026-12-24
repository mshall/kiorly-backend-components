import { PayOrderHandle, PORT_LINK_SUBJECT_TYPES } from './pay-order.handle';
import { PayOrchestratorService } from './orchestration/pay-orchestrator.service';
import { PayReadsHandle } from './pay-reads.handle';
import { FakePayDb, fakeControlPlane } from './orchestration/pay-orchestrator.fake-db';
import { SERVICE_HANDLE_EXPOSURE } from '../common/ports/owner-port-catalogue';

/**
 * AH-C1 PR-3: the payment link of an instalment is created BY THE PAY OWNER through SVC.payOrder (and listed through SVC.payReads), so the payment and its payer exist in one place from the first insert.
 * Real PayOrchestratorService + PayOrderHandle over the in-memory store (advisory-lock model); the wire contract is checked against the catalogue.
 */
beforeAll(() => { process.env.KX_PAY_ORCHESTRATION = 'true'; process.env.PAY_LINK_SECRET = process.env.PAY_LINK_SECRET ?? 'unit-link-secret-0123456789abcdef0123456789'; });

function owner() {
  const db = new FakePayDb({ lock: true });
  let n = 0;
  const unified = {
    createLink: async (a: { subjectId: string; organisationId: string; amountMinor: number; currency: string }) => {
      const id = `lnk_${++n}`;
      db.links.set(id, { id, subjectId: a.subjectId, organisationId: a.organisationId, amountMinor: a.amountMinor, currency: a.currency, cancelledAt: null, usedAt: null, paymentIntentId: null, idempotencyKey: null, tokenEnc: null, createdAt: new Date(), expiresAt: new Date(Date.now() + 86_400_000) });
      return { id, token: `tok_${id}`, url: `https://pay.test/pay/l/tok_${id}`, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), qr: { kind: 'LINK', content: 'x' } };
    },
    cancelLink: async (id: string) => { db.links.get(id)!.cancelledAt = new Date(); return { id, status: 'CANCELLED' }; },
  };
  const orch = new PayOrchestratorService(db as never, { queueProductEvent: async () => undefined } as never, { inForce: async () => fakeControlPlane(), suspendedTargets: async () => new Set<string>() } as never, {} as never, unified as never);
  const handle = new PayOrderHandle({ get: (t: unknown) => (t === PayOrchestratorService ? orch : {}) } as never, db as never);
  return { db, handle };
}
const req = (o: Record<string, unknown> = {}) => ({ product: 'kiorly-clinic', tenantRef: 'org_1', subject: { type: 'PASSPORT_INSTALLMENT', id: 'pl_1:1' }, amountMinor: 33_334, currency: 'EGP', idempotencyKey: 'pf:pl_1:1:h_a:0', payer: { sub: 'sub_a' }, exclusive: true, ...o });

describe('SVC.payOrder: payment link of an instalment (AH-C1 PR-3)', () => {
  it('is exposed with business keys per product, tenant and caller key (a retry from any process replays)', () => {
    const w = SERVICE_HANDLE_EXPOSURE.payOrder.wire!;
    expect(w.createPaymentLink([{ product: 'kiorly-clinic', tenantRef: 'org_1', idempotencyKey: 'k1' }]).businessKey).toBe('pay-link:kiorly-clinic:org_1:k1');
    expect(w.cancelPaymentLink([{ id: 'lnk_1', product: 'kiorly-clinic', tenantRef: 'org_1' }]).businessKey).toBe('pay-link-cancel:kiorly-clinic:org_1:lnk_1');
    expect(() => w.createPaymentLink([{ product: 'p' }])).toThrow(); expect(() => w.cancelPaymentLink([{}])).toThrow();
    expect(SERVICE_HANDLE_EXPOSURE.payOrder.soft).toBeUndefined(); // strict: an unreachable owner is an error, never a soft default
    expect(SERVICE_HANDLE_EXPOSURE.payReads.read).toContain('listBySubjectRef');
  });

  it('only an allowed business object can be issued here; a fee, a booking or an unknown subject type is refused and nothing is created', async () => {
    const { db, handle } = owner();
    expect(PORT_LINK_SUBJECT_TYPES).toEqual(['PASSPORT_INSTALLMENT']);
    for (const type of ['SURGICAL_FEE', 'BOOKING', 'X']) await expect(handle.createPaymentLink(req({ subject: { type, id: '1' } }))).rejects.toMatchObject({ response: { code: 'PAY_ORDER_SUBJECT_NOT_ALLOWED' } });
    expect(db.links.size).toBe(0); expect(db.intents.size).toBe(0);
  });

  it('end to end: created once with its payer, a retry (same key) is the same link, another payer is refused while it is open, the owner lists it and cancels it, then the next payer can open', async () => {
    const { db, handle } = owner();
    const a = await handle.createPaymentLink(req());
    expect(a).toMatchObject({ status: 'ACTIVE', replayed: false, payer: { sub: 'sub_a', state: 'BOUND' } });
    expect(db.intents.get(a.intentId!)!.sub).toBe('sub_a');
    const again = await handle.createPaymentLink(req());
    expect(again).toMatchObject({ id: a.id, intentId: a.intentId, replayed: true }); expect(db.links.size).toBe(1);
    await expect(handle.createPaymentLink(req({ payer: { sub: 'sub_b' }, idempotencyKey: 'pf:pl_1:1:h_b:0' }))).rejects.toMatchObject({ response: { code: 'LINK_PAYER_CONFLICT' } });
    expect(db.links.size).toBe(1); expect(db.intents.get(a.intentId!)!.sub).toBe('sub_a');
    expect(await handle.getPaymentLink({ id: a.id, product: 'kiorly-clinic', tenantRef: 'org_1' })).toMatchObject({ id: a.id, status: 'ACTIVE', intentId: a.intentId });
    await expect(handle.getPaymentLink({ id: a.id, product: 'kiorly-clinic', tenantRef: 'org_2' })).rejects.toMatchObject({ response: { code: 'LINK_NOT_FOUND' } }); // never another tenant's link
    expect(await handle.cancelPaymentLink({ id: a.id, product: 'kiorly-clinic', tenantRef: 'org_1' })).toMatchObject({ status: 'CANCELLED' });
    const b = await handle.createPaymentLink(req({ payer: { sub: 'sub_b' }, idempotencyKey: 'pf:pl_1:1:h_b:1' }));
    expect(b.id).not.toBe(a.id); expect(db.intents.get(b.intentId!)!.sub).toBe('sub_b');
  });
});

describe('SVC.payReads: getByIds known set and listBySubjectRef (AH-C1 PR-3)', () => {
  const rows = (now = new Date()) => ({ links: [
    { id: 'lnk_1', product: 'p', organisationId: 'o', subjectType: 'PASSPORT_INSTALLMENT', subjectId: 'pl:1', cancelledAt: null, paymentIntentId: null, expiresAt: new Date(now.getTime() + 1000), amountMinor: 100, currency: 'EGP', createdAt: now },
    { id: 'lnk_2', product: 'p', organisationId: 'o', subjectType: 'PASSPORT_INSTALLMENT', subjectId: 'pl:1', cancelledAt: now, paymentIntentId: null, expiresAt: new Date(now.getTime() + 1000), amountMinor: 100, currency: 'EGP', createdAt: now },
  ] });
  const handle = (links: unknown[], payments: unknown[] = []) => new PayReadsHandle({ payLinkIssue: { findMany: jest.fn(async () => links) }, paymentIntent: { findMany: jest.fn(async () => payments) } } as never);

  it('lists the links of one business reference with their state, bounded, facts only', async () => {
    const r = await handle(rows().links).listBySubjectRef({ type: 'PASSPORT_INSTALLMENT', id: 'pl:1', product: 'p', tenantRef: 'o' });
    expect(r.links.map((l) => [l.id, l.status])).toEqual([['lnk_1', 'ACTIVE'], ['lnk_2', 'CANCELLED']]);
    expect(JSON.stringify(r)).not.toMatch(/token|tokenEnc/i);
  });
  it('needs the whole reference (type, id, product, tenant): nothing is listed across tenants', async () => {
    for (const bad of [{ type: 'T', id: '1', product: 'p' }, { type: 'T', id: '1', tenantRef: 'o' }, { id: '1', product: 'p', tenantRef: 'o' }]) await expect(handle([]).listBySubjectRef(bad as never)).rejects.toMatchObject({ response: { code: 'PAY_READS_REF_REQUIRED' } });
  });
  it('getByIds names the ids the owner holds (known); an unknown id is absent from it', async () => {
    const h = new PayReadsHandle({ paymentIntent: { findMany: jest.fn(async () => [{ id: 'pay_1', sub: null, bookingId: null, clinicId: 'o', status: 'CREATED', purpose: 'ORCHESTRATED', currency: 'EGP', amountMinor: 1, rewardMinor: 0, refundedMinor: 0, disputeState: null, createdAt: new Date(), capturedAt: null, refunds: [], disputes: [] }]) } } as never);
    const r = await h.getByIds({ ids: ['pay_1', 'pay_missing'] });
    expect(r.known).toEqual(['pay_1']); expect(r.items.map((x) => x.id)).toEqual(['pay_1']);
    expect((await h.getByIds({ ids: [] })).known).toEqual([]);
  });
});
