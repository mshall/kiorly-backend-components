/**
 * Q-715 (AH-C2-P12-19-AUDIT-DEAD / OUTBOX-PURGE / PURGE-ROW-MERGE, founder batch 30 Dec): pure audit durability policy contract.
 * Leaf module: no Prisma, no Nest, no clock or network read at import; no row is deleted, no purge is executed, no statutory period is invented.
 *
 * What it fixes as ONE contract (used by the relay, the day-seal job and the operator tooling in the next Q-715 slice):
 *  - failure classification (retryable / non-retryable / cancelled) with fixed reason codes, never an error message or payload value;
 *  - audit delivery decision: an audit event is NEVER `DEAD`/discarded — retryable failures retry with the same capped exponential backoff + equal
 *    jitter as the outbox retry policy (`retryDelayMs`), and an event is `QUARANTINED` after the attempt cap or on a non-retryable/cancelled failure;
 *    a quarantined event stays outstanding and visible;
 *  - bounded processing (positive integer attempt cap, configurable backoff cap);
 *  - age alert on the oldest outstanding audit event (operational warn/critical thresholds, fail-loud on an unknown/unusable/future oldest);
 *  - day-seal refusal: a complete day can be sealed only when zero events are outstanding; pending, DEAD and quarantined each block it;
 *  - operator recovery plan (DEAD/quarantined need an operator; relay-owned rows need none; an unknown status never gets "none") and an
 *    idempotent replay reset `{ status:'PENDING', attempts:0, quarantined:false, nextAttemptAt }` only for outstanding rows;
 *  - retention/archival policy contract: configurable archival (encrypted, owner-only access, auditable), minimisation (delivery payload kept
 *    separate from the authoritative audit record) and an explicit approval gate; purge is disabled for ARCHIVE_ONLY, for an absent/invalid
 *    policy and under legal hold, and PURGE_APPROVED requires approver + authority reference + approval instant + explicit retentionDays
 *    (no default, no invented statutory period) + explicit `legalHold: false`, and is refused while `approvedAt` is in the future of the
 *    owner clock passed into `auditPurgeAllowed` (fail closed: no usable clock means POLICY_INVALID);
 *  - `separateAuditRecord`: authoritative `{ id, type, createdAt, data }` vs temporary delivery `{ target, attempts, leasedUntil, lastError }`.
 */
import { NonRetryableOutboxError, OutboxCancelledError, retryDelayMs } from '../outbox/outbox-public';

export const AUDIT_DURABILITY_DEFAULTS = { attemptCap: 8, backoffCapMs: 300_000, ageWarnMs: 900_000, ageCriticalMs: 3_600_000 } as const;
export type AuditDurabilityPolicy = typeof AUDIT_DURABILITY_DEFAULTS;

const REASON = /^[A-Z0-9_]{1,64}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const hasText = (v: unknown, max: number): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const nonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const posInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1;
const safeReason = (v: unknown, fallback: string): string => (typeof v === 'string' && REASON.test(v) ? v : fallback);
function canonicalIso(v: unknown): v is string {
  if (typeof v !== 'string' || !ISO_UTC.test(v)) return false;
  const t = Date.parse(v);
  return Number.isFinite(t) && new Date(t).toISOString() === v;
}

// ── failure classification ──────────────────────────────────────────────────────────────────────────────────────────────────────────
export type AuditFailureClass = 'RETRYABLE' | 'NON_RETRYABLE' | 'CANCELLED';
export interface AuditFailureClassification { class: AuditFailureClass; reason: string }

/** Fixed classification: a reason code only, never an error message, payload or subject value. */
export function classifyAuditFailure(err: unknown): AuditFailureClassification {
  try {
    if (err instanceof NonRetryableOutboxError) return { class: 'NON_RETRYABLE', reason: safeReason(err.reason, 'NON_RETRYABLE') };
    if (err instanceof OutboxCancelledError) return { class: 'CANCELLED', reason: safeReason(err.reason, 'CANCELLED') };
    if (err && typeof err === 'object') {
      const e = err as Record<string, unknown>;
      let code: unknown; let status: unknown;
      try { code = e.code; status = e.status ?? e.statusCode; } catch { return { class: 'RETRYABLE', reason: 'UNKNOWN_ERROR' }; }
      if (typeof status === 'number' && Number.isInteger(status)) {
        if (status === 429) return { class: 'RETRYABLE', reason: 'HTTP_429' };
        // IR non-blocking: transient 4xx faults retry instead of quarantining on first failure; a definitive 409 stays non-retryable.
        if (status === 408 || status === 425) return { class: 'RETRYABLE', reason: `HTTP_${status}` };
        if (status === 409 && code === 'REQUEST_IN_FLIGHT') return { class: 'RETRYABLE', reason: 'HTTP_409' };
        if (status >= 400 && status <= 499) return { class: 'NON_RETRYABLE', reason: `HTTP_${status}` };
        if (status >= 500 && status <= 599) return { class: 'RETRYABLE', reason: `HTTP_${status}` };
      }
      if (typeof code === 'string' && /^PORT_[A-Z0-9_]{1,48}$/.test(code)) return { class: 'RETRYABLE', reason: code };
    }
  } catch { return { class: 'RETRYABLE', reason: 'UNKNOWN_ERROR' }; }
  return { class: 'RETRYABLE', reason: 'UNKNOWN_ERROR' };
}

