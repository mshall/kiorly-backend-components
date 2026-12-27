import 'reflect-metadata';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CanActivate, Controller, forwardRef, Get, Injectable, Module, OnModuleInit, Post } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { configureConsumerInputs } from '../common/consumer-inputs';
import { appRoots, createServiceModule, excludedRootReferences, selectRoots, ServiceRouteGuard, useAppModule, type RootExclusion } from './service-profile-public';

/**
 * Opt-in root exclusion (W716, AH-C2 Phase B S5 enabler). Real Nest module graph and real HTTP, a synthetic AppModule whose roots mirror the shapes that
 * matter: a mounted MARKETPLACE root, a mounted SHARED root, a SHARED root with a controller, a start-up provider and an APP_GUARD (the one that must be
 * left out), an other-zone PROVIDER root, and importers of the leaving root. Mutants this suite must turn red are listed in docs/ROOT_EXCLUSION.md.
 */
const events: string[] = [];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'root-exclusion-'));
fs.writeFileSync(path.join(dir, 'module-zones.json'), JSON.stringify({
  KeptMarketModule: { dir: 'kept', zone: 'MARKETPLACE' }, SharedKeepModule: { dir: 'keep', zone: 'SHARED' }, SharedGoneModule: { dir: 'gone', zone: 'SHARED' },
  ImporterModule: { dir: 'importer', zone: 'MARKETPLACE' }, ProviderOnlyModule: { dir: 'prov', zone: 'PROVIDER' },
}));
fs.writeFileSync(path.join(dir, 'service-dependencies.json'), JSON.stringify({ marketplace: [], provider: [] }));
fs.writeFileSync(path.join(dir, 'model-databases.json'), '{}');

@Controller('kept') class KeptController { @Get() get() { return { ok: 'kept' }; } }
@Module({ controllers: [KeptController] }) class KeptMarketModule {}
@Controller('keep') class KeepController { @Get() get() { return { ok: 'keep' }; } }
@Module({ controllers: [KeepController] }) class SharedKeepModule {}

@Controller('gone') class GoneController { @Get() get() { return { ok: 'gone' }; } @Post() post() { return { ok: 'gone-post' }; } }
@Injectable() class GoneStartup implements OnModuleInit { onModuleInit() { events.push('gone:init'); } }
@Injectable() class GoneGuard implements CanActivate { constructor() { events.push('gone:guard-registered'); } canActivate() { events.push('gone:guard-ran'); return true; } }
@Module({ controllers: [GoneController], providers: [GoneStartup, { provide: APP_GUARD, useClass: GoneGuard }] }) class SharedGoneModule {}

@Controller('prov') class ProvController { @Get() get() { return { ok: 'prov' }; } }
@Module({ controllers: [ProvController] }) class ProviderOnlyModule {}

/** keeps the leaving root only through Nest imports: static refusal expected */
@Module({ imports: [SharedGoneModule] }) class ImporterModule {}

@Module({ imports: [KeptMarketModule, SharedKeepModule, SharedGoneModule, ProviderOnlyModule] }) class AppModule {}
@Module({ imports: [KeptMarketModule, SharedKeepModule, SharedGoneModule, ImporterModule] }) class AppWithImporterModule {}
/** the leaving root reaches the process through an async dynamic module: invisible to the static check, the runtime backstop must still 404 it */
@Module({}) class AsyncHolder {}
@Module({ imports: [KeptMarketModule, SharedGoneModule, Promise.resolve({ module: AsyncHolder, imports: [SharedGoneModule] }) as never] }) class AppWithAsyncImportModule {}
@Module({ providers: [{ provide: APP_GUARD, useClass: ServiceRouteGuard }] }) class GuardModule {}
/** imports the leaving root through a forwardRef; passed to createServiceModule inside a top-level forwardRef wrapper (DeepSeek B2) */
@Module({ imports: [forwardRef(() => SharedGoneModule)] }) class ForwardImporter {}

