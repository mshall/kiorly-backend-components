/**
 * Shared signed flag snapshot consumer with a persisted last-known-good (LKG) cache (V20.2 s11 follow-up, AH-C4).
 *
 * ONE implementation of what Clinic, Radiology, Dental, Pharmacy, Lab and provider-services each kept a copy of. A product binds a storage
 * port (file, its own table, or memory), a clock and a fetch, and keeps only its own evaluation glue and storage mapping.
 *
 * Behaviour (every rule fails closed, never open; each is pinned by `flag-snapshot.contract.unit.spec.ts`):
 *  - the poll fetches the signed product snapshot (HMAC product-key GET, ETag / 304, default 30 s) and persists only snapshots whose signature verifies;
 *    a failed poll keeps the last-known-good copy (fail-static);
 *  - cacheState UNMANAGED / COLD / FRESH / STALE / EXPIRED; bounded staleness (default 24 h, 0 = unbounded): beyond it launch-locked flags are held OFF while
 *    ordinary flags keep their last-known values; a cold start holds launch-locked flags OFF;
 *  - a persisted copy or a response that fails signature verification is ignored (COLD / last-known kept); with no secret a persisted copy cannot be verified and is ignored;
 *  - anti-rollback: a validly signed snapshot with a LOWER version than the applied one is refused (counted, LKG kept); equal is idempotent; a lower one is accepted
 *    only through `acceptVersionReset` (operator override `KIORLY_FLAGS_ACCEPT_VERSION_RESET=<product>`, logged);
 *  - sticky OFF: an OFF whose `expiresAt` passed is never lifted on this process's clock (`expiredOffHold`): it stays OFF until a newer verified snapshot lifts it;
 *  - poll circuit breaker: after 3 consecutive failures, polls back off to one probe every 5 minutes (or exponential 5 s to 5 min); any success closes it;
 *  - opt-in extension: already-satisfied, non-MFA-gated launch-locked flags may stay open past the base bound up to `gateSatisfiedMaxStaleMs`; it only declines to close;
 *  - `meta()` / logs carry state, versions, ages and counts only: never flag payloads, org ids, request headers, secrets or PHI.
 *
 * Extension points: storage port ({@link FlagSnapshotStore}), runtime (clock, fetch, nonce, log, crypto), classifiers (`isMfaGated`, `isLaunchLockedDefault`,
 * `coldOrdinary`, `codeDefaults`) and `onChange` / `onStaleAlert` listeners (audit, alerting stay in the product).
 */
import { randomUUID } from 'node:crypto';
import { evaluateFlag, type CodeDefaults, type EvalContext, type FlagDecision, type FlagReason, type FlagSnapshotShape } from '@kiorly/contracts';
import { catalogueColdOrdinary, catalogueIsLaunchLocked, catalogueIsMfaGated, contractsFlagSnapshotCrypto } from './flag-snapshot.crypto';
import { BACKOFF_BASE_MS, BACKOFF_MAX_MS } from './flag-snapshot.config';
import { validateSnapshotShape } from './flag-snapshot.shape';
import {
  CACHE_SCHEMA_VERSION,
  type FlagSnapshot,
  type FlagSnapshotConsumerConfig,
  type FlagSnapshotRuntime,
  type FlagSnapshotStore,
  type SnapshotCacheState,
  type SnapshotFlag,
  type SnapshotLogLevel,
  type SnapshotRefreshSource,
  type StoredFlagSnapshot,
} from './flag-snapshot.types';

const ALERT_REPEAT_MS = 30 * 60 * 1000;

export interface SnapshotMeta {
  managed: boolean;
  product: string;
  version: number | null;
  generatedAt: string | null;
  /** ISO time of the last successful contact with the control plane (200 or 304). */
  fetchedAt: string | null;
  ageSeconds: number | null;
  /** Older than the stale alert threshold (STALE or EXPIRED) while a control plane is configured. */
  stale: boolean;
  cacheState: SnapshotCacheState;
  /** True when launch-locked flags are held OFF: managed cold start (COLD) or beyond the bound (EXPIRED). */
  launchLockedHeldOff: boolean;
  launchLockedHeldOffReads: number;
  maxStaleSeconds: number | null;
  gateSatisfiedMaxStaleSeconds: number | null;
  staleAfterSeconds: number;
  pollSeconds: number;
  breakerThreshold: number;
  breakerProbeSeconds: number;
  breakerOpen: boolean;
  refreshOk: number;
  refreshNotModified: number;
  refreshFailed: number;
  consecutiveFailures: number;
  servedStaleReads: number;
  lastError: string | null;
  /** Validly signed snapshots refused because their version was lower than the applied one (anti-rollback). */
  rejectedRollback: number;
  /** Bodies (fetched or persisted) refused for a missing or invalid signature since start. */
  rejectedSignature: number;
  restored: number;
  restoreRejected: number;
  persistFailed: number;
  coldDefaultReads: number;
  /** Reads served after the hard validity (values stay last-known). */
  expiredHeldReads: number;
}

