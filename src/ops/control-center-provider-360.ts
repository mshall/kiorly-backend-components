/**
 * PROV-01..15 — Healthcare Provider 360° Management Center (pure rules).
 *
 * Business Workspace operational registry over existing CS / Passport org universe.
 * Does not duplicate provider SoR or ingest clinical content. Health score is the
 * OB-36 / CS activation score (deterministic) — never an AI model.
 *
 * Activity intelligence separates lastLogin vs lastMeaningfulUsage. When a source
 * is unavailable the status is ACTIVITY_UNKNOWN (never invented).
 *
 * R10-02: login / session timestamps come from ActivitySignalPort (typed DTO). The
 * default port is UNAVAILABLE — do not hard-code forever-null loginOpts as design.
 */

import {
  CS_READ_ROLES,
  CS_REPORT_ROLES,
  CS_EXPORT_ROLES,
  CS_ACCOUNT_WRITE_ROLES,
  CS_THRESHOLDS,
  indicatorsFor,
  overallHealth,
  onboardingProgress,
  type CsOrgFacts,
  type OverallHealth,
} from './control-center-customer-success';
import {
  DEFAULT_ACTIVITY_THRESHOLDS,
  type ActivityPolicyThresholds,
} from './activity-policy';
import {
  filterMeaningfulUsageCandidates,
  type ActivitySignalCoverage,
  type ActivitySignalSource,
} from './activity-signal-contract';

export const PROV_ENABLE_ENV = 'CONTROL_CENTER_PROVIDER_360_ENABLED';
export const PROV_SAVED_VIEW_DOMAIN = 'provider_360';

/** OFF by default (ADR-023). */
export function provider360Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env[PROV_ENABLE_ENV] ?? '').trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'on';
}

export function provider360Denial(env: NodeJS.ProcessEnv = process.env): {
  code: 'FEATURE_DISABLED'; key: string; scope: 'env'; message: string;
} | null {
  if (provider360Enabled(env)) return null;
  return {
    code: 'FEATURE_DISABLED',
    key: PROV_ENABLE_ENV,
    scope: 'env',
    message: `Provider 360 is off (set ${PROV_ENABLE_ENV}=true to enable)`,
  };
}

const BREAK_GLASS = ['platform_owner', 'super_admin'] as const;

/**
 * Read registry + 360 overview tabs.
 * CS read seats plus Business finance/legal (tab-gated commercial/compliance).
 */
export const PROV_READ_ROLES: readonly string[] = [
  ...new Set([...CS_READ_ROLES, 'kiorly_finance', 'kiorly_legal']),
];
/** CRM / acquisition tab + notes. */
export const PROV_CRM_ROLES: readonly string[] = [...BREAK_GLASS, 'business_super_admin', 'kiorly_admin', 'kiorly_ops', 'kiorly_sales'];
/** Commercial / subscription summary (no high-risk financial mutation). */
export const PROV_COMMERCIAL_ROLES: readonly string[] = [...BREAK_GLASS, 'business_super_admin', 'kiorly_admin', 'kiorly_ops', 'kiorly_finance'];
/** Compliance / signals. */
export const PROV_COMPLIANCE_ROLES: readonly string[] = [...BREAK_GLASS, 'business_super_admin', 'kiorly_admin', 'kiorly_ops', 'kiorly_legal', 'kiorly_support'];
/** Bulk ops (governed, non-financial). */
export const PROV_BULK_ROLES: readonly string[] = [...CS_ACCOUNT_WRITE_ROLES];
/** Saved views + analytics export. */
export const PROV_EXPORT_ROLES: readonly string[] = [...CS_EXPORT_ROLES];
export const PROV_REPORT_ROLES: readonly string[] = [...CS_REPORT_ROLES];

export interface ProvCapabilities {
  read: boolean;
  crm: boolean;
  commercial: boolean;
  compliance: boolean;
  bulk: boolean;
  reports: boolean;
  exportCsv: boolean;
  manageAccounts: boolean;
}

export function provCapabilities(roles: readonly string[]): ProvCapabilities {
  const has = (list: readonly string[]) => roles.some((r) => list.includes(r));
  return {
    read: has(PROV_READ_ROLES),
    crm: has(PROV_CRM_ROLES),
    commercial: has(PROV_COMMERCIAL_ROLES),
    compliance: has(PROV_COMPLIANCE_ROLES),
    bulk: has(PROV_BULK_ROLES),
    reports: has(PROV_REPORT_ROLES),
    exportCsv: has(PROV_EXPORT_ROLES),
    manageAccounts: has(CS_ACCOUNT_WRITE_ROLES),
  };
}

/** Independent status dimensions (PROV registry columns). */
export const PROV_STATUS_DIMENSIONS = [
  'acquisition',
  'onboarding',
  'commercialReadiness',
  'subscription',
  'activity',
  'marketplace',
  'compliance',
] as const;
export type ProvStatusDimension = (typeof PROV_STATUS_DIMENSIONS)[number];

