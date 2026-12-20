// Provider activation health: the signal vocabulary, its weights and the score. Pure; shared kernel so the ops control center reads it without importing provider-success.
export const SIGNALS = ['ABANDONED_ONBOARDING', 'INCOMPLETE_SETUP', 'UNACCEPTED_INVITES', 'MISSING_CATALOGUE', 'MISSING_AVAILABILITY', 'INACTIVE_LISTING', 'SUBSCRIPTION_ISSUE'] as const;
export type SignalKind = (typeof SIGNALS)[number];
export const WEIGHT: Record<SignalKind, number> = { ABANDONED_ONBOARDING: 40, INCOMPLETE_SETUP: 20, SUBSCRIPTION_ISSUE: 25, INACTIVE_LISTING: 25, MISSING_AVAILABILITY: 20, MISSING_CATALOGUE: 15, UNACCEPTED_INVITES: 10 };

/** Activation health score per organisation: 100 minus the weights of its open signals (each kind counted once), floored at 0. */
export function healthScore(openSignals: Array<{ signal: string }>): number {
  const kinds = new Set(openSignals.map((s) => s.signal));
  return Math.max(0, 100 - [...kinds].reduce((s, k) => s + (WEIGHT[k as SignalKind] ?? 0), 0));
}
