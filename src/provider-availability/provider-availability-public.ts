/**
 * Public interface of provider-availability (D-AR PMA): the pure evaluator and the signed-snapshot projection helpers.
 * Consumers (and the shared module-boundary guards) reach this module only through this façade.
 * Exactly the symbols consumers already use through the entry; nothing new is exposed, no I/O, no database models.
 */
export { evaluateProviderAvailability } from './evaluate-provider-availability';
export type { ProviderAvailabilityEvaluationContext, ProviderAvailabilityFacts, ProviderAvailabilityEvaluation } from './evaluate-provider-availability';
export {
  applyProviderAvailabilitySnapshot, providerProjectionState, emergencyEpochAdvanced,
  DEFAULT_STALE_AFTER_SECONDS, DEFAULT_EXPIRED_AFTER_SECONDS, HARD_EXPIRED_AFTER_SECONDS,
} from './provider-availability-projection';
export type { ProviderAvailabilityProjection, ProviderProjectionStateName } from './provider-availability-projection';
