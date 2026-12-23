import { InMemoryRateBudgetStore, SharedRateBudget, type RateBudgetStore } from './shared-rate-budget';

const clock = () => { let t = 5_000_000; return { now: () => t, tick: (ms: number) => { t += ms; } }; };

describe('shared rate budget port (MOCK_VALIDATED)', () => {
  it('in-memory store: counts per window, reports retryAfter, opens a new window', async () => {
    const c = clock(); const s = new InMemoryRateBudgetStore(c.now);
    expect((await s.take('SMS:a', 2, 1000)).ok).toBe(true); expect((await s.take('SMS:a', 2, 1000)).ok).toBe(true);
    expect(await s.take('SMS:a', 2, 1000)).toEqual({ ok: false, retryAfterMs: 1000 }); c.tick(400); expect((await s.take('SMS:a', 2, 1000)).retryAfterMs).toBe(600);
    c.tick(600); expect((await s.take('SMS:a', 2, 1000)).ok).toBe(true); expect((await s.take('SMS:b', 2, 1000)).ok).toBe(true); // keys are independent
  });
  it('two replicas on ONE shared store together respect the limit (the per-process budget would allow double)', async () => {
    const store = new InMemoryRateBudgetStore(); const r1 = new SharedRateBudget(store); const r2 = new SharedRateBudget(store);
    let ok = 0; for (let i = 0; i < 5; i++) { if ((await r1.tryTake('k', { perMinute: 6 })).ok) ok++; if ((await r2.tryTake('k', { perMinute: 6 })).ok) ok++; }
    expect(ok).toBe(6);
  });
  it('all configured windows apply; the tightest refuses', async () => {
    const c = clock(); const b = new SharedRateBudget(new InMemoryRateBudgetStore(c.now), {}, c.now);
    expect((await b.tryTake('k', { perSecond: 1, perMinute: 100 })).ok).toBe(true);
    expect((await b.tryTake('k', { perSecond: 1, perMinute: 100 })).ok).toBe(false);
  });
  it('store error: falls back to the local share (limit / instances), never blocks sending, and counts the fallback', async () => {
    const down: RateBudgetStore = { take: async () => { throw new Error('db down'); } };
    const b = new SharedRateBudget(down, { instances: 4 });
    const results = []; for (let i = 0; i < 4; i++) results.push((await b.tryTake('k', { perMinute: 8 })).ok);
    expect(results).toEqual([true, true, false, false]); // 8 / 4 instances = 2 each
    expect(b.fallbackCount).toBeGreaterThan(0);
  });
  it('a slow store hits the deadline and falls back instead of stalling the send path', async () => {
    const slow: RateBudgetStore = { take: () => new Promise(() => undefined) };
    const t0 = Date.now(); const r = await new SharedRateBudget(slow, { deadlineMs: 20 }).tryTake('k', { perSecond: 5 });
    expect(r.ok).toBe(true); expect(Date.now() - t0).toBeLessThan(1000);
  });
  it("failMode 'closed' refuses (retryable) when the store is down", async () => {
    const down: RateBudgetStore = { take: async () => { throw new Error('x'); } };
    expect(await new SharedRateBudget(down, { failMode: 'closed' }).tryTake('k', { perSecond: 5 })).toMatchObject({ ok: false });
  });
  it('no limits configured: always allowed without touching the store', async () => {
    let calls = 0; const b = new SharedRateBudget({ take: async () => { calls++; return { ok: true, retryAfterMs: 0 }; } });
    expect((await b.tryTake('k', {})).ok).toBe(true); expect(calls).toBe(0);
  });
});
