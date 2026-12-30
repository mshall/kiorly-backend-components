import { AUDIT_RECORDED_EVENT } from '../../common/audit-events';
import type { AuditPendingDrain } from './audit-chain-contract';

/**
 * P12-30 drain gate for the owner chain seal (design section 4.4 step 1 and 2, acceptance A5).
 *
 * `auditDrainState` is the UNBOUNDED sibling of `auditPendingBefore` (audit-outbox/audit-drain-watermark.ts): the same predicate
 * (`type = xdb.audit.recorded.v1 AND status <> 'SENT'`, so every unfinished status counts, DEAD included) with no end-of-day bound.
 * Fail closed on every axis:
 *  - a query failure rejects (never 0);
 *  - a result that is not a usable count object throws (`auditDrainState: ... unusable ...`), so the gate reports DRAIN_UNAVAILABLE;
 *  - a pending row whose createdAt is missing or unreadable makes `oldest` null (the earliest value cannot be trusted), so the gate refuses to seal
 *    (PENDING_DRAIN) instead of guessing a cutoff.
 *
 * The gate asks EVERY registered producer. An empty registry, a producer that throws, times out, or returns an unusable state is
 * DRAIN_UNAVAILABLE: no checkpoint is written. `PENDING_DRAIN` is returned only when the state is well formed, pending > 0 and no usable oldest
 * exists; when pending > 0 with a usable oldest the cutoff is clamped strictly below it (`oldest - 1 ms`) by `auditSealCutoff`.
 *
 * `auditDrainState` lives in the `outbox` module (P12-30) and is re-exported from the audit-outbox public facade; the comms-core entry closure
 * may not grow a new top-level module, and a runtime import of audit-outbox from here would be a module cycle.
 */
export interface AuditChainDrainClient { $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T> }

export interface AuditDrainProducer {
  /** Stable producer name used in diagnostics (DRAIN_UNAVAILABLE names). */
  readonly name: string;
  /** Current non-SENT audit-event state of this producer's outbox. Reject = unavailable. */
  state(): Promise<AuditPendingDrain>;
}

export interface AuditDrainGateOptions {
  /** Per-producer timeout in milliseconds (default DEFAULT_DRAIN_TIMEOUT_MS). */
  timeoutMs?: number;
}

export type AuditDrainGateSnapshot =
  | { ok: true; state: AuditPendingDrain }
  | { ok: false; unavailable: string[] };

export const DEFAULT_DRAIN_TIMEOUT_MS = 3_000;

// The regex guarding the timestamptz cast is the same one auditPendingBefore uses, so a malformed value cannot raise and is counted as pending.
// `oldest` is NULL when ANY pending row has a missing/unreadable createdAt: the unbounded drain state has no usable earliest value then.
const UNBOUNDED_SQL = `
SELECT
  COUNT(*)::int AS "pending",
  COUNT(*) FILTER (WHERE "status" IN ('DEAD', 'QUARANTINED'))::int AS "dead",
  CASE
    WHEN COUNT(*) FILTER (WHERE ("payload" #>> '{data,row,createdAt}') IS NULL OR ("payload" #>> '{data,row,createdAt}') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z$') > 0 THEN NULL
    ELSE to_char(MIN(CASE WHEN ("payload" #>> '{data,row,createdAt}') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z$' THEN ("payload" #>> '{data,row,createdAt}')::timestamptz END) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  END AS "oldest"
FROM "OutboxEvent"
WHERE "type" = $1
  AND "status" <> 'SENT'`;

/**
 * Unbounded drain state of ONE outbox: every audit event not yet SENT (PENDING, FAILED, DEAD, QUARANTINED or any other unfinished status; Q-715 slice 2 counts QUARANTINED inside `dead`).
 * Returns `{ pending, dead, oldest }` with `oldest` as canonical ISO-8601 (UTC) or null. Throws on a failed query, a missing row or an unusable result.
 */
export async function auditDrainState(client: AuditChainDrainClient): Promise<AuditPendingDrain> {
  if (!client || typeof client.$queryRawUnsafe !== 'function') throw new Error('auditDrainState: a client with $queryRawUnsafe is required');
  const rows = await client.$queryRawUnsafe<Array<{ pending: number | bigint | string; dead: number | bigint | string; oldest: string | Date | null }>>(UNBOUNDED_SQL, AUDIT_RECORDED_EVENT);
  const r = rows?.[0];
  if (!r) throw new Error('auditDrainState: the count query returned no row (refusing to report 0 pending)');
  const pending = Number(r.pending); const dead = Number(r.dead);
  if (!Number.isInteger(pending) || !Number.isInteger(dead) || pending < 0 || dead < 0 || dead > pending) throw new Error('auditDrainState: the count query returned an unusable result');
  let oldest: string | null = null;
  if (r.oldest !== null && r.oldest !== undefined) {
    const at = r.oldest instanceof Date ? r.oldest : new Date(String(r.oldest));
    if (Number.isNaN(at.getTime())) throw new Error('auditDrainState: the count query returned an unusable oldest value');
    oldest = at.toISOString();
  }
  return { pending, dead, oldest };
}

/** A registered producer whose drain state is read from a database client holding its outbox (the owner composition decides which clients those are). */
export function auditDrainProducer(name: string, client: AuditChainDrainClient): AuditDrainProducer {
  if (typeof name !== 'string' || name.trim() === '') throw new Error('auditDrainProducer: name is required');
  if (!client || typeof client.$queryRawUnsafe !== 'function') throw new Error('auditDrainProducer: a client with $queryRawUnsafe is required');
  return { name, state: () => auditDrainState(client) };
}

