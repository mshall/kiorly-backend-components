import type { ExpiredOffHold, FlagSnapshotConsumerConfig, PollBackoff } from './flag-snapshot.types';

/** Control-plane route that serves the signed product snapshot (the query string is outside the HMAC). */
export const SNAPSHOT_PATH = '/api/v1/control/v1/flags/snapshot';
export const DEFAULT_POLL_MS = 30_000;
export const DEFAULT_STALE_MS = 10 * 60 * 1000;
/** Bounded staleness: beyond this age launch-locked flags are held OFF (never fail open). */
export const DEFAULT_MAX_STALE_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_HARD_VALIDITY_MS = 72 * 60 * 60 * 1000;
export const DEFAULT_TIMEOUT_MS = 8_000;
export const BREAKER_THRESHOLD = 3;
export const BREAKER_PROBE_MS = 5 * 60 * 1000;
export const BACKOFF_BASE_MS = 5_000;
export const BACKOFF_MAX_MS = 5 * 60 * 1000;

type Env = Record<string, string | undefined>;
const clean = (v: string | undefined): string | undefined => v?.trim() || undefined;

/** Poll interval: finite and at least 1 s, else the default. */
export function parsePollMs(raw: string | undefined): number {
  const n = Number(clean(raw));
  return Number.isFinite(n) && n >= 1000 ? n : DEFAULT_POLL_MS;
}

/** Stale alert threshold: finite and positive, else the default. */
export function parseStaleMs(raw: string | undefined): number {
  const n = Number(clean(raw));
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_STALE_MS;
}

/** Request timeout: finite and positive, else the default. */
export function parseTimeoutMs(raw: string | undefined): number {
  const n = Number(clean(raw));
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_TIMEOUT_MS;
}

/**
 * Maximum staleness. Unset => `defaultMs` (24 h unless the product passes another default, or null for "no default bound");
 * `0` => null (unbounded); invalid or negative => `defaultMs`.
 */
export function parseMaxStaleMs(raw: string | undefined, defaultMs: number | null = DEFAULT_MAX_STALE_MS): number | null {
  const v = clean(raw);
  if (v === undefined) return defaultMs;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return defaultMs;
  return n === 0 ? null : n;
}

/** Opt-in extension for already-satisfied launch-locked flags: only when strictly above the base bound; else null (no extension). */
export function parseGateSatisfiedMaxStaleMs(raw: string | undefined, base: number | null): number | null {
  const v = clean(raw);
  if (base == null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) && n > base ? n : null;
}

/** Hard validity: finite and positive, else the default (72 h). */
export function parseHardValidityMs(raw: string | undefined): number {
  const n = Number(clean(raw));
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_HARD_VALIDITY_MS;
}

/** `KIORLY_FLAGS_HOLD_EXPIRED_OFF`: `1` always hold, `0` never hold, anything else `outage` (Clinic default). Products with no such switch pass their fixed mode instead. */
export function parseExpiredOffHold(raw: string | undefined, fallback: ExpiredOffHold = 'outage'): ExpiredOffHold {
  const v = clean(raw);
  return v === '1' ? 'always' : v === '0' ? 'never' : fallback;
}

/** Break-glass list: comma-separated flag KEYS (names only); malformed tokens are dropped. */
export function parseLocalOffKeys(raw: string | undefined): ReadonlySet<string> {
  if (!raw) return new Set();
  return new Set(
    raw
      .split(',')
      .map((k) => k.trim())
      .filter((k) => /^[a-z0-9][a-z0-9._-]{0,127}$/i.test(k)),
  );
}

/**
 * Splits a full snapshot URL (a product that stores the whole URL in one variable, e.g. `https://cp.example/api/v1/control/v1/flags/snapshot?x=1`)
 * into the base and the signed path the consumer wants. Query and fragment are dropped (they are outside the signature).
 */
export function splitSnapshotUrl(full: string): { controlPlaneUrl: string; snapshotPath: string } {
  const u = new URL(full);
  return { controlPlaneUrl: u.origin, snapshotPath: u.pathname || SNAPSHOT_PATH };
}

/** A complete configuration from partial input (defaults reproduce the Clinic / provider-services defaults). */
export function flagSnapshotConfig(input: Partial<FlagSnapshotConsumerConfig> & { product: string }): FlagSnapshotConsumerConfig {
  const base = input.maxStaleMs === undefined ? DEFAULT_MAX_STALE_MS : input.maxStaleMs;
  const url = (input.controlPlaneUrl ?? '').replace(/\/+$/, '');
  return {
    product: input.product,
    controlPlaneUrl: url || null,
    snapshotPath: input.snapshotPath ?? SNAPSHOT_PATH,
    productKey: input.productKey ?? `ff_${input.product}_dev`,
    secret: input.secret ?? null,
    pollMs: input.pollMs ?? DEFAULT_POLL_MS,
    staleMs: input.staleMs ?? DEFAULT_STALE_MS,
    maxStaleMs: base,
    gateSatisfiedMaxStaleMs: input.gateSatisfiedMaxStaleMs === undefined ? null : input.gateSatisfiedMaxStaleMs,
    hardValidityMs: input.hardValidityMs === undefined ? DEFAULT_HARD_VALIDITY_MS : input.hardValidityMs,
    timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    acceptVersionReset: input.acceptVersionReset ?? false,
    ...(input.market ? { market: input.market.toUpperCase() } : {}),
    expiredOffHold: input.expiredOffHold ?? 'always',
    breakerThreshold: input.breakerThreshold ?? BREAKER_THRESHOLD,
    breakerProbeMs: input.breakerProbeMs ?? BREAKER_PROBE_MS,
    backoff: input.backoff ?? 'breaker',
    strictShape: input.strictShape ?? true,
    localOff: input.localOff ?? new Set(),
  };
}