/**
 * Authoritative Business SaaS subscription lifecycle (R10-01).
 * Never derived from onboarding facts (subscriptionReady / payReady).
 * Missing / failed billing partner response ⇒ UNKNOWN (not FREE / NEVER_SUBSCRIBED).
 */
export const PROV_SUBSCRIPTION_STATUSES = [
  'NEVER_SUBSCRIBED',
  'FREE',
  'ACTIVE_TRIAL',
  'EXPIRED_TRIAL',
  'ACTIVE_PAID',
  'PENDING_ACTIVATION',
  'PENDING_PAYMENT',
  'PAST_DUE',
  'GRACE',
  'SUSPENDED',
  'CANCEL_SCHEDULED',
  'CANCELLED',
  'EXPIRED',
  'CHURNED',
  'REACTIVATED',
  'PREVIOUSLY_SUBSCRIBED',
  'UNKNOWN',
] as const;
export type ProvSubscriptionStatus = (typeof PROV_SUBSCRIPTION_STATUSES)[number];

export type ProvDimStatus =
  | 'LEAD'
  | 'IN_PIPELINE'
  | 'WON'
  | 'LOST'
  | 'NOT_STARTED'
  | 'IN_PROGRESS'
  | 'STALLED'
  | 'COMPLETE'
  | 'READY'
  | 'NOT_READY'
  | 'UNKNOWN'
  | 'ACTIVE'
  | 'STALE'
  | 'INACTIVE'
  | 'ACTIVITY_UNKNOWN'
  | 'LIVE'
  | 'PAUSED'
  | 'OFF_MARKET'
  | 'CLEAR'
  | 'WATCH'
  | 'AT_RISK'
  | ProvSubscriptionStatus;

export const PROV_TABS = [
  'overview',
  'acquisition',
  'onboarding',
  'commercial',
  'activity',
  'marketplace',
  'compliance',
  'adoption',
  'support',
  'migration',
] as const;
export type ProvTab = (typeof PROV_TABS)[number];

/** Permission-gated tabs — UI hide is not auth; API omits gated tab payloads. */
export function allowedProvTabs(roles: readonly string[]): ProvTab[] {
  const c = provCapabilities(roles);
  if (!c.read) return [];
  const tabs: ProvTab[] = ['overview', 'onboarding', 'activity', 'marketplace', 'adoption', 'support', 'migration'];
  if (c.crm) tabs.push('acquisition');
  if (c.commercial) tabs.push('commercial');
  if (c.compliance) tabs.push('compliance');
  return PROV_TABS.filter((t) => tabs.includes(t));
}

export const ORG_REF_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,63}$/;

const DAY = 86_400_000;
const ACTIVATED = ['ACTIVATED', 'RESTRICTED'];
const TERMINAL_APP = ['REJECTED', 'SUSPENDED', 'WITHDRAWN', 'EXPIRED'];
const PIPELINE_CONN = ['SUBMITTED', 'IN_REVIEW', 'AWAITING_APPROVAL', 'CHANGES_REQUESTED', 'APPROVED'];
const LOST_CONN = ['REJECTED', 'WITHDRAWN'];

export type ActivitySourceKind = 'LOGIN' | 'MEANINGFUL_USAGE' | 'UNAVAILABLE';

export interface ActivityPoint {
  at: string | null;
  status: 'KNOWN' | 'ACTIVITY_UNKNOWN';
  source: ActivitySourceKind;
  sourceDetail: string;
  /** Privacy-minimized event kind labels only (no PHI / free text). */
  eventKinds: string[];
  /** R10-02 observation completeness from ActivitySignalPort. */
  coverage: ActivitySignalCoverage;
}

export interface ProvActivity {
  lastLogin: ActivityPoint;
  lastMeaningfulUsage: ActivityPoint;
  /** Derived activity dimension status. */
  activityStatus: Extract<ProvDimStatus, 'ACTIVE' | 'STALE' | 'INACTIVE' | 'ACTIVITY_UNKNOWN'>;
  staleAfterDays: number;
  /** Port residual / source label (no PHI). */
  signalSource: ActivitySignalSource;
  signalDetail: string;
}

/** Options previously hard-coded via private loginOpts(); now fed by ActivitySignalPort. */
export interface ProvActivityOpts {
  lastLoginAt?: string | null;
  loginSourceAvailable?: boolean;
  /** Interactive session (distinct from successful auth) when the port supplies it. */
  lastInteractiveSessionAt?: string | null;
  /** Passport / signal meaningful-usage timestamp (already filtered for non-meaningful kinds). */
  signalMeaningfulUsageAt?: string | null;
  coverage?: ActivitySignalCoverage;
  signalSource?: ActivitySignalSource;
  detail?: string;
  eventKinds?: string[];
}

/**
 * Build activity intelligence. Login SoR comes from ActivitySignalPort — when UNAVAILABLE,
 * lastLogin is ACTIVITY_UNKNOWN (never invented).
 *
 * Meaningful usage uses operational timestamps only (application activity, connection live,
 * workflow utilization markers) plus optional port `lastMeaningfulUsageAt`.
 *
 * R10-02: TOKEN_REFRESH / HEALTH / POLL / M2M (and kin) are excluded via
 * `filterMeaningfulUsageCandidates` — they must never count as meaningful usage.
 */
