import { PayOrchestratorService } from './pay-orchestrator.service';
import { FakePayDb, fakeControlPlane } from './pay-orchestrator.fake-db';

/**
 * AH-C1 PR-1: createPaymentLink on the Pay owner. A link is one payment; the payer is part of the payment from the insert and is never overwritten; a retry (after a crash, a timeout or a double click)
 * answers with the same link and the same payment and never issues a second one; another payer never receives the first payer's link. In-memory store with a faithful advisory-lock model (no Postgres in this repo's unit project).
 */
const env = process.env;
beforeAll(() => { process.env.KX_PAY_ORCHESTRATION = 'true'; process.env.PAY_LINK_SECRET = process.env.PAY_LINK_SECRET ?? 'unit-link-secret-0123456789abcdef0123456789'; });
afterAll(() => { process.env = env; });

const now = () => new Date();
function setup() {
  const db = new FakePayDb({ lock: true });
  let n = 0;
  const unified = {
    createLink: async (a: { subjectId: string; organisationId: string; amountMinor: number; currency: string; ttlSec?: number }) => {
      const id = `lnk_${++n}`;
      db.links.set(id, { id, subjectId: a.subjectId, organisationId: a.organisationId, amountMinor: a.amountMinor, currency: a.currency, cancelledAt: null, usedAt: null, paymentIntentId: null, idempotencyKey: null, tokenEnc: null, createdAt: now(), expiresAt: new Date(Date.now() + 86_400_000) });
      return { id, token: `tok_${id}`, url: `https://pay.test/pay/l/tok_${id}`, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), qr: { kind: 'LINK', content: 'x' } };
    },
    cancelLink: async (id: string) => { db.links.get(id)!.cancelledAt = now(); return { id, status: 'CANCELLED' }; },
  };
  const cps = { inForce: async () => fakeControlPlane(), suspendedTargets: async () => new Set<string>() } as never;
  const svc = new PayOrchestratorService(db as never, { queueProductEvent: async () => undefined } as never, cps, {} as never, unified as never);
  return { db, svc };
}
const req = (o: Record<string, unknown> = {}) => ({ product: 'kiorly-clinic', tenantRef: 'org_1', subject: { type: 'PASSPORT_INSTALLMENT', id: 'pl_1:1' }, amountMinor: 33_334, currency: 'EGP', idempotencyKey: 'pf-pl_1-1-0-33334-h_a', ...o });
const live = (db: FakePayDb) => [...db.links.values()].filter((l) => !l.cancelledAt);

