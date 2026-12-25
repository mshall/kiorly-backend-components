/**
 * Kiorly Pay U2: the posting layer of refund recovery, offsets, reserves and payout holds.
 *
 * What it is: a thin, defensive applier of the U1 pure engine (`@kiorly/pay-contract/recovery` and `/holds`) onto the existing append-only Pay ledger. The engine DECIDES (eligibility, liability, plan, hold action,
 * legal gate, maker-checker); this class RE-RUNS the decision at posting time, then writes compensating-entry-only transactions under a per-provider, per-currency lock, in the caller's database transaction.
 *
 * What it is not: no state store (claims, holds, approvals, policy versions are U3 to U7), no PSP call, no payout run, no route. Nothing here moves real funds: it writes ledger entries, and every
 * money-moving operation that depends on a legal parameter is INACTIVE until the policy port answers VALIDATED (founder decision 26 Dec 2026, fail closed, no default value).
 *
 * Guarantees (checked by tests): every transaction balances, is single-currency and single-provider; PAYABLE, RESERVE, HOLD and RECEIVABLE never go below zero; history is never edited (a correction is
 * `reversal:<key>`); a replay with the same key and the same entries returns REPLAY, with different entries is refused (KEY_CONFLICT); a hold only moves to PAYABLE, PROVIDER_RECEIVABLE or
 * LEGAL_DISPOSITION and no provider money can reach Kiorly revenue.
 */
import {
  evaluateApproval, evaluateRefundAfterPayout, evaluateWriteOffProposal, planRecovery, planTerminationApplication, providerNetPosition, requiredApproverCount,
  recoveryPostingKey, reserveReleasable, reserveRequirement, reservePostingKey, offsetPostingKey,
  type Approval, type ClaimBalance, type GateResult, type PolicyInput, type RecoveryPlan, type RefundAfterPayoutInput, type RefundRecoveryDecision, type ReserveLot, type TerminationPlan,
} from '@kiorly/pay-contract/recovery';
import { money, type Money } from '@kiorly/pay-contract';
import {
  evaluateHoldAction, evaluateHoldProposal, holdPostingKey,
  type HoldAction, type HoldActionContext, type HoldActionDecision, type HoldProposal, type HoldProposalDecision, type HoldScope, type HoldView,
} from '@kiorly/pay-contract/holds';
import {
  assertCurrency, assertFlows, assertLedgerAmount, assertSafeRef, isDebitNormal, mustStayNonNegative, parseAccount, providerOf, RA, RecoveryLedgerError, type PostingLine,
} from './recovery-accounts';
import {
  allocateFromBalanceTx, collectionReceiptTx, fundReserveTx, fundRefundTx, holdEffectTx, holdPlaceTx, offsetPayoutTx, payoutReturnTx, payoutSubmitTx, recoverFromReserveTx, releaseReserveTx,
  RECOVERY_TX_KINDS, reverseTx, writeOffTx, type RecoveryTx,
} from './recovery-postings';
import type { RecoveryEvent, RecoveryLedgerTx, StoredLedgerTx } from './recovery-ledger.port';

export type PostStatus = 'POSTED' | 'REPLAY';
export interface PostRecord { key: string; status: PostStatus }

const fingerprint = (providerId: string | null, currency: string | null, postings: readonly PostingLine[]): string =>
  JSON.stringify([providerId, currency, postings.map((p) => `${p.account}|${p.debit}|${p.credit}`).sort()]);

const gateIds = (g: GateResult | undefined): string[] => (g && g.status !== 'NOT_OFFERED' ? g.policyVersionIds : []);
const memoPolicy = (ids: readonly string[]): string => (ids.length ? `policy:${[...new Set(ids)].sort().join(',')}` : '');

export interface RecoveryLedgerOptions {
  /** The policy input every gated decision reads (a `PayPolicyPort` from the policy store, or one version in tests). */
  policy: PolicyInput;
}

export class RecoveryLedgerService {
  constructor(private readonly opts: RecoveryLedgerOptions) {}

  private get policy(): PolicyInput { return this.opts.policy; }

  // ------------------------------------------------------------------------------------------------------------------------------------------------
  // The one write path.
  // ------------------------------------------------------------------------------------------------------------------------------------------------

