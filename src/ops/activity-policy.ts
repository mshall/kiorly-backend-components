/**
 * R10-19 — Configurable activity classification policies (pure rules).
 *
 * Versioned thresholds via authorized CC workflows. Defaults are PROPOSED_DEFAULT (not immutable).
 * Coordinates with R10-02 ActivitySignalPort (#281): never invent timestamps; UNAVAILABLE → ACTIVITY_UNKNOWN.
 */

export const ACTIVITY_POLICY_ENABLE_ENV = 'CONTROL_CENTER_ACTIVITY_POLICY_ENABLED';

/** OFF by default (ADR-023). */
export function activityPolicyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env[ACTIVITY_POLICY_ENABLE_ENV] ?? '').trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'on';
}

export function activityPolicyDenial(env: NodeJS.ProcessEnv = process.env): {
  code: 'FEATURE_DISABLED';
  key: string;
  scope: 'env';
  message: string;
} | null {
  if (activityPolicyEnabled(env)) return null;
  return {
    code: 'FEATURE_DISABLED',
    key: ACTIVITY_POLICY_ENABLE_ENV,
    scope: 'env',
    message: `Activity policies are off (set ${ACTIVITY_POLICY_ENABLE_ENV}=true to enable)`,
  };
}

const BREAK_GLASS = ['platform_owner', 'super_admin'] as const;

export const ACTIVITY_POLICY_READ_ROLES: readonly string[] = [
  ...BREAK_GLASS,
  'business_super_admin',
  'kiorly_admin',
  'kiorly_ops',
  'kiorly_sales',
  'kiorly_support',
];
export const ACTIVITY_POLICY_WRITE_ROLES: readonly string[] = [
  ...BREAK_GLASS,
  'business_super_admin',
  'kiorly_admin',
  'kiorly_ops',
];

export const PROPOSED_DEFAULT_MARKER = 'PROPOSED_DEFAULT' as const;
export const AUTHORIZED_MARKER = 'AUTHORIZED' as const;

export type ActivityBucket =
  | 'RECENTLY_ACTIVE'
  | 'ACTIVE'
  | 'AT_RISK'
  | 'INACTIVE'
  | 'DORMANT'
  | 'ACTIVITY_UNKNOWN';

export interface ActivityPolicyThresholds {
  /** Days since meaningful activity → RECENTLY_ACTIVE upper bound (inclusive). */
  recentlyActiveDays: number;
  /** Days → ACTIVE upper bound. */
  activeDays: number;
  /** Days → AT_RISK upper bound. */
  atRiskDays: number;
  /** Days → INACTIVE upper bound; beyond → DORMANT. */
  inactiveDays: number;
  /** Alias retained for clarity; dormancy starts after inactiveDays. */
  dormantAfterDays: number;
}

/** Proposed defaults — mutable via authorized CC workflow; not launch-locked immutable. */
export const DEFAULT_ACTIVITY_THRESHOLDS: ActivityPolicyThresholds = {
  recentlyActiveDays: 3,
  activeDays: 7,
  atRiskDays: 21,
  inactiveDays: 45,
  dormantAfterDays: 45,
};

export const DEFAULT_MEANINGFUL_KINDS_BY_VERTICAL: Record<string, readonly string[]> = {
  ALL: ['APPLICATION_ACTIVITY', 'CONNECTION_LIVE', 'MARKETPLACE_BOOKING', 'VERTICAL_BOOKING', 'INTEGRATION_EVENT'],
  CLINIC: ['APPLICATION_ACTIVITY', 'CONNECTION_LIVE', 'MARKETPLACE_BOOKING', 'FIRST_ENCOUNTER_PROXY'],
  PHARMACY: ['APPLICATION_ACTIVITY', 'CONNECTION_LIVE', 'VERTICAL_BOOKING', 'ORDER_WORKFLOW'],
  LAB: ['APPLICATION_ACTIVITY', 'CONNECTION_LIVE', 'VERTICAL_BOOKING', 'RESULT_WORKFLOW'],
  RADIOLOGY: ['APPLICATION_ACTIVITY', 'CONNECTION_LIVE', 'VERTICAL_BOOKING', 'STUDY_WORKFLOW'],
  DENTAL: ['APPLICATION_ACTIVITY', 'CONNECTION_LIVE', 'MARKETPLACE_BOOKING', 'VERTICAL_BOOKING'],
  NURSING: ['APPLICATION_ACTIVITY', 'CONNECTION_LIVE', 'VERTICAL_BOOKING', 'VISIT_WORKFLOW'],
};

