import { AUDIT_DELIVERY_DEFAULTS } from './outbox-audit-delivery';
import { isValidAuditDrainState, type AuditDrainGateSnapshot } from './audit-chain/audit-chain-drain';

/**
 * Q-715 slice 3 (AH-C2-P12-19-AUDIT-DEAD, founder batch 30 Dec): the age-alert and operator-recovery policy, shared through the outbox kernel leaf.
 *
 * Slice 1 put `ageAlertForAudit` / `auditRecoveryPlan` / `replayAuditRow` in `audit-outbox/audit-durability-policy.ts`; slice 2 moved the delivery
 * decision into `outbox/outbox-audit-delivery.ts` for the same reason: the outbox kernel and the ops read surfaces (`src/ops`) may import the kernel but
 * never `audit-outbox` (which imports `ops` for the owner-only chain admin slice — a runtime cycle). The pure functions and their defaults are MOVED
 * here byte for byte and the audit-outbox policy re-exports them, so the public API of `@kiorly/platform` is unchanged (same names, same behaviour).
 *
 * This file adds the two read models slice 3 wires:
 *  - `auditAgeAlertRead`: the operational age alert of the whole owner chain (or of one local outbox), from a drain snapshot. Fail closed: an absent,
 *    unavailable or unusable snapshot is CRITICAL `DRAIN_UNAVAILABLE`, NEVER OK.
 *  - `auditRecoveryRead`: the operator recovery read — for each outstanding audit row (DEAD/QUARANTINED, or any row the caller passes) the exact
 *    `auditRecoveryPlan` (which actions are allowed, whether an operator is needed, fixed reason codes), ISO timestamps and a summary.
 * Leaf module: no Prisma, no Nest, no clock or network read at import; no row is written or deleted.
 */

const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const hasText = (v: unknown, max: number): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const nonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const posInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1;

// ── defaults (re-exported from audit-outbox/audit-durability-policy.ts; the values are pinned by its unit spec) ─────────────────────────────
export const AUDIT_DURABILITY_DEFAULTS = { ...AUDIT_DELIVERY_DEFAULTS, ageWarnMs: 900_000, ageCriticalMs: 3_600_000 } as const;
export type AuditDurabilityPolicy = typeof AUDIT_DURABILITY_DEFAULTS;

// ── age alert (moved from audit-durability-policy.ts, unchanged) ─────────────────────────────────────────────────────────────────────────
export interface AuditAgeState { pending: number; dead?: number; quarantined?: number; oldest: string | null }
export interface AuditAgeAlert { level: 'OK' | 'WARN' | 'CRITICAL'; oldestAgeMs: number | null; reasons: string[] }

/** Operational age alert for the oldest outstanding audit event; an unknown/unusable/future oldest with pending work is CRITICAL, never OK. */
export function ageAlertForAudit(state: AuditAgeState, now: Date, opts: { warnMs?: number; criticalMs?: number } = {}): AuditAgeAlert {
  if (!isPlain(state)) throw new Error('ageAlertForAudit: state is required');
  const pending = state.pending, dead = state.dead ?? 0, quarantined = state.quarantined ?? 0;
  if (!nonNegInt(pending) || !nonNegInt(dead) || !nonNegInt(quarantined) || dead + quarantined > pending) throw new Error('ageAlertForAudit: unusable audit outstanding state');
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new Error('ageAlertForAudit: now must be a valid Date');
  const warnMs = opts.warnMs ?? AUDIT_DURABILITY_DEFAULTS.ageWarnMs, criticalMs = opts.criticalMs ?? AUDIT_DURABILITY_DEFAULTS.ageCriticalMs;
  if (!posInt(warnMs) || !posInt(criticalMs) || criticalMs < warnMs) throw new Error('ageAlertForAudit: age thresholds are invalid');
  if (pending === 0) return { level: 'OK', oldestAgeMs: null, reasons: [] };
  let ageMs: number | null = null;
  if (typeof state.oldest === 'string') { const t = Date.parse(state.oldest); if (Number.isFinite(t)) ageMs = now.getTime() - t; }
  if (ageMs === null) return { level: 'CRITICAL', oldestAgeMs: null, reasons: ['OLDEST_UNKNOWN'] };
  if (ageMs < 0) return { level: 'CRITICAL', oldestAgeMs: 0, reasons: ['OLDEST_IN_FUTURE'] };
  const reasons: string[] = [];
  let level: 'OK' | 'WARN' | 'CRITICAL' = 'OK';
  if (ageMs >= criticalMs) { level = 'CRITICAL'; reasons.push('OLDEST_AGE_CRITICAL'); } else if (ageMs >= warnMs) { level = 'WARN'; reasons.push('OLDEST_AGE_WARN'); }
  if (dead > 0) { reasons.push('DEAD_OUTSTANDING'); if (level === 'OK') level = 'WARN'; }
  if (quarantined > 0) { reasons.push('QUARANTINED_OUTSTANDING'); if (level === 'OK') level = 'WARN'; }
  return { level, oldestAgeMs: ageMs, reasons };
}

