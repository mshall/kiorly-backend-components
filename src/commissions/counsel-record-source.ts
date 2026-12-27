import { COUNSEL_RECORD_SOURCE, isCounselSourceShape } from '../common/counsel-source-binding';
import { COUNSEL_KIND, DISCLOSURE_KIND } from './commission-policy';

/**
 * AH-C2 P12-22 PR-1: the port through which the commissions owner (the Pay process) reads the per-market counsel and disclosure records WITHOUT touching the
 * Marketplace table `GrowthConfigVersion`. The Marketplace stays the single writer and publishes a bounded, allow-listed snapshot per market and kind through
 * `ReplicaService.publishChange`; the owner reads its own `ReplicaRecord` row. Additive and OFF by default: with no source bound, `CommissionPolicyService` reads exactly as before.
 *
 * Value-blind: nothing here sets, defaults or words a counsel value (class F). Every failure resolves to the closed side:
 *  - no snapshot row, deleted row, or no row in force: `OK` with `row: null` (the caller applies the `NOT_REVIEWED` default);
 *  - read error, unparsable payload, a key outside the allow-list, a market mismatch or more than `MAX_SNAPSHOT_ROWS` rows: `UNAVAILABLE` (the real gates read closed with reason `COUNSEL_STATE_UNAVAILABLE`).
 * PR-2 adds the owner-side age bound (a snapshot older than `COUNSEL_MAX_AGE_MS` on the owner's clock, or with no usable timestamp, is `UNAVAILABLE`) and the real-mode boot assertion
 * (`common/counsel-source-binding.ts`, called by the Pay owner).
 */
export { COUNSEL_RECORD_SOURCE };

export type CounselRecordKind = typeof COUNSEL_KIND | typeof DISCLOSURE_KIND;
export const COUNSEL_RECORD_KINDS: readonly CounselRecordKind[] = [COUNSEL_KIND, DISCLOSURE_KIND];

/** Replica model names of the two published kinds (`recordId` = the two-letter market). */
export const COUNSEL_REPLICA_MODEL: Readonly<Record<CounselRecordKind, string>> = { [COUNSEL_KIND]: 'CommissionCounselSignoff', [DISCLOSURE_KIND]: 'CommissionDisclosure' };

/** Hard cap on the rows of one snapshot (the publisher fails the write above it; the reader refuses it). */
export const MAX_SNAPSHOT_ROWS = 20;

export interface CounselRowInForce { payload: unknown; version: number; effectiveFrom: Date }
export type CounselRead = { state: 'OK'; row: CounselRowInForce | null } | { state: 'UNAVAILABLE'; cause: string };

export interface CounselRecordSource {
  /** What kind of source this is, for logs and the boot assertion (for example `REPLICA`). */
  readonly sourceKind: string;
  /** The record in force for (kind, market) at `at`, `OK` with null when none, `UNAVAILABLE` when the state cannot be trusted. Never throws. */
  read(kind: CounselRecordKind, market: string, at: Date): Promise<CounselRead>;
}

/** The "is bound" signal: a real source object is present (not undefined, null or an empty shell). Any `sourceKind` passes here; the REAL-mode boot assertion also requires an EXPECTED kind. */
export function isCounselSourceBound(source: unknown): source is CounselRecordSource { return isCounselSourceShape(source); }

// ───────────── the snapshot (allow-listed) ─────────────
export interface CounselSnapshotRow { version: number; status: string; effectiveFrom: string | null; effectiveTo: string | null; record: unknown }
export interface CounselSnapshot { market: string; asOf: string; rows: CounselSnapshotRow[] }

const TOP_KEYS = ['market', 'asOf', 'rows'];
const ROW_KEYS = ['version', 'status', 'effectiveFrom', 'effectiveTo', 'record'];
/** Statuses the snapshot may carry. APPROVED is included because the owner cannot run the Marketplace's `activateDue` write. */
export const SNAPSHOT_STATUSES: readonly string[] = ['APPROVED', 'ACTIVE', 'SUPERSEDED', 'ROLLED_BACK'];

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const onlyKeys = (o: Record<string, unknown>, allowed: string[]) => Object.keys(o).every((k) => allowed.includes(k));
/** ISO-8601 date-time with an explicit offset (what `Date#toISOString` publishes); anything else, such as "June 1" or a bare number string, is rejected (closed). */
const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const dateOrNull = (v: unknown): Date | null | undefined => {
  if (v === null) return null;
  if (typeof v !== 'string' || !ISO_8601.test(v)) return undefined;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? undefined : d;
};

export type ParsedSnapshot = { ok: true; rows: { version: number; status: string; effectiveFrom: Date | null; effectiveTo: Date | null; record: unknown }[] } | { ok: false; cause: string };

