import { PayReadsHandle, PAY_READS_MAX_IDS } from './pay-reads.handle';
import { SERVICE_HANDLE_EXPOSURE } from '../service-ports/owner-port-catalogue';

/**
 * Q-091 (AH-C2 P12-16 PR-3, RED FIRST): contract of the two raw-SQL replacement reads on SVC.payReads.
 *   N-6 bookingsWithCaptured: replaces the `NOT EXISTS (... "PaymentIntent" ...)` predicates of the Marketplace reward-expiry job and corporate-benefit sweep.
 *   N-7 refundFactsByIds:     replaces the `"Refund"` join of the Marketplace reward reconciliation (RC-6).
 * Design: Clinic `_docs/separation/P12_16_OWNER_OPS_N6_N7_PR4_DESIGN_2026-12-28.md` section 3.
 *
 * Every case is `it.failing` because neither op exists on main: the handle has no such method and the catalogue does not list it.
 *
 * DRAFT VEHICLE ONLY (coordinator ruling Q-118, Clinic mailbox 20261228T0610Z): `it.failing` is allowed here only because this file sits on draft
 * PR 240, which must never merge to main. Rules for every case below:
 *   FLIP: the implementing PR is P12-16 PR-3 (backend-components, `payReads` N-6/N-7). PR-3 carries these cases as plain `it`, with red-to-green
 *         evidence (the same case red at the PR-3 base, green at the PR-3 head). Each case names the code that turns it green.
 *   EXPIRY: PR-3 landing on main, or 2027-01-31, whichever comes first. After expiry this draft is closed, never merged.
 * A case that starts passing while still marked failing turns CI red, so a silent flip cannot happen.
 * Unit level with a stand-in database (no PostgreSQL); the parity matrices compare the op with the legacy SQL predicate over the same fixtures.
 */

interface ProposedN6N7 {
  bookingsWithCaptured(i: { bookingIds: string[] }): Promise<{ captured: string[]; created: string[] }>;
  refundFactsByIds(i: { refundIds: string[] }): Promise<{ items: Array<Record<string, unknown>> }>;
}

const STATUSES = ['CREATED', 'CAPTURED', 'FAILED', 'REFUNDED', 'PARTIALLY_REFUNDED'] as const;
const CAPTURED_LIKE = ['CAPTURED', 'PARTIALLY_REFUNDED', 'REFUNDED'];

type Pay = { id: string; bookingId: string | null; status: string; sub: string | null; amountMinor: number; currency: string; pspRef: string | null; checkoutUrl: string | null; cardLast4: string | null };
type Ref = { id: string; paymentId: string; amountMinor: number; status: string; reason: string; idempotencyKey: string; pspRefundRef: string | null; failureCode: string | null; createdAt: Date; settledAt: Date | null; failedAt: Date | null };

const pay = (o: Partial<Pay> & { id: string }): Pay => ({ bookingId: null, status: 'CREATED', sub: 'SUB_SECRET', amountMinor: 1000, currency: 'EGP', pspRef: 'psp_SECRET', checkoutUrl: 'https://psp/CHECKOUT_SECRET', cardLast4: '4242', ...o });
const ref = (o: Partial<Ref> & { id: string; paymentId: string }): Ref => ({
  amountMinor: 100, status: 'CREDITED', reason: 'FREE_TEXT_REASON_SECRET', idempotencyKey: 'idem_SECRET', pspRefundRef: 'psp_rf_SECRET', failureCode: null,
  createdAt: new Date('2026-12-02T10:00:00Z'), settledAt: new Date('2026-12-02T11:00:00Z'), failedAt: null, ...o,
});

const cond = (actual: unknown, c: unknown): boolean => {
  if (c && typeof c === 'object' && !(c instanceof Date)) {
    const x = c as { in?: unknown[]; notIn?: unknown[]; not?: unknown };
    if (x.in) return x.in.includes(actual);
    if (x.notIn) return !x.notIn.includes(actual);
    if ('not' in x) return x.not === null ? actual != null : actual !== x.not;
    return true;
  }
  return actual === c;
};
const match = (r: Record<string, unknown>, where: Record<string, unknown> = {}): boolean => Object.entries(where).every(([k, v]) => {
  if (k === 'OR') return (v as Array<Record<string, unknown>>).some((w) => match(r, w));
  if (k === 'AND') return (v as Array<Record<string, unknown>>).every((w) => match(r, w));
  return cond(r[k], v);
});
const pick = <T extends Record<string, unknown>>(r: T, select?: Record<string, unknown>) => (select ? Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, r[k]])) : r);

