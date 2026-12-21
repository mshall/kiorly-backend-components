/**
 * R10-02 — Privacy-minimized org activity signal contract (Marketplace ↔ Passport).
 *
 * Closes the “loginOpts() forever-null as final design” finding by defining a real
 * typed DTO + classification rules. Timestamps are never invented: when the port
 * returns UNAVAILABLE, Provider 360 keeps ACTIVITY_UNKNOWN.
 *
 * Live Passport org-auth enablement remains BLOCKED_FOUNDER (FA-18) — Cognito stays
 * default; cutover OFF. No historical backfill; no PHI.
 */

export const ACTIVITY_SIGNAL_SCHEMA = 'kiorly.activity-signal.v1' as const;

/** Where the timestamps came from (privacy-minimized; never a free-text note). */
export type ActivitySignalSource =
  | 'PASSPORT_ORG_AUTH'
  | 'PASSPORT_INTERACTIVE_SESSION'
  | 'MARKETPLACE_OPS_TIMESTAMPS'
  | 'SYNTHETIC_FIXTURE'
  | 'UNAVAILABLE';

export type ActivitySignalFreshness = 'LIVE' | 'CACHED' | 'STALE' | 'UNAVAILABLE';

/**
 * Observation completeness (distinct from Prov activity status ACTIVE/STALE/…):
 * - NEVER_OBSERVED — SoR was queried and has no auth/session rows for this org
 * - NEVER_USED — org known but no meaningful product-usage markers
 * - UNKNOWN — source unavailable or cannot be classified honestly
 */
export type ActivitySignalCoverage = 'NEVER_OBSERVED' | 'NEVER_USED' | 'UNKNOWN';

/**
 * Typed activity signal DTO. Fields are org/product scoped operational metadata only.
 * Do not put email, phone, IP, device fingerprints, clinical ids, or free text here.
 */
export interface ActivitySignalDto {
  schema: typeof ACTIVITY_SIGNAL_SCHEMA;
  orgRef: string;
  productKey: string | null;
  lastSuccessfulAuthAt: string | null;
  lastInteractiveSessionAt: string | null;
  lastMeaningfulUsageAt: string | null;
  source: ActivitySignalSource;
  freshness: ActivitySignalFreshness;
  coverage: ActivitySignalCoverage;
  /** Machine reason / residual code — never PHI. */
  detail: string;
  /** Privacy-minimized event kind labels only. */
  eventKinds: string[];
}

export type ActivitySignalEvidence = 'BLOCKED_FOUNDER' | 'FIXTURE_TESTED' | 'BUILT' | 'UNVERIFIED';

export type ActivitySignalAvailability =
  | { status: 'AVAILABLE'; signal: ActivitySignalDto }
  | {
      status: 'UNAVAILABLE';
      reason: string;
      orgRef: string;
      productKey: string | null;
      evidence: ActivitySignalEvidence;
    };

/**
 * Event kinds that must NEVER count as “meaningful usage” once session/auth signals exist.
 * Refresh / health / poll / M2M traffic proves infrastructure liveness, not partner work.
 */
export const NON_MEANINGFUL_EVENT_KINDS = [
  'TOKEN_REFRESH',
  'REFRESH',
  'REFRESH_TOKEN',
  'HEALTH',
  'HEALTH_CHECK',
  'READINESS',
  'LIVENESS',
  'POLL',
  'POLLING',
  'HEARTBEAT',
  'M2M',
  'MACHINE_TO_MACHINE',
  'CLIENT_CREDENTIALS',
  'SERVICE_ACCOUNT',
  'PROBE',
] as const;

const NON_MEANINGFUL = new Set<string>(NON_MEANINGFUL_EVENT_KINDS);

export function normalizeActivityEventKind(kind: string): string {
  return kind.trim().toUpperCase().replace(/[\s-]+/g, '_');
}

/** True when the kind may contribute to lastMeaningfulUsageAt. */
export function isMeaningfulUsageEventKind(kind: string): boolean {
  const k = normalizeActivityEventKind(kind);
  if (!k) return false;
  if (NON_MEANINGFUL.has(k)) return false;
  // Prefix / suffix variants (e.g. AUTH_TOKEN_REFRESH, HEALTH_PROBE).
  for (const banned of NON_MEANINGFUL) {
    if (k.includes(banned)) return false;
  }
  return true;
}

