import {
  CONFIG_SNAPSHOT_MAX_ROWS, hasExactSnapshotKeys, isSnapshotClock, isSnapshotObject, snapshotDateOrNull, snapshotDeepFreeze, snapshotIsoToClock, snapshotIsoToDate, snapshotJsonSafe, snapshotRecordCopy,
  type SnapshotFail,
} from '../../common/config-snapshot-allowlist';
import { validateControlPlane } from './control-plane';

/**
 * AH-C2 P12-24: the PUBLISHER-side allow-list of the `PAY_CONTROL_PLANE` configuration snapshot, written once next to the strict parser (`parsePayControlPlaneSnapshot`) so the
 * Marketplace publisher and the owner reader cannot drift (the same shape of contract as the merged P12-22 PR-2b counsel snapshot builder).
 *
 * Pure: no clock, no I/O, no logging, no database. The caller (Marketplace publish hook, inside the write transaction) passes the `GrowthConfigVersion` rows of this kind
 * (`kind = PAY_CONTROL_PLANE`, `scope = GLOBAL`) read from the Marketplace table, the publisher time `asOf`, and publishes the result through `ReplicaService.publishChange`
 * under the replica model `PAY_CONTROL_PLANE_REPLICA_MODEL` / record id `PAY_CONTROL_PLANE_RECORD_ID`.
 *
 * Allow-list by construction (merged design AH_C2_P12_24 section 3.1):
 *  - envelope exactly `{ scope: 'GLOBAL', asOf, rows }`;
 *  - each row is rebuilt from exactly the seven allowed keys `id, version, status, effectiveFrom, effectiveTo, proposedDefault, record`;
 *  - every other source column (`createdBy`, `approvedBy`, `approvedAt`, `reason`, `ticket`, `announcement`, `checksum`, `supersedesId`), audit rows and any column added to
 *    the source table later never reach the wire; the ticket TEXT is never published, only `proposedDefault = ticket === 'PROPOSED_DEFAULT'`;
 *  - rows: status in `PAY_CONTROL_PLANE_SNAPSHOT_STATUSES` (DRAFT, PENDING_APPROVAL, REJECTED and WITHDRAWN are never published), `effectiveTo` null or after `asOf`;
 *    newest `effectiveFrom` first (nulls last), ties the higher version; hard cap `CONFIG_SNAPSHOT_MAX_ROWS` (20);
 *  - `record` is carried through value-blind as its JSON copy (values unchanged; keys canonicalised; arrays keep their order; returned snapshot deeply frozen and sharing
 *    nothing with the input) only after the kind's own validator `validateControlPlane` accepts it. Legitimate document keys such as `reason` on an override or a
 *    restriction are part of the control-plane document and stay untouched.
 *
 * Fails LOUD, never truncates and never repairs: any deviation throws `PayControlPlaneSnapshotBuildError`, so the publisher transaction rolls back and the owner is never
 * silently ahead of or behind a committed approval. Every snapshot this returns passes `parsePayControlPlaneSnapshot(JSON.parse(JSON.stringify(snapshot)))`.
 *
 * CALLER CONTRACT (the builder cannot enforce these): superseded rows must get an `effectiveTo` when they are superseded (a row with `effectiveTo` null stays in every
 * snapshot and the 20-row cap stalls the publish, loudly); pass a FIXED `asOf` for an idempotent republish; the rows must already be filtered to this kind and GLOBAL scope;
 * there is no byte bound on `record`, the caller bounds its size. The default row (`PROPOSED_DEFAULT`, `EMPTY_CONTROL_PLANE`) is an ordinary ACTIVE row here: whoever
 * publishes is responsible for materialising it in the same transaction (merged design section 3.5 / F-4).
 *
 * NOT in this module: the owner source port, the in-force predicate, the replica reader, the Marketplace publish hooks and the service wiring. Nothing here is registered by a
 * module or changes an existing read: `PayControlPlaneService.inForce()` / `approve()` are untouched.
 */

/** The one scope a PAY_CONTROL_PLANE row can have. */
export const PAY_CONTROL_PLANE_SNAPSHOT_SCOPE = 'GLOBAL' as const;
/** Replica model name published to the owner's database (merged design section 3.1). */
export const PAY_CONTROL_PLANE_REPLICA_MODEL = 'PayControlPlane';
/** Replica record id of the single GLOBAL control-plane document. */
export const PAY_CONTROL_PLANE_RECORD_ID = 'GLOBAL';
/** The ticket marker of the lazily materialised default row (`growth-defaults.ts` in the Marketplace); only its equality is published, as the boolean `proposedDefault`. */
export const PAY_CONTROL_PLANE_PROPOSED_DEFAULT_TICKET = 'PROPOSED_DEFAULT';
/** Statuses a snapshot row may carry. APPROVED is included because the owner cannot run the Marketplace's `activateDue` write (design F-7). */
export const PAY_CONTROL_PLANE_SNAPSHOT_STATUSES: readonly string[] = ['APPROVED', 'ACTIVE', 'SUPERSEDED', 'ROLLED_BACK'];
/** The complete envelope key set. */
export const PAY_CONTROL_PLANE_SNAPSHOT_TOP_KEYS: readonly string[] = ['scope', 'asOf', 'rows'];
/** The complete row key set. */
export const PAY_CONTROL_PLANE_SNAPSHOT_ROW_KEYS: readonly string[] = ['id', 'version', 'status', 'effectiveFrom', 'effectiveTo', 'proposedDefault', 'record'];