/** Flat, PHI-free metric record for logs and scrapers; 1/0 for booleans, null for "not applicable". */
export interface FlagSnapshotMetrics {
  managed: number;
  cacheState: SnapshotCacheState;
  version: number | null;
  ageSeconds: number | null;
  refreshOk: number;
  refreshFailed: number;
  consecutiveFailures: number;
  servedStaleReads: number;
  launchLockedHeldOff: number;
  launchLockedHeldOffReads: number;
  breakerOpen: number;
  maxStaleSeconds: number | null;
  rejectedRollback: number;
  rejectedSignature: number;
  coldDefaultReads: number;
  expiredHeldReads: number;
}

export type SnapshotDecisionReason = FlagReason | 'unmanaged' | 'cold_no_snapshot' | 'cold_default' | 'launch_locked_held_off' | 'local_off';

export interface SnapshotEvalContext extends Omit<EvalContext, 'now'> {
  now?: number | Date;
}

export interface SnapshotFlagDecision extends Omit<FlagDecision, 'reason'> {
  reason: SnapshotDecisionReason;
  launchLocked: boolean;
  /** True when this consumer has authority (managed). False on UNMANAGED: the answer must not be mistaken for an OFF decision. */
  enforced: boolean;
  /** True when the flag is OFF because of the launch-locked hold (COLD or EXPIRED). */
  heldOff: boolean;
}

export type SnapshotChangeListener = (prev: FlagSnapshot | null, next: FlagSnapshot, source: SnapshotRefreshSource) => void | Promise<void>;

export interface FlagSnapshotConsumerOptions {
  store: FlagSnapshotStore;
  config: FlagSnapshotConsumerConfig;
  runtime?: FlagSnapshotRuntime;
  /** MFA-gated flags are human-only and never held open past the base bound. Default: the contracts catalogue. */
  isMfaGated?: (key: string) => boolean;
  /** Code default of the launch lock for a key the snapshot does not carry. Default: the contracts catalogue (or `codeDefaults` when given). */
  isLaunchLockedDefault?: (key: string) => boolean;
  /** COLD start: true = an ordinary flag that evaluates ON until a snapshot exists. Default: the contracts catalogue (Module / AI, no launch lock, no org scope). */
  coldOrdinary?: (key: string) => boolean;
  /** When given, a COLD evaluation delegates to the contracts evaluator with these code defaults (Pharmacy / Lab: ON, launch-locked OFF) instead of the closed cold rule. */
  codeDefaults?: CodeDefaults;
}

class SnapshotRefreshError extends Error {}
// name-based on purpose: a DOMException from AbortSignal.timeout is not `instanceof Error` across realms (jest, vm contexts)
const isTimeoutLike = (e: unknown): boolean => ['TimeoutError', 'AbortError'].includes((e as { name?: string } | null)?.name ?? '');
const isLaunchLockedClass = (cls: unknown): boolean => typeof cls === 'string' && cls.toUpperCase().replace(/[^A-Z]/g, '') === 'LAUNCHLOCKED';

export class FlagSnapshotConsumer {
  private readonly store: FlagSnapshotStore;
  private readonly config: FlagSnapshotConsumerConfig;
  private readonly runtime: FlagSnapshotRuntime;
  private readonly isMfaGated: (key: string) => boolean;
  private readonly isLaunchLockedDefault: (key: string) => boolean;
  private readonly coldOrdinary: (key: string) => boolean;
  private readonly codeDefaults?: CodeDefaults;

  private snapshot: FlagSnapshot | null = null;
  private byKey = new Map<string, SnapshotFlag>();
  private etag: string | null = null;
  private fetchedAt: number | null = null;
  private lastError: string | null = null;
  private readonly startedAt: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private refreshing: Promise<boolean> | null = null;
  private lastState: SnapshotCacheState | null = null;
  private nextProbeAt = 0;
  private lastAlertAt = 0;
  private evalCache: { src: FlagSnapshot; held: boolean; value: FlagSnapshot } | null = null;
  private effCache: { src: FlagSnapshot; key: string; value: FlagSnapshot } | null = null;
  private readonly changeListeners: SnapshotChangeListener[] = [];
  private readonly staleListeners: Array<(meta: SnapshotMeta) => void> = [];

