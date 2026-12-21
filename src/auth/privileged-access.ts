/**
 * SEC-05 — provider-independent privileged MFA / JIT / Break Glass scaffolding (Final Directive §23).
 *
 * Pure helpers (no Nest / Prisma). Complements `break-glass.ts` + JIT PAM:
 * - trusted MFA assurance + step-up activation status (Cognito pool UAT stays BLOCKED_FOUNDER)
 * - privileged session idle / max-age policy (opt-in enforce)
 * - Break Glass lifecycle completeness (justification → post-use review)
 * - standing Platform Owner ≠ unrestricted emergency access
 * - security notification + post-use review record shapes (mock / record-only delivery)
 *
 * Does not flip CONTROL_CENTER_LEGACY_BROAD_WORKSPACE or Gate D. Does not enable
 * CONTROL_CENTER_BREAK_GLASS_STEP_UP by default (needs Cognito holder MFA UAT).
 */
import {
  PrivilegedUse,
  breakGlassStepUpEnforced,
  isStandingBreakGlass,
  privilegedUseOf,
} from './break-glass';

/** Keep this module Nest-free (unit tests load without @nestjs/common ESM). Mirrors `common/auth` KA-10 constants. */
export const STEP_UP_ACR = 'urn:kiorly:acr:mfa';
export const STEP_UP_MAX_AGE_S = 300;
export const STEP_UP_CLOCK_SKEW_S = 60;

function isFreshStepUp(
  user: { acr?: string; amr?: string[]; authTime?: number },
  nowMs = Date.now(),
): boolean {
  const at = user.authTime;
  if (user.acr !== STEP_UP_ACR || !user.amr?.includes('mfa') || typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return false;
  const age = nowMs / 1000 - at;
  return age <= STEP_UP_MAX_AGE_S && age >= -STEP_UP_CLOCK_SKEW_S;
}

/** Evidence labels for this workstream — synthetic paths are FIXTURE_TESTED; live Cognito remains founder-blocked. */
export const SEC05_BLOCKED_FOUNDER = [
  'Cognito privileged/staff pool MFA enrolment + holder SIGNED_IN_VERIFIED on kx-test',
  'CONTROL_CENTER_BREAK_GLASS_STEP_UP=true (would lock holders without verified TOTP)',
  'CONTROL_CENTER_PRIVILEGED_SESSION_ENFORCE=true against live Cognito sessions',
  'CONTROL_CENTER_BREAK_GLASS_NOTIFY_OUTBOX=true (record-only outbox on every privileged use; default off so SIMULATED / growth paths stay outbox-clean)',
  'CloudWatch metric-filter alarm on CONTROL_CENTER_BREAK_GLASS_USED (OpenTofu / founder apply)',
] as const;

/**
 * Opt-in record-only outbox on privileged use (`CONTROL_CENTER_BREAK_GLASS_NOTIFY_OUTBOX=true`).
 * Default off: AuditLog + `CONTROL_CENTER_BREAK_GLASS_USED` log already notify; writing OutboxEvent on every
 * platform_owner admin request breaks "SIMULATED / proposal builds write no outbox" contracts.
 */
export function breakGlassNotifyOutboxEnforced(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.CONTROL_CENTER_BREAK_GLASS_NOTIFY_OUTBOX ?? '').trim().toLowerCase() === 'true';
}

export type EvidenceLabel = 'FIXTURE_TESTED' | 'BLOCKED_FOUNDER' | 'BUILT';

/** Opt-in step-up beyond @StepUp routes: code+tests are FIXTURE_TESTED; live enablement is BLOCKED_FOUNDER. */
export function breakGlassStepUpActivation(env: NodeJS.ProcessEnv = process.env): {
  enabled: boolean;
  evidence: EvidenceLabel;
  reason: string;
} {
  if (breakGlassStepUpEnforced(env)) {
    return {
      enabled: true,
      evidence: 'FIXTURE_TESTED',
      reason: 'CONTROL_CENTER_BREAK_GLASS_STEP_UP=true — synthetic/tests only until Cognito UAT',
    };
  }
  return {
    enabled: false,
    evidence: 'BLOCKED_FOUNDER',
    reason: 'Default off until each platform_owner holder has SIGNED_IN_VERIFIED TOTP on the Cognito staff pool',
  };
}

