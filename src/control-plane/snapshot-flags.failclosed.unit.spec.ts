import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import { Controller, Get, Module } from '@nestjs/common';
import { FLAG_CATALOGUE as CONTRACT_CATALOGUE } from '@kiorly/contracts';
import { ApiError } from '../common/errors';
import { ControlPlaneController } from './control-plane.controller';
import { FLAG_CATALOGUE } from './flag-catalogue';
import { FlagGuard, RequiresFlag } from './flag.guard';
import { FlagsService } from './flags.service';
import { isSafetyControlKey } from './safety-controls';
import { FlagSnapshotConsumer, MemoryFlagSnapshotStore, flagSnapshotConfig } from '../flag-snapshot/flag-snapshot-public';
import type { FlagSnapshotStore } from '../flag-snapshot/flag-snapshot-public';
import { OWNER_ONLY_METHODS, SNAPSHOT_FLAGS_CONSUMER, SnapshotFlagsService, snapshotFlagsCodeDefaults } from './snapshot-flags.service';
import { SnapshotFlagsModule } from './snapshot-flags.module';
import { HOUR, FakeClock, SECRET, catalogueKeys, newService, oldService, seededState } from './snapshot-flags.testutil';

/**
 * F3, F4, F5, F6, F8 (AH-C2 Phase B plan section 6): fail closed, never a permissive catch, no flag-table write, owner-only writes, no new switch.
 */
const isLocked = (d: { launchLocked?: boolean; class: string }) => !!d.launchLocked || d.class === 'LAUNCH_LOCKED';
const ordinary = (key: string): boolean => {
  const d = FLAG_CATALOGUE.find((x) => x.key === key)!;
  const c = (snapshotFlagsCodeDefaults() as Record<string, { launchLocked?: boolean; orgScope?: unknown; dependsOn?: readonly string[] }>)[key];
  return !isLocked(d) && !c?.launchLocked && !c?.orgScope && (d.dependsOn ?? []).every((p) => ordinary(p));
};

function coldConsumer(o: { store?: FlagSnapshotStore; fetchImpl?: typeof fetch } = {}) {
  const clock = new FakeClock();
  const consumer = new FlagSnapshotConsumer({
    store: o.store ?? new MemoryFlagSnapshotStore(),
    config: flagSnapshotConfig({ product: 'kiorly', controlPlaneUrl: 'https://control-plane.invalid', secret: SECRET }),
    runtime: { now: clock.now, log: () => undefined, ...(o.fetchImpl ? { fetch: o.fetchImpl } : {}) },
    codeDefaults: snapshotFlagsCodeDefaults(),
  });
  return { consumer, svc: new SnapshotFlagsService(consumer), clock };
}

describe('F3: cold start, empty store, unreachable owner', () => {
  it('every launch-locked, MFA-gated, safety and real-money key is closed; ordinary keys are ON; an unknown key is closed', async () => {
    const down = jest.fn(async () => { throw new Error('connect ECONNREFUSED'); }) as unknown as typeof fetch;
    const { consumer, svc } = coldConsumer({ fetchImpl: down });
    await consumer.loadPersisted();
    expect(await consumer.refresh('startup')).toBe(false);
    expect(consumer.cacheState()).toBe('COLD');

    const locked = catalogueKeys().filter(isLocked);
    expect(locked.length).toBeGreaterThan(50);
    for (const d of locked) for (const ctx of [{}, { market: 'EG' }, { orgId: 'o1' }]) expect((await svc.evaluate(d.key, ctx)).effective).toBe(false);

    const mfa = (CONTRACT_CATALOGUE as unknown as { key: string; gate?: string | null }[]).filter((f) => /mfa/i.test(f.gate ?? ''));
    for (const f of mfa) expect((await svc.evaluate(f.key, { market: 'EG' })).effective).toBe(false);
    const money = catalogueKeys().filter((d) => d.moneyPath);
    for (const d of money.filter(isLocked)) expect((await svc.evaluate(d.key)).effective).toBe(false);
    // a safety control is never a flag: such a key is unknown to every catalogue and therefore closed
    for (const k of ['safety.allergy_check', 'clinical.drug_interaction_check', 'money.refund_unlimited']) expect((await svc.evaluate(k)).effective).toBe(false);
    for (const d of catalogueKeys()) expect(isSafetyControlKey(d.key)).toBe(false);
    expect((await svc.evaluate('totally.unknown.key')).effective).toBe(false);

    const ord = catalogueKeys().filter((d) => ordinary(d.key));
    expect(ord.length).toBeGreaterThan(100);
    for (const d of ord) expect((await svc.evaluate(d.key, { market: 'EG' })).effective).toBe(true);
  });

  it('GET /flags/effective answers (no throw) with the same rule: nothing launch-locked is enabled, version 0', async () => {
    const { svc } = coldConsumer();
    const out = await new ControlPlaneController(svc as never, {} as never).effective('EG');
    expect(out.version).toBe(0);
    expect(Object.keys(out.flags).length).toBeGreaterThan(10);
    for (const [k, v] of Object.entries(out.flags)) {
      const d = FLAG_CATALOGUE.find((x) => x.key === k)!;
      if (isLocked(d)) expect(v.enabled).toBe(false);
    }
  });

  it('an unreadable or tampered persisted copy starts COLD and closed, never open', async () => {
    const broken: FlagSnapshotStore = { load: async () => { throw new Error('unreadable'); }, save: async () => undefined };
    const { consumer, svc } = coldConsumer({ store: broken });
    expect(await consumer.loadPersisted()).toBe(false);
    expect(consumer.cacheState()).toBe('COLD');
    const lockedKey = catalogueKeys().find(isLocked)!.key;
    expect((await svc.evaluate(lockedKey)).effective).toBe(false);
  });

  it('a 5xx or a forged snapshot from the owner leaves the state COLD and closed', async () => {
    const forged = { product: 'kiorly', version: 5, generatedAt: new Date(0).toISOString(), flags: catalogueKeys().map((d) => ({ key: d.key, class: d.class, scopes: d.scopes, dependsOn: d.dependsOn, launchLocked: true, gateSatisfied: true, values: {} })), signature: 'forged' };
    const { consumer, svc } = coldConsumer({ fetchImpl: (async () => new Response(JSON.stringify(forged), { status: 200 })) as unknown as typeof fetch });
    expect(await consumer.refresh('startup')).toBe(false);
    expect(consumer.cacheState()).toBe('COLD');
    const lockedKey = catalogueKeys().find(isLocked)!.key;
    expect((await svc.evaluate(lockedKey)).effective).toBe(false);
    expect((await svc.currentVersion())).toBe(0);
  });
});

