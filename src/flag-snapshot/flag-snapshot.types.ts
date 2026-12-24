/**
 * Shared types of the signed flag snapshot consumer (V20.2 s11 follow-up, AH-C4).
 *
 * Structural on purpose: the wire shape is owned by `@kiorly/contracts` (`FlagSnapshotShape`); these types only name what the consumer reads,
 * so a product can feed the consumer without importing the contracts types. No Nest, no Prisma, no import from another package directory.
 */

/**
 * UNMANAGED: no control plane configured and no snapshot (nothing is expected to refresh anything).
 * COLD: managed (control plane configured) but no usable snapshot or cache.
 * FRESH / STALE: snapshot younger / older than the stale alert threshold (still served, fail-static).
 * EXPIRED: older than the configured maximum staleness; launch-locked flags are held OFF, ordinary flags keep their last values.
 */
export type SnapshotCacheState = 'UNMANAGED' | 'COLD' | 'FRESH' | 'STALE' | 'EXPIRED';
export type SnapshotRefreshSource = 'startup' | 'poll' | 'webhook' | 'manual';

export interface SnapshotFlagValues {
  global?: 'OFF';
  markets?: Record<string, 'OFF'>;
  orgs?: Record<string, 'OFF'>;
}

export interface SnapshotFlag {
  key: string;
  class?: string;
  scopes?: readonly string[];
  dependsOn?: readonly string[];
  launchLocked?: boolean;
  gateSatisfied?: boolean;
  values: SnapshotFlagValues;
  expiresAt?: string;
  [extra: string]: unknown;
}

export interface FlagSnapshot {
  product: string;
  version: number;
  generatedAt: string;
  flags: SnapshotFlag[];
  signature: string;
}

/** One persisted last-known-good record. `payload` is the signed snapshot exactly as received. */
export const CACHE_SCHEMA_VERSION = 1 as const;
export interface StoredFlagSnapshot {
  schemaVersion: typeof CACHE_SCHEMA_VERSION;
  product: string;
  etag: string | null;
  payload: unknown;
  /** ISO time of the last successful contact (200 or 304): the age anchor for every staleness bound. */
  fetchedAt: string;
  lastAttemptAt: string;
  lastError: string | null;
}

/**
 * Storage port (the extension point). A product binds ONE implementation: {@link FileFlagSnapshotStore} (atomic file on a persistent volume),
 * {@link createDbFlagSnapshotStore} (its own table, mapped by three callbacks) or {@link MemoryFlagSnapshotStore} (tests, embedders).
 * The consumer re-verifies the signature of whatever `load` returns, so a store is never trusted.
 */
export interface FlagSnapshotStore {
  /** The persisted record, or null when there is none. May throw on an unreadable record: the consumer then starts COLD. */
  load(): Promise<StoredFlagSnapshot | null>;
  /** Replaces the persisted record. Failures are survivable: the verified snapshot keeps serving from memory. */
  save(record: StoredFlagSnapshot): Promise<void>;
  /**
   * Optional cheap confirmation (a 304, or a failed attempt): move the age anchor / diagnostics without rewriting the payload.
   * When absent the consumer calls `save` with the full record instead.
   */
  touch?(patch: { fetchedAt?: string; lastAttemptAt: string; lastError: string | null }): Promise<void>;
}

export type SnapshotLogLevel = 'log' | 'warn';
export type SnapshotLog = (level: SnapshotLogLevel, message: string) => void;

/** Signing and verification port. The default is the one in `@kiorly/contracts`. */
export interface FlagSnapshotCrypto {
  /** Headers of the signed GET (`X-Kiorly-Product-Key`, timestamp, nonce, signature). The secret is never a header. */
  signRequest(input: { productKey: string; secret: string; method: string; path: string; timestamp: string; nonce: string }): Record<string, string>;
  /** True only when the snapshot's `signature` is the HMAC of its canonical JSON under `secret`. */
  verifySnapshot(secret: string, snapshot: FlagSnapshot): boolean;
}

/** Injectable runtime: the clock, the network and the log sink (so tests never touch real time or network). */
export interface FlagSnapshotRuntime {
  fetch?: typeof fetch;
  /** Epoch milliseconds; drives ages, breaker deadlines and persisted timestamps. */
  now?: () => number;
  newNonce?: () => string;
  log?: SnapshotLog;
  crypto?: FlagSnapshotCrypto;
}

export type ExpiredOffHold = 'always' | 'outage' | 'never';
export type PollBackoff = 'breaker' | 'exponential';

export interface FlagSnapshotConsumerConfig {
  product: string;
  /** Control plane base URL without a trailing slash; null = UNMANAGED (no polling). */
  controlPlaneUrl: string | null;
  snapshotPath: string;
  productKey: string;
  /** Never logged, never defaulted here. Null = the poll fails closed and a persisted copy cannot be verified (so it is ignored). */
  secret: string | null;
  pollMs: number;
  staleMs: number;
  /** Age after which launch-locked flags are held OFF; null = unbounded. */
  maxStaleMs: number | null;
  /** Opt-in longer bound for already-satisfied, non-MFA-gated launch-locked flags; null = no extension. Must be above `maxStaleMs`. */
  gateSatisfiedMaxStaleMs: number | null;
  /** Hard validity: reads past it are counted (`expiredHeldReads`); values stay last-known. Null = not counted. */
  hardValidityMs: number | null;
  timeoutMs: number;
  /** Operator override (`KIORLY_FLAGS_ACCEPT_VERSION_RESET=<product>`): accept a lower version once. */
  acceptVersionReset: boolean;
  /** Market the product runs in; used by {@link FlagSnapshotConsumer.blocks}. */
  market?: string;
  /** Whether an OFF is lifted on this process's clock when its `expiresAt` passes. `always`: never; `outage`: never while STALE/EXPIRED; `never`: contracts-evaluator parity. */
  expiredOffHold: ExpiredOffHold;
  breakerThreshold: number;
  breakerProbeMs: number;
  /** `breaker`: after `breakerThreshold` failures probe every `breakerProbeMs`. `exponential`: 5 s doubling to 5 min (every failure delays the next poll). */
  backoff: PollBackoff;
  /** Structural validation level. `true` (default): every flag entry must carry boolean `launchLocked`/`gateSatisfied`, `dependsOn` and `values`; `false`: only `key` and `values` (the Clinic / Radiology / Dental rule). */
  strictShape: boolean;
  /** Break-glass: flag keys forced OFF at global scope by an operator (names only). Never widens anything. */
  localOff: ReadonlySet<string>;
}