// ── Trusted MFA assurance (provider-independent) ─────────────────────────────────────────────────

export type MfaAssurance = {
  trusted: boolean;
  acr?: string;
  amr?: string[];
  fresh: boolean;
  reason?: string;
};

/**
 * Trusted MFA from signed claims only. Patient-pool `kiorly:acr` stamps are ignored by `mfaClaims`
 * (privileged issuer only) — provider switching must not mint step-up.
 */
export function trustedMfaAssurance(
  user: { acr?: string; amr?: string[]; authTime?: number },
  nowMs = Date.now(),
): MfaAssurance {
  const fresh = isFreshStepUp(user, nowMs);
  if (!user.acr || user.acr !== STEP_UP_ACR) {
    return { trusted: false, acr: user.acr, amr: user.amr, fresh: false, reason: 'MISSING_OR_UNTRUSTED_ACR' };
  }
  if (!user.amr?.includes('mfa')) {
    return { trusted: false, acr: user.acr, amr: user.amr, fresh: false, reason: 'MFA_AMR_REQUIRED' };
  }
  if (!fresh) {
    return { trusted: false, acr: user.acr, amr: user.amr, fresh: false, reason: 'STALE_OR_FUTURE_AUTH_TIME' };
  }
  return { trusted: true, acr: user.acr, amr: user.amr, fresh: true };
}

/**
 * MFA claims when the token is NOT from the privileged issuer: only standard `acr`/`amr` count.
 * Cognito-style `kiorly:acr` / `kiorly:amr` on a patient / other pool must never mint step-up (provider switch ≠ MFA).
 */
/** Minimal token payload shape for issuer MFA claim extraction (no jose dependency). */
export type MfaTokenPayload = {
  iss?: string;
  acr?: string;
  amr?: unknown;
  auth_time?: number;
  'kiorly:acr'?: string;
  'kiorly:amr'?: unknown;
  [key: string]: unknown;
};

export function mfaClaimsForIssuer(
  payload: MfaTokenPayload,
  opts: { privilegedIssuer?: string | null; tokenIssuer?: string | null },
): { acr?: string; amr?: string[] } {
  const privileged = (opts.privilegedIssuer ?? '').replace(/\/$/, '');
  const iss = (opts.tokenIssuer ?? (typeof payload.iss === 'string' ? payload.iss : '')).replace(/\/$/, '');
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined);
  if (privileged && iss === privileged) {
    return {
      acr: typeof payload['kiorly:acr'] === 'string' ? payload['kiorly:acr'] : undefined,
      amr: strings(payload['kiorly:amr']),
    };
  }
  return {
    acr: typeof payload.acr === 'string' ? payload.acr : undefined,
    amr: strings(payload.amr),
  };
}

/**
 * True when MFA looks trusted for this payload under the privileged-issuer rule.
 * For a non-privileged issuer presenting only `kiorly:*` stamps this must stay false (provider switch ≠ MFA).
 */
export function providerSwitchWouldBypassMfa(
  payload: MfaTokenPayload,
  privilegedIssuer: string,
  nowMs = Date.now(),
): boolean {
  const claims = mfaClaimsForIssuer(payload, {
    privilegedIssuer,
    tokenIssuer: typeof payload.iss === 'string' ? payload.iss : null,
  });
  return trustedMfaAssurance({
    ...claims,
    authTime: typeof payload.auth_time === 'number' ? payload.auth_time : undefined,
  }, nowMs).trusted;
}