export function filterMeaningfulUsageCandidates<T extends { kind: string }>(candidates: readonly T[]): T[] {
  return candidates.filter((c) => isMeaningfulUsageEventKind(c.kind));
}

export function unavailableActivitySignal(input: {
  orgRef: string;
  productKey?: string | null;
  reason: string;
  evidence?: ActivitySignalEvidence;
}): Extract<ActivitySignalAvailability, { status: 'UNAVAILABLE' }> {
  return {
    status: 'UNAVAILABLE',
    reason: input.reason,
    orgRef: input.orgRef,
    productKey: input.productKey ?? null,
    evidence: input.evidence ?? 'BUILT',
  };
}

export function availableActivitySignal(
  partial: Omit<ActivitySignalDto, 'schema'> & { schema?: typeof ACTIVITY_SIGNAL_SCHEMA },
): Extract<ActivitySignalAvailability, { status: 'AVAILABLE' }> {
  return {
    status: 'AVAILABLE',
    signal: {
      schema: ACTIVITY_SIGNAL_SCHEMA,
      orgRef: partial.orgRef,
      productKey: partial.productKey,
      lastSuccessfulAuthAt: partial.lastSuccessfulAuthAt,
      lastInteractiveSessionAt: partial.lastInteractiveSessionAt,
      lastMeaningfulUsageAt: partial.lastMeaningfulUsageAt,
      source: partial.source,
      freshness: partial.freshness,
      coverage: partial.coverage,
      detail: partial.detail,
      eventKinds: [...partial.eventKinds],
    },
  };
}

/**
 * Classify coverage from observed timestamps (no invention).
 * - Source unavailable → UNKNOWN
 * - Source live, no auth/session rows → NEVER_OBSERVED
 * - Auth/session seen, no meaningful usage → NEVER_USED
 * - Both sides observed → UNKNOWN (no NEVER_* residual; not the same as unavailable)
 */
export function classifyActivityCoverage(input: {
  sourceAvailable: boolean;
  lastSuccessfulAuthAt: string | null;
  lastInteractiveSessionAt: string | null;
  lastMeaningfulUsageAt: string | null;
}): ActivitySignalCoverage {
  if (!input.sourceAvailable) return 'UNKNOWN';
  const sawAuth = !!(input.lastSuccessfulAuthAt || input.lastInteractiveSessionAt);
  const sawUsage = !!input.lastMeaningfulUsageAt;
  if (!sawAuth) return 'NEVER_OBSERVED';
  if (!sawUsage) return 'NEVER_USED';
  return 'UNKNOWN';
}

/** Stable Provider 360 sourceDetail when the default port has no SoR yet. */
export const LOGIN_SOURCE_UNAVAILABLE_DETAIL = 'LOGIN_SOURCE_UNAVAILABLE';

/** Map port result → login opts consumed by Provider 360 activityOf (honesty-preserving). */
export function loginOptsFromActivitySignal(avail: ActivitySignalAvailability): {
  lastLoginAt: string | null;
  loginSourceAvailable: boolean;
  lastInteractiveSessionAt: string | null;
  signalMeaningfulUsageAt: string | null;
  coverage: ActivitySignalCoverage;
  source: ActivitySignalSource;
  detail: string;
  eventKinds: string[];
} {
  if (avail.status === 'UNAVAILABLE') {
    // Default port reason stays machine-stable for PROV UX; other residuals (FA-18, flag OFF) surface as-is.
    const detail =
      avail.reason === UNAVAILABLE_ACTIVITY_SIGNAL_REASON || avail.reason === PASSPORT_ACTIVITY_DISABLED_REASON
        ? LOGIN_SOURCE_UNAVAILABLE_DETAIL
        : avail.reason;
    return {
      lastLoginAt: null,
      loginSourceAvailable: false,
      lastInteractiveSessionAt: null,
      signalMeaningfulUsageAt: null,
      coverage: 'UNKNOWN',
      source: 'UNAVAILABLE',
      detail,
      eventKinds: [],
    };
  }
  const s = avail.signal;
  const lastLoginAt = s.lastSuccessfulAuthAt ?? s.lastInteractiveSessionAt;
  return {
    lastLoginAt,
    loginSourceAvailable: true,
    lastInteractiveSessionAt: s.lastInteractiveSessionAt,
    signalMeaningfulUsageAt: s.lastMeaningfulUsageAt,
    coverage: s.coverage,
    source: s.source,
    detail: s.detail,
    eventKinds: [...s.eventKinds],
  };
}

