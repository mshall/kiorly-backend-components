import { money } from '@kiorly/pay-contract';
import { OPERATION_PARAMETERS, PAY_OPERATIONS, type PayParameterKey } from '@kiorly/pay-contract/recovery';
import { decideSuspensionPayoutRace } from '@kiorly/pay-contract/holds';
import { RecoveryLedgerError, RA } from './recovery-accounts';
import { checkLedgerInvariants } from './recovery-invariants';
import type { RecoveryLedgerTx } from './recovery-ledger.port';
import { InMemoryRecoveryLedger } from './recovery-memory';
import { approvals, checker, claim, holdView, makeLedger, NOW, OTHER, PROVIDER, proposal, refundInput, seedPayable } from './recovery.testutil';

const EGP = (n: number) => money(n, 'EGP');
const bal = (l: InMemoryRecoveryLedger, account: string, currency = 'EGP') => l.run((tx) => tx.balance(account, currency));
const code = async (p: Promise<unknown>): Promise<string | undefined> => { try { await p; } catch (e) { return e instanceof RecoveryLedgerError ? e.code : `other:${String(e)}`; } return undefined; };
const ok = (l: InMemoryRecoveryLedger) => expect(checkLedgerInvariants(l.transactions())).toEqual([]);
const types = (l: InMemoryRecoveryLedger) => l.events().map((e) => e.type);
const PERIOD = EGP(100000);

describe('refund after payout (A-1, A-2, A-5, A-20)', () => {
  it('A-1: an eligible full refund advances the money from platform funds and opens the provider receivable', async () => {
    const { ledger, service } = makeLedger();
    const r = await ledger.run((tx) => service.fundRefundAfterPayout(tx, { claimId: 'cl-1', providerId: PROVIDER, input: refundInput() }));
    expect(r.status).toBe('POSTED');
    expect(await bal(ledger, 'PROVIDER_RECEIVABLE:prov-a')).toBe(9000);
    expect(await bal(ledger, 'REFUND_PAYABLE')).toBe(10000);
    expect(await bal(ledger, 'MARKETPLACE_FEES')).toBe(-1000);
    expect(await bal(ledger, 'PLATFORM_REFUND_ADVANCE')).toBe(0);
    expect(ledger.transactions()).toHaveLength(1);
    const t = ledger.transactions()[0]!;
    expect(t.key).toBe('recovery:cl-1:fund:1');
    expect(t.kind).toBe('RECOVERY_FUND_REFUND');
    expect(t.providerId).toBe('prov-a');
    expect(t.paymentId).toBe('pay-1');
    expect(ledger.memoOf(t.key)).toBe('policy:TEST-ONLY-policy-v1');
    expect(ledger.events()).toEqual([{
      type: 'pay.recovery.refund_funded', aggregateType: 'PayRecoveryClaim', aggregateId: 'cl-1', dedupeKey: 'evt:recovery:cl-1:fund:1',
      payload: { claimId: 'cl-1', providerId: 'prov-a', currency: 'EGP', customerRefundMinor: 10000, providerAttributedMinor: 9000, platformAttributedMinor: 1300, policyVersionIds: ['TEST-ONLY-policy-v1'] },
    }]);
    ok(ledger);
  });

  it('a shared liability with the provider carrying the PSP fee posts all legs', async () => {
    const { ledger, service } = makeLedger({ values: { 'recovery.liabilityRule': { default: { mode: 'SHARED_BPS', providerBps: 6000 } }, 'recovery.pspFeeBearer': 'PROVIDER' } });
    await ledger.run((tx) => service.fundRefundAfterPayout(tx, { claimId: 'cl-1', providerId: PROVIDER, input: refundInput() }));
    expect(await bal(ledger, 'PROVIDER_RECEIVABLE:prov-a')).toBe(5700);
    expect(await bal(ledger, 'PLATFORM_REFUND_ADVANCE')).toBe(3600);
    expect(await bal(ledger, 'PSP_FEES')).toBe(-300);
    expect(await bal(ledger, 'REFUND_PAYABLE')).toBe(10000);
    ok(ledger);
  });

  it('A-5: the same claim and step replays without a second posting or event; a different refund under the same key is refused', async () => {
    const { ledger, service } = makeLedger();
    const call = (input = refundInput()) => ledger.run((tx) => service.fundRefundAfterPayout(tx, { claimId: 'cl-1', providerId: PROVIDER, input }));
    expect((await call()).status).toBe('POSTED');
    expect((await call()).status).toBe('REPLAY');
    expect(ledger.transactions()).toHaveLength(1);
    expect(types(ledger)).toEqual(['pay.recovery.refund_funded']);
    expect(await code(call(refundInput({ refundAmount: EGP(7000) })))).toBe('KEY_CONFLICT');
    const sar = (n: number) => money(n, 'SAR');
    expect(await code(call(refundInput({ refundAmount: sar(10000), paymentGross: sar(20000), commission: sar(2000), pspFee: sar(600), providerSharePaid: sar(18000), alreadyRefunded: sar(0), activeRecovery: sar(0) })))).toBe('KEY_CONFLICT'); // the same claim step in another currency is a different posting
  });

  it('A-2: several partial refunds, each its own claim, never exceed what the payment can still refund', async () => {
    const { ledger, service } = makeLedger();
    const fund = (claimId: string, input: ReturnType<typeof refundInput>) => ledger.run((tx) => service.fundRefundAfterPayout(tx, { claimId, providerId: PROVIDER, input }));
    expect((await fund('cl-1', refundInput({ refundId: 'r1', refundAmount: EGP(10000) }))).status).toBe('POSTED');
    expect((await fund('cl-2', refundInput({ refundId: 'r2', refundAmount: EGP(5000), alreadyRefunded: EGP(10000), activeRecovery: EGP(9000) }))).status).toBe('POSTED');
    const third = await fund('cl-3', refundInput({ refundId: 'r3', refundAmount: EGP(9000), alreadyRefunded: EGP(15000), activeRecovery: EGP(13500) }));
    expect(third.status).toBe('NOT_ELIGIBLE');
    expect(third.decision?.reasons).toContain('EXCEEDS_REFUNDABLE');
    expect(ledger.transactions()).toHaveLength(2);
    expect(await bal(ledger, 'PROVIDER_RECEIVABLE:prov-a')).toBe(9000 + 4500);
    ok(ledger);
  });

  it('a refund that would push recovery over the provider share is not posted', async () => {
    const { ledger, service } = makeLedger();
    const r = await ledger.run((tx) => service.fundRefundAfterPayout(tx, { claimId: 'cl-1', providerId: PROVIDER, input: refundInput({ activeRecovery: EGP(17000) }) }));
    expect(r.status).toBe('NOT_ELIGIBLE');
    expect(r.decision?.reasons).toContain('RECOVERY_CAP_EXCEEDED');
    expect(ledger.transactions()).toHaveLength(0);
  });

  it('a refund before the payout is not this engine\'s: nothing is posted', async () => {
    const { ledger, service } = makeLedger();
    const r = await ledger.run((tx) => service.fundRefundAfterPayout(tx, { claimId: 'cl-1', providerId: PROVIDER, input: refundInput({ payoutPhase: 'NOT_PAID_OUT' }) }));
    expect(r.status).toBe('NOT_ELIGIBLE');
    expect(r.decision?.outcome).toBe('NOT_AFTER_PAYOUT');
    expect(ledger.transactions()).toHaveLength(0);
  });

  it('A-20: every parameter of the operation, left unvalidated one at a time, makes it INACTIVE: nothing posted, one gate event naming the key', async () => {
    const keys = OPERATION_PARAMETERS.FUND_REFUND_AFTER_PAYOUT as readonly PayParameterKey[];
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) {
      const { ledger, service } = makeLedger({ unvalidated: [key] });
      const r = await ledger.run((tx) => service.fundRefundAfterPayout(tx, { claimId: 'cl-1', providerId: PROVIDER, input: refundInput() }));
      expect(r.status).toBe('INACTIVE');
      expect(r.decision?.outcome).toBe('INACTIVE_UNVALIDATED');
      expect(ledger.transactions()).toHaveLength(0);
      expect(ledger.events()).toEqual([{ type: 'pay.gate.inactive_blocked', aggregateType: 'PayProvider', aggregateId: 'prov-a', dedupeKey: 'gate-blocked:FUND_REFUND_AFTER_PAYOUT:recovery:cl-1:fund:1', payload: { operation: 'FUND_REFUND_AFTER_PAYOUT', providerId: 'prov-a', currency: 'EGP', missing: [key] } }]);
    }
  });

  it('a country without an overlay never borrows another country\'s values', async () => {
    const { ledger, service } = makeLedger({ countries: ['SA'] });
    const r = await ledger.run((tx) => service.fundRefundAfterPayout(tx, { claimId: 'cl-1', providerId: PROVIDER, input: refundInput({ country: 'EG' }) }));
    expect(r.status).toBe('INACTIVE');
    expect(ledger.transactions()).toHaveLength(0);
    const sa = await ledger.run((tx) => service.fundRefundAfterPayout(tx, { claimId: 'cl-2', providerId: PROVIDER, input: refundInput({ country: 'SA' }) }));
    expect(sa.status).toBe('POSTED');
  });
});

