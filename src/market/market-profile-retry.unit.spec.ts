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
});
