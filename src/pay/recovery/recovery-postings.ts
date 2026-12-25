/**
 * Kiorly Pay U2: the postings of recovery, offsets, reserves and holds (design 4.2 to 4.4). PURE builders: no I/O, no clock, no policy.
 * Every builder returns ONE balanced, single-currency, single-provider transaction keyed with the U1 key functions (`recoveryPostingKey`, `holdPostingKey`, `offsetPostingKey`, `reservePostingKey`),
 * so a replay maps to the same key. Nothing here edits history: a correction is a NEW transaction (`reversal:<key>`, see `reverseTx`).
 *
 * Amounts are integer minor units. Whether an operation is ALLOWED is decided elsewhere (the U1 evaluators and the legal gate, applied by `RecoveryLedgerService`); these builders only say what the entries are.
 */
import { holdPostingKey, offsetPostingKey, recoveryPostingKey, reservePostingKey, type LiabilityBreakdown } from '@kiorly/pay-contract/recovery';
import {
  assertCurrency, assertFlows, assertLedgerAmount, assertSafeRef, EXISTING, PLATFORM_REFUND_ADVANCE, RA, RECOVERY_WRITE_OFF, RecoveryLedgerError, type PostingLine,
} from './recovery-accounts';

export const RECOVERY_TX_KINDS = [
  'RECOVERY_FUND_REFUND', 'RECOVERY_ALLOCATE_BALANCE', 'RECOVERY_OFFSET_PAYOUT', 'RECOVERY_FROM_RESERVE', 'RECOVERY_RECEIPT', 'RECOVERY_WRITE_OFF',
  'RESERVE_FUND', 'RESERVE_RELEASE', 'HOLD_PLACE', 'HOLD_RELEASE', 'HOLD_CONVERT', 'HOLD_LEGAL_DISPOSITION', 'PAYOUT_SUBMIT', 'PAYOUT_RETURN',
] as const;
export type RecoveryTxKind = (typeof RECOVERY_TX_KINDS)[number];

export interface RecoveryTx {
  key: string;
  kind: RecoveryTxKind | `REVERSAL:${RecoveryTxKind}`;
  providerId: string;
  currency: string;
  postings: PostingLine[];
  paymentId?: string;
  memo?: string;
}

const dr = (account: string, n: number): PostingLine => ({ account, debit: n, credit: 0 });
const cr = (account: string, n: number): PostingLine => ({ account, debit: 0, credit: n });

function seal(t: RecoveryTx): RecoveryTx {
  assertSafeRef(t.providerId, 'provider');
  assertCurrency(t.currency);
  for (const p of t.postings) assertLedgerAmount(p.debit > 0 ? p.debit : p.credit, 'posting');
  assertFlows(t.postings);
  return t;
}
const step = (n: number | undefined): number => { const v = n ?? 1; if (!Number.isSafeInteger(v) || v < 1) throw new RecoveryLedgerError('INVALID_AMOUNT', 'sequence must be a positive integer'); return v; };

export interface FundRefundArgs { claimId: string; providerId: string; currency: string; liability: LiabilityBreakdown; paymentId?: string; n?: number }
/**
 * Design 4.2 step 2. The customer refund R is credited to REFUND_PAYABLE; it is debited to PROVIDER_RECEIVABLE (provider base, plus the PSP fee when the provider bears it), PLATFORM_REFUND_ADVANCE (platform base)
 * and MARKETPLACE_FEES (the commission Kiorly gives back). A PSP fee borne by the provider is credited to PSP_FEES (Kiorly recoups the expense it booked at capture); a fee borne by the platform needs no entry.
 * The liability breakdown must be internally consistent: the legs are re-derived and a mismatch is refused.
 */
export function fundRefundTx(a: FundRefundArgs): RecoveryTx {
  const l = a.liability;
  const feeProvider = l.providerAttributed.amountMinor - l.providerBase.amountMinor;
  const feePlatform = l.platformAttributed.amountMinor - l.platformBase.amountMinor - l.commissionReversal.amountMinor;
  const sameCurrency = [l.customerRefund, l.commissionReversal, l.pspFeeLoss, l.providerBase, l.platformBase, l.providerAttributed, l.platformAttributed].every((m) => m.currency === a.currency);
  if (!sameCurrency) throw new RecoveryLedgerError('CURRENCY_MIXED', 'liability breakdown is not in the claim currency');
  const consistent = feeProvider >= 0 && feePlatform >= 0 && feeProvider + feePlatform === l.pspFeeLoss.amountMinor
    && (feeProvider === 0 || feePlatform === 0)
    && l.providerBase.amountMinor + l.platformBase.amountMinor + l.commissionReversal.amountMinor === l.customerRefund.amountMinor;
  if (!consistent) throw new RecoveryLedgerError('UNBALANCED', 'liability breakdown does not add up to the customer refund');
  const lines: PostingLine[] = [];
  if (l.providerAttributed.amountMinor > 0) lines.push(dr(RA.providerReceivable(a.providerId), l.providerAttributed.amountMinor));
  if (l.platformBase.amountMinor > 0) lines.push(dr(PLATFORM_REFUND_ADVANCE, l.platformBase.amountMinor));
  if (l.commissionReversal.amountMinor > 0) lines.push(dr(EXISTING.marketplaceFees, l.commissionReversal.amountMinor));
  lines.push(cr(EXISTING.refundPayable, l.customerRefund.amountMinor));
  if (feeProvider > 0) lines.push(cr(EXISTING.fees, feeProvider));
  return seal({ key: recoveryPostingKey(a.claimId, 'fund', step(a.n)), kind: 'RECOVERY_FUND_REFUND', providerId: a.providerId, currency: a.currency, postings: lines, paymentId: a.paymentId });
}

