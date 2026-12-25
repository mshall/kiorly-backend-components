import type { ProviderAvailabilitySnapshot } from '@kiorly/contracts';

/** D-AR PMA (U2): signed snapshot consumer helpers. Anti-rollback; cache state by age; emergency epoch guard. */
export interface ProviderAvailabilityProjection { snapshot: ProviderAvailabilitySnapshot; appliedAt: number; emergencyEpoch: number }
export type ProviderProjectionStateName = 'FRESH' | 'STALE' | 'EXPIRED' | 'COLD' | 'LOCAL_ONLY';
export const DEFAULT_STALE_AFTER_SECONDS = 300;
export const DEFAULT_EXPIRED_AFTER_SECONDS = 24 * 3600;
export const HARD_EXPIRED_AFTER_SECONDS = 72 * 3600;

export function applyProviderAvailabilitySnapshot(prev: ProviderAvailabilityProjection | null, next: ProviderAvailabilitySnapshot, nowMs: number): ProviderAvailabilityProjection | null {
  if (!next || typeof next.setVersion !== 'number' || typeof next.emergencyEpoch !== 'number') return prev;
  if (prev && next.setVersion <= prev.snapshot.setVersion) return prev; // anti-rollback: never apply a lower or equal setVersion
  return { snapshot: next, appliedAt: nowMs, emergencyEpoch: next.emergencyEpoch };
}
export function providerProjectionState(projection: ProviderAvailabilityProjection | null, nowMs: number, staleAfterSeconds = DEFAULT_STALE_AFTER_SECONDS, expiredAfterSeconds = DEFAULT_EXPIRED_AFTER_SECONDS): { cacheState: ProviderProjectionStateName; ageSeconds: number } {
  if (!projection) return { cacheState: 'COLD', ageSeconds: 0 };
  const age = Math.max(0, Math.floor((nowMs - projection.appliedAt) / 1000));
  if (age > HARD_EXPIRED_AFTER_SECONDS || age > expiredAfterSeconds) return { cacheState: 'EXPIRED', ageSeconds: age };
  if (age <= staleAfterSeconds) return { cacheState: 'FRESH', ageSeconds: age };
  return { cacheState: 'STALE', ageSeconds: age };
}
export function emergencyEpochAdvanced(current: ProviderAvailabilityProjection | null, incomingEpoch: number): boolean {
  return !current || incomingEpoch > current.emergencyEpoch;
}
