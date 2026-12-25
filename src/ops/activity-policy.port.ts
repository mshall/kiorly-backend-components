/**
 * W433: read port for the EFFECTIVE activity policy (the ACTIVE authorised version, or the proposed default when none is active).
 *
 * The versioned activity-policy WORKFLOW (draft, activate, classify, its admin controller and its Growth table GrowthActivityPolicyVersion) is MARKETPLACE-owned
 * and lives in the marketplace repository. Shared control-center code (Provider 360) only needs the effective thresholds, so it asks this port. The marketplace
 * module provides the token (global module); a deployment that does not provide it gets the proposed default thresholds, which is exactly what the service
 * answered when no version was active.
 */
import type { ActivityPolicyThresholds } from './activity-policy';

export const ACTIVITY_POLICY_PORT = Symbol('ACTIVITY_POLICY_PORT');

export interface EffectiveActivityPolicyView {
  thresholds: Pick<ActivityPolicyThresholds, 'activeDays' | 'atRiskDays' | 'inactiveDays'>;
}

export interface ActivityPolicyPort {
  effectivePolicy(market: string, vertical: string): Promise<EffectiveActivityPolicyView>;
}