/** Env gate for any future Passport live read — default OFF (Cognito default / cutover OFF). */
export const PASSPORT_ACTIVITY_SIGNAL_ENV = 'PASSPORT_ACTIVITY_SIGNAL_ENABLED';
export const PASSPORT_ACTIVITY_SIGNAL_CUTOVER_ENV = 'PASSPORT_ACTIVITY_SIGNAL_LIVE_CUTOVER';

export const UNAVAILABLE_ACTIVITY_SIGNAL_REASON = 'ACTIVITY_SIGNAL_PORT_UNAVAILABLE';
export const PASSPORT_ACTIVITY_DISABLED_REASON = 'PASSPORT_ACTIVITY_SIGNAL_DISABLED';
export const PASSPORT_ACTIVITY_FA18_REASON = 'BLOCKED_FOUNDER_FA18_LIVE_CUTOVER_OFF';
export const PASSPORT_ACTIVITY_NO_CREDENTIALS_REASON = 'PASSPORT_ACTIVITY_SIGNAL_NOT_CONFIGURED';
/** Fail-closed when Passport Activity API is unreachable / HTTP refused — never invent zeros. */
export const PASSPORT_ACTIVITY_UNREACHABLE_REASON = 'PASSPORT_ACTIVITY_SIGNAL_UNAVAILABLE';

export function passportActivitySignalEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env[PASSPORT_ACTIVITY_SIGNAL_ENV] ?? '').trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'on';
}

/** Live cutover stays OFF until founder FA-18 — even if the read flag is on for synthetic drills. */
export function passportActivitySignalLiveCutoverEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env[PASSPORT_ACTIVITY_SIGNAL_CUTOVER_ENV] ?? '').trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'on';
}

/** Default port: always UNAVAILABLE (honest; no invented timestamps). */
export function resolveUnavailableActivitySignal(input: {
  orgRef: string;
  productKey?: string | null;
}): Extract<ActivitySignalAvailability, { status: 'UNAVAILABLE' }> {
  return unavailableActivitySignal({
    orgRef: input.orgRef,
    productKey: input.productKey ?? null,
    reason: UNAVAILABLE_ACTIVITY_SIGNAL_REASON,
    evidence: 'BUILT',
  });
}

/**
 * Sync gate helper for Passport activity (flag / FA-18 / credentials).
 * Live signed reads are performed by `PassportActivitySignalAdapter` + `PassportActivityClient`.
 * Flag OFF / cutover OFF (non-synthetic) / missing credentials → UNAVAILABLE (never invent).
 */
export function resolvePassportActivitySignal(
  input: { orgRef: string; productKey?: string | null; hasCredentials?: boolean; syntheticOrg?: boolean },
  env: NodeJS.ProcessEnv = process.env,
): Extract<ActivitySignalAvailability, { status: 'UNAVAILABLE' }> | null {
  if (!passportActivitySignalEnabled(env)) {
    return unavailableActivitySignal({
      orgRef: input.orgRef,
      productKey: input.productKey ?? null,
      reason: PASSPORT_ACTIVITY_DISABLED_REASON,
      evidence: 'BUILT',
    });
  }
  const cutover = passportActivitySignalLiveCutoverEnabled(env);
  if (!cutover && !input.syntheticOrg) {
    return unavailableActivitySignal({
      orgRef: input.orgRef,
      productKey: input.productKey ?? null,
      reason: PASSPORT_ACTIVITY_FA18_REASON,
      evidence: 'BLOCKED_FOUNDER',
    });
  }
  if (input.hasCredentials === false) {
    return unavailableActivitySignal({
      orgRef: input.orgRef,
      productKey: input.productKey ?? null,
      reason: PASSPORT_ACTIVITY_NO_CREDENTIALS_REASON,
      evidence: 'BUILT',
    });
  }
  // null = proceed to signed client call
  return null;
}
