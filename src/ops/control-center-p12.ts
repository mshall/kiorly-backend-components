// AH-D1 cut 6: the country-scope and JIT-plan helpers live in auth (auth must not import ops). Same exports, same behaviour.
export {
  PILOT_MARKETS,
  GLOBAL_MARKET_GOVERNANCE_ROLES,
  deploymentSupportedMarkets,
  allowedMarketsForRoles,
  assertMarketAllowed,
  shouldEnforceCountryScope,
  planJitRoles,
  assertNotSelfJitGrant,
  assertJitSecondPerson,
  JIT_ALLOW_ROLES,
} from '../auth/auth-public';
export type {
  PilotMarket,
} from '../auth/auth-public';

/** Dry-run commercial impact — never writes; labels are SIMULATED only. Delegates to Workstream D math. */
export {
  simulateCommercial,
  simulateSaas,
  simulateMarketplace,
  simulateEcosystem,
  freezeSimInput,
  type CommercialSimInput,
  type CommercialSimResult,
} from './control-center-commercial-sim';
