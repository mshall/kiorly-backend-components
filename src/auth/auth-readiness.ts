/**
 * E2-T2 (risk 4, identity fail-closed): readiness of the keys that verify access tokens.
 *
 * Everything here is pure or takes its clock, fetch and timers as arguments: nothing reads env, `Date.now()` or the network by itself, so the
 * answers are fully determined by the injected inputs. Nothing is wired by importing this file; a service opts in by providing `AUTH_READINESS`
 * (see `JoseTokenVerifier` options and `AuthModule`). Without that provider every existing role behaves exactly as before.
 *
 * Fail closed: the only way to be READY is a recent good key fetch for EVERY configured issuer. Failure, silence (a dead refresh loop) and an
 * empty key set all end in "not ready", and past the hard expiry in `AUTH_UNAVAILABLE` (503) for authenticated calls. Recovery needs no restart.
 */

export const AUTH_READINESS = 'KX_AUTH_READINESS';
export const AUTH_UNAVAILABLE_CODE = 'AUTH_UNAVAILABLE';

export type AuthKeyState = 'WARMING' | 'READY' | 'DEGRADED' | 'UNAVAILABLE';

/** Typed "the verification keys cannot be trusted right now" signal. Never carries the cause, an issuer URL or key detail. */
export class AuthUnavailableError extends Error {
  readonly code = AUTH_UNAVAILABLE_CODE;
  constructor() {
    super('Token verification is temporarily unavailable');
    this.name = 'AuthUnavailableError';
  }
}

/** By code as well as by class: the package can be loaded twice in one process and `instanceof` would then miss. */
export function isAuthUnavailableError(e: unknown): boolean {
  return e instanceof AuthUnavailableError || (typeof e === 'object' && e !== null && (e as { code?: unknown }).code === AUTH_UNAVAILABLE_CODE);
}

/**
 * Applied ONLY to errors thrown while fetching keys, never to the outcome of a signature check. A token problem (expired, bad signature, wrong claims,
 * unknown `kid`, malformed) is never an outage: it stays a 401. Anything that is not an Error object is not an outage either.
 */
export function isKeyUnavailableError(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const code = (e as { code?: unknown }).code;
  if (typeof code === 'string' && code.startsWith('ERR_J')) {
    if (code === 'ERR_JWKS_TIMEOUT' || code === 'ERR_JWKS_INVALID') return true;
    if (code === 'ERR_JOSE_GENERIC') return /JSON Web Key Set|JWKS/i.test(e.message);
    return false; // ERR_JWT_*, ERR_JWS_*, ERR_JWKS_NO_MATCHING_KEY, ERR_JOSE_ALG_NOT_ALLOWED, ...: the token is at fault
  }
  return true; // network-level failure (fetch failed, ECONNREFUSED, abort) while reaching the issuer
}

/** One place that derives the key-set URLs, shared by the verifier and the warm-up so they can never probe a different endpoint than they verify with. */
export function issuerJwksUrls(c: { oidcIssuer: string; oidcPrivilegedIssuer?: string }): { access: string; privileged?: string } {
  const out: { access: string; privileged?: string } = { access: `${c.oidcIssuer.replace(/\/$/, '')}/jwks` };
  if (c.oidcPrivilegedIssuer) out.privileged = `${c.oidcPrivilegedIssuer.replace(/\/$/, '')}/.well-known/jwks.json`;
  return out;
}

export interface AuthKeyReadinessOptions {
  /** Names of every issuer whose keys must be good, for example `access` and `privileged`. At least one. */
  issuers: string[];
  /** Past this age without a good fetch the issuer is UNAVAILABLE and authenticated calls are refused. Must be a positive finite number. */
  hardExpiryMs: number;
  /** Injected clock (milliseconds). */
  now: () => number;
}

export interface AuthKeySnapshot {
  state: AuthKeyState;
  hardExpiryMs: number;
  issuers: Record<string, { state: AuthKeyState; lastOkAgeMs: number | null; consecutiveFailures: number }>;
}

export class AuthKeyReadiness {
  private readonly names: string[];
  private readonly hardExpiryMs: number;
  private readonly now: () => number;
  private readonly startedAt: number;
  private readonly lastOk = new Map<string, number>();
  private readonly failures = new Map<string, number>();

  constructor(o: AuthKeyReadinessOptions) {
    if (!Array.isArray(o.issuers) || o.issuers.length === 0) throw new Error('AuthKeyReadiness needs at least one issuer');
    if (!Number.isFinite(o.hardExpiryMs) || o.hardExpiryMs <= 0) throw new Error('AuthKeyReadiness hardExpiryMs must be a positive finite number');
    this.names = [...o.issuers];
    this.hardExpiryMs = o.hardExpiryMs;
    this.now = o.now;
    this.startedAt = o.now();
    for (const n of this.names) this.failures.set(n, 0);
  }

  recordSuccess(issuer: string): void {
    if (!this.failures.has(issuer)) return;
    this.lastOk.set(issuer, this.now());
    this.failures.set(issuer, 0);
  }

  recordFailure(issuer: string): void {
    if (!this.failures.has(issuer)) return;
    this.failures.set(issuer, (this.failures.get(issuer) ?? 0) + 1);
  }

  private issuerState(name: string): AuthKeyState {
    const ok = this.lastOk.get(name);
    // WARMING is a bounded cold-start grace, never an unbounded state: with no good probe yet the clock runs from the start of this object,
    // so cached keys are trusted for at most hardExpiryMs whether or not an issuer was ever probed successfully.
    if (ok === undefined) return this.now() - this.startedAt >= this.hardExpiryMs ? 'UNAVAILABLE' : 'WARMING';
    if (this.now() - ok >= this.hardExpiryMs) return 'UNAVAILABLE';
    return (this.failures.get(name) ?? 0) > 0 ? 'DEGRADED' : 'READY';
  }