  /** Validate, serialise, replay-check, non-negativity-check, insert. Every public operation ends here. Events are emitted only for a NEWLY written transaction. */
  private async post(tx: RecoveryLedgerTx, t: RecoveryTx, events: RecoveryEvent[] = []): Promise<PostRecord> {
    assertSafeRef(t.providerId, 'provider');
    assertCurrency(t.currency);
    this.assertWellFormed(t);
    if (!tx.isLocked(t.providerId, t.currency)) throw new RecoveryLedgerError('NOT_LOCKED', 'take the provider lock before posting');
    const existing = await tx.find(t.key);
    if (existing) {
      if (fingerprint(existing.providerId, existing.currency, existing.postings) !== fingerprint(t.providerId, t.currency, t.postings)) {
        throw new RecoveryLedgerError('KEY_CONFLICT', `key ${t.key} was posted with different entries`);
      }
      return { key: t.key, status: 'REPLAY' };
    }
    const delta = new Map<string, number>();
    for (const p of t.postings) {
      const natural = isDebitNormal(p.account) ? p.debit - p.credit : p.credit - p.debit;
      delta.set(p.account, (delta.get(p.account) ?? 0) + natural);
    }
    for (const [account, d] of delta) {
      if (!mustStayNonNegative(account)) continue;
      const before = await tx.balance(account, t.currency);
      if (before + d < 0) throw new RecoveryLedgerError('NEGATIVE_BALANCE', `${account} would go to ${before + d}`);
    }
    await tx.insert({ key: t.key, kind: t.kind, providerId: t.providerId, currency: t.currency, postings: t.postings, paymentId: t.paymentId, memo: t.memo });
    for (const e of events) await tx.emit(e);
    return { key: t.key, status: 'POSTED' };
  }

  private assertWellFormed(t: RecoveryTx): void {
    if (!t.postings.length) throw new RecoveryLedgerError('EMPTY_TRANSACTION', 'no postings');
    let d = 0; let c = 0;
    for (const p of t.postings) {
      assertLedgerAmount(p.debit > 0 ? p.debit : p.credit, 'posting');
      if (p.debit > 0 && p.credit > 0) throw new RecoveryLedgerError('UNBALANCED', 'an entry must be single-sided');
      if (p.debit === 0 && p.credit === 0) throw new RecoveryLedgerError('INVALID_AMOUNT', 'an entry needs an amount');
      if (parseAccount(p.account).family.length === 0) throw new RecoveryLedgerError('INVALID_REF', 'account is empty');
      const owner = providerOf(p.account);
      if (owner !== null && owner !== t.providerId) throw new RecoveryLedgerError('PROVIDER_MIXED', 'an account of another provider is in this transaction');
      d += p.debit; c += p.credit;
    }
    if (d !== c) throw new RecoveryLedgerError('UNBALANCED', `debit ${d} credit ${c}`);
    assertFlows(t.postings);
  }

  private blocked(operation: string, key: string, providerId: string, currency: string, gate: GateResult | undefined, tx: RecoveryLedgerTx): Promise<void> {
    const missing = gate && gate.status === 'INACTIVE_UNVALIDATED' ? gate.missing.map(String) : [];
    return tx.emit({ type: 'pay.gate.inactive_blocked', aggregateType: 'PayProvider', aggregateId: providerId, dedupeKey: `gate-blocked:${operation}:${key}`, payload: { operation, providerId, currency, missing } });
  }

  // ------------------------------------------------------------------------------------------------------------------------------------------------
  // Refund after payout (design 4.2).
  // ------------------------------------------------------------------------------------------------------------------------------------------------

  /**
   * Evaluate a refund requested after the payout and, only when ELIGIBLE, advance it from platform funds and open the provider-attributed receivable. INACTIVE_UNVALIDATED posts nothing (only provider
   * recovery is blocked; the caller keeps its customer-refund path). A replay (the same claim and step already posted) returns REPLAY without re-evaluating.
   */
  async fundRefundAfterPayout(tx: RecoveryLedgerTx, a: { claimId: string; providerId: string; input: RefundAfterPayoutInput; n?: number; refundWhileDisputed?: 'REFUSE' | 'ALLOW' }): Promise<
    { status: 'POSTED' | 'REPLAY'; key: string; decision?: RefundRecoveryDecision } | { status: 'INACTIVE' | 'NOT_ELIGIBLE'; decision: RefundRecoveryDecision }> {
    assertSafeRef(a.providerId, 'provider');
    const currency = a.input.refundAmount.currency;
    assertCurrency(currency);
    await tx.lock(a.providerId, currency);
    const key = recoveryPostingKey(a.claimId, 'fund', a.n ?? 1);
    const prior = await tx.find(key);
    if (prior) {
      const funded = prior.postings.filter((p) => p.account === 'REFUND_PAYABLE').reduce((s, p) => s + p.credit, 0);
      if (prior.currency !== currency || funded !== a.input.refundAmount.amountMinor) throw new RecoveryLedgerError('KEY_CONFLICT', `claim ${a.claimId} was funded with a different refund`);
      return { status: 'REPLAY', key };
    }
    const decision = evaluateRefundAfterPayout(a.input, this.policy, { now: a.input.now, ...(a.refundWhileDisputed ? { refundWhileDisputed: a.refundWhileDisputed } : {}) });
    if (decision.outcome === 'INACTIVE_UNVALIDATED') { await this.blocked('FUND_REFUND_AFTER_PAYOUT', key, a.providerId, currency, decision.gate, tx); return { status: 'INACTIVE', decision }; }
    if (decision.outcome !== 'ELIGIBLE' || !decision.liability) return { status: 'NOT_ELIGIBLE', decision };
    const t = fundRefundTx({ claimId: a.claimId, providerId: a.providerId, currency, liability: decision.liability, paymentId: a.input.paymentId, n: a.n });
    t.memo = memoPolicy(decision.policyVersionIds);
    const r = await this.post(tx, t, [{
      type: 'pay.recovery.refund_funded', aggregateType: 'PayRecoveryClaim', aggregateId: a.claimId, dedupeKey: `evt:${t.key}`,
      payload: { claimId: a.claimId, providerId: a.providerId, currency, customerRefundMinor: decision.liability.customerRefund.amountMinor, providerAttributedMinor: decision.liability.providerAttributed.amountMinor, platformAttributedMinor: decision.liability.platformAttributed.amountMinor, policyVersionIds: decision.policyVersionIds },
    }]);
    return { status: r.status, key: r.key, decision };
  }

