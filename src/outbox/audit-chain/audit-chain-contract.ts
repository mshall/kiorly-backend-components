/**
 * P12-30 owner-chain contract (additive, pure types and constants).
 *
 * `AuditChainCheckpoint` is ONE table with TWO chains (`orgId` is the chain label, not a tenant): `kiorly` covers the whole AuditLog,
 * `comms` only rows whose action starts with `comms.`. After P12-19 both chains run only at the owner (audit kernel): the owner computes
 * the next checkpoint from its own AuditLog and inserts the checkpoint AND its seal audit row in ONE owner transaction. Nothing here
 * accepts a checkpoint value from a producer, deletes a row, or changes the hash algorithm or the seal margin.
 */

import type { AuditDrainGateSnapshot } from './audit-chain-drain';

/** Whole-log chain label (kept identical to the historical `AUDIT_ORG` in ops/audit-integrity.service). */
export const AUDIT_CHAIN_KIORLY = 'kiorly' as const;
/** Communication audit chain label (kept identical to the historical `COMMS_AUDIT_CHAIN` in comms/comms-audit). */
export const AUDIT_CHAIN_COMMS = 'comms' as const;
export type AuditChainId = typeof AUDIT_CHAIN_KIORLY | typeof AUDIT_CHAIN_COMMS;
export const AUDIT_CHAIN_IDS: readonly AuditChainId[] = [AUDIT_CHAIN_KIORLY, AUDIT_CHAIN_COMMS];

/** Default seal margin (same value as the two writers used before P12-30): a row is sealed only when it is at least this old at the cutoff. */
export const AUDIT_SEAL_MARGIN_MS = 60_000;
/** Transaction-scoped advisory-lock namespace per chain: `pg_advisory_xact_lock(hashtextextended('kiorly.audit_chain:' || chain, 0))`. */
export const AUDIT_CHAIN_ADVISORY_PREFIX = 'kiorly.audit_chain:';

/** The additive drain state attached to a held seal / an unsealed-beyond-margin verify. Same shape as AuditDrainState (audit-outbox). */
export interface AuditPendingDrain {
  /** Audit outbox events of type xdb.audit.recorded.v1 not yet SENT across the registered producers. 0 = drain clean. */
  pending: number;
  /** Subset of `pending` whose status is DEAD. */
  dead: number;
  /** Earliest pending/dead audit createdAt (ISO-8601), or null when none is usable (no pending row, or at least one pending row has no readable createdAt). */
  oldest: string | null;
}

export type AuditChainSealInput = {
  chain: AuditChainId;
  /** Admin user id, or `system:comms` for the owner-side hourly comms seal. Never taken from a wire payload. */
  actor: string;
  /** Default AUDIT_SEAL_MARGIN_MS. */
  marginMs?: number;
  /** Clock injection; default () => new Date(). */
  now?: () => Date;
};

/**
 * Shape-compatible with today's AuditSealResultDto (sealed/seq/rows/upTo/chainHash/reason) plus:
 *  - `chain` on every result;
 *  - `reason: 'PENDING_DRAIN'` when a producer still has unresolved audit events and their oldest createdAt cannot bound a safe cutoff;
 *  - `reason: 'DRAIN_UNAVAILABLE'` when a registered producer's drain state cannot be read (error, timeout, malformed answer) or none is registered.
 * PENDING_DRAIN / DRAIN_UNAVAILABLE write NO checkpoint and NO seal row (a seal without its drain gate is not possible).
 */
export type AuditChainSealResult =
  | { sealed: true; seq: number; rows: number; upTo: Date; chainHash: string; chain: AuditChainId }
  | { sealed: false; reason: 'NOTHING_TO_SEAL' | 'CONFLICT'; seq: number; chain: AuditChainId }
  | { sealed: false; reason: 'PENDING_DRAIN'; seq: number; chain: AuditChainId; pendingDrain: AuditPendingDrain }
  | { sealed: false; reason: 'DRAIN_UNAVAILABLE'; seq: number; chain: AuditChainId; unavailableProducers: string[] };