  /** State of one issuer (UNAVAILABLE for a name that is not configured: fail closed). */
  issuerStateOf(name: string): AuthKeyState {
    return this.failures.has(name) ? this.issuerState(name) : 'UNAVAILABLE';
  }

  state(): AuthKeyState {
    const states = this.names.map((n) => this.issuerState(n));
    if (states.includes('UNAVAILABLE')) return 'UNAVAILABLE';
    if (states.includes('WARMING')) return 'WARMING';
    if (states.includes('DEGRADED')) return 'DEGRADED';
    return 'READY';
  }

  /** The only "healthy" answer: every issuer has a recent good fetch and no failure since. */
  isReady(): boolean {
    return this.state() === 'READY';
  }

  /** Throws `AuthUnavailableError` past the hard expiry. WARMING and DEGRADED are allowed: verification fetches or reuses keys itself and a failure maps to the same error. */
  assertUsable(): void {
    if (this.state() === 'UNAVAILABLE') throw new AuthUnavailableError();
  }

  snapshot(): AuthKeySnapshot {
    const issuers: AuthKeySnapshot['issuers'] = {};
    for (const n of this.names) {
      const ok = this.lastOk.get(n);
      issuers[n] = { state: this.issuerState(n), lastOkAgeMs: ok === undefined ? null : this.now() - ok, consecutiveFailures: this.failures.get(n) ?? 0 };
    }
    return { state: this.state(), hardExpiryMs: this.hardExpiryMs, issuers };
  }
}

type FetchLike = (url: string, init: { signal: AbortSignal }) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

export interface AuthKeyWarmupOptions {
  readiness: AuthKeyReadiness;
  /** issuer name -> key-set URL (see `issuerJwksUrls`). */
  urls: Record<string, string>;
  fetchFn?: FetchLike;
  /** Per-probe bound. */
  timeoutMs?: number;
  intervalMs?: number;
  /** Milliseconds added to the refresh interval once, to spread processes. */
  jitter?: () => number;
  setIntervalFn?: (f: () => void, ms: number) => unknown;
  clearIntervalFn?: (h: unknown) => void;
}

/**
 * Boot warm-up plus bounded refresh. `onModuleInit` starts the first probe and the timer and returns at once, so a cold start never waits for the
 * issuer and `/health/live` never depends on it. Probes only read the issuer's public key set; the answer is never stored or logged.
 */
export class AuthKeyWarmup {
  private timer: unknown;
  private inFlight?: Promise<void>;
  private readonly o: Required<Omit<AuthKeyWarmupOptions, 'readiness' | 'urls'>> & Pick<AuthKeyWarmupOptions, 'readiness' | 'urls'>;

  constructor(o: AuthKeyWarmupOptions) {
    const intervalMs = o.intervalMs ?? 15_000;
    this.o = {
      readiness: o.readiness,
      urls: o.urls,
      fetchFn: o.fetchFn ?? ((url, init) => fetch(url, init) as never),
      timeoutMs: o.timeoutMs ?? 2_000,
      intervalMs,
      jitter: o.jitter ?? (() => Math.floor(Math.random() * intervalMs * 0.2)),
      setIntervalFn: o.setIntervalFn ?? ((f, ms) => { const h = setInterval(f, ms); h.unref?.(); return h; }),
      clearIntervalFn: o.clearIntervalFn ?? ((h) => clearInterval(h as ReturnType<typeof setInterval>)),
    };
  }

  onModuleInit(): void {
    void this.warm();
    this.timer = this.o.setIntervalFn(() => { void this.warm(); }, this.o.intervalMs + this.o.jitter());
  }

  onModuleDestroy(): void {
    if (this.timer !== undefined) this.o.clearIntervalFn(this.timer);
    this.timer = undefined;
  }

  /** One round of probes for every issuer. Overlapping calls share the round in flight. */
  warm(): Promise<void> {
    this.inFlight ??= Promise.all(Object.entries(this.o.urls).map(([name, url]) => this.probe(name, url))).then(() => undefined).finally(() => { this.inFlight = undefined; });
    return this.inFlight;
  }

  private async probe(name: string, url: string): Promise<void> {
    const ac = new AbortController();
    let t: ReturnType<typeof setTimeout> | undefined;
    // The abort signal alone is not a bound: a fetch or a body read that ignores it would pin the round forever. The race bounds both.
    const bound = new Promise<never>((_, rej) => { t = setTimeout(() => { ac.abort(); rej(new Error('timeout')); }, this.o.timeoutMs); });
    try {
      const body = (await Promise.race([
        (async () => {
          const res = await this.o.fetchFn(url, { signal: ac.signal });
          if (!res.ok) throw new Error('status');
          return (await res.json()) as { keys?: unknown };
        })(),
        bound,
      ])) as { keys?: unknown };
      // An empty key set is a failure here and on the request path alike (the verifier maps "no match" on an empty set to AUTH_UNAVAILABLE).
      if (!Array.isArray(body?.keys) || body.keys.length === 0) throw new Error('empty key set');
      this.o.readiness.recordSuccess(name);
    } catch {
      this.o.readiness.recordFailure(name);
    } finally {
      if (t) clearTimeout(t);
      bound.catch(() => undefined);
    }
  }
}
