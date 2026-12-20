/**
 * R11-04 — Passport activity resolution (pure; Nest-free for unit tests).
 */
import {
  availableActivitySignal,
  PASSPORT_ACTIVITY_DISABLED_REASON,
  PASSPORT_ACTIVITY_FA18_REASON,
  PASSPORT_ACTIVITY_NO_CREDENTIALS_REASON,
  PASSPORT_ACTIVITY_UNREACHABLE_REASON,
  passportActivitySignalEnabled,
  passportActivitySignalLiveCutoverEnabled,
  unavailableActivitySignal,
  type ActivitySignalAvailability,
  type ActivitySignalCoverage,
  type ActivitySignalFreshness,
  type ActivitySignalSource,
} from './activity-signal-contract';
/** Nest-free batch response shape (mirrors Passport Activity API). */
export type PassportActivityBatchResponse = {
  schema: string;
  apiVersion: string;
  signals: Array<{
    schema: string;
    orgRef: string;
    productKey: string | null;
    lastSuccessfulAuthAt: string | null;
    lastInteractiveSessionAt: string | null;
    lastMeaningfulUsageAt: string | null;
    source: string;
    freshness: string;
    coverage: string;
    detail: string;
    eventKinds: string[];
    workforceMembershipId?: string | null;
  }>;
  missing: string[];
  evidence?: string;
};

/** Synthetic org refs — eng/fixture only until FA-18 production activation. */
export function isSyntheticActivityOrgRef(orgRef: string): boolean {
  const r = orgRef.trim().toLowerCase();
  return (
    r.startsWith('synth-') ||
    r.startsWith('synthetic:') ||
    r.startsWith('synthetic-') ||
    r.startsWith('fixture-')
  );
}

export type PassportActivityFetch = (input: {
  orgRefs: string[];
  productKey?: string | null;
  liveCutover?: boolean;
}) => Promise<PassportActivityBatchResponse>;

export async function resolvePassportOrgActivity(input: {
  orgRef: string;
  productKey?: string | null;
  configured: boolean;
  fetchBatch: PassportActivityFetch;
  env?: NodeJS.ProcessEnv;
}): Promise<ActivitySignalAvailability> {
  const env = input.env ?? process.env;
  const orgRef = input.orgRef.trim();
  const productKey = input.productKey ?? null;

  if (!passportActivitySignalEnabled(env)) {
    return unavailableActivitySignal({
      orgRef,
      productKey,
      reason: PASSPORT_ACTIVITY_DISABLED_REASON,
      evidence: 'BUILT',
    });
  }

  const liveCutover = passportActivitySignalLiveCutoverEnabled(env);
  if (!liveCutover && !isSyntheticActivityOrgRef(orgRef)) {
    return unavailableActivitySignal({
      orgRef,
      productKey,
      reason: PASSPORT_ACTIVITY_FA18_REASON,
      evidence: 'BLOCKED_FOUNDER',
    });
  }

  if (!input.configured) {
    return unavailableActivitySignal({
      orgRef,
      productKey,
      reason: PASSPORT_ACTIVITY_NO_CREDENTIALS_REASON,
      evidence: 'BUILT',
    });
  }

  try {
    const batch = await input.fetchBatch({
      orgRefs: [orgRef],
      productKey,
      liveCutover,
    });
    if (batch.missing?.includes(orgRef)) {
      return unavailableActivitySignal({
        orgRef,
        productKey,
        reason: PASSPORT_ACTIVITY_FA18_REASON,
        evidence: 'BLOCKED_FOUNDER',
      });
    }
    const row = (batch.signals ?? []).find((s) => s.orgRef === orgRef);
    if (!row) {
      return unavailableActivitySignal({
        orgRef,
        productKey,
        reason: PASSPORT_ACTIVITY_UNREACHABLE_REASON,
        evidence: 'BUILT',
      });
    }
    return availableActivitySignal({
      orgRef: row.orgRef,
      productKey: row.productKey ?? productKey,
      lastSuccessfulAuthAt: row.lastSuccessfulAuthAt,
      lastInteractiveSessionAt: row.lastInteractiveSessionAt,
      lastMeaningfulUsageAt: row.lastMeaningfulUsageAt,
      source: (row.source as ActivitySignalSource) || 'PASSPORT_ORG_AUTH',
      freshness: (row.freshness as ActivitySignalFreshness) || 'LIVE',
      coverage: (row.coverage as ActivitySignalCoverage) || 'UNKNOWN',
      detail: row.detail || 'OK',
      eventKinds: Array.isArray(row.eventKinds) ? row.eventKinds.map(String) : [],
    });
  } catch {
    return unavailableActivitySignal({
      orgRef,
      productKey,
      reason: PASSPORT_ACTIVITY_UNREACHABLE_REASON,
      evidence: 'BUILT',
    });
  }
}