export const DEFAULT_PRODUCT_MILESTONES: readonly string[] = [
  'APPLICATION_SUBMITTED',
  'CONNECTION_LIVE',
  'FIRST_BOOKING',
  'SUBSCRIPTION_READY',
  'PAY_READY',
];

export interface ActivitySignalInput {
  /** When false/unavailable — bucket is ACTIVITY_UNKNOWN (never invent). */
  available: boolean;
  lastMeaningfulUsageAt?: string | null;
  lastSuccessfulAuthAt?: string | null;
  eventKinds?: readonly string[];
  /** Optional reason when unavailable (e.g. ActivitySignalPort UNAVAILABLE). */
  unavailableReason?: string;
}

export function validateThresholds(t: Partial<ActivityPolicyThresholds>): ActivityPolicyThresholds | { error: string } {
  const out: ActivityPolicyThresholds = {
    recentlyActiveDays: Number(t.recentlyActiveDays ?? DEFAULT_ACTIVITY_THRESHOLDS.recentlyActiveDays),
    activeDays: Number(t.activeDays ?? DEFAULT_ACTIVITY_THRESHOLDS.activeDays),
    atRiskDays: Number(t.atRiskDays ?? DEFAULT_ACTIVITY_THRESHOLDS.atRiskDays),
    inactiveDays: Number(t.inactiveDays ?? DEFAULT_ACTIVITY_THRESHOLDS.inactiveDays),
    dormantAfterDays: Number(t.dormantAfterDays ?? t.inactiveDays ?? DEFAULT_ACTIVITY_THRESHOLDS.dormantAfterDays),
  };
  const vals = [out.recentlyActiveDays, out.activeDays, out.atRiskDays, out.inactiveDays, out.dormantAfterDays];
  if (vals.some((n) => !Number.isFinite(n) || n < 0 || n > 3650)) {
    return { error: 'threshold days must be 0..3650' };
  }
  if (!(out.recentlyActiveDays <= out.activeDays && out.activeDays <= out.atRiskDays && out.atRiskDays <= out.inactiveDays)) {
    return { error: 'thresholds must be ordered: recentlyActive ≤ active ≤ atRisk ≤ inactive' };
  }
  return out;
}

/**
 * Classify activity bucket from optional signal timestamps + versioned thresholds.
 * Never invents timestamps: unavailable signal → ACTIVITY_UNKNOWN.
 */
