import { PayReadsHandle, PAY_READS_MAX_IDS, PAY_READS_MAX_LIMIT } from './pay-reads.handle';
import { SERVICE_HANDLE_EXPOSURE } from '../service-ports/owner-port-catalogue';
import { SVC } from '../common/ports/service-handles';

type P = { id: string; sub: string | null; bookingId: string | null; clinicId: string | null; status: string; purpose: string; currency: string; amountMinor: number; rewardMinor: number; refundedMinor: number; disputeState: string | null; createdAt: Date; capturedAt: Date | null; checkoutUrl?: string; pspRef?: string };
type R = { id: string; paymentId: string; amountMinor: number; status: string; createdAt: Date; settledAt: Date | null; reason: string };

/** A small stateful stand-in for the Pay tables: it evaluates exactly the where-shapes the handle uses, with the same atomic guarded updateMany a database gives. */
type D = { id: string; paymentId: string; state: string; amountMinor: number; currency: string; openedAt: Date; pspDisputeRef: string; reasonCode: string };
function fakeDb(payments: P[], refunds: R[] = [], disputes: D[] = []) {
  const match = (p: P, w: Record<string, any>): boolean => Object.entries(w).every(([k, v]) => {
    if (k === 'OR') return (v as Array<Record<string, any>>).some((x) => match(p, x));
    const val = (p as any)[k];
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      if ('in' in v) return v.in.includes(val);
      if ('lt' in v) return val < v.lt;
    }
    if (v instanceof Date) return val instanceof Date && val.getTime() === v.getTime();
    return val === v;
  });
  const prisma = {
    paymentIntent: {
      findMany: jest.fn(async ({ where, include, orderBy, take }: any) => {
        let rows = payments.filter((p) => match(p, where));
        const dir = Array.isArray(orderBy) ? orderBy[0].createdAt : orderBy?.createdAt;
        rows = rows.sort((a, b) => (dir === 'desc' ? b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1) : a.createdAt.getTime() - b.createdAt.getTime()));
        if (take) rows = rows.slice(0, take);
        return rows.map((p) => ({ ...p, ...(include?.refunds ? { refunds: refunds.filter((r) => r.paymentId === p.id) } : {}), ...(include?.disputes ? { disputes: disputes.filter((d) => d.paymentId === p.id) } : {}) }));
      }),
      count: jest.fn(async ({ where }: any) => payments.filter((p) => match(p, where)).length),
      findUnique: jest.fn(async ({ where }: any) => payments.find((p) => p.id === where.id) ?? null),
      updateMany: jest.fn(async ({ where, data }: any) => { const hit = payments.filter((p) => match(p, where)); hit.forEach((p) => Object.assign(p, data)); return { count: hit.length }; }),
    },
  };
  return prisma;
}
const pay = (o: Partial<P> & { id: string }): P => ({ sub: 'u1', bookingId: null, clinicId: 'clinic_1', status: 'CAPTURED', purpose: 'DEPOSIT', currency: 'EGP', amountMinor: 1000, rewardMinor: 0, refundedMinor: 0, disputeState: null, createdAt: new Date('2026-12-01T10:00:00Z'), capturedAt: new Date('2026-12-01T10:01:00Z'), checkoutUrl: 'https://psp/secret', pspRef: 'psp_1', ...o });

