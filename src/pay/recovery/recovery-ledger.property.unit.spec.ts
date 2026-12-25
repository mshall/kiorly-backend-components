/**
 * A-22: random operation sequences over two providers and two currencies keep the ledger invariants I1, I3, I7, I8, I9 and I10 after EVERY operation,
 * never leave a half-applied operation behind (a refused operation rolls back), and replaying a posted operation is a no-op.
 */
import fc from 'fast-check';
import { money } from '@kiorly/pay-contract';
import { RecoveryLedgerError } from './recovery-accounts';
import { checkLedgerInvariants } from './recovery-invariants';
import type { RecoveryLedgerTx } from './recovery-ledger.port';
import { checker, claim, holdView, makeLedger, NOW, proposal, refundInput, testPolicy } from './recovery.testutil';

type Op =
  | { t: 'seed'; p: number; c: number; amt: number }
  | { t: 'fund'; p: number; c: number; id: number; amt: number }
  | { t: 'recover'; p: number; c: number; run: number }
  | { t: 'hold'; p: number; c: number; id: number; amt: number | 'full' }
  | { t: 'release'; p: number; c: number; id: number; amt: number; n: number }
  | { t: 'payout'; p: number; c: number; id: number; amt: number | 'all' }
  | { t: 'return'; p: number; c: number; id: number; amt: number }
  | { t: 'reserve'; p: number; c: number; id: number; amt: number }
  | { t: 'receipt'; p: number; c: number; id: number; amt: number }
  | { t: 'reverse'; pick: number };

const PROVIDERS = ['prov-a', 'prov-b'];
const CURRENCIES = ['EGP', 'SAR'];
const idx = fc.constantFrom(0, 0, 0, 1);
const amt = fc.integer({ min: 1, max: 6000 });
const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ t: fc.constant('seed' as const), p: idx, c: idx, amt }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('recover' as const), p: idx, c: idx, run: fc.integer({ min: 1, max: 3 }) }) },
  fc.record({ t: fc.constant('fund' as const), p: idx, c: idx, id: fc.integer({ min: 1, max: 4 }), amt }),
  fc.record({ t: fc.constant('hold' as const), p: idx, c: idx, id: fc.integer({ min: 1, max: 3 }), amt: fc.oneof(amt, fc.constant('full' as const)) }),
  fc.record({ t: fc.constant('release' as const), p: idx, c: idx, id: fc.integer({ min: 1, max: 3 }), amt, n: fc.integer({ min: 1, max: 3 }) }),
  fc.record({ t: fc.constant('payout' as const), p: idx, c: idx, id: fc.integer({ min: 1, max: 3 }), amt: fc.oneof(amt, fc.constant('all' as const)) }),
  fc.record({ t: fc.constant('return' as const), p: idx, c: idx, id: fc.integer({ min: 1, max: 2 }), amt }),
  fc.record({ t: fc.constant('reserve' as const), p: idx, c: idx, id: fc.integer({ min: 1, max: 3 }), amt }),
  fc.record({ t: fc.constant('receipt' as const), p: idx, c: idx, id: fc.integer({ min: 1, max: 3 }), amt }),
  fc.record({ t: fc.constant('reverse' as const), pick: fc.integer({ min: 0, max: 50 }) }),
);