/** A well-formed state: non-negative integer counts, dead <= pending, oldest null or a parseable date string. Anything else is an unusable answer. */
export function isValidAuditDrainState(s: unknown): s is AuditPendingDrain {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return false;
  const x = s as Record<string, unknown>;
  const { pending, dead, oldest } = x;
  if (typeof pending !== 'number' || !Number.isInteger(pending) || pending < 0) return false;
  if (typeof dead !== 'number' || !Number.isInteger(dead) || dead < 0 || dead > pending) return false;
  if (oldest !== null && (typeof oldest !== 'string' || oldest.trim() === '' || Number.isNaN(Date.parse(oldest)))) return false;
  return true;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms); timer.unref?.(); });
  return Promise.race([p, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

/**
 * The owner-side registry of audit producer drains. Fail closed: no registered producer = DRAIN_UNAVAILABLE.
 * Every producer is asked concurrently with its own timeout; a throw, rejection, timeout or unusable answer makes the whole snapshot unavailable.
 * The aggregate state is the sum of pending/dead counts and the earliest usable oldest. A pending producer with oldest null makes the aggregate oldest null
 * (so the cutoff cannot be bounded and the seal holds as PENDING_DRAIN).
 */
export class AuditDrainGate {
  private readonly timeoutMs: number;
  constructor(private readonly producers: readonly AuditDrainProducer[], opts: AuditDrainGateOptions = {}) {
    const t = opts.timeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
    if (!Number.isFinite(t) || t <= 0) throw new RangeError('AuditDrainGate: timeoutMs must be a positive number');
    this.timeoutMs = t;
  }

  async snapshot(): Promise<AuditDrainGateSnapshot> {
    if (!Array.isArray(this.producers) || this.producers.length === 0) return { ok: false, unavailable: ['<no audit producer registered>'] };
    const results = await Promise.all(this.producers.map(async (p): Promise<{ ok: true; state: AuditPendingDrain } | { ok: false; name: string }> => {
      const name = typeof p?.name === 'string' && p.name.trim() !== '' ? p.name : '<unnamed>';
      try {
        if (!p || typeof p.state !== 'function') return { ok: false, name };
        const s: unknown = await withTimeout(Promise.resolve().then(() => p.state()), this.timeoutMs);
        if (!isValidAuditDrainState(s)) return { ok: false, name };
        return { ok: true, state: { pending: s.pending, dead: s.dead, oldest: s.oldest === null ? null : new Date(s.oldest).toISOString() } };
      } catch { return { ok: false, name }; }
    }));
    const unavailable = results.filter((r) => !r.ok).map((r) => (r as { name: string }).name);
    if (unavailable.length) return { ok: false, unavailable };
    const states = results.map((r) => (r as { ok: true; state: AuditPendingDrain }).state);
    let pending = 0; let dead = 0; let oldestMs: number | null = null; let oldestUnusable = false;
    for (const s of states) {
      pending += s.pending; dead += s.dead;
      if (s.pending > 0) {
        if (s.oldest === null) oldestUnusable = true;
        else { const ms = Date.parse(s.oldest); oldestMs = oldestMs === null ? ms : Math.min(oldestMs, ms); }
      }
    }
    return { ok: true, state: { pending, dead, oldest: pending === 0 || oldestUnusable || oldestMs === null ? null : new Date(oldestMs).toISOString() } };
  }
}

export type AuditSealCutoffDecision = { ok: true; cutoff: Date } | { ok: false; reason: 'PENDING_DRAIN'; pendingDrain: AuditPendingDrain };

/**
 * The seal cutoff (design section 4.4 step 2): `cutoff = min(now - marginMs, oldest pending/dead createdAt - 1 ms)`.
 * Strictly before the oldest unresolved audit event: the engine seals rows with `at <= cutoff` and two rows may share a millisecond, so
 * `- 1 ms` guarantees the checkpoint cursor is before every not-yet-applied row in (createdAt, id) order.
 * Well-formed pending state with no usable oldest = PENDING_DRAIN (no checkpoint). A clean drain seals up to `now - marginMs`.
 */
export function auditSealCutoff(now: Date, marginMs: number, state: AuditPendingDrain): AuditSealCutoffDecision {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new RangeError('auditSealCutoff: now must be a valid Date');
  if (typeof marginMs !== 'number' || !Number.isFinite(marginMs) || marginMs < 0) throw new RangeError('auditSealCutoff: marginMs must be >= 0');
  if (!isValidAuditDrainState(state)) throw new RangeError('auditSealCutoff: drain state is not usable');
  const byMargin = now.getTime() - marginMs;
  if (state.pending === 0) return { ok: true, cutoff: new Date(byMargin) };
  if (state.oldest === null) return { ok: false, reason: 'PENDING_DRAIN', pendingDrain: { pending: state.pending, dead: state.dead, oldest: null } };
  const oldestMs = Date.parse(state.oldest);
  if (Number.isNaN(oldestMs)) return { ok: false, reason: 'PENDING_DRAIN', pendingDrain: { pending: state.pending, dead: state.dead, oldest: null } };
  return { ok: true, cutoff: new Date(Math.min(byMargin, oldestMs - 1)) };
}
