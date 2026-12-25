/**
 * Accounting Period Engine, unit U9: the Pay and Marketplace adapter (D-FIN-PERIOD-CLOSE-1, design section 15). Shared vocabulary and ports.
 *
 * The rules are pure and live in `@kiorly/engines` 1.1.0 (`accountingPeriod`). This adapter owns what the engine never does: storage (the `PayPeriodStore` port),
 * the per-ledger lock plus `expectedVersion`, the hash-chained audit row for every decision (transition AND refusal), the facts the rules need (computed from the
 * Pay ledger through the `PayLedgerReader` port) and the guard that Pay writers call. It never edits `pay-ledger.ts`, `pay-reconcile.service.ts`, `src/pay/recovery`
 * or `src/pay/holds`: it reads the ledger, it never posts into it.
 *
 * Scope boundary (design rule 5): these periods are PROVIDER statement periods over the Kiorly Pay ledger of ONE provider (payout statements). Kiorly corporate accounting
 * and regulated payment balances are outside it. Money is integer minor units only; currencies never mix.
 */
import type { accountingPeriod as ap } from '@kiorly/engines';

export type PeriodKind = ap.PeriodKind;
export type PeriodState = ap.PeriodState;
export type PeriodRole = ap.PeriodRole;
export type PeriodEvent = ap.PeriodEvent;
export type ReadinessCheckId = ap.ReadinessCheckId;

/** The guard mode a tenant runs in. The host resolves it (contracts `resolveAccountingGuardMode`: engine flag + enforce flag + explicit tenant ENFORCE); SHADOW is the default. */
export type GuardMode = 'ENFORCE' | 'SHADOW' | 'OFF';

/** One provider statement ledger. `ledgerId` is the legal-entity ledger the periods belong to; `providerId` selects the Pay ledger rows (`LedgerTx.clinicId`). */
export interface LedgerRef { tenantId: string; ledgerId: string; providerId: string }

export interface StoredPeriod {
  id: string; tenantId: string; ledgerId: string; kind: PeriodKind; label: string;
  localStart: string; localEnd: string; startsAtMs: number; endsAtMs: number; timeZone: string; calendarVersion: number | null; parentPeriodId: string | null;
  state: PeriodState; version: number; reopenCount: number; priorLockedState: 'HARD_CLOSED' | 'RECLOSED' | null; lockedAtMs: number | null; preparerId: string | null; createdAtMs: number;
}

export interface AuditRow {
  id: string; tenantId: string; ledgerId: string; periodId: string | null; seq: number;
  kind: 'TRANSITION' | 'REFUSAL' | 'GUARD_SHADOW' | 'GUARD_REFUSAL' | 'PERIOD_CREATED' | 'EXCEPTION' | 'REOPEN';
  event: string | null; fromState: PeriodState | null; toState: PeriodState | null; code: string | null; actorId: string; actorRole: PeriodRole | null; reason: string | null;
  idempotencyKey: string | null; fingerprint: string | null; version: number | null; meta: Record<string, unknown>; atMs: number; hashPrev: string; hash: string;
}

export interface CloseRun { id: string; periodId: string; ledgerId: string; inputFingerprint: string; checks: unknown; totalsByCurrency: Record<string, { count: number; valueMinor: number }>; canFinalise: boolean; preparedBy: string; preparedAtMs: number }
export interface ClosedFigures { periodId: string; closeVersion: number; fingerprint: string; figures: ClosedFiguresPayload; atMs: number }
export interface ExceptionRow { id: string; closeRunId: string; periodId: string; check: ReadinessCheckId; currency: string; amountMinor: number; justification: string; acceptedBy: string; acceptedRole: PeriodRole; expiresAtMs: number }
export interface ReopenRow {
  id: string; tenantId: string; ledgerId: string; periodId: string; periodKind: PeriodKind; requesterId: string; reasonCode: string; reasonText: string;
  scope: ap.ReopenScope; windowStartMs: number; windowEndMs: number; status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'WITHDRAWN' | 'EXPIRED' | 'COMPLETED'; approvals: string[]; requiredApprovers: 1 | 2; priorLockedState: 'HARD_CLOSED' | 'RECLOSED'; createdAtMs: number; approvedAtMs: number | null;
}

/** The per-account, per-currency totals of one provider ledger inside a half-open instant window, plus the integrity signals the readiness checks need. */
export interface LedgerWindow {
  accounts: Array<{ account: string; currency: string; debitMinor: number; creditMinor: number; entryCount: number }>;
  txCount: number; maxTxId: string | null;
  unbalancedTx: Array<{ txId: string; currency: string; differenceMinor: number }>; // a balanced-per-currency tx has difference 0: anything else is a bypass signal
  mixedCurrencyTx: string[]; // a tx with entries in more than one currency
  lateTx: Array<{ txId: string; currency: string; valueMinor: number }>; // tx dated in the window but recorded after the period was locked (BACKDATED_POSTING)
}
export interface ClosedFiguresPayload { accounts: LedgerWindow['accounts']; txCount: number; maxTxId: string | null }

