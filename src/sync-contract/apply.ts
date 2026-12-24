import { fingerprintRequest, keyDigest } from './fingerprint';
import { isSyncChannel, parseSyncRequestHeaders } from './headers';
import { buildConflictEnvelope, checkBaseRevision } from './revision';
import type { ConflictHints, RevisionPolicy } from './revision';
import { DEFAULT_IDEMPOTENCY_TTL_MS, MAX_IDEMPOTENCY_TTL_MS, MAX_OP_AGE_MS, SERVER_CONFLICT_CODES } from './types';
import type { HeaderBag, IdempotencyScope, ResourceRef, ResourceSnapshot, ServerConflictCode, StoredResult, SyncOutcome, SyncTransaction, SyncUnitOfWork } from './types';

/** What a product's write callback returns. The callback does its own conditional write through the SAME transaction handle it receives. */
export type WriteResult =
  | { readonly outcome: 'applied'; readonly revision: string | number | null; /** 2xx, default 200. */ readonly status?: number; readonly body?: unknown }
  /** The conditional write matched no row, or the state machine refused: nothing was written. */
  | { readonly outcome: 'conflict'; readonly code: ServerConflictCode; readonly serverRevision?: string | number | null; readonly serverState?: unknown; readonly hints?: ConflictHints }
  /** A typed refusal (for example an online-only class E rule). Passed through, never stored, never retried by the client. */
  | { readonly outcome: 'refused'; readonly httpStatus: number; readonly code: string };

export interface WriteContext<Tx extends SyncTransaction> {
  readonly tx: Tx;
  readonly resource: ResourceRef | undefined;
  /** Current record read under the write lock (null for a create). */
  readonly snapshot: ResourceSnapshot | null;
  /** The revision the write MUST be conditional on (`UPDATE ... WHERE revision = expectedRevision`), or null for a create. */
  readonly expectedRevision: string | null;
}

export interface SyncWriteRequest {
  readonly scope: IdempotencyScope;
  readonly headers: HeaderBag;
  readonly method: string;
  /** Path with query, as received. */
  readonly path: string;
  /** Parsed JSON body (used only for the fingerprint; never stored or logged here). */
  readonly body?: unknown;
  /** The record this write changes. Omit for a pure create with no existing record to check. */
  readonly resource?: ResourceRef;
  /** Clinical or financial record: a base revision is always required for an existing record, and `keepMine` is not offered unless listed. */
  readonly clinical?: boolean;
  readonly revisionPolicy?: RevisionPolicy;
  readonly hints?: ConflictHints;
  /** Class E / online-only endpoint: refuses anything that arrives through the replay channel (403 `ONLINE_ONLY_ENDPOINT`) before touching any store. */
  readonly onlineOnly?: boolean;
}

/** Closed observation: ids, enumerations and a short digest only. Never a body, a header value, a revision, a scope id or the key itself. */
export interface SyncObservation { readonly outcome: SyncOutcome['kind']; readonly replayed?: boolean; readonly code?: string; readonly keyDigest?: string; readonly clinical: boolean }

export interface SyncWriterConfig<Tx extends SyncTransaction> {
  readonly unitOfWork: SyncUnitOfWork<Tx>;
  readonly now?: () => number;
  /** Retention of an idempotency record. Between 30 days (the client parks older operations) and 366 days; default 90. Out of bounds throws at construction. */
  readonly ttlMs?: number;
  readonly onOutcome?: (o: SyncObservation) => void;
}
export interface SyncWriter<Tx extends SyncTransaction> {
  apply(req: SyncWriteRequest, write: (ctx: WriteContext<Tx>) => Promise<WriteResult>): Promise<SyncOutcome>;
}

export class SyncContractConfigError extends Error { constructor(readonly code: string) { super(code); this.name = 'SyncContractConfigError'; } }

const NOT_REFUSABLE = new Set([401, 408, 409, 412, 425, 428, 429]);
const idOk = (s: unknown): s is string => typeof s === 'string' && s.length > 0 && s.length <= 200 && !s.includes('\u0000');
const revStr = (r: string | number | null | undefined): string | null => (typeof r === 'string' && r.length > 0 && r.length <= 200 ? r : typeof r === 'number' && Number.isFinite(r) ? String(r) : null);

/** Internal control flow only: rolls the transaction back and carries a non-applied outcome out of it. */
class Abort extends Error { constructor(readonly outcome: SyncOutcome) { super('SYNC_ABORT'); } }

/**
 * Atomic apply: check the key, check the revision, write, record the result, all in ONE transaction of the product's unit of work.
 * - Duplicate delivery: the second delivery of the same operation returns the stored result (`replayed: true`) and does not run `write` again, even if the record moved on.
 * - Concurrent duplicate: the unique idempotency marker serialises the two; exactly one write is applied.
 * - Crash before commit: rollback, nothing stored, a retry applies once. Crash after commit: a retry replays the original result.
 * - Only an APPLIED write is stored. Conflicts, refusals and invalid requests change nothing (the transaction is rolled back), so they can be re-evaluated later.
 * - An unexpected error from `write` rolls back and is rethrown unchanged for the product's own error handling (map it to 5xx; never put the body in it).
 */