export interface AllocateArgs { claimId: string; providerId: string; currency: string; amount: number; n?: number }
/** Recovery from the available balance: money the provider is already owed is set against the debt. No cash moves. */
export function allocateFromBalanceTx(a: AllocateArgs): RecoveryTx {
  assertLedgerAmount(a.amount);
  return seal({ key: recoveryPostingKey(a.claimId, 'allocate', step(a.n)), kind: 'RECOVERY_ALLOCATE_BALANCE', providerId: a.providerId, currency: a.currency, postings: [dr(RA.payable(a.providerId), a.amount), cr(RA.providerReceivable(a.providerId), a.amount)] });
}
export interface OffsetArgs { payoutId: string; claimId: string; providerId: string; currency: string; amount: number }
/** Offset inside a payout: the same entry, under the payout's own key, posted in the payout transaction before the payout posting. */
export function offsetPayoutTx(a: OffsetArgs): RecoveryTx {
  assertLedgerAmount(a.amount);
  return seal({ key: offsetPostingKey(a.payoutId, a.claimId), kind: 'RECOVERY_OFFSET_PAYOUT', providerId: a.providerId, currency: a.currency, postings: [dr(RA.payable(a.providerId), a.amount), cr(RA.providerReceivable(a.providerId), a.amount)] });
}
export interface FromReserveArgs { claimId: string; providerId: string; currency: string; amount: number; n?: number }
export function recoverFromReserveTx(a: FromReserveArgs): RecoveryTx {
  assertLedgerAmount(a.amount);
  return seal({ key: recoveryPostingKey(a.claimId, 'from-reserve', step(a.n)), kind: 'RECOVERY_FROM_RESERVE', providerId: a.providerId, currency: a.currency, postings: [dr(RA.providerReserve(a.providerId), a.amount), cr(RA.providerReceivable(a.providerId), a.amount)] });
}
export interface ReserveFundArgs { ruleId: string; paymentId: string; providerId: string; currency: string; amount: number }
/** Reserve funding: provider money retained, still owed to the provider. */
export function fundReserveTx(a: ReserveFundArgs): RecoveryTx {
  assertLedgerAmount(a.amount);
  return seal({ key: reservePostingKey(a.ruleId, a.paymentId), kind: 'RESERVE_FUND', providerId: a.providerId, currency: a.currency, paymentId: a.paymentId, postings: [dr(RA.payable(a.providerId), a.amount), cr(RA.providerReserve(a.providerId), a.amount)] });
}
/** Reserve release (the reverse movement, under its own key): the lot goes back to the payable. */
export function releaseReserveTx(a: ReserveFundArgs): RecoveryTx {
  assertLedgerAmount(a.amount);
  return seal({ key: `${reservePostingKey(a.ruleId, a.paymentId)}:release`, kind: 'RESERVE_RELEASE', providerId: a.providerId, currency: a.currency, paymentId: a.paymentId, postings: [dr(RA.providerReserve(a.providerId), a.amount), cr(RA.payable(a.providerId), a.amount)] });
}
export interface ReceiptArgs { claimId: string; providerId: string; currency: string; amount: number; receiptRef: string; n?: number }
/** Manual collection: a bank receipt confirmed by reconciliation. Money in only: Kiorly never pulls. */
export function collectionReceiptTx(a: ReceiptArgs): RecoveryTx {
  assertLedgerAmount(a.amount);
  assertSafeRef(a.receiptRef, 'receiptRef');
  return seal({ key: recoveryPostingKey(a.claimId, 'receipt', step(a.n)), kind: 'RECOVERY_RECEIPT', providerId: a.providerId, currency: a.currency, memo: `receipt:${a.receiptRef}`, postings: [dr(EXISTING.clearing, a.amount), cr(RA.providerReceivable(a.providerId), a.amount)] });
}
export interface WriteOffArgs { claimId: string; providerId: string; currency: string; amount: number; n?: number }
export function writeOffTx(a: WriteOffArgs): RecoveryTx {
  assertLedgerAmount(a.amount);
  return seal({ key: recoveryPostingKey(a.claimId, 'write-off', step(a.n)), kind: 'RECOVERY_WRITE_OFF', providerId: a.providerId, currency: a.currency, postings: [dr(RECOVERY_WRITE_OFF, a.amount), cr(RA.providerReceivable(a.providerId), a.amount)] });
}

