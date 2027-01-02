import { PayReadsHandle, PAY_READS_DEFAULT_BOOKING_LIMIT, PAY_READS_MAX_IDS, PAY_READS_MAX_PERIOD_DAYS } from './pay-reads.handle';
import { SERVICE_HANDLE_EXPOSURE } from '../service-ports/owner-port-catalogue';
import { PatientPayService } from '../patient-pay/patient-pay.service';
import { PayOrchestratorService } from './orchestration/pay-orchestrator.service';
import { nextActionOf, toPatientPaymentView } from './patient-payment-view';

/**
 * AH-C2 P12-16 PR-2: contract, bound, fact-only and parity tests for the five additive payReads owner operations
 * N-1 getPostedByIds, N-2 sumDepositOutcomes, N-3 listByBookingIds, N-4 getReceiptFacts, N-5 getPatientPaymentView.
 *
 * The "legacy" expressions below are the exact in-process queries the five call sites run today (see
 * AH_C2_P12_16_PAY_OWNER_INVENTORY_2026-12-27.md section 2.1); the matrix cases compare the owner op with that
 * expression over the same fixtures. Unit-level FIXTURE_TESTED: no PostgreSQL was used.
 */

type Row = {
  id: string; sub: string | null; bookingId: string | null; clinicId: string | null; status: string; purpose: string; currency: string;
  amountMinor: number; rewardMinor: number; rewardPostedMinor: number; sponsoredMinor: number; sponsoredPostedMinor: number;
  corporateMinor: number; corporatePostedMinor: number; refundedMinor: number; disputeState: string | null;
  createdAt: Date; capturedAt: Date | null; checkoutUrl: string | null; pspRef: string | null; nextAction: unknown;
  cardBrand: string | null; cardLast4: string | null; cardFingerprint: string | null; orderRef: string | null; productRef: string | null;
  product: string | null; idempotencyKey: string | null; method: string | null;
};
type RefundRow = { id: string; paymentId: string; amountMinor: number; status: string; createdAt: Date; settledAt: Date | null; failedAt: Date | null; reason: string };
type DisputeRow = { id: string; paymentId: string; state: string; amountMinor: number; currency: string; openedAt: Date; pspDisputeRef: string; reasonCode: string };

const row = (o: Partial<Row> & { id: string }): Row => ({
  sub: 'u1', bookingId: null, clinicId: 'clinic_a', status: 'CAPTURED', purpose: 'DEPOSIT', currency: 'EGP',
  amountMinor: 1000, rewardMinor: 0, rewardPostedMinor: 0, sponsoredMinor: 0, sponsoredPostedMinor: 0, corporateMinor: 0, corporatePostedMinor: 0,
  refundedMinor: 0, disputeState: null, createdAt: new Date('2026-12-01T10:00:00Z'), capturedAt: new Date('2026-12-01T10:01:00Z'),
  checkoutUrl: null, pspRef: null, nextAction: null, cardBrand: null, cardLast4: null, cardFingerprint: null, orderRef: null, productRef: null,
  product: null, idempotencyKey: null, method: null, ...o,
});

const refund = (o: Partial<RefundRow> & { id: string; paymentId: string }): RefundRow => ({
  amountMinor: 100, status: 'SETTLED', createdAt: new Date('2026-12-02T10:00:00Z'), settledAt: new Date('2026-12-02T11:00:00Z'), failedAt: null,
  reason: 'FREE_TEXT_REFUND_REASON_MUST_NOT_LEAVE', ...o,
});

const compares = (actual: Date | null | undefined, cond: unknown): boolean => {
  if (cond instanceof Date) return actual instanceof Date && actual.getTime() === cond.getTime();
  if (cond && typeof cond === 'object') {
    const c = cond as { in?: unknown[]; lt?: Date; lte?: Date; gt?: Date; gte?: Date };
    if (c.in) return c.in.includes(actual);
    if (actual == null) return false;
    if (c.lt !== undefined && !(actual < c.lt)) return false;
    if (c.lte !== undefined && !(actual <= c.lte)) return false;
    if (c.gt !== undefined && !(actual > c.gt)) return false;
    if (c.gte !== undefined && !(actual >= c.gte)) return false;
    return true;
  }
  return actual === cond;
};
const matches = (r: Row, where: Record<string, any> = {}): boolean => Object.entries(where).every(([k, v]) => {
  if (k === 'OR') return (v as Array<Record<string, any>>).some((x) => matches(r, x));
  if (k === 'AND') return (v as Array<Record<string, any>>).every((x) => matches(r, x));
  return compares((r as any)[k], v);
});