export const STEP_UP_WINDOW_S = STEP_UP_MAX_AGE_S;

// ── Privileged session idle / max age ────────────────────────────────────────────────────────────

/** Default idle for standing break-glass / JIT-elevated sessions (30 min). */
export const PRIVILEGED_SESSION_IDLE_MS = 30 * 60_000;
/** Hard cap for a privileged session (8 h — same shift as JIT TTL max). */
export const PRIVILEGED_SESSION_MAX_AGE_MS = 8 * 60 * 60_000;

export type PrivilegedSessionPolicy = {
  idleMs: number;
  maxAgeMs: number;
  /** Opt-in (`CONTROL_CENTER_PRIVILEGED_SESSION_ENFORCE=true`). Off by default → BLOCKED_FOUNDER for live Cognito. */
  enforced: boolean;
};

export function privilegedSessionPolicy(env: NodeJS.ProcessEnv = process.env): PrivilegedSessionPolicy {
  const idleRaw = Number(env.CONTROL_CENTER_PRIVILEGED_SESSION_IDLE_MS ?? PRIVILEGED_SESSION_IDLE_MS);
  const maxRaw = Number(env.CONTROL_CENTER_PRIVILEGED_SESSION_MAX_MS ?? PRIVILEGED_SESSION_MAX_AGE_MS);
  const idleMs = Number.isFinite(idleRaw) && idleRaw > 0 ? idleRaw : PRIVILEGED_SESSION_IDLE_MS;
  const maxAgeMs = Number.isFinite(maxRaw) && maxRaw > 0 ? Math.max(idleMs, maxRaw) : PRIVILEGED_SESSION_MAX_AGE_MS;
  const enforced = String(env.CONTROL_CENTER_PRIVILEGED_SESSION_ENFORCE ?? '').trim().toLowerCase() === 'true';
  return { idleMs, maxAgeMs, enforced };
}

export type SessionLiveness = 'ok' | 'idle' | 'max_age' | 'revoked' | 'missing';

export function privilegedSessionLiveness(opts: {
  revokedAt: Date | null | undefined;
  lastSeenAt: Date | null | undefined;
  createdAt: Date | null | undefined;
  now?: Date;
  policy?: PrivilegedSessionPolicy;
}): SessionLiveness {
  const now = opts.now ?? new Date();
  const policy = opts.policy ?? privilegedSessionPolicy({});
  if (opts.revokedAt) return 'revoked';
  if (!opts.lastSeenAt || !opts.createdAt) return 'missing';
  if (now.getTime() - opts.createdAt.getTime() > policy.maxAgeMs) return 'max_age';
  if (now.getTime() - opts.lastSeenAt.getTime() > policy.idleMs) return 'idle';
  return 'ok';
}

/** True when this request should pay the privileged-session idle / max-age check. */
export function requiresPrivilegedSessionCheck(opts: {
  tokenRoles: readonly string[];
  jitGrantIds: readonly string[];
}): boolean {
  return isStandingBreakGlass(opts.tokenRoles) || opts.jitGrantIds.length > 0;
}

// ── Standing Platform Owner ≠ unrestricted emergency ─────────────────────────────────────────────

/** Boundaries standing break-glass must never bypass (engineering policy; Passport MFA still authoritative). */
export const STANDING_OWNER_CANNOT_BYPASS = [
  'data_residency',
  'tenant_isolation',
  'clinical_purpose',
  'contractual_boundaries',
] as const;

export type StandingOwnerLimits = {
  role: 'platform_owner';
  dailyOpsShortcut: false;
  unrestrictedEmergency: false;
  requiresStepUpPreferred: true;
  exceptionalAccessMaxHours: number;
  cannotBypass: readonly string[];
};

export function standingOwnerLimits(): StandingOwnerLimits {
  return {
    role: 'platform_owner',
    dailyOpsShortcut: false,
    unrestrictedEmergency: false,
    requiresStepUpPreferred: true,
    exceptionalAccessMaxHours: 8,
    cannotBypass: [...STANDING_OWNER_CANNOT_BYPASS],
  };
}