describe('recovery from balance and payout offset (A-3, A-7, A-8, A-20)', () => {
  async function withReceivable(over: Parameters<typeof makeLedger>[0] = {}, payable = 3000, receivable = 9000) {
    const ctx = makeLedger(over);
    if (receivable > 0) await ctx.ledger.run((tx) => ctx.service.fundRefundAfterPayout(tx, { claimId: 'cl-1', providerId: PROVIDER, input: refundInput({ refundAmount: EGP(receivable), commission: EGP(0), pspFee: EGP(0), providerSharePaid: EGP(1_000_000), paymentGross: EGP(1_000_000) }) }));
    if (payable > 0) await seedPayable(ctx.ledger, PROVIDER, 'EGP', payable);
    return ctx;
  }
  const apply = (c: Awaited<ReturnType<typeof withReceivable>>, over: Partial<Parameters<typeof c.service.applyRecoveryPlan>[1]> = {}) => c.ledger.run((tx) => c.service.applyRecoveryPlan(tx, {
    providerId: PROVIDER, country: 'EG', currency: 'EGP', now: NOW, mode: { kind: 'BALANCE', run: 1 }, claims: [claim('cl-1', 9000)], recoveredInPeriod: EGP(0), periodBase: PERIOD, ...over,
  }));

  it('A-3: with too little payable the cap lets only part through, the payable never goes negative and the receivable carries the rest', async () => {
    const c = await withReceivable();
    expect(await bal(c.ledger, 'PROVIDER_RECEIVABLE:prov-a')).toBe(9000);
    const r = await apply(c);
    expect(r.status).toBe('POSTED');
    expect(r.posted).toEqual([{ key: 'recovery:cl-1:allocate:1', status: 'POSTED' }]);
    expect(await bal(c.ledger, 'PAYABLE:prov-a')).toBe(1500);
    expect(await bal(c.ledger, 'PROVIDER_RECEIVABLE:prov-a')).toBe(7500);
    expect(types(c.ledger)).toContain('pay.recovery.allocated');
    ok(c.ledger);
  });

  it('a replay of the same run returns REPLAY and changes nothing', async () => {
    const c = await withReceivable();
    await apply(c);
    const before = c.ledger.transactions().length;
    const again = await apply(c);
    expect(again.status).toBe('REPLAY');
    expect(c.ledger.transactions()).toHaveLength(before);
    expect(await bal(c.ledger, 'PAYABLE:prov-a')).toBe(1500);
  });

  it('the caller can lower the available amount but never raise it above the ledger', async () => {
    const lowered = await withReceivable({}, 3000);
    await apply(lowered, { available: EGP(1000) });
    expect(await bal(lowered.ledger, 'PAYABLE:prov-a')).toBe(2500); // cap 50% of 1000 = 500
    const raised = await withReceivable({}, 3000);
    await apply(raised, { available: EGP(900000) });
    expect(await bal(raised.ledger, 'PAYABLE:prov-a')).toBe(1500); // still 50% of the real 3000
    expect(await code(apply(raised, { available: money(1, 'SAR'), mode: { kind: 'BALANCE', run: 2 } }))).toBe('CURRENCY_MIXED');
  });

  it('A-8: the run cap, the instalment and the period cap each bind', async () => {
    const big = await withReceivable({}, 100000, 80000);
    await apply(big, { claims: [claim('cl-1', 80000)], periodBase: EGP(100000) });
    expect(await bal(big.ledger, 'PAYABLE:prov-a')).toBe(80000); // instalment 80000/4 = 20000 < run cap 50000 < period cap 80000
    const oneShot = await withReceivable({ values: { 'recovery.instalmentSchedule': { instalments: 1 } } }, 100000, 80000);
    await apply(oneShot, { claims: [claim('cl-1', 80000)], periodBase: EGP(100000) });
    expect(await bal(oneShot.ledger, 'PAYABLE:prov-a')).toBe(50000); // run cap 50% of 100000
    const spent = await withReceivable({ values: { 'recovery.instalmentSchedule': { instalments: 1 } } }, 100000, 80000);
    await apply(spent, { claims: [claim('cl-1', 80000)], periodBase: EGP(100000), recoveredInPeriod: EGP(70000) });
    expect(await bal(spent.ledger, 'PAYABLE:prov-a')).toBe(90000); // period cap 80000 - 70000 = 10000
    ok(spent.ledger);
  });

  it('A-7: an offset posts before the payout; the cash payout is the payable minus the offset', async () => {
    const c = await withReceivable({}, 8000, 9000);
    const r = await c.ledger.run(async (tx) => {
      const off = await c.service.applyRecoveryPlan(tx, { providerId: PROVIDER, country: 'EG', currency: 'EGP', now: NOW, mode: { kind: 'OFFSET', payoutId: 'po-1' }, claims: [claim('cl-1', 9000)], recoveredInPeriod: EGP(0), periodBase: PERIOD });
      const pay = await c.service.submitPayoutUnderLock(tx, { key: 'payout:po-1:submit', providerId: PROVIDER, currency: 'EGP', amount: 'ALL_PAYABLE', payoutId: 'po-1' });
      return { off, pay };
    });
    expect(r.off.posted).toEqual([{ key: 'offset:po-1:cl-1', status: 'POSTED' }]);
    // instalment 9000/4 = 2250 (run cap 50% of 8000 = 4000, period cap 80% of 100000): the offset is 2250 and the cash payout is the rest
    expect(r.pay).toMatchObject({ status: 'POSTED', claimed: 5750 });
    expect(await bal(c.ledger, 'PAYABLE:prov-a')).toBe(0);
    expect(await bal(c.ledger, 'PROVIDER_RECEIVABLE:prov-a')).toBe(6750);
    expect(await bal(c.ledger, 'PAYOUT_IN_TRANSIT:prov-a')).toBe(5750);
    expect(c.ledger.transactions().map((t) => t.key).slice(-2)).toEqual(['offset:po-1:cl-1', 'payout:po-1:submit']);
    ok(c.ledger);
  });

  it('A-20: every parameter of the offset operation, left unvalidated, makes it INACTIVE and posts nothing', async () => {
    for (const key of OPERATION_PARAMETERS.OFFSET_FUTURE_PAYOUT as readonly PayParameterKey[]) {
      const c = await withReceivable({}, 3000);
      const txBefore = c.ledger.transactions().length;
      // the same ledger, but a policy with the one key unvalidated
      const { service } = makeLedger({ unvalidated: [key] });
      const r = await c.ledger.run((tx) => service.applyRecoveryPlan(tx, { providerId: PROVIDER, country: 'EG', currency: 'EGP', now: NOW, mode: { kind: 'BALANCE', run: 1 }, claims: [claim('cl-1', 9000)], recoveredInPeriod: EGP(0), periodBase: PERIOD }));
      expect(r.status).toBe('INACTIVE');
      expect(c.ledger.transactions()).toHaveLength(txBefore);
      expect(await bal(c.ledger, 'PAYABLE:prov-a')).toBe(3000);
      expect(types(c.ledger)).toContain('pay.gate.inactive_blocked');
    }
  });

  it('claims that are paused, or in another currency, receive nothing', async () => {
    const c = await withReceivable();
    const r = await apply(c, { claims: [claim('cl-1', 9000, { state: 'PAUSED_DISPUTED' })] });
    expect(r.status).toBe('POSTED');
    expect(r.posted).toEqual([]);
    expect(await bal(c.ledger, 'PAYABLE:prov-a')).toBe(3000);
  });

  it('a ledger that holds less receivable than the claim says is a loud failure that leaves nothing behind', async () => {
    const c = await withReceivable({}, 3000, 0);
    const before = c.ledger.transactions().length;
    expect(await code(apply(c, { claims: [claim('cl-1', 9000)] }))).toBe('NEGATIVE_BALANCE');
    expect(c.ledger.transactions()).toHaveLength(before);
    expect(c.ledger.events()).toHaveLength(0);
  });
});