/** A GrowthConfigVersion id (cuid/uuid-like): non-empty, at most 128 characters, no whitespace or control characters. */
const ROW_ID = /^[^\s\u0000-\u001f\u007f]{1,128}$/;

/** One source row as the publisher reads it. Extra properties of the real table row (createdBy, approvedBy, approvedAt, reason, ticket, announcement, checksum, supersedesId, ...) are allowed on input and are never copied. */
export interface PayControlPlaneSourceRow {
  /** GrowthConfigVersion.id; reproduces `ResolvedConfig.versionId`. */
  id: string;
  version: number;
  status: string;
  effectiveFrom: Date | null;
  effectiveTo: Date | null;
  /** Source column `ticket`: only its equality with `PROPOSED_DEFAULT` is read; the text itself is never published. */
  ticket?: string | null;
  record: unknown;
}
export interface PayControlPlaneSnapshotInput { asOf: Date; rows: readonly PayControlPlaneSourceRow[] }

export interface PayControlPlaneSnapshotRow {
  id: string;
  version: number;
  status: string;
  effectiveFrom: string | null;
  effectiveTo: string | null;
  proposedDefault: boolean;
  record: unknown;
}
export interface PayControlPlaneSnapshot { scope: 'GLOBAL'; asOf: string; rows: PayControlPlaneSnapshotRow[] }

export type PayControlPlaneSnapshotBuildCause = 'BAD_INPUT' | 'BAD_AS_OF' | 'BAD_ROW' | 'BAD_RECORD' | 'DUPLICATE_VERSION' | 'TOO_MANY_ROWS';

export class PayControlPlaneSnapshotBuildError extends Error {
  /** Named `code`, not `cause`, so it does not shadow `Error.cause`. */
  constructor(readonly code: PayControlPlaneSnapshotBuildCause, detail?: string) {
    super(`pay control plane snapshot refused: ${code}${detail ? ` (${detail})` : ''}`);
    this.name = 'PayControlPlaneSnapshotBuildError';
  }
}

export interface PayControlPlaneParsedRow { id: string; version: number; status: string; effectiveFrom: Date | null; effectiveTo: Date | null; proposedDefault: boolean; record: unknown }
export type ParsedPayControlPlaneSnapshot = { ok: true; asOf: Date; rows: PayControlPlaneParsedRow[] } | { ok: false; cause: string };

/**
 * Strict parse of one published PAY_CONTROL_PLANE snapshot; any deviation from the allow-list is a failure (closed), never a partial read. The `record` payload is NOT
 * validated here: the existing `inForce()` runtime validation keeps its behaviour (invalid payload -> last-known-good / EMPTY + audit, design F-9). Structural failures
 * are refused: unknown or missing envelope/row key, wrong scope, a non-ISO date, a status outside the list, a version that is not a positive safe integer, a non-boolean
 * `proposedDefault`, a bad id, more than 20 rows.
 */
export function parsePayControlPlaneSnapshot(raw: unknown): ParsedPayControlPlaneSnapshot {
  if (!isSnapshotObject(raw) || !hasExactSnapshotKeys(raw, PAY_CONTROL_PLANE_SNAPSHOT_TOP_KEYS)) return { ok: false, cause: 'BAD_SHAPE' };
  if (raw.scope !== PAY_CONTROL_PLANE_SNAPSHOT_SCOPE) return { ok: false, cause: 'SCOPE_MISMATCH' };
  const asOf = snapshotIsoToClock(raw.asOf);
  if (!asOf || !Array.isArray(raw.rows)) return { ok: false, cause: 'BAD_SHAPE' };
  if (raw.rows.length > CONFIG_SNAPSHOT_MAX_ROWS) return { ok: false, cause: 'TOO_MANY_ROWS' };
  const rows: PayControlPlaneParsedRow[] = [];
  for (const r of raw.rows) {
    if (!isSnapshotObject(r) || !hasExactSnapshotKeys(r, PAY_CONTROL_PLANE_SNAPSHOT_ROW_KEYS)) return { ok: false, cause: 'BAD_ROW' };
    const from = snapshotIsoToDate(r.effectiveFrom);
    const to = snapshotIsoToDate(r.effectiveTo);
    if (typeof r.id !== 'string' || !ROW_ID.test(r.id) || typeof r.version !== 'number' || !Number.isSafeInteger(r.version) || r.version < 1 || typeof r.status !== 'string' || !PAY_CONTROL_PLANE_SNAPSHOT_STATUSES.includes(r.status) || from === undefined || to === undefined || typeof r.proposedDefault !== 'boolean') return { ok: false, cause: 'BAD_ROW' };
    rows.push({ id: r.id, version: r.version, status: r.status, effectiveFrom: from, effectiveTo: to, proposedDefault: r.proposedDefault, record: r.record });
  }
  return { ok: true, asOf, rows };
}