// ── operator recovery (moved from audit-durability-policy.ts, unchanged) ─────────────────────────────────────────────────────────────────
export interface AuditRecoveryRow { status: string; attempts: number; quarantined?: boolean }
export type AuditRecoveryAction = 'REPLAY' | 'QUARANTINE_REVIEW' | 'NONE';
export interface AuditRecoveryPlan { allowed: AuditRecoveryAction[]; requiresOperator: boolean; reasons: string[] }

/** Fail-closed plan: DEAD/quarantined need an operator; relay-owned rows need none; an unknown status gets review only, never "none". */
export function auditRecoveryPlan(row: AuditRecoveryRow): AuditRecoveryPlan {
  if (!isPlain(row)) throw new Error('auditRecoveryPlan: row is required');
  const status = row.status, attempts = row.attempts, quarantined = row.quarantined;
  if (!hasText(status, 32) || !nonNegInt(attempts) || (quarantined !== undefined && typeof quarantined !== 'boolean')) throw new Error('auditRecoveryPlan: row is unusable');
  // IR non-blocking: a contradictory SENT row flagged quarantined is never treated as already-delivered; review only, no REPLAY.
  if (status === 'SENT' && quarantined === true) return { allowed: ['QUARANTINE_REVIEW'], requiresOperator: true, reasons: ['INCONSISTENT_ROW'] };
  const outstanding = quarantined === true || status === 'DEAD' || status === 'QUARANTINED';
  if (outstanding) return { allowed: ['REPLAY', 'QUARANTINE_REVIEW'], requiresOperator: true, reasons: ['OUTSTANDING_EVENT', status === 'DEAD' ? 'DEAD_ROW' : 'QUARANTINED_ROW'] };
  if (status === 'PENDING' || status === 'FAILED' || status === 'PROCESSING') return { allowed: ['NONE'], requiresOperator: false, reasons: ['RELAY_OWNS_RETRY'] };
  if (status === 'SENT') return { allowed: ['NONE'], requiresOperator: false, reasons: ['ALREADY_SENT'] };
  return { allowed: ['QUARANTINE_REVIEW'], requiresOperator: true, reasons: ['UNKNOWN_STATUS'] };
}

export type AuditReplayResult =
  | { ok: true; reset: { status: 'PENDING'; attempts: 0; nextAttemptAt: string; quarantined: false } }
  | { ok: false; reason: 'ROW_NOT_OUTSTANDING' | 'INVALID_NOW' };

/** Idempotent operator replay reset: only DEAD/quarantined rows, back to PENDING with zero attempts and due now. Never mutates its input. */
export function replayAuditRow(row: AuditRecoveryRow, now: Date): AuditReplayResult {
  let plan: AuditRecoveryPlan;
  try { plan = auditRecoveryPlan(row); } catch { return { ok: false, reason: 'ROW_NOT_OUTSTANDING' }; }
  if (!plan.allowed.includes('REPLAY')) return { ok: false, reason: 'ROW_NOT_OUTSTANDING' };
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) return { ok: false, reason: 'INVALID_NOW' };
  return { ok: true, reset: { status: 'PENDING', attempts: 0, nextAttemptAt: now.toISOString(), quarantined: false } };
}

