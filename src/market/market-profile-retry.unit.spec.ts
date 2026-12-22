import { MarketProfileService } from './market-profile.service';

describe('MarketProfileService first load', () => {
  const env = { ...process.env };
  afterEach(() => { process.env = { ...env }; jest.useRealTimers(); });
  const make = (fail: boolean) => { const svc = Object.assign(Object.create(MarketProfileService.prototype), { log: { warn: () => undefined }, refresh: jest.fn(async () => { if (fail) throw new Error('peer down'); return []; }) }) as unknown as MarketProfileService; return svc; };

  it('under NODE_ENV=test a failed first load still starts the refresh timer (a service that booted before its peer recovers)', async () => {
    process.env.NODE_ENV = 'test';
    const svc = make(true); await svc.onModuleInit();
    expect((svc as unknown as { timer?: unknown }).timer).toBeDefined();
    svc.onModuleDestroy();
  });
  it('under NODE_ENV=test a successful first load starts no timer', async () => {
    process.env.NODE_ENV = 'test';
    const svc = make(false); await svc.onModuleInit();
    expect((svc as unknown as { timer?: unknown }).timer).toBeUndefined();
  });
  it('a failed first load retries after 1 s (not a full period), logs each distinct failure once, and a later success recovers the snapshot', async () => {
    jest.useFakeTimers(); process.env.NODE_ENV = 'test'; process.env.MARKET_PROFILE_REFRESH_MS = '60000';
    const warn = jest.fn(); let n = 0;
    const svc = Object.assign(Object.create(MarketProfileService.prototype), { log: { warn }, refresh: jest.fn(async () => { n += 1; if (n < 3) throw new Error('PORT_NETWORK'); return []; }) }) as MarketProfileService;
    await svc.onModuleInit();
    expect(n).toBe(1); expect(warn).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1000); expect(n).toBe(2); expect(warn).toHaveBeenCalledTimes(1); // same message: not logged again
    await jest.advanceTimersByTimeAsync(2000); expect(n).toBe(3); // recovered; no further retry timer is armed
    await jest.advanceTimersByTimeAsync(10_000); expect(n).toBe(3);
    svc.onModuleDestroy();
  });
  it('MARKET_PROFILE_MAX_AGE_MS=0 makes ensureFresh always refresh; the default bound is 5 s', async () => {
    const refresh = jest.fn(async () => []);
    const svc = Object.assign(Object.create(MarketProfileService.prototype), { log: { warn: () => undefined }, refresh, loadedAt: Date.now() }) as MarketProfileService;
    await svc.ensureFresh(); expect(refresh).toHaveBeenCalledTimes(0);
    process.env.MARKET_PROFILE_MAX_AGE_MS = '0'; await new Promise((r) => setTimeout(r, 3));
    await svc.ensureFresh(); expect(refresh).toHaveBeenCalledTimes(1);
  });
});