export function buildPayControlPlaneSnapshot(input: PayControlPlaneSnapshotInput): PayControlPlaneSnapshot {
  const fail: SnapshotFail = (code, detail) => { throw new PayControlPlaneSnapshotBuildError(code as PayControlPlaneSnapshotBuildCause, detail); };
  if (!isSnapshotObject(input) || !Array.isArray(input.rows)) throw new PayControlPlaneSnapshotBuildError('BAD_INPUT', 'rows must be an array');
  if (!isSnapshotClock(input.asOf)) throw new PayControlPlaneSnapshotBuildError('BAD_AS_OF');
  const asOfMs = input.asOf.getTime();

  const kept: { id: string; version: number; status: string; from: Date | null; to: Date | null; proposedDefault: boolean; record: unknown }[] = [];
  const seen = new Set<number>();
  for (const r of input.rows) {
    if (!r || typeof r !== 'object') throw new PayControlPlaneSnapshotBuildError('BAD_ROW', 'row must be an object');
    // rows that are never published are dropped before any strict check, exactly as the publisher's where-clause would not have selected them
    if (typeof r.status !== 'string' || !PAY_CONTROL_PLANE_SNAPSHOT_STATUSES.includes(r.status)) continue;
    if (typeof r.version !== 'number' || !Number.isSafeInteger(r.version) || r.version < 1) throw new PayControlPlaneSnapshotBuildError('BAD_ROW', 'version must be a positive integer');
    if (typeof r.id !== 'string' || !ROW_ID.test(r.id)) throw new PayControlPlaneSnapshotBuildError('BAD_ROW', 'id must be a non-empty id string of at most 128 characters');
    const from = snapshotDateOrNull(r.effectiveFrom, fail);
    const to = snapshotDateOrNull(r.effectiveTo, fail);
    if (to && to.getTime() <= asOfMs) continue; // ended at or before the publish time: not in the snapshot (design 3.1)
    if (r.record === undefined) throw new PayControlPlaneSnapshotBuildError('BAD_ROW', 'record is required');
    const record = snapshotRecordCopy(r.record, fail);
    const errors = validateControlPlane(record);
    if (errors.length) throw new PayControlPlaneSnapshotBuildError('BAD_RECORD', errors[0]);
    if (seen.has(r.version)) throw new PayControlPlaneSnapshotBuildError('DUPLICATE_VERSION', String(r.version));
    seen.add(r.version);
    kept.push({ id: r.id, version: r.version, status: r.status, from, to, proposedDefault: r.ticket === PAY_CONTROL_PLANE_PROPOSED_DEFAULT_TICKET, record });
  }
  if (kept.length > CONFIG_SNAPSHOT_MAX_ROWS) throw new PayControlPlaneSnapshotBuildError('TOO_MANY_ROWS', `${kept.length} > ${CONFIG_SNAPSHOT_MAX_ROWS}`);

  // newest effectiveFrom first, nulls last, ties: the higher version
  kept.sort((a, b) => {
    const fa = a.from ? a.from.getTime() : -Infinity;
    const fb = b.from ? b.from.getTime() : -Infinity;
    return fa === fb ? b.version - a.version : fb > fa ? 1 : -1;
  });

  const rows: PayControlPlaneSnapshotRow[] = kept.map((k) => ({ id: k.id, version: k.version, status: k.status, effectiveFrom: k.from ? k.from.toISOString() : null, effectiveTo: k.to ? k.to.toISOString() : null, proposedDefault: k.proposedDefault, record: k.record }));
  // Serialised ONCE and parsed by the owner's own strict parser on exactly that wire form; what is returned is that same parsed form, deep-frozen.
  const snapshot = snapshotJsonSafe({ scope: PAY_CONTROL_PLANE_SNAPSHOT_SCOPE, asOf: input.asOf.toISOString(), rows }, fail) as PayControlPlaneSnapshot;
  const check = parsePayControlPlaneSnapshot(snapshot);
  if (!check.ok) throw new PayControlPlaneSnapshotBuildError('BAD_ROW', `self-check ${check.cause}`);
  return snapshotDeepFreeze(snapshot);
}
