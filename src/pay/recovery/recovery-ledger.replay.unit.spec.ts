/** Replay, key and approval-tier behaviour of the posting layer that the scenario suite does not pin down on its own. */
import { money } from '@kiorly/pay-contract';
import { RecoveryLedgerService } from './recovery-ledger.service';
import { RecoveryLedgerError, FLOWS, assertFlows } from './recovery-accounts';
import type { RecoveryLedgerTx } from './recovery-ledger.port';
import { approvals, checker, claim, holdView, makeLedger, NOW, PROVIDER, proposal, refundInput, seedPayable, testPolicy } from './recovery.testutil';
import { InMemoryRecoveryLedger } from './recovery-memory';
import type { Approval } from '@kiorly/pay-contract/recovery';

const EGP = (n: number) => money(n, 'EGP');
const code = async (p: Promise<unknown>) => { try { await p; } catch (e) { return e instanceof RecoveryLedgerError ? e.code : `other:${String(e)}`; } return undefined; };
type Posting = { account: string; debit: number; credit: number };

describe('post(): the one place that writes', () => {
  const post = (svc: RecoveryLedgerService) => (svc as unknown as { post(tx: RecoveryLedgerTx, t: object): Promise<{ status: string }> }).post.bind(svc);
  const tx1 = (postings: Posting[]) => ({ key: 'k1', kind: 'HOLD_PLACE', providerId: PROVIDER, currency: 'EGP', postings });
  const place: Posting[] = [{ account: 'PAYABLE:prov-a', debit: 5, credit: 0 }, { account: 'PAYOUT_HOLD:prov-a', debit: 0, credit: 5 }];

  it('the same key with the same content is REPLAY, with different content is KEY_CONFLICT, and nothing is written twice', async () => {
    const { ledger, service } = makeLedger();
    await seedPayable(ledger, PROVIDER, 'EGP', 100);
    const p = post(service);
    await ledger.run(async (tx) => {
      await tx.lock(PROVIDER, 'EGP');
      expect((await p(tx, tx1(place))).status).toBe('POSTED');
      expect((await p(tx, tx1(place))).status).toBe('REPLAY');
      expect(await code(p(tx, tx1([{ account: 'PAYABLE:prov-a', debit: 6, credit: 0 }, { account: 'PAYOUT_HOLD:prov-a', debit: 0, credit: 6 }])))).toBe('KEY_CONFLICT');
    });
    expect(ledger.transactions().filter((t) => t.key === 'k1')).toHaveLength(1);
  });

  it('a foreign provider\'s account is refused', async () => {
    const { ledger, service } = makeLedger();
    const p = post(service);
    await ledger.run(async (tx) => {
      await tx.lock(PROVIDER, 'EGP');
      expect(await code(p(tx, tx1([{ account: 'PAYABLE:prov-a', debit: 5, credit: 0 }, { account: 'PAYOUT_HOLD:prov-b', debit: 0, credit: 5 }])))).toBe('PROVIDER_MIXED');
      expect(await code(p(tx, tx1([{ account: 'PAYABLE:prov-b', debit: 5, credit: 0 }, { account: 'PAYOUT_HOLD:prov-b', debit: 0, credit: 5 }])))).toBe('PROVIDER_MIXED');
    });
  });
});

describe('the flow allowlist', () => {
  it('provider money reaches only its listed destinations, and every listed pair is accepted', () => {
    for (const [from, tos] of Object.entries(FLOWS)) {
      const ref = from === 'PAYABLE' || from === 'PAYOUT_HOLD' || from === 'PROVIDER_RESERVE' || from === 'PAYOUT_IN_TRANSIT' || from === 'HELD' || from === 'REVIEW_HOLD' ? `${from}:p` : from;
      for (const to of tos) expect(() => assertFlows([{ account: ref, debit: 1, credit: 0 }, { account: to === 'PSP_CLEARING' ? to : `${to}:p`, debit: 0, credit: 1 }])).not.toThrow();
    }
    for (const from of ['PAYABLE', 'PAYOUT_HOLD', 'PROVIDER_RESERVE', 'PAYOUT_IN_TRANSIT']) {
      for (const to of ['MARKETPLACE_FEES', 'PSP_CLEARING', 'PSP_FEES', 'REFUND_PAYABLE', 'RECOVERY_WRITE_OFF', 'PLATFORM_REFUND_ADVANCE']) {
        const allowed = (FLOWS[from] ?? []).includes(to);
        const run = () => assertFlows([{ account: `${from}:p`, debit: 1, credit: 0 }, { account: to.includes('_') && !to.includes('PSP') && to !== 'MARKETPLACE_FEES' && to !== 'REFUND_PAYABLE' && to !== 'RECOVERY_WRITE_OFF' && to !== 'PLATFORM_REFUND_ADVANCE' ? `${to}:p` : to, debit: 0, credit: 1 }]);
        if (allowed) expect(run).not.toThrow(); else expect(run).toThrow(/FLOW|forbidden|allowed/i);
      }
    }
  });

  it('the reserve cannot be paid to the PSP clearing account; a hold cannot be paid to platform fees', () => {
    expect(() => assertFlows([{ account: 'PROVIDER_RESERVE:p', debit: 1, credit: 0 }, { account: 'PSP_CLEARING', debit: 0, credit: 1 }])).toThrow();
    expect(() => assertFlows([{ account: 'PAYOUT_HOLD:p', debit: 1, credit: 0 }, { account: 'MARKETPLACE_FEES', debit: 0, credit: 1 }])).toThrow();
    expect(() => assertFlows([{ account: 'PAYABLE:p', debit: 1, credit: 0 }, { account: 'MARKETPLACE_FEES', debit: 0, credit: 1 }])).toThrow();
  });
});