  private refreshOk = 0;
  private refreshNotModified = 0;
  private refreshFailed = 0;
  private consecutiveFailures = 0;
  private servedStaleReads = 0;
  private launchLockedHeldOffReads = 0;
  private rejectedRollback = 0;
  private rejectedSignature = 0;
  private restored = 0;
  private restoreRejected = 0;
  private persistFailed = 0;
  private coldDefaultReads = 0;
  private expiredHeldReads = 0;

  constructor(options: FlagSnapshotConsumerOptions) {
    this.store = options.store;
    this.config = options.config;
    this.runtime = options.runtime ?? {};
    this.codeDefaults = options.codeDefaults;
    this.isMfaGated = options.isMfaGated ?? catalogueIsMfaGated;
    this.isLaunchLockedDefault =
      options.isLaunchLockedDefault ?? (options.codeDefaults ? (k) => options.codeDefaults?.[k]?.launchLocked === true : catalogueIsLaunchLocked);
    this.coldOrdinary = options.coldOrdinary ?? ((k) => catalogueColdOrdinary(k));
    this.startedAt = this.now();
  }

  // ---- runtime ports -------------------------------------------------------------------------------------------

  private now(): number {
    return this.runtime.now ? this.runtime.now() : Date.now();
  }
  private emit(level: SnapshotLogLevel, message: string): void {
    if (this.runtime.log) this.runtime.log(level, message);
    else if (level === 'warn') console.warn(`[flag-snapshot] ${message}`);
    else console.log(`[flag-snapshot] ${message}`);
  }
  private crypto() {
    return this.runtime.crypto ?? contractsFlagSnapshotCrypto;
  }

  // ---- configuration reads -------------------------------------------------------------------------------------

  get product(): string {
    return this.config.product;
  }
  controlPlaneUrl(): string | null {
    return this.config.controlPlaneUrl;
  }
  /** True when this deployment takes flag authority from Kiorly (control plane configured, or a verified snapshot exists). */
  isManaged(): boolean {
    return this.snapshot != null || this.config.controlPlaneUrl != null;
  }

  // ---- lifecycle -----------------------------------------------------------------------------------------------

  /** Loads the persisted LKG copy (signature-verified) without touching the network. */
  async loadPersisted(): Promise<boolean> {
    let row: StoredFlagSnapshot | null;
    try {
      row = await this.store.load();
    } catch {
      this.emit('warn', 'Could not load the persisted flag snapshot; starting without a cache');
      return this.restoreFailed(false);
    }
    if (!row) return this.restoreFailed(false);
    const product = this.config.product;
    if (row.product !== product) return this.restoreFailed(true, 'Persisted flag snapshot belongs to another product; ignoring the cache');
    const shapeError = validateSnapshotShape(row.payload, product, this.config.strictShape);
    if (shapeError) return this.restoreFailed(true, `Persisted flag snapshot is invalid (${shapeError}); ignoring the cache`);
    const snap = row.payload as FlagSnapshot;
    const secret = this.config.secret;
    if (!secret) return this.restoreFailed(true, 'Persisted flag snapshot cannot be verified without the flags secret; ignoring the cache');
    if (!this.crypto().verifySnapshot(secret, snap)) {
      this.rejectedSignature++;
      return this.restoreFailed(true, 'Persisted flag snapshot failed signature verification; ignoring the cache');
    }
    const fetchedAt = Date.parse(row.fetchedAt);
    if (!Number.isFinite(fetchedAt)) return this.restoreFailed(true, 'Persisted flag snapshot has no valid fetchedAt; ignoring the cache');
    // Only the signature-verified payload and the age anchor are trusted from storage. Free-text diagnostics (lastError) and a malformed ETag are never loaded.
    const safeEtag = row.etag && /^[\x21-\x7e]{1,256}$/.test(row.etag) ? row.etag : null;
    this.setCurrent(snap, safeEtag, fetchedAt);
    this.lastError = null;
    this.restored++;
    this.logTransition();
    return true;
  }

  private restoreFailed(rejected: boolean, warn?: string): false {
    if (rejected) this.restoreRejected++;
    if (warn) this.emit('warn', warn);
    if (this.lastState === null) this.lastState = this.cacheState(); // baseline so the first refresh logs COLD -> FRESH
    return false;
  }

  /** Loads the cache, then starts polling when a control plane is configured. The product decides whether to call it (for example not under test). */
  async init(): Promise<void> {
    await this.loadPersisted();
    this.startPolling();
  }