export type ProvActivityThresholds = Pick<ActivityPolicyThresholds, 'activeDays' | 'atRiskDays' | 'inactiveDays'>;

export const DEFAULT_PROV_ACTIVITY_THRESHOLDS: ProvActivityThresholds = {
  activeDays: DEFAULT_ACTIVITY_THRESHOLDS.activeDays,
  atRiskDays: DEFAULT_ACTIVITY_THRESHOLDS.atRiskDays,
  inactiveDays: DEFAULT_ACTIVITY_THRESHOLDS.inactiveDays,
};

export function activityOf(
  f: CsOrgFacts,
  opts: ProvActivityOpts = {},
  now: Date = new Date(),
  staleDaysOrPolicy: number | ProvActivityThresholds = DEFAULT_PROV_ACTIVITY_THRESHOLDS,
): ProvActivity {
  const policy: ProvActivityThresholds =
    typeof staleDaysOrPolicy === 'number'
      ? { activeDays: staleDaysOrPolicy, atRiskDays: staleDaysOrPolicy * 4, inactiveDays: staleDaysOrPolicy * 4 }
      : staleDaysOrPolicy;
  const staleDays = policy.activeDays;
  const coverage = opts.coverage ?? (opts.loginSourceAvailable === true ? 'UNKNOWN' : 'UNKNOWN');
  const signalSource = opts.signalSource ?? (opts.loginSourceAvailable === true ? 'PASSPORT_ORG_AUTH' : 'UNAVAILABLE');
  const signalDetail = opts.detail ?? (opts.loginSourceAvailable === true ? 'activity_signal.port' : 'LOGIN_SOURCE_UNAVAILABLE');

  const loginAt = opts.lastLoginAt ?? opts.lastInteractiveSessionAt ?? null;
  const loginAvailable = opts.loginSourceAvailable === true && !!loginAt;
  const lastLogin: ActivityPoint = loginAvailable
    ? {
        at: loginAt!,
        status: 'KNOWN',
        source: 'LOGIN',
        sourceDetail: signalDetail || 'partner_auth.last_login_at',
        eventKinds: opts.eventKinds?.length ? [...opts.eventKinds] : ['LOGIN'],
        coverage,
      }
    : opts.loginSourceAvailable === true && coverage === 'NEVER_OBSERVED'
      ? {
          at: null,
          status: 'KNOWN',
          source: 'LOGIN',
          sourceDetail: 'NEVER_OBSERVED',
          eventKinds: [],
          coverage: 'NEVER_OBSERVED',
        }
      : {
          at: null,
          status: 'ACTIVITY_UNKNOWN',
          source: 'UNAVAILABLE',
          sourceDetail: signalDetail || 'LOGIN_SOURCE_UNAVAILABLE',
          eventKinds: [],
          coverage: 'UNKNOWN',
        };

  const rawCandidates: Array<{ at: string; kind: string }> = [];
  if (f.application?.lastActivityAt) rawCandidates.push({ at: f.application.lastActivityAt, kind: 'APPLICATION_ACTIVITY' });
  if (f.connection?.liveAt) rawCandidates.push({ at: f.connection.liveAt, kind: 'CONNECTION_LIVE' });
  if (f.firstBookingAt) rawCandidates.push({ at: f.firstBookingAt, kind: 'MARKETPLACE_BOOKING' });
  if (f.firstVerticalBookingAt) rawCandidates.push({ at: f.firstVerticalBookingAt, kind: 'VERTICAL_BOOKING' });
  if (f.firstIntegrationEventAt) rawCandidates.push({ at: f.firstIntegrationEventAt, kind: 'INTEGRATION_EVENT' });
  // Window counts prove usage SOMETIME in the adoption window, not when. The timestamp is therefore the window START (a lower bound), never "now":
  // stamping now made every organisation with one booking 29 days ago read as active today (WS-C defect C-009, fabricated activity).
  const windowStart = new Date(now.getTime() - CS_THRESHOLDS.adoptionWindowDays * DAY).toISOString();
  if (f.bookingsInWindow > 0) rawCandidates.push({ at: windowStart, kind: 'BOOKINGS_IN_WINDOW' });
  if (f.verticalBookingsInWindow > 0) rawCandidates.push({ at: windowStart, kind: 'VERTICAL_BOOKINGS_IN_WINDOW' });
  if (f.integrationEventsInWindow > 0) rawCandidates.push({ at: windowStart, kind: 'INTEGRATION_EVENTS_IN_WINDOW' });
  // Port may supply a pre-classified meaningful timestamp (refresh/health/poll/M2M already excluded).
  if (opts.signalMeaningfulUsageAt) {
    rawCandidates.push({ at: opts.signalMeaningfulUsageAt, kind: 'ACTIVITY_SIGNAL_MEANINGFUL_USAGE' });
  }

  // Exclude refresh / health / poll / M2M even if a future signal injects them into ops facts.
  const candidates = filterMeaningfulUsageCandidates(rawCandidates);
  candidates.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const top = candidates[0];
  const lastMeaningfulUsage: ActivityPoint = top
    ? {
        at: top.at,
        status: 'KNOWN',
        source: 'MEANINGFUL_USAGE',
        sourceDetail: top.kind.endsWith('_IN_WINDOW') ? 'WINDOW_LOWER_BOUND_EXACT_TIME_UNKNOWN' : 'operational_timestamps_privacy_minimized',
        eventKinds: [...new Set(candidates.slice(0, 5).map((c) => c.kind))],
        // Ops/product usage observed → clear NEVER_USED residual from the auth port.
        coverage: coverage === 'NEVER_USED' ? 'UNKNOWN' : coverage,
      }
    : {
        at: null,
        status: opts.loginSourceAvailable === true ? 'KNOWN' : 'ACTIVITY_UNKNOWN',
        source: opts.loginSourceAvailable === true ? 'MEANINGFUL_USAGE' : 'UNAVAILABLE',
        sourceDetail: opts.loginSourceAvailable === true ? 'NEVER_USED' : 'MEANINGFUL_USAGE_SOURCE_UNAVAILABLE',
        eventKinds: [],
        coverage: opts.loginSourceAvailable === true ? 'NEVER_USED' : 'UNKNOWN',
      };

  let activityStatus: ProvActivity['activityStatus'] = 'ACTIVITY_UNKNOWN';
  if (lastMeaningfulUsage.status === 'KNOWN' && lastMeaningfulUsage.at) {
    const days = Math.floor((now.getTime() - Date.parse(lastMeaningfulUsage.at)) / DAY);
    // Window-only evidence (exact time unknown) can show use within the window but never proves recent use: at best STALE, never ACTIVE.
    if (top && top.kind.endsWith('_IN_WINDOW')) activityStatus = 'STALE';
    else if (days <= policy.activeDays) activityStatus = 'ACTIVE';
    else if (days <= policy.atRiskDays) activityStatus = 'STALE';
    else activityStatus = 'INACTIVE';
  } else if (lastLogin.status === 'KNOWN' && lastLogin.at) {
    // Login alone never upgrades beyond STALE without meaningful usage.
    const days = Math.floor((now.getTime() - Date.parse(lastLogin.at)) / DAY);
    activityStatus = days <= policy.atRiskDays ? 'STALE' : 'INACTIVE';
  }

  return {
    lastLogin,
    lastMeaningfulUsage,
    activityStatus,
    staleAfterDays: staleDays,
    signalSource,
    signalDetail,
  };
}

