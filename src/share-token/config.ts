import { ShareTokenError, type ShareScope } from './types';

/** Server policy. The client package `@kiorly/secure-sharing` mirrors these numbers (contract version 1); a test on each side pins them. */
export const SHARE_POLICY = Object.freeze({
  minTtlSeconds: 60,
  general: Object.freeze({ defaultTtlSeconds: 24 * 3600, maxTtlSeconds: 72 * 3600, defaultMaxAccesses: 5, maxAccesses: 20 }),
  clinical: Object.freeze({ defaultTtlSeconds: 4 * 3600, maxTtlSeconds: 24 * 3600, defaultMaxAccesses: 3, maxAccesses: 5 }),
  /** Wrong access codes before the share is locked (revoked, reason `locked`). */
  maxFailedCodeAttempts: 5,
  /** A verified grant is short lived; the product serves the resource only while it is valid and the share is not revoked. */
  grantTtlSeconds: 600,
  /** Window to finish the recipient verification after the right code. */
  verifyWindowSeconds: 300,
  maxVerifyAttempts: 5,
  secretBytes: 16,
  minPepperBytes: 32,
});

export const RATE_LIMITS = Object.freeze({
  preview: { limit: 30, windowMs: 60_000 },
  redeemPerShare: { limit: 10, windowMs: 600_000 },
  redeemPerSubject: { limit: 20, windowMs: 600_000 },
  verifyPerChallenge: { limit: 10, windowMs: 600_000 },
  mintPerActor: { limit: 60, windowMs: 3_600_000 },
});

export const scopePolicy = (s: ShareScope) => (s === 'clinical' ? SHARE_POLICY.clinical : SHARE_POLICY.general);

/** Resolves and validates ttl and access limits. Out of bounds is REFUSED, never silently clamped (a caller asking for 30 days must hear no). */
export function resolveBounds(scope: ShareScope, ttlSeconds: number | undefined, maxAccesses: number | undefined): { ttlSeconds: number; maxAccesses: number } {
  const p = scopePolicy(scope);
  const ttl = ttlSeconds ?? p.defaultTtlSeconds;
  const max = maxAccesses ?? p.defaultMaxAccesses;
  if (!Number.isInteger(ttl) || ttl < SHARE_POLICY.minTtlSeconds || ttl > p.maxTtlSeconds) throw new ShareTokenError('SHARE_TTL_OUT_OF_BOUNDS');
  if (!Number.isInteger(max) || max < 1 || max > p.maxAccesses) throw new ShareTokenError('SHARE_ACCESS_LIMIT_OUT_OF_BOUNDS');
  return { ttlSeconds: ttl, maxAccesses: max };
}