describe('collection, write-off, reserve, termination', () => {
  const funded = async (over: Parameters<typeof makeLedger>[0] = {}) => {
    const c = makeLedger(over);
    await c.ledger.run((tx) => c.service.fundRefundAfterPayout(tx, { claimId: 'cl-1', providerId: PROVIDER, input: refundInput({ refundAmount: EGP(10000), commission: EGP(0), pspFee: EGP(0) }) }));
    return c;
  };

  it('a reconciled bank receipt reduces the receivable; a receipt above the debt is refused and leaves nothing', async () => {
    const c = await funded();
    expect(await bal(c.ledger, 'PROVIDER_RECEIVABLE:prov-a')).toBe(10000);
    await c.ledger.run((tx) => c.service.recordCollectionReceipt(tx, { claimId: 'cl-1', providerId: PROVIDER, currency: 'EGP', amount: 4000, receiptRef: 'bank-1' }));
    expect(await bal(c.ledger, 'PROVIDER_RECEIVABLE:prov-a')).toBe(6000);
    expect(await bal(c.ledger, 'PSP_CLEARING')).toBe(4000);
    expect(types(c.ledger)).toContain('pay.recovery.collection_received');
    const n = c.ledger.transactions().length;
    expect(await code(c.ledger.run((tx) => c.service.recordCollectionReceipt(tx, { claimId: 'cl-1', providerId: PROVIDER, currency: 'EGP', amount: 6001, receiptRef: 'bank-2', n: 2 })))).toBe('NEGATIVE_BALANCE');
    expect(c.ledger.transactions()).toHaveLength(n);
    ok(c.ledger);
  });

  it('write-off: aged claim, gate, maker-checker with fresh MFA; the whole outstanding goes to the write-off account', async () => {
    const c = await funded();
    const aged = claim('cl-1', 10000, { openedAt: '2026-01-01T00:00:00.000Z' });
    const w = (over: Partial<Parameters<typeof c.service.writeOff>[1]> = {}) => c.ledger.run((tx) => c.service.writeOff(tx, { claim: aged, providerId: PROVIDER, country: 'EG', makerId: 'fin-1', approvals: approvals('fin-2'), now: NOW, ...over }));
    expect((await w({ approvals: approvals('fin-1') })).status).toBe('REFUSED'); // the maker is not an approver
    expect((await w({ approvals: [{ approverId: 'fin-2', function: 'FINANCE', mfaFresh: false }] })).status).toBe('REFUSED');
    expect((await w({ approvals: [] })).status).toBe('REFUSED');
    expect((await w({ claim: claim('cl-1', 10000, { openedAt: '2026-12-01T00:00:00.000Z' }) })).reasons).toEqual(['NOT_AGED']);
    expect(await bal(c.ledger, 'PROVIDER_RECEIVABLE:prov-a')).toBe(10000);
    expect((await w()).status).toBe('POSTED');
    expect(await bal(c.ledger, 'PROVIDER_RECEIVABLE:prov-a')).toBe(0);
    expect(await bal(c.ledger, 'RECOVERY_WRITE_OFF')).toBe(10000);
    expect((await w()).status).toBe('REPLAY');
    expect(types(c.ledger)).toContain('pay.recovery.written_off');
    ok(c.ledger);
  });

  it('A-20: write-off and termination stay INACTIVE while their parameters are unvalidated', async () => {
    for (const key of OPERATION_PARAMETERS.WRITE_OFF as readonly PayParameterKey[]) {
      const c = await funded({ unvalidated: [key] });
      const r = await c.ledger.run((tx) => c.service.writeOff(tx, { claim: claim('cl-1', 10000, { openedAt: '2026-01-01T00:00:00.000Z' }), providerId: PROVIDER, country: 'EG', makerId: 'fin-1', approvals: approvals('fin-2'), now: NOW }));
      expect(r.status).toBe('INACTIVE');
      expect(await bal(c.ledger, 'RECOVERY_WRITE_OFF')).toBe(0);
      const t = await c.ledger.run((tx) => c.service.applyTermination(tx, { claimId: 'cl-1', providerId: PROVIDER, country: 'EG', currency: 'EGP', now: NOW, makerId: 'fin-1', approvals: approvals('fin-2') }));
      expect(t.status).toBe('INACTIVE');
    }
  });

  it('reserve: funded from the payable by the validated percent, released whole after the validated period, applied to a debt only with approval', async () => {
    const c = await funded();
    await seedPayable(c.ledger, PROVIDER, 'EGP', 10000);
    const fund = await c.ledger.run((tx) => c.service.fundReserve(tx, { ruleId: 'rule-1', paymentId: 'pay-1', providerId: PROVIDER, country: 'EG', released: EGP(10000), now: NOW }));
    expect(fund).toMatchObject({ status: 'POSTED', retained: EGP(1000), key: 'reserve:rule-1:pay-1' });
    expect(await bal(c.ledger, 'PROVIDER_RESERVE:prov-a')).toBe(1000);
    expect(await bal(c.ledger, 'PAYABLE:prov-a')).toBe(9000);
    expect((await c.ledger.run((tx) => c.service.fundReserve(tx, { ruleId: 'rule-1', paymentId: 'pay-1', providerId: PROVIDER, country: 'EG', released: EGP(10000), now: NOW }))).status).toBe('REPLAY');
    const lot = { amount: EGP(1000), fundedAt: NOW };
    const rel = (now: string) => c.ledger.run((tx) => c.service.releaseReserveLot(tx, { ruleId: 'rule-1', paymentId: 'pay-1', providerId: PROVIDER, country: 'EG', lot, now }));
    expect((await rel('2027-01-19T10:00:00.000Z')).status).toBe('NOT_DUE'); // 30 days
    const apply = (over: object = {}) => c.ledger.run((tx) => c.service.applyReserveToReceivable(tx, { claimId: 'cl-1', providerId: PROVIDER, country: 'EG', currency: 'EGP', amount: 400, makerId: 'fin-1', approvals: approvals('fin-2'), now: NOW, ...over }));
    expect((await apply({ approvals: approvals('fin-1') })).status).toBe('REFUSED');
    expect((await apply()).status).toBe('POSTED');
    expect(await bal(c.ledger, 'PROVIDER_RESERVE:prov-a')).toBe(600);
    expect(await bal(c.ledger, 'PROVIDER_RECEIVABLE:prov-a')).toBe(9600);
    expect(await code(apply({ amount: 700, n: 2 }))).toBe('NEGATIVE_BALANCE'); // more than the reserve
    // the lot released later is the original lot's amount, which is more than the reserve left: refused loudly
    expect(await code(rel('2027-03-20T10:00:00.000Z'))).toBe('NEGATIVE_BALANCE');
    ok(c.ledger);
  });

  it('a whole reserve lot releases after the period', async () => {
    const c = makeLedger();
    await seedPayable(c.ledger, PROVIDER, 'EGP', 10000);
    await c.ledger.run((tx) => c.service.fundReserve(tx, { ruleId: 'rule-1', paymentId: 'pay-1', providerId: PROVIDER, country: 'EG', released: EGP(10000), now: NOW }));
    const lot = { amount: EGP(1000), fundedAt: '2026-09-01T00:00:00.000Z' };
    const r = await c.ledger.run((tx) => c.service.releaseReserveLot(tx, { ruleId: 'rule-1', paymentId: 'pay-1', providerId: PROVIDER, country: 'EG', lot, now: NOW }));
    expect(r).toEqual({ status: 'POSTED', key: 'reserve:rule-1:pay-1:release' });
    expect(await bal(c.ledger, 'PROVIDER_RESERVE:prov-a')).toBe(0);
    expect(await bal(c.ledger, 'PAYABLE:prov-a')).toBe(10000);
    expect(types(c.ledger)).toEqual(['pay.recovery.reserve_funded', 'pay.recovery.reserve_released']);
  });

  it('A-20: reserve operations are INACTIVE with any reserve parameter unvalidated (the release itself proceeds)', async () => {
    for (const key of OPERATION_PARAMETERS.APPLY_RESERVE as readonly PayParameterKey[]) {
      const c = makeLedger({ unvalidated: [key] });
      await seedPayable(c.ledger, PROVIDER, 'EGP', 10000);
      const r = await c.ledger.run((tx) => c.service.fundReserve(tx, { ruleId: 'rule-1', paymentId: 'pay-1', providerId: PROVIDER, country: 'EG', released: EGP(10000), now: NOW }));
      expect(r.status).toBe('INACTIVE');
      expect(r.retained).toEqual(EGP(0));
      expect(await bal(c.ledger, 'PROVIDER_RESERVE:prov-a')).toBe(0);
      expect(await bal(c.ledger, 'PAYABLE:prov-a')).toBe(10000);
      const rl = await c.ledger.run((tx) => c.service.releaseReserveLot(tx, { ruleId: 'rule-1', paymentId: 'pay-1', providerId: PROVIDER, country: 'EG', lot: { amount: EGP(1000), fundedAt: '2026-01-01T00:00:00.000Z' }, now: NOW }));
      expect(rl.status).toBe('INACTIVE');
      const ap = await c.ledger.run((tx) => c.service.applyReserveToReceivable(tx, { claimId: 'cl-1', providerId: PROVIDER, country: 'EG', currency: 'EGP', amount: 100, makerId: 'fin-1', approvals: approvals('fin-2'), now: NOW }));
      expect(ap.status).toBe('INACTIVE');
    }
  });

  it('A-11 termination: the debt persists, the reserve is applied under the validated treatment, held funds are not touched here', async () => {
    const c = await funded();
    await seedPayable(c.ledger, PROVIDER, 'EGP', 3000);
    await c.ledger.run((tx) => c.service.fundReserve(tx, { ruleId: 'rule-1', paymentId: 'pay-1', providerId: PROVIDER, country: 'EG', released: EGP(3000), now: NOW }));
    expect(await bal(c.ledger, 'PROVIDER_RESERVE:prov-a')).toBe(300);
    const t = await c.ledger.run((tx) => c.service.applyTermination(tx, { claimId: 'cl-1', providerId: PROVIDER, country: 'EG', currency: 'EGP', now: NOW, makerId: 'fin-1', approvals: approvals('fin-2') }));
    expect(t.status).toBe('POSTED');
    expect(await bal(c.ledger, 'PROVIDER_RESERVE:prov-a')).toBe(0);
    expect(await bal(c.ledger, 'PROVIDER_RECEIVABLE:prov-a')).toBe(9700);
    expect(await bal(c.ledger, 'PAYABLE:prov-a')).toBe(2700);
    expect((await c.ledger.run((tx) => c.service.applyTermination(tx, { claimId: 'cl-1', providerId: PROVIDER, country: 'EG', currency: 'EGP', now: NOW, makerId: 'fin-1', approvals: approvals('fin-2') }))).status).toBe('REPLAY');
    const none = makeLedger({ values: { 'recovery.terminationTreatment': { applyReserveToReceivable: false, applyHeldFundsToReceivable: false } } });
    await seedPayable(none.ledger, PROVIDER, 'EGP', 3000);
    const n = await none.ledger.run((tx) => none.service.applyTermination(tx, { claimId: 'cl-1', providerId: PROVIDER, country: 'EG', currency: 'EGP', now: NOW, makerId: 'fin-1', approvals: approvals('fin-2') }));
    expect(n.status).toBe('NOTHING_TO_APPLY');
    const refused = await c.ledger.run((tx) => c.service.applyTermination(tx, { claimId: 'cl-9', providerId: PROVIDER, country: 'EG', currency: 'EGP', now: NOW, makerId: 'fin-1', approvals: approvals('fin-1') }));
    expect(['NOTHING_TO_APPLY', 'REFUSED']).toContain(refused.status);
    ok(c.ledger);
  });
});