/** A standing-owner use is audited break-glass, never “silent unrestricted emergency”. */
export function standingOwnerIsUnrestrictedEmergency(use: PrivilegedUse | null): boolean {
  if (!use || use.kind !== 'break_glass') return false;
  // Standing seat is privileged use, but never treated as unrestricted: every admin surface use is classified + audited.
  return false;
}

// ── Break Glass lifecycle completeness ───────────────────────────────────────────────────────────

export const BREAK_GLASS_REQUIREMENTS = [
  'justification',
  'exact_scope',
  'fresh_mfa',
  'approval',
  'expiration',
  'usage_audit',
  'security_notification',
  'revocation',
  'post_use_review',
] as const;

export type BreakGlassRequirement = (typeof BREAK_GLASS_REQUIREMENTS)[number];

export type BreakGlassEvidence = Partial<Record<BreakGlassRequirement, boolean>>;

export function breakGlassLifecycleStatus(evidence: BreakGlassEvidence): {
  complete: boolean;
  missing: BreakGlassRequirement[];
  present: BreakGlassRequirement[];
} {
  const present = BREAK_GLASS_REQUIREMENTS.filter((r) => evidence[r] === true);
  const missing = BREAK_GLASS_REQUIREMENTS.filter((r) => evidence[r] !== true);
  return { complete: missing.length === 0, missing, present };
}

/**
 * Synthetic “JIT / PAM break-glass elevation” evidence map used by regression — true when the PAM path
 * covers each requirement in code (not Cognito UAT).
 */
export function jitBreakGlassScaffoldingEvidence(opts: {
  hasJustification: boolean;
  hasExactScope: boolean;
  freshMfaOnMutatingRoutes: boolean;
  hasSecondPersonApproval: boolean;
  hasExpiration: boolean;
  hasUsageAudit: boolean;
  hasSecurityNotification: boolean;
  hasRevocation: boolean;
  hasPostUseReview: boolean;
}): BreakGlassEvidence {
  return {
    justification: opts.hasJustification,
    exact_scope: opts.hasExactScope,
    fresh_mfa: opts.freshMfaOnMutatingRoutes,
    approval: opts.hasSecondPersonApproval,
    expiration: opts.hasExpiration,
    usage_audit: opts.hasUsageAudit,
    security_notification: opts.hasSecurityNotification,
    revocation: opts.hasRevocation,
    post_use_review: opts.hasPostUseReview,
  };
}

// ── Security notification + post-use review (record-only) ────────────────────────────────────────

export const BREAK_GLASS_OUTBOX_USED = 'ControlCenterBreakGlassUsed' as const;
export const BREAK_GLASS_OUTBOX_POST_REVIEW = 'ControlCenterBreakGlassPostUseReview' as const;
export const JIT_OUTBOX_ELEVATION_USED = 'ControlCenterJitElevationUsed' as const;

export type PrivilegedNotifyKind = 'USED' | 'POST_USE_REVIEW';

export interface PrivilegedNotifyInput {
  kind: PrivilegedNotifyKind;
  useKind: 'break_glass' | 'jit';
  actorSub: string;
  routeKey?: string | null;
  method?: string;
  mutating?: boolean;
  grantId?: string | null;
  jitGrantIds?: readonly string[];
  stepUpFresh?: boolean;
  legacyAlias?: boolean;
  reason?: string | null;
  scope?: { product?: string | null; market?: string | null; vertical?: string | null; orgId?: string | null } | null;
}