  // ------------------------------------------------------------------------------------------------------------------------------------------------
  // Recovery from the available balance and offset of a payout (design 4.3).
  // ------------------------------------------------------------------------------------------------------------------------------------------------

  /**
   * Plan (U1 `planRecovery`) and post the allocations of ONE run against the provider's open claims: either from the available balance (`BALANCE`, keys `recovery:<claim>:allocate:<run>`) or as an offset
   * inside a payout (`OFFSET`, keys `offset:<payout>:<claim>`). The caller's `available` can only LOWER what the ledger says the provider is owed (commission netting and holds are subtracted by the caller);
   * it can never raise it. A replay of the same run returns REPLAY without re-planning. The plan is inactive unless the caps, schedule and contract clause are validated.
   */
  async applyRecoveryPlan(tx: RecoveryLedgerTx, a: {
    providerId: string; country: string; currency: string; now: string;
    mode: { kind: 'BALANCE'; run: number } | { kind: 'OFFSET'; payoutId: string };
    claims: readonly ClaimBalance[]; recoveredInPeriod: Money; periodBase?: Money; available?: Money;
  }): Promise<{ status: 'POSTED' | 'REPLAY' | 'INACTIVE' | 'INVALID_INPUT'; posted: PostRecord[]; plan?: RecoveryPlan }> {
    assertSafeRef(a.providerId, 'provider');
    assertCurrency(a.currency);
    await tx.lock(a.providerId, a.currency);
    const keyOf = (claimId: string): string => (a.mode.kind === 'BALANCE' ? recoveryPostingKey(claimId, 'allocate', a.mode.run) : offsetPostingKey(a.mode.payoutId, claimId));
    const stored: PostRecord[] = [];
    for (const c of a.claims) if (await tx.find(keyOf(c.claimId))) stored.push({ key: keyOf(c.claimId), status: 'REPLAY' });
    if (stored.length > 0) return { status: 'REPLAY', posted: stored };
    const payable = await tx.balance(RA.payable(a.providerId), a.currency);
    const wanted = a.available;
    if (wanted && wanted.currency !== a.currency) throw new RecoveryLedgerError('CURRENCY_MIXED', 'available is in another currency');
    const available = money(Math.max(0, wanted ? Math.min(wanted.amountMinor, payable) : payable), a.currency);
    const plan = planRecovery({ country: a.country, available, claims: a.claims, recoveredInPeriod: a.recoveredInPeriod, periodBase: a.periodBase, now: a.now }, this.policy, { now: a.now });
    if (plan.status === 'INACTIVE_UNVALIDATED') { await this.blocked('OFFSET_FUTURE_PAYOUT', keyOf(a.claims[0]?.claimId ?? 'none'), a.providerId, a.currency, plan.gate, tx); return { status: 'INACTIVE', posted: [], plan }; }
    if (plan.status !== 'PLANNED') return { status: 'INVALID_INPUT', posted: [], plan };
    const posted: PostRecord[] = [];
    for (const al of plan.allocations) {
      if (al.amount.amountMinor <= 0) continue;
      const t = a.mode.kind === 'BALANCE'
        ? allocateFromBalanceTx({ claimId: al.claimId, providerId: a.providerId, currency: a.currency, amount: al.amount.amountMinor, n: a.mode.run })
        : offsetPayoutTx({ payoutId: a.mode.payoutId, claimId: al.claimId, providerId: a.providerId, currency: a.currency, amount: al.amount.amountMinor });
      t.memo = memoPolicy(gateIds(plan.gate));
      posted.push(await this.post(tx, t, [{
        type: 'pay.recovery.allocated', aggregateType: 'PayRecoveryClaim', aggregateId: al.claimId, dedupeKey: `evt:${t.key}`,
        payload: { claimId: al.claimId, providerId: a.providerId, currency: a.currency, amountMinor: al.amount.amountMinor, remainingMinor: al.remainingAfter.amountMinor, completes: al.completes, source: a.mode.kind, policyVersionIds: gateIds(plan.gate) },
      }]));
    }
    return { status: 'POSTED', posted, plan };
  }

