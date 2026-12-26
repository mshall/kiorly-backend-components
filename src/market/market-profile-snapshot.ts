import {
  CONFIG_SNAPSHOT_MAX_ROWS, hasExactSnapshotKeys, isSnapshotClock, isSnapshotObject, snapshotDateOrNull, snapshotDeepFreeze, snapshotIsoToClock, snapshotIsoToDate, snapshotJsonSafe, snapshotRecordCopy,
  type SnapshotFail,
} from '../common/config-snapshot-allowlist';
import { validateMarketProfile } from './market-profile';

/**
 * AH-C2 P12-24: the PUBLISHER-side allow-list of a `MARKET_PROFILE` configuration snapshot, written once next to the strict parser (`parseMarketProfileSnapshot`) so a
 * publisher and a reader cannot drift. This is the per-market allow-list of merged design AH_C2_P12_24 Appendix A (the S3 replica alternative).
 *
 * Decision context (merged design section 0.2 / 2.2): the ADOPTED runtime path for `MARKET_PROFILE` is the existing signed reverse-port read (`zoneRead` over
 * `owner-read-marketplace`), with NO replica, no publisher hook and no library code in the service path. This module therefore does NOT wire, register or publish anything
 * and changes no existing read: `MarketProfileService.refresh()` is untouched. The allow-list is the ready, unit-tested builder/parser pair for the Appendix A path (or a
 * later narrow read op that carries allow-listed in-force rows): the coordinator can promote it without another design round, and nothing here can run by accident.
 *
 * Pure: no clock, no I/O, no logging, no database. Value-blind (class F): the builder never sets, defaults, words or reorders-by-meaning a market value. `record` is carried
 * through as its JSON copy (values unchanged; keys canonicalised; arrays such as `workingWeek` or `locales` keep their order; returned snapshot deeply frozen and sharing
 * nothing with the input) only after `validateMarketProfile` accepts it AND its `cc` equals the snapshot market (the same rule the service applies: a row whose payload cc
 * differs from its scope is not a profile for that market).
 *
 * Allow-list by construction (merged design Appendix A):
 *  - envelope exactly `{ market, asOf, rows }`, `market` the two-letter uppercase market code (`recordId` of the Appendix A replica model `MarketProfile`);
 *  - each row is rebuilt from exactly the five allowed keys `version, status, effectiveFrom, effectiveTo, record`; `createdBy`, `approvedBy`, `reason`, `ticket`, `checksum`
 *    and any future source column never reach the wire;
 *  - rows: status in `MARKET_PROFILE_SNAPSHOT_STATUSES` (`ACTIVE`, `APPROVED` only - unlike the counsel kinds, SUPERSEDED and ROLLED_BACK are NOT published; the service's own
 *    query selects only ACTIVE and APPROVED), `effectiveTo` null or after `asOf`; `effectiveFrom` is NOT filtered (scheduled APPROVED rows travel so the owner predicate can
 *    switch at `effectiveFrom <= at`); newest `effectiveFrom` first (nulls last), ties the higher version; hard cap `CONFIG_SNAPSHOT_MAX_ROWS` (20).
 *
 * Fails LOUD, never truncates and never repairs: any deviation throws `MarketProfileSnapshotBuildError`, so a publisher transaction rolls back. Every snapshot this
 * returns passes `parseMarketProfileSnapshot(JSON.parse(JSON.stringify(snapshot)), market)`.
 *
 * CALLER CONTRACT (the builder cannot enforce these): rows must already be filtered to kind `MARKET_PROFILE`, scope `MARKET` and this `market`; superseded rows must get an
 * `effectiveTo` or the 20-row cap stalls the publish (loudly); pass a FIXED `asOf` for an idempotent republish; there is no byte bound on `record`, the caller bounds its
 * size. NOT in this module: the owner source port, the in-force predicate (`marketProfileInForceFrom` in Appendix A), replica reader, heartbeat and any wiring.
 */

