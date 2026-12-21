/**
 * Pure commission math façade (no Nest module side effects).
 * Prefer this from unit-tested helpers (e.g. Control Center commercial simulation)
 * so Jest does not load CommissionsModule / @nestjs/common.
 */
export {
  computeCommissionMinor,
  parseRate,
  rateProblems,
  type RateSpec,
  type FeeType,
} from './commission-rate';
export {
  mxAmountMinor,
  calculateMarketplaceCommission,
  type MxCalcInput,
  type MxCalcResult,
} from './marketplace-commission';