// ── slice 3 read model: age alert from a drain snapshot ──────────────────────────────────────────────────────────────────────────────────
/** Structural shape of the owner drain gate snapshot (`ok: true` state or `ok: false` unavailable producer names). */
export type AuditDrainSnapshotLike = AuditDrainGateSnapshot;

export interface AuditAgeAlertThresholds { warnMs: number; criticalMs: number }
export interface AuditAgeAlertRead {
  level: 'OK' | 'WARN' | 'CRITICAL';
  oldestAgeMs: number | null;
  reasons: string[];
  thresholds: AuditAgeAlertThresholds;
  /** The aggregate drain state the alert was computed from; null whenever the state is unavailable or unusable. */
  drain: { pending: number; dead: number; oldest: string | null } | null;
  /** Producer names the snapshot reported as unavailable (only when the snapshot said so); [] otherwise. */
  unavailableProducers: string[];
  /** canonical UTC instant of the evaluation. */
  checkedAt: string;
}

const validNow = (now: unknown): Date => {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new Error('auditAgeAlertRead: now must be a valid Date');
  return now;
};

const thresholdsOf = (opts: { warnMs?: number; criticalMs?: number } | undefined): AuditAgeAlertThresholds => {
  const warnMs = opts?.warnMs ?? AUDIT_DURABILITY_DEFAULTS.ageWarnMs, criticalMs = opts?.criticalMs ?? AUDIT_DURABILITY_DEFAULTS.ageCriticalMs;
  if (!posInt(warnMs) || !posInt(criticalMs) || criticalMs < warnMs) throw new Error('auditAgeAlertRead: age thresholds are invalid');
  return { warnMs, criticalMs };
};

const producerNames = (unavailable: unknown): string[] => (Array.isArray(unavailable) ? unavailable.filter((n): n is string => typeof n === 'string' && n.trim() !== '' && n.length <= 200).map((n) => n.trim()) : []);

/**
 * Age alert read for a chain drain snapshot. Fail closed: null/undefined, a not-ok snapshot, or an unusable/unknown shape is CRITICAL with
 * `DRAIN_UNAVAILABLE` and `drain: null`; never OK, never a guessed state. A well-formed `{ pending, dead, oldest }` goes straight to
 * `ageAlertForAudit` (same thresholds/reasons as slice 1). Uses only the public snapshot shape; does not mutate the snapshot.
 */
export function auditAgeAlertRead(
  snapshot: AuditDrainSnapshotLike | null | undefined,
  now: Date,
  opts: { warnMs?: number; criticalMs?: number } = {},
): AuditAgeAlertRead {
  validNow(now);
  const thresholds = thresholdsOf(opts);
  const checkedAt = now.toISOString();
  const unavailable = (producers: string[]): AuditAgeAlertRead => ({
    level: 'CRITICAL', oldestAgeMs: null, reasons: ['DRAIN_UNAVAILABLE'], thresholds, drain: null, unavailableProducers: producers, checkedAt,
  });
  if (!isPlain(snapshot)) return unavailable([]);
  if (snapshot.ok === false) return unavailable(producerNames((snapshot as { unavailable?: unknown }).unavailable));
  if (snapshot.ok !== true) return unavailable([]);
  const state = (snapshot as { state?: unknown }).state;
  if (!isValidAuditDrainState(state)) return unavailable([]);
  const alert = ageAlertForAudit({ pending: state.pending, dead: state.dead, oldest: state.oldest }, now, thresholds);
  return { ...alert, thresholds, drain: { pending: state.pending, dead: state.dead, oldest: state.oldest }, unavailableProducers: [], checkedAt };
}