  // ------------------------------------------------------------------------------------------------------------------------------------------------
  // Reserves (design 4.3).
  // ------------------------------------------------------------------------------------------------------------------------------------------------

  /** Retain a rolling reserve from a released amount. INACTIVE (nothing retained, the release proceeds untouched) unless `reserve.rolling.*` is validated. */
  async fundReserve(tx: RecoveryLedgerTx, a: { ruleId: string; paymentId: string; providerId: string; country: string; released: Money; now: string }): Promise<{ status: 'POSTED' | 'REPLAY' | 'INACTIVE' | 'NOTHING_TO_RETAIN'; retained: Money; key?: string }> {
    assertSafeRef(a.providerId, 'provider');
    const currency = a.released.currency;
    assertCurrency(currency);
    await tx.lock(a.providerId, currency);
    const req = reserveRequirement(a.released, this.policy, a.country, { now: a.now });
    const reserveKey = reservePostingKey(a.ruleId, a.paymentId);
    if (await tx.find(reserveKey)) return { status: 'REPLAY', retained: req.retain, key: reserveKey };
    if (req.gate.status !== 'ACTIVE') { await this.blocked('APPLY_RESERVE', reserveKey, a.providerId, currency, req.gate, tx); return { status: 'INACTIVE', retained: money(0, currency) }; }
    if (req.retain.amountMinor <= 0) return { status: 'NOTHING_TO_RETAIN', retained: req.retain };
    const t = fundReserveTx({ ruleId: a.ruleId, paymentId: a.paymentId, providerId: a.providerId, currency, amount: req.retain.amountMinor });
    t.memo = memoPolicy(gateIds(req.gate));
    const r = await this.post(tx, t, [{ type: 'pay.recovery.reserve_funded', aggregateType: 'PayProvider', aggregateId: a.providerId, dedupeKey: `evt:${t.key}`, payload: { providerId: a.providerId, currency, amountMinor: req.retain.amountMinor, ruleId: a.ruleId, paymentId: a.paymentId, policyVersionIds: gateIds(req.gate) } }]);
    return { status: r.status, retained: req.retain, key: r.key };
  }

  /** Release ONE reserve lot back to the payable once `reserve.rolling.releaseAfter` has passed (whole lots only). Inactive while the parameter is not validated. */
  async releaseReserveLot(tx: RecoveryLedgerTx, a: { ruleId: string; paymentId: string; providerId: string; country: string; lot: ReserveLot; now: string }): Promise<{ status: 'POSTED' | 'REPLAY' | 'INACTIVE' | 'NOT_DUE'; key?: string }> {
    assertSafeRef(a.providerId, 'provider');
    const currency = a.lot.amount.currency;
    await tx.lock(a.providerId, currency);
    const t = releaseReserveTx({ ruleId: a.ruleId, paymentId: a.paymentId, providerId: a.providerId, currency, amount: a.lot.amount.amountMinor });
    if (await tx.find(t.key)) return { status: 'REPLAY', key: t.key };
    const r = reserveReleasable([a.lot], a.now, currency, this.policy, a.country, { now: a.now });
    if (r.gate.status !== 'ACTIVE') { await this.blocked('APPLY_RESERVE', t.key, a.providerId, currency, r.gate, tx); return { status: 'INACTIVE' }; }
    if (r.releasable.amountMinor !== a.lot.amount.amountMinor) return { status: 'NOT_DUE' };
    t.memo = memoPolicy(gateIds(r.gate));
    const p = await this.post(tx, t, [{ type: 'pay.recovery.reserve_released', aggregateType: 'PayProvider', aggregateId: a.providerId, dedupeKey: `evt:${t.key}`, payload: { providerId: a.providerId, currency, amountMinor: a.lot.amount.amountMinor, ruleId: a.ruleId, paymentId: a.paymentId, policyVersionIds: gateIds(r.gate) } }]);
    return { status: p.status, key: p.key };
  }

  /** Apply reserve money to a receivable. Needs the APPLY_RESERVE gate and a maker-checker approval; never more than the reserve or the debt. */
  async applyReserveToReceivable(tx: RecoveryLedgerTx, a: { claimId: string; providerId: string; country: string; currency: string; amount: number; makerId: string; approvals: readonly Approval[]; requireFreshMfa?: boolean; now: string; n?: number }): Promise<{ status: 'POSTED' | 'REPLAY' | 'INACTIVE' | 'REFUSED'; key?: string; reasons?: string[] }> {
    assertSafeRef(a.providerId, 'provider');
    assertLedgerAmount(a.amount);
    await tx.lock(a.providerId, a.currency);
    const t = recoverFromReserveTx({ claimId: a.claimId, providerId: a.providerId, currency: a.currency, amount: a.amount, n: a.n });
    if (await tx.find(t.key)) return { status: 'REPLAY', key: t.key };
    const gate = reserveRequirement(money(a.amount, a.currency), this.policy, a.country, { now: a.now }).gate;
    if (gate.status !== 'ACTIVE') { await this.blocked('APPLY_RESERVE', t.key, a.providerId, a.currency, gate, tx); return { status: 'INACTIVE' }; }
    const ap = this.approve(a.makerId, money(a.amount, a.currency), a.approvals, ['FINANCE'], a.country, a.requireFreshMfa);
    if (!ap.ok) return { status: 'REFUSED', reasons: ap.violations };
    t.memo = memoPolicy(gateIds(gate));
    const r = await this.post(tx, t, [{ type: 'pay.recovery.reserve_applied', aggregateType: 'PayRecoveryClaim', aggregateId: a.claimId, dedupeKey: `evt:${t.key}`, payload: { claimId: a.claimId, providerId: a.providerId, currency: a.currency, amountMinor: a.amount, policyVersionIds: gateIds(gate) } }]);
    return { status: r.status, key: r.key };
  }