export function acquisitionStatusOf(f: CsOrgFacts): ProvDimStatus {
  const c = f.connection;
  if (c) {
    if (c.status === 'LIVE' || c.status === 'APPROVED') return 'WON';
    if (LOST_CONN.includes(c.status)) return 'LOST';
    if (PIPELINE_CONN.includes(c.status)) return 'IN_PIPELINE';
  }
  const a = f.application;
  if (a) {
    if (TERMINAL_APP.includes(a.status)) return 'LOST';
    if (ACTIVATED.includes(a.status)) return 'WON';
    return 'IN_PIPELINE';
  }
  return 'LEAD';
}

export function onboardingStatusOf(f: CsOrgFacts, now: Date = new Date()): ProvDimStatus {
  const a = f.application;
  if (!a && !f.connection) return 'NOT_STARTED';
  if (a && ACTIVATED.includes(a.status)) return 'COMPLETE';
  if (a && TERMINAL_APP.includes(a.status)) return 'STALLED';
  if (f.connection?.status === 'LIVE') return 'COMPLETE';
  const prog = onboardingProgress(f, now);
  if (prog.daysSinceActivity != null && prog.daysSinceActivity > CS_THRESHOLDS.onboardingStallDays) return 'STALLED';
  if (a || f.connection) return 'IN_PROGRESS';
  return 'NOT_STARTED';
}

/**
 * Onboarding commercial readiness only (subscriptionReady / payReady facts).
 * Independent of billing SoR — READY never implies ACTIVE_PAID.
 */
export function commercialReadinessOf(f: CsOrgFacts): Extract<ProvDimStatus, 'READY' | 'NOT_READY' | 'UNKNOWN'> {
  if (f.application?.facts.subscriptionReady || f.application?.facts.payReady) return 'READY';
  if (f.application || f.connection) return 'NOT_READY';
  return 'UNKNOWN';
}

/** @deprecated Use commercialReadinessOf — kept for call-site migration clarity. */
export const commercialStatusOf = commercialReadinessOf;

