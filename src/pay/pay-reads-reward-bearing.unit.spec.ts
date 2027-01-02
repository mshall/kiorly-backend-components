import fc from 'fast-check';
import { PayReadsHandle, PAY_READS_DEFAULT_LIMIT, PAY_READS_MAX_LIMIT, PAY_READS_MAX_PERIOD_DAYS } from './pay-reads.handle';
import { SERVICE_HANDLE_EXPOSURE } from '../service-ports/owner-port-catalogue';

/**
 * Q-239 (coordinator ruling Q-118 D-3, option (b)): N-8 `listRewardBearing` on SVC.payReads, the bounded owner read that replaces the `"PaymentIntent"` half of the
 * Marketplace reward reconciliation RC-4 (`reward-reconcile.job.ts`: every payment with `rewardMinor > 0`, its status, compared with the RESTORED lots).
 * Measurement (Marketplace main `252a8e57`): `rewardMinor` and the `REFUNDED` status live only on `PaymentIntent` (PLATFORM database, pay ledger set), so the
 * owner answers them; the Marketplace keeps the lot sums and compares. Design: Clinic `_docs/separation/P12_16_OWNER_OPS_N6_N7_PR4_DESIGN_2026-12-28.md` 8.1.
 *
 * Read only: no idempotency key is needed (nothing is written), no ledger entry, no outbox event. Integer minor units. Bounded by period (at most
 * PAY_READS_MAX_PERIOD_DAYS) and page size (1..PAY_READS_MAX_LIMIT, keyset cursor). Fact-only: id, status, rewardMinor.
 * DRAFT VEHICLE (PR 240, never merges): the implementing PR is P12-16 PR-3, which carries these cases unchanged. Unit level with a stand-in database (no PostgreSQL).
 */

type Pay = {
  id: string; status: string; rewardMinor: number; amountMinor: number; createdAt: Date;
  sub: string | null; bookingId: string | null; pspRef: string | null; checkoutUrl: string | null; cardLast4: string | null;
};
const pay = (o: Partial<Pay> & { id: string }): Pay => ({
  status: 'CAPTURED', rewardMinor: 0, amountMinor: 1000, createdAt: new Date('2026-12-10T10:00:00Z'),
  sub: 'SUB_SECRET', bookingId: 'bk_SECRET', pspRef: 'psp_SECRET', checkoutUrl: 'https://psp/CHECKOUT_SECRET', cardLast4: '4242', ...o,
});

const cmp = (a: unknown, b: unknown) => (a instanceof Date && b instanceof Date ? a.getTime() - b.getTime() : a === b ? 0 : (a as string | number) > (b as string | number) ? 1 : -1);
const cond = (actual: unknown, c: unknown): boolean => {
  if (c && typeof c === 'object' && !(c instanceof Date)) {
    const x = c as { gt?: unknown; gte?: unknown; lt?: unknown; lte?: unknown; in?: unknown[] };
    if (x.in) return x.in.includes(actual);
    if (actual == null) return false;
    if (x.gt !== undefined && !(cmp(actual, x.gt) > 0)) return false;
    if (x.gte !== undefined && !(cmp(actual, x.gte) >= 0)) return false;
    if (x.lt !== undefined && !(cmp(actual, x.lt) < 0)) return false;
    if (x.lte !== undefined && !(cmp(actual, x.lte) <= 0)) return false;
    return true;
  }
  return cmp(actual, c) === 0;
};
const matches = (r: Pay, where: Record<string, unknown> = {}): boolean => Object.entries(where).every(([k, v]) => {
  if (k === 'OR') return (v as Array<Record<string, unknown>>).some((x) => matches(r, x));
  if (k === 'AND') return (v as Array<Record<string, unknown>>).every((x) => matches(r, x));
  return cond((r as Record<string, unknown>)[k], v);
});