describe('SVC.payReads (AH-C1 P1)', () => {
  it('is a provider-owned handle with ten reads and one keyed command (strict, fail closed)', () => {
    const ex = SERVICE_HANDLE_EXPOSURE.payReads;
    expect(ex.zone).toBe('PROVIDER'); expect(ex.read).toEqual(['listBySubject', 'getByIds', 'countRefundedByBooking', 'listBySubjectRef', 'getPostedByIds', 'sumDepositOutcomes', 'listByBookingIds', 'getReceiptFacts', 'getPatientPaymentView', 'listRewardBearing']); expect(ex.command).toEqual(['claimSub']); expect(ex.soft).toBeUndefined();
    expect(SVC.payReads).toBeDefined();
    // the key is subject + booking + payment: a retry replays, another payment or subject is another key
    expect(ex.wire!.claimSub([{ intentId: 'pay_1', sub: 'u1', bookingId: 'bk_1' }]).businessKey).toBe('pay-claim-sub:u1:bk_1:pay_1');
    expect(ex.wire!.claimSub([{ intentId: 'pay_1', sub: 'u1' }]).businessKey).toBe('pay-claim-sub:u1:-:pay_1');
    expect(ex.wire!.claimSub([{ intentId: 'pay_2', sub: 'u1', bookingId: 'bk_1' }]).businessKey).not.toBe(ex.wire!.claimSub([{ intentId: 'pay_1', sub: 'u1', bookingId: 'bk_1' }]).businessKey);
    expect(() => ex.wire!.claimSub([{ sub: 'u1' }])).toThrow(); expect(() => ex.wire!.claimSub([{ intentId: 'pay_1' }])).toThrow();
  });

  it('listBySubject returns only that subject, newest first, with refunds, and never card or PSP data', async () => {
    const db = fakeDb([pay({ id: 'p1', createdAt: new Date('2026-12-01T10:00:00Z') }), pay({ id: 'p2', createdAt: new Date('2026-12-02T10:00:00Z'), status: 'PARTIALLY_REFUNDED', refundedMinor: 400 }), pay({ id: 'x', sub: 'other' }), pay({ id: 'p3', status: 'FAILED', createdAt: new Date('2026-12-03T10:00:00Z') })],
      [{ id: 'rf1', paymentId: 'p2', amountMinor: 400, status: 'SETTLED', createdAt: new Date('2026-12-02T11:00:00Z'), settledAt: new Date('2026-12-02T12:00:00Z'), reason: 'free text that must not leave Pay' }]);
    const h = new PayReadsHandle(db as never);
    const r = await h.listBySubject({ sub: 'u1', statuses: ['CAPTURED', 'REFUNDED', 'PARTIALLY_REFUNDED'] });
    expect(r.items.map((x) => x.id)).toEqual(['p2', 'p1']); expect(r.nextBefore).toBeNull();
    expect(r.items[0]).toMatchObject({ clinicId: 'clinic_1', amountMinor: 1000, refundedMinor: 400, refunds: [{ id: 'rf1', paymentId: 'p2', amountMinor: 400, status: 'SETTLED' }] });
    const wire = JSON.stringify(r); expect(wire).not.toContain('psp'); expect(wire).not.toContain('checkoutUrl'); expect(wire).not.toContain('free text'); expect(wire).not.toContain('other');
    await expect(h.listBySubject({ sub: '' })).rejects.toMatchObject({ response: { code: 'PAY_READS_SUB_REQUIRED' } });
    await expect(h.listBySubject({ sub: 'u1', statuses: ['NOPE'] })).rejects.toMatchObject({ response: { code: 'PAY_READS_BAD_STATUS' } });
  });

  it('facts carry the chargebacks of a payment (state and amount only, no PSP reference or reason)', async () => {
    const h = new PayReadsHandle(fakeDb([pay({ id: 'p1' }), pay({ id: 'p2' })], [], [{ id: 'dp_1', paymentId: 'p1', state: 'OPEN', amountMinor: 700, currency: 'EGP', openedAt: new Date('2026-12-05T10:00:00Z'), pspDisputeRef: 'psp_dispute_secret', reasonCode: 'fraud' }]) as never);
    const r = await h.getByIds({ ids: ['p1', 'p2'] });
    expect(r.items.find((x) => x.id === 'p1')!.disputes).toEqual([{ id: 'dp_1', paymentId: 'p1', state: 'OPEN', amountMinor: 700, currency: 'EGP', openedAt: '2026-12-05T10:00:00.000Z' }]);
    expect(r.items.find((x) => x.id === 'p2')!.disputes).toEqual([]);
    expect(JSON.stringify(r)).not.toContain('psp_dispute_secret'); expect(JSON.stringify(r)).not.toContain('fraud');
  });

  it('pages without gaps or repeats and caps the limit', async () => {
    const all = Array.from({ length: 5 }, (_, n) => pay({ id: `p${n}`, createdAt: new Date(Date.UTC(2026, 11, 1, 10, n)) }));
    const h = new PayReadsHandle(fakeDb(all) as never);
    const a = await h.listBySubject({ sub: 'u1', limit: 2 }); expect(a.items.map((x) => x.id)).toEqual(['p4', 'p3']); expect(a.nextBefore).toBeTruthy();
    const b = await h.listBySubject({ sub: 'u1', limit: 2, before: a.nextBefore! }); expect(b.items.map((x) => x.id)).toEqual(['p2', 'p1']);
    const c = await h.listBySubject({ sub: 'u1', limit: 2, before: b.nextBefore! }); expect(c.items.map((x) => x.id)).toEqual(['p0']); expect(c.nextBefore).toBeNull();
    await expect(h.listBySubject({ sub: 'u1', before: 'garbage' })).rejects.toMatchObject({ response: { code: 'PAY_READS_BAD_CURSOR' } });
    const db = fakeDb(all); await new PayReadsHandle(db as never).listBySubject({ sub: 'u1', limit: 100000 }); expect(db.paymentIntent.findMany.mock.calls[0][0].take).toBe(PAY_READS_MAX_LIMIT + 1);
  });

  it('getByIds is bounded, absent for unknown ids, and subject-scoped when asked', async () => {
    const h = new PayReadsHandle(fakeDb([pay({ id: 'p1' }), pay({ id: 'p2', sub: 'someone-else' })]) as never);
    expect((await h.getByIds({ ids: ['p1', 'p2', 'ghost'] })).items.map((x) => x.id).sort()).toEqual(['p1', 'p2']);
    expect((await h.getByIds({ ids: ['p1', 'p2'], sub: 'u1' })).items.map((x) => x.id)).toEqual(['p1']);
    expect((await h.getByIds({ ids: [] })).items).toEqual([]);
    await expect(h.getByIds({ ids: Array.from({ length: PAY_READS_MAX_IDS + 1 }, (_, n) => `p${n}`) })).rejects.toMatchObject({ response: { code: 'PAY_READS_TOO_MANY_IDS' } });
  });

  it('countRefundedByBooking counts refunded, partly refunded and open or lost disputes only', async () => {
    const h = new PayReadsHandle(fakeDb([pay({ id: 'a', bookingId: 'bk', status: 'REFUNDED' }), pay({ id: 'b', bookingId: 'bk', status: 'PARTIALLY_REFUNDED' }), pay({ id: 'c', bookingId: 'bk', disputeState: 'OPEN' }), pay({ id: 'd', bookingId: 'bk', disputeState: 'WON' }), pay({ id: 'e', bookingId: 'bk' }), pay({ id: 'f', bookingId: 'other', status: 'REFUNDED' })]) as never);
    expect(await h.countRefundedByBooking({ bookingId: 'bk' })).toEqual({ count: 3 });
    expect(await h.countRefundedByBooking({ bookingId: 'none' })).toEqual({ count: 0 });
    await expect(h.countRefundedByBooking({ bookingId: '' })).rejects.toMatchObject({ response: { code: 'PAY_READS_BOOKING_REQUIRED' } });
  });

  describe('claimSub', () => {
    it('attaches the subject once; a repeat and a concurrent duplicate never claim twice, and never touch money', async () => {
      const rows = [pay({ id: 'p1', sub: null, bookingId: 'bk' })];
      const db = fakeDb(rows); const h = new PayReadsHandle(db as never);
      const results = await Promise.all([h.claimSub({ intentId: 'p1', sub: 'u1', bookingId: 'bk' }), h.claimSub({ intentId: 'p1', sub: 'u1', bookingId: 'bk' }), h.claimSub({ intentId: 'p1', sub: 'u1', bookingId: 'bk' })]);
      expect(results.filter((r) => r.claimed)).toHaveLength(1); expect(results.filter((r) => r.already)).toHaveLength(2);
      expect(rows[0]).toMatchObject({ sub: 'u1', amountMinor: 1000, status: 'CAPTURED', refundedMinor: 0 }); expect(rows).toHaveLength(1);
      expect(await h.claimSub({ intentId: 'p1', sub: 'u1', bookingId: 'bk' })).toEqual({ claimed: false, already: true });
      const writes = db.paymentIntent.updateMany.mock.calls.map((c: any[]) => Object.keys(c[0].data)); expect(writes.every((k: string[]) => k.length === 1 && k[0] === 'sub')).toBe(true); // only the subject column is ever written
    });

    it('never overwrites another subject or a payment of another booking, and an unknown payment is a 404 (no other path is tried)', async () => {
      const rows = [pay({ id: 'p1', sub: 'owner' }), pay({ id: 'p2', sub: null, bookingId: 'bk_a' })];
      const h = new PayReadsHandle(fakeDb(rows) as never);
      await expect(h.claimSub({ intentId: 'p1', sub: 'thief' })).rejects.toMatchObject({ response: { code: 'PAY_CLAIM_CONFLICT' } }); expect(rows[0].sub).toBe('owner');
      await expect(h.claimSub({ intentId: 'p2', sub: 'u1', bookingId: 'bk_b' })).rejects.toMatchObject({ response: { code: 'PAY_CLAIM_CONFLICT' } }); expect(rows[1].sub).toBeNull();
      await expect(h.claimSub({ intentId: 'ghost', sub: 'u1' })).rejects.toMatchObject({ response: { code: 'PAY_CLAIM_NOT_FOUND' } });
      await expect(h.claimSub({ intentId: '', sub: 'u1' })).rejects.toMatchObject({ response: { code: 'PAY_CLAIM_BAD_INPUT' } });
    });
  });
});