describe('holds (A-9, A-12, A-13, A-14, A-20)', () => {
  const place = (c: ReturnType<typeof makeLedger>, over: Partial<Parameters<typeof c.service.placeHold>[1]> = {}) => c.ledger.run((tx) => c.service.placeHold(tx, { proposal: proposal(), country: 'EG', currency: 'EGP', activation: { kind: 'CHECKER', approvals: checker('chk-1') }, ...over }));

  it('A-12: a full hold moves the whole payable to PAYOUT_HOLD (still owed to the provider) and posts one event', async () => {
    const c = makeLedger();
    await seedPayable(c.ledger, PROVIDER, 'EGP', 5000);
    const r = await place(c);
    expect(r).toMatchObject({ status: 'POSTED', placed: EGP(5000), pending: EGP(0), key: 'hold:hold-1:place:1' });
    expect(await bal(c.ledger, 'PAYABLE:prov-a')).toBe(0);
    expect(await bal(c.ledger, 'PAYOUT_HOLD:prov-a')).toBe(5000);
    expect(c.ledger.events().filter((e) => e.type === 'pay.hold.activated')).toEqual([{
      type: 'pay.hold.activated', aggregateType: 'PayHold', aggregateId: 'hold-1', dedupeKey: 'evt:hold:hold-1:place:1',
      payload: { holdId: 'hold-1', providerId: 'prov-a', currency: 'EGP', holdClass: 'ADMIN_SUSPENSION', scope: 'PROVIDER_FULL', placedMinor: 5000, pendingMinor: 0 },
    }]);
    expect((await place(c)).status).toBe('REPLAY');
    expect(c.ledger.transactions().filter((t) => t.kind === 'HOLD_PLACE')).toHaveLength(1);
    ok(c.ledger);
  });

  it('maker-checker: the maker cannot activate, MFA must be fresh, and a checker is required unless the class auto-places', async () => {
    const c = makeLedger();
    await seedPayable(c.ledger, PROVIDER, 'EGP', 5000);
    expect((await place(c, { activation: { kind: 'CHECKER', approvals: checker('ops-1') } })).errors).toContain('MAKER_IS_APPROVER');
    expect((await place(c, { activation: { kind: 'CHECKER', approvals: [{ approverId: 'chk-1', function: 'CHECKER', mfaFresh: false }] } })).errors).toEqual(['MFA_NOT_FRESH']);
    expect((await place(c, { activation: { kind: 'CHECKER', approvals: [] } })).status).toBe('REFUSED');
    expect((await place(c, { activation: { kind: 'AUTOMATED_RULE' } })).errors).toEqual(['CHECKER_REQUIRED']);
    expect(await bal(c.ledger, 'PAYOUT_HOLD:prov-a')).toBe(0);
  });

  it('a proposal without a reason or a human review date is refused; the engine\'s refusals are passed through', async () => {
    const c = makeLedger();
    await seedPayable(c.ledger, PROVIDER, 'EGP', 5000);
    expect((await place(c, { proposal: proposal({ reason: '' }) })).errors).toContain('REASON_REQUIRED');
    expect((await place(c, { proposal: proposal({ reviewDueAt: '' }) })).errors).toContain('REVIEW_DATE_REQUIRED');
    expect((await place(c, { proposal: proposal({ placer: 'SYSTEM' }) })).errors).toContain('PLACER_NOT_ALLOWED');
    expect(await bal(c.ledger, 'PAYOUT_HOLD:prov-a')).toBe(0);
  });

  it('A-14: an automated suspicion hold needs the class and the validated policy; unvalidated, it is refused and moves nothing', async () => {
    const auto = proposal({ holdId: 'hold-f', holdClass: 'SUSPECTED_FRAUD', placer: 'SYSTEM', automated: true });
    const c = makeLedger();
    await seedPayable(c.ledger, PROVIDER, 'EGP', 5000);
    const r = await place(c, { proposal: auto, activation: { kind: 'AUTOMATED_RULE' } });
    expect(r.status).toBe('POSTED');
    expect(await bal(c.ledger, 'PAYOUT_HOLD:prov-a')).toBe(5000);
    expect((await place(c, { proposal: auto, activation: { kind: 'CHECKER', approvals: checker('chk-1') }, n: 2 })).errors).toEqual(['AUTOMATED_RULE_REQUIRED']);
    for (const key of OPERATION_PARAMETERS.AUTO_PLACE_HOLD as readonly PayParameterKey[]) {
      const u = makeLedger({ unvalidated: [key] });
      await seedPayable(u.ledger, PROVIDER, 'EGP', 5000);
      const x = await place(u, { proposal: auto, activation: { kind: 'AUTOMATED_RULE' } });
      expect(x.status).toBe('REFUSED');
      expect(await bal(u.ledger, 'PAYOUT_HOLD:prov-a')).toBe(0);
    }
  });

  it('protective manual placement never reads a gated value: it works with every parameter unvalidated', async () => {
    const every = [...OPERATION_PARAMETERS.AUTO_PLACE_HOLD as readonly PayParameterKey[]];
    const c = makeLedger({ unvalidated: every });
    await seedPayable(c.ledger, PROVIDER, 'EGP', 5000);
    const r = await place(c, { proposal: proposal({ holdClass: 'SUSPECTED_FRAUD', placer: 'RISK' }) });
    expect(r.status).toBe('POSTED');
    expect(await bal(c.ledger, 'PAYOUT_HOLD:prov-a')).toBe(5000);
  });

  it('a partial hold takes only what the payable still covers; the rest is pending for the returned payout', async () => {
    const c = makeLedger();
    await seedPayable(c.ledger, PROVIDER, 'EGP', 2000);
    const r = await place(c, { proposal: proposal({ scope: { kind: 'PROVIDER_PARTIAL', amount: EGP(3000) } }) });
    expect(r).toMatchObject({ status: 'POSTED', requested: EGP(3000), placed: EGP(2000), pending: EGP(1000) });
    const none = await place(c, { proposal: proposal({ holdId: 'hold-2', scope: { kind: 'PROVIDER_PARTIAL', amount: EGP(500) } }) });
    expect(none).toMatchObject({ status: 'NOTHING_TO_HOLD', placed: EGP(0), pending: EGP(500) });
    expect(c.ledger.events().filter((e) => e.type === 'pay.hold.activated')).toHaveLength(2);
    expect(await bal(c.ledger, 'PAYABLE:prov-a')).toBe(0);
    expect(await bal(c.ledger, 'PAYOUT_HOLD:prov-a')).toBe(2000);
  });

  it('a transaction hold needs the amount of its payments; a scope in another currency is refused', async () => {
    const c = makeLedger();
    await seedPayable(c.ledger, PROVIDER, 'EGP', 5000);
    const tx = proposal({ scope: { kind: 'TRANSACTION', paymentIds: ['pay-1', 'pay-2'] } });
    expect((await place(c, { proposal: tx })).errors).toEqual(['TRANSACTION_AMOUNT_REQUIRED']);
    expect((await place(c, { proposal: tx, transactionAmount: EGP(1200) })).placed).toEqual(EGP(1200));
    expect((await place(c, { proposal: proposal({ holdId: 'hold-3', scope: { kind: 'PROVIDER_PARTIAL', amount: money(100, 'SAR') } }) })).errors).toEqual(['CURRENCY_MISMATCH']);
  });

  it('A-13: a partial release returns the undisputed part; PAYOUT_HOLD equals the remainder; a full release and a replay by sequence', async () => {
    const c = makeLedger();
    await seedPayable(c.ledger, PROVIDER, 'EGP', 5000);
    await place(c);
    const act = (action: 'RELEASE_PARTIAL' | 'RELEASE_FULL', amount: number | undefined, hold = holdView(), n = 1) => c.ledger.run((tx) => c.service.applyHoldAction(tx, {
      hold, action, n, ctx: { makerId: 'fin-1', approvals: [...approvals('fin-2'), ...checker('chk-1')], amount: amount === undefined ? undefined : EGP(amount), policy: testPolicyOf(), country: 'EG', now: NOW },
    }));
    const r1 = await act('RELEASE_PARTIAL', 2000);
    expect(r1.status).toBe('POSTED');
    expect(await bal(c.ledger, 'PAYABLE:prov-a')).toBe(2000);
    expect(await bal(c.ledger, 'PAYOUT_HOLD:prov-a')).toBe(3000);
    expect(c.ledger.events().map((e) => e.type)).toContain('pay.hold.released');
    expect((await act('RELEASE_PARTIAL', 2000)).status).toBe('REPLAY'); // same sequence number: the hold's remainder has moved on, the replay is matched by key first
    const rest = await act('RELEASE_FULL', undefined, holdView({ placed: EGP(5000), released: EGP(2000), state: 'PARTIALLY_RELEASED' }), 2);
    expect(rest.status).toBe('POSTED');
    expect(await bal(c.ledger, 'PAYOUT_HOLD:prov-a')).toBe(0);
    expect(await bal(c.ledger, 'PAYABLE:prov-a')).toBe(5000);
    ok(c.ledger);
  });

  it('a release the engine refuses posts nothing; a release larger than the ledger holds is a loud failure that rolls back', async () => {
    const c = makeLedger();
    await seedPayable(c.ledger, PROVIDER, 'EGP', 5000);
    await place(c);
    const base = { makerId: 'fin-1', policy: testPolicyOf(), country: 'EG', now: NOW };
    const refused = await c.ledger.run((tx) => c.service.applyHoldAction(tx, { hold: holdView(), action: 'RELEASE_PARTIAL', ctx: { ...base, approvals: [], amount: EGP(1000) } }));
    expect(refused.status).toBe('REFUSED');
    expect(await bal(c.ledger, 'PAYOUT_HOLD:prov-a')).toBe(5000);
    const n = c.ledger.transactions().length;
    expect(await code(c.ledger.run((tx) => c.service.applyHoldAction(tx, { hold: holdView({ placed: EGP(9000) }), action: 'RELEASE_PARTIAL', n: 5, ctx: { ...base, approvals: [...approvals('fin-2'), ...checker('chk-1')], amount: EGP(8000) } })))).toBe('NEGATIVE_BALANCE');
    expect(c.ledger.transactions()).toHaveLength(n);
  });

  it('a hold converts to a recovery only for an approved claim and never beyond what the claim owes', async () => {
    const c = makeLedger();
    await c.ledger.run((tx) => c.service.fundRefundAfterPayout(tx, { claimId: 'cl-1', providerId: PROVIDER, input: refundInput({ refundAmount: EGP(10000), commission: EGP(0), pspFee: EGP(0) }) }));
    await seedPayable(c.ledger, PROVIDER, 'EGP', 5000);
    await place(c);
    const conv = (amount: number, claimOutstanding = EGP(10000), claimRef = 'cl-1', n = 1) => c.ledger.run((tx) => c.service.applyHoldAction(tx, {
      hold: holdView(), action: 'CONVERT_TO_RECOVERY', n, ctx: { makerId: 'fin-1', approvals: [...approvals('fin-2'), ...checker('chk-1')], amount: EGP(amount), claimRef, claimOutstanding, policy: testPolicyOf(), country: 'EG', now: NOW },
    }));
    expect((await conv(2000, EGP(10000), '')).status).toBe('REFUSED');
    expect((await conv(2000, EGP(1000))).status).toBe('REFUSED');
    const ok1 = await conv(2000);
    expect(ok1.status).toBe('POSTED');
    expect(await bal(c.ledger, 'PROVIDER_RECEIVABLE:prov-a')).toBe(8000);
    expect(await bal(c.ledger, 'PAYOUT_HOLD:prov-a')).toBe(3000);
    expect(c.ledger.events().map((e) => e.type)).toContain('pay.hold.converted');
    for (const key of OPERATION_PARAMETERS.CONVERT_HOLD_TO_RECOVERY as readonly PayParameterKey[]) {
      const u = makeLedger({ unvalidated: [key] });
      await u.ledger.run((tx) => u.service.fundRefundAfterPayout(tx, { claimId: 'cl-1', providerId: PROVIDER, input: refundInput() }).catch(() => undefined));
      await seedPayable(u.ledger, PROVIDER, 'EGP', 5000);
      await place(u);
      const x = await u.ledger.run((tx) => u.service.applyHoldAction(tx, { hold: holdView(), action: 'CONVERT_TO_RECOVERY', ctx: { makerId: 'fin-1', approvals: [...approvals('fin-2'), ...checker('chk-1')], amount: EGP(2000), claimRef: 'cl-1', claimOutstanding: EGP(10000), policy: testPolicyOf({ unvalidated: [key] }), country: 'EG', now: NOW } }));
      expect(x.status).toBe('REFUSED');
      expect(await bal(u.ledger, 'PAYOUT_HOLD:prov-a')).toBe(5000);
    }
  });

  it('a legal disposition needs an order-pending hold, the validated order fields, two legal approvers and a beneficiary that is not Kiorly', async () => {
    const c = makeLedger();
    await seedPayable(c.ledger, PROVIDER, 'EGP', 5000);
    await place(c, { proposal: proposal({ holdClass: 'REGULATORY_OR_JUDICIAL_ORDER', placer: 'LEGAL' }), activation: { kind: 'CHECKER', approvals: checker('chk-1') } });
    const legal = (id: string) => ({ approverId: id, function: 'LEGAL' as const, mfaFresh: true });
    const order = holdView({ holdClass: 'REGULATORY_OR_JUDICIAL_ORDER', state: 'ORDER_PENDING' });
    const dispose = (over: object = {}, hold = order, n = 1) => c.ledger.run((tx) => c.service.applyHoldAction(tx, { hold, action: 'LEGAL_DISPOSITION', n, ctx: {
      makerId: 'legal-1', approvals: [legal('legal-2'), legal('legal-3')], amount: EGP(2000), legalBasis: { reference: 'order-77', fields: { issuer: 'court-1', caseNumber: '77/2026' } }, beneficiary: { kind: 'AUTHORITY', reference: 'court-1' },
      policy: testPolicyOf(), country: 'EG', now: NOW, ...over,
    } }));
    const platform = await dispose({ beneficiary: { kind: 'PLATFORM', reference: 'kiorly' } });
    expect(platform.status).toBe('REFUSED');
    expect(platform.status === 'REFUSED' && platform.decision.reasons).toContain('FORFEITURE_REFUSED');
    expect((await dispose({ approvals: [legal('legal-2')] })).status).toBe('REFUSED');
    expect((await dispose({ legalBasis: { reference: 'order-77', fields: { issuer: 'court-1' } } })).status).toBe('REFUSED');
    expect((await dispose({}, holdView({ holdClass: 'REGULATORY_OR_JUDICIAL_ORDER', state: 'ACTIVE' }))).status).toBe('REFUSED');
    expect(await bal(c.ledger, 'PAYOUT_HOLD:prov-a')).toBe(5000);
    const done = await dispose();
    expect(done.status).toBe('POSTED');
    expect(await bal(c.ledger, 'LEGAL_DISPOSITION:order-77')).toBe(2000); // owed to the named party under the order, never to Kiorly
    expect(await bal(c.ledger, 'PAYOUT_HOLD:prov-a')).toBe(3000);
    expect(c.ledger.transactions().find((t) => t.kind === 'HOLD_LEGAL_DISPOSITION')?.postings).toEqual([{ account: 'PAYOUT_HOLD:prov-a', debit: 2000, credit: 0 }, { account: 'LEGAL_DISPOSITION:order-77', debit: 0, credit: 2000 }]);
    expect(c.ledger.events().map((e) => e.type)).toContain('pay.hold.disposed');
    for (const key of OPERATION_PARAMETERS.HONOUR_ORDER as readonly PayParameterKey[]) {
      const u = makeLedger({ unvalidated: [key] });
      await seedPayable(u.ledger, PROVIDER, 'EGP', 5000);
      await place(u, { proposal: proposal({ holdClass: 'REGULATORY_OR_JUDICIAL_ORDER', placer: 'LEGAL' }) });
      const x = await u.ledger.run((tx) => u.service.applyHoldAction(tx, { hold: order, action: 'LEGAL_DISPOSITION', ctx: { makerId: 'legal-1', approvals: [legal('legal-2'), legal('legal-3')], amount: EGP(2000), legalBasis: { reference: 'order-77', fields: { issuer: 'court-1', caseNumber: '77/2026' } }, beneficiary: { kind: 'AUTHORITY', reference: 'court-1' }, policy: testPolicyOf({ unvalidated: [key] }), country: 'EG', now: NOW } }));
      expect(x.status).toBe('REFUSED');
      expect(await bal(u.ledger, 'PAYOUT_HOLD:prov-a')).toBe(5000);
    }
  });
});