// ── slice 3 read model: operator recovery rows ───────────────────────────────────────────────────────────────────────────────────────────
export const AUDIT_RECOVERY_DEFAULT_TAKE = 100;
export const AUDIT_RECOVERY_MAX_TAKE = 200;

export interface AuditRecoveryItem {
  id: string;
  status: string;
  attempts: number;
  /** true when the row is in status QUARANTINED or was passed a quarantined flag (the flag is never trusted over the plan). */
  quarantined: boolean;
  createdAt: string;
  nextAttemptAt: string | null;
  plan: AuditRecoveryPlan;
}
export interface AuditRecoverySummary { total: number; operatorRequired: number; replayable: number; reviewOnly: number }
export interface AuditRecoveryRead { items: AuditRecoveryItem[]; summary: AuditRecoverySummary }

const isoOf = (v: unknown, field: string, optional: boolean): string | null => {
  if (v === null || v === undefined) { if (optional) return null; throw new Error(`auditRecoveryRead: ${field} is unusable`); }
  const d = v instanceof Date ? v : typeof v === 'string' ? new Date(v) : null;
  if (!d || Number.isNaN(d.getTime())) throw new Error(`auditRecoveryRead: ${field} is unusable`);
  return d.toISOString();
};

/**
 * Operator recovery read: for each row (in the given order) the exact `auditRecoveryPlan` plus ISO timestamps and a summary. Fixed error messages
 * never echo a row value. Any unusable row fails the whole read (never silently skipped, never defaulted to "no action").
 */
export function auditRecoveryRead(rows: unknown): AuditRecoveryRead {
  if (!Array.isArray(rows)) throw new Error('auditRecoveryRead: rows must be an array');
  const items: AuditRecoveryItem[] = rows.map((raw, i) => {
    if (!isPlain(raw)) throw new Error(`auditRecoveryRead: row ${i} is unusable`);
    const id = raw.id, status = raw.status, attempts = raw.attempts, flag = raw.quarantined;
    if (!hasText(id, 128)) throw new Error(`auditRecoveryRead: row ${i} id is unusable`);
    if (!hasText(status, 32)) throw new Error(`auditRecoveryRead: row ${i} status is unusable`);
    if (!nonNegInt(attempts)) throw new Error(`auditRecoveryRead: row ${i} attempts is unusable`);
    if (flag !== undefined && typeof flag !== 'boolean') throw new Error(`auditRecoveryRead: row ${i} quarantined is unusable`);
    const quarantined = flag ?? status === 'QUARANTINED';
    const plan = auditRecoveryPlan({ status, attempts, quarantined });
    return { id, status, attempts, quarantined, createdAt: isoOf(raw.createdAt, `row ${i} createdAt`, false) as string, nextAttemptAt: isoOf(raw.nextAttemptAt, `row ${i} nextAttemptAt`, true), plan };
  });
  const summary: AuditRecoverySummary = { total: items.length, operatorRequired: 0, replayable: 0, reviewOnly: 0 };
  for (const it of items) {
    if (!it.plan.requiresOperator) continue;
    summary.operatorRequired++;
    if (it.plan.allowed.includes('REPLAY')) summary.replayable++;
    else summary.reviewOnly++;
  }
  return { items, summary };
}

/** Strict query bound for the recovery read: absent/empty = 100; otherwise an integer 1..200 (decimal string or number). Anything else is refused. */
export function parseAuditRecoveryTake(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return AUDIT_RECOVERY_DEFAULT_TAKE;
  let n: number;
  if (typeof raw === 'number') n = raw;
  else if (typeof raw === 'string') {
    const t = raw.trim();
    if (!/^[1-9][0-9]{0,2}$/.test(t)) throw new RangeError('audit recovery take must be an integer between 1 and 200');
    n = Number(t);
  } else throw new RangeError('audit recovery take must be an integer between 1 and 200');
  if (!Number.isInteger(n) || n < 1 || n > AUDIT_RECOVERY_MAX_TAKE) throw new RangeError('audit recovery take must be an integer between 1 and 200');
  return n;
}