/** Stand-in for the PaymentIntent table: findMany with where / orderBy / take / select only. Any write throws. */
function fakeDb(rows: Pay[]) {
  const calls: Array<{ take?: number; select?: Record<string, boolean> }> = [];
  const refuse = async () => { throw new Error('listRewardBearing must never write'); };
  const prisma = {
    paymentIntent: {
      findMany: jest.fn(async ({ where, orderBy, take, select }: { where: Record<string, unknown>; orderBy?: Array<Record<string, 'asc' | 'desc'>>; take?: number; select?: Record<string, boolean> }) => {
        calls.push({ take, select });
        const specs = orderBy ?? [];
        let out = rows.filter((r) => matches(r, where)).sort((a, b) => {
          for (const s of specs) { const [f, d] = Object.entries(s)[0]; const c = cmp((a as Record<string, unknown>)[f], (b as Record<string, unknown>)[f]); if (c) return d === 'desc' ? -c : c; }
          return 0;
        });
        if (take !== undefined) out = out.slice(0, take);
        return out.map((r) => (select ? Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, (r as Record<string, unknown>)[k]])) : r));
      }),
      findUnique: jest.fn(refuse), update: jest.fn(refuse), updateMany: jest.fn(refuse), create: jest.fn(refuse), delete: jest.fn(refuse), groupBy: jest.fn(refuse), count: jest.fn(refuse),
    },
    $queryRaw: jest.fn(refuse), $executeRaw: jest.fn(refuse),
  };
  return { prisma, calls };
}

const FROM = '2026-12-01T00:00:00.000Z';
const TO = '2027-01-01T00:00:00.000Z';
const badCode = (p: Promise<unknown>, code: string) => expect(p).rejects.toMatchObject({ response: { code } });

/** Walks every page; fails the test instead of looping forever. */
async function drain(h: PayReadsHandle, i: { from: string; to: string; limit?: number }) {
  const out: Array<{ id: string; status: string; rewardMinor: number }> = [];
  let after: string | undefined;
  for (let page = 0; page < 10_000; page++) {
    const r = await h.listRewardBearing({ ...i, ...(after ? { after } : {}) });
    out.push(...r.items);
    if (!r.nextAfter) return out;
    after = r.nextAfter;
  }
  throw new Error('pagination did not terminate');
}

