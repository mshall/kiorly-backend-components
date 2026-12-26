/**
 * W577 (26 Dec 2026): the identity owner states the patient's market in the answer of `patient-identity.resolveSubject` (moved here from the Marketplace's bootstrap wrapper of W573, one copy).
 * The provider asks the owner for a first-time patient it has no profile row for (`PROVIDER_PATIENT_MARKET_OWNER_READ`, provider-services) and fails closed when no usable market comes back.
 *
 * Default behaviour (identical to the W573 wrapper): the value is the owner's own profile market as an exact two-letter code, never a default (an unknown or unusable market is NOT stated, so the
 * caller refuses), only for a subject that exists, and `KIORLY_BOOKING_SEND_PATIENT_MARKET=false` (also 0, off, no) states nothing, which is the previous answer. An older consumer ignores the extra field.
 *
 * Extension point: a service binds `PATIENT_IDENTITY_MARKET_RESOLVER` (DI token) to its own `PatientIdentityMarketResolver` to state the market from another source or rule; unbound = the default above.
 */
export const PATIENT_MARKET_SIGNAL_VAR = 'KIORLY_BOOKING_SEND_PATIENT_MARKET';
export const PATIENT_IDENTITY_MARKET_RESOLVER = Symbol.for('kiorly.patient-identity.market-resolver');

/** `profile` is the owner's profile row for the subject (only `sub` and `market` are read by the default). Return a two-letter code to state it, or undefined to state nothing. */
export type PatientIdentityMarketResolver = (profile: { sub: string; market?: unknown }, env?: Record<string, string | undefined>) => string | undefined | Promise<string | undefined>;

const OFF = new Set(['false', '0', 'off', 'no']);

export const asMarketCode = (v: unknown): string | undefined => {
  if (typeof v !== 'string') return undefined;
  const c = v.trim().toUpperCase();
  return /^[A-Z]{2}$/.test(c) ? c : undefined;
};

/** True when the rollback switch `KIORLY_BOOKING_SEND_PATIENT_MARKET` is false, 0, off or no (any other value, or unset, is ON). A caller that reads a database first checks this to skip the read. */
export const isPatientMarketSignalOff = (env: Record<string, string | undefined> = process.env): boolean => OFF.has((env[PATIENT_MARKET_SIGNAL_VAR] ?? '').trim().toLowerCase());

/** The default resolver: the profile market when valid, nothing when the switch is off. */
export const defaultPatientIdentityMarket: PatientIdentityMarketResolver = (profile, env = process.env) => {
  if (isPatientMarketSignalOff(env)) return undefined;
  return asMarketCode(profile.market);
};