async function exec(ctx: ReturnType<typeof makeLedger>, op: Op): Promise<{ key?: string; status?: string }> {
  const { ledger, service } = ctx;
  if (op.t === 'reverse') {
    const reversible = ledger.transactions().filter((t) => t.providerId !== null && !t.key.startsWith('reversal:') && !t.key.startsWith('seed:'));
    if (!reversible.length) return {};
    const t = reversible[op.pick % reversible.length]!;
    const r = await ledger.run((tx) => service.reverse(tx, { originalKey: t.key, providerId: t.providerId!, reason: 'property' }));
    return { key: r.key, status: r.status };
  }
  const p = PROVIDERS[op.p]!;
  const cur = CURRENCIES[op.c]!;
  const m = (n: number) => money(n, cur);
  const balance = (tx: RecoveryLedgerTx, account: string) => tx.balance(account, cur);
  switch (op.t) {
    case 'seed': {
      await ledger.run((tx) => tx.insert({ key: `seed:${p}:${cur}:${ledger.transactions().length}`, kind: 'SEED_RELEASE', providerId: p, currency: cur, postings: [{ account: 'PSP_CLEARING', debit: op.amt, credit: 0 }, { account: `PAYABLE:${p}`, debit: 0, credit: op.amt }] }));
      return {};
    }
    case 'fund': {
      const input = refundInput({ refundAmount: m(op.amt), paymentGross: m(1_000_000), commission: m(0), pspFee: m(0), providerSharePaid: m(900_000), alreadyRefunded: m(0), activeRecovery: m(0), paymentId: `pay-${op.id}`, refundId: `ref-${op.id}` });
      const r = await ledger.run((tx) => service.fundRefundAfterPayout(tx, { claimId: `cl-${p}-${cur}-${op.id}`, providerId: p, input }));
      return r.status === 'POSTED' || r.status === 'REPLAY' ? { key: r.key, status: r.status } : {};
    }
    case 'recover': {
      const r = await ledger.run(async (tx) => {
        const receivable = await balance(tx, `PROVIDER_RECEIVABLE:${p}`);
        if (receivable <= 0) return undefined;
        return service.applyRecoveryPlan(tx, { providerId: p, country: 'EG', currency: cur, now: NOW, mode: { kind: 'BALANCE', run: op.run }, claims: [claim(`cl-${p}-${cur}-all`, receivable, {}, cur)], recoveredInPeriod: m(0), periodBase: m(100000) });
      });
      return r && r.posted[0] ? { key: r.posted[0].key, status: r.posted[0].status } : {};
    }
    case 'hold': {
      const scope = op.amt === 'full' ? ({ kind: 'PROVIDER_FULL' } as const) : ({ kind: 'PROVIDER_PARTIAL', amount: m(op.amt) } as const);
      const r = await ledger.run((tx) => service.placeHold(tx, { proposal: proposal({ holdId: `hold-${p}-${cur}-${op.id}`, providerId: p, scope }), country: 'EG', currency: cur, activation: { kind: 'CHECKER', approvals: checker('chk-1') } }));
      return r.key ? { key: r.key, status: r.status } : {};
    }
    case 'release': {
      const r = await ledger.run(async (tx) => {
        const held = await balance(tx, `PAYOUT_HOLD:${p}`);
        if (held <= 0) return undefined;
        const a = Math.min(op.amt, held);
        return service.applyHoldAction(tx, { hold: holdView({ holdId: `hold-${p}-${cur}-${op.id}`, providerId: p, placed: m(held), released: m(0), converted: m(0), disposed: m(0) }), action: 'RELEASE_PARTIAL', n: op.n, ctx: { makerId: 'fin-1', approvals: [{ approverId: 'fin-2', function: 'FINANCE', mfaFresh: true }, { approverId: 'chk-1', function: 'CHECKER', mfaFresh: true }], amount: m(a), policy: testPolicy(), country: 'EG', now: NOW } });
      });
      return r && r.status !== 'REFUSED' ? { key: r.key, status: r.status } : {};
    }
    case 'payout': {
      const r = await ledger.run((tx) => service.submitPayoutUnderLock(tx, { key: `payout:${p}:${cur}:${op.id}`, providerId: p, currency: cur, amount: op.amt === 'all' ? 'ALL_PAYABLE' : op.amt }));
      return r.status === 'POSTED' || r.status === 'REPLAY' ? { key: r.key, status: r.status } : {};
    }
    case 'return': {
      const r = await ledger.run(async (tx) => { const inTransit = await balance(tx, `PAYOUT_IN_TRANSIT:${p}`); if (inTransit <= 0) return undefined; return service.returnPayout(tx, { key: `ret:${p}:${cur}:${op.id}`, providerId: p, currency: cur, amount: Math.min(op.amt, inTransit) }); });
      return r ? { key: r.key, status: r.status } : {};
    }
    case 'reserve': {
      const r = await ledger.run((tx) => service.fundReserve(tx, { ruleId: 'rule-1', paymentId: `pay-${p}-${cur}-${op.id}`, providerId: p, country: 'EG', released: m(op.amt * 10), now: NOW }));
      return r.key ? { key: r.key, status: r.status } : {};
    }
    case 'receipt': {
      const r = await ledger.run(async (tx) => { const receivable = await balance(tx, `PROVIDER_RECEIVABLE:${p}`); if (receivable <= 0) return undefined; return service.recordCollectionReceipt(tx, { claimId: `cl-${p}-${cur}-all`, providerId: p, currency: cur, amount: Math.min(op.amt, receivable), receiptRef: `bank-${op.id}`, n: op.id }); });
      return r ? { key: r.key, status: r.status } : {};
    }
  }
}

