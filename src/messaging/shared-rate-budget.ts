import type { Clock } from './throttle';

/**
 * Shared rate budget (W64 design + port). Today `RateBudget` (throttle.ts) is per process, so N replicas allow N times the configured rate. This file defines the port
 * a shared store implements, and a wrapper that keeps the hub from ever becoming a bottleneck:
 *
 *  - `RateBudgetStore.take(key, limit, windowMs)`: atomically counts one unit in a fixed window and says whether it fits. Implementations: `InMemoryRateBudgetStore` (default,
 *    per process, what runs today) and, later, a database or cache store (one conditional UPDATE ... RETURNING on a counter row; the existing `PgRateLimiter` is the model).
 *    No new infrastructure dependency is added here.
 *  - `SharedRateBudget` calls the store with a short deadline. If the store errors or is slow it falls back to the LOCAL in-memory budget divided by `instances`
 *    (a conservative share), so a store outage never blocks sending and never lets one replica use the whole budget. `failMode: 'closed'` is available for channels where
 *    exceeding the provider contract is worse than delaying (default 'local').
 *  - Result carries `retryAfterMs`; callers map a refusal to the existing `RATE_BUDGET` error (retryable), so queues retry.
 */
export interface TakeResult { ok: boolean; retryAfterMs: number }
export interface RateBudgetStore { take(key: string, limit: number, windowMs: number): Promise<TakeResult> }

export class InMemoryRateBudgetStore implements RateBudgetStore {
  private readonly w = new Map<string, { start: number; n: number }>();
  constructor(private readonly now: Clock = Date.now) {}
  async take(key: string, limit: number, windowMs: number): Promise<TakeResult> {
    const t = this.now(); const k = `${key}|${windowMs}`; let c = this.w.get(k);
    if (!c || t - c.start >= windowMs) { c = { start: t, n: 0 }; this.w.set(k, c); }
    if (c.n >= limit) return { ok: false, retryAfterMs: c.start + windowMs - t };
    c.n++; return { ok: true, retryAfterMs: 0 };
  }
}

export interface SharedBudgetOptions { instances?: number; deadlineMs?: number; failMode?: 'local' | 'closed' }
export interface BudgetLimits { perSecond?: number; perMinute?: number; perDay?: number }

export class SharedRateBudget {
  private readonly local: InMemoryRateBudgetStore;
  private fallbacks = 0;
  constructor(private readonly store: RateBudgetStore, private readonly o: SharedBudgetOptions = {}, private readonly now: Clock = Date.now) { this.local = new InMemoryRateBudgetStore(now); }
  /** how many times the store was unavailable and the local share was used (for a metric) */
  get fallbackCount() { return this.fallbacks; }

  async tryTake(key: string, limits: BudgetLimits): Promise<TakeResult> {
    let retry = 0;
    for (const [limit, win] of [[limits.perSecond, 1000], [limits.perMinute, 60_000], [limits.perDay, 86_400_000]] as const) {
      if (!limit) continue;
      const r = await this.one(key, limit, win);
      if (!r.ok) return r;
      retry = Math.max(retry, r.retryAfterMs);
    }
    return { ok: true, retryAfterMs: retry };
  }
  private async one(key: string, limit: number, win: number): Promise<TakeResult> {
    const deadline = this.o.deadlineMs ?? 150;
    try {
      return await Promise.race([this.store.take(key, limit, win), new Promise<never>((_, rej) => { const h = setTimeout(() => rej(new Error('deadline')), deadline); (h as { unref?: () => void }).unref?.(); })]);
    } catch {
      this.fallbacks++;
      if (this.o.failMode === 'closed') return { ok: false, retryAfterMs: Math.min(win, 1000) };
      const share = Math.max(1, Math.floor(limit / Math.max(1, this.o.instances ?? 1)));
      return this.local.take(key, share, win);
    }
  }
}