// ── delivery decision (audit events never become DEAD) ─────────────────────────────────────────────────────────────────────────────
export interface AuditDeliveryInput { attempts: number; failure?: unknown; now: Date; attemptCap?: number; backoffCapMs?: number; rng?: () => number }
export type AuditDeliveryAction =
  | { action: 'RETRY'; attempts: number; reason: 'RETRYABLE'; delayMs: number; nextAttemptAt: string }
  | { action: 'QUARANTINE'; attempts: number; reason: string };

/**
 * After a failed audit delivery attempt (`attempts` = attempts already made, >= 1): retry with the outbox's capped exponential backoff and equal
 * jitter, or QUARANTINE (outstanding, operator-visible) at the attempt cap / on a non-retryable or cancelled failure. There is no DEAD action.
 */
export function nextAuditDelivery(input: AuditDeliveryInput): AuditDeliveryAction {
  if (!isPlain(input)) throw new Error('nextAuditDelivery: input is required');
  const attempts = input.attempts;
  const cap = input.attemptCap ?? AUDIT_DURABILITY_DEFAULTS.attemptCap;
  const backoffCap = input.backoffCapMs ?? AUDIT_DURABILITY_DEFAULTS.backoffCapMs;
  const now = input.now;
  if (!posInt(attempts)) throw new Error('nextAuditDelivery: attempts must be a positive integer');
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new Error('nextAuditDelivery: now must be a valid Date');
  if (!posInt(cap)) throw new Error('nextAuditDelivery: attemptCap must be a positive integer');
  if (!posInt(backoffCap)) throw new Error('nextAuditDelivery: backoffCapMs must be a positive integer');
  const c = classifyAuditFailure(input.failure);
  if (c.class !== 'RETRYABLE') return { action: 'QUARANTINE', attempts, reason: c.reason };
  if (attempts >= cap) return { action: 'QUARANTINE', attempts, reason: 'ATTEMPTS_EXHAUSTED' };
  const delayMs = retryDelayMs({ attemptCap: cap, backoffCapMs: backoffCap }, attempts, true, input.rng ?? Math.random);
  return { action: 'RETRY', attempts, reason: 'RETRYABLE', delayMs, nextAttemptAt: new Date(now.getTime() + delayMs).toISOString() };
}

// ── day seal ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
export interface AuditSealState { pending: number; dead?: number; quarantined?: number }
export interface AuditSealDecision { verdict: 'SEAL' | 'REFUSE'; reasons: string[]; outstanding: number }

/**
 * `pending` is every audit event not yet SENT (it already includes DEAD and quarantined rows); `dead` and `quarantined` are informative subsets.
 * SEAL only at zero outstanding. Unusable counts throw (fail closed) rather than sealing.
 */
export function auditDaySealDecision(state: AuditSealState): AuditSealDecision {
  if (!isPlain(state)) throw new Error('auditDaySealDecision: state is required');
  const { pending, dead = 0, quarantined = 0 } = state;
  if (!nonNegInt(pending) || !nonNegInt(dead) || !nonNegInt(quarantined) || dead + quarantined > pending) throw new Error('auditDaySealDecision: unusable audit outstanding state');
  if (pending === 0) return { verdict: 'SEAL', reasons: [], outstanding: 0 };
  const reasons: string[] = [];
  if (pending - dead - quarantined > 0) reasons.push('PENDING_DRAIN');
  if (dead > 0) reasons.push('DEAD_OUTSTANDING');
  if (quarantined > 0) reasons.push('QUARANTINED_OUTSTANDING');
  return { verdict: 'REFUSE', reasons, outstanding: pending };
}

// ── age alert ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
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

// ── operator recovery ───────────────────────────────────────────────────────────────────────────────────────────────────────────────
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

// ── retention / archival policy ──────────────────────────────────────────────────────────────────────────────────────────────────────
export interface AuditArchivalPolicy { target: string; encryption: 'REQUIRED'; accessControl: 'OWNER_ONLY'; auditable: true }
export interface AuditMinimisationPolicy { deliveryPayloadSeparate: true; fields?: string[] }
export interface AuditRetentionPolicy {
  mode: 'ARCHIVE_ONLY' | 'PURGE_APPROVED';
  approvedBy?: string;
  approvedAt?: string;
  authorityRef?: string;
  retentionDays?: number;
  legalHold?: boolean;
  archival: AuditArchivalPolicy;
  minimisation: AuditMinimisationPolicy;
}
export type AuditRetentionValidation = { ok: true; policy: AuditRetentionPolicy } | { ok: false; errors: string[] };

