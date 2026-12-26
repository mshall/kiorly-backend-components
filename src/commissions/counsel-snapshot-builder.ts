import { MAX_SNAPSHOT_ROWS, SNAPSHOT_STATUSES, parseCounselSnapshot, type CounselSnapshot, type CounselSnapshotRow } from './counsel-record-source';

/**
 * AH-C2 P12-22 PR-2b: the PUBLISHER side of the counsel snapshot, written once next to the parser (`parseCounselSnapshot`) so the allow-list cannot drift between the Marketplace
 * publisher and the owner reader. Pure: no clock, no I/O, no logging, no database. The caller (Marketplace PR-3, inside the write transaction) passes the rows of ONE kind and ONE
 * market read from `GrowthConfigVersion`, the publisher time `asOf`, and publishes the result through `ReplicaService.publishChange`.
 *
 * Value-blind (class F): the builder never sets, defaults, words or reorders-by-meaning a counsel value or a disclosure text. `record` is carried through unchanged; the only things it decides
 * are WHICH rows go out (statuses of the parser list, `effectiveTo` null or after `asOf`), their ORDER (newest `effectiveFrom` first, nulls last, ties the higher version) and the cap.
 *
 * Allow-list by construction: each row is rebuilt from the five allowed keys only, so `createdBy`, `approvedBy`, `reason`, `ticket`, history, checksums, audit data and any column added to the
 * source table later can never reach the wire. A `record` that itself carries one of those names at its top level is refused (defence in depth; neither record kind has such a field).
 *
 * Fails LOUD, never truncates and never repairs: any deviation throws `CounselSnapshotBuildError`, so the publisher's transaction rolls back and the owner is never silently ahead of or behind
 * a committed approval. Guarantee (property-tested): every snapshot this returns passes `parseCounselSnapshot(JSON.parse(JSON.stringify(snapshot)), market)`.
 */

/** Names that must never travel in a snapshot, even inside `record` at its top level (design P12-22 section 3.1: excluded fields). */
export const COUNSEL_SNAPSHOT_FORBIDDEN_RECORD_KEYS: readonly string[] = ['createdBy', 'approvedBy', 'reason', 'ticket', 'history', 'checksum', 'audit'];

export type CounselSnapshotBuildCause = 'BAD_INPUT' | 'BAD_MARKET' | 'BAD_AS_OF' | 'BAD_ROW' | 'DUPLICATE_VERSION' | 'FORBIDDEN_RECORD_KEY' | 'TOO_MANY_ROWS';

export class CounselSnapshotBuildError extends Error {
  constructor(readonly cause: CounselSnapshotBuildCause, detail?: string) {
    super(`counsel snapshot refused: ${cause}${detail ? ` (${detail})` : ''}`);
    this.name = 'CounselSnapshotBuildError';
  }
}

/** One source row as the publisher reads it. Extra properties of the real table row (createdBy, approvedBy, reason, ticket, ...) are allowed on input and are never copied. */
export interface CounselSourceRow { version: number; status: string; effectiveFrom: Date | null; effectiveTo: Date | null; record: unknown }
export interface CounselSnapshotInput { market: string; asOf: Date; rows: readonly CounselSourceRow[] }

const validDate = (v: unknown): v is Date => v instanceof Date && !Number.isNaN(v.getTime());
const dateOrNull = (v: unknown): Date | null => {
  if (v === null) return null;
  if (!validDate(v)) throw new CounselSnapshotBuildError('BAD_ROW', 'date must be a valid Date or null');
  return v;
};

export function buildCounselSnapshot(input: CounselSnapshotInput): CounselSnapshot {
  if (!input || !Array.isArray(input.rows)) throw new CounselSnapshotBuildError('BAD_INPUT', 'rows must be an array');
  if (typeof input.market !== 'string' || input.market.length === 0) throw new CounselSnapshotBuildError('BAD_MARKET');
  if (!validDate(input.asOf)) throw new CounselSnapshotBuildError('BAD_AS_OF');
  const asOfMs = input.asOf.getTime();

  const kept: { version: number; status: string; from: Date | null; to: Date | null; record: unknown }[] = [];
  const seen = new Set<number>();
  for (const r of input.rows) {
    if (!r || typeof r !== 'object') throw new CounselSnapshotBuildError('BAD_ROW', 'row must be an object');
    // rows that are never published are dropped before any strict check, exactly as the publisher's where-clause would not have selected them
    if (typeof r.status !== 'string' || !SNAPSHOT_STATUSES.includes(r.status)) continue;
    if (typeof r.version !== 'number' || !Number.isInteger(r.version)) throw new CounselSnapshotBuildError('BAD_ROW', 'version must be an integer');
    const from = dateOrNull(r.effectiveFrom);
    const to = dateOrNull(r.effectiveTo);
    if (to && to.getTime() <= asOfMs) continue; // ended at or before the publish time: not in the snapshot (design 3.1)
    if (r.record === undefined) throw new CounselSnapshotBuildError('BAD_ROW', 'record is required');
    if (r.record && typeof r.record === 'object' && !Array.isArray(r.record)) {
      const bad = COUNSEL_SNAPSHOT_FORBIDDEN_RECORD_KEYS.find((k) => Object.prototype.hasOwnProperty.call(r.record, k));
      if (bad) throw new CounselSnapshotBuildError('FORBIDDEN_RECORD_KEY', bad);
    }
    if (seen.has(r.version)) throw new CounselSnapshotBuildError('DUPLICATE_VERSION', String(r.version));
    seen.add(r.version);
    kept.push({ version: r.version, status: r.status, from, to, record: r.record });
  }
  if (kept.length > MAX_SNAPSHOT_ROWS) throw new CounselSnapshotBuildError('TOO_MANY_ROWS', `${kept.length} > ${MAX_SNAPSHOT_ROWS}`);

  // newest effectiveFrom first, nulls last, ties: the higher version
  kept.sort((a, b) => {
    const fa = a.from ? a.from.getTime() : -Infinity;
    const fb = b.from ? b.from.getTime() : -Infinity;
    return fa === fb ? b.version - a.version : fb > fa ? 1 : -1;
  });

  const rows: CounselSnapshotRow[] = kept.map((k) => ({ version: k.version, status: k.status, effectiveFrom: k.from ? k.from.toISOString() : null, effectiveTo: k.to ? k.to.toISOString() : null, record: k.record }));
  const snapshot: CounselSnapshot = { market: input.market, asOf: input.asOf.toISOString(), rows };
  // belt and braces: the output must pass the owner's own strict parse (catches dates `toISOString` writes outside plain ISO-8601, such as years above 9999); never publish what the owner would refuse
  const check = parseCounselSnapshot(snapshot, input.market);
  if (!check.ok) throw new CounselSnapshotBuildError('BAD_ROW', `self-check ${check.cause}`);
  return snapshot;
}