export function classifyActivityBucket(
  signal: ActivitySignalInput,
  thresholds: ActivityPolicyThresholds = DEFAULT_ACTIVITY_THRESHOLDS,
  now: Date = new Date(),
  meaningfulAllowList?: readonly string[],
): {
  bucket: ActivityBucket;
  daysSinceMeaningful: number | null;
  usedAt: string | null;
  source: 'MEANINGFUL_USAGE' | 'LOGIN_ONLY' | 'UNAVAILABLE';
  detail: string;
} {
  if (!signal.available) {
    return {
      bucket: 'ACTIVITY_UNKNOWN',
      daysSinceMeaningful: null,
      usedAt: null,
      source: 'UNAVAILABLE',
      detail: signal.unavailableReason ?? 'ACTIVITY_SIGNAL_UNAVAILABLE',
    };
  }

  const allow = new Set((meaningfulAllowList ?? []).map((k) => k.toUpperCase()));
  const kinds = (signal.eventKinds ?? []).map((k) => k.toUpperCase());
  if (allow.size && kinds.length && !kinds.some((k) => allow.has(k))) {
    // Signal present but no meaningful kinds for this vertical policy → UNKNOWN rather than invent usage.
    return {
      bucket: 'ACTIVITY_UNKNOWN',
      daysSinceMeaningful: null,
      usedAt: null,
      source: 'UNAVAILABLE',
      detail: 'NO_VERTICAL_MEANINGFUL_KIND',
    };
  }

  const usedAt = signal.lastMeaningfulUsageAt ?? null;
  if (!usedAt) {
    // Login alone never fabricates meaningful activity — stay UNKNOWN or treat as at-risk only when login known?
    // Spec: preserve ACTIVITY_UNKNOWN when telemetry unavailable for meaningful usage.
    if (!signal.lastSuccessfulAuthAt) {
      return {
        bucket: 'ACTIVITY_UNKNOWN',
        daysSinceMeaningful: null,
        usedAt: null,
        source: 'UNAVAILABLE',
        detail: 'NO_MEANINGFUL_USAGE_TIMESTAMP',
      };
    }
    const daysLogin = Math.floor((now.getTime() - Date.parse(signal.lastSuccessfulAuthAt)) / 86_400_000);
    if (!Number.isFinite(daysLogin)) {
      return {
        bucket: 'ACTIVITY_UNKNOWN',
        daysSinceMeaningful: null,
        usedAt: null,
        source: 'UNAVAILABLE',
        detail: 'LOGIN_TIMESTAMP_UNPARSEABLE',
      };
    }
    // Login without meaningful usage: never RECENTLY_ACTIVE/ACTIVE — at best AT_RISK/INACTIVE/DORMANT.
    let bucket: ActivityBucket = 'DORMANT';
    if (daysLogin <= thresholds.atRiskDays) bucket = 'AT_RISK';
    else if (daysLogin <= thresholds.inactiveDays) bucket = 'INACTIVE';
    return {
      bucket,
      daysSinceMeaningful: null,
      usedAt: null,
      source: 'LOGIN_ONLY',
      detail: 'LOGIN_WITHOUT_MEANINGFUL_USAGE',
    };
  }

  const days = Math.floor((now.getTime() - Date.parse(usedAt)) / 86_400_000);
  if (!Number.isFinite(days) || days < 0) {
    return {
      bucket: 'ACTIVITY_UNKNOWN',
      daysSinceMeaningful: null,
      usedAt: null,
      source: 'UNAVAILABLE',
      detail: 'MEANINGFUL_TIMESTAMP_UNPARSEABLE',
    };
  }

  let bucket: ActivityBucket = 'DORMANT';
  if (days <= thresholds.recentlyActiveDays) bucket = 'RECENTLY_ACTIVE';
  else if (days <= thresholds.activeDays) bucket = 'ACTIVE';
  else if (days <= thresholds.atRiskDays) bucket = 'AT_RISK';
  else if (days <= thresholds.inactiveDays) bucket = 'INACTIVE';

  return {
    bucket,
    daysSinceMeaningful: days,
    usedAt,
    source: 'MEANINGFUL_USAGE',
    detail: 'CLASSIFIED_FROM_SIGNAL',
  };
}

/**
 * Adapt R10-02 ActivitySignalPort availability into ActivitySignalInput without inventing fields.
 * Compatible with #281 DTO shape when that PR merges.
 */
export function signalInputFromActivityPort(availability: {
  status: 'AVAILABLE' | 'UNAVAILABLE';
  signal?: {
    lastMeaningfulUsageAt: string | null;
    lastSuccessfulAuthAt: string | null;
    eventKinds?: string[];
  };
  reason?: string;
}): ActivitySignalInput {
  if (availability.status !== 'AVAILABLE' || !availability.signal) {
    return {
      available: false,
      unavailableReason: availability.reason ?? 'ACTIVITY_SIGNAL_PORT_UNAVAILABLE',
    };
  }
  return {
    available: true,
    lastMeaningfulUsageAt: availability.signal.lastMeaningfulUsageAt,
    lastSuccessfulAuthAt: availability.signal.lastSuccessfulAuthAt,
    eventKinds: availability.signal.eventKinds ?? [],
  };
}

export function proposedDefaultPolicyPayload(vertical: string = 'ALL') {
  const v = vertical.toUpperCase();
  return {
    thresholds: { ...DEFAULT_ACTIVITY_THRESHOLDS },
    meaningfulActivityKinds: [...(DEFAULT_MEANINGFUL_KINDS_BY_VERTICAL[v] ?? DEFAULT_MEANINGFUL_KINDS_BY_VERTICAL.ALL)],
    productMilestones: [...DEFAULT_PRODUCT_MILESTONES],
    marker: PROPOSED_DEFAULT_MARKER,
    note: 'Defaults are proposed, not immutable — authorize a new version via CC workflow to change thresholds',
  };
}
