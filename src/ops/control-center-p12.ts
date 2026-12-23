// AH-D1 cut 6: the country-scope and JIT-plan helpers live in auth (auth must not import ops). Same exports, same behaviour.
export * from '../auth/control-center-p12-core';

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