export interface HoldPlaceArgs { holdId: string; providerId: string; currency: string; amount: number; n?: number }
/** Place a hold on money already released: payable to PAYOUT_HOLD. Still owed to the provider. */
export function holdPlaceTx(a: HoldPlaceArgs): RecoveryTx {
  assertLedgerAmount(a.amount);
  return seal({ key: holdPostingKey(a.holdId, 'place', step(a.n)), kind: 'HOLD_PLACE', providerId: a.providerId, currency: a.currency, postings: [dr(RA.payable(a.providerId), a.amount), cr(RA.payoutHold(a.providerId), a.amount)] });
}
export type HoldEffectTo = 'PAYABLE' | 'PROVIDER_RECEIVABLE' | 'LEGAL_DISPOSITION';
export interface HoldEffectArgs { holdId: string; providerId: string; currency: string; amount: number; to: HoldEffectTo; caseRef?: string; n?: number }
/** The three things a hold's money may do: back to the payable (release), to the receivable (convert to recovery), or to a legal disposition (a recorded order, never to Kiorly). */
export function holdEffectTx(a: HoldEffectArgs): RecoveryTx {
  assertLedgerAmount(a.amount);
  if (a.to === 'PAYABLE') return seal({ key: holdPostingKey(a.holdId, 'release', step(a.n)), kind: 'HOLD_RELEASE', providerId: a.providerId, currency: a.currency, postings: [dr(RA.payoutHold(a.providerId), a.amount), cr(RA.payable(a.providerId), a.amount)] });
  if (a.to === 'PROVIDER_RECEIVABLE') return seal({ key: holdPostingKey(a.holdId, 'convert', step(a.n)), kind: 'HOLD_CONVERT', providerId: a.providerId, currency: a.currency, postings: [dr(RA.payoutHold(a.providerId), a.amount), cr(RA.providerReceivable(a.providerId), a.amount)] });
  if (a.to === 'LEGAL_DISPOSITION') {
    if (a.caseRef === undefined) throw new RecoveryLedgerError('INVALID_REF', 'a legal disposition needs a case reference');
    return seal({ key: holdPostingKey(a.holdId, 'dispose', step(a.n)), kind: 'HOLD_LEGAL_DISPOSITION', providerId: a.providerId, currency: a.currency, memo: `case:${a.caseRef}`, postings: [dr(RA.payoutHold(a.providerId), a.amount), cr(RA.legalDisposition(a.caseRef), a.amount)] });
  }
  throw new RecoveryLedgerError('FLOW_FORBIDDEN', 'a hold has no other destination');
}
export interface PayoutSubmitArgs { key: string; providerId: string; currency: string; amount: number }
/** Payout submitted to a rail: payable to the per-provider in-transit account. The caller owns the key (the payout lifecycle's own idempotency key); U7 wires it into `runPayouts`. */
export function payoutSubmitTx(a: PayoutSubmitArgs): RecoveryTx {
  assertLedgerAmount(a.amount);
  return seal({ key: a.key, kind: 'PAYOUT_SUBMIT', providerId: a.providerId, currency: a.currency, postings: [dr(RA.payable(a.providerId), a.amount), cr(RA.payoutInTransit(a.providerId), a.amount)] });
}

/** A payout returned by the bank: in transit back to payable (then subject to holds and offsets again). The caller owns the key. */
export function payoutReturnTx(a: PayoutSubmitArgs): RecoveryTx {
  assertLedgerAmount(a.amount);
  return seal({ key: a.key, kind: 'PAYOUT_RETURN', providerId: a.providerId, currency: a.currency, postings: [dr(RA.payoutInTransit(a.providerId), a.amount), cr(RA.payable(a.providerId), a.amount)] });
}

/** The exact reverse of a stored transaction under `reversal:<key>` (the existing convention of `reverseLedgerTx`). The original is never touched. */
export function reverseTx(orig: { key: string; kind: string; providerId: string; currency: string; postings: readonly PostingLine[] }, reason: string): RecoveryTx {
  return {
    key: `reversal:${orig.key}`, kind: `REVERSAL:${orig.kind}` as RecoveryTx['kind'], providerId: orig.providerId, currency: orig.currency, memo: reason.slice(0, 500),
    postings: orig.postings.map((p) => ({ account: p.account, debit: p.credit, credit: p.debit })),
  };
}