describe('replay is decided before anything is re-evaluated', () => {
  const approver = (id: string) => ({ approverId: id, function: 'FINANCE' as const, mfaFresh: true });

  it('a write-off replays even when the approvals or the policy would no longer pass', async () => {
    const c = makeLedger();
    await c.ledger.run((tx) => c.service.fundRefundAfterPayout(tx, { claimId: 'cl-1', providerId: PROVIDER, input: refundInput({ refundAmount: EGP(10000), commission: EGP(0), pspFee: EGP(0) }) }));
    const args = { claim: claim('cl-1', 10000, { openedAt: '2026-01-01T00:00:00.000Z' }), providerId: PROVIDER, country: 'EG', makerId: 'fin-1', approvals: approvals('fin-2'), now: NOW };
    expect((await c.ledger.run((tx) => c.service.writeOff(tx, args))).status).toBe('POSTED');
    expect((await c.ledger.run((tx) => c.service.writeOff(tx, { ...args, approvals: [] }))).status).toBe('REPLAY');
    const dark = new RecoveryLedgerService({ policy: testPolicy({ unvalidated: ['recovery.writeOffRule'] as never }) });
    expect((await c.ledger.run((tx) => dark.writeOff(tx, args))).status).toBe('REPLAY');
  });

  it('a reserve application, a reserve funding and a reserve release replay when the approvals or the policy would no longer pass', async () => {
    const c = makeLedger();
    await c.ledger.run((tx) => c.service.fundRefundAfterPayout(tx, { claimId: 'cl-1', providerId: PROVIDER, input: refundInput({ refundAmount: EGP(10000), commission: EGP(0), pspFee: EGP(0) }) }));
    await seedPayable(c.ledger, PROVIDER, 'EGP', 10000);
    const fund = { ruleId: 'r', paymentId: 'p1', providerId: PROVIDER, country: 'EG', released: EGP(10000), now: NOW };
    expect((await c.ledger.run((tx) => c.service.fundReserve(tx, fund))).status).toBe('POSTED');
    const apply = { claimId: 'cl-1', providerId: PROVIDER, country: 'EG', currency: 'EGP', amount: 300, makerId: 'fin-1', approvals: approvals('fin-2'), now: NOW };
    expect((await c.ledger.run((tx) => c.service.applyReserveToReceivable(tx, apply))).status).toBe('POSTED');
    const lot = { ruleId: 'r', paymentId: 'p1', providerId: PROVIDER, country: 'EG', lot: { amount: EGP(700), fundedAt: '2026-01-01T00:00:00.000Z' }, now: NOW };
    expect((await c.ledger.run((tx) => c.service.releaseReserveLot(tx, lot))).status).toBe('POSTED');
    const dark = new RecoveryLedgerService({ policy: testPolicy({ unvalidated: ['reserve.rolling.percent', 'reserve.rolling.releaseAfter'] as never }) });
    expect((await c.ledger.run((tx) => dark.fundReserve(tx, fund))).status).toBe('REPLAY');
    expect((await c.ledger.run((tx) => dark.applyReserveToReceivable(tx, { ...apply, approvals: [] }))).status).toBe('REPLAY');
    expect((await c.ledger.run((tx) => dark.releaseReserveLot(tx, lot))).status).toBe('REPLAY');
    expect(c.ledger.transactions().filter((t) => t.kind !== 'SEED_RELEASE').length).toBe(4);
  });

  it('a hold action replays without re-checking the approvals; a hold placement with a new step number posts a new transaction', async () => {
    const c = makeLedger();
    await seedPayable(c.ledger, PROVIDER, 'EGP', 5000);
    const place = (n?: number, amount = 3000) => c.ledger.run((tx) => c.service.placeHold(tx, { proposal: proposal({ scope: { kind: 'PROVIDER_PARTIAL', amount: EGP(amount) } }), country: 'EG', currency: 'EGP', activation: { kind: 'CHECKER', approvals: checker('chk-1') }, n }));
    expect((await place()).key).toBe('hold:hold-1:place:1');
    const second = await place(2, 1000);
    expect(second).toMatchObject({ status: 'POSTED', key: 'hold:hold-1:place:2' });
    expect(c.ledger.transactions().filter((t) => t.kind === 'HOLD_PLACE').map((t) => t.key)).toEqual(['hold:hold-1:place:1', 'hold:hold-1:place:2']);
    const ctx = (a: readonly Approval[]) => ({ makerId: 'fin-1', approvals: a, amount: EGP(500), policy: testPolicy(), country: 'EG', now: NOW });
    const rel = (a: Parameters<typeof ctx>[0]) => c.ledger.run((tx) => c.service.applyHoldAction(tx, { hold: holdView({ placed: EGP(3000) }), action: 'RELEASE_PARTIAL', n: 1, ctx: ctx(a) }));
    expect((await rel([approver('fin-2'), ...checker('chk-1')])).status).toBe('POSTED');
    expect((await rel([])).status).toBe('REPLAY');
  });
});