/** The GrowthConfigVersion kind whose rows this allow-list reads. */
export const MARKET_PROFILE_KIND = 'MARKET_PROFILE';
/** Replica model name of the Appendix A alternative (one record per market, `recordId` = market code). */
export const MARKET_PROFILE_REPLICA_MODEL = 'MarketProfile';
/** Statuses a snapshot row may carry: the same two the existing `MarketProfileService.refresh()` query selects. */
export const MARKET_PROFILE_SNAPSHOT_STATUSES: readonly string[] = ['APPROVED', 'ACTIVE'];
/** The complete envelope key set. */
export const MARKET_PROFILE_SNAPSHOT_TOP_KEYS: readonly string[] = ['market', 'asOf', 'rows'];
/** The complete row key set. */
export const MARKET_PROFILE_SNAPSHOT_ROW_KEYS: readonly string[] = ['version', 'status', 'effectiveFrom', 'effectiveTo', 'record'];

/** Two-letter uppercase market code, the same pattern the counsel builder uses for its market argument. No whitespace, no lowercase. */
const MARKET_RE = /^[A-Z]{2}$/;

/** One source row as the publisher reads it. Extra properties of the real table row (createdBy, approvedBy, reason, ticket, checksum, ...) are allowed on input and are never copied. */
export interface MarketProfileSourceRow { version: number; status: string; effectiveFrom: Date | null; effectiveTo: Date | null; record: unknown }
export interface MarketProfileSnapshotInput { market: string; asOf: Date; rows: readonly MarketProfileSourceRow[] }

export interface MarketProfileSnapshotRow { version: number; status: string; effectiveFrom: string | null; effectiveTo: string | null; record: unknown }
export interface MarketProfileSnapshot { market: string; asOf: string; rows: MarketProfileSnapshotRow[] }

export type MarketProfileSnapshotBuildCause = 'BAD_INPUT' | 'BAD_MARKET' | 'BAD_AS_OF' | 'BAD_ROW' | 'BAD_RECORD' | 'DUPLICATE_VERSION' | 'TOO_MANY_ROWS';

export class MarketProfileSnapshotBuildError extends Error {
  /** Named `code`, not `cause`, so it does not shadow `Error.cause`. */
  constructor(readonly code: MarketProfileSnapshotBuildCause, detail?: string) {
    super(`market profile snapshot refused: ${code}${detail ? ` (${detail})` : ''}`);
    this.name = 'MarketProfileSnapshotBuildError';
  }
}

export interface MarketProfileParsedRow { version: number; status: string; effectiveFrom: Date | null; effectiveTo: Date | null; record: unknown }
export type ParsedMarketProfileSnapshot = { ok: true; asOf: Date; rows: MarketProfileParsedRow[] } | { ok: false; cause: string };

/**
 * Strict parse of one published MARKET_PROFILE snapshot bound to `market`; any deviation from the allow-list is a failure (closed), never a partial read. The `record`
 * payload is not re-validated here (the Appendix A owner predicate skips an invalid row and tries the next one, mirroring `MarketProfileService.refresh()`); the structure
 * is refused: unknown or missing envelope/row key, a market other than `market`, a non-ISO date, a status outside ACTIVE/APPROVED, a version that is not a positive safe
 * integer, more than 20 rows.
 */
export function parseMarketProfileSnapshot(raw: unknown, market: string): ParsedMarketProfileSnapshot {
  if (!isSnapshotObject(raw) || !hasExactSnapshotKeys(raw, MARKET_PROFILE_SNAPSHOT_TOP_KEYS)) return { ok: false, cause: 'BAD_SHAPE' };
  if (raw.market !== market) return { ok: false, cause: 'MARKET_MISMATCH' };
  const asOf = snapshotIsoToClock(raw.asOf);
  if (!asOf || !Array.isArray(raw.rows)) return { ok: false, cause: 'BAD_SHAPE' };
  if (raw.rows.length > CONFIG_SNAPSHOT_MAX_ROWS) return { ok: false, cause: 'TOO_MANY_ROWS' };
  const rows: MarketProfileParsedRow[] = [];
  for (const r of raw.rows) {
    if (!isSnapshotObject(r) || !hasExactSnapshotKeys(r, MARKET_PROFILE_SNAPSHOT_ROW_KEYS)) return { ok: false, cause: 'BAD_ROW' };
    const from = snapshotIsoToDate(r.effectiveFrom);
    const to = snapshotIsoToDate(r.effectiveTo);
    if (typeof r.version !== 'number' || !Number.isSafeInteger(r.version) || r.version < 1 || typeof r.status !== 'string' || !MARKET_PROFILE_SNAPSHOT_STATUSES.includes(r.status) || from === undefined || to === undefined) return { ok: false, cause: 'BAD_ROW' };
    rows.push({ version: r.version, status: r.status, effectiveFrom: from, effectiveTo: to, record: r.record });
  }
  return { ok: true, asOf, rows };
}