const TOP_KEYS = new Set(['mode', 'approvedBy', 'approvedAt', 'authorityRef', 'retentionDays', 'legalHold', 'archival', 'minimisation']);
const ARCH_KEYS = new Set(['target', 'encryption', 'accessControl', 'auditable']);
const MIN_KEYS = new Set(['deliveryPayloadSeparate', 'fields']);
const FIELD_NAME = /^[A-Za-z0-9_.:-]{1,64}$/;

/** Closed policy validator; errors are fixed strings and never echo an input value. No retention period is defaulted or invented. */
export function validateAuditRetentionPolicy(x: unknown): AuditRetentionValidation {
  if (!isPlain(x)) return { ok: false, errors: ['policy must be a plain object'] };
  const errors: string[] = [];
  try {
    const keys = Object.keys(x);
    if (keys.some((k) => !TOP_KEYS.has(k))) errors.push('unknown policy key');
    const mode = x.mode;
    if (mode !== 'ARCHIVE_ONLY' && mode !== 'PURGE_APPROVED') errors.push('mode must be ARCHIVE_ONLY or PURGE_APPROVED');
    const a = x.archival;
    if (!isPlain(a)) errors.push('archival section is required');
    else {
      if (Object.keys(a).some((k) => !ARCH_KEYS.has(k))) errors.push('unknown archival key');
      if (!hasText(a.target, 200)) errors.push('archival.target must be a non-empty string');
      if (a.encryption !== 'REQUIRED') errors.push('archival.encryption must be REQUIRED');
      if (a.accessControl !== 'OWNER_ONLY') errors.push('archival.accessControl must be OWNER_ONLY');
      if (a.auditable !== true) errors.push('archival.auditable must be true');
    }
    const m = x.minimisation;
    if (!isPlain(m)) errors.push('minimisation section is required');
    else {
      if (Object.keys(m).some((k) => !MIN_KEYS.has(k))) errors.push('unknown minimisation key');
      if (m.deliveryPayloadSeparate !== true) errors.push('minimisation.deliveryPayloadSeparate must be true');
      if (m.fields !== undefined && !(Array.isArray(m.fields) && m.fields.every((f) => typeof f === 'string' && FIELD_NAME.test(f)))) errors.push('minimisation.fields must hold bounded field names');
    }
    if (x.approvedBy !== undefined && !hasText(x.approvedBy, 200)) errors.push('approvedBy must be a non-empty string');
    if (x.approvedAt !== undefined && !canonicalIso(x.approvedAt)) errors.push('approvedAt must be a canonical ISO UTC instant');
    if (x.authorityRef !== undefined && !hasText(x.authorityRef, 200)) errors.push('authorityRef must be a non-empty string');
    if (x.retentionDays !== undefined && !(typeof x.retentionDays === 'number' && Number.isInteger(x.retentionDays) && x.retentionDays >= 1 && x.retentionDays <= 36500)) errors.push('retentionDays must be an integer 1..36500');
    if (x.legalHold !== undefined && typeof x.legalHold !== 'boolean') errors.push('legalHold must be boolean');
    if (mode === 'PURGE_APPROVED') {
      if (x.approvedBy === undefined) errors.push('approvedBy is required for purge');
      if (x.approvedAt === undefined) errors.push('approvedAt is required for purge');
      if (x.authorityRef === undefined) errors.push('authorityRef is required for purge');
      if (x.retentionDays === undefined) errors.push('retentionDays is required for purge');
      if (x.legalHold === undefined) errors.push('legalHold: false is required for purge');
    }
    if (errors.length) return { ok: false, errors };
    const policy: AuditRetentionPolicy = {
      mode: mode as AuditRetentionPolicy['mode'],
      archival: { target: (a as Record<string, unknown>).target as string, encryption: 'REQUIRED', accessControl: 'OWNER_ONLY', auditable: true },
      minimisation: { deliveryPayloadSeparate: true },
    };
    if (x.approvedBy !== undefined) policy.approvedBy = x.approvedBy as string;
    if (x.approvedAt !== undefined) policy.approvedAt = x.approvedAt as string;
    if (x.authorityRef !== undefined) policy.authorityRef = x.authorityRef as string;
    if (x.retentionDays !== undefined) policy.retentionDays = x.retentionDays as number;
    if (x.legalHold !== undefined) policy.legalHold = x.legalHold as boolean;
    const mf = (m as Record<string, unknown>).fields;
    if (mf !== undefined) policy.minimisation.fields = [...(mf as string[])];
    return { ok: true, policy };
  } catch { return { ok: false, errors: ['policy is not readable'] }; }
}