const GONE: RootExclusion = { module: 'SharedGoneModule', reason: 'served by the owner process after S5', servedBy: 'platform' };
const names = (xs: unknown[]) => xs.map((x) => (x as { name: string }).name).sort();

beforeAll(() => configureConsumerInputs(dir));
afterAll(() => { configureConsumerInputs(undefined); fs.rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => { events.length = 0; });

async function boot(app: new () => unknown, exclusions?: RootExclusion[]) {
  useAppModule(app as never);
  const root = createServiceModule('marketplace', [GuardModule], undefined, exclusions);
  const ref = await Test.createTestingModule({ imports: [root] }).compile();
  const nest = ref.createNestApplication();
  await nest.init();
  return nest;
}

describe('default behaviour is unchanged (no list, no change)', () => {
  it('selectRoots without exclusions mounts every zone and SHARED root and excludes none', () => {
    useAppModule(AppModule as never);
    const sel = selectRoots('marketplace');
    expect(names(sel.active)).toEqual(['KeptMarketModule', 'SharedGoneModule', 'SharedKeepModule']);
    expect(names(sel.otherZone)).toEqual(['ProviderOnlyModule']);
    expect(sel.excluded).toEqual([]);
    expect(selectRoots('marketplace', appRoots(), undefined, [])).toEqual(sel);
  });
  it('a service composed with no list serves the module, starts its provider and registers its guard', async () => {
    const app = await boot(AppModule);
    try {
      expect((await request(app.getHttpServer()).get('/gone')).status).toBe(200);
      expect((await request(app.getHttpServer()).get('/kept')).status).toBe(200);
      expect(events).toEqual(expect.arrayContaining(['gone:init', 'gone:guard-registered', 'gone:guard-ran']));
    } finally { await app.close(); }
  });
});

describe('an excluded root is not mounted at all', () => {
  it('its routes are absent: 404 for every method (never 405, never 200), the kept routes still answer', async () => {
    const app = await boot(AppModule, [GONE]);
    try {
      const http = app.getHttpServer();
      for (const [m, p] of [['get', '/gone'], ['post', '/gone'], ['put', '/gone'], ['delete', '/gone'], ['get', '/gone/anything']] as const) {
        const r = await request(http)[m](p);
        expect([m, p, r.status]).toEqual([m, p, 404]);
      }
      expect((await request(http).get('/kept')).status).toBe(200);
      expect((await request(http).get('/keep')).status).toBe(200);
      expect((await request(http).get('/prov')).status).toBe(404); // other zone, as before
    } finally { await app.close(); }
  });
  it('its start-up work never runs and its APP_GUARD is never registered, so it cannot gate or log a kept route', async () => {
    const app = await boot(AppModule, [GONE]);
    try {
      await request(app.getHttpServer()).get('/kept');
      expect(events.filter((e) => e.startsWith('gone:'))).toEqual([]);
      const loaded = [...(app as unknown as { container: { getModules(): Map<string, { metatype?: Function }> } }).container.getModules().values()].map((m) => m.metatype?.name);
      expect(loaded).not.toContain('SharedGoneModule');
      expect(loaded).toEqual(expect.arrayContaining(['KeptMarketModule', 'SharedKeepModule']));
    } finally { await app.close(); }
  });
  it('selection reports it as excluded, not as other-zone and not as active', () => {
    useAppModule(AppModule as never);
    const sel = selectRoots('marketplace', appRoots(), undefined, [GONE]);
    expect(names(sel.excluded)).toEqual(['SharedGoneModule']);
    expect(names(sel.active)).toEqual(['KeptMarketModule', 'SharedKeepModule']);
    expect(names(sel.otherZone)).toEqual(['ProviderOnlyModule']);
  });
});

describe('fail closed: nothing is ignored silently', () => {
  const compose = (ex: RootExclusion[], app: new () => unknown = AppModule, role: 'marketplace' | 'all' = 'marketplace') => { useAppModule(app as never); return () => createServiceModule(role, [], undefined, ex); };
  it('a name that is no AppModule root throws (typo or stale list)', () => expect(compose([{ ...GONE, module: 'SharedGoneModul' }])).toThrow(/names no AppModule root/));
  it('a root of the other zone throws (it was never mounted; the entry would do nothing)', () => expect(compose([{ ...GONE, module: 'ProviderOnlyModule' }])).toThrow(/does not mount anyway/));
  it('a duplicate throws', () => expect(compose([GONE, GONE])).toThrow(/listed twice/));
  it('an empty reason throws', () => expect(compose([{ ...GONE, reason: '  ' }])).toThrow(/needs a reason/));
  it('an unknown servedBy throws', () => expect(compose([{ ...GONE, servedBy: 'edge' as never }])).toThrow(/servedBy/));
  it('any exclusion under role all throws (the monolith would ignore it)', () => {
    expect(compose([GONE], AppModule, 'all')).toThrow(/not allowed for role "all"/);
    useAppModule(AppModule as never);
    expect(() => selectRoots('all', appRoots(), undefined, [GONE])).toThrow(/not allowed for role "all"/);
  });
  it('an excluded root that a mounted module still imports is refused, naming the importer', () => {
    expect(compose([GONE], AppWithImporterModule)).toThrow(/SharedGoneModule is still imported by ImporterModule/);
    useAppModule(AppWithImporterModule as never);
    expect(excludedRootReferences(selectRoots('marketplace', appRoots(), undefined, [GONE]).active, [SharedGoneModule])).toEqual([{ excluded: 'SharedGoneModule', importedBy: 'ImporterModule' }]);
  });
  it('B1: an excluded root passed as a start node in `extra` is refused, it would mount and run its start-up work and APP_GUARD', () => {
    useAppModule(AppModule as never);
    expect(() => createServiceModule('marketplace', [GuardModule, SharedGoneModule], undefined, [GONE])).toThrow(/SharedGoneModule is still imported by the mounted list/);
    expect(() => createServiceModule('marketplace', [GuardModule, { module: SharedGoneModule } as never], undefined, [GONE])).toThrow(/SharedGoneModule is still imported/);
    expect(() => createServiceModule('marketplace', [GuardModule, forwardRef(() => SharedGoneModule) as never], undefined, [GONE])).toThrow(/SharedGoneModule is still imported/);
    expect(excludedRootReferences([GuardModule, SharedGoneModule, KeptMarketModule], [SharedGoneModule])).toEqual([{ excluded: 'SharedGoneModule', importedBy: 'the mounted list (extra)' }]);
    expect(() => createServiceModule('marketplace', [GuardModule], undefined, [GONE])).not.toThrow();
  });
  it('B2: a top-level forwardRef wrapper in `extra` is traversed, an excluded root imported through it is refused naming the importer', () => {
    useAppModule(AppModule as never);
    expect(() => createServiceModule('marketplace', [GuardModule, forwardRef(() => ForwardImporter) as never], undefined, [GONE])).toThrow(/SharedGoneModule is still imported by ForwardImporter/);
    expect(excludedRootReferences([forwardRef(() => ForwardImporter)], [SharedGoneModule])).toEqual([{ excluded: 'SharedGoneModule', importedBy: 'ForwardImporter' }]);
  });
  it('excluding the importer as well composes', () => {
    useAppModule(AppWithImporterModule as never);
    expect(() => createServiceModule('marketplace', [], undefined, [GONE, { ...GONE, module: 'ImporterModule' }])).not.toThrow();
  });
  it('the runtime backstop: a leaving root loaded anyway through an import the static check cannot read answers 404 ROUTE_NOT_SERVED_HERE, never its handler', async () => {
    const app = await boot(AppWithAsyncImportModule, [GONE]);
    try {
      const r = await request(app.getHttpServer()).get('/gone');
      expect(r.status).toBe(404);
      expect(r.body.code).toBe('ROUTE_NOT_SERVED_HERE');
      expect(r.body.ok).toBeUndefined();
      expect((await request(app.getHttpServer()).get('/kept')).status).toBe(200);
    } finally { await app.close(); }
  });
});