/** Input for mapping FIN-01 / product billing projection → Provider 360 subscription status. */
export type ProvBillingInput = {
  /**
   * false when the partner billing door is missing, failed, or not attempted for this org's vertical.
   * Must yield UNKNOWN (never FREE / NEVER_SUBSCRIBED).
   */
  available: boolean;
  /** Validated projection row when the door answered and an org match exists. */
  projection?: {
    subscriptionStatus: string;
    contractedRecurringMinor?: number | null;
    trialEndsAt?: string | null;
    cancelExpandContract?: { cancelAtPeriodEnd?: boolean | null } | null;
    reasonCode?: string | null;
  } | null;
  /** Door answered with a validated snapshot but no row for this org. */
  orgAbsentFromSnapshot?: boolean;
  /**
   * True only when the billing door contract proves source + pagination + history
   * completeness and freshness. Absence without this proof is UNKNOWN.
   */
  snapshotCompletenessProven?: boolean;
  /**
   * True only when a history row for this org was actually returned.
   * Never inferred from missing current rows or invented timestamps.
   */
  previouslySubscribed?: boolean;
  /** Concurrent matching rows disagreed — do not collapse. */
  concurrentConflict?: boolean;
  now?: Date;
};

/**
 * Map authoritative billing projection → ProvSubscriptionStatus.
 * Does not invent paid from registration, listing, or onboarding readiness.
 */
export function subscriptionStatusOf(input: ProvBillingInput): ProvSubscriptionStatus {
  if (!input.available) return 'UNKNOWN';
  if (input.concurrentConflict) return 'UNKNOWN';
  const p = input.projection;
  if (!p) {
    // History evidence beats absence. Do not invent NEVER_SUBSCRIBED without coverage proof.
    if (input.previouslySubscribed === true) return 'PREVIOUSLY_SUBSCRIBED';
    return input.orgAbsentFromSnapshot && input.snapshotCompletenessProven === true
      ? 'NEVER_SUBSCRIBED'
      : 'UNKNOWN';
  }
  const raw = (p.subscriptionStatus ?? '').toUpperCase();
  if (raw === 'UNAVAILABLE' || raw === 'UNKNOWN' || raw === '') return 'UNKNOWN';

  const now = input.now ?? new Date();
  const trialEnded =
    typeof p.trialEndsAt === 'string' && Number.isFinite(Date.parse(p.trialEndsAt))
      ? Date.parse(p.trialEndsAt) < now.getTime()
      : false;
  const cancelScheduled = p.cancelExpandContract?.cancelAtPeriodEnd === true;
  const reason = (p.reasonCode ?? '').toUpperCase();

  if (reason.includes('PENDING_PAYMENT') || reason.includes('AWAITING_PAYMENT')) return 'PENDING_PAYMENT';
  if (reason.includes('PENDING_ACTIVATION') || reason.includes('AWAITING_ACTIVATION')) return 'PENDING_ACTIVATION';
  if (reason.includes('REACTIVATED') || reason.includes('REACTIVATION')) return 'REACTIVATED';
  if (reason.includes('CHURN')) return 'CHURNED';

  if (raw === 'TRIALING') return trialEnded ? 'EXPIRED_TRIAL' : 'ACTIVE_TRIAL';
  if (raw === 'PAST_DUE') return 'PAST_DUE';
  if (raw === 'GRACE') return 'GRACE';
  if (raw === 'SUSPENDED' || raw === 'READ_ONLY') return 'SUSPENDED';
  if (raw === 'CANCELLED') {
    if (cancelScheduled) return 'CANCEL_SCHEDULED';
    if (trialEnded) return 'EXPIRED_TRIAL';
    return 'CANCELLED';
  }
  if (raw === 'EXPIRED') return 'EXPIRED';
  if (raw === 'ACTIVE') {
    if (cancelScheduled) return 'CANCEL_SCHEDULED';
    // Authoritative free plan: contracted amount explicitly 0 (never invent zeros when amount is null).
    if (p.contractedRecurringMinor === 0) return 'FREE';
    if (typeof p.contractedRecurringMinor === 'number' && p.contractedRecurringMinor > 0) return 'ACTIVE_PAID';
    // ACTIVE without a bound amount — paid/free unknown; do not invent ACTIVE_PAID.
    return 'UNKNOWN';
  }
  return 'UNKNOWN';
}

export function marketplaceStatusOf(f: CsOrgFacts): ProvDimStatus {
  if (f.connection?.status === 'LIVE' || f.listings.live > 0) return 'LIVE';
  if (f.connection?.status === 'PAUSED' || f.listings.paused > 0) return 'PAUSED';
  return 'OFF_MARKET';
}

export function complianceStatusOf(f: CsOrgFacts): ProvDimStatus {
  if (f.activationScore == null && !f.openSignals.length) return 'UNKNOWN';
  if (f.openSignals.length >= 3 || (f.activationScore != null && f.activationScore < CS_THRESHOLDS.activationScoreRedBelow)) return 'AT_RISK';
  if (f.openSignals.length > 0 || (f.activationScore != null && f.activationScore < 100)) return 'WATCH';
  return 'CLEAR';
}

export interface ProvStatusDims {
  acquisition: ProvDimStatus;
  onboarding: ProvDimStatus;
  /** Onboarding readiness (subscriptionReady / payReady) — not billing SoR. */
  commercialReadiness: Extract<ProvDimStatus, 'READY' | 'NOT_READY' | 'UNKNOWN'>;
  /** Authoritative billing lifecycle — UNKNOWN when billing unavailable. */
  subscription: ProvSubscriptionStatus;
  activity: ProvDimStatus;
  marketplace: ProvDimStatus;
  compliance: ProvDimStatus;
  /**
   * @deprecated Alias of commercialReadiness for older clients.
   * READY never means ACTIVE_PAID.
   */
  commercial: Extract<ProvDimStatus, 'READY' | 'NOT_READY' | 'UNKNOWN'>;
}