export interface AuditPurgeDecision { allowed: boolean; reason: 'PURGE_APPROVED' | 'ARCHIVE_ONLY' | 'LEGAL_HOLD' | 'NOT_YET_APPROVED' | 'POLICY_INVALID' }

/**
 * Purge is disabled unless an explicit PURGE_APPROVED policy with approver, authority reference, approval instant, retentionDays and
 * `legalHold: false` exists AND the approval instant is not in the future of the owner clock `now`. A missing/invalid clock fails closed.
 */
export function auditPurgeAllowed(policy: unknown, now: Date): AuditPurgeDecision {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) return { allowed: false, reason: 'POLICY_INVALID' };
  const v = validateAuditRetentionPolicy(policy);
  if (!v.ok) return { allowed: false, reason: 'POLICY_INVALID' };
  if (v.policy.mode !== 'PURGE_APPROVED') return { allowed: false, reason: 'ARCHIVE_ONLY' };
  if (v.policy.legalHold === true) return { allowed: false, reason: 'LEGAL_HOLD' };
  const approvedMs = typeof v.policy.approvedAt === 'string' ? Date.parse(v.policy.approvedAt) : Number.NaN;
  if (!Number.isFinite(approvedMs)) return { allowed: false, reason: 'POLICY_INVALID' };
  if (approvedMs > now.getTime()) return { allowed: false, reason: 'NOT_YET_APPROVED' };
  return { allowed: true, reason: 'PURGE_APPROVED' };
}

// ── authoritative record vs temporary delivery metadata ──────────────────────────────────────────────────────────────────────────────
export interface AuditAuthoritativeRecord { id: string; type: string; createdAt: string; data: Record<string, unknown> }
export interface AuditDeliveryMetadata { target: string; attempts: number; leasedUntil: string | null; lastError: string | null }
export interface SeparatedAuditRecord { authoritative: AuditAuthoritativeRecord; delivery: AuditDeliveryMetadata }

/**
 * Splits one outbox row into the authoritative audit record and the temporary delivery metadata; closed keys, fresh objects.
 * `data` is normalised through JSON, the same representation the outbox row persists (undefined members drop, NaN becomes null);
 * a non-JSON payload (BigInt, cycle) fails with a fixed message, never a raw serializer error.
 */
export function separateAuditRecord(input: unknown): SeparatedAuditRecord {
  const bad = (msg: string): Error => new Error(`separateAuditRecord: ${msg}`);
  if (!isPlain(input)) throw bad('record must be a plain object');
  const keys = Object.keys(input);
  if (keys.length !== 5 || !['id', 'type', 'createdAt', 'data', 'delivery'].every((k) => keys.includes(k))) throw bad('record keys are not the closed set');
  const id = input.id, type = input.type, createdAt = input.createdAt, data = input.data, delivery = input.delivery;
  if (!hasText(id, 128)) throw bad('id is invalid');
  if (!hasText(type, 128)) throw bad('type is invalid');
  if (!canonicalIso(createdAt)) throw bad('createdAt must be a canonical ISO UTC instant');
  if (!isPlain(data)) throw bad('data must be a plain object');
  if (!isPlain(delivery)) throw bad('delivery must be a plain object');
  const dk = Object.keys(delivery);
  if (dk.length !== 4 || !['target', 'attempts', 'leasedUntil', 'lastError'].every((k) => dk.includes(k))) throw bad('delivery keys must be target, attempts, leasedUntil and lastError');
  const target = delivery.target, attempts = delivery.attempts, leasedUntil = delivery.leasedUntil, lastError = delivery.lastError;
  if (!hasText(target, 128)) throw bad('delivery.target is invalid');
  if (!nonNegInt(attempts)) throw bad('delivery.attempts must be a non-negative integer');
  if (!(leasedUntil === null || canonicalIso(leasedUntil))) throw bad('delivery.leasedUntil must be null or a canonical ISO UTC instant');
  if (!(lastError === null || (typeof lastError === 'string' && lastError.length > 0 && lastError.length <= 500))) throw bad('delivery.lastError must be null or a bounded string');
  let dataClone: Record<string, unknown>;
  try { dataClone = JSON.parse(JSON.stringify(data)) as Record<string, unknown>; } catch { throw bad('data must be JSON-serialisable'); }
  return {
    authoritative: { id: id as string, type: type as string, createdAt: createdAt as string, data: dataClone },
    delivery: { target: target as string, attempts: attempts as number, leasedUntil: leasedUntil as string | null, lastError: lastError as string | null },
  };
}