export type AuditChainVerifyInput = {
  chain: AuditChainId;
  /** Clock injection; default () => new Date(). */
  now?: () => Date;
  /** Margin used only to decide whether the unsealed tail is older than the margin; default AUDIT_SEAL_MARGIN_MS. */
  marginMs?: number;
};

/**
 * The @kiorly/engines verifyAudit answer (unchanged fields) plus two additive fields:
 *  - `pendingDrain`: aggregate drain state `{ pending, dead, oldest }`; null only when the drain is clean AND every row up to
 *    `now - marginMs` is sealed. A clean drain with an unsealed tail older than the margin is reported as
 *    `{ pending: 0, dead: 0, oldest: null }` with state `PENDING_DRAIN` (the marker, never a failure);
 *  - `pendingDrainState`: `'PENDING_DRAIN' | 'DRAIN_UNAVAILABLE' | null`. `failures` stays the tampering answer.
 */
export interface AuditChainVerifyResult {
  ok: boolean;
  checkpoints: number;
  sealedRows: number;
  unsealedRows: number;
  failures: Array<{ seq: number; reason: 'HASH_MISMATCH' | 'ROW_COUNT_MISMATCH' | 'CHECKPOINT_CHAIN_BROKEN' | 'SEQ_GAP' }>;
  lastSealedAt: Date | null;
  verifiedAt: string;
  chain: AuditChainId;
  pendingDrain: AuditPendingDrain | null;
  pendingDrainState: 'PENDING_DRAIN' | 'DRAIN_UNAVAILABLE' | null;
  /** Names of the producers whose drain state could not be read; present only with pendingDrainState DRAIN_UNAVAILABLE. */
  drainUnavailableProducers?: string[];
}

/** Owner read op `auditChain.latest({ chain })`: one chain's latest checkpoint, scoped to the chain label. */
export interface AuditChainLatest { orgId: AuditChainId; seq: number; upToAt: Date; rowCount: number }

export interface AuditChainLatestInput { chain: AuditChainId }

/** Narrow owner read surface the legal dashboard `auditSeal` card uses (never reads AuditChainCheckpoint directly). */
export interface AuditChainReader { latest(input: AuditChainLatestInput): Promise<AuditChainLatest | null> }

/** What the two owner-side writers (AuditIntegrityService / CommsAuditChain) and the owner timer need from the owner chain. */
export interface AuditChainOwnerLike extends AuditChainReader {
  seal(input: AuditChainSealInput): Promise<AuditChainSealResult>;
  verify(input: AuditChainVerifyInput): Promise<AuditChainVerifyResult>;
  /**
   * Q-715 slice 3 (additive, optional): the whole-chain drain snapshot (this owner's outbox + every registered producer) for the age-alert read op.
   * Optional so existing owner doubles keep satisfying the interface; `AuditIntegrityService.ageAlert` treats its absence as DRAIN_UNAVAILABLE (fail closed).
   */
  drainSnapshot?(): Promise<AuditDrainGateSnapshot>;
}

/** Typed unavailable error: the owner chain read could not be answered (DB error, or a remote owner timeout/5xx later). Never null / 0 / []. */
export class AuditOwnerUnavailableError extends Error {
  readonly code = 'AUDIT_OWNER_UNAVAILABLE';
  constructor(readonly cause?: unknown) {
    super('audit owner unavailable');
    this.name = 'AuditOwnerUnavailableError';
  }
}

/** Explicit chain id validation: a typo never silently selects the other chain. */
export function assertAuditChainId(chain: unknown): AuditChainId {
  if (chain !== AUDIT_CHAIN_KIORLY && chain !== AUDIT_CHAIN_COMMS) throw new RangeError(`audit chain must be one of ${AUDIT_CHAIN_IDS.join(', ')}`);
  return chain;
}