export function statusDimensionsOf(
  f: CsOrgFacts,
  activity: ProvActivity,
  now: Date = new Date(),
  billing: ProvBillingInput = { available: false },
): ProvStatusDims {
  const commercialReadiness = commercialReadinessOf(f);
  return {
    acquisition: acquisitionStatusOf(f),
    onboarding: onboardingStatusOf(f, now),
    commercialReadiness,
    commercial: commercialReadiness,
    subscription: subscriptionStatusOf({ ...billing, now: billing.now ?? now }),
    activity: activity.activityStatus,
    marketplace: marketplaceStatusOf(f),
    compliance: complianceStatusOf(f),
  };
}

/**
 * Deterministic health score from CS / OB-36 activation signals.
 * Returns null (UNKNOWN) when the evaluator has never produced a score — never invent.
 */
export function provHealthScore(f: CsOrgFacts): { score: number | null; source: string; formula: string; overall: OverallHealth } {
  const indicators = indicatorsFor(f, new Date());
  // D-71: one canonical definition, including severe SAFETY / RELIABILITY overrides.
  const overall = overallHealth(indicators, f.severeHealthEvents ?? []);
  return {
    score: f.activationScore,
    source: 'ProviderSuccessSignal + OB-36 healthScore (via Customer Success facts)',
    formula: '100 − Σ weight(open signal kinds); null until evaluator has run',
    overall,
  };
}

export interface ProvRegistryRow {
  orgRef: string;
  name: string | null;
  nameAr: string | null;
  product: string | null;
  market: string;
  canonicalOrgId: string | null;
  ownerSub: string | null;
  statuses: ProvStatusDims;
  /** Convenience mirror of statuses.subscription for filters / CSV. */
  subscriptionStatus: ProvSubscriptionStatus;
  healthScore: number | null;
  health: OverallHealth;
  lastLoginAt: string | null;
  lastMeaningfulUsageAt: string | null;
  activityStatus: ProvActivity['activityStatus'];
  openSignals: number;
  openTasks: number;
  openEscalations: number;
}

export function registryRowOf(
  f: CsOrgFacts,
  opts: ProvActivityOpts & { billing?: ProvBillingInput; activityThresholds?: ProvActivityThresholds } = {},
  now: Date = new Date(),
): ProvRegistryRow {
  const activity = activityOf(f, opts, now, opts.activityThresholds ?? DEFAULT_PROV_ACTIVITY_THRESHOLDS);
  const health = provHealthScore(f);
  const billing = opts.billing ?? { available: false };
  const statuses = statusDimensionsOf(f, activity, now, billing);
  return {
    orgRef: f.orgRef,
    name: f.name,
    nameAr: f.nameAr,
    product: f.product,
    market: f.market,
    canonicalOrgId: f.canonicalOrgId,
    ownerSub: f.account?.ownerSub ?? null,
    statuses,
    subscriptionStatus: statuses.subscription,
    healthScore: health.score,
    health: health.overall,
    lastLoginAt: activity.lastLogin.at,
    lastMeaningfulUsageAt: activity.lastMeaningfulUsage.at,
    activityStatus: activity.activityStatus,
    openSignals: f.openSignals.length,
    openTasks: f.tasks.openTasks,
    openEscalations: f.tasks.openEscalations,
  };
}

export interface ProvListFilter {
  q?: string;
  market?: string;
  product?: string;
  owner?: string;
  health?: string;
  acquisition?: string;
  onboarding?: string;
  /** Onboarding readiness filter (READY / NOT_READY / UNKNOWN). */
  commercialReadiness?: string;
  /** @deprecated Alias of commercialReadiness. */
  commercial?: string;
  /** Authoritative subscription lifecycle filter. */
  subscription?: string;
  activity?: string;
  marketplace?: string;
  compliance?: string;
  page?: number;
  pageSize?: number;
  /** Stable cursor: last orgRef from the previous page (assignment-preserving). */
  cursor?: string;
}

/** Filters that require enriched CS facts / billing (cannot be applied on the cheap org index alone). */
export function provFilterNeedsEnrichedFacts(f: ProvListFilter): boolean {
  return !!(
    f.health
    || f.acquisition
    || f.onboarding
    || f.commercial
    || f.commercialReadiness
    || f.subscription
    || f.activity
    || f.marketplace
    || f.compliance
  );
}

