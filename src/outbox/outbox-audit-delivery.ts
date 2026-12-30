import { AUDIT_RECORDED_EVENT } from '../common/audit-events';
import { NonRetryableOutboxError, OutboxCancelledError, retryDelayMs } from './outbox-retry-policy';

/**
 * Q-715 slice 2 (AH-C2-P12-19-AUDIT-DEAD, founder batch 30 Dec: options B+C, ruling 20261230T0127Z): the ONE shared audit-delivery decision.
 *
 * Every outbox writer — `OutboxService.deliverClaimed` (lease), `OutboxService.deliverOne` (claim-mode off), `expireExhaustedOutboxLeases` (raw SQL),
 * and both cross-database relay passes in `data-split/cross-db-events.ts` — asks this leaf module what happens to a failed delivery. For the audit
 * event type (`xdb.audit.recorded.v1`, the one literal shared with the audit outbox contract and the owner chain drain gate) the answer is never
 * `DEAD`: a retryable failure retries (`FAILED`) with the capped exponential backoff + equal jitter (`retryDelayMs`), and the attempt cap or a
 * non-retryable/cancelled failure marks the row `QUARANTINED` (outstanding, operator-visible, never re-claimed automatically). Every other event
 * type is passed through from the writer's existing generic rule, byte for byte unchanged.
 *
 * The pure audit policy itself (classification, delivery decision, retry) lives here, so the outbox kernel can use it without importing the
 * audit-outbox layer (which imports the outbox kernel); `audit-outbox/audit-durability-policy.ts` re-exports the same functions, keeping the
 * public API of BC 0.104.0 identical. Leaf module: no Prisma, no Nest, no clock or network read at import.
 */
export const AUDIT_OUTBOX_TYPE = AUDIT_RECORDED_EVENT;
/** True only for the audit outbox event type; anything else (including look-alikes) follows the generic outbox rule. */
export const isAuditOutboxType = (type: unknown): boolean => type === AUDIT_OUTBOX_TYPE;

/** Statuses that are counted and listed together as "dead letters" (quarantined audit rows must never be invisible). */
export const OUTBOX_DEAD_STATUSES = ['DEAD', 'QUARANTINED'] as const;

export const AUDIT_DELIVERY_DEFAULTS = { attemptCap: 8, backoffCapMs: 300_000 } as const;

const REASON = /^[A-Z0-9_]{1,64}$/;
const safeReason = (v: unknown, fallback: string): string => (typeof v === 'string' && REASON.test(v) ? v : fallback);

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

const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const posInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1;

/**
 * After a failed audit delivery attempt (`attempts` = attempts already made, >= 1): retry with the outbox's capped exponential backoff and equal
 * jitter, or QUARANTINE (outstanding, operator-visible) at the attempt cap / on a non-retryable or cancelled failure. There is no DEAD action.
 */
export function nextAuditDelivery(input: AuditDeliveryInput): AuditDeliveryAction {
  if (!isPlain(input)) throw new Error('nextAuditDelivery: input is required');
  const attempts = input.attempts;
  const cap = input.attemptCap ?? AUDIT_DELIVERY_DEFAULTS.attemptCap;
  const backoffCap = input.backoffCapMs ?? AUDIT_DELIVERY_DEFAULTS.backoffCapMs;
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

// ── one decision for every outbox writer ──────────────────────────────────────────────────────────────────────────────────────────────
export type OutboxFailureStatus = 'FAILED' | 'DEAD' | 'QUARANTINED';
export interface OutboxFailureInput {
  type: string;
  /** Attempts already made by this delivery attempt: lease mode = the attempt the claim incremented (>= 1); claim-off = row.attempts + 1. */
  attempts: number;
  failure: unknown;
  now: Date;
  attemptCap: number;
  backoffCapMs: number;
  /** The writer's existing generic (non-audit) outcome, computed exactly as it did before this slice. */
  generic: { dead: boolean; delayMs: number };
  rng?: () => number;
}
export interface OutboxFailureDecision {
  audit: boolean;
  /** The status to persist. Audit rows are only ever FAILED or QUARANTINED; generic rows keep FAILED/DEAD from `generic.dead`. */
  status: OutboxFailureStatus;
  dead: boolean;
  quarantined: boolean;
  /** Milliseconds from `now` for nextAttemptAt (0 for a quarantined row and for generic cancelled rows; generic value otherwise). */
  delayMs: number;
  /** Fixed audit quarantine reason code (never a raw error message); null for retries and generic rows. */
  reason: string | null;
}

/**
 * The single audit-vs-generic failure decision. Audit rows go through `nextAuditDelivery` (never DEAD); every other type returns the writer's
 * existing generic outcome unchanged. Throws on an unusable input (never silently picks a default status).
 */
export function decideOutboxFailure(input: OutboxFailureInput): OutboxFailureDecision {
  if (!isPlain(input)) throw new Error('decideOutboxFailure: input is required');
  if (isAuditOutboxType(input.type)) {
    const action = nextAuditDelivery({ attempts: input.attempts, failure: input.failure, now: input.now, attemptCap: input.attemptCap, backoffCapMs: input.backoffCapMs, rng: input.rng });
    if (action.action === 'QUARANTINE') return { audit: true, status: 'QUARANTINED', dead: false, quarantined: true, delayMs: 0, reason: action.reason };
    return { audit: true, status: 'FAILED', dead: false, quarantined: false, delayMs: action.delayMs, reason: null };
  }
  const generic = input.generic;
  if (!isPlain(generic) || typeof generic.dead !== 'boolean' || typeof generic.delayMs !== 'number' || !Number.isFinite(generic.delayMs) || generic.delayMs < 0) throw new Error('decideOutboxFailure: generic outcome is unusable');
  return { audit: false, status: generic.dead ? 'DEAD' : 'FAILED', dead: generic.dead, quarantined: false, delayMs: generic.delayMs, reason: null };
}