  /** Starts the poll timer (and one startup refresh) when a control plane is configured. Safe to call twice. */
  startPolling(): void {
    if (this.timer || !this.config.controlPlaneUrl) return;
    void this.refresh('startup');
    this.timer = setInterval(() => void this.tick(), this.config.pollMs);
    this.timer.unref?.();
  }

  stopPolling(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // ---- change and alert hooks (audit, alerting and reactions stay in the product) -------------------------------

  /** Subscribe to applied snapshot changes (a new version). Listener errors are logged and never fail the refresh. */
  onChange(listener: SnapshotChangeListener): void {
    this.changeListeners.push(listener);
  }

  onStaleAlert(listener: (meta: SnapshotMeta) => void): void {
    this.staleListeners.push(listener);
  }

  /** Stale alert hook: calls the listeners (throttled to once per 30 min) when a control plane is configured and the snapshot is older than `staleMs`. */
  checkStale(now = this.now()): boolean {
    if (!this.config.controlPlaneUrl || !this.isStale(now)) return false;
    if (now - this.lastAlertAt < ALERT_REPEAT_MS) return true;
    this.lastAlertAt = now;
    const m = this.meta(now);
    for (const l of this.staleListeners) {
      try {
        l(m);
      } catch {
        this.emit('warn', 'flag stale alert listener failed');
      }
    }
    return true;
  }

  private isStale(now: number): boolean {
    return now - (this.fetchedAt ?? this.startedAt) > this.config.staleMs;
  }

  // ---- cache state ---------------------------------------------------------------------------------------------

  /** Cache state at `now` (pure read). No control plane configured and a snapshot present => FRESH: nothing is expected to refresh it, so no bound applies. */
  cacheState(now = this.now()): SnapshotCacheState {
    if (!this.isManaged()) return 'UNMANAGED';
    if (!this.snapshot) return 'COLD';
    if (this.config.controlPlaneUrl == null) return 'FRESH';
    const age = now - (this.fetchedAt ?? this.startedAt);
    const max = this.config.maxStaleMs;
    if (max != null && age > max) return 'EXPIRED';
    return age > this.config.staleMs ? 'STALE' : 'FRESH';
  }

  /** True when a managed deployment has no usable snapshot (cold start with no cache, or older than the bound): launch-locked flags must evaluate OFF. Never true when unmanaged. */
  holdsLaunchLockedOff(now = this.now()): boolean {
    const st = this.cacheState(now);
    return st === 'COLD' || st === 'EXPIRED';
  }

  /**
   * Per-flag form of {@link holdsLaunchLockedOff}. COLD always holds OFF. EXPIRED holds OFF unless the opt-in extension is set, the flag is not MFA-gated,
   * its gate was satisfied in the last-known snapshot, and the snapshot is still within the extended bound. Never opens anything: it can only decline to
   * close a flag the last verified snapshot already had open.
   */
  holdsFlagOff(flag: { key?: string; gateSatisfied?: boolean } | undefined, mfaGated: boolean | undefined, now = this.now()): boolean {
    const st = this.cacheState(now);
    if (st === 'COLD') return true;
    if (st !== 'EXPIRED') return false;
    const ext = this.config.gateSatisfiedMaxStaleMs;
    const mfa = mfaGated ?? (flag?.key ? this.isMfaGated(flag.key) : false);
    if (ext == null || mfa || flag?.gateSatisfied !== true) return true;
    return now - (this.fetchedAt ?? this.startedAt) > ext;
  }

  /** Counts a read answered from a stale or expired cache (counted, never logged per read: no PHI, no noise). */
  noteServedFromCache(now = this.now()): void {
    const st = this.cacheState(now);
    if (st === 'STALE' || st === 'EXPIRED') this.servedStaleReads++;
  }

  /** True when an OFF must not be lifted on this process's clock at `now`. */
  expiredOffHeld(now = this.now()): boolean {
    const mode = this.config.expiredOffHold;
    if (mode === 'always') return true;
    if (mode === 'never') return false;
    const st = this.cacheState(now);
    return st === 'STALE' || st === 'EXPIRED';
  }

  private breakerOpen(): boolean {
    return this.consecutiveFailures >= this.config.breakerThreshold;
  }

  private logTransition(): void {
    const st = this.cacheState();
    if (st === this.lastState) return;
    const prev = this.lastState;
    this.lastState = st;
    if (prev === null && st === 'FRESH') return;
    const line = `flag cache state ${prev ?? '-'} -> ${st} version=${this.snapshot?.version ?? '-'} failures=${this.consecutiveFailures}`;
    if (st === 'FRESH') this.emit('log', `${line} (control plane recovered)`);
    else this.emit('warn', line);
  }

  private setCurrent(snap: FlagSnapshot, etag: string | null, fetchedAt: number): void {
    this.snapshot = snap;
    this.byKey = new Map(snap.flags.map((f) => [f.key, f]));
    this.etag = etag;
    this.fetchedAt = fetchedAt;
    this.evalCache = null;
    this.effCache = null;
  }

  /** Test seam and push entry point: installs a snapshot without network or storage. Does NOT verify: only for tests and for a caller that verified it. */
  setSnapshotForTests(snap: FlagSnapshot | null, etag: string | null = null): void {
    if (!snap) {
      this.snapshot = null;
      this.byKey = new Map();
      this.fetchedAt = null;
      this.etag = null;
      this.evalCache = null;
      this.effCache = null;
      return;
    }
    this.setCurrent(snap, etag, this.now());
  }

  // ---- refresh / poll ------------------------------------------------------------------------------------------

  /** Returns true when the control plane answered with a verified snapshot or 304; false on any failure (LKG kept). Single-flight. Manual and webhook refreshes bypass the breaker. */
  refresh(source: SnapshotRefreshSource = 'manual'): Promise<boolean> {
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.doRefresh(source).finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  /** One poll attempt. While the breaker is open (or the exponential back-off has not elapsed) the network call is skipped. */
  async tick(): Promise<boolean> {
    const now = this.now();
    const skip = this.config.backoff === 'exponential' ? now < this.nextProbeAt : this.breakerOpen() && now < this.nextProbeAt;
    if (skip) {
      this.logTransition();
      this.checkStale(now);
      return false;
    }
    const ok = await this.refresh('poll');
    this.logTransition();
    this.checkStale();
    return ok;
  }

  private versionVerdict(incoming: FlagSnapshot): 'accept' | 'rollback' {
    const current = this.snapshot?.version;
    if (current == null) return 'accept';
    if (incoming.version >= current) return 'accept'; // equal is idempotent: same version, same content
    if (this.config.acceptVersionReset) {
      this.emit('warn', `Flag snapshot version reset accepted by operator override (from ${current} to ${incoming.version})`);
      return 'accept';
    }
    return 'rollback';
  }

  private async doRefresh(source: SnapshotRefreshSource): Promise<boolean> {
    const base = this.config.controlPlaneUrl;
    if (!base) return false;
    const attemptAt = this.now();
    try {
      const secret = this.config.secret;
      if (!secret) throw new SnapshotRefreshError('flag snapshot secret is not configured');
      const product = this.config.product;
      const headers: Record<string, string> = {
        Accept: 'application/json',
        ...this.crypto().signRequest({
          productKey: this.config.productKey,
          secret,
          method: 'GET',
          path: this.config.snapshotPath,
          timestamp: String(this.now()),
          nonce: this.runtime.newNonce ? this.runtime.newNonce() : randomUUID(),
        }),
      };
      if (this.etag) headers['If-None-Match'] = this.etag;

      let res: Response;
      try {
        res = await (this.runtime.fetch ?? globalThis.fetch)(`${base}${this.config.snapshotPath}?product=${encodeURIComponent(product)}`, {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(this.config.timeoutMs),
        });
      } catch (e) {
        throw new SnapshotRefreshError(isTimeoutLike(e) ? 'control plane request timed out' : 'control plane request failed');
      }

      if (res.status === 304) {
        this.fetchedAt = this.now();
        this.lastError = null;
        this.refreshNotModified++;
        this.noteSuccess();
        await this.persistConfirm(attemptAt);
        return true;
      }
      if (!res.ok) throw new SnapshotRefreshError(`control plane responded ${res.status}`);

      let body: unknown;
      try {
        body = await res.json();
      } catch {
        throw new SnapshotRefreshError('invalid snapshot: response is not JSON');
      }
      const shapeError = validateSnapshotShape(body, product, this.config.strictShape);
      if (shapeError) {
        if (shapeError === 'missing signature') this.rejectedSignature++;
        throw new SnapshotRefreshError(`invalid snapshot: ${shapeError}`);
      }
      const snap = body as FlagSnapshot;
      if (!this.crypto().verifySnapshot(secret, snap)) {
        this.rejectedSignature++;
        throw new SnapshotRefreshError('snapshot signature mismatch');
      }

      let verdict: 'accept' | 'rollback';
      try {
        verdict = this.versionVerdict(snap);
      } catch {
        throw new SnapshotRefreshError('snapshot version check failed');
      }
      if (verdict === 'rollback') {
        this.rejectedRollback++;
        throw new SnapshotRefreshError(`snapshot version ${snap.version} is lower than the applied ${this.snapshot?.version}: refused (anti-rollback)`);
      }

      const prev = this.snapshot;
      this.setCurrent(snap, res.headers?.get?.('etag') ?? null, this.now());
      this.lastError = null;
      this.noteSuccess();
      await this.persistCurrent(attemptAt);
      if (!prev || prev.version !== snap.version) await this.notifyChanged(prev, snap, source);
      return true;
    } catch (e) {
      this.lastError = e instanceof SnapshotRefreshError ? e.message : 'flag snapshot refresh failed';
      this.refreshFailed++;
      this.consecutiveFailures++;
      this.nextProbeAt = this.now() + (this.config.backoff === 'exponential' ? this.backoffMs() : this.config.breakerProbeMs);
      this.emit('warn', `Flag snapshot refresh (${source}) failed, keeping last-known: ${this.lastError}`);
      this.logTransition();
      await this.persistFailure(attemptAt);
      return false;
    }
  }

  private backoffMs(): number {
    return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.min(Math.max(this.consecutiveFailures - 1, 0), 16));
  }

  private noteSuccess(): void {
    this.refreshOk++;
    this.consecutiveFailures = 0;
    this.nextProbeAt = 0;
    this.logTransition();
  }

  private async notifyChanged(prev: FlagSnapshot | null, next: FlagSnapshot, source: SnapshotRefreshSource): Promise<void> {
    for (const l of this.changeListeners) {
      try {
        await l(prev, next, source);
      } catch {
        this.emit('warn', 'flag change listener failed');
      }
    }
  }

  // ---- persistence (best effort: a storage problem never turns a confirmed refresh into a failed one) ---------------

  private record(attemptAt: number): StoredFlagSnapshot | null {
    if (!this.snapshot || this.fetchedAt == null) return null;
    return {
      schemaVersion: CACHE_SCHEMA_VERSION,
      product: this.config.product,
      etag: this.etag,
      payload: this.snapshot,
      fetchedAt: new Date(this.fetchedAt).toISOString(),
      lastAttemptAt: new Date(attemptAt).toISOString(),
      lastError: this.lastError,
    };
  }

  private async safely(op: () => Promise<void>): Promise<void> {
    try {
      await op();
    } catch {
      this.persistFailed++;
      this.emit('warn', 'Could not persist the flag snapshot; serving from memory until the cache is writable');
    }
  }

  private async persistCurrent(attemptAt: number): Promise<void> {
    const r = this.record(attemptAt);
    if (r) await this.safely(() => this.store.save(r));
  }

  /** A 304 confirms the cache is still current: move its age anchor so a quiet control plane never ages the cache out (survives a restart too). */
  private async persistConfirm(attemptAt: number): Promise<void> {
    if (!this.snapshot || this.fetchedAt == null) return;
    const patch = { fetchedAt: new Date(this.fetchedAt).toISOString(), lastAttemptAt: new Date(attemptAt).toISOString(), lastError: null };
    if (this.store.touch) await this.safely(() => this.store.touch!(patch));
    else await this.persistCurrent(attemptAt);
  }

  private async persistFailure(attemptAt: number): Promise<void> {
    if (!this.snapshot) return;
    if (this.store.touch) await this.safely(() => this.store.touch!({ lastAttemptAt: new Date(attemptAt).toISOString(), lastError: this.lastError }));
    else await this.persistCurrent(attemptAt);
  }

  // ---- reads ---------------------------------------------------------------------------------------------------

  getFlag(key: string): SnapshotFlag | undefined {
    return this.byKey.get(key);
  }

  getSnapshot(): FlagSnapshot | null {
    return this.snapshot;
  }

  /** True when the snapshot marks the key launch-locked (or the code default does). */
  isLaunchLocked(key: string): boolean {
    const flag = this.byKey.get(key);
    if (flag) return flag.launchLocked === true || isLaunchLockedClass(flag.class);
    return this.isLaunchLockedDefault(key);
  }

  /** The snapshot with every `expiresAt` removed while an OFF must stay OFF on this clock: the contracts evaluator then never lifts it. The signed payload is untouched. */
  private evaluatorSnapshot(now: number): FlagSnapshot | null {
    if (!this.snapshot) return null;
    const held = this.expiredOffHeld(now);
    if (!held) return this.snapshot;
    if (this.evalCache && this.evalCache.src === this.snapshot && this.evalCache.held === held) return this.evalCache.value;
    const value = { ...this.snapshot, flags: this.snapshot.flags.map(({ expiresAt: _expiresAt, ...rest }) => rest) } as unknown as FlagSnapshot;
    this.evalCache = { src: this.snapshot, held, value };
    return value;
  }

  /**
   * The snapshot as a plain evaluator should see it (for a product that keeps its own evaluator, as Clinic does): fresh = the stored one untouched;
   * sticky OFFs per `expiredOffHold`; once EXPIRED, held launch-locked flags are closed (`launchLocked: true, gateSatisfied: false`), honouring the opt-in extension.
   * Returns a copy; never mutates the stored snapshot; never opens anything.
   */
  effectiveSnapshot(now = this.now()): FlagSnapshot | null {
    if (!this.snapshot) return null;
    const state = this.cacheState(now);
    const strip = this.expiredOffHeld(now);
    const close = state === 'EXPIRED';
    if (!strip && !close) return this.snapshot;
    const key = `${strip}:${close}:${close ? Math.floor(now / 60_000) : '-'}:${this.fetchedAt ?? '-'}`;
    if (this.effCache && this.effCache.src === this.snapshot && this.effCache.key === key) return this.effCache.value;
    const flags = this.snapshot.flags.map((f) => {
      let out: SnapshotFlag = f;
      if (strip && f.expiresAt !== undefined) {
        const { expiresAt: _drop, ...rest } = f;
        out = rest as SnapshotFlag;
      }
      if (close && (out.launchLocked ?? this.isLaunchLockedDefault(out.key)) && this.holdsFlagOff(out, this.isMfaGated(out.key), now)) {
        out = { ...out, launchLocked: true, gateSatisfied: false };
      }
      return out;
    });
    const value = { ...this.snapshot, flags };
    this.effCache = { src: this.snapshot, key, value };
    return value;
  }

  /**
   * Restriction-only read for a product that keeps its own flag rows (Radiology / Dental): true when the control plane (through this cache) switches the
   * flag OFF. `launchLocked` may come from the product's own manifest. It never turns anything on. Pure memory read.
   */
  blocks(key: string, opts: { launchLocked?: boolean; market?: string; now?: number } = {}): boolean {
    const now = opts.now ?? this.now();
    this.noteServedFromCache(now);
    if (this.config.localOff.has(key)) return true;
    const f = this.byKey.get(key);
    const locked = opts.launchLocked === true || f?.launchLocked === true;
    if (locked && this.holdsFlagOff(f ?? { key }, this.isMfaGated(key), now)) return true;
    if (!f) return false;
    // an OFF is never lifted on this clock: `expiresAt` is the origin's to enforce, and a lifted OFF arrives as a newer verified snapshot
    if (f.values.global === 'OFF') return true;
    const market = (opts.market ?? this.config.market)?.toUpperCase();
    if (market && Object.entries(f.values.markets ?? {}).some(([m, v]) => m.toUpperCase() === market && v === 'OFF')) return true;
    return locked && f.gateSatisfied !== true;
  }

  /**
   * Evaluates a flag against the verified snapshot with the LKG rules:
   *  - break-glass `localOff` keys are OFF at once (names only, can only narrow);
   *  - UNMANAGED: no authority; `enforced=false`, `enabled=false` (defer to the local evaluator, never grants here);
   *  - COLD: fails closed (`cold_no_snapshot`), launch-locked held OFF; ordinary flags answer ON (`cold_default`), or the code defaults when `codeDefaults` is set;
   *  - FRESH / STALE: the shared contracts evaluator over the snapshot (any-OFF-wins, entitlement, gate, dependencies), sticky OFFs per `expiredOffHold`;
   *  - EXPIRED: ordinary flags keep their last-known values; held launch-locked flags are forced OFF.
   */
  evaluate(key: string, ctx: SnapshotEvalContext = {}): SnapshotFlagDecision {
    const nowMs = typeof ctx.now === 'number' ? ctx.now : ctx.now instanceof Date ? ctx.now.getTime() : this.now();
    const state = this.cacheState(nowMs);
    const launchLocked = this.isLaunchLocked(key);
    if (this.config.localOff.has(key)) return { key, enabled: false, reason: 'local_off', scope: 'global', launchLocked, enforced: true, heldOff: false };
    if (state === 'UNMANAGED') return { key, enabled: false, reason: 'unmanaged', launchLocked, enforced: false, heldOff: false };

    if (state === 'COLD' || !this.snapshot) {
      if (this.codeDefaults) {
        const base = evaluateFlag(null, key, { ...ctx, now: nowMs }, this.codeDefaults);
        const heldOff = !base.enabled && launchLocked;
        if (heldOff) this.launchLockedHeldOffReads++;
        return { ...base, launchLocked, enforced: true, heldOff };
      }
      if (this.coldOrdinary(key)) {
        this.coldDefaultReads++;
        return { key, enabled: true, reason: 'cold_default', launchLocked: false, enforced: true, heldOff: false };
      }
      if (launchLocked) this.launchLockedHeldOffReads++;
      return { key, enabled: false, reason: 'cold_no_snapshot', launchLocked, enforced: true, heldOff: launchLocked };
    }

    if (state === 'STALE' || state === 'EXPIRED') this.servedStaleReads++;
    if (this.config.hardValidityMs != null && nowMs - (this.fetchedAt ?? this.startedAt) > this.config.hardValidityMs) this.expiredHeldReads++;
    const base = evaluateFlag(this.evaluatorSnapshot(nowMs) as unknown as FlagSnapshotShape, key, { ...ctx, now: nowMs }, this.codeDefaults);
    const flag = this.byKey.get(key);
    const heldOff = state === 'EXPIRED' && launchLocked && this.holdsFlagOff(flag ?? { key }, this.isMfaGated(key), nowMs);
    if (!heldOff) return { ...base, launchLocked, enforced: true, heldOff: false };

    this.launchLockedHeldOffReads++;
    if (!base.enabled) return { ...base, launchLocked: true, enforced: true, heldOff: true };
    return { key, enabled: false, reason: 'launch_locked_held_off', launchLocked: true, enforced: true, heldOff: true };
  }

  /** Convenience boolean: false unless a verified snapshot currently enables the flag (UNMANAGED included). */
  isEnabled(key: string, ctx: SnapshotEvalContext = {}): boolean {
    return this.evaluate(key, ctx).enabled;
  }

  // ---- observability (PHI-free: state, versions, timestamps and counts only) -------------------------------------

  meta(now = this.now()): SnapshotMeta {
    const state = this.cacheState(now);
    const ageMs = this.fetchedAt != null ? Math.max(0, now - this.fetchedAt) : null;
    const max = this.config.maxStaleMs;
    const ext = this.config.gateSatisfiedMaxStaleMs;
    return {
      managed: this.isManaged(),
      product: this.config.product,
      version: this.snapshot?.version ?? null,
      generatedAt: this.snapshot?.generatedAt ?? null,
      fetchedAt: this.fetchedAt != null ? new Date(this.fetchedAt).toISOString() : null,
      ageSeconds: ageMs == null ? null : Math.floor(ageMs / 1000),
      stale: this.config.controlPlaneUrl != null && this.isStale(now),
      cacheState: state,
      launchLockedHeldOff: state === 'COLD' || state === 'EXPIRED',
      launchLockedHeldOffReads: this.launchLockedHeldOffReads,
      maxStaleSeconds: max == null ? null : Math.floor(max / 1000),
      gateSatisfiedMaxStaleSeconds: ext == null ? null : Math.floor(ext / 1000),
      staleAfterSeconds: Math.floor(this.config.staleMs / 1000),
      pollSeconds: Math.floor(this.config.pollMs / 1000),
      breakerThreshold: this.config.breakerThreshold,
      breakerProbeSeconds: Math.floor(this.config.breakerProbeMs / 1000),
      breakerOpen: this.breakerOpen(),
      refreshOk: this.refreshOk,
      refreshNotModified: this.refreshNotModified,
      refreshFailed: this.refreshFailed,
      consecutiveFailures: this.consecutiveFailures,
      servedStaleReads: this.servedStaleReads,
      lastError: this.lastError,
      rejectedRollback: this.rejectedRollback,
      rejectedSignature: this.rejectedSignature,
      restored: this.restored,
      restoreRejected: this.restoreRejected,
      persistFailed: this.persistFailed,
      coldDefaultReads: this.coldDefaultReads,
      expiredHeldReads: this.expiredHeldReads,
    };
  }

  metrics(now = this.now()): FlagSnapshotMetrics {
    const m = this.meta(now);
    return {
      managed: m.managed ? 1 : 0,
      cacheState: m.cacheState,
      version: m.version,
      ageSeconds: m.ageSeconds,
      refreshOk: m.refreshOk,
      refreshFailed: m.refreshFailed,
      consecutiveFailures: m.consecutiveFailures,
      servedStaleReads: m.servedStaleReads,
      launchLockedHeldOff: m.launchLockedHeldOff ? 1 : 0,
      launchLockedHeldOffReads: m.launchLockedHeldOffReads,
      breakerOpen: m.breakerOpen ? 1 : 0,
      maxStaleSeconds: m.maxStaleSeconds,
      rejectedRollback: m.rejectedRollback,
      rejectedSignature: m.rejectedSignature,
      coldDefaultReads: m.coldDefaultReads,
      expiredHeldReads: m.expiredHeldReads,
    };
  }
}