/** Server-side filter — never browser-only. Operates on already ABAC-scoped rows. */
export function filterProvRows(rows: readonly ProvRegistryRow[], f: ProvListFilter, callerSub: string): ProvRegistryRow[] {
  const q = f.q?.trim().toLowerCase();
  const readiness = (f.commercialReadiness ?? f.commercial)?.toUpperCase();
  const subscription = f.subscription?.toUpperCase();
  return rows.filter((r) => {
    if (f.market && r.market.toUpperCase() !== f.market.toUpperCase()) return false;
    if (f.product && (r.product ?? '').toUpperCase() !== f.product.toUpperCase()) return false;
    if (f.health && r.health !== f.health.toUpperCase()) return false;
    if (f.owner === 'me' && r.ownerSub !== callerSub) return false;
    if (f.owner === 'unassigned' && r.ownerSub) return false;
    if (f.owner && f.owner !== 'me' && f.owner !== 'unassigned' && r.ownerSub !== f.owner) return false;
    if (f.acquisition && r.statuses.acquisition !== f.acquisition.toUpperCase()) return false;
    if (f.onboarding && r.statuses.onboarding !== f.onboarding.toUpperCase()) return false;
    if (readiness && r.statuses.commercialReadiness !== readiness) return false;
    if (subscription && r.subscriptionStatus !== subscription) return false;
    if (f.activity && r.statuses.activity !== f.activity.toUpperCase()) return false;
    if (f.marketplace && r.statuses.marketplace !== f.marketplace.toUpperCase()) return false;
    if (f.compliance && r.statuses.compliance !== f.compliance.toUpperCase()) return false;
    if (q && !(
      r.orgRef.toLowerCase().includes(q)
      || (r.name ?? '').toLowerCase().includes(q)
      || (r.nameAr ?? '').includes(f.q!.trim())
    )) return false;
    return true;
  });
}

/** Cheap index-level filter (market / product / owner / q) — assignment scope already applied. */
export function filterProvIndexRows<T extends {
  orgRef: string;
  market: string;
  product: string | null;
  name: string | null;
  nameAr: string | null;
  ownerSub: string | null;
}>(rows: readonly T[], f: ProvListFilter, callerSub: string): T[] {
  const q = f.q?.trim().toLowerCase();
  return rows.filter((r) => {
    if (f.market && r.market.toUpperCase() !== f.market.toUpperCase()) return false;
    if (f.product && (r.product ?? '').toUpperCase() !== f.product.toUpperCase()) return false;
    if (f.owner === 'me' && r.ownerSub !== callerSub) return false;
    if (f.owner === 'unassigned' && r.ownerSub) return false;
    if (f.owner && f.owner !== 'me' && f.owner !== 'unassigned' && r.ownerSub !== f.owner) return false;
    if (q && !(
      r.orgRef.toLowerCase().includes(q)
      || (r.name ?? '').toLowerCase().includes(q)
      || (r.nameAr ?? '').includes(f.q!.trim())
    )) return false;
    return true;
  });
}

const HEALTH_ORDER: Record<OverallHealth, number> = { RED: 0, AMBER: 1, UNKNOWN: 2, GREEN: 3 };

export function sortProvRows(rows: ProvRegistryRow[]): ProvRegistryRow[] {
  return rows.sort(
    (a, b) =>
      HEALTH_ORDER[a.health] - HEALTH_ORDER[b.health]
      || (a.healthScore ?? 999) - (b.healthScore ?? 999)
      || b.openEscalations - a.openEscalations
      || a.orgRef.localeCompare(b.orgRef),
  );
}

export function paginateProvRows<T>(rows: readonly T[], page = 1, pageSize = 50): {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
} {
  const size = Math.min(Math.max(Number(pageSize) || 50, 1), 200);
  const p = Math.max(Number(page) || 1, 1);
  const total = rows.length;
  const totalPages = Math.max(1, Math.ceil(total / size));
  const start = (p - 1) * size;
  return { items: rows.slice(start, start + size) as T[], page: p, pageSize: size, total, totalPages };
}

export function parseProvListQuery(q: Record<string, string | undefined>): ProvListFilter {
  const num = (v: string | undefined, fallback: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  };
  const readiness = (q.commercialReadiness ?? q.commercial)?.trim().toUpperCase() || undefined;
  return {
    q: q.q?.trim() || undefined,
    market: q.market?.trim().toUpperCase() || undefined,
    product: q.product?.trim().toUpperCase() || undefined,
    owner: q.owner?.trim() || undefined,
    health: q.health?.trim().toUpperCase() || undefined,
    acquisition: q.acquisition?.trim().toUpperCase() || undefined,
    onboarding: q.onboarding?.trim().toUpperCase() || undefined,
    commercialReadiness: readiness,
    commercial: readiness,
    subscription: q.subscription?.trim().toUpperCase() || undefined,
    activity: q.activity?.trim().toUpperCase() || undefined,
    marketplace: q.marketplace?.trim().toUpperCase() || undefined,
    compliance: q.compliance?.trim().toUpperCase() || undefined,
    page: num(q.page, 1),
    pageSize: num(q.pageSize, 50),
    cursor: q.cursor?.trim() || undefined,
  };
}

/** Apply a stable orgRef cursor after sort; page/pageSize still apply to the remainder. */
export function applyProvCursor<T extends { orgRef: string }>(rows: readonly T[], cursor?: string): T[] {
  if (!cursor) return [...rows];
  const idx = rows.findIndex((r) => r.orgRef === cursor);
  if (idx < 0) return [...rows];
  return rows.slice(idx + 1) as T[];
}

