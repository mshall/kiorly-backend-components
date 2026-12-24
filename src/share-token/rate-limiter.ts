import type { RateLimiter, RateLimitResult } from './types';

/** Single-process fixed-window limiter (tests, local development, one instance). A deployment with several instances injects a shared-store limiter through the same port. */
export function createMemoryRateLimiter(now: () => number): RateLimiter & { readonly size: () => number } {
  const buckets = new Map<string, { start: number; count: number }>();
  return {
    size: () => buckets.size,
    async hit(key: string, limit: number, windowMs: number): Promise<RateLimitResult> {
      const t = now();
      if (buckets.size > 10_000) for (const [k, b] of buckets) if (t - b.start >= windowMs) buckets.delete(k);
      let b = buckets.get(key);
      if (!b || t - b.start >= windowMs) { b = { start: t, count: 0 }; buckets.set(key, b); }
      if (b.count >= limit) return { allowed: false, retryAfterMs: Math.max(1, b.start + windowMs - t) };
      b.count += 1;
      return { allowed: true, retryAfterMs: 0 };
    },
  };
}