  // ------------------------------------------------------------------------------------------------------------------------------------------------
  // Manual collection, write-off, termination.
  // ------------------------------------------------------------------------------------------------------------------------------------------------

  /** A bank receipt confirmed by reconciliation reduces the receivable. Money in only; `receiptRef` is the reconciled bank reference. */
  async recordCollectionReceipt(tx: RecoveryLedgerTx, a: { claimId: string; providerId: string; currency: string; amount: number; receiptRef: string; n?: number }): Promise<PostRecord> {
    assertSafeRef(a.providerId, 'provider');
    await tx.lock(a.providerId, a.currency);
    const t = collectionReceiptTx(a);
    return this.post(tx, t, [{ type: 'pay.recovery.collection_received', aggregateType: 'PayRecoveryClaim', aggregateId: a.claimId, dedupeKey: `evt:${t.key}`, payload: { claimId: a.claimId, providerId: a.providerId, currency: a.currency, amountMinor: a.amount } }]);
  }

  /** Write off the outstanding amount of an aged claim. Gate WRITE_OFF, the validated minimum age and a maker-checker approval are all required; the whole outstanding is written off (no silent partial). */
  async writeOff(tx: RecoveryLedgerTx, a: { claim: ClaimBalance; providerId: string; country: string; makerId: string; approvals: readonly Approval[]; requireFreshMfa?: boolean; now: string; n?: number }): Promise<{ status: 'POSTED' | 'REPLAY' | 'INACTIVE' | 'REFUSED'; key?: string; reasons?: string[] }> {
    assertSafeRef(a.providerId, 'provider');
    const currency = a.claim.outstanding.currency;
    await tx.lock(a.providerId, currency);
    const key = recoveryPostingKey(a.claim.claimId, 'write-off', a.n ?? 1);
    if (await tx.find(key)) return { status: 'REPLAY', key };
    const d = evaluateWriteOffProposal(a.claim, a.now, this.policy, a.country, { now: a.now });
    if (d.gate.status !== 'ACTIVE') { await this.blocked('WRITE_OFF', key, a.providerId, currency, d.gate, tx); return { status: 'INACTIVE' }; }
    if (!d.allowed) return { status: 'REFUSED', reasons: [d.reason ?? 'NOT_ALLOWED'] };
    const ap = this.approve(a.makerId, a.claim.outstanding, a.approvals, ['FINANCE'], a.country, a.requireFreshMfa);
    if (!ap.ok) return { status: 'REFUSED', reasons: ap.violations };
    const t = writeOffTx({ claimId: a.claim.claimId, providerId: a.providerId, currency, amount: a.claim.outstanding.amountMinor, n: a.n });
    t.memo = memoPolicy(gateIds(d.gate));
    const r = await this.post(tx, t, [{ type: 'pay.recovery.written_off', aggregateType: 'PayRecoveryClaim', aggregateId: a.claim.claimId, dedupeKey: `evt:${t.key}`, payload: { claimId: a.claim.claimId, providerId: a.providerId, currency, amountMinor: a.claim.outstanding.amountMinor, policyVersionIds: gateIds(d.gate) } }]);
    return { status: r.status, key: r.key };
  }