/** Strict parse of one published snapshot; any deviation from the allow-list is a failure (closed), never a partial read. */
export function parseCounselSnapshot(raw: unknown, market: string): ParsedSnapshot {
  if (!isObj(raw) || !onlyKeys(raw, TOP_KEYS)) return { ok: false, cause: 'BAD_SHAPE' };
  if (raw.market !== market) return { ok: false, cause: 'MARKET_MISMATCH' };
  if (!Array.isArray(raw.rows)) return { ok: false, cause: 'BAD_SHAPE' };
  if (raw.rows.length > MAX_SNAPSHOT_ROWS) return { ok: false, cause: 'TOO_MANY_ROWS' };
  const rows: Extract<ParsedSnapshot, { ok: true }>['rows'] = [];
  for (const r of raw.rows) {
    if (!isObj(r) || !onlyKeys(r, ROW_KEYS)) return { ok: false, cause: 'BAD_ROW' };
    const from = dateOrNull(r.effectiveFrom);
    const to = dateOrNull(r.effectiveTo);
    if (typeof r.version !== 'number' || !Number.isInteger(r.version) || typeof r.status !== 'string' || !SNAPSHOT_STATUSES.includes(r.status) || from === undefined || to === undefined) return { ok: false, cause: 'BAD_ROW' };
    rows.push({ version: r.version, status: r.status, effectiveFrom: from, effectiveTo: to, record: r.record });
  }
  return { ok: true, rows };
}

/**
 * Pure in-force predicate on the owner. Equals the Marketplace's `activateDue(at)` followed by its where-clause: status in (ACTIVE, SUPERSEDED, ROLLED_BACK) or APPROVED (which `activateDue`
 * would make ACTIVE once `effectiveFrom <= at`), `effectiveFrom <= at`, `effectiveTo` null or after `at`, newest `effectiveFrom` first (ties: the higher version).
 * WITHDRAWN, REJECTED, draft and pending rows are never published, and any other status is ignored here.
 */
export function rowInForceFrom(rows: readonly { version: number; status: string; effectiveFrom: Date | null; effectiveTo: Date | null; record: unknown }[], at: Date): CounselRowInForce | null {
  let best: (typeof rows)[number] | null = null;
  for (const r of rows) {
    if (!SNAPSHOT_STATUSES.includes(r.status) || !r.effectiveFrom || r.effectiveFrom.getTime() > at.getTime()) continue;
    if (r.effectiveTo && r.effectiveTo.getTime() <= at.getTime()) continue;
    if (!best || r.effectiveFrom.getTime() > best.effectiveFrom!.getTime() || (r.effectiveFrom.getTime() === best.effectiveFrom!.getTime() && r.version > best.version)) best = r;
  }
  return best ? { payload: best.record, version: best.version, effectiveFrom: best.effectiveFrom! } : null;
}

/** Reads one replica row (the owner's own `ReplicaRecord`); returns null when there is none or it was deleted. In the owner composition this is `ReplicaService.get` over the platform client. */
export type ReplicaSnapshotReader = (model: string, recordId: string) => Promise<{ data: unknown; version: number; updatedAt?: Date | string | null } | null>;

/** Default age bound of a replica snapshot on the owner's clock (operational, not legal; ESTIMATE, to be re-set from a measured apply lag, never relaxed to make a run green). */
export const COUNSEL_MAX_AGE_MS = 30 * 60_000;
/** A snapshot stamped further in the future than this (the owner's own clock skew) is not trusted. */
export const COUNSEL_FUTURE_TOLERANCE_MS = 60_000;

export interface ReplicaCounselSourceOptions { maxAgeMs?: number; now?: () => Date }

/** Source over the owner's own `ReplicaRecord` snapshot. Not registered by any module here: the owner composition binds it under `COUNSEL_RECORD_SOURCE`. */
export class ReplicaCounselRecordSource implements CounselRecordSource {
  readonly sourceKind = 'REPLICA';
  private readonly maxAgeMs: number;
  private readonly now: () => Date;
  constructor(private readonly reader: ReplicaSnapshotReader, opts: ReplicaCounselSourceOptions = {}) {
    const m = opts.maxAgeMs ?? COUNSEL_MAX_AGE_MS;
    if (!Number.isFinite(m) || m <= 0) throw new Error('ReplicaCounselRecordSource: maxAgeMs must be a positive finite number');
    this.maxAgeMs = m;
    this.now = opts.now ?? (() => new Date());
  }

  async read(kind: CounselRecordKind, market: string, at: Date): Promise<CounselRead> {
    const model = COUNSEL_REPLICA_MODEL[kind];
    if (!model) return { state: 'UNAVAILABLE', cause: 'UNKNOWN_KIND' };
    let snap: Awaited<ReturnType<ReplicaSnapshotReader>>;
    try { snap = await this.reader(model, market); } catch { return { state: 'UNAVAILABLE', cause: 'READ_ERROR' }; }
    if (!snap) return { state: 'OK', row: null };
    const age = this.ageProblem(snap.updatedAt);
    if (age) return { state: 'UNAVAILABLE', cause: age };
    const parsed = parseCounselSnapshot(snap.data, market);
    if (!parsed.ok) return { state: 'UNAVAILABLE', cause: parsed.cause };
    return { state: 'OK', row: rowInForceFrom(parsed.rows, at) };
  }

  /** Age bound on the owner's own apply time (no skew against the publisher): null when fresh, else the cause. A missing or unreadable timestamp cannot prove freshness, so it is stale (closed). */
  private ageProblem(updatedAt: Date | string | null | undefined): string | null {
    const t = updatedAt instanceof Date ? updatedAt.getTime() : typeof updatedAt === 'string' && ISO_8601.test(updatedAt) ? new Date(updatedAt).getTime() : NaN;
    if (Number.isNaN(t)) return 'NO_TIMESTAMP';
    const age = this.now().getTime() - t;
    if (age < -COUNSEL_FUTURE_TOLERANCE_MS) return 'FUTURE_TIMESTAMP';
    return age > this.maxAgeMs ? 'STALE' : null;
  }
}
