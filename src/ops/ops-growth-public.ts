/**
 * W433: the surface the MARKETPLACE-owned growth module (`growth-ops` in the marketplace repository: provider follow-up automation, activity policy) builds on.
 * Kept apart from `ops-public` on purpose: it carries `OpsModule` itself, and `ops-public` (what the provider service imports) must not load the control-center module graph.
 * Additive; a consumer that does not mount the growth module never imports this file.
 */
export { OpsModule } from './ops.module';
export { ACTIVITY_POLICY_PORT } from './activity-policy.port';
export type { ActivityPolicyPort, EffectiveActivityPolicyView } from './activity-policy.port';
export {
  ACTIVITY_POLICY_READ_ROLES,
  ACTIVITY_POLICY_WRITE_ROLES,
  AUTHORIZED_MARKER,
  PROPOSED_DEFAULT_MARKER,
  activityPolicyDenial,
  classifyActivityBucket,
  proposedDefaultPolicyPayload,
  signalInputFromActivityPort,
  validateThresholds,
} from './activity-policy';
export type { ActivityPolicyThresholds } from './activity-policy';
export type { ActivitySignalAvailability } from './activity-signal-contract';
export { ACTIVITY_SIGNAL_PORT } from './activity-signal.port';
export type { ActivitySignalPort } from './activity-signal.port';
export type { BillingSubscriptionProjection, BillingSubscriptionStatus } from './billing-read-contracts';
export type { CsOrgFacts } from './control-center-customer-success';
export { csOrgRowInScope, csScopeFor } from './control-center-customer-success-scope';
export { ControlCenterCustomerSuccessService } from './control-center-customer-success.service';
export { allowedMarketsForRoles, deploymentSupportedMarkets } from './control-center-p12';
export { RESOURCE_PRODUCT, assertRowMarketInScope, resolveResourceMarkets } from './control-center-resource-scope';
export { ProductPartnerReadClient, partnerKindForVertical, pickOrgSubscriptionProjection } from './product-billing-projection.client';
export type { ProductBillingKind } from './product-billing-projection.client';