/** Record-only outbox shape — refs + roles metadata only; delivery always mock (no live WhatsApp/email). */
export function privilegedNotifyOutboxEvent(input: PrivilegedNotifyInput, now: Date = new Date()) {
  const type =
    input.kind === 'POST_USE_REVIEW'
      ? BREAK_GLASS_OUTBOX_POST_REVIEW
      : input.useKind === 'jit'
        ? JIT_OUTBOX_ELEVATION_USED
        : BREAK_GLASS_OUTBOX_USED;
  const aggregateId = input.grantId ?? input.jitGrantIds?.[0] ?? input.actorSub;
  return {
    type,
    aggregateType: input.useKind === 'jit' ? ('ControlCenterJitGrant' as const) : ('ControlCenterBreakGlass' as const),
    aggregateId,
    target: 'INTERNAL' as const,
    payload: {
      kind: input.kind,
      useKind: input.useKind,
      actorSub: input.actorSub,
      routeKey: input.routeKey ?? null,
      method: (input.method ?? 'GET').toUpperCase(),
      mutating: !!input.mutating,
      grantId: input.grantId ?? null,
      jitGrantIds: [...(input.jitGrantIds ?? [])],
      stepUpFresh: !!input.stepUpFresh,
      legacyAlias: !!input.legacyAlias,
      reason: input.reason ? String(input.reason).slice(0, 300) : null,
      scope: input.scope
        ? {
            product: input.scope.product ?? null,
            market: input.scope.market ?? null,
            vertical: input.scope.vertical ?? null,
            orgId: input.scope.orgId ?? null,
          }
        : null,
      notifiedAt: now.toISOString(),
      delivery: 'mock' as const,
    },
    dedupeKey: `cc:priv:${input.kind === 'POST_USE_REVIEW' ? 'review' : 'used'}:${input.useKind}:${aggregateId}:${input.routeKey ?? ''}:${input.method ?? ''}`.slice(0, 190),
  };
}

export type PostUseReview = {
  status: 'PENDING_REVIEW';
  useKind: 'break_glass' | 'jit';
  actorSub: string;
  grantId: string | null;
  usedAt: string;
  expiresAt: string | null;
  reason: string | null;
  scope: PrivilegedNotifyInput['scope'];
  checklist: readonly BreakGlassRequirement[];
  dueBy: string;
};

/** Plan a post-use review after privileged elevation ends (revoke / expire) or after a mutating break-glass write. */
export function planPostUseReview(opts: {
  useKind: 'break_glass' | 'jit';
  actorSub: string;
  grantId?: string | null;
  usedAt?: Date;
  expiresAt?: Date | null;
  reason?: string | null;
  scope?: PrivilegedNotifyInput['scope'];
  /** Review due window (default 24 h). */
  dueMs?: number;
}): PostUseReview {
  const usedAt = opts.usedAt ?? new Date();
  const dueMs = opts.dueMs ?? 24 * 60 * 60_000;
  return {
    status: 'PENDING_REVIEW',
    useKind: opts.useKind,
    actorSub: opts.actorSub,
    grantId: opts.grantId ?? null,
    usedAt: usedAt.toISOString(),
    expiresAt: opts.expiresAt ? opts.expiresAt.toISOString() : null,
    reason: opts.reason ? String(opts.reason).slice(0, 300) : null,
    scope: opts.scope ?? null,
    checklist: [...BREAK_GLASS_REQUIREMENTS],
    dueBy: new Date(usedAt.getTime() + dueMs).toISOString(),
  };
}

/** Mutating standing break-glass always prefers fresh MFA; enforcement is opt-in (see breakGlassStepUpActivation). */
export function privilegedUseMfaPreference(
  use: PrivilegedUse | null,
  env: NodeJS.ProcessEnv = process.env,
): { preferred: boolean; enforced: boolean } {
  if (!use || use.kind !== 'break_glass' || !use.mutating) return { preferred: false, enforced: false };
  return { preferred: true, enforced: breakGlassStepUpEnforced(env) };
}

/** Re-export classifier for SEC-05 suites that should not mock the decision under test. */
export { privilegedUseOf, isStandingBreakGlass };