export interface FlagSnapshotEnvOptions {
  product: string;
  /** Variables read for the control plane base URL, first non-empty wins. Default `KIORLY_CONTROL_PLANE_URL`, `KIORLY_FLAGS_URL`. */
  urlEnv?: readonly string[];
  productKeyEnv?: string;
  secretEnv?: string;
  /** Default for the bound when `KIORLY_FLAGS_MAX_STALE_MS` is unset: 24 h, or null for "no bound unless the operator sets one". */
  maxStaleDefaultMs?: number | null;
  /** Fixed mode when `KIORLY_FLAGS_HOLD_EXPIRED_OFF` is unset. `outage` is the Clinic default; `always` the provider-services / Radiology / Dental behaviour. */
  expiredOffHold?: ExpiredOffHold;
  /** Dev fallback for the secret (Clinic only, never in production). Default: none. */
  devSecret?: string;
  /** Throw when a control plane is configured without key or secret (Radiology / Dental fail-closed start). */
  requireCredentials?: boolean;
  backoff?: PollBackoff;
  strictShape?: boolean;
  /** The value of `KIORLY_FLAGS_MARKET`-style input, if the product has one. */
  market?: string;
}

/**
 * Reads the shared `KIORLY_FLAGS_*` variables. Only names, never values, appear in thrown messages.
 * `KIORLY_FLAGS_ACCEPT_VERSION_RESET` must equal the product name to take effect.
 */
export function flagSnapshotConfigFromEnv(env: Env, o: FlagSnapshotEnvOptions): FlagSnapshotConsumerConfig {
  const urlNames = o.urlEnv ?? ['KIORLY_CONTROL_PLANE_URL', 'KIORLY_FLAGS_URL'];
  const url = urlNames.map((n) => clean(env[n])).find((v) => v !== undefined) ?? '';
  const productKeyEnv = o.productKeyEnv ?? 'KIORLY_FLAGS_PRODUCT_KEY';
  const secretEnv = o.secretEnv ?? 'KIORLY_FLAGS_SECRET';
  const productKey = clean(env[productKeyEnv]);
  const secret = clean(env[secretEnv]) ?? o.devSecret ?? null;
  if (o.requireCredentials && url && (!productKey || !secret)) {
    throw new Error(`flag snapshot: a control plane URL needs ${productKeyEnv} and ${secretEnv}`);
  }
  const maxStaleMs = parseMaxStaleMs(env.KIORLY_FLAGS_MAX_STALE_MS, o.maxStaleDefaultMs === undefined ? DEFAULT_MAX_STALE_MS : o.maxStaleDefaultMs);
  return flagSnapshotConfig({
    product: o.product,
    controlPlaneUrl: url,
    productKey: productKey ?? `ff_${o.product}_dev`,
    secret,
    pollMs: parsePollMs(env.KIORLY_FLAGS_POLL_MS),
    staleMs: parseStaleMs(env.KIORLY_FLAGS_STALE_ALERT_MS),
    maxStaleMs,
    gateSatisfiedMaxStaleMs: parseGateSatisfiedMaxStaleMs(env.KIORLY_FLAGS_GATE_SATISFIED_MAX_STALE_MS, maxStaleMs),
    hardValidityMs: parseHardValidityMs(env.KIORLY_FLAGS_HARD_VALIDITY_MS),
    timeoutMs: parseTimeoutMs(env.KIORLY_FLAGS_TIMEOUT_MS),
    acceptVersionReset: clean(env.KIORLY_FLAGS_ACCEPT_VERSION_RESET) === o.product,
    expiredOffHold: parseExpiredOffHold(env.KIORLY_FLAGS_HOLD_EXPIRED_OFF, o.expiredOffHold ?? 'always'),
    backoff: o.backoff ?? 'breaker',
    ...(o.strictShape === undefined ? {} : { strictShape: o.strictShape }),
    localOff: parseLocalOffKeys(env.KIORLY_FLAGS_LOCAL_OFF),
    ...(o.market ?? clean(env.KIORLY_FLAGS_MARKET) ? { market: (o.market ?? clean(env.KIORLY_FLAGS_MARKET)) as string } : {}),
  });
}