/** Read-only stand-in for the Pay tables: the where shapes a bounded read uses (`in`, equality, `not`, OR/AND), select, distinct and groupBy. Any write throws. */
function fakeDb(payments: Pay[], refunds: Ref[] = []) {
  const deny = jest.fn(async () => { throw new Error('payReads N-6/N-7 must never write'); });
  const table = <T extends Record<string, unknown>>(rows: T[]) => ({
    findMany: jest.fn(async ({ where, select, distinct, take }: any = {}) => {
      let out = rows.filter((r) => match(r, where));
      if (Array.isArray(distinct)) { const seen = new Set<string>(); out = out.filter((r) => { const k = distinct.map((d: string) => String(r[d])).join('\u0000'); if (seen.has(k)) return false; seen.add(k); return true; }); }
      if (take !== undefined) out = out.slice(0, take);
      return out.map((r) => pick(r, select));
    }),
    findUnique: jest.fn(async ({ where, select }: any) => { const r = rows.find((x) => x.id === where.id); return r ? pick(r, select) : null; }),
    groupBy: jest.fn(async ({ by, where }: any) => {
      const seen = new Map<string, Record<string, unknown>>();
      for (const r of rows.filter((x) => match(x, where))) { const k = (by as string[]).map((b) => String(r[b])).join('\u0000'); if (!seen.has(k)) seen.set(k, Object.fromEntries((by as string[]).map((b) => [b, r[b]]))); }
      return [...seen.values()];
    }),
    count: jest.fn(async ({ where }: any = {}) => rows.filter((r) => match(r, where)).length),
    create: deny, createMany: deny, update: deny, updateMany: deny, upsert: deny, delete: deny, deleteMany: deny,
  });
  return { paymentIntent: table(payments as never[]), refund: table(refunds as never[]), deny, $queryRaw: deny, $executeRaw: deny };
}

const handle = (db: ReturnType<typeof fakeDb>) => new PayReadsHandle(db as never) as unknown as ProposedN6N7;
const badCode = (p: Promise<unknown>, code: string) => expect(p).rejects.toMatchObject({ response: { code } });
const ids = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => `${prefix}${i}`);
const SECRETS = ['SUB_SECRET', 'psp_SECRET', 'CHECKOUT_SECRET', '4242', 'FREE_TEXT_REASON_SECRET', 'idem_SECRET', 'psp_rf_SECRET'];

/** The legacy predicates, verbatim in meaning: reward-expiry.job.ts:73/:75 and corporate-benefit.service.ts:131 (Marketplace). */
const legacyHasCaptured = (ps: Pay[], bookingId: string) => ps.some((p) => p.bookingId === bookingId && CAPTURED_LIKE.includes(p.status));
const legacyHasCreated = (ps: Pay[], bookingId: string) => ps.some((p) => p.bookingId === bookingId && p.status === 'CREATED');