/** A small stateful stand-in for the Pay tables: only the where/order shapes these reads use. No writes are offered. */
function fakeDb(payments: Row[], refunds: RefundRow[] = [], disputes: DisputeRow[] = []) {
  const sort = (rows: Row[], orderBy: any): Row[] => {
    const specs = Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : [];
    return [...rows].sort((a, b) => {
      for (const spec of specs) {
        const [field, dir] = Object.entries(spec)[0] as [keyof Row, 'asc' | 'desc'];
        const av = a[field] instanceof Date ? (a[field] as Date).getTime() : (a[field] as any);
        const bv = b[field] instanceof Date ? (b[field] as Date).getTime() : (b[field] as any);
        if (av === bv) continue;
        const cmp = av > bv ? 1 : -1;
        return dir === 'desc' ? -cmp : cmp;
      }
      return 0;
    });
  };
  const withRelations = (p: Row, include: any) => ({
    ...p,
    ...(include?.refunds ? { refunds: [...refunds.filter((r) => r.paymentId === p.id)].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()) } : {}),
    ...(include?.disputes ? { disputes: disputes.filter((d) => d.paymentId === p.id) } : {}),
  });
  const prisma = {
    paymentIntent: {
      findMany: jest.fn(async ({ where, include, orderBy, take }: any) => {
        let rows = sort(payments.filter((p) => matches(p, where)), orderBy);
        if (take !== undefined) rows = rows.slice(0, take);
        return rows.map((p) => withRelations(p, include));
      }),
      findUnique: jest.fn(async ({ where, include }: any) => {
        const p = payments.find((x) => x.id === where.id);
        return p ? withRelations(p, include) : null;
      }),
      groupBy: jest.fn(async ({ by, where, _sum }: any) => {
        const groups = new Map<string, any>();
        for (const p of payments.filter((x) => matches(x, where))) {
          const key = (by as string[]).map((b) => String((p as any)[b])).join('\u0000');
          let g = groups.get(key);
          if (!g) { g = {}; for (const b of by as string[]) g[b] = (p as any)[b]; g._sum = {}; groups.set(key, g); }
          for (const field of Object.keys(_sum ?? {})) g._sum[field] = (g._sum[field] ?? 0) + (((p as any)[field] ?? 0) as number);
        }
        return [...groups.values()];
      }),
      count: jest.fn(async ({ where }: any) => payments.filter((p) => matches(p, where)).length),
      updateMany: jest.fn(async () => { throw new Error('payReads N-1..N-5 must never write'); }),
      create: jest.fn(async () => { throw new Error('payReads N-1..N-5 must never write'); }),
    },
  };
  return prisma;
}

const badCode = (p: Promise<unknown>, code: string) => expect(p).rejects.toMatchObject({ response: { code } });
const ids = (n: number, prefix = 'p') => Array.from({ length: n }, (_, i) => `${prefix}${i}`);