describe('A-22 ledger invariants under random operation sequences', () => {
  it('I1, I3, I7, I8, I9, I10 hold after every operation; refusals leave nothing behind', async () => {
    const kinds = new Map<string, number>();
    await fc.assert(fc.asyncProperty(fc.array(opArb, { minLength: 5, maxLength: 40 }), async (ops) => {
      const ctx = makeLedger();
      for (const op of ops) {
        const before = ctx.ledger.transactions().length;
        try { await exec(ctx, op); for (const t of ctx.ledger.transactions().slice(before)) kinds.set(t.kind, (kinds.get(t.kind) ?? 0) + 1); } catch (e) {
          if (!(e instanceof RecoveryLedgerError)) throw e;
          expect(ctx.ledger.transactions()).toHaveLength(before); // a refused operation is rolled back
        }
        const v = checkLedgerInvariants(ctx.ledger.transactions());
        if (v.length) throw new Error(`invariant broken after ${JSON.stringify(op)}: ${JSON.stringify(v)}`);
      }
    }), { numRuns: 300, seed: 20261226 });
    // the generator must really reach every posting family, or the property proves nothing
    for (const k of ['RECOVERY_FUND_REFUND', 'RECOVERY_ALLOCATE_BALANCE', 'HOLD_PLACE', 'HOLD_RELEASE', 'PAYOUT_SUBMIT', 'PAYOUT_RETURN', 'RESERVE_FUND', 'RECOVERY_RECEIPT']) { if ((kinds.get(k) ?? 0) < 10) throw new Error(`low coverage: ${JSON.stringify([...kinds])}`); }
    expect([...kinds.keys()].some((k) => k.startsWith('REVERSAL:'))).toBe(true);
  });

  it('replaying a sequence returns REPLAY for everything that posted and changes no entry', async () => {
    await fc.assert(fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 20 }), async (ops) => {
      const ctx = makeLedger();
      const posted = new Map<number, string>();
      for (let i = 0; i < ops.length; i++) {
        const op = ops[i]!;
        if (op.t === 'seed' || op.t === 'reverse') { try { await exec(ctx, op); } catch (e) { if (!(e instanceof RecoveryLedgerError)) throw e; } continue; }
        try { const r = await exec(ctx, op); if (r.status === 'POSTED' && r.key) posted.set(i, r.key); } catch (e) { if (!(e instanceof RecoveryLedgerError)) throw e; }
      }
      const snapshot = JSON.stringify(ctx.ledger.transactions());
      const events = ctx.ledger.events().length;
      for (const [i, key] of posted) {
        const op = ops[i]!;
        if (op.t === 'seed' || op.t === 'reverse') continue;
        // a replay is only comparable when the money it depended on is as it was: skip operations whose key is superseded by a later reversal of that key
        if (ctx.ledger.transactions().some((t) => t.key === `reversal:${key}`)) continue;
        let r: { key?: string; status?: string };
        try { r = await exec(ctx, op); } catch (e) { if (!(e instanceof RecoveryLedgerError)) throw e; continue; }
        if (r.status === 'POSTED' && r.key === key) throw new Error(`${key} was posted twice`);
      }
      const keys = ctx.ledger.transactions().map((t) => t.key);
      expect(new Set(keys).size).toBe(keys.length);
      for (const t of JSON.parse(snapshot) as { key: string; postings: unknown }[]) {
        const now = ctx.ledger.transactions().find((x) => x.key === t.key);
        expect(JSON.stringify(now?.postings)).toBe(JSON.stringify(t.postings)); // an entry already written is never changed
      }
      expect(ctx.ledger.events().length).toBeGreaterThanOrEqual(events);
      expect(checkLedgerInvariants(ctx.ledger.transactions())).toEqual([]);
    }), { numRuns: 150, seed: 20261227 });
  });

  it('the checker itself sees each invariant break (a broken ledger is reported, not hidden)', () => {
    const tx = (key: string, kind: string, postings: { account: string; debit: number; credit: number }[], over: object = {}) => ({ key, kind, providerId: 'prov-a', currency: 'EGP', postings, ...over });
    const ids = (txs: ReturnType<typeof tx>[], expected = {}) => checkLedgerInvariants(txs, expected).map((v) => v.id).sort();
    expect(ids([tx('a', 'SEED_RELEASE', [{ account: 'PSP_CLEARING', debit: 5, credit: 0 }, { account: 'PAYABLE:prov-a', debit: 0, credit: 4 }])])).toContain('I1');
    expect(ids([tx('a', 'SEED_RELEASE', [{ account: 'PSP_CLEARING', debit: 5, credit: 0 }, { account: 'PAYABLE:prov-a', debit: 0, credit: 5 }]), tx('b', 'HOLD_PLACE', [{ account: 'PAYABLE:prov-a', debit: 9, credit: 0 }, { account: 'PAYOUT_HOLD:prov-a', debit: 0, credit: 9 }])])).toContain('I3');
    expect(ids([tx('a', 'HOLD_PLACE', [{ account: 'PAYABLE:prov-a', debit: 5, credit: 0 }, { account: 'PAYOUT_HOLD:prov-b', debit: 0, credit: 5 }])])).toContain('I9');
    expect(ids([tx('a', 'HOLD_PLACE', [{ account: 'PAYABLE:prov-a', debit: 5, credit: 0 }, { account: 'PAYOUT_HOLD:prov-a', debit: 0, credit: 5 }], { currency: null })])).toContain('I9');
    expect(ids([tx('a', 'HOLD_RELEASE', [{ account: 'PAYOUT_HOLD:prov-a', debit: 5, credit: 0 }, { account: 'MARKETPLACE_FEES', debit: 0, credit: 5 }])])).toContain('I10');
    expect(ids([tx('a', 'RECOVERY_ALLOCATE_BALANCE', [{ account: 'PAYABLE:prov-a', debit: 5, credit: 0 }, { account: 'REFUND_PAYABLE', debit: 0, credit: 5 }])])).toContain('I7');
    expect(ids([tx('a', 'RECOVERY_ALLOCATE_BALANCE', [{ account: 'PAYABLE:prov-a', debit: 5, credit: 0 }, { account: 'PROVIDER_RECEIVABLE:prov-a', debit: 0, credit: 3 }, { account: 'PAYOUT_HOLD:prov-a', debit: 0, credit: 2 }])])).toContain('I7');
    expect(ids([tx('a', 'PAYOUT_SUBMIT', [{ account: 'PAYABLE:prov-a', debit: 5, credit: 0 }, { account: 'PAYOUT_IN_TRANSIT:prov-a', debit: 0, credit: 5 }])])).not.toContain('I7');
    const funded = tx('f', 'RECOVERY_FUND_REFUND', [{ account: 'PROVIDER_RECEIVABLE:prov-a', debit: 700, credit: 0 }, { account: 'REFUND_PAYABLE', debit: 0, credit: 700 }], { paymentId: 'pay-1' });
    expect(ids([funded], { openClaims: [{ providerId: 'prov-a', currency: 'EGP', outstanding: 700 }] })).toEqual([]);
    expect(ids([funded], { openClaims: [{ providerId: 'prov-a', currency: 'EGP', outstanding: 600 }] })).toEqual(['I4']);
    const held = tx('h', 'HOLD_PLACE', [{ account: 'PAYABLE:prov-a', debit: 5, credit: 0 }, { account: 'PAYOUT_HOLD:prov-a', debit: 0, credit: 5 }]);
    const seed = tx('s', 'SEED_RELEASE', [{ account: 'PSP_CLEARING', debit: 5, credit: 0 }, { account: 'PAYABLE:prov-a', debit: 0, credit: 5 }]);
    expect(ids([seed, held], { openHolds: [{ providerId: 'prov-a', currency: 'EGP', remainder: 5 }] })).toEqual([]);
    expect(ids([seed, held], { openHolds: [{ providerId: 'prov-a', currency: 'EGP', remainder: 4 }] })).toEqual(['I5']);
    expect(ids([funded], { providerShare: [{ paymentId: 'pay-1', currency: 'EGP', share: 700 }] })).toEqual([]);
    expect(ids([funded], { providerShare: [{ paymentId: 'pay-1', currency: 'EGP', share: 699 }] })).toEqual(['I6']);
    expect(ids([funded], { providerShare: [{ paymentId: 'pay-1', currency: 'SAR', share: 1 }] })).toEqual([]);
    const lonely = [tx('a', 'SEED_RELEASE', [{ account: 'PSP_CLEARING', debit: 5, credit: 0 }, { account: 'PAYABLE:prov-a', debit: 0, credit: 5 }])];
    expect(ids(lonely)).toEqual([]);
  });
});