export interface PayLedgerReader {
  /** Totals of the provider's ledger entries whose transaction time is in [startsAtMs, endsAtMs). `lockedAtMs` (nullable) marks the period lock so later-recorded rows can be named. */
  window(ref: LedgerRef, startsAtMs: number, endsAtMs: number, lockedAtMs: number | null): Promise<LedgerWindow>;
}
export interface SettlementFacts {
  /** PSP daily reconciliation discrepancies recorded for the window, by kind. A kind that is not a settlement drift never appears here. */
  driftByCurrency: Array<{ currency: string; count: number; valueMinor: number }>;
  unmatchedPaymentsByCurrency: Array<{ currency: string; count: number; valueMinor: number }>;
  unresolvedRefundsByCurrency: Array<{ currency: string; count: number; valueMinor: number }>;
  pendingAdjustmentsByCurrency: Array<{ currency: string; count: number; valueMinor: number }>; // recovery and hold claims awaiting a decision (read-only, owned by W500/W479)
  /** False when the reconciliation source could not be read for the whole window: the check is then NOT reported and the close stays blocked. */
  complete: boolean;
}
export interface SettlementReader { facts(ref: LedgerRef, startsAtMs: number, endsAtMs: number): Promise<SettlementFacts> }

/**
 * One locked unit of work on one ledger. The store opens a database transaction and takes `pg_advisory_xact_lock(hash('period:<ledgerId>'))` before calling `fn`; every read
 * inside `fn` therefore sees the state after any concurrent writer that held the lock first. A throw rolls the whole unit back.
 */
export interface PeriodTx {
  getPeriod(id: string): Promise<StoredPeriod | null>;
  listPeriods(ledgerId: string, kind?: PeriodKind): Promise<StoredPeriod[]>;
  insertPeriod(p: StoredPeriod): Promise<void>;
  /** Compare-and-set on `expectedVersion`: returns false when the stored version differs (the caller refuses with VERSION_CONFLICT). */
  updatePeriod(p: StoredPeriod, expectedVersion: number): Promise<boolean>;
  lastAudit(ledgerId: string): Promise<AuditRow | null>;
  appendAudit(row: AuditRow): Promise<void>;
  findAuditByKey(periodId: string, idempotencyKey: string): Promise<AuditRow | null>;
  saveCloseRun(r: CloseRun): Promise<void>;
  latestCloseRun(periodId: string): Promise<CloseRun | null>;
  saveException(e: ExceptionRow): Promise<void>;
  listExceptions(closeRunId: string): Promise<ExceptionRow[]>;
  saveClosedFigures(f: ClosedFigures): Promise<void>;
  getClosedFigures(periodId: string): Promise<ClosedFigures | null>;
  insertReopen(r: ReopenRow): Promise<void>;
  getReopen(id: string): Promise<ReopenRow | null>;
  updateReopen(r: ReopenRow): Promise<void>;
  activeReopenFor(periodId: string): Promise<ReopenRow | null>;
}
export interface PayPeriodStore {
  /** `join`: the caller's open transaction handle (store specific). With it the lock is taken INSIDE that transaction and held until the caller commits; without it the store opens and commits its own. */
  withLedgerLock<T>(tenantId: string, ledgerId: string, fn: (tx: PeriodTx) => Promise<T>, join?: unknown): Promise<T>;
  readAudit(ledgerId: string): Promise<AuditRow[]>;
}

export interface Clock { nowMs(): number }
export interface IdSource { next(prefix: string): string }

/** A refusal is a value, never a throw: it carries the engine's code so the caller (and the audit row) names the exact rule. */
export type Refusal = { ok: false; code: string; detail?: Record<string, unknown> };
export type Ok<T> = { ok: true; value: T };
export type Result<T> = Ok<T> | Refusal;
export const ok = <T>(value: T): Ok<T> => ({ ok: true, value });
export const refuse = (code: string, detail?: Record<string, unknown>): Refusal => ({ ok: false, code, ...(detail ? { detail } : {}) });

/** Event names of contracts 2.24.0 (group `accounting-period`). Pinned by a unit test so a rename in contracts cannot drift silently. */
export const PERIOD_EVENT_TYPES = {
  stateChanged: 'accounting.period.state_changed.v1',
  closeRequested: 'accounting.period.close_requested.v1',
  closeApproved: 'accounting.period.close_approved.v1',
  reopenRequested: 'accounting.period.reopen_requested.v1',
  reopenApproved: 'accounting.period.reopen_approved.v1',
  adjustmentPosted: 'accounting.adjustment.posted.v1',
  readinessEvaluated: 'accounting.period.readiness_evaluated.v1',
  guardDecisionAudited: 'accounting.guard.decision_audited.v1',
} as const;
/** Envelope: ids, state, version, fingerprint, per-currency integer totals and the actor ROLE only. No patient data, no entry detail, no actor name. */
export interface PeriodEventEnvelope {
  eventId: string; type: (typeof PERIOD_EVENT_TYPES)[keyof typeof PERIOD_EVENT_TYPES]; tenantId: string; ledgerId: string; periodId: string | null; kind: PeriodKind | null;
  state: PeriodState | null; version: number | null; fingerprint: string | null; totalsByCurrency: Record<string, { debitMinor: number; creditMinor: number }>; actorRole: PeriodRole | null; atMs: number;
  /** Guard decisions are aggregate counters only. */
  guard?: { mode: GuardMode; decision: 'ALLOW' | 'WOULD_REFUSE' | 'REFUSE'; code: string | null; site: string; count: 1 };
}
/** Delivered AFTER the unit of work committed (a rolled-back unit emits nothing). The host wires it to the outbox with `eventId` as the dedupe key. */
export interface PeriodEventSink { emit(e: PeriodEventEnvelope): void | Promise<void> }