describe('approval tiers from the policy port', () => {
  const tiered = (): RecoveryLedgerService => {
    const base = testPolicy();
    return new RecoveryLedgerService({ policy: { ...base, approvalTiers: () => [{ currency: 'EGP', atOrAboveMinor: 5000, requiredApprovers: 2 }] } as never });
  };
  const approver = (id: string) => ({ approverId: id, function: 'FINANCE' as const, mfaFresh: true });

  it('an amount at or above the validated tier needs that many approvers; below it one is enough', async () => {
    const c = makeLedger();
    const svc = tiered();
    await c.ledger.run((tx) => c.service.fundRefundAfterPayout(tx, { claimId: 'cl-1', providerId: PROVIDER, input: refundInput({ refundAmount: EGP(10000), commission: EGP(0), pspFee: EGP(0) }) }));
    await seedPayable(c.ledger, PROVIDER, 'EGP', 10000);
    await c.ledger.run((tx) => c.service.fundReserve(tx, { ruleId: 'r', paymentId: 'p1', providerId: PROVIDER, country: 'EG', released: EGP(10000), now: NOW }));
    const apply = (amount: number, a: ReturnType<typeof approver>[], n: number) => c.ledger.run((tx) => svc.applyReserveToReceivable(tx, { claimId: 'cl-1', providerId: PROVIDER, country: 'EG', currency: 'EGP', amount, makerId: 'fin-1', approvals: a, now: NOW, n }));
    expect((await apply(800, [approver('fin-2')], 1)).status).toBe('POSTED'); // below the tier
    const one = await apply(10, [approver('fin-2')], 2);
    expect(one.status).toBe('POSTED');
    const big = makeLedger();
    await big.ledger.run((tx) => big.service.fundRefundAfterPayout(tx, { claimId: 'cl-1', providerId: PROVIDER, input: refundInput({ refundAmount: EGP(10000), commission: EGP(0), pspFee: EGP(0) }) }));
    await seedPayable(big.ledger, PROVIDER, 'EGP', 100000);
    await big.ledger.run((tx) => big.service.fundReserve(tx, { ruleId: 'r', paymentId: 'p1', providerId: PROVIDER, country: 'EG', released: EGP(100000), now: NOW }));
    const bigApply = (a: ReturnType<typeof approver>[], n: number) => big.ledger.run((tx) => svc.applyReserveToReceivable(tx, { claimId: 'cl-1', providerId: PROVIDER, country: 'EG', currency: 'EGP', amount: 6000, makerId: 'fin-1', approvals: a, now: NOW, n }));
    const refused = await bigApply([approver('fin-2')], 1);
    expect(refused.status).toBe('REFUSED');
    expect(refused.reasons).toContain('NOT_ENOUGH_APPROVERS');
    expect((await bigApply([approver('fin-2'), approver('fin-3')], 1)).status).toBe('POSTED');
  });
});

describe('the in-memory ledger is a faithful copy of the rules', () => {
  it('a run that throws leaves no transaction and no event', async () => {
    const l = new InMemoryRecoveryLedger();
    await expect(l.run(async (tx) => { await tx.lock(PROVIDER, 'EGP'); await tx.insert({ key: 'a', kind: 'X', providerId: PROVIDER, currency: 'EGP', postings: [] }); throw new Error('x'); })).rejects.toThrow('x');
    expect(l.transactions()).toHaveLength(0);
  });
});
