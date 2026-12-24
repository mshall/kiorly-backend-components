// Types, constants and ports of the shared sync-contract server kit (KUXF CAP-04, W386).
// Server half of the revision and idempotency contract v1 that `@kiorly/sync` 0.1.0 (the client) follows. Leaf module: `node:crypto` only,
// no Nest, no Prisma, no network, no database. The contract constants below are copied BY CONTRACT, not imported, so a backend never depends on a mobile package.

export const SYNC_CONTRACT_VERSION = 1 as const;
export const IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key';
export const BASE_REVISION_HEADER = 'X-Kiorly-Base-Revision';
export const REVISION_HEADER = 'X-Kiorly-Revision';
export const REPLAYED_HEADER = 'X-Kiorly-Idempotent-Replay';
export const CONTRACT_VERSION_HEADER = 'X-Kiorly-Sync-Contract';

/** The client parks an operation older than this, so a key never outlives its record when the TTL is at least this long. */
export const MAX_OP_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** Default retention of an idempotency record (the client contract proposes 90 days). */
export const DEFAULT_IDEMPOTENCY_TTL_MS = 90 * 24 * 60 * 60 * 1000;
/** Upper bound: records are not kept forever (they hold the stored response). */
export const MAX_IDEMPOTENCY_TTL_MS = 366 * 24 * 60 * 60 * 1000;

export const CONFLICT_SCHEMA = 'kiorly.sync.conflict/1' as const;
/** Codes a SERVER may emit. `OP_STALE` and `UNPARSEABLE` are device-side codes and are never produced here. */
export type ServerConflictCode = 'REVISION_MISMATCH' | 'RESOURCE_GONE' | 'ALREADY_FINAL' | 'STATE_TRANSITION_INVALID';
export const SERVER_CONFLICT_CODES: readonly ServerConflictCode[] = ['REVISION_MISMATCH', 'RESOURCE_GONE', 'ALREADY_FINAL', 'STATE_TRANSITION_INVALID'];
export type Resolution = 'keepMine' | 'retry' | 'discard';

/** Typed answer for a write that was NOT applied because the record is not in the state the user started from. `fields` are names only. */
export interface ConflictEnvelope {
  readonly schema: typeof CONFLICT_SCHEMA;
  readonly code: ServerConflictCode;
  readonly resource?: { readonly type: string; readonly id: string };
  readonly baseRevision: string | null;
  readonly serverRevision: string | null;
  /** PHI-bearing current copy for the resolution screen. Present only when the caller supplied it (and may show it to this principal). */
  readonly serverState?: unknown;
  readonly fields?: readonly string[];
  readonly allowedResolutions?: readonly Resolution[];
}

export interface ResourceRef { readonly type: string; readonly id: string }
/** What the product reports about the stored record while it holds the write lock. */
export interface ResourceSnapshot {
  /** Opaque, compared by strict string equality. */
  readonly revision: string;
  /** A finalised record can never be changed through this channel. */
  readonly final?: boolean;
  /** Current copy, only when this principal may read it. Never logged by this module. */
  readonly state?: unknown;
}

/** Who owns the key. Keys are NEVER global: the same key from another tenant or principal is a different key. */
export interface IdempotencyScope { readonly tenantId: string; readonly principalId: string }

/** What is stored for the first application of a key (and returned again on replay). */
export interface StoredResult {
  /** 2xx. */
  readonly status: number;
  readonly revision: string | null;
  /** JSON value; may be PHI-bearing, so the store is the product's own protected storage. */
  readonly body?: unknown;
}

export type BeginOutcome =
  | { readonly kind: 'new' }
  | { readonly kind: 'replay'; readonly result: StoredResult }
  | { readonly kind: 'reused' }
  /** A store that cannot block on a concurrent first delivery reports it here; the HTTP answer is a retryable 503. */
  | { readonly kind: 'in_flight' };

/**
 * Port 1, transaction-bound. All three calls run INSIDE the same transaction as the product write.
 * Required real-store behaviour: `begin` inserts the marker under a unique index on (tenant, principal, key) so a concurrent delivery BLOCKS until
 * the first transaction commits (then sees `replay`) or rolls back (then sees `new`).
 */
export interface IdempotencyStore {
  /** Absent or expired record: insert a marker with the fingerprint and report `new`. Live and same fingerprint with a stored result: `replay`. Live with another fingerprint: `reused`. */
  begin(scope: IdempotencyScope, key: string, fingerprint: string, nowMs: number, ttlMs: number): Promise<BeginOutcome>;
  /** Stores the result of the first application. Called once, in the same transaction as the write. */
  complete(scope: IdempotencyScope, key: string, result: StoredResult, nowMs: number): Promise<void>;
  /** Retention job (outside any request): deletes at most `limit` expired records and returns the count. */
  purgeExpired?(nowMs: number, limit: number): Promise<number>;
}

/** Port 2, transaction-bound. */
export interface SyncTransaction {
  readonly idempotency: IdempotencyStore;
  /**
   * Reads the record's current state and takes a WRITE LOCK on it (`SELECT ... FOR UPDATE`, or an equivalent) held until the transaction ends,
   * so the revision check and the write are one atomic step. Returns null when the record does not exist (or was deleted).
   */
  lockResource(resource: ResourceRef): Promise<ResourceSnapshot | null>;
}

/**
 * Port 3, provided by the product: one database transaction. `run` commits when `fn` resolves and ROLLS BACK when it throws, rethrowing the SAME error.
 * The idempotency record, the revision read and the product write MUST be in this one transaction: that is what makes "check key, check revision,
 * write, record result" atomic under concurrent duplicate delivery, and what makes a crash before commit leave no trace at all.
 * Extend `SyncTransaction` with the product's own handle (for example a Prisma transaction client) through the `Tx` type parameter.
 */
export interface SyncUnitOfWork<Tx extends SyncTransaction = SyncTransaction> {
  run<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
}

export type HeaderValue = string | readonly string[] | undefined;
/** Node `IncomingHttpHeaders`, a `Headers`-like record, or a plain object: names are matched case-insensitively. */
export type HeaderBag = Readonly<Record<string, HeaderValue>>;

export type InvalidRequestCode =
  | 'IDEMPOTENCY_KEY_REQUIRED' | 'IDEMPOTENCY_KEY_INVALID' | 'BASE_REVISION_INVALID' | 'SYNC_CONTRACT_UNSUPPORTED' | 'BASE_REVISION_NOT_APPLICABLE' | 'REQUEST_NOT_FINGERPRINTABLE';

/** Every way a sync write can end. `toHttpResponse` maps each to exactly one HTTP answer the client classifies correctly. */
export type SyncOutcome =
  | { readonly kind: 'applied'; readonly replayed: boolean; readonly result: StoredResult }
  | { readonly kind: 'conflict'; readonly envelope: ConflictEnvelope }
  | { readonly kind: 'key_reused' }
  | { readonly kind: 'in_flight' }
  | { readonly kind: 'precondition_required' }
  | { readonly kind: 'refused'; readonly httpStatus: number; readonly code: string }
  | { readonly kind: 'invalid_request'; readonly code: InvalidRequestCode };

export interface HttpResponse { readonly status: number; readonly headers: Readonly<Record<string, string>>; readonly body?: unknown }