describe('the payout side and the race (A-9)', () => {
  type Order = ('HOLD' | 'PAYOUT')[];
  async function race(order: Order, payable: number, hold: number) {
    const c = makeLedger();
    await seedPayable(c.ledger, PROVIDER, 'EGP', payable);
    let pending = 0; let paid = 0;
    for (const step of order) {
      if (step === 'HOLD') {
        const r = await c.ledger.run((tx) => c.service.placeHold(tx, { proposal: proposal({ scope: { kind: 'PROVIDER_PARTIAL', amount: EGP(hold) } }), country: 'EG', currency: 'EGP', activation: { kind: 'CHECKER', approvals: checker('chk-1') } }));
        pending = r.pending.amountMinor;
      } else {
        const r = await c.ledger.run((tx) => c.service.submitPayoutUnderLock(tx, { key: 'payout:po-1', providerId: PROVIDER, currency: 'EGP', amount: 'ALL_PAYABLE' }));
        paid = r.claimed;
      }
    }
    const oracle = decideSuspensionPayoutRace({ payable: EGP(payable), events: order.map((s) => (s === 'HOLD' ? { kind: 'HOLD_PLACED' as const, holdId: 'hold-1', amount: EGP(hold) } : { kind: 'PAYOUT_CLAIMED' as const, payoutId: 'po-1' })) });
    return { c, paid, pending, oracle };
  }

  it('hold first: the payout gets only what is not held', async () => {
    const { c, paid, oracle } = await race(['HOLD', 'PAYOUT'], 5000, 3000);
    expect(paid).toBe(2000);
    expect(await bal(c.ledger, 'PAYOUT_HOLD:prov-a')).toBe(3000);
    expect(await bal(c.ledger, 'PAYOUT_IN_TRANSIT:prov-a')).toBe(2000);
    expect({ paid: oracle.paid.amountMinor, held: oracle.held.amountMinor, pending: oracle.pendingHold.amountMinor }).toEqual({ paid: 2000, held: 3000, pending: 0 });
    ok(c.ledger);
  });

  it('payout first: the money is already submitted, the hold finds nothing to take and the amount is pending', async () => {
    const { c, paid, pending, oracle } = await race(['PAYOUT', 'HOLD'], 5000, 3000);
    expect(paid).toBe(5000);
    expect(pending).toBe(3000);
    expect(await bal(c.ledger, 'PAYOUT_HOLD:prov-a')).toBe(0);
    expect({ paid: oracle.paid.amountMinor, held: oracle.held.amountMinor, pending: oracle.pendingHold.amountMinor }).toEqual({ paid: 5000, held: 0, pending: 3000 });
  });

  it('a returned payout goes back to the payable where the pending hold is applied first', async () => {
    const { c } = await race(['PAYOUT', 'HOLD'], 5000, 3000);
    await c.ledger.run((tx) => c.service.returnPayout(tx, { key: 'payout:po-1:return', providerId: PROVIDER, currency: 'EGP', amount: 5000 }));
    expect(await bal(c.ledger, 'PAYABLE:prov-a')).toBe(5000);
    const r = await c.ledger.run((tx) => c.service.placeHold(tx, { proposal: proposal({ scope: { kind: 'PROVIDER_PARTIAL', amount: EGP(3000) } }), country: 'EG', currency: 'EGP', activation: { kind: 'CHECKER', approvals: checker('chk-1') }, n: 2 }));
    expect(r.placed).toEqual(EGP(3000));
    expect(await bal(c.ledger, 'PAYABLE:prov-a')).toBe(2000);
    expect(await bal(c.ledger, 'PAYOUT_HOLD:prov-a')).toBe(3000);
    ok(c.ledger);
  });

  it('an explicit payout above the payable moves nothing; nothing payable is reported; replays return REPLAY', async () => {
    const c = makeLedger();
    await seedPayable(c.ledger, PROVIDER, 'EGP', 1000);
    const over = await c.ledger.run((tx) => c.service.submitPayoutUnderLock(tx, { key: 'k1', providerId: PROVIDER, currency: 'EGP', amount: 1001 }));
    expect(over).toEqual({ status: 'INSUFFICIENT_PAYABLE', claimed: 0, payable: 1000, key: 'k1' });
    const ok1 = await c.ledger.run((tx) => c.service.submitPayoutUnderLock(tx, { key: 'k1', providerId: PROVIDER, currency: 'EGP', amount: 400 }));
    expect(ok1).toMatchObject({ status: 'POSTED', claimed: 400, payable: 600 });
    const again = await c.ledger.run((tx) => c.service.submitPayoutUnderLock(tx, { key: 'k1', providerId: PROVIDER, currency: 'EGP', amount: 400 }));
    expect(again).toMatchObject({ status: 'REPLAY', claimed: 400 });
    expect(await bal(c.ledger, 'PAYABLE:prov-a')).toBe(600);
    const empty = makeLedger();
    expect((await empty.ledger.run((tx) => empty.service.submitPayoutUnderLock(tx, { key: 'k2', providerId: PROVIDER, currency: 'EGP', amount: 'ALL_PAYABLE' }))).status).toBe('NOTHING_PAYABLE');
  });
});