export function buildMarketProfileSnapshot(input: MarketProfileSnapshotInput): MarketProfileSnapshot {
  const fail: SnapshotFail = (code, detail) => { throw new MarketProfileSnapshotBuildError(code as MarketProfileSnapshotBuildCause, detail); };
  if (!isSnapshotObject(input) || !Array.isArray(input.rows)) throw new MarketProfileSnapshotBuildError('BAD_INPUT', 'rows must be an array');
  if (typeof input.market !== 'string' || !MARKET_RE.test(input.market)) throw new MarketProfileSnapshotBuildError('BAD_MARKET');
  if (!isSnapshotClock(input.asOf)) throw new MarketProfileSnapshotBuildError('BAD_AS_OF');
  const asOfMs = input.asOf.getTime();

  const kept: { version: number; status: string; from: Date | null; to: Date | null; record: unknown }[] = [];
  const seen = new Set<number>();
  for (const r of input.rows) {
    if (!r || typeof r !== 'object') throw new MarketProfileSnapshotBuildError('BAD_ROW', 'row must be an object');
    // rows that are never published are dropped before any strict check, exactly as the publisher's where-clause would not have selected them
    if (typeof r.status !== 'string' || !MARKET_PROFILE_SNAPSHOT_STATUSES.includes(r.status)) continue;
    if (typeof r.version !== 'number' || !Number.isSafeInteger(r.version) || r.version < 1) throw new MarketProfileSnapshotBuildError('BAD_ROW', 'version must be a positive integer');
    const from = snapshotDateOrNull(r.effectiveFrom, fail);
    const to = snapshotDateOrNull(r.effectiveTo, fail);
    if (to && to.getTime() <= asOfMs) continue; // ended at or before the publish time: not in the snapshot (Appendix A)
    if (r.record === undefined) throw new MarketProfileSnapshotBuildError('BAD_ROW', 'record is required');
    const record = snapshotRecordCopy(r.record, fail);
    const errors = validateMarketProfile(record);
    if (errors.length) throw new MarketProfileSnapshotBuildError('BAD_RECORD', errors[0]);
    if ((record as { cc?: unknown }).cc !== input.market) throw new MarketProfileSnapshotBuildError('BAD_RECORD', 'record.cc differs from the market');
    if (seen.has(r.version)) throw new MarketProfileSnapshotBuildError('DUPLICATE_VERSION', String(r.version));
    seen.add(r.version);
    kept.push({ version: r.version, status: r.status, from, to, record });
  }
  if (kept.length > CONFIG_SNAPSHOT_MAX_ROWS) throw new MarketProfileSnapshotBuildError('TOO_MANY_ROWS', `${kept.length} > ${CONFIG_SNAPSHOT_MAX_ROWS}`);

  // newest effectiveFrom first, nulls last, ties: the higher version
  kept.sort((a, b) => {
    const fa = a.from ? a.from.getTime() : -Infinity;
    const fb = b.from ? b.from.getTime() : -Infinity;
    return fa === fb ? b.version - a.version : fb > fa ? 1 : -1;
  });

  const rows: MarketProfileSnapshotRow[] = kept.map((k) => ({ version: k.version, status: k.status, effectiveFrom: k.from ? k.from.toISOString() : null, effectiveTo: k.to ? k.to.toISOString() : null, record: k.record }));
  // Serialised ONCE and parsed by the reader's own strict parser on exactly that wire form; what is returned is that same parsed form, deep-frozen.
  const snapshot = snapshotJsonSafe({ market: input.market, asOf: input.asOf.toISOString(), rows }, fail) as MarketProfileSnapshot;
  const check = parseMarketProfileSnapshot(snapshot, input.market);
  if (!check.ok) throw new MarketProfileSnapshotBuildError('BAD_ROW', `self-check ${check.cause}`);
  return snapshotDeepFreeze(snapshot);
}