  /**
   * Termination with a negative balance (A-11): the debt persists. Reserve is applied to the receivable only under the validated termination treatment (inactive otherwise) and never beyond the reserve or the debt.
   * Held funds are NOT moved here: converting them is a hold action with its own approvals (`applyHoldAction`, CONVERT_TO_RECOVERY); the plan reports the amount.
   */
  async applyTermination(tx: RecoveryLedgerTx, a: { claimId: string; providerId: string; country: string; currency: string; now: string; makerId: string; approvals: readonly Approval[]; requireFreshMfa?: boolean }): Promise<{ status: 'POSTED' | 'REPLAY' | 'INACTIVE' | 'NOTHING_TO_APPLY' | 'REFUSED'; plan?: TerminationPlan; key?: string; reasons?: string[] }> {
    assertSafeRef(a.providerId, 'provider');
    await tx.lock(a.providerId, a.currency);
    const key = recoveryPostingKey(a.claimId, 'from-reserve', 1);
    if (await tx.find(key)) return { status: 'REPLAY', key };
    const b = await this.balances(tx, a.providerId, a.currency);
    const plan = planTerminationApplication({ receivable: b.receivable, reserve: b.reserve, held: b.held }, this.policy, a.country, { now: a.now });
    if (plan.gate.status !== 'ACTIVE') { await this.blocked('TERMINATION_TREATMENT', key, a.providerId, a.currency, plan.gate, tx); return { status: 'INACTIVE', plan }; }
    if (plan.fromReserve.amountMinor <= 0) return { status: 'NOTHING_TO_APPLY', plan };
    const ap = this.approve(a.makerId, plan.fromReserve, a.approvals, ['FINANCE'], a.country, a.requireFreshMfa);
    if (!ap.ok) return { status: 'REFUSED', plan, reasons: ap.violations };
    const t = recoverFromReserveTx({ claimId: a.claimId, providerId: a.providerId, currency: a.currency, amount: plan.fromReserve.amountMinor });
    t.memo = memoPolicy(gateIds(plan.gate));
    const r = await this.post(tx, t, [{ type: 'pay.recovery.reserve_applied', aggregateType: 'PayRecoveryClaim', aggregateId: a.claimId, dedupeKey: `evt:${t.key}`, payload: { claimId: a.claimId, providerId: a.providerId, currency: a.currency, amountMinor: plan.fromReserve.amountMinor, policyVersionIds: gateIds(plan.gate) } }]);
    return { status: r.status, plan, key: r.key };
  }

  // ------------------------------------------------------------------------------------------------------------------------------------------------
  // Holds (design 4.4, 5.2).
  // ------------------------------------------------------------------------------------------------------------------------------------------------

  /**
   * Place a hold on money already released. Protective placement is always available (no gated value is read except an automated rule's); it needs a valid proposal (reason, human review date, allowed placer and scope)
   * and an activation: a checker who is not the maker (maker-checker with fresh MFA), or the automated rule where the class and the validated policy allow it. The ledger takes only what the payable still covers:
   * the rest is `pending` (the money was already submitted to the PSP) and the caller applies it, with the next sequence number, when the payout returns.
   */
  async placeHold(tx: RecoveryLedgerTx, a: {
    proposal: HoldProposal; country: string; currency: string;
    activation: { kind: 'CHECKER'; approvals: readonly Approval[]; requireFreshMfa?: boolean } | { kind: 'AUTOMATED_RULE' };
    /** Required for a TRANSACTION scope (the sum of the named payments); ignored otherwise. */
    transactionAmount?: Money; n?: number;
  }): Promise<{ status: 'POSTED' | 'REPLAY' | 'NOTHING_TO_HOLD' | 'REFUSED'; requested: Money; placed: Money; pending: Money; key?: string; errors?: string[]; proposal?: HoldProposalDecision }> {
    const p = a.proposal;
    assertSafeRef(p.providerId, 'provider');
    assertCurrency(a.currency);
    const zero = money(0, a.currency);
    const refuse = (errors: string[], proposal?: HoldProposalDecision) => ({ status: 'REFUSED' as const, requested: zero, placed: zero, pending: zero, errors, proposal });
    const decision = evaluateHoldProposal(p, this.policy, a.country, { now: p.now });
    if (!decision.valid) return refuse(decision.errors, decision);
    const scopeCurrency = scopeMoney(p.scope, a.transactionAmount)?.currency;
    if (scopeCurrency !== undefined && scopeCurrency !== a.currency) return refuse(['CURRENCY_MISMATCH'], decision);
    if (decision.activation === 'AUTOMATED_RULE') {
      if (a.activation.kind !== 'AUTOMATED_RULE') return refuse(['AUTOMATED_RULE_REQUIRED'], decision);
    } else {
      if (a.activation.kind !== 'CHECKER') return refuse(['CHECKER_REQUIRED'], decision);
      const ap = this.approve(p.makerId, scopeMoney(p.scope, a.transactionAmount) ?? zero, a.activation.approvals, ['CHECKER'], a.country, a.activation.requireFreshMfa);
      if (!ap.ok) return refuse(ap.violations, decision);
    }
    if (p.scope.kind === 'TRANSACTION' && a.transactionAmount === undefined) return refuse(['TRANSACTION_AMOUNT_REQUIRED'], decision);
    await tx.lock(p.providerId, a.currency);
    const key = holdPostingKey(p.holdId, 'place', a.n ?? 1);
    if (await tx.find(key)) return { status: 'REPLAY', requested: zero, placed: zero, pending: zero, key, proposal: decision };
    const payable = await tx.balance(RA.payable(p.providerId), a.currency);
    const wanted = p.scope.kind === 'PROVIDER_FULL' ? payable : (scopeMoney(p.scope, a.transactionAmount)?.amountMinor ?? 0);
    const placed = Math.min(wanted, payable);
    const pending = wanted - placed;
    const event: RecoveryEvent = {
      type: 'pay.hold.activated', aggregateType: 'PayHold', aggregateId: p.holdId, dedupeKey: `evt:${key}`,
      payload: { holdId: p.holdId, providerId: p.providerId, currency: a.currency, holdClass: p.holdClass, scope: p.scope.kind, placedMinor: placed, pendingMinor: pending },
    };
    if (placed <= 0) { await tx.emit(event); return { status: 'NOTHING_TO_HOLD', requested: money(wanted, a.currency), placed: zero, pending: money(pending, a.currency), proposal: decision }; }
    const t = holdPlaceTx({ holdId: p.holdId, providerId: p.providerId, currency: a.currency, amount: placed, n: a.n });
    t.memo = `class:${p.holdClass}`;
    const r = await this.post(tx, t, [event]);
    return { status: r.status, requested: money(wanted, a.currency), placed: money(placed, a.currency), pending: money(pending, a.currency), key: r.key, proposal: decision };
  }

