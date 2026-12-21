/**
 * PASSPORT_SCALE_01 s22, s23, s24, s27 (ps-07): environment switches. They follow the existing env-flag mechanism (apps/api/env/kx-test.env.template): code default OFF
 * unless explicitly "true", the kx-test template sets them to true. No registry flag is created or flipped here; launch-locked registry flags keep their control-plane MFA gate.
 */
export type PassportScaleArea = 'SUPPLY' | 'LAUNCH' | 'WAITLIST' | 'GROWTH';
const VAR: Record<PassportScaleArea, string> = {
  SUPPLY: 'PASSPORT_SUPPLY_INTELLIGENCE_ENABLED',
  LAUNCH: 'PASSPORT_LAUNCH_READINESS_ENABLED',
  WAITLIST: 'PASSPORT_MARKET_WAITLIST_ENABLED',
  GROWTH: 'PASSPORT_GROWTH_MEASUREMENT_ENABLED',
};
export const passportScaleVar = (a: PassportScaleArea): string => VAR[a];
export const passportScaleOn = (a: PassportScaleArea): boolean => process.env[VAR[a]] === 'true';

/** Simulation of launch stages is allowed only in an isolated TEST or local environment, never in pilot or prod. */
export const simulationAllowed = (): boolean => ['test', 'dev', 'local'].includes((process.env.SITE_ENVIRONMENT ?? 'local').toLowerCase());