describe('[RED Q-091 flip:PR-3 exp:2027-01-31] P12-16 PR-3 owner read ops N-6 bookingsWithCaptured and N-7 refundFactsByIds on SVC.payReads', () => {
  // FLIP to `it` in PR-3 when SERVICE_HANDLE_EXPOSURE.payReads.read lists bookingsWithCaptured and refundFactsByIds. EXPIRY PR-3 landing or 2027-01-31, whichever first.
  it.failing('[RED Q-091 flip:PR-3 exp:2027-01-31] catalogue: payReads lists N-6 and N-7 as provider-owned reads; claimSub stays the only command (reads carry no business key)', () => {
    const ex = SERVICE_HANDLE_EXPOSURE.payReads;
    expect(ex.zone).toBe('PROVIDER');
    expect(ex.read).toEqual(expect.arrayContaining(['bookingsWithCaptured', 'refundFactsByIds']));
    expect(ex.command).toEqual(['claimSub']);
    expect(Object.keys(ex.wire ?? {})).toEqual(['claimSub']);
  });

  describe('N-6 bookingsWithCaptured', () => {
    // FLIP to `it` in PR-3 when PayReadsHandle.bookingsWithCaptured exists and returns { captured, created }. EXPIRY PR-3 landing or 2027-01-31, whichever first.
    it.failing('[RED Q-091 flip:PR-3 exp:2027-01-31] shape: { captured, created } of booking ids only, sorted and deduplicated; unknown and non-string ids are absent; no amount, subject, PSP or card field', async () => {
      const db = fakeDb([
        pay({ id: 'p1', bookingId: 'bk_a', status: 'CAPTURED' }), pay({ id: 'p2', bookingId: 'bk_a', status: 'CREATED' }),
        pay({ id: 'p3', bookingId: 'bk_b', status: 'FAILED' }), pay({ id: 'p4', bookingId: 'bk_c', status: 'REFUNDED' }),
        pay({ id: 'p5', bookingId: 'bk_d', status: 'CREATED' }), pay({ id: 'p6', bookingId: 'bk_not_asked', status: 'CAPTURED' }),
      ]);
      const r = await handle(db).bookingsWithCaptured({ bookingIds: ['bk_d', 'bk_c', 'bk_a', 'bk_b', 'bk_a', 'bk_missing', '', 7 as never] });
      expect(r).toEqual({ captured: ['bk_a', 'bk_c'], created: ['bk_a', 'bk_d'] });
      expect(Object.keys(r).sort()).toEqual(['captured', 'created']);
      const wire = JSON.stringify(r);
      for (const s of [...SECRETS, 'bk_not_asked', 'amountMinor', 'p1']) expect(wire).not.toContain(s);
    });

    // FLIP to `it` in PR-3 when bookingsWithCaptured enforces PAY_READS_MAX_IDS and skips the query on empty input. EXPIRY PR-3 landing or 2027-01-31, whichever first.
    it.failing('[RED Q-091 flip:PR-3 exp:2027-01-31] bounds: at most PAY_READS_MAX_IDS booking ids (PAY_READS_TOO_MANY_IDS), empty input answers empty without a query', async () => {
      const db = fakeDb([]);
      const h = handle(db);
      await badCode(h.bookingsWithCaptured({ bookingIds: ids(PAY_READS_MAX_IDS + 1, 'bk_') }), 'PAY_READS_TOO_MANY_IDS');
      expect(await h.bookingsWithCaptured({ bookingIds: [] })).toEqual({ captured: [], created: [] });
      expect(db.paymentIntent.findMany).not.toHaveBeenCalled();
      expect(db.paymentIntent.groupBy).not.toHaveBeenCalled();
    });

    // FLIP to `it` in PR-3 when bookingsWithCaptured is a pure read (0 writes on repeat). EXPIRY PR-3 landing or 2027-01-31, whichever first.
    it.failing('[RED Q-091 flip:PR-3 exp:2027-01-31] replay: the same input twice gives the same answer and 0 writes (a read is safe to retry over the signed port)', async () => {
      const db = fakeDb([pay({ id: 'p1', bookingId: 'bk_a', status: 'CAPTURED' }), pay({ id: 'p2', bookingId: 'bk_b', status: 'CREATED' })]);
      const h = handle(db);
      const first = await h.bookingsWithCaptured({ bookingIds: ['bk_a', 'bk_b'] });
      const second = await h.bookingsWithCaptured({ bookingIds: ['bk_b', 'bk_a'] });
      expect(second).toEqual(first);
      expect(db.deny).not.toHaveBeenCalled();
    });

    // FLIP to `it` in PR-3 when bookingsWithCaptured matches the legacy NOT EXISTS predicates on all 32 status subsets. EXPIRY PR-3 landing or 2027-01-31, whichever first.
    it.failing('[RED Q-091 flip:PR-3 exp:2027-01-31] parity (property over every status subset): membership equals the legacy NOT EXISTS predicates for all 32 status combinations per booking', async () => {
      const payments: Pay[] = [];
      const bookingIds: string[] = [];
      for (let mask = 0; mask < 1 << STATUSES.length; mask++) {
        const bk = `bk_m${mask}`;
        bookingIds.push(bk);
        STATUSES.forEach((s, i) => { if (mask & (1 << i)) payments.push(pay({ id: `p_${mask}_${s}`, bookingId: bk, status: s })); });
      }
      payments.push(pay({ id: 'p_null_booking', bookingId: null, status: 'CAPTURED' }));
      const r = await handle(fakeDb(payments)).bookingsWithCaptured({ bookingIds });
      for (const bk of bookingIds) {
        expect([bk, r.captured.includes(bk)]).toEqual([bk, legacyHasCaptured(payments, bk)]);
        expect([bk, r.created.includes(bk)]).toEqual([bk, legacyHasCreated(payments, bk)]);
      }
      expect(r.captured).toHaveLength(28);
      expect(r.created).toHaveLength(16);
    });
  });

  describe('N-7 refundFactsByIds', () => {
    // FLIP to `it` in PR-3 when PayReadsHandle.refundFactsByIds exists and returns only the allow-listed refund facts. EXPIRY PR-3 landing or 2027-01-31, whichever first.
    it.failing('[RED Q-091 flip:PR-3 exp:2027-01-31] shape: per-refund facts (id, paymentId, integer amountMinor, status, dates) for named ids only; reason, idempotency key, PSP reference and failure code never leave the owner', async () => {
      const db = fakeDb([pay({ id: 'p1' })], [
        ref({ id: 'rf_1', paymentId: 'p1', amountMinor: 250, status: 'CREDITED' }), ref({ id: 'rf_2', paymentId: 'p1', amountMinor: 75, status: 'SETTLED' }),
        ref({ id: 'rf_not_asked', paymentId: 'p1', amountMinor: 999 }),
      ]);
      const r = await handle(db).refundFactsByIds({ refundIds: ['rf_2', 'rf_1', 'rf_1', 'rf_missing', '', 9 as never] });
      expect(r.items.map((x) => x.id).sort()).toEqual(['rf_1', 'rf_2']);
      for (const item of r.items) {
        expect(item).toEqual(expect.objectContaining({ id: expect.any(String), paymentId: 'p1', amountMinor: expect.any(Number), status: expect.any(String) }));
        expect(Number.isInteger(item.amountMinor)).toBe(true);
        for (const k of ['reason', 'idempotencyKey', 'pspRefundRef', 'failureCode', 'sub', 'checkoutUrl']) expect(item).not.toHaveProperty(k);
      }
      const wire = JSON.stringify(r);
      for (const s of [...SECRETS, 'rf_not_asked']) expect(wire).not.toContain(s);
    });

    // FLIP to `it` in PR-3 when refundFactsByIds enforces PAY_READS_MAX_IDS, answers empty without a query and writes nothing. EXPIRY PR-3 landing or 2027-01-31, whichever first.
    it.failing('[RED Q-091 flip:PR-3 exp:2027-01-31] bounds and replay: at most PAY_READS_MAX_IDS refund ids, empty answers empty, a repeat answers the same with 0 writes', async () => {
      const db = fakeDb([pay({ id: 'p1' })], [ref({ id: 'rf_1', paymentId: 'p1' })]);
      const h = handle(db);
      await badCode(h.refundFactsByIds({ refundIds: ids(PAY_READS_MAX_IDS + 1, 'rf_') }), 'PAY_READS_TOO_MANY_IDS');
      expect(await h.refundFactsByIds({ refundIds: [] })).toEqual({ items: [] });
      const a = await h.refundFactsByIds({ refundIds: ['rf_1'] });
      expect(await h.refundFactsByIds({ refundIds: ['rf_1'] })).toEqual(a);
      expect(a.items).toHaveLength(1);
      expect(db.deny).not.toHaveBeenCalled();
    });

    // FLIP to `it` in PR-3 when the CREDITED total over refundFactsByIds equals the legacy RC-6 join sum. EXPIRY PR-3 landing or 2027-01-31, whichever first.
    it.failing('[RED Q-091 flip:PR-3 exp:2027-01-31] reconciliation parity (RC-6): the CREDITED total over the op equals the legacy Refund JOIN RefundDestinationChoice sum on a 40-refund matrix, in integer minor units', async () => {
      const refundStatuses = ['REQUESTED', 'SETTLED', 'FAILED', 'CREDITED'];
      const refunds = Array.from({ length: 40 }, (_, i) => ref({ id: `rf_${i}`, paymentId: `p_${i % 7}`, amountMinor: 101 + i * 37, status: refundStatuses[i % 4] }));
      const creditChoice = refunds.filter((_, i) => i % 3 !== 1).map((r) => r.id); // the Marketplace-owned RefundDestinationChoice rows with choice CREDIT
      const legacy = refunds.filter((r) => creditChoice.includes(r.id) && r.status === 'CREDITED').reduce((s, r) => s + r.amountMinor, 0);
      const h = handle(fakeDb(Array.from({ length: 7 }, (_, i) => pay({ id: `p_${i}` })), refunds));
      let viaOp = 0;
      for (let i = 0; i < creditChoice.length; i += PAY_READS_MAX_IDS) {
        for (const f of (await h.refundFactsByIds({ refundIds: creditChoice.slice(i, i + PAY_READS_MAX_IDS) })).items) if (f.status === 'CREDITED') viaOp += f.amountMinor as number;
      }
      expect(Number.isInteger(viaOp)).toBe(true);
      expect(viaOp).toBe(legacy);
      expect(legacy).toBeGreaterThan(0);
    });
  });
});
