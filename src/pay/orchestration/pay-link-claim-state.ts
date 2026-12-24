/**
 * AH-C1.e (design section 7.2): the durable claim state machine of a product payment link, OWNER side.
 *
 * "Durable" here means the state is never held in memory or in a new table: it is DERIVED, on every call, from the two rows the owner already commits together with the link (the `PayLinkIssue` and its
 * `PaymentIntent`, whose `sub` is the bound payer). A crash, a restart or a second instance therefore sees the same state, and the only recovery action is an idempotent replay of the SAME key
 * (`createPaymentLink` answers with the existing link, or completes the missing payment, and never issues a second link). This file is pure: no I/O, no clock of its own, no mutation.
 *
 * Fail closed: an intent status this code does not know is `UNKNOWN`, which blocks a new link; it is never read as settled and never as failed.
 */
export type LinkClaimState =
  | 'NONE'               // no link for the key
  | 'LINK_NO_INTENT'     // link committed, payment not (crash between the two inserts); recoverable by replaying the same key
  | 'LINK_UNBOUND'       // link and payment exist, no payer bound (legal only for a link created without a payer)
  | 'LINK_BOUND'         // link and payment exist, payer bound, nothing in flight
  | 'PENDING'            // the payer is paying: the PSP has the payment
  | 'SETTLED' | 'PARTIALLY_REFUNDED' | 'REFUNDED' | 'DISPUTED'
  | 'FAILED' | 'EXPIRED' | 'CANCELLED'
  | 'UNKNOWN';           // owner cannot tell (PSP outcome unknown, or a status this code does not know): block, never guess

export interface LinkFacts { id: string; cancelledAt: Date | null; usedAt?: Date | null; paymentIntentId?: string | null; expiresAt: Date; createdAt: Date }
export interface IntentFacts { id: string; status: string; sub: string | null; pspRef?: string | null; disputeState?: string | null }

const SETTLED_FAMILY = new Set(['CAPTURED', 'SUCCEEDED']);
const PENDING_STATUS = new Set(['PROCESSING', 'AUTHORIZED', 'REQUIRES_ACTION']);
const OPEN_STATUS = new Set(['CREATED', 'REQUIRES_METHOD']);

export function deriveLinkClaimState(link: LinkFacts | null | undefined, intent: IntentFacts | null | undefined, now: Date): LinkClaimState {
  if (!link) return 'NONE';
  if (!intent) return link.cancelledAt ? 'CANCELLED' : 'LINK_NO_INTENT';
  const s = String(intent.status ?? '').toUpperCase();
  if (SETTLED_FAMILY.has(s) || s === 'PARTIALLY_REFUNDED' || s === 'REFUNDED') {
    if (intent.disputeState === 'OPEN' || intent.disputeState === 'LOST') return 'DISPUTED';
    return s === 'REFUNDED' ? 'REFUNDED' : s === 'PARTIALLY_REFUNDED' ? 'PARTIALLY_REFUNDED' : 'SETTLED';
  }
  if (s === 'FAILED') return 'FAILED';
  if (s === 'CANCELED' || s === 'CANCELLED') return 'CANCELLED';
  if (PENDING_STATUS.has(s)) return 'PENDING';
  if (s === 'UNKNOWN') return 'UNKNOWN';
  if (OPEN_STATUS.has(s)) {
    if (link.cancelledAt) return 'CANCELLED';
    if (intent.pspRef) return 'PENDING'; // checkout started at the PSP (same rule as the product-facing state)
    if (link.expiresAt.getTime() < now.getTime()) return 'EXPIRED';
    return intent.sub ? 'LINK_BOUND' : 'LINK_UNBOUND';
  }
  return 'UNKNOWN';
}

/** Allowed moves. A state may also stay as it is (replays and re-reads). Anything else observed is a defect and is reported, never "repaired" silently. */
const NEXT: Record<LinkClaimState, readonly LinkClaimState[]> = {
  NONE: ['LINK_NO_INTENT', 'LINK_BOUND', 'LINK_UNBOUND'],
  LINK_NO_INTENT: ['LINK_BOUND', 'LINK_UNBOUND', 'CANCELLED'],
  LINK_UNBOUND: ['LINK_BOUND', 'PENDING', 'EXPIRED', 'CANCELLED'],
  LINK_BOUND: ['PENDING', 'EXPIRED', 'CANCELLED', 'FAILED'],
  PENDING: ['SETTLED', 'FAILED', 'UNKNOWN', 'CANCELLED', 'LINK_BOUND'],
  UNKNOWN: ['PENDING', 'SETTLED', 'FAILED', 'LINK_BOUND'],
  SETTLED: ['PARTIALLY_REFUNDED', 'REFUNDED', 'DISPUTED'],
  PARTIALLY_REFUNDED: ['REFUNDED', 'DISPUTED'],
  DISPUTED: ['SETTLED', 'REFUNDED', 'PARTIALLY_REFUNDED'],
  REFUNDED: [], FAILED: [], EXPIRED: ['PENDING', 'SETTLED'], CANCELLED: [], // EXPIRED -> SETTLED/PENDING: a late success on an expired link (owner refund-or-hold decides)
};
export const isLegalLinkTransition = (from: LinkClaimState, to: LinkClaimState): boolean => from === to || NEXT[from].includes(to);

/** Final and CONFIRMED by the owner: a new link (next epoch) may be issued. Never `UNKNOWN`, never `LINK_NO_INTENT`, never an open or settled payment. */
export const allowsNewLink = (s: LinkClaimState): boolean => s === 'NONE' || s === 'FAILED' || s === 'EXPIRED' || s === 'CANCELLED' || s === 'REFUNDED';

export type LinkRecovery = 'NONE' | 'REPLAY_SAME_KEY' | 'WAIT' | 'BLOCK_AND_ALERT';
/** What a caller (or the reconciliation job's report) must do for a state. Replay is the ONLY repair, and only with the identical key; money is never mutated here. */
export function recoveryFor(s: LinkClaimState): LinkRecovery {
  switch (s) {
    case 'LINK_NO_INTENT': return 'REPLAY_SAME_KEY';
    case 'PENDING': case 'LINK_BOUND': case 'LINK_UNBOUND': return 'WAIT';
    case 'UNKNOWN': case 'DISPUTED': return 'BLOCK_AND_ALERT';
    default: return 'NONE';
  }
}