describe('F3: a consumer injected without codeDefaults is still closed on a cold start (W675)', () => {
  it('COLD and UNMANAGED answer the service merged defaults: keys locked only in this package are closed', async () => {
    const localOnly = ['clinic.migration_hub_v1', 'account.passkeys'].filter((k) => {
      const mine = FLAG_CATALOGUE.find((x) => x.key === k);
      const theirs = CONTRACT_CATALOGUE.find((x) => x.key === k) as { launchLocked?: boolean; class?: string } | undefined;
      return mine && isLocked(mine) && !(theirs && isLocked(theirs as { class: string }));
    });
    expect(localOnly).toContain('account.passkeys');
    for (const controlPlaneUrl of ['https://control-plane.invalid', null]) {
      const clock = new FakeClock();
      const plain = new FlagSnapshotConsumer({
        store: new MemoryFlagSnapshotStore(),
        config: flagSnapshotConfig({ product: 'kiorly', controlPlaneUrl, secret: SECRET }),
        runtime: { now: clock.now, log: () => undefined },
      });
      const svc = new SnapshotFlagsService(plain);
      expect(plain.cacheState()).toBe(controlPlaneUrl ? 'COLD' : 'UNMANAGED');
      for (const k of localOnly) {
        expect((await svc.evaluate(k)).effective).toBe(false);
        expect(svc.evaluateNow(k).effective).toBe(false);
      }
    }
  });
});

describe('F6: stale only restricts; a lower version is refused', () => {
  const body = async (version: number) => (await oldService(seededState(3, version)).snapshot('kiorly')).body;
  it('anti-rollback: version 40 after 41 is rejected and 41 keeps serving', async () => {
    const steps = [await body(41), await body(40)];
    const { consumer, svc } = coldConsumer({ fetchImpl: (async () => new Response(JSON.stringify(steps.shift()), { status: 200 })) as unknown as typeof fetch });
    expect(await consumer.refresh('startup')).toBe(true);
    expect(await svc.currentVersion()).toBe(41);
    expect(await consumer.refresh('poll')).toBe(false);
    expect(await svc.currentVersion()).toBe(41);
    expect(consumer.meta().rejectedRollback).toBe(1);
  });
  it('expired: a held launch-locked flag closes, an ordinary OFF stays OFF (never lifted on this clock)', async () => {
    const b = await body(41);
    const { svc, clock, consumer } = newService('kiorly', b);
    const off = b.flags.find((f: any) => f.values.global === 'OFF' && !f.launchLocked && !f.dependsOn.length);
    const openLocked = b.flags.find((f: any) => f.launchLocked && f.gateSatisfied && !f.dependsOn.length && f.values.global !== 'OFF');
    if (!off || !openLocked) throw new Error('fixture lacks an OFF ordinary flag or an open launch-locked flag');
    expect((await svc.evaluate(openLocked.key, { market: 'AE' })).effective).toBe(true); // fresh and gated open
    clock.advance(25 * HOUR);
    expect(consumer.cacheState()).toBe('EXPIRED');
    expect((await svc.evaluate(openLocked.key, { market: 'AE' })).effective).toBe(false);
    expect((await svc.evaluate(off.key)).effective).toBe(false);
  });
});