  /**
   * Release (full or partial), convert to a recovery, or dispose under a recorded order. The U1 `evaluateHoldAction` decides and yields the single ledger effect (PAYOUT_HOLD to PAYABLE, PROVIDER_RECEIVABLE or
   * LEGAL_DISPOSITION): this method posts exactly that effect and nothing else, after checking the ledger really holds the amount. Refused decisions post nothing. Replays are matched by the sequence number
   * `n` BEFORE the decision is re-evaluated (the hold's remainder has changed since).
   */
  async applyHoldAction(tx: RecoveryLedgerTx, a: { hold: HoldView; action: HoldAction; ctx: HoldActionContext; n?: number }): Promise<
    { status: 'POSTED' | 'REPLAY'; key: string; decision?: HoldActionDecision } | { status: 'REFUSED'; decision: HoldActionDecision }> {
    const h = a.hold;
    assertSafeRef(h.providerId, 'provider');
    const currency = h.placed.currency;
    await tx.lock(h.providerId, currency);
    for (const ev of ['release', 'convert', 'dispose']) {
      const k = holdPostingKey(h.holdId, ev, a.n ?? 1);
      if (await tx.find(k)) return { status: 'REPLAY', key: k };
    }
    const decision = evaluateHoldAction(h, a.action, a.ctx, { now: a.ctx.now });
    if (!decision.allowed || !decision.effect) return { status: 'REFUSED', decision };
    const e = decision.effect;
    if (e.amount.currency !== currency) throw new RecoveryLedgerError('CURRENCY_MIXED', 'effect is in another currency');
    const t = holdEffectTx({ holdId: h.holdId, providerId: h.providerId, currency, amount: e.amount.amountMinor, to: e.to, caseRef: e.caseRef, n: a.n });
    const policyIds = gateIds(decision.gate);
    t.memo = [`class:${h.holdClass}`, e.to === 'LEGAL_DISPOSITION' && e.caseRef ? `case:${e.caseRef}` : '', memoPolicy(policyIds)].filter(Boolean).join(' ');
    const type = e.to === 'PAYABLE' ? 'pay.hold.released' : e.to === 'PROVIDER_RECEIVABLE' ? 'pay.hold.converted' : 'pay.hold.disposed';
    const r = await this.post(tx, t, [{ type, aggregateType: 'PayHold', aggregateId: h.holdId, dedupeKey: `evt:${t.key}`, payload: { holdId: h.holdId, providerId: h.providerId, currency, holdClass: h.holdClass, amountMinor: e.amount.amountMinor, to: e.to, policyVersionIds: policyIds } }]);
    return { status: r.status, key: r.key, decision };
  }

  // ------------------------------------------------------------------------------------------------------------------------------------------------
  // The payout side of the race (A-9): the seam U7 wires into `runPayouts`.
  // ------------------------------------------------------------------------------------------------------------------------------------------------

  /**
   * Claim money for a payout under the SAME lock hold placement uses. With `amount: 'ALL_PAYABLE'` it claims whatever is payable and not held at that instant (holds already moved their money out of the payable);
   * an explicit amount above the payable is refused (INSUFFICIENT_PAYABLE) and moves nothing. A claimed payout is submitted: a later hold cannot touch it. The caller owns the key (the payout's own idempotency key).
   */
  async submitPayoutUnderLock(tx: RecoveryLedgerTx, a: { key: string; providerId: string; currency: string; amount: number | 'ALL_PAYABLE'; payoutId?: string }): Promise<{ status: 'POSTED' | 'REPLAY' | 'INSUFFICIENT_PAYABLE' | 'NOTHING_PAYABLE'; claimed: number; payable: number; key: string }> {
    assertSafeRef(a.providerId, 'provider');
    await tx.lock(a.providerId, a.currency);
    const existing = await tx.find(a.key);
    const payable = await tx.balance(RA.payable(a.providerId), a.currency);
    if (existing) return { status: 'REPLAY', claimed: existing.postings.reduce((s, p) => s + p.credit, 0), payable, key: a.key };
    const amount = a.amount === 'ALL_PAYABLE' ? payable : a.amount;
    if (a.amount !== 'ALL_PAYABLE' && amount > payable) return { status: 'INSUFFICIENT_PAYABLE', claimed: 0, payable, key: a.key };
    if (amount <= 0) return { status: 'NOTHING_PAYABLE', claimed: 0, payable, key: a.key };
    const t = payoutSubmitTx({ key: a.key, providerId: a.providerId, currency: a.currency, amount });
    const r = await this.post(tx, t, [{ type: 'pay.payout.submitted', aggregateType: 'PayPayout', aggregateId: a.payoutId ?? a.key, dedupeKey: `evt:${a.key}`, payload: { providerId: a.providerId, currency: a.currency, amountMinor: amount } }]);
    return { status: r.status, claimed: amount, payable: payable - (r.status === 'POSTED' ? amount : 0), key: r.key };
  }