export function parseSavedViewBody(body: Record<string, unknown>): { name: string; filters: ProvListFilter; columns: string[] } {
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 80) throw Object.assign(new Error('SAVED_NAME_INVALID'), { code: 'SAVED_NAME_INVALID' });
  const filtersRaw = (body.filters && typeof body.filters === 'object' ? body.filters : {}) as Record<string, string | undefined>;
  const filters = parseProvListQuery(filtersRaw);
  delete (filters as { page?: number }).page;
  delete (filters as { pageSize?: number }).pageSize;
  const columns = Array.isArray(body.columns)
    ? body.columns.filter((c): c is string => typeof c === 'string').slice(0, 24)
    : [...PROV_STATUS_DIMENSIONS, 'healthScore', 'orgRef', 'market'];
  return { name, filters, columns };
}

/** Allowed bulk actions — no auto high-risk financial changes. */
export const PROV_BULK_ACTIONS = ['ASSIGN_OWNER', 'ADD_CS_TAG', 'EXPORT_SELECTION'] as const;
export type ProvBulkAction = (typeof PROV_BULK_ACTIONS)[number];

export function assertProvBulkAction(action: string): ProvBulkAction {
  const a = action.toUpperCase();
  if (!(PROV_BULK_ACTIONS as readonly string[]).includes(a)) {
    throw Object.assign(new Error('BULK_ACTION_FORBIDDEN'), { code: 'BULK_ACTION_FORBIDDEN' });
  }
  // Explicit deny of financial verbs even if someone extends the list incorrectly.
  if (/REFUND|PAYOUT|CHARGE|PRICE|COMMISSION|BILLING/.test(a)) {
    throw Object.assign(new Error('BULK_FINANCIAL_FORBIDDEN'), { code: 'BULK_FINANCIAL_FORBIDDEN' });
  }
  return a as ProvBulkAction;
}

/** Secure export domain id stored on ControlCenterExportRequest (ENT-04 framework). */
export const PROV_EXPORT_DOMAIN = 'provider_registry' as const;

/**
 * Field-level allow-list for Provider Registry exports.
 * No clinical, contact (phone/email), or financial amount columns.
 */
export const PROV_EXPORT_COLUMNS = [
  'orgRef',
  'market',
  'product',
  'ownerSub',
  'health',
  'healthScore',
  'activityStatus',
  'acquisition',
  'onboarding',
  'commercial',
  'marketplace',
  'compliance',
  'openSignals',
  'openTasks',
  'openEscalations',
] as const;

export type ProvExportColumn = (typeof PROV_EXPORT_COLUMNS)[number];

/** Columns / keys that must never appear in a Provider Registry export. */
export const PROV_EXPORT_DENIED_FIELD_RE =
  /phone|email|contact|iban|accountNumber|amount|commission|payout|refund|price|clinical|diagnos|prescription|labResult|radiology|phi|attachment|nameAr|canonicalOrgId/i;

export function assertProvExportColumns(requested: readonly string[] | null | undefined): ProvExportColumn[] {
  const allow = new Set<string>(PROV_EXPORT_COLUMNS);
  const cols = requested?.length
    ? requested.map((c) => c.trim()).filter((c) => c && allow.has(c))
    : [...PROV_EXPORT_COLUMNS];
  const denied = (requested ?? []).find((c) => PROV_EXPORT_DENIED_FIELD_RE.test(c));
  if (denied) {
    throw Object.assign(new Error('FORBIDDEN_EXPORT_FIELD'), { code: 'FORBIDDEN_EXPORT_FIELD', field: denied });
  }
  if (!cols.length) {
    throw Object.assign(new Error('COLUMNS_EMPTY'), { code: 'COLUMNS_EMPTY' });
  }
  return cols as ProvExportColumn[];
}

/** Project a registry row onto the export allow-list (operational metadata only). */
export function provExportRowOf(r: ProvRegistryRow): Record<ProvExportColumn, string | number | null> {
  return {
    orgRef: r.orgRef,
    market: r.market,
    product: r.product,
    ownerSub: r.ownerSub,
    health: r.health,
    healthScore: r.healthScore,
    activityStatus: r.activityStatus,
    acquisition: r.statuses.acquisition,
    onboarding: r.statuses.onboarding,
    commercial: r.statuses.commercial,
    marketplace: r.statuses.marketplace,
    compliance: r.statuses.compliance,
    openSignals: r.openSignals,
    openTasks: r.openTasks,
    openEscalations: r.openEscalations,
  };
}

export type ProvBulkItemOutcome = {
  orgRef: string;
  status: 'ok' | 'denied' | 'conflict' | 'error';
  code?: string;
  revision?: number;
};

export function parseBulkRevisions(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!ORG_REF_RE.test(k)) continue;
    const n = typeof v === 'number' ? v : Number(v);
    if (Number.isInteger(n) && n >= 0) out[k] = n;
  }
  return out;
}
