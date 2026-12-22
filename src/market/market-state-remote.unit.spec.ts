import { MarketService } from './market.service';
import { MarketStateHandle } from './market-state.handle';
import { SERVICE_HANDLE_EXPOSURE } from '../service-ports/owner-port-catalogue';

/** Live-market state is marketplace-written: in a split deployment the provider asks the marketplace over the signed port and fails closed. */
describe('market state over the port', () => {
  const env = { ...process.env };
  afterEach(() => { process.env = { ...env }; jest.clearAllMocks(); });
  const svc = (remote?: unknown) => new MarketService({} as never, {} as never, {} as never, {} as never, remote as never);
  const remote = { known: jest.fn(async () => ['EG', 'ZY']), isLive: jest.fn(async () => true), liveMarkets: jest.fn(async () => ['EG', 'ZY']), list: jest.fn(async () => []), assertLive: jest.fn(async () => undefined) };

  it('remote marketplace: every gate answers through the port; the local flag tables are not read', async () => {
    process.env.SEPARATION_PORT_SERVICE_HANDLE_MARKETPLACE_REMOTE = 'true';
    const s = svc(remote); const local = jest.spyOn(s, 'localKnown');
    await expect(s.liveMarkets()).resolves.toEqual(['EG', 'ZY']); await expect(s.isLive('ZY')).resolves.toBe(true); await s.assertLive('ZY'); await s.known(); await s.list();
    expect(remote.liveMarkets).toHaveBeenCalled(); expect(remote.assertLive).toHaveBeenCalledWith('ZY'); expect(local).not.toHaveBeenCalled();
  });
  it('remote marketplace down: the gate does not open (typed error propagates); unbound port throws', async () => {
    process.env.SEPARATION_PORT_SERVICE_HANDLE_MARKETPLACE_REMOTE = 'true';
    const down = { ...remote, liveMarkets: async () => { throw Object.assign(new Error('down'), { status: 503, code: 'PORT_NETWORK' }); } };
    await expect(svc(down).liveMarkets()).rejects.toMatchObject({ status: 503 });
    await expect(svc(undefined).liveMarkets()).rejects.toThrow(/not bound/);
  });
  it('single process or on the marketplace: local flag tables as before; the marketplace handle answers from the local methods', async () => {
    delete process.env.SEPARATION_PORT_SERVICE_HANDLE_MARKETPLACE_REMOTE;
    const s = svc(remote); jest.spyOn(s, 'localLiveMarkets').mockResolvedValue(['EG']);
    await expect(s.liveMarkets()).resolves.toEqual(['EG']); expect(remote.known).not.toHaveBeenCalled();
    jest.spyOn(s, 'localKnown').mockResolvedValue(['EG']);
    const h = new MarketStateHandle({ get: () => s } as never); await expect(h.known()).resolves.toEqual(['EG']); await expect(h.liveMarkets()).resolves.toEqual(['EG']);
    const ex = SERVICE_HANDLE_EXPOSURE.marketState; expect(ex.zone).toBe('MARKETPLACE'); expect(ex.soft).toBeUndefined(); expect(ex.read).toContain('assertLive');
  });
});
