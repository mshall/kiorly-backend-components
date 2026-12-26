/**
 * W688 follow-up to T1: what a process that does NOT own the flag tables needs besides `SnapshotFlagsService`: the same markets list without a `FlagDefinition` read, the
 * same `GET flags/effective` body as the owner controller, and the global `FlagGuard` (a missing guard would leave every `@RequiresFlag` route open).
 */
import { Controller, Get, INestApplication, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { APP_GUARD } from '@nestjs/core';
import { MarketService } from '../market/market.service';
import { effectiveFlags } from './effective-flags';
import { FlagGuard, RequiresFlag } from './flag.guard';
import { SnapshotEffectiveFlagsController } from './snapshot-flags.effective.controller';
import { SnapshotFlagsModule } from './snapshot-flags.module';
import { MARKET_KEYS_SOURCE } from './market-keys-source';
import { fakeDb, newService, oldService, seededState } from './snapshot-flags.testutil';

const MARKETS = ['EG', 'SA', 'AE'];

describe('MarketService on a process without the flag tables', () => {
  it('known() answers from the key source and never touches the database handle', async () => {
    const state = seededState(7);
    const { body } = await oldService(state, MARKETS).snapshot('kiorly');
    const { svc } = newService('kiorly', body);
    const prisma = new Proxy({}, { get: () => { throw new Error('database handle must not be read'); } });
    const profiles = { ensureFresh: async () => undefined } as never;
    const market = new MarketService(prisma as never, svc as never, profiles, {} as never, undefined, svc);
    const old = new MarketService(fakeDb(state, MARKETS).prisma, oldService(state, MARKETS), profiles, {} as never);
    expect(await market.known()).toEqual([...new Set(await old.known())]); // the fake table repeats EG; real rows are unique
    expect(await market.liveMarkets()).toEqual([...new Set(await old.liveMarkets())]);
    const uniq = <T extends { code: string }>(rows: T[]): T[] => rows.filter((r, i) => rows.findIndex((x) => x.code === r.code) === i);
    expect(await market.list()).toEqual(uniq(await old.list()));
  });
  it('without a key source the owner path (FlagDefinition rows) is unchanged', async () => {
    const state = seededState(7);
    const market = new MarketService(fakeDb(state, MARKETS).prisma, oldService(state, MARKETS), { ensureFresh: async () => undefined } as never, {} as never);
    expect([...new Set(await market.known())]).toEqual(['AE', 'EG', 'SA']);
  });
});

describe('GET flags/effective on the snapshot read path', () => {
  it('has the owner decision for every flag and market on a seeded state (same shared function)', async () => {
    const state = seededState(11);
    const { body } = await oldService(state, MARKETS).snapshot('kiorly');
    const { svc } = newService('kiorly', body);
    const owner = oldService(state, MARKETS);
    for (const market of ['EG', 'SA', 'AE', 'ZZ']) {
      const a = await new SnapshotEffectiveFlagsController(svc).effective(market);
      const b = await effectiveFlags(owner, market);
      // decision parity for the keys the product snapshot carries; a key outside it answers its code default (documented boundary, checked by the wiring PR with snapshotKeys())
      const inSnapshot = new Set(svc.snapshotKeys());
      const pick = (f: Record<string, { enabled: boolean }>) => Object.fromEntries(Object.entries(f).filter(([k]) => inSnapshot.has(k)).map(([k, v]) => [k, v.enabled]));
      expect(Object.keys(pick(a.flags)).length).toBeGreaterThan(0);
      expect(pick(a.flags)).toEqual(pick(b.flags));
      expect(a.market).toBe(b.market);
    }
  });
  it('answers 200-shaped output while COLD: every launch-locked Kiorly flag closed, never a throw', async () => {
    const { svc } = newService('kiorly', null);
    const out = await new SnapshotEffectiveFlagsController(svc).effective('EG');
    expect(out.version).toBe(0);
    expect(Object.keys(out.flags).length).toBeGreaterThan(0);
    for (const [k, v] of Object.entries(out.flags)) if (/^market\.[a-z]{2}\.live$/.test(k)) expect(v.enabled).toBe(false);
  });
});

describe('module wiring', () => {
  const names = (m: ReturnType<typeof SnapshotFlagsModule.forRoot>) => (m.providers ?? []).map((p: any) => p.provide?.name ?? p.provide ?? p.name);
  it('registers the global FlagGuard, the market key source and the effective-flags controller by default', () => {
    const m = SnapshotFlagsModule.forRoot({ product: 'kiorly' });
    const guard = (m.providers ?? []).find((p: any) => p.provide === APP_GUARD) as any;
    expect(guard?.useClass).toBe(FlagGuard);
    expect(names(m)).toContain(MARKET_KEYS_SOURCE);
    expect(m.controllers).toEqual([SnapshotEffectiveFlagsController]);
  });
  it('can be told not to register the guard or the controller (embedders)', () => {
    const m = SnapshotFlagsModule.forRoot({ product: 'kiorly', provideFlagGuard: false, serveEffectiveFlags: false });
    expect((m.providers ?? []).some((p: any) => p.provide === APP_GUARD)).toBe(false);
    expect(m.controllers).toEqual([]);
  });
});

/**
 * The guard the module registers must itself fail closed (coordinator condition c): over real HTTP, in COLD start (no verified snapshot), an `@RequiresFlag` route on a
 * launch-locked key and on an unknown key answers 403 FEATURE_DISABLED, an ordinary key stays open (the founder rule: ordinary ON), and an unflagged route is untouched.
 */
describe('the registered global FlagGuard denies in cold start', () => {
  const ORDINARY = 'kiorly.marketplace';
  @Controller('w688')
  class Routes {
    @Get('locked') @RequiresFlag('market.eg.live') locked() { return 'open'; }
    @Get('unknown') @RequiresFlag('no.such.flag.exists') unknown() { return 'open'; }
    @Get('ordinary') @RequiresFlag(ORDINARY) ordinary() { return 'open'; }
    @Get('plain') plain() { return 'open'; }
  }
  @Module({ controllers: [Routes] }) class Host {}
  let app: INestApplication; let base: string;
  beforeAll(async () => {
    const { consumer } = newService('kiorly', null); // no snapshot: COLD
    const mod = await Test.createTestingModule({ imports: [SnapshotFlagsModule.forRoot({ product: 'kiorly', consumer, serveEffectiveFlags: false }), Host] }).compile();
    app = mod.createNestApplication(); await app.listen(0); base = await app.getUrl();
  });
  afterAll(async () => { await app.close(); });
  const status = async (p: string) => (await fetch(`${base}/w688/${p}`)).status;
  it('launch-locked key: 403', async () => { expect(await status('locked')).toBe(403); });
  it('unknown key: 403 (never "unknown means ON")', async () => { expect(await status('unknown')).toBe(403); });
  it('ordinary key: open in cold start (ordinary ON), unflagged route untouched', async () => {
    expect(await status('ordinary')).toBe(200);
    expect(await status('plain')).toBe(200);
  });
  it('without the guard option the same locked route would be open: the guard registration is what closes it', async () => {
    const { consumer } = newService('kiorly', null);
    const mod = await Test.createTestingModule({ imports: [SnapshotFlagsModule.forRoot({ product: 'kiorly', consumer, provideFlagGuard: false, serveEffectiveFlags: false }), Host] }).compile();
    const a = mod.createNestApplication(); await a.listen(0);
    expect((await fetch(`${await a.getUrl()}/w688/locked`)).status).toBe(200);
    await a.close();
  });
});