describe('F3 static: no code that catches a missing relation and answers ON', () => {
  const files = ['snapshot-flags.service.ts', 'snapshot-flags.module.ts', 'snapshot-flags.market-state.ts'];
  const code = (f: string) => readFileSync(join(__dirname, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  it.each(files)('%s has no catch, no .catch(), no try', (f) => {
    const c = code(f);
    expect(c).not.toMatch(/\bcatch\b/);
    expect(c).not.toMatch(/\.catch\s*\(/);
    expect(c).not.toMatch(/\btry\s*\{/);
  });
  it.each(files)('%s never reaches a database: no Prisma import, no flag-table name', (f) => {
    const c = code(f);
    expect(c).not.toMatch(/prisma/i);
    for (const t of ['flagDefinition', 'flagValue', 'flagGateEvidence', 'flagChangeRequest', 'flagAudit', 'controlState', 'organisationAttribute', 'productRegistration', 'approvalRecord']) expect(c).not.toContain(t);
  });
  it.each(files)('%s adds no environment switch (F8): no variable name of its own, and only the module reads the environment, through the shared `KIORLY_FLAGS_*` reader', (f) => {
    expect(code(f)).not.toMatch(/KIORLY_[A-Z_]+['"`]/);
    if (f !== 'snapshot-flags.module.ts') expect(code(f)).not.toMatch(/process\.env/);
    else expect(code(f).match(/process\.env/g)).toHaveLength(1);
  });
});

describe('F4 / F5: owner-only operations throw a typed error, nothing is written', () => {
  const surface = new Set(['constructor', 'evaluate', 'isEnabled', 'assertEnabled', 'currentVersion', 'invalidate', 'onModuleInit', 'onModuleDestroy', 'toCsv']);
  it('every method of FlagsService is either on the read surface or owner-only (a new FlagsService method cannot slip in unclassified)', () => {
    const names = Object.getOwnPropertyNames(FlagsService.prototype).filter((n) => typeof (FlagsService.prototype as any)[n] === 'function');
    // `load`, `isActive`, `def`, `apply`, `bump`, `auditRow`, `deliverPush` are private helpers of the database path, not callable surface
    const privateHelpers = new Set(['load', 'isActive', 'def', 'apply', 'bump', 'auditRow', 'deliverPush']);
    const unclassified = names.filter((n) => !surface.has(n) && !privateHelpers.has(n) && !(OWNER_ONLY_METHODS as readonly string[]).includes(n));
    expect(unclassified).toEqual([]);
    for (const m of OWNER_ONLY_METHODS) expect(names).toContain(m);
  });
  it.each([...OWNER_ONLY_METHODS])('%s throws FLAGS_OWNER_ONLY (405), never a silent no-op', (m) => {
    const { svc } = newService('kiorly', null);
    let err: unknown;
    try { (svc as any)[m]('a', 'b'); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).getStatus()).toBe(405);
    expect((err as ApiError).getResponse()).toMatchObject({ code: 'FLAGS_OWNER_ONLY', method: m });
  });
  it('evaluating and asserting write nothing: the service has no database handle (the constructor takes the consumer only)', () => {
    expect(SnapshotFlagsService.length).toBe(1);
  });
});

describe('module wiring: FlagGuard, MarketService and BootstrapService keep injecting FlagsService', () => {
  it('the FlagsService token resolves to the snapshot read path and a launch-locked route answers 403 FEATURE_DISABLED', async () => {
    @Controller('x') class C { @Get('locked') @RequiresFlag('market.eg.live') locked() { return 'open'; } @Get('free') free() { return 'open'; } }
    const { consumer } = newService('kiorly', null);
    @Module({ controllers: [C], providers: [FlagGuard] }) class Host {}
    const mod = await Test.createTestingModule({ imports: [SnapshotFlagsModule.forRoot({ product: 'kiorly', consumer }), Host] }).compile();
    expect(mod.get(FlagsService as never)).toBe(mod.get(SnapshotFlagsService));
    expect(mod.get(SNAPSHOT_FLAGS_CONSUMER)).toBe(consumer);
    const guard = mod.get(FlagGuard);
    const ctx = (path: string) => ({ getHandler: () => (C.prototype as any)[path], getClass: () => C, switchToHttp: () => ({ getRequest: () => ({ headers: {} }) }) }) as never;
    await expect(guard.canActivate(ctx('locked'))).rejects.toMatchObject({ response: { code: 'FEATURE_DISABLED', key: 'market.eg.live' } });
    await expect(guard.canActivate(ctx('free'))).resolves.toBe(true);
    await mod.close();
  });
  it('provideFlagsService:false leaves the FlagsService token alone', () => {
    const m = SnapshotFlagsModule.forRoot({ product: 'kiorly', provideFlagsService: false });
    expect(JSON.stringify((m.exports ?? []).map(String))).not.toContain('class FlagsService');
    expect((m.providers ?? []).length).toBe(4); // consumer, SnapshotFlagsService, the market keys source and the FlagGuard (no FlagsService alias)
  });
});
