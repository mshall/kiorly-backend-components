/**
 * Kiorly Pay U2: the narrow persistence and event ports of the recovery posting layer.
 * A `RecoveryLedgerTx` is bound to ONE database transaction owned by the caller (the payout run, a claim service, a hold service): the posting layer never opens or commits one,
 * so a posting, its audit row and its outbox event commit or roll back together (A-24).
 * Implementations: `PrismaRecoveryTx` (real PostgreSQL, `recovery-ledger.prisma.ts`) and `InMemoryRecoveryLedger` (`recovery-memory.ts`, unit and property tests).
 */
import type { PostingLine } from './recovery-accounts';

export interface StoredLedgerTx {
  key: string;
  kind: string;
  providerId: string | null;
  currency: string | null;
  postings: PostingLine[];
  paymentId?: string | null;
}

export interface NewLedgerTx {
  key: string;
  kind: string;
  providerId: string;
  currency: string;
  postings: PostingLine[];
  paymentId?: string;
  memo?: string;
}

export interface RecoveryLedgerTx {
  /**
   * Serialise every writer of one provider and currency for the rest of this database transaction (PostgreSQL: a transaction-scoped advisory lock). Payout claims and hold placement take the SAME lock,
   * so they cannot interleave (A-9). Must be called before any read that a decision depends on; the posting layer refuses to post without it.
   */
  lock(providerId: string, currency: string): Promise<void>;
  isLocked(providerId: string, currency: string): boolean;
  find(key: string): Promise<StoredLedgerTx | null>;
  insert(t: NewLedgerTx): Promise<void>;
  /** Natural-side balance of one account in one currency: credit minus debit for a credit-normal account, debit minus credit for a debit-normal one. */
  balance(account: string, currency: string): Promise<number>;
  emit(e: RecoveryEvent): Promise<void>;
}

/**
 * Event stubs behind an interface (the catalogue lands in `kiorly-contracts` with U10). Names follow design 8.2; the payload carries ids, amounts, currency, class and state only
 * (no personal or card data). Each event has a dedupe key equal to the posting key, so an event is enqueued exactly once however often a request is replayed.
 */
export const RECOVERY_EVENT_TYPES = [
  'pay.recovery.refund_funded', 'pay.recovery.allocated', 'pay.recovery.reserve_funded', 'pay.recovery.reserve_released', 'pay.recovery.reserve_applied',
  'pay.recovery.collection_received', 'pay.recovery.written_off', 'pay.recovery.reversed',
  'pay.hold.activated', 'pay.hold.released', 'pay.hold.converted', 'pay.hold.disposed',
  'pay.payout.submitted', 'pay.gate.inactive_blocked', 'pay.provider_balance.negative',
] as const;
export type RecoveryEventType = (typeof RECOVERY_EVENT_TYPES)[number];

export interface RecoveryEvent {
  type: RecoveryEventType;
  aggregateType: 'PayRecoveryClaim' | 'PayHold' | 'PayProvider' | 'PayPayout';
  aggregateId: string;
  dedupeKey: string;
  payload: Record<string, string | number | boolean | string[] | null>;
}