describe('Q-239 D-3 N-8 payReads.listRewardBearing (bounded owner read for RC-4)', () => {
  it('is exposed as a provider-owned READ on SVC.payReads, never a command', () => {
    const ex = SERVICE_HANDLE_EXPOSURE.payReads;
    expect(ex.zone).toBe('PROVIDER');
    expect(ex.read).toContain('listRewardBearing');
    expect(ex.command).not.toContain('listRewardBearing');
    expect(ex.command).toEqual(['claimSub']);
  });

  it('returns only reward-bearing payments created in [from, to), oldest first, with id, status and integer rewardMinor only', async () => {
    const { prisma } = fakeDb([
      pay({ id: 'p_in_refunded', status: 'REFUNDED', rewardMinor: 300, createdAt: new Date('2026-12-05T00:00:00Z') }),
      pay({ id: 'p_in_captured', status: 'CAPTURED', rewardMinor: 150, createdAt: new Date('2026-12-02T00:00:00Z') }),
      pay({ id: 'p_from_edge', status: 'PARTIALLY_REFUNDED', rewardMinor: 1, createdAt: new Date(FROM) }),
      pay({ id: 'p_to_edge', rewardMinor: 50, createdAt: new Date(TO) }),
      pay({ id: 'p_before', rewardMinor: 50, createdAt: new Date('2026-11-30T23:59:59.999Z') }),
      pay({ id: 'p_zero', rewardMinor: 0, createdAt: new Date('2026-12-03T00:00:00Z') }),
    ]);
    const r = await new PayReadsHandle(prisma as never).listRewardBearing({ from: FROM, to: TO });
    expect(r).toEqual({
      items: [
        { id: 'p_from_edge', status: 'PARTIALLY_REFUNDED', rewardMinor: 1 },
        { id: 'p_in_captured', status: 'CAPTURED', rewardMinor: 150 },
        { id: 'p_in_refunded', status: 'REFUNDED', rewardMinor: 300 },
      ],
      nextAfter: null,
    });
    for (const item of r.items) { expect(Object.keys(item).sort()).toEqual(['id', 'rewardMinor', 'status']); expect(Number.isSafeInteger(item.rewardMinor)).toBe(true); }
    const wire = JSON.stringify(r);
    for (const secret of ['SUB_SECRET', 'bk_SECRET', 'psp_SECRET', 'CHECKOUT_SECRET', '4242', 'amountMinor']) expect(wire).not.toContain(secret);
  });

  it('pages with a keyset cursor: every payment exactly once, ties on createdAt broken by id, the last page answers nextAfter null', async () => {
    const at = new Date('2026-12-07T08:00:00Z');
    const rows = ['p5', 'p3', 'p1', 'p4', 'p2'].map((id, n) => pay({ id, rewardMinor: 10 + n, createdAt: n < 3 ? at : new Date('2026-12-08T08:00:00Z') }));
    const { prisma, calls } = fakeDb(rows);
    const h = new PayReadsHandle(prisma as never);
    const first = await h.listRewardBearing({ from: FROM, to: TO, limit: 2 });
    expect(first.items.map((x) => x.id)).toEqual(['p1', 'p3']);
    expect(first.nextAfter).toEqual(expect.any(String));
    const all = await drain(h, { from: FROM, to: TO, limit: 2 });
    expect(all.map((x) => x.id)).toEqual(['p1', 'p3', 'p5', 'p2', 'p4']);
    expect(calls.every((c) => c.take !== undefined && c.take <= 3)).toBe(true);
  });

  it('defaults the page to PAY_READS_DEFAULT_LIMIT and never asks the database for more than PAY_READS_MAX_LIMIT + 1 rows', async () => {
    const rows = Array.from({ length: PAY_READS_MAX_LIMIT + 5 }, (_, n) => pay({ id: `p${String(n).padStart(4, '0')}`, rewardMinor: 1 + n, createdAt: new Date(Date.parse(FROM) + n * 60_000) }));
    const { prisma, calls } = fakeDb(rows);
    const h = new PayReadsHandle(prisma as never);
    const d = await h.listRewardBearing({ from: FROM, to: TO });
    expect(d.items).toHaveLength(PAY_READS_DEFAULT_LIMIT);
    const m = await h.listRewardBearing({ from: FROM, to: TO, limit: PAY_READS_MAX_LIMIT });
    expect(m.items).toHaveLength(PAY_READS_MAX_LIMIT);
    expect(m.nextAfter).toEqual(expect.any(String));
    expect(Math.max(...calls.map((c) => c.take ?? Infinity))).toBe(PAY_READS_MAX_LIMIT + 1);
    expect(calls.every((c) => c.select && Object.keys(c.select).sort().join() === 'createdAt,id,rewardMinor,status')).toBe(true);
  });

  it('refuses an unbounded or malformed request with a typed 400 before touching the database', async () => {
    const { prisma } = fakeDb([pay({ id: 'p1', rewardMinor: 5 })]);
    const h = new PayReadsHandle(prisma as never);
    await badCode(h.listRewardBearing({} as never), 'PAY_READS_PERIOD_REQUIRED');
    await badCode(h.listRewardBearing({ from: FROM } as never), 'PAY_READS_PERIOD_REQUIRED');
    await badCode(h.listRewardBearing({ from: 'not-a-date', to: TO }), 'PAY_READS_PERIOD_INVALID');
    await badCode(h.listRewardBearing({ from: TO, to: FROM }), 'PAY_READS_PERIOD_INVALID');
    await badCode(h.listRewardBearing({ from: FROM, to: FROM }), 'PAY_READS_PERIOD_INVALID');
    const tooLong = new Date(Date.parse(FROM) + PAY_READS_MAX_PERIOD_DAYS * 86_400_000 + 1).toISOString();
    await badCode(h.listRewardBearing({ from: FROM, to: tooLong }), 'PAY_READS_PERIOD_TOO_LONG');
    for (const limit of [0, -1, 1.5, PAY_READS_MAX_LIMIT + 1, Number.NaN, '10' as never]) await badCode(h.listRewardBearing({ from: FROM, to: TO, limit }), 'PAY_READS_BAD_LIMIT');
    for (const after of ['', 'no-separator', 'not-a-date|p1', '2026-12-05T00:00:00.000Z|']) await badCode(h.listRewardBearing({ from: FROM, to: TO, after }), 'PAY_READS_BAD_CURSOR');
    expect(prisma.paymentIntent.findMany).not.toHaveBeenCalled();
    const exact = new Date(Date.parse(FROM) + PAY_READS_MAX_PERIOD_DAYS * 86_400_000).toISOString();
    await expect(h.listRewardBearing({ from: FROM, to: exact, limit: 1 })).resolves.toMatchObject({ items: [{ id: 'p1' }] });
  });

  it('never writes: only findMany is called, on PaymentIntent', async () => {
    const { prisma } = fakeDb([pay({ id: 'p1', rewardMinor: 5 }), pay({ id: 'p2', rewardMinor: 7, status: 'REFUNDED' })]);
    await drain(new PayReadsHandle(prisma as never), { from: FROM, to: TO, limit: 1 });
    expect(prisma.paymentIntent.findMany).toHaveBeenCalledTimes(2);
    for (const m of ['findUnique', 'update', 'updateMany', 'create', 'delete', 'groupBy', 'count'] as const) expect(prisma.paymentIntent[m]).not.toHaveBeenCalled();
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });

  it('property: over any table and page size, the pages are exactly the legacy RC-4 set in the period, each once, and the rewardMinor sums agree', async () => {
    const day = 86_400_000;
    const arbPay = fc.record({
      n: fc.integer({ min: 0, max: 40 }),
      status: fc.constantFrom('CREATED', 'CAPTURED', 'FAILED', 'REFUNDED', 'PARTIALLY_REFUNDED'),
      rewardMinor: fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 5_000_000 })),
      offsetMin: fc.integer({ min: -40 * 24, max: 80 * 24 }).map((h) => h * 60), // whole hours, so equal createdAt values (ties) are common
    });
    await fc.assert(fc.asyncProperty(
      fc.uniqueArray(arbPay, { selector: (p) => p.n, maxLength: 30 }),
      fc.integer({ min: 1, max: 7 }),
      fc.integer({ min: 0, max: 30 }), fc.integer({ min: 1, max: 60 }),
      async (spec, limit, fromDay, spanDays) => {
        const base = Date.parse(FROM);
        const rows = spec.map((s) => pay({ id: `p${String(s.n).padStart(2, '0')}`, status: s.status, rewardMinor: s.rewardMinor, createdAt: new Date(base + s.offsetMin * 60_000) }));
        const from = new Date(base + fromDay * day).toISOString();
        const to = new Date(base + (fromDay + spanDays) * day).toISOString();
        const legacy = rows.filter((r) => r.rewardMinor > 0 && r.createdAt.getTime() >= Date.parse(from) && r.createdAt.getTime() < Date.parse(to));
        const { prisma } = fakeDb(rows);
        const got = await drain(new PayReadsHandle(prisma as never), { from, to, limit });
        expect(got.map((x) => x.id).sort()).toEqual(legacy.map((r) => r.id).sort());
        expect(new Set(got.map((x) => x.id)).size).toBe(got.length);
        for (const g of got) expect(g).toEqual({ id: g.id, status: rows.find((r) => r.id === g.id)!.status, rewardMinor: rows.find((r) => r.id === g.id)!.rewardMinor });
        expect(got.reduce((a, x) => a + x.rewardMinor, 0)).toBe(legacy.reduce((a, r) => a + r.rewardMinor, 0));
      },
    ), { numRuns: 200 });
  });
});