describe('createPaymentLink (owner): payer, idempotency, one link per key', () => {
  it('with a payer: the payment carries that subject from the insert and the answer says so', async () => {
    const { db, svc } = setup();
    const r = await svc.createPaymentLink(req({ payer: { sub: 'sub_a' } }));
    expect(r.replayed).toBe(false); expect(r.payer).toEqual({ sub: 'sub_a', state: 'BOUND' }); expect(r.intentId).toBeTruthy();
    expect(db.intents.get(r.intentId!)!.sub).toBe('sub_a');
    expect(live(db)).toHaveLength(1);
  });

  it('a retry with the same key and payer is the same link and payment, flagged replayed (a double click or a timeout retry)', async () => {
    const { db, svc } = setup();
    const a = await svc.createPaymentLink(req({ payer: { sub: 'sub_a' } }));
    const b = await svc.createPaymentLink(req({ payer: { sub: 'sub_a' } }));
    expect(b).toMatchObject({ id: a.id, intentId: a.intentId, replayed: true });
    expect(b.url!.split('/pay/l/')[1]).toBe(a.url!.split('/pay/l/')[1]); // the same token, so the same link for the payer
    expect(db.links.size).toBe(1); expect(db.intents.size).toBe(1);
  });

  it('two concurrent identical requests: one link, one payment, both answers name it', async () => {
    const { db, svc } = setup();
    const [a, b] = await Promise.all([svc.createPaymentLink(req({ payer: { sub: 'sub_a' } })), svc.createPaymentLink(req({ payer: { sub: 'sub_a' } }))]);
    expect(a.id).toBe(b.id); expect(a.intentId).toBe(b.intentId);
    expect([a.replayed, b.replayed].sort()).toEqual([false, true]);
    expect(db.links.size).toBe(1); expect(db.intents.size).toBe(1);
  });

  it('twenty concurrent identical requests still open exactly one link and one payment', async () => {
    const { db, svc } = setup();
    const all = await Promise.all(Array.from({ length: 20 }, () => svc.createPaymentLink(req({ payer: { sub: 'sub_a' } }))));
    expect(new Set(all.map((x) => x.id)).size).toBe(1);
    expect(db.links.size).toBe(1); expect(db.intents.size).toBe(1);
  });

  it('in one process the requests of a key take at most ONE database transaction at a time (a held connection per waiting request would starve the pool)', async () => {
    const { db, svc } = setup();
    let open = 0; let peak = 0;
    const tx = db.$transaction.bind(db);
    (db as any).$transaction = async (fn: never, o: never) => { open++; peak = Math.max(peak, open); try { return await (tx as any)(fn, o); } finally { open--; } };
    await Promise.all(Array.from({ length: 20 }, () => svc.createPaymentLink(req({ payer: { sub: 'sub_a' } }))));
    expect(peak).toBe(1); expect(db.links.size).toBe(1);
    const other = await Promise.all(['a', 'b', 'c'].map((s) => svc.createPaymentLink(req({ payer: { sub: `sub_${s}` }, idempotencyKey: `pf-k-${s}-xxxx`, subject: { type: 'PASSPORT_INSTALLMENT', id: `pl_x:${s}` } }))));
    expect(new Set(other.map((x) => x.id)).size).toBe(3); // different keys are not serialised against each other
  });

  it('retry after partial persistence: the link was keyed but its payment was never written (crash): the retry completes it under the same key, no second link', async () => {
    const { db, svc } = setup();
    const create = db.paymentIntent.create; let crashed = false;
    db.paymentIntent.create = async (a: { data: Record<string, unknown> }) => { if (!crashed) { crashed = true; throw new Error('crash between the two inserts'); } return create(a); };
    await expect(svc.createPaymentLink(req({ payer: { sub: 'sub_a' } }))).rejects.toThrow('crash');
    expect(db.links.size).toBe(1); expect(db.intents.size).toBe(0);
    const r = await svc.createPaymentLink(req({ payer: { sub: 'sub_a' } }));
    expect(r.replayed).toBe(true); expect(db.links.size).toBe(1); expect(db.intents.size).toBe(1);
    expect(db.intents.get(r.intentId!)!.sub).toBe('sub_a');
  });

  it('an unknown payment is not lost or doubled: the payment row of a known link is gone, the retry recreates that one payment (same link, same key), never a second link', async () => {
    const { db, svc } = setup();
    const a = await svc.createPaymentLink(req({ payer: { sub: 'sub_a' } }));
    db.intents.delete(a.intentId!);
    const b = await svc.createPaymentLink(req({ payer: { sub: 'sub_a' } }));
    expect(b.id).toBe(a.id); expect(db.links.size).toBe(1); expect(db.intents.size).toBe(1);
    expect(db.intents.get(b.intentId!)!.sub).toBe('sub_a');
  });

  it('a payment that exists without a payer gets one by a guarded update; another payer is never written over it', async () => {
    const { db, svc } = setup();
    const a = await svc.createPaymentLink(req());
    expect(db.intents.get(a.intentId!)!.sub).toBeNull();
    await svc.createPaymentLink(req({ payer: { sub: 'sub_a' } })); // same key: binds the payer now
    expect(db.intents.get(a.intentId!)!.sub).toBe('sub_a');
    await expect(svc.createPaymentLink(req({ payer: { sub: 'sub_b' } }))).rejects.toMatchObject({ status: 409, response: expect.objectContaining({ code: 'IDEMPOTENCY_KEY_REUSED' }) });
    expect(db.intents.get(a.intentId!)!.sub).toBe('sub_a');
  });

  it('another payer (their own key, as callers build it) is not handed the first payer\'s link: a separate link and payment', async () => {
    const { db, svc } = setup();
    const a = await svc.createPaymentLink(req({ payer: { sub: 'sub_a' } }));
    const b = await svc.createPaymentLink(req({ payer: { sub: 'sub_b' }, idempotencyKey: 'pf-pl_1-1-0-33334-h_b' }));
    expect(b.id).not.toBe(a.id); expect(b.url!.split('/pay/l/')[1]).not.toBe(a.url!.split('/pay/l/')[1]);
    expect(db.intents.get(a.intentId!)!.sub).toBe('sub_a'); expect(db.intents.get(b.intentId!)!.sub).toBe('sub_b');
  });

  it('exclusive: while the first payer\'s payment is open another payer is refused LINK_PAYER_CONFLICT and no second link or payment is created', async () => {
    const { db, svc } = setup();
    await svc.createPaymentLink(req({ payer: { sub: 'sub_a' }, exclusive: true }));
    await expect(svc.createPaymentLink(req({ payer: { sub: 'sub_b' }, idempotencyKey: 'pf-pl_1-1-0-33334-h_b', exclusive: true }))).rejects.toMatchObject({ status: 409, response: expect.objectContaining({ code: 'LINK_PAYER_CONFLICT' }) });
    expect(db.links.size).toBe(1); expect(db.intents.size).toBe(1);
  });

  it('exclusive: the same payer with a drifted key (the remainder changed between retries) gets LINK_SUBJECT_BUSY, not a second charge; the same key still replays', async () => {
    const { db, svc } = setup();
    const a = await svc.createPaymentLink(req({ payer: { sub: 'sub_a' }, exclusive: true }));
    await expect(svc.createPaymentLink(req({ payer: { sub: 'sub_a' }, idempotencyKey: 'pf-pl_1-1-0-20000-h_a', amountMinor: 20_000, exclusive: true }))).rejects.toMatchObject({ response: expect.objectContaining({ code: 'LINK_SUBJECT_BUSY' }) });
    expect((await svc.createPaymentLink(req({ payer: { sub: 'sub_a' }, exclusive: true }))).id).toBe(a.id);
    expect(db.links.size).toBe(1);
  });

  it('exclusive: concurrent requests from two payers for one subject: exactly one wins, the other is refused, one link exists', async () => {
    const { db, svc } = setup();
    const res = await Promise.allSettled([svc.createPaymentLink(req({ payer: { sub: 'sub_a' }, exclusive: true })), svc.createPaymentLink(req({ payer: { sub: 'sub_b' }, idempotencyKey: 'pf-pl_1-1-0-33334-h_b', exclusive: true }))]);
    expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(res.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect(db.links.size).toBe(1); expect(db.intents.size).toBe(1);
  });

  it('exclusive: a finished charge (failed or captured) frees the subject for a fresh link even though its link was never marked used', async () => {
    const { db, svc } = setup();
    const a = await svc.createPaymentLink(req({ payer: { sub: 'sub_a' }, exclusive: true }));
    db.intents.get(a.intentId!)!.status = 'FAILED';
    const b = await svc.createPaymentLink(req({ payer: { sub: 'sub_a' }, idempotencyKey: 'pf-pl_1-1-0-33334-h_a2', exclusive: true }));
    expect(b.id).not.toBe(a.id); expect(db.intents.get(b.intentId!)!.status).toBe('CREATED');
  });

  it('exclusive: once the first link is cancelled the subject is free again', async () => {
    const { db, svc } = setup();
    const a = await svc.createPaymentLink(req({ payer: { sub: 'sub_a' }, exclusive: true }));
    db.links.get(a.id)!.cancelledAt = now();
    const b = await svc.createPaymentLink(req({ payer: { sub: 'sub_b' }, idempotencyKey: 'pf-pl_1-1-0-33334-h_b', exclusive: true }));
    expect(b.id).not.toBe(a.id);
  });

  it('orchestration off: 404 FEATURE_DISABLED (not a missing payment); a blank payer is a 400', async () => {
    const { svc } = setup();
    await expect(svc.createPaymentLink(req({ payer: { sub: '' } }))).rejects.toMatchObject({ status: 400 });
    process.env.KX_PAY_ORCHESTRATION = 'false';
    try { await expect(svc.createPaymentLink(req())).rejects.toMatchObject({ status: 404, response: expect.objectContaining({ code: 'FEATURE_DISABLED' }) }); } finally { process.env.KX_PAY_ORCHESTRATION = 'true'; }
  });
});

describe('createPaymentLink (owner): the link remembers its payer (PayLinkIssue.payerSub, W342)', () => {
  const crashOnce = (db: FakePayDb) => { const create = db.paymentIntent.create; let crashed = false; db.paymentIntent.create = async (a: { data: Record<string, unknown> }) => { if (!crashed) { crashed = true; throw new Error('crash between the two inserts'); } return create(a); }; };
  const actions = (db: FakePayDb, action: string) => db.audit.filter((a) => a.action === action);

  it('the payer is written on the link row with the key (same update), and null when the link is issued without a payer', async () => {
    const { db, svc } = setup();
    const a = await svc.createPaymentLink(req({ payer: { sub: 'sub_a' } }));
    expect(db.links.get(a.id)!.payerSub).toBe('sub_a');
    const b = await svc.createPaymentLink(req({ idempotencyKey: 'pf-no-payer-xxxx', subject: { type: 'PASSPORT_INSTALLMENT', id: 'pl_9:1' } }));
    expect(db.links.get(b.id)!.payerSub).toBeNull();
  });

  it('twenty concurrent identical requests: one link, one stored payer, one payer-bound audit row (idempotent for the same payer)', async () => {
    const { db, svc } = setup();
    const all = await Promise.all(Array.from({ length: 20 }, () => svc.createPaymentLink(req({ payer: { sub: 'sub_a' }, exclusive: true }))));
    expect(new Set(all.map((x) => x.id)).size).toBe(1);
    expect(db.links.size).toBe(1); expect([...db.links.values()][0].payerSub).toBe('sub_a');
    expect(actions(db, 'pay.link_payer_bound')).toHaveLength(1);
  });

  it('conflict from the LINK alone: the first payer\'s link exists but its payment row was never written (crash), another payer is still refused LINK_PAYER_CONFLICT (not LINK_SUBJECT_BUSY) and nothing is created', async () => {
    const { db, svc } = setup(); crashOnce(db);
    await expect(svc.createPaymentLink(req({ payer: { sub: 'sub_a' }, exclusive: true }))).rejects.toThrow('crash');
    expect(db.links.size).toBe(1); expect(db.intents.size).toBe(0);
    await expect(svc.createPaymentLink(req({ payer: { sub: 'sub_b' }, idempotencyKey: 'pf-pl_1-1-0-33334-h_b', exclusive: true }))).rejects.toMatchObject({ status: 409, response: expect.objectContaining({ code: 'LINK_PAYER_CONFLICT' }) });
    expect(db.links.size).toBe(1); expect(db.intents.size).toBe(0);
    // the same payer (a drifted key) is not a payer conflict: it is the ordinary busy answer
    await expect(svc.createPaymentLink(req({ payer: { sub: 'sub_a' }, idempotencyKey: 'pf-pl_1-1-0-20000-h_a', amountMinor: 20_000, exclusive: true }))).rejects.toMatchObject({ response: expect.objectContaining({ code: 'LINK_SUBJECT_BUSY' }) });
  });

  it('the refusal is audited without the subject: action, link id, hashed requested payer only', async () => {
    const { db, svc } = setup();
    const a = await svc.createPaymentLink(req({ payer: { sub: 'sub_a' }, exclusive: true }));
    await expect(svc.createPaymentLink(req({ payer: { sub: 'sub_b' }, idempotencyKey: 'pf-pl_1-1-0-33334-h_b', exclusive: true }))).rejects.toMatchObject({ status: 409 });
    const rows = actions(db, 'pay.link_payer_conflict');
    expect(rows).toHaveLength(1); expect(rows[0]).toMatchObject({ resource: 'PayLinkIssue', resourceId: a.id });
    const text = JSON.stringify(db.audit);
    expect(text).not.toContain('sub_a'); expect(text).not.toContain('sub_b');
  });

  it('replay of a key with ANOTHER payer is refused at the link, before any payment is created or read back (crash case: no payment exists yet)', async () => {
    const { db, svc } = setup(); crashOnce(db);
    await expect(svc.createPaymentLink(req({ payer: { sub: 'sub_a' } }))).rejects.toThrow('crash');
    await expect(svc.createPaymentLink(req({ payer: { sub: 'sub_b' } }))).rejects.toMatchObject({ status: 409, response: expect.objectContaining({ code: 'IDEMPOTENCY_KEY_REUSED' }) });
    expect(db.intents.size).toBe(0); // the other payer never gets a payment under the first payer's link
    const again = await svc.createPaymentLink(req({ payer: { sub: 'sub_a' } })); // the first payer's own retry still completes it
    expect(again.replayed).toBe(true); expect(db.intents.get(again.intentId!)!.sub).toBe('sub_a');
  });

  it('a payer-less replay of a payer-bound key is refused too (the key belongs to that payer)', async () => {
    const { db, svc } = setup();
    await svc.createPaymentLink(req({ payer: { sub: 'sub_a' } }));
    await expect(svc.createPaymentLink(req())).rejects.toMatchObject({ status: 409, response: expect.objectContaining({ code: 'IDEMPOTENCY_KEY_REUSED' }) });
    expect(db.links.size).toBe(1);
  });

  it('a link from before the column (payerSub null) is bound once on a replay with a payer; a refused replay never binds it', async () => {
    const { db, svc } = setup();
    const a = await svc.createPaymentLink(req());
    expect(db.links.get(a.id)!.payerSub).toBeNull();
    db.intents.get(a.intentId!)!.sub = 'sub_z'; // the payment already belongs to someone else
    await expect(svc.createPaymentLink(req({ payer: { sub: 'sub_a' } }))).rejects.toMatchObject({ response: expect.objectContaining({ code: 'IDEMPOTENCY_KEY_REUSED' }) });
    expect(db.links.get(a.id)!.payerSub).toBeNull();
    db.intents.get(a.intentId!)!.sub = null;
    await svc.createPaymentLink(req({ payer: { sub: 'sub_a' } }));
    expect(db.links.get(a.id)!.payerSub).toBe('sub_a');
  });

  it('tenant scoped: another organisation\'s open link for a subject with the same id is not a conflict', async () => {
    const { db, svc } = setup();
    db.links.set('lnk_other', { id: 'lnk_other', product: 'kiorly-clinic', organisationId: 'org_2', subjectType: 'PASSPORT_INSTALLMENT', subjectId: 'pl_1:1', payerSub: 'sub_x', cancelledAt: null, usedAt: null, paymentIntentId: null, expiresAt: new Date(Date.now() + 86_400_000), createdAt: now() });
    const r = await svc.createPaymentLink(req({ payer: { sub: 'sub_a' }, exclusive: true }));
    expect(r.replayed).toBe(false); expect(db.links.get(r.id)!.payerSub).toBe('sub_a');
  });
});
