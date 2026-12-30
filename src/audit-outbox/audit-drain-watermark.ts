import { AUDIT_RECORDED_EVENT } from './audit-event.contract';

/**
 * Drain watermark (P12-19 PR B, plan B5). A day of audit history may be sealed (digest) only when every audit event whose row `createdAt` falls
 * on or before the end of that day has reached the owner. An event still waiting in the producer's outbox, or one that failed, or one that is DEAD, blocks the seal.
 *
 * Fail closed on every axis:
 *  - the count is "every audit event that is NOT SENT" (not a list of three statuses), so an unexpected status blocks the seal instead of being ignored;
 *  - DEAD is counted as pending and reported separately (`dead`): a dead audit event is a dropped write that is never silent and never lets a day seal;
 *  - a query failure rejects (never returns 0), and an unusable cut-off throws;
 *  - a row whose payload has no readable `createdAt` is counted as pending too (it can never be proven to be after the cut-off).
 * Whether a DEAD event may ever be dropped or expired is a class F or G decision and is NOT taken here: nothing in this file deletes, retries or marks a row.
 */
export interface AuditDrainState {
  /** Events of type xdb.audit.recorded.v1 not yet SENT with createdAt up to the cut-off (or unreadable). 0 means the day may be sealed. */
  pending: number;
  /** The subset of `pending` whose status is DEAD or QUARANTINED (operator action needed; blocks the seal until replayed). */
  dead: number;
  /** Earliest audit createdAt among the pending events (ISO), null when none. */
  oldest: string | null;
}

export interface AuditDrainClient { $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T> }

// payload is the envelope { sourceDb, targets, data: { v, row: { createdAt } } }. The cast to timestamptz is guarded by a regex so a malformed value cannot raise (it is counted as pending).
const SQL = `
SELECT
  COUNT(*)::int AS "pending",
  COUNT(*) FILTER (WHERE "status" IN ('DEAD', 'QUARANTINED'))::int AS "dead",
  MIN(CASE WHEN ("payload" #>> '{data,row,createdAt}') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z$' THEN ("payload" #>> '{data,row,createdAt}') END) AS "oldest"
FROM "OutboxEvent"
WHERE "type" = $1
  AND "status" <> 'SENT'
  AND (
    ("payload" #>> '{data,row,createdAt}') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z$'
    OR ("payload" #>> '{data,row,createdAt}') IS NULL
    OR ("payload" #>> '{data,row,createdAt}')::timestamptz <= $2::timestamptz
  )`;

export async function auditPendingBefore(client: AuditDrainClient, endOfDayUtc: Date): Promise<AuditDrainState> {
  if (!(endOfDayUtc instanceof Date) || Number.isNaN(endOfDayUtc.getTime())) throw new Error('auditPendingBefore: endOfDayUtc must be a valid Date');
  const rows = await client.$queryRawUnsafe<Array<{ pending: number | bigint | string; dead: number | bigint | string; oldest: string | null }>>(SQL, AUDIT_RECORDED_EVENT, endOfDayUtc.toISOString());
  const r = rows?.[0];
  if (!r) throw new Error('auditPendingBefore: the count query returned no row (refusing to report 0 pending)');
  const pending = Number(r.pending); const dead = Number(r.dead);
  if (!Number.isFinite(pending) || !Number.isFinite(dead) || pending < 0 || dead < 0 || dead > pending) throw new Error('auditPendingBefore: the count query returned an unusable result');
  return { pending, dead, oldest: r.oldest ?? null };
}

/** The seal decision, as one pure function so the digest job and its tests share it. `PENDING_DRAIN` is not tampering: `verify` reports it for an unsealed day. */
export function drainVerdict(state: AuditDrainState): 'SEAL' | 'PENDING_DRAIN' {
  return state.pending === 0 ? 'SEAL' : 'PENDING_DRAIN';
}
