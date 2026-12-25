import { WalletIssuanceError } from './types';

export const WALLET_POLICY = {
  minPepperBytes: 32,
  /** Single-use distribution token validity (minutes, not hours). */
  distributionTokenTtlSeconds: 600,
  maxIdempotencyKeyLength: 128,
  minTtlSeconds: 60,
  maxRevocationPage: 500,
  maxSweepBatch: 500,
} as const;

/** Defaults for the rate-limit hooks; the product may inject a tighter limiter or a tenant daily cap. */
export const RATE_LIMITS = {
  createPerActor: { limit: 30, windowMs: 60_000 },
  authorizePerActor: { limit: 30, windowMs: 60_000 },
  signPerSubject: { limit: 10, windowMs: 600_000 },
  consumePerSubject: { limit: 10, windowMs: 600_000 },
  checkPerSubject: { limit: 120, windowMs: 60_000 },
  revokePerActor: { limit: 120, windowMs: 60_000 },
  updatePerActor: { limit: 30, windowMs: 60_000 },
  tenantDaily: { windowMs: 86_400_000 },
} as const;

export function assertTtl(seconds: number, capSeconds: number): number {
  if (!Number.isInteger(seconds) || seconds < WALLET_POLICY.minTtlSeconds || seconds > capSeconds) throw new WalletIssuanceError('WALLET_INVALID_INPUT');
  return seconds;
}