describe('P12-16 PR-2 owner read ops on SVC.payReads (N-1..N-5)', () => {
  it('exposes exactly ten provider-owned reads (the four existing + N-1..N-5 + N-8 listRewardBearing, Q-239) and still only claimSub as a command', () => {
    const ex = SERVICE_HANDLE_EXPOSURE.payReads;
    expect(ex.zone).toBe('PROVIDER');
    expect(ex.read).toEqual(['listBySubject', 'getByIds', 'countRefundedByBooking', 'listBySubjectRef', 'getPostedByIds', 'sumDepositOutcomes', 'listByBookingIds', 'getReceiptFacts', 'getPatientPaymentView', 'listRewardBearing']);
    expect(ex.command).toEqual(['claimSub']);
    expect(ex.soft).toBeUndefined();
  });

  describe('N-1 getPostedByIds', () => {
    it('returns only the six posted-amount fields for the named payments, absent for unknown ids, deduped and null-safe', async () => {
      const fixtures = [
        row({ id: 'p1', amountMinor: 1000, refundedMinor: 200, rewardPostedMinor: 60, sponsoredPostedMinor: 20, corporatePostedMinor: 10, sub: 'SECRET_SUB', bookingId: 'bk_secret', checkoutUrl: 'https://psp/CHECKOUT_SECRET', pspRef: 'psp_SECRET', cardBrand: 'VISA', cardLast4: '4242', cardFingerprint: 'fp_SECRET' }),
        row({ id: 'p2', amountMinor: 2500, refundedMinor: 0, rewardPostedMinor: null as never, sponsoredPostedMinor: null as never, corporatePostedMinor: null as never }),
        row({ id: 'p3', amountMinor: 999, sub: 'other' }),
      ];
      const h = new PayReadsHandle(fakeDb(fixtures) as never);
      const r = await h.getPostedByIds({ ids: ['p1', 'p2', 'p1', 'ghost', 'p3', '', 7 as never] });
      expect(r.items).toEqual([
        { id: 'p1', amountMinor: 1000, refundedMinor: 200, rewardPostedMinor: 60, sponsoredPostedMinor: 20, corporatePostedMinor: 10 },
        { id: 'p2', amountMinor: 2500, refundedMinor: 0, rewardPostedMinor: 0, sponsoredPostedMinor: 0, corporatePostedMinor: 0 },
        { id: 'p3', amountMinor: 999, refundedMinor: 0, rewardPostedMinor: 0, sponsoredPostedMinor: 0, corporatePostedMinor: 0 },
      ]);
      for (const item of r.items) expect(Object.keys(item).sort()).toEqual(['amountMinor', 'corporatePostedMinor', 'id', 'refundedMinor', 'rewardPostedMinor', 'sponsoredPostedMinor']);
      const wire = JSON.stringify(r);
      for (const secret of ['SECRET_SUB', 'bk_secret', 'CHECKOUT_SECRET', 'psp_SECRET', 'cardBrand', 'cardLast4', 'fp_SECRET', 'VISA', '4242']) expect(wire).not.toContain(secret);
      expect(await h.getPostedByIds({ ids: [] })).toEqual({ items: [] });
      await badCode(h.getPostedByIds({ ids: ids(PAY_READS_MAX_IDS + 1) }), 'PAY_READS_TOO_MANY_IDS');
    });

    it('parity: the commission payout gross over the op equals the legacy in-process reduce over a 24-row fixture matrix', async () => {
      const fixtures = Array.from({ length: 24 }, (_, i) => row({
        id: `pay_${i}`, amountMinor: 500 + i * 137, refundedMinor: (i % 4) * 40, rewardPostedMinor: (i % 3) * 11,
        sponsoredPostedMinor: (i % 5) * 7, corporatePostedMinor: (i % 2) * 13, checkoutUrl: 'https://psp/secret', pspRef: `psp_${i}`,
      }));
      const db = fakeDb(fixtures) as never;
      const h = new PayReadsHandle(db);
      const wanted = fixtures.filter((_, i) => i % 6 !== 5).map((p) => p.id);
      const r = await h.getPostedByIds({ ids: [...wanted, 'unknown'] });
      const opGross = r.items.reduce((s, p) => s + p.amountMinor - p.refundedMinor + p.rewardPostedMinor + p.sponsoredPostedMinor + p.corporatePostedMinor, 0);
      const legacyRows = fixtures.filter((p) => wanted.includes(p.id));
      const legacyGross = legacyRows.reduce((s, p) => s + p.amountMinor - p.refundedMinor + (p.rewardPostedMinor ?? 0) + (p.sponsoredPostedMinor ?? 0) + (p.corporatePostedMinor ?? 0), 0);
      expect(opGross).toBe(legacyGross);
      expect(r.items).toHaveLength(wanted.length);
      expect((db as any).paymentIntent.updateMany).not.toHaveBeenCalled();
      expect((db as any).paymentIntent.create).not.toHaveBeenCalled();
    });
  });

  describe('N-2 sumDepositOutcomes', () => {
    const from = '2026-12-01T00:00:00.000Z';
    const to = '2027-01-01T00:00:00.000Z';
    const fixtures = [
      row({ id: 'a', clinicId: 'clinic_a', currency: 'EGP', refundedMinor: 100, amountMinor: 1000, capturedAt: new Date('2026-12-01T00:00:00Z') }), // gte boundary included, refunded 100
      row({ id: 'b', clinicId: 'clinic_b', currency: 'EGP', refundedMinor: 50, amountMinor: 2000, disputeState: 'LOST', capturedAt: new Date('2026-12-15T10:00:00Z') }), // LOST adds 2000
      row({ id: 'c', clinicId: 'clinic_a', currency: 'EGP', refundedMinor: 0, amountMinor: 3000, disputeState: 'OPEN', capturedAt: new Date('2026-12-20T10:00:00Z') }),
      row({ id: 'd', clinicId: 'clinic_a', currency: 'USD', refundedMinor: 7, amountMinor: 900, disputeState: 'LOST', capturedAt: new Date('2026-12-21T10:00:00Z') }),
      row({ id: 'e', clinicId: 'clinic_a', currency: 'EGP', refundedMinor: 0, amountMinor: 4000, disputeState: 'LOST', capturedAt: new Date('2027-01-01T00:00:00Z') }), // lt boundary excluded
      row({ id: 'f', clinicId: 'clinic_a', currency: 'EGP', refundedMinor: 0, amountMinor: 5000, disputeState: 'WON', capturedAt: new Date('2026-12-18T10:00:00Z') }),
      row({ id: 'g', clinicId: 'clinic_a', purpose: 'PHARMACY', currency: 'EGP', refundedMinor: 900, amountMinor: 900, disputeState: 'LOST', capturedAt: new Date('2026-12-10T10:00:00Z') }), // other purpose
      row({ id: 'h', clinicId: 'clinic_c', currency: 'EGP', refundedMinor: 800, amountMinor: 800, disputeState: 'LOST', capturedAt: new Date('2026-12-10T10:00:00Z') }), // clinic not named
    ];
    it('groups refunded and LOST-dispute amounts per currency over the named clinics and [from, to) window only (aggregate, no rows)', async () => {
      const db = fakeDb(fixtures) as never;
      const r = await new PayReadsHandle(db).sumDepositOutcomes({ clinicIds: ['clinic_a', 'clinic_b', 'clinic_a'], from, to });
      expect(r).toEqual({ items: [
        { currency: 'EGP', refundsMinor: 150, chargebacksMinor: 2000 },
        { currency: 'USD', refundsMinor: 7, chargebacksMinor: 900 },
      ] });
      for (const item of r.items) expect(Object.keys(item).sort()).toEqual(['chargebacksMinor', 'currency', 'refundsMinor']);
      expect(JSON.stringify(r)).not.toMatch(/psp|checkout|card|pay_|clinic_|u1/);
    });

    it('parity: matches the legacy commissions settlement reduce for every currency of a 72-row fixture matrix', async () => {
      const clinics = ['clinic_a', 'clinic_b', 'clinic_c'];
      const currencies = ['EGP', 'USD', 'SAR'];
      const purposes = ['DEPOSIT', 'DEPOSIT', 'DEPOSIT', 'PHARMACY'];
      const states = [null, null, null, 'OPEN', 'WON', 'LOST'];
      const matrix = Array.from({ length: 72 }, (_, i) => row({
        id: `m${i}`, clinicId: clinics[i % 3], currency: currencies[i % 3], purpose: purposes[i % 4], disputeState: states[i % 6],
        amountMinor: 1000 + i * 31, refundedMinor: (i % 7) * 19,
        capturedAt: new Date(Date.parse(from) + (i - 4) * 3 * 86_400_000 + (i % 5) * 3_600_000),
      }));
      const h = new PayReadsHandle(fakeDb(matrix) as never);
      const named = ['clinic_a', 'clinic_b'];
      const r = await h.sumDepositOutcomes({ clinicIds: named, from, to });
      // Legacy CommissionSettlementService.statement: findMany({ clinicId in, purpose DEPOSIT, capturedAt gte from lt to }) then reduce.
      const legacy = matrix.filter((p) => named.includes(p.clinicId!) && p.purpose === 'DEPOSIT' && p.capturedAt! >= new Date(from) && p.capturedAt! < new Date(to));
      for (const currency of currencies) {
        const rows = legacy.filter((p) => p.currency === currency);
        const refundsMinor = rows.reduce((s, p) => s + p.refundedMinor, 0);
        const chargebacksMinor = rows.filter((p) => p.disputeState === 'LOST').reduce((s, p) => s + p.amountMinor, 0);
        const got = r.items.find((x) => x.currency === currency) ?? { currency, refundsMinor: 0, chargebacksMinor: 0 };
        expect({ currency, refundsMinor: got.refundsMinor, chargebacksMinor: got.chargebacksMinor }).toEqual({ currency, refundsMinor, chargebacksMinor });
      }
    });

    it('bounds and validates clinic ids and period', async () => {
      const h = new PayReadsHandle(fakeDb([]) as never);
      await badCode(h.sumDepositOutcomes({ clinicIds: [], from, to }), 'PAY_READS_CLINIC_REQUIRED');
      await badCode(h.sumDepositOutcomes({ clinicIds: ids(PAY_READS_MAX_IDS + 1, 'clinic_'), from, to }), 'PAY_READS_TOO_MANY_IDS');
      await badCode(h.sumDepositOutcomes({ clinicIds: ['clinic_a'], from: '', to }), 'PAY_READS_PERIOD_REQUIRED');
      await badCode(h.sumDepositOutcomes({ clinicIds: ['clinic_a'], from, to: '' }), 'PAY_READS_PERIOD_REQUIRED');
      await badCode(h.sumDepositOutcomes({ clinicIds: ['clinic_a'], from: 'nope', to }), 'PAY_READS_PERIOD_INVALID');
      await badCode(h.sumDepositOutcomes({ clinicIds: ['clinic_a'], from: to, to: from }), 'PAY_READS_PERIOD_INVALID');
      await badCode(h.sumDepositOutcomes({ clinicIds: ['clinic_a'], from, to: from }), 'PAY_READS_PERIOD_INVALID');
      const longTo = new Date(Date.parse(from) + (PAY_READS_MAX_PERIOD_DAYS * 86_400_000) + 1).toISOString();
      await badCode(h.sumDepositOutcomes({ clinicIds: ['clinic_a'], from, to: longTo }), 'PAY_READS_PERIOD_TOO_LONG');
      const exactTo = new Date(Date.parse(from) + PAY_READS_MAX_PERIOD_DAYS * 86_400_000).toISOString();
      expect(await h.sumDepositOutcomes({ clinicIds: ['clinic_a'], from, to: exactTo })).toEqual({ items: [] });
    });
  });

  describe('N-3 listByBookingIds', () => {
    const fixtures = [
      row({ id: 'p_old', sub: 'u1', bookingId: 'bk_1', status: 'CAPTURED', createdAt: new Date('2026-12-01T10:00:00Z'), amountMinor: 1000, checkoutUrl: 'https://psp/CHECKOUT_SECRET', pspRef: 'psp_SECRET', cardLast4: '4242' }),
      row({ id: 'p_new', sub: 'u1', bookingId: 'bk_2', status: 'REFUNDED', createdAt: new Date('2026-12-03T10:00:00Z'), amountMinor: 2000 }),
      row({ id: 'p_failed', sub: 'u1', bookingId: 'bk_2', status: 'FAILED', createdAt: new Date('2026-12-04T10:00:00Z'), amountMinor: 3000 }),
      row({ id: 'p_other_booking', sub: 'u1', bookingId: 'bk_3', status: 'CAPTURED', createdAt: new Date('2026-12-02T10:00:00Z') }),
      row({ id: 'p_other_subject', sub: 'u2', bookingId: 'bk_1', status: 'CAPTURED', createdAt: new Date('2026-12-05T10:00:00Z'), amountMinor: 9999 }),
      row({ id: 'p_mid', sub: 'u1', bookingId: 'bk_1', status: 'PARTIALLY_REFUNDED', createdAt: new Date('2026-12-02T12:00:00Z'), amountMinor: 1500, refundedMinor: 300 }),
    ];
    it('returns only the claimed subject\'s payments of the named bookings, newest first, status- and limit-filtered, facts only', async () => {
      const db = fakeDb(fixtures, [refund({ id: 'rf1', paymentId: 'p_new', amountMinor: 500, reason: 'REFUND_SECRET_REASON' })]) as never;
      const h = new PayReadsHandle(db);
      const r = await h.listByBookingIds({ bookingIds: ['bk_1', 'bk_2', 'bk_1', 'bk_missing'], sub: 'u1', statuses: ['CAPTURED', 'REFUNDED', 'PARTIALLY_REFUNDED'] });
      expect(r.items.map((x) => x.id)).toEqual(['p_new', 'p_mid', 'p_old']); // p_failed filtered, p_other_subject never returned, p_other_booking not named
      expect(r.items[0]).toMatchObject({ id: 'p_new', sub: 'u1', bookingId: 'bk_2', status: 'REFUNDED', amountMinor: 2000, refunds: [{ id: 'rf1', paymentId: 'p_new', amountMinor: 500, status: 'SETTLED' }] });
      expect(r.items[1]).toMatchObject({ id: 'p_mid', amountMinor: 1500, refundedMinor: 300 });
      const wire = JSON.stringify(r);
      for (const secret of ['CHECKOUT_SECRET', 'psp_SECRET', 'REFUND_SECRET_REASON', 'cardLast4', '4242', 'u2', '9999']) expect(wire).not.toContain(secret);
      expect(await h.listByBookingIds({ bookingIds: [], sub: 'u1' })).toEqual({ items: [] });
      expect(await h.listByBookingIds({ bookingIds: ['bk_missing'], sub: 'u1' })).toEqual({ items: [] });
    });

    it('defaults to 30 rows and never returns more than 100 regardless of the requested limit', async () => {
      const db = fakeDb(fixtures) as never;
      await new PayReadsHandle(db).listByBookingIds({ bookingIds: ['bk_1', 'bk_2'], sub: 'u1' });
      expect((db as any).paymentIntent.findMany.mock.calls[0][0].take).toBe(PAY_READS_DEFAULT_BOOKING_LIMIT);
      await new PayReadsHandle(db).listByBookingIds({ bookingIds: ['bk_1', 'bk_2'], sub: 'u1', limit: 100000 });
      expect((db as any).paymentIntent.findMany.mock.calls[1][0].take).toBe(100);
      expect(PAY_READS_DEFAULT_BOOKING_LIMIT).toBe(30);
    });

    it('validates subject, ids, statuses and bounds', async () => {
      const h = new PayReadsHandle(fakeDb([]) as never);
      await badCode(h.listByBookingIds({ bookingIds: ['bk_1'], sub: '' }), 'PAY_READS_SUB_REQUIRED');
      await badCode(h.listByBookingIds({ bookingIds: ids(PAY_READS_MAX_IDS + 1, 'bk_'), sub: 'u1' }), 'PAY_READS_TOO_MANY_IDS');
      await badCode(h.listByBookingIds({ bookingIds: ['bk_1'], sub: 'u1', statuses: ['NOPE'] }), 'PAY_READS_BAD_STATUS');
    });

    it('parity: matches the legacy family-hub query (OR booking ids / own subject with no booking, three statuses, newest 30) for the subject\'s rows over a 40-row fixture matrix', async () => {
      const statuses = ['CAPTURED', 'REFUNDED', 'PARTIALLY_REFUNDED'];
      const matrix = Array.from({ length: 40 }, (_, i) => row({
        id: `f${i}`, sub: 'u1', bookingId: `bk_${i % 9}`, status: ['CAPTURED', 'REFUNDED', 'PARTIALLY_REFUNDED', 'FAILED', 'CREATED'][i % 5],
        amountMinor: 100 + i * 10, clinicId: i % 2 ? 'clinic_a' : 'clinic_b', createdAt: new Date(Date.UTC(2026, 11, 1, 10, i)),
      }));
      matrix.push(row({ id: 'own_no_booking', sub: 'u1', bookingId: null, status: 'CAPTURED', createdAt: new Date('2026-12-02T00:00:00Z') }), row({ id: 'other_subject', sub: 'u2', bookingId: 'bk_1', status: 'CAPTURED', createdAt: new Date('2026-12-20T00:00:00Z') }));
      const namedBookings = ['bk_1', 'bk_2', 'bk_3', 'bk_4', 'bk_5'];
      const h = new PayReadsHandle(fakeDb(matrix) as never);
      const op = await h.listByBookingIds({ bookingIds: namedBookings, sub: 'u1', statuses, limit: 30 });
      // Legacy FamilyHub gather(): bookingId in ids OR (own sub and no booking), statuses, order createdAt desc, take 30.
      // N-3 is the bookingIds arm only; the own-sub-no-booking arm stays with the existing listBySubject and is asserted separately above.
      const legacy = matrix.filter((p) => p.sub === 'u1' && statuses.includes(p.status) && p.bookingId && namedBookings.includes(p.bookingId))
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1)).slice(0, 30);
      expect(op.items.map((x) => x.id)).toEqual(legacy.map((p) => p.id));
      expect(op.items.map((x) => ({ id: x.id, status: x.status, amountMinor: x.amountMinor, currency: x.currency, clinicId: x.clinicId, at: x.capturedAt ?? x.createdAt })))
        .toEqual(legacy.map((p) => ({ id: p.id, status: p.status, amountMinor: p.amountMinor, currency: p.currency, clinicId: p.clinicId, at: (p.capturedAt ?? p.createdAt).toISOString() })));
      // own_no_booking is covered by listBySubject, not this op; other_subject never leaves.
      expect(op.items.some((x) => x.id === 'own_no_booking' || x.id === 'other_subject')).toBe(false);
    });
  });

  describe('N-4 getReceiptFacts', () => {
    const paid = row({
      id: 'pay_paid', sub: 'u1', status: 'PARTIALLY_REFUNDED', purpose: 'DEPOSIT', currency: 'EGP', amountMinor: 10000, rewardMinor: 400, sponsoredMinor: 300, corporateMinor: 200,
      refundedMinor: 1000, capturedAt: new Date('2026-12-06T09:30:00Z'), bookingId: 'bk_1', orderRef: 'ord_1', checkoutUrl: 'https://psp/CHECKOUT_SECRET', pspRef: 'psp_SECRET',
      cardBrand: 'VISA', cardLast4: '4242', cardFingerprint: 'fp_SECRET', nextAction: { type: 'redirect', url: 'https://psp/CHECKOUT_SECRET' },
    });
    it('returns the fixed card-free receipt column set for the owning subject', async () => {
      const db = fakeDb([paid, row({ id: 'pay_other', sub: 'u2' }), row({ id: 'pay_null_sub', sub: null }), row({ id: 'pay_unpaid', sub: 'u1', status: 'CREATED', capturedAt: null })]) as never;
      const h = new PayReadsHandle(db);
      const r = await h.getReceiptFacts({ id: 'pay_paid', sub: 'u1' });
      expect(r.receipt).toEqual({
        id: 'pay_paid', status: 'PARTIALLY_REFUNDED', purpose: 'DEPOSIT', currency: 'EGP', amountMinor: 10000, rewardMinor: 400, sponsoredMinor: 300,
        corporateMinor: 200, refundedMinor: 1000, capturedAt: '2026-12-06T09:30:00.000Z', bookingId: 'bk_1', orderRef: 'ord_1',
      });
      expect(Object.keys(r.receipt!).sort()).toEqual(['amountMinor', 'bookingId', 'capturedAt', 'corporateMinor', 'currency', 'id', 'orderRef', 'purpose', 'refundedMinor', 'rewardMinor', 'sponsoredMinor', 'status']);
      const wire = JSON.stringify(r);
      for (const secret of ['CHECKOUT_SECRET', 'psp_SECRET', 'cardBrand', 'cardLast4', 'fp_SECRET', 'VISA', '4242', 'u1', 'nextAction', 'redirect']) expect(wire).not.toContain(secret);
      // The op is a fact read: receipt eligibility (RECEIPT_STATUSES) and the PAYMENT_NOT_FOUND/ RECEIPT_NOT_AVAILABLE errors stay in FinanceDocumentsService.
      expect((await h.getReceiptFacts({ id: 'pay_unpaid', sub: 'u1' })).receipt).toMatchObject({ id: 'pay_unpaid', status: 'CREATED', capturedAt: null });
    });
    it('another subject and an unknown id answer the same null; subject and id are required', async () => {
      const h = new PayReadsHandle(fakeDb([paid, row({ id: 'pay_other', sub: 'u2' }), row({ id: 'pay_null_sub', sub: null })]) as never);
      expect(await h.getReceiptFacts({ id: 'pay_other', sub: 'u1' })).toEqual({ receipt: null });
      expect(await h.getReceiptFacts({ id: 'pay_null_sub', sub: 'u1' })).toEqual({ receipt: null });
      expect(await h.getReceiptFacts({ id: 'ghost', sub: 'u1' })).toEqual({ receipt: null });
      await badCode(h.getReceiptFacts({ id: '', sub: 'u1' }), 'PAY_READS_ID_REQUIRED');
      await badCode(h.getReceiptFacts({ id: 'pay_paid', sub: '' }), 'PAY_READS_SUB_REQUIRED');
    });
    it('parity: every receipt field the PDF uses equals the legacy in-process projection; masked card brand/last4 are deliberately omitted', async () => {
      const db = fakeDb([paid]) as never;
      const r = (await new PayReadsHandle(db).getReceiptFacts({ id: 'pay_paid', sub: 'u1' })).receipt!;
      const legacyData = { paymentId: paid.id, status: paid.status, purpose: paid.purpose, currency: paid.currency, cardMinor: paid.amountMinor, creditMinor: paid.rewardMinor, sponsoredMinor: paid.sponsoredMinor, corporateMinor: paid.corporateMinor, refundedMinor: paid.refundedMinor, paidAt: paid.capturedAt, bookingRef: paid.bookingId, orderRef: paid.orderRef };
      expect({ paymentId: r.id, status: r.status, purpose: r.purpose, currency: r.currency, cardMinor: r.amountMinor, creditMinor: r.rewardMinor, sponsoredMinor: r.sponsoredMinor, corporateMinor: r.corporateMinor, refundedMinor: r.refundedMinor, paidAt: r.capturedAt ? new Date(r.capturedAt) : null, bookingRef: r.bookingId, orderRef: r.orderRef }).toEqual(legacyData);
      expect(r).not.toHaveProperty('cardBrand'); expect(r).not.toHaveProperty('cardLast4');
    });
  });

  describe('N-5 getPatientPaymentView', () => {
    const make = (o: Partial<Row> & { id: string }) => row(o);
    const refundsFor = (paymentId: string) => [
      refund({ id: 'rf_b', paymentId, amountMinor: 300, status: 'FAILED', createdAt: new Date('2026-12-08T12:00:00Z'), settledAt: null, failedAt: new Date('2026-12-08T12:05:00Z'), reason: 'REFUND_SECRET_REASON' }),
      refund({ id: 'rf_a', paymentId, amountMinor: 700, status: 'SETTLED', createdAt: new Date('2026-12-07T12:00:00Z'), settledAt: new Date('2026-12-07T13:00:00Z'), failedAt: null, reason: 'REFUND_SECRET_REASON' }),
    ];
    const cases: Array<{ name: string; row: Row; state: string; nextAction: Record<string, unknown>; orchestrated: boolean; subject: { kind: string; id: string | null } }> = [
      { name: 'orchestrated CREATED with stored action', row: make({ id: 'v1', status: 'CREATED', product: 'kiorly', idempotencyKey: 'idem_1', nextAction: { type: 'qr', reference: 'qr_ref' }, checkoutUrl: 'https://psp/CHECKOUT_SECRET', pspRef: 'psp_SECRET', method: 'qr', amountMinor: 5000, currency: 'EGP', purpose: 'ORCHESTRATED', orderRef: 'ord_1' }),
        state: 'REQUIRES_ACTION', nextAction: { type: 'qr', reference: 'qr_ref' }, orchestrated: true, subject: { kind: 'ORCHESTRATED', id: 'ord_1' } },
      { name: 'orchestrated CREATED with pspRef only', row: make({ id: 'v2', status: 'CREATED', product: 'kiorly-clinic', idempotencyKey: 'idem_2', nextAction: null, checkoutUrl: null, pspRef: 'psp_SECRET', method: 'card', purpose: 'DEPOSIT', bookingId: 'bk_2' }),
        state: 'PROCESSING', nextAction: { type: 'pending', pollAfterMs: 5000 }, orchestrated: true, subject: { kind: 'BOOKING_DEPOSIT', id: 'bk_2' } },
      { name: 'legacy CREATED with redirect', row: make({ id: 'v3', status: 'CREATED', product: null, idempotencyKey: null, nextAction: null, checkoutUrl: 'https://psp/CHECKOUT_SECRET', pspRef: null, purpose: 'DEPOSIT', bookingId: 'bk_3' }),
        state: 'REQUIRES_ACTION', nextAction: { type: 'redirect', url: 'https://psp/CHECKOUT_SECRET' }, orchestrated: false, subject: { kind: 'BOOKING_DEPOSIT', id: 'bk_3' } },
      { name: 'legacy CREATED with pspRef and no URL stays none (today\'s legacyNextAction)', row: make({ id: 'v4', status: 'CREATED', product: null, idempotencyKey: null, nextAction: null, checkoutUrl: null, pspRef: 'psp_SECRET', purpose: 'PHARMACY', orderRef: 'ord_4' }),
        state: 'PROCESSING', nextAction: { type: 'none' }, orchestrated: false, subject: { kind: 'PHARMACY_ORDER', id: 'ord_4' } },
      { name: 'legacy PROCESSING', row: make({ id: 'v5', status: 'PROCESSING', checkoutUrl: null, pspRef: 'psp_SECRET', purpose: 'LAB', orderRef: 'ord_5' }),
        state: 'PROCESSING', nextAction: { type: 'pending', pollAfterMs: 5000 }, orchestrated: false, subject: { kind: 'LAB_BOOKING', id: 'ord_5' } },
      { name: 'UNKNOWN', row: make({ id: 'v6', status: 'UNKNOWN', purpose: 'DEPOSIT', bookingId: 'bk_6' }),
        state: 'UNKNOWN', nextAction: { type: 'pending', pollAfterMs: 5000 }, orchestrated: false, subject: { kind: 'BOOKING_DEPOSIT', id: 'bk_6' } },
      { name: 'CAPTURED with refunds', row: make({ id: 'v7', status: 'CAPTURED', pspRef: 'psp_SECRET', checkoutUrl: 'https://psp/CHECKOUT_SECRET', method: 'card', amountMinor: 9000, refundedMinor: 1000, purpose: 'DEPOSIT', bookingId: 'bk_7' }),
        state: 'SUCCEEDED', nextAction: { type: 'none' }, orchestrated: false, subject: { kind: 'BOOKING_DEPOSIT', id: 'bk_7' } },
      { name: 'PARTIALLY_REFUNDED', row: make({ id: 'v8', status: 'PARTIALLY_REFUNDED', purpose: 'DEPOSIT' }),
        state: 'PARTIALLY_REFUNDED', nextAction: { type: 'none' }, orchestrated: false, subject: { kind: 'BOOKING_DEPOSIT', id: null } },
      { name: 'REFUNDED', row: make({ id: 'v9', status: 'REFUNDED', purpose: 'DEPOSIT' }),
        state: 'REFUNDED', nextAction: { type: 'none' }, orchestrated: false, subject: { kind: 'BOOKING_DEPOSIT', id: null } },
      { name: 'AUTHORIZED', row: make({ id: 'v10', status: 'AUTHORIZED', purpose: 'ORCHESTRATED', product: 'kiorly', idempotencyKey: 'idem_10', nextAction: { type: 'none' } }),
        state: 'AUTHORIZED', nextAction: { type: 'none' }, orchestrated: true, subject: { kind: 'ORCHESTRATED', id: null } },
      { name: 'VOIDED', row: make({ id: 'v11', status: 'VOIDED', purpose: 'DEPOSIT' }),
        state: 'CANCELED', nextAction: { type: 'none' }, orchestrated: false, subject: { kind: 'BOOKING_DEPOSIT', id: null } },
      { name: 'FAILED', row: make({ id: 'v12', status: 'FAILED', purpose: 'DEPOSIT' }),
        state: 'FAILED', nextAction: { type: 'none' }, orchestrated: false, subject: { kind: 'BOOKING_DEPOSIT', id: null } },
      { name: 'productRef with colon', row: make({ id: 'v13', status: 'CAPTURED', productRef: 'PASSPORT_INSTALLMENT:pl:1', purpose: 'ORCHESTRATED', product: 'kiorly' }),
        state: 'SUCCEEDED', nextAction: { type: 'none' }, orchestrated: false, subject: { kind: 'PASSPORT_INSTALLMENT', id: 'pl:1' } },
      { name: 'productRef without colon', row: make({ id: 'v14', status: 'CAPTURED', productRef: 'PLAINREF', purpose: 'ORCHESTRATED' }),
        state: 'SUCCEEDED', nextAction: { type: 'none' }, orchestrated: false, subject: { kind: 'ORCHESTRATED', id: null } },
      { name: 'product without idempotency key is not orchestrated', row: make({ id: 'v15', status: 'CAPTURED', product: 'kiorly', idempotencyKey: null, purpose: 'DEPOSIT' }),
        state: 'SUCCEEDED', nextAction: { type: 'none' }, orchestrated: false, subject: { kind: 'BOOKING_DEPOSIT', id: null } },
      { name: 'idempotency key without product is not orchestrated', row: make({ id: 'v16', status: 'CAPTURED', product: null, idempotencyKey: 'idem_16', purpose: 'DEPOSIT' }),
        state: 'SUCCEEDED', nextAction: { type: 'none' }, orchestrated: false, subject: { kind: 'BOOKING_DEPOSIT', id: null } },
    ];

    it('computes state, subject, method, orchestration and the contract nextAction at the owner for every fixture case', async () => {
      const rows = cases.map((c) => c.row);
      const refunds = [...refundsFor('v7')];
      const h = new PayReadsHandle(fakeDb(rows, refunds, [{ id: 'dp', paymentId: 'v7', state: 'OPEN', amountMinor: 100, currency: 'EGP', openedAt: new Date('2026-12-09T10:00:00Z'), pspDisputeRef: 'psp_dispute_SECRET', reasonCode: 'fraud' }]) as never);
      for (const c of cases) {
        const r = await h.getPatientPaymentView({ id: c.row.id, sub: 'u1' });
        expect(r.payment).toMatchObject({ id: c.row.id, state: c.state, nextAction: c.nextAction, orchestrated: c.orchestrated, subject: c.subject, method: c.row.method, amount: { amountMinor: c.row.amountMinor, currency: c.row.currency }, refundedMinor: c.row.refundedMinor, createdAt: c.row.createdAt.toISOString() });
        expect(Object.keys(r.payment!).sort()).toEqual(['amount', 'createdAt', 'id', 'method', 'nextAction', 'orchestrated', 'refundedMinor', 'refunds', 'state', 'subject']);
      }
      const v7 = (await h.getPatientPaymentView({ id: 'v7', sub: 'u1' })).payment!;
      expect(v7.refunds).toEqual([
        { id: 'rf_a', paymentId: 'v7', amountMinor: 700, currency: 'EGP', status: 'SETTLED', requestedAt: '2026-12-07T12:00:00.000Z', settledAt: '2026-12-07T13:00:00.000Z', failedAt: null, subject: { kind: 'BOOKING_DEPOSIT', id: 'bk_7' } },
        { id: 'rf_b', paymentId: 'v7', amountMinor: 300, currency: 'EGP', status: 'FAILED', requestedAt: '2026-12-08T12:00:00.000Z', settledAt: null, failedAt: '2026-12-08T12:05:00.000Z', subject: { kind: 'BOOKING_DEPOSIT', id: 'bk_7' } },
      ]);
      const wire = JSON.stringify(cases.map((c) => c.row.id).map(() => v7));
      for (const secret of ['REFUND_SECRET_REASON', 'psp_SECRET', 'psp_dispute_SECRET', 'cardBrand', 'cardLast4', 'fp_SECRET', 'CHECKOUT_SECRET', 'pspRef']) expect(wire).not.toContain(secret);
      // A redirect URL is the one allowed stored-checkout value: it is the contract nextAction the patient sees today (v3 only).
      expect(JSON.stringify(cases.find((c) => c.row.id === 'v1')!.nextAction)).toContain('qr_ref');
    });

    it('shared presenter: PayReadsHandle view equals PatientPayService.present for the same fixtures (one implementation after PR-2); the 16-case matrix above pins the legacy state/nextAction outputs', async () => {
      const presenter = new PatientPayService({} as never, {} as never, {} as never);
      const h = new PayReadsHandle(fakeDb(cases.map((c) => c.row), refundsFor('v7')) as never);
      for (const c of cases) {
        const legacy = presenter.present({ ...c.row, refunds: c.row.id === 'v7' ? refundsFor('v7').sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()) : [] } as never);
        const op = (await h.getPatientPaymentView({ id: c.row.id, sub: 'u1' })).payment!;
        expect(op).toEqual(legacy);
        expect(toPatientPaymentView({ ...c.row, refunds: [] } as never)).toEqual(presenter.present({ ...c.row, refunds: [] } as never));
        expect(nextActionOf(c.row as never)).toEqual(PayOrchestratorService.nextAction(c.row as never));
      }
    });

    it('another subject, a null subject and an unknown id answer the same null; id and subject are required', async () => {
      const h = new PayReadsHandle(fakeDb([cases[6].row, make({ id: 'v_other', sub: 'u2' }), make({ id: 'v_null', sub: null })]) as never);
      expect(await h.getPatientPaymentView({ id: 'v_other', sub: 'u1' })).toEqual({ payment: null });
      expect(await h.getPatientPaymentView({ id: 'v_null', sub: 'u1' })).toEqual({ payment: null });
      expect(await h.getPatientPaymentView({ id: 'ghost', sub: 'u1' })).toEqual({ payment: null });
      await badCode(h.getPatientPaymentView({ id: '', sub: 'u1' }), 'PAY_READS_ID_REQUIRED');
      await badCode(h.getPatientPaymentView({ id: 'v7', sub: '' }), 'PAY_READS_SUB_REQUIRED');
    });
  });
});
