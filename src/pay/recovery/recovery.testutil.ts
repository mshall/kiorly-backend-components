/**
 * Test support for the recovery posting layer (not exported by the package). Everything here is synthetic: TEST-ONLY policy values from the pay-contract testkit, ids that mean nothing, no real money.
 * The TEST-ONLY policy is accepted ONLY through the wrapper below (it forces `allowTestOnly`); the service itself never carries that switch.
 */
import { testOnlyValidatedPolicy, type TestPolicyOptions } from '@kiorly/pay-contract/testkit';
import { versionPolicyPort, type PayPolicyPort, type ClaimBalance, type RefundAfterPayoutInput, type Approval } from '@kiorly/pay-contract/recovery';
import { money } from '@kiorly/pay-contract';
import type { HoldProposal, HoldView } from '@kiorly/pay-contract/holds';
import { InMemoryRecoveryLedger } from './recovery-memory';
import { RecoveryLedgerService } from './recovery-ledger.service';

export const NOW = '2026-12-20T10:00:00.000Z';
export const PROVIDER = 'prov-a';
export const OTHER = 'prov-b';

/** A port over the TEST-ONLY policy (or over a copy with some keys left UNVALIDATED). */
export function testPolicy(opts: TestPolicyOptions = {}): PayPolicyPort {
  const base = versionPolicyPort(testOnlyValidatedPolicy(opts));
  return { lookup: (c, k, o) => base.lookup(c, k, { ...o, allowTestOnly: true }), approvalTiers: base.approvalTiers?.bind(base) };
}

export function makeLedger(opts: TestPolicyOptions = {}) {
  const ledger = new InMemoryRecoveryLedger();
  const service = new RecoveryLedgerService({ policy: testPolicy(opts) });
  return { ledger, service };
}

/** Seed a provider's PAYABLE the way a release does: the PSP clearing account is debited, the payable credited. */
export async function seedPayable(ledger: InMemoryRecoveryLedger, provider: string, currency: string, amount: number, key = `seed:${provider}:${currency}:${amount}:${Math.random()}`): Promise<void> {
  await ledger.seed({ key, kind: 'SEED_RELEASE', providerId: provider, currency, postings: [{ account: 'PSP_CLEARING', debit: amount, credit: 0 }, { account: `PAYABLE:${provider}`, debit: 0, credit: amount }] });
}

export function refundInput(over: Partial<RefundAfterPayoutInput> = {}): RefundAfterPayoutInput {
  return {
    paymentId: 'pay-1', refundId: 'ref-1', country: 'EG', refundAmount: money(10000, 'EGP'), paymentGross: money(20000, 'EGP'), commission: money(2000, 'EGP'), pspFee: money(600, 'EGP'), pspFeeRefundable: false,
    providerSharePaid: money(18000, 'EGP'), alreadyRefunded: money(0, 'EGP'), activeRecovery: money(0, 'EGP'), payoutPhase: 'PAID_OUT', payoutAt: '2026-12-01T00:00:00.000Z', now: NOW, hasOpenDispute: false, ...over,
  };
}

export const claim = (claimId: string, outstanding: number, over: Partial<ClaimBalance> = {}, currency = 'EGP'): ClaimBalance => ({
  claimId, state: 'RECOVERY_OPEN', original: money(outstanding, currency), outstanding: money(outstanding, currency), openedAt: '2026-12-10T00:00:00.000Z', ...over,
});

export const approvals = (...ids: string[]): Approval[] => ids.map((approverId) => ({ approverId, function: 'FINANCE' as const, mfaFresh: true }));
export const checker = (id: string): Approval[] => [{ approverId: id, function: 'CHECKER', mfaFresh: true }];

export function proposal(over: Partial<HoldProposal> = {}): HoldProposal {
  return { holdId: 'hold-1', providerId: PROVIDER, holdClass: 'ADMIN_SUSPENSION', scope: { kind: 'PROVIDER_FULL' }, reason: 'licence under review', reviewDueAt: '2026-12-27T10:00:00.000Z', makerId: 'ops-1', placer: 'OPS', automated: false, now: NOW, ...over };
}

export function holdView(over: Partial<HoldView> = {}): HoldView {
  return { holdId: 'hold-1', providerId: PROVIDER, holdClass: 'ADMIN_SUSPENSION', scope: { kind: 'PROVIDER_FULL' }, state: 'ACTIVE', placed: money(5000, 'EGP'), released: money(0, 'EGP'), converted: money(0, 'EGP'), disposed: money(0, 'EGP'), reason: 'licence under review', reviewDueAt: '2026-12-27T10:00:00.000Z', ledgerMoved: true, ...over };
}