describe('compensation, isolation and atomicity (A-16, A-19, A-24)', () => {
  it('A-16: a failed refund is compensated by the exact reverse under reversal:<key>; replay is a no-op; the original stays', async () => {
    const c = makeLedger();
    await c.ledger.run((tx) => c.service.fundRefundAfterPayout(tx, { claimId: 'cl-1', providerId: PROVIDER, input: refundInput() }));
    const original = JSON.stringify(c.ledger.transactions()[0]);
    const r = await c.ledger.run((tx) => c.service.reverse(tx, { originalKey: 'recovery:cl-1:fund:1', providerId: PROVIDER, reason: 'psp refund failed' }));
    expect(r).toEqual({ key: 'reversal:recovery:cl-1:fund:1', status: 'POSTED' });
    expect(await bal(c.ledger, 'PROVIDER_RECEIVABLE:prov-a')).toBe(0);
    expect(await bal(c.ledger, 'REFUND_PAYABLE')).toBe(0);
    expect(await bal(c.ledger, 'MARKETPLACE_FEES')).toBe(0);
    expect(JSON.stringify(c.ledger.transactions()[0])).toBe(original);
    expect(c.ledger.transactions()[1]!.kind).toBe('REVERSAL:RECOVERY_FUND_REFUND');
    expect((await c.ledger.run((tx) => c.service.reverse(tx, { originalKey: 'recovery:cl-1:fund:1', providerId: PROVIDER, reason: 'again' }))).status).toBe('REPLAY');
    // a retry of the funding after the compensation is a new claim step and posts again, once
    const retry = await c.ledger.run((tx) => c.service.fundRefundAfterPayout(tx, { claimId: 'cl-1', providerId: PROVIDER, input: refundInput(), n: 2 }));
    expect(retry.status).toBe('POSTED');
    expect(await bal(c.ledger, 'PROVIDER_RECEIVABLE:prov-a')).toBe(9000);
    expect(types(c.ledger)).toEqual(['pay.recovery.refund_funded', 'pay.recovery.reversed', 'pay.recovery.refund_funded']);
    ok(c.ledger);
  });

  it('a reversal is refused when the money has moved on, for another provider, for an unknown key, and for a payout or a legal disposition', async () => {
    const c = makeLedger();
    await seedPayable(c.ledger, PROVIDER, 'EGP', 5000);
    await c.ledger.run((tx) => c.service.placeHold(tx, { proposal: proposal(), country: 'EG', currency: 'EGP', activation: { kind: 'CHECKER', approvals: checker('chk-1') } }));
    await c.ledger.run((tx) => c.service.returnPayout(tx, { key: 'ret', providerId: PROVIDER, currency: 'EGP', amount: 1 }).catch(() => undefined));
    // the held money is released and then paid out: the hold placement can no longer be reversed
    await c.ledger.run((tx) => c.service.applyHoldAction(tx, { hold: holdView(), action: 'RELEASE_FULL', ctx: { makerId: 'fin-1', approvals: [...approvals('fin-2'), ...checker('chk-1')], policy: testPolicyOf(), country: 'EG', now: NOW } }));
    await c.ledger.run((tx) => c.service.submitPayoutUnderLock(tx, { key: 'payout:x', providerId: PROVIDER, currency: 'EGP', amount: 'ALL_PAYABLE' }));
    expect(await code(c.ledger.run((tx) => c.service.reverse(tx, { originalKey: 'hold:hold-1:place:1', providerId: PROVIDER, reason: 'x' })))).toBe('NEGATIVE_BALANCE');
    expect(await code(c.ledger.run((tx) => c.service.reverse(tx, { originalKey: 'hold:hold-1:place:1', providerId: OTHER, reason: 'x' })))).toBe('REVERSAL_REFUSED');
    expect(await code(c.ledger.run((tx) => c.service.reverse(tx, { originalKey: 'nope', providerId: PROVIDER, reason: 'x' })))).toBe('REVERSAL_REFUSED');
    expect(await code(c.ledger.run((tx) => c.service.reverse(tx, { originalKey: 'payout:x', providerId: PROVIDER, reason: 'x' })))).toBe('REVERSAL_REFUSED');
    expect(await code(c.ledger.run((tx) => c.service.reverse(tx, { originalKey: 'seed:none', providerId: PROVIDER, reason: 'x' })))).toBe('REVERSAL_REFUSED');
  });

  it('A-19: two providers and two currencies never mix; the position of one is unaffected by the other', async () => {
    const c = makeLedger();
    await seedPayable(c.ledger, PROVIDER, 'EGP', 5000);
    await seedPayable(c.ledger, OTHER, 'EGP', 7000);
    await seedPayable(c.ledger, PROVIDER, 'SAR', 900);
    await c.ledger.run((tx) => c.service.placeHold(tx, { proposal: proposal(), country: 'EG', currency: 'EGP', activation: { kind: 'CHECKER', approvals: checker('chk-1') } }));
    expect(await bal(c.ledger, 'PAYOUT_HOLD:prov-a')).toBe(5000);
    expect(await bal(c.ledger, 'PAYABLE:prov-b')).toBe(7000);
    expect(await bal(c.ledger, 'PAYABLE:prov-a', 'SAR')).toBe(900);
    expect(await bal(c.ledger, 'PAYOUT_HOLD:prov-a', 'SAR')).toBe(0);
    const pos = await c.ledger.run((tx) => c.service.balances(tx, PROVIDER, 'EGP'));
    expect(pos.held).toEqual(EGP(5000));
    expect(pos.payable).toEqual(EGP(0));
    expect(pos.position.negative).toBe(false);
    ok(c.ledger);
  });

  it('the position shows a debt as a negative net, never as a negative payable', async () => {
    const c = makeLedger();
    await c.ledger.run((tx) => c.service.fundRefundAfterPayout(tx, { claimId: 'cl-1', providerId: PROVIDER, input: refundInput() }));
    const pos = await c.ledger.run((tx) => c.service.balances(tx, PROVIDER, 'EGP'));
    expect(pos.receivable).toEqual(EGP(9000));
    expect(pos.payable).toEqual(EGP(0));
    expect(pos.position.negative).toBe(true);
    expect(pos.position.net).toEqual(EGP(-9000));
    expect(await code(c.ledger.run((tx) => c.service.balances(tx, 'a:b', 'EGP')))).toBe('INVALID_REF');
    expect(await code(c.ledger.run((tx) => c.service.balances(tx, PROVIDER, 'egp')))).toBe('INVALID_CURRENCY');
  });

  it('refuses to post without the lock, with a provider mixed in, unbalanced, or too large', async () => {
    const c = makeLedger();
    const noLock = (tx: RecoveryLedgerTx): RecoveryLedgerTx => ({ ...tx, lock: async () => undefined, isLocked: () => false });
    expect(await code(c.ledger.run((tx) => c.service.returnPayout(noLock(tx), { key: 'k', providerId: PROVIDER, currency: 'EGP', amount: 5 })))).toBe('NOT_LOCKED');
    expect(await code(c.ledger.run((tx) => c.service.recordCollectionReceipt(tx, { claimId: 'c', providerId: PROVIDER, currency: 'EGP', amount: 2_147_483_648, receiptRef: 'b' })))).toBe('AMOUNT_TOO_LARGE');
    expect(await code(c.ledger.run((tx) => c.service.recordCollectionReceipt(tx, { claimId: 'c', providerId: 'bad:id', currency: 'EGP', amount: 5, receiptRef: 'b' })))).toBe('INVALID_REF');
    const post = (c.service as unknown as { post(tx: RecoveryLedgerTx, t: object): Promise<unknown> }).post.bind(c.service);
    const base = { key: 'z', kind: 'HOLD_PLACE', providerId: PROVIDER, currency: 'EGP' };
    await c.ledger.run(async (tx) => {
      await tx.lock(PROVIDER, 'EGP');
      expect(await code(post(tx, { ...base, postings: [{ account: 'PAYABLE:prov-a', debit: 5, credit: 0 }, { account: 'PAYOUT_HOLD:prov-b', debit: 0, credit: 5 }] }))).toBe('PROVIDER_MIXED');
      expect(await code(post(tx, { ...base, postings: [{ account: 'PAYABLE:prov-a', debit: 5, credit: 0 }, { account: 'PAYOUT_HOLD:prov-a', debit: 0, credit: 4 }] }))).toBe('UNBALANCED');
      expect(await code(post(tx, { ...base, postings: [] }))).toBe('EMPTY_TRANSACTION');
      expect(await code(post(tx, { ...base, postings: [{ account: 'PAYABLE:prov-a', debit: 5, credit: 5 }] }))).toBe('UNBALANCED');
      expect(await code(post(tx, { ...base, postings: [{ account: 'PAYABLE:prov-a', debit: 0, credit: 0 }, { account: 'X', debit: 0, credit: 0 }] }))).toBe('INVALID_AMOUNT');
      expect(await code(post(tx, { ...base, postings: [{ account: 'PAYABLE:prov-a', debit: 5, credit: 0 }, { account: 'MARKETPLACE_FEES', debit: 0, credit: 5 }] }))).toBe('FLOW_FORBIDDEN');
    });
  });

  it('A-24: a failure after the postings rolls back the postings and the events together', async () => {
    const c = makeLedger();
    await seedPayable(c.ledger, PROVIDER, 'EGP', 5000);
    const before = { tx: c.ledger.transactions().length, ev: c.ledger.events().length };
    await expect(c.ledger.run(async (tx) => {
      await c.service.placeHold(tx, { proposal: proposal(), country: 'EG', currency: 'EGP', activation: { kind: 'CHECKER', approvals: checker('chk-1') } });
      throw new Error('boom after the hold');
    })).rejects.toThrow('boom after the hold');
    expect(c.ledger.transactions()).toHaveLength(before.tx);
    expect(c.ledger.events()).toHaveLength(before.ev);
    expect(await bal(c.ledger, 'PAYABLE:prov-a')).toBe(5000);
  });

  it('the operation table of the gate is covered: every PAY operation is either exercised above or is not a posting', () => {
    const exercised: Record<string, string> = {
      FUND_REFUND_AFTER_PAYOUT: 'fundRefundAfterPayout', OFFSET_FUTURE_PAYOUT: 'applyRecoveryPlan', APPLY_RESERVE: 'fundReserve, releaseReserveLot, applyReserveToReceivable', WRITE_OFF: 'writeOff',
      TERMINATION_TREATMENT: 'applyTermination', AUTO_PLACE_HOLD: 'placeHold (automated)', PARTIAL_RELEASE_HOLD: 'applyHoldAction (RELEASE_PARTIAL)', CONVERT_HOLD_TO_RECOVERY: 'applyHoldAction (CONVERT_TO_RECOVERY)',
      HONOUR_ORDER: 'applyHoldAction (LEGAL_DISPOSITION)', AUTO_EXPIRE_HOLD: 'not a posting (a review state change)', NOTIFY_HOLD_REASON: 'not a posting (the provider view)', AUTOMATIC_BANK_DEBIT: 'NOT_OFFERED: no code path',
    };
    expect(Object.keys(exercised).sort()).toEqual([...PAY_OPERATIONS].sort());
    expect(OPERATION_PARAMETERS.AUTOMATIC_BANK_DEBIT).toBe('NOT_OFFERED');
    const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(makeLedger().service));
    expect(methods.filter((m) => /bank|debit|pull|forfeit|confiscat/i.test(m))).toEqual([]);
    expect(RA.payoutHold('p')).toBe('PAYOUT_HOLD:p');
  });
});

import { testPolicy } from './recovery.testutil';
import type { TestPolicyOptions } from '@kiorly/pay-contract/testkit';
function testPolicyOf(opts: TestPolicyOptions = {}) { return testPolicy(opts); }