  /** A payout the bank returned goes back to the payable, where holds and offsets apply to it again. */
  async returnPayout(tx: RecoveryLedgerTx, a: { key: string; providerId: string; currency: string; amount: number }): Promise<PostRecord> {
    assertSafeRef(a.providerId, 'provider');
    await tx.lock(a.providerId, a.currency);
    return this.post(tx, payoutReturnTx(a));
  }

  // ------------------------------------------------------------------------------------------------------------------------------------------------
  // Compensation and reads.
  // ------------------------------------------------------------------------------------------------------------------------------------------------

  /**
   * A compensating entry for an earlier recovery, reserve or hold posting (a failed PSP refund, a wrongly placed hold): the same accounts with debit and credit swapped under `reversal:<key>`, refused when the
   * money has since moved (a balance would go negative). A legal disposition and a payout submission are never reversed here. The original is never touched.
   */
  async reverse(tx: RecoveryLedgerTx, a: { originalKey: string; providerId: string; reason: string }): Promise<PostRecord> {
    assertSafeRef(a.providerId, 'provider');
    const orig = await tx.find(a.originalKey);
    if (!orig || orig.providerId === null || orig.currency === null) throw new RecoveryLedgerError('REVERSAL_REFUSED', `no recovery transaction ${a.originalKey}`);
    if (orig.providerId !== a.providerId) throw new RecoveryLedgerError('REVERSAL_REFUSED', 'the transaction belongs to another provider');
    if (!reversibleKind(orig)) throw new RecoveryLedgerError('REVERSAL_REFUSED', `${orig.kind} cannot be reversed here`);
    await tx.lock(orig.providerId, orig.currency);
    const t = reverseTx({ key: orig.key, kind: orig.kind, providerId: orig.providerId, currency: orig.currency, postings: orig.postings }, a.reason);
    return this.post(tx, t, [{ type: 'pay.recovery.reversed', aggregateType: 'PayProvider', aggregateId: orig.providerId, dedupeKey: `evt:${t.key}`, payload: { providerId: orig.providerId, currency: orig.currency, originalKey: orig.key } }]);
  }

  /** The provider's position from the ledger (never a derived cache): available payable, reserve, held, receivable (the negative balance) and in transit. A debt is shown as `negative`, never as a negative payable. */
  async balances(tx: RecoveryLedgerTx, providerId: string, currency: string) {
    assertSafeRef(providerId, 'provider');
    assertCurrency(currency);
    const [payable, reserve, held, receivable, inTransit] = await Promise.all([
      tx.balance(RA.payable(providerId), currency), tx.balance(RA.providerReserve(providerId), currency), tx.balance(RA.payoutHold(providerId), currency),
      tx.balance(RA.providerReceivable(providerId), currency), tx.balance(RA.payoutInTransit(providerId), currency),
    ]);
    const m = (n: number) => money(n, currency);
    return { payable: m(payable), reserve: m(reserve), held: m(held), receivable: m(receivable), inTransit: m(inTransit), position: providerNetPosition(m(payable), m(receivable)) };
  }

  private approve(makerId: string, amount: Money, approvals: readonly Approval[], requiredFunctions: ('FINANCE' | 'CHECKER')[], country: string, requireFreshMfa?: boolean) {
    return evaluateApproval({ makerId, amount, approvals, requiredFunctions, requireFreshMfa: requireFreshMfa ?? true, minApprovers: requiredApproverCount(this.policy, country, amount) });
  }
}

function reversibleKind(t: StoredLedgerTx): boolean {
  if (!(RECOVERY_TX_KINDS as readonly string[]).includes(t.kind)) return false;
  return t.kind !== 'HOLD_LEGAL_DISPOSITION' && t.kind !== 'PAYOUT_SUBMIT' && t.kind !== 'PAYOUT_RETURN';
}

function scopeMoney(scope: HoldScope, transactionAmount: Money | undefined): Money | undefined {
  if (scope.kind === 'PROVIDER_PARTIAL' || scope.kind === 'DISPUTED_AMOUNT') return scope.amount;
  if (scope.kind === 'TRANSACTION') return transactionAmount;
  return undefined;
}