export function createSyncWriter<Tx extends SyncTransaction>(config: SyncWriterConfig<Tx>): SyncWriter<Tx> {
  if (!config || !config.unitOfWork || typeof config.unitOfWork.run !== 'function') throw new SyncContractConfigError('SYNC_UNIT_OF_WORK_REQUIRED');
  const ttl = config.ttlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS;
  if (!Number.isFinite(ttl) || ttl < MAX_OP_AGE_MS || ttl > MAX_IDEMPOTENCY_TTL_MS) throw new SyncContractConfigError('SYNC_TTL_OUT_OF_BOUNDS');
  const now = config.now ?? Date.now;
  const observe = (o: SyncObservation) => { try { config.onOutcome?.(o); } catch { /* observability never changes a write */ } };

  return {
    async apply(req, write) {
      const clinical = req.clinical === true;
      const done = (outcome: SyncOutcome, digest?: string): SyncOutcome => {
        observe({ outcome: outcome.kind, clinical, ...(digest ? { keyDigest: digest } : {}),
          ...(outcome.kind === 'applied' ? { replayed: outcome.replayed } : {}),
          ...(outcome.kind === 'refused' ? { code: outcome.code } : outcome.kind === 'invalid_request' ? { code: outcome.code } : outcome.kind === 'conflict' ? { code: outcome.envelope.code } : {}) });
        return outcome;
      };
      // 1. Online-only endpoints never take a replayed write, whatever else is wrong with it.
      if (req.onlineOnly && isSyncChannel(req.headers)) return done({ kind: 'refused', httpStatus: 403, code: 'ONLINE_ONLY_ENDPOINT' });
      const h = parseSyncRequestHeaders(req.headers);
      if (!h.ok) return done({ kind: 'invalid_request', code: h.code });
      if (!idOk(req.scope?.tenantId) || !idOk(req.scope?.principalId)) throw new SyncContractConfigError('SYNC_SCOPE_REQUIRED');
      if (req.resource && (!idOk(req.resource.type) || !idOk(req.resource.id))) throw new SyncContractConfigError('SYNC_RESOURCE_INVALID');
      if (!req.resource && h.baseRevision !== null) return done({ kind: 'invalid_request', code: 'BASE_REVISION_NOT_APPLICABLE' });
      let fingerprint: string;
      try { fingerprint = fingerprintRequest({ method: req.method, path: req.path, body: req.body }); } catch { return done({ kind: 'invalid_request', code: 'REQUEST_NOT_FINGERPRINTABLE' }); }
      const digest = keyDigest(req.scope.tenantId, req.scope.principalId, h.idempotencyKey);
      const t = now();
      try {
        const outcome = await config.unitOfWork.run<SyncOutcome>(async (tx) => {
          const b = await tx.idempotency.begin(req.scope, h.idempotencyKey, fingerprint, t, ttl);
          if (b.kind === 'replay') return { kind: 'applied', replayed: true, result: b.result };
          if (b.kind === 'reused') return { kind: 'key_reused' };
          if (b.kind === 'in_flight') return { kind: 'in_flight' };
          const snapshot = req.resource ? await tx.lockResource(req.resource) : null;
          if (req.resource) {
            const c = checkBaseRevision({ resource: req.resource, baseRevision: h.baseRevision, current: snapshot, policy: req.revisionPolicy, clinical, hints: req.hints });
            if (!c.ok) throw new Abort(c.reason === 'conflict' ? { kind: 'conflict', envelope: c.envelope } : { kind: 'precondition_required' });
          }
          const w = await write({ tx, resource: req.resource, snapshot, expectedRevision: snapshot ? snapshot.revision : null });
          if (w.outcome === 'refused') {
            if (!Number.isInteger(w.httpStatus) || w.httpStatus < 400 || w.httpStatus > 499 || NOT_REFUSABLE.has(w.httpStatus)) throw new SyncContractConfigError('SYNC_REFUSAL_STATUS_INVALID');
            throw new Abort({ kind: 'refused', httpStatus: w.httpStatus, code: String(w.code).slice(0, 64) });
          }
          if (w.outcome === 'conflict') {
            if (!SERVER_CONFLICT_CODES.includes(w.code)) throw new SyncContractConfigError('SYNC_CONFLICT_CODE_INVALID');
            throw new Abort({ kind: 'conflict', envelope: buildConflictEnvelope({ code: w.code, resource: req.resource, baseRevision: h.baseRevision,
              serverRevision: revStr(w.serverRevision) ?? snapshot?.revision ?? null, serverState: w.serverState ?? snapshot?.state, clinical, hints: w.hints ?? req.hints }) });
          }
          if (w.outcome !== 'applied') throw new SyncContractConfigError('SYNC_WRITE_RESULT_INVALID');
          const status = w.status ?? 200;
          if (!Number.isInteger(status) || status < 200 || status > 299) throw new SyncContractConfigError('SYNC_APPLIED_STATUS_INVALID');
          const result: StoredResult = { status, revision: revStr(w.revision), ...(w.body !== undefined ? { body: w.body } : {}) };
          await tx.idempotency.complete(req.scope, h.idempotencyKey, result, t);
          return { kind: 'applied', replayed: false, result };
        });
        return done(outcome, digest);
      } catch (e) {
        if (e instanceof Abort) return done(e.outcome, digest);
        throw e;
      }
    },
  };
}
