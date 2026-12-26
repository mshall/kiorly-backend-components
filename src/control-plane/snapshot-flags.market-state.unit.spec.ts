import { MarketService } from '../market/market.service';
import { SnapshotMarketState } from './snapshot-flags.market-state';
import { FlagsService } from './flags.service';
import { HOUR, fakeDb, newService, oldService, seededState, type DbState } from './snapshot-flags.testutil';

/**
 * F9 (AH-C2 Phase B plan section 6, finding N4): `MarketStateRead` answers (known, isLive, liveMarkets, list, assertLive) equal the real `MarketService` on a
 * full database, on a fixture matrix of market states. The Provider's market gate depends on this answer, so it is compared answer by answer.
 */
const MARKETS = ['SA', 'AE'];
const base = (): DbState => ({ values: [], evidence: [], orgCohort: {}, version: 12 });
const off = (flagKey: string, scope: string, scopeId = ''): DbState['values'][number] => ({ flagKey, scope, scopeId, value: 'OFF', startsAt: null, expiresAt: null });
const gate = (cc: string) => ({ flagKey: `market.${cc.toLowerCase()}.live`, gateId: 'GATE-MKT' });

const scenarios: Record<string, DbState> = {
  'no evidence anywhere': base(),
  'EG gate recorded': { ...base(), evidence: [gate('EG')] },
  'EG and SA gates recorded': { ...base(), evidence: [gate('EG'), gate('SA')] },
  'all gates recorded': { ...base(), evidence: [gate('EG'), gate('SA'), gate('AE')] },
  'EG gate recorded but switched OFF globally': { ...base(), evidence: [gate('EG')], values: [off('market.eg.live', 'GLOBAL')] },
  'SA gate recorded, OFF for market SA': { ...base(), evidence: [gate('EG'), gate('SA')], values: [off('market.sa.live', 'MARKET', 'SA')] },
  'OFF for EG market only, AE live': { ...base(), evidence: [gate('EG'), gate('AE')], values: [off('market.eg.live', 'MARKET', 'EG')] },
};

const grab = (p: Promise<unknown>) => p.then((v) => ({ ok: v }), (e) => ({ err: { status: e.getStatus?.(), body: e.getResponse?.() } }));

function oldMarket(state: DbState) {
  const { prisma } = fakeDb(state, MARKETS);
  const flags = new FlagsService(prisma, { enqueue: jest.fn() } as never);
  return new MarketService(prisma, flags, { ensureFresh: async () => undefined } as never, {} as never);
}

describe('SnapshotMarketState equals MarketService on a full database', () => {
  it.each(Object.entries(scenarios))('FRESH: %s', async (_name, state) => {
    const old = oldMarket(state);
    const { body } = await oldService(state, MARKETS).snapshot('kiorly');
    const { svc } = newService('kiorly', body);
    const mk = new SnapshotMarketState(svc);
    expect(await mk.known()).toEqual(await old.known());
    expect(await mk.known()).toEqual(['AE', 'EG', 'SA']);
    expect(await mk.liveMarkets()).toEqual(await old.liveMarkets());
    expect(await mk.list()).toEqual(await old.list());
    for (const cc of ['EG', 'eg', 'SA', 'AE', 'ZZ', 'xx']) {
      expect(await mk.isLive(cc)).toBe(await old.isLive(cc));
      expect(await grab(mk.assertLive(cc))).toEqual(await grab(old.assertLive(cc)));
    }
  });

  it('STALE gives the same answers as FRESH (fail-static)', async () => {
    const state = scenarios['EG and SA gates recorded'];
    const old = oldMarket(state);
    const { body } = await oldService(state, MARKETS).snapshot('kiorly');
    const { svc, clock } = newService('kiorly', body);
    clock.advance(2 * HOUR);
    const mk = new SnapshotMarketState(svc);
    expect(await mk.liveMarkets()).toEqual(await old.liveMarkets());
    expect(await mk.list()).toEqual(await old.list());
  });

  it('EXPIRED closes a market that was live (restriction only); a market that was not live stays closed', async () => {
    const state = scenarios['EG and SA gates recorded'];
    const { body } = await oldService(state, MARKETS).snapshot('kiorly');
    const { svc, clock } = newService('kiorly', body);
    const mk = new SnapshotMarketState(svc);
    expect(await mk.liveMarkets()).toEqual(['EG', 'SA']);
    clock.advance(25 * HOUR);
    expect(await mk.liveMarkets()).toEqual([]);
    expect(await mk.isLive('AE')).toBe(false);
  });

  it('COLD: no market is live; known() still lists the catalogue market; assertLive answers 403 FEATURE_DISABLED for it and 404 for an unknown one', async () => {
    const { svc } = newService('kiorly', null);
    const mk = new SnapshotMarketState(svc);
    expect(await mk.liveMarkets()).toEqual([]);
    expect(await mk.known()).toContain('EG');
    expect(await mk.isLive('EG')).toBe(false);
    expect(await grab(mk.assertLive('EG'))).toMatchObject({ err: { status: 403, body: { code: 'FEATURE_DISABLED', key: 'market.eg.live' } } });
    expect(await grab(mk.assertLive('ZZ'))).toMatchObject({ err: { status: 404, body: { code: 'MARKET_UNKNOWN' } } });
    // the cold answer equals the old service on a database with no evidence
    const old = oldMarket(base());
    expect(await mk.list()).toEqual((await old.list()).filter((m) => m.code === 'EG'));
  });

  it('a market registered later at the owner (definition added) appears with the next verified snapshot and is not live without its gate', async () => {
    const state = scenarios['EG gate recorded'];
    const { body } = await oldService(state, ['SA']).snapshot('kiorly');
    const { svc } = newService('kiorly', body);
    const mk = new SnapshotMarketState(svc);
    expect(await mk.known()).toEqual(['EG', 'SA']);
    expect(await mk.liveMarkets()).toEqual(['EG']);
  });
});
