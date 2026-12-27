import 'reflect-metadata';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Controller, Get, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { configureConsumerInputs } from '../common/consumer-inputs';
import {
  appRoots, createServiceModule, EXCLUSION_OWNERS, resolveServiceRole, selectRoots, SERVICE_ROLES, useAppModule, type RootExclusion,
} from './service-profile-public';
import { PEERS_OF_ROLE, SERVICE_MODULE_NAME, ZONE_OF_ROLE } from './service-profile';
import { ServiceHealthModule } from './service-health';

/**
 * Admin Control Center separation, step E1 (design `ADMIN_RUNTIME_AND_EDGE_DESIGN_2026-12-27.md`, section 5.1, decisions AD-1 and AD-7): a fourth
 * service role `admin` with its own zone, module name, peer list and exclusion owner. Additive and default-off: no consumer sets KIORLY_SERVICE_ROLE=admin
 * until E2, and the composition of `marketplace` and `provider` must stay what it was (pinned below as literal expected lists, not recomputed).
 * Synthetic AppModule on a real Nest graph and real HTTP.
 */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-role-'));
fs.writeFileSync(path.join(dir, 'module-zones.json'), JSON.stringify({
  MarketRootModule: { dir: 'm', zone: 'MARKETPLACE' }, ProviderRootModule: { dir: 'p', zone: 'PROVIDER' },
  SharedRootModule: { dir: 's', zone: 'SHARED' }, AdminRootModule: { dir: 'a', zone: 'ADMIN' },
}));
fs.writeFileSync(path.join(dir, 'service-dependencies.json'), JSON.stringify({ marketplace: [], provider: [] })); // no `admin` key: an old consumer table
fs.writeFileSync(path.join(dir, 'model-databases.json'), '{}');

@Controller('m') class MarketController { @Get() get() { return { ok: 'm' }; } }
@Module({ controllers: [MarketController] }) class MarketRootModule {}
@Controller('p') class ProviderController { @Get() get() { return { ok: 'p' }; } }
@Module({ controllers: [ProviderController] }) class ProviderRootModule {}
@Controller('s') class SharedController { @Get() get() { return { ok: 's' }; } }
@Module({ controllers: [SharedController] }) class SharedRootModule {}
@Controller('a') class AdminController { @Get() get() { return { ok: 'a' }; } }
@Module({ controllers: [AdminController] }) class AdminRootModule {}
@Module({ imports: [MarketRootModule, ProviderRootModule, SharedRootModule, AdminRootModule] }) class AppModule {}

const names = (xs: unknown[]) => xs.map((x) => (x as { name: string }).name).sort();
beforeAll(() => { configureConsumerInputs(dir); useAppModule(AppModule as never); });
afterAll(() => { configureConsumerInputs(undefined); fs.rmSync(dir, { recursive: true, force: true }); });

async function boot(role: 'marketplace' | 'provider' | 'admin', exclusions: RootExclusion[] = []) {
  const root = createServiceModule(role, [ServiceHealthModule], undefined, exclusions);
  const ref = await Test.createTestingModule({ imports: [root] }).compile();
  const app = ref.createNestApplication();
  await app.init();
  return { app, root };
}

describe('the role registry knows admin', () => {
  it('accepts KIORLY_SERVICE_ROLE=admin and still rejects any other unknown value', () => {
    expect(resolveServiceRole({ KIORLY_SERVICE_ROLE: 'admin' })).toBe('admin');
    expect(resolveServiceRole({ KIORLY_SERVICE_ROLE: ' ADMIN ' })).toBe('admin');
    expect(() => resolveServiceRole({ KIORLY_SERVICE_ROLE: 'adminn' })).toThrow(/must be one of/);
    expect(SERVICE_ROLES).toEqual(['all', 'marketplace', 'provider', 'admin']);
  });
  it('the role default is unchanged: no variable means the monolith, never admin', () => {
    expect(resolveServiceRole({})).toBe('all');
  });
  it('parity: every role that is not the monolith has a zone, a module name and a peer entry (a role added to the type without them fails here)', () => {
    for (const role of SERVICE_ROLES.filter((r) => r !== 'all')) {
      expect(ZONE_OF_ROLE[role as 'marketplace']).toEqual(expect.any(String));
      expect(SERVICE_MODULE_NAME[role as 'marketplace']).toMatch(/^[A-Z][A-Za-z]+ServiceModule$/);
      expect(Array.isArray(PEERS_OF_ROLE[role as 'marketplace'])).toBe(true);
    }
    expect(Object.keys(ZONE_OF_ROLE).sort()).toEqual(['admin', 'marketplace', 'provider']);
    expect(Object.keys(SERVICE_MODULE_NAME).sort()).toEqual(['admin', 'marketplace', 'provider']);
    expect(Object.keys(PEERS_OF_ROLE).sort()).toEqual(['admin', 'marketplace', 'provider']);
    expect(new Set(Object.values(SERVICE_MODULE_NAME)).size).toBe(3); // no two roles share a module name (the line-141 defect)
  });
  it('an exclusion owner `admin` is accepted, an unknown one is still refused', () => {
    expect(EXCLUSION_OWNERS).toEqual(['platform', 'marketplace', 'provider', 'admin']);
    const ex: RootExclusion = { module: 'SharedRootModule', reason: 'served by the admin process', servedBy: 'admin' };
    expect(() => createServiceModule('marketplace', [], undefined, [ex])).not.toThrow();
    expect(() => createServiceModule('marketplace', [], undefined, [{ ...ex, servedBy: 'edge' as never }])).toThrow(/servedBy/);
  });
});

describe('the admin composition', () => {
  it('is named AdminServiceModule (not ProviderServiceModule) and the other two keep their names', () => {
    expect(createServiceModule('admin').name).toBe('AdminServiceModule');
    expect(createServiceModule('marketplace').name).toBe('MarketplaceServiceModule');
    expect(createServiceModule('provider').name).toBe('ProviderServiceModule');
  });
  it('mounts the ADMIN zone plus SHARED only, never a marketplace or provider root', () => {
    const sel = selectRoots('admin');
    expect(names(sel.active)).toEqual(['AdminRootModule', 'SharedRootModule']);
    expect(names(sel.otherZone)).toEqual(['MarketRootModule', 'ProviderRootModule']);
    expect(sel.dependencyRoots).toEqual([]); // an old service-dependencies.json without an `admin` key means no dependency-only roots (fail closed at boot, not a crash)
  });
  it('serves its own routes over HTTP and answers 404 for the marketplace and provider routes', async () => {
    const { app } = await boot('admin');
    try {
      const http = app.getHttpServer();
      expect((await request(http).get('/a')).status).toBe(200);
      expect((await request(http).get('/s')).status).toBe(200);
      expect((await request(http).get('/m')).status).toBe(404);
      expect((await request(http).get('/p')).status).toBe(404);
    } finally { await app.close(); }
  });
});

describe('the composition of marketplace and provider is unchanged (pinned literal lists)', () => {
  it('marketplace', () => {
    const sel = selectRoots('marketplace');
    expect(names(sel.active)).toEqual(['MarketRootModule', 'SharedRootModule']);
    expect(names(sel.otherZone)).toEqual(['AdminRootModule', 'ProviderRootModule']);
    expect(sel.excluded).toEqual([]);
  });
  it('provider', () => {
    const sel = selectRoots('provider');
    expect(names(sel.active)).toEqual(['ProviderRootModule', 'SharedRootModule']);
    expect(names(sel.otherZone)).toEqual(['AdminRootModule', 'MarketRootModule']);
    expect(sel.excluded).toEqual([]);
  });
  it('the monolith mounts every root', () => expect(names(selectRoots('all', appRoots()).active)).toEqual(['AdminRootModule', 'MarketRootModule', 'ProviderRootModule', 'SharedRootModule']));
});

describe('GET /health/service for the admin process (its own identity, no static OK, no peer in readiness)', () => {
  const internal = { 'x-health-token': 'unit-token' };
  beforeAll(() => { process.env.HEALTH_DETAIL_TOKEN = 'unit-token'; });
  afterAll(() => { delete process.env.HEALTH_DETAIL_TOKEN; });
  it('public answer: service admin, independent readiness, nothing else', async () => {
    const { app } = await boot('admin');
    try {
      const r = await request(app.getHttpServer()).get('/health/service').set('x-forwarded-for', '203.0.113.9'); // through the edge: loopback alone would count as internal
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ status: 'ok', service: 'admin', independentReadiness: true });
    } finally { await app.close(); }
  });
  it('internal detail names the peers as a list and never claims a single peer; ready does not consult them', async () => {
    const { app } = await boot('admin');
    try {
      const r = await request(app.getHttpServer()).get('/health/service').set(internal);
      expect(r.status).toBe(200);
      expect(r.body.service).toBe('admin');
      expect(r.body.peers).toEqual(['marketplace', 'provider']);
      expect(r.body.peer).toBeNull();
      expect(r.body.zoneModules).toBe(1);
      expect(r.body.note).toMatch(/peer service is never consulted/);
    } finally { await app.close(); }
  });
  it('marketplace and provider bodies keep their exact shape (single `peer`, no `peers` key)', async () => {
    for (const [role, peer] of [['marketplace', 'provider'], ['provider', 'marketplace']] as const) {
      const { app } = await boot(role);
      try {
        const r = await request(app.getHttpServer()).get('/health/service').set(internal);
        expect(r.body.service).toBe(role);
        expect(r.body.peer).toBe(peer);
        expect('peers' in r.body).toBe(false);
      } finally { await app.close(); }
    }
  });
});

/** DeepSeek F17 (review of the design): the parity contract also covers the `admin` dependency list and the UNCLASSIFIED roots every split role loads. */
describe('F17: dependency-only roots and UNCLASSIFIED roots for the admin role', () => {
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-role-f17-'));
  fs.writeFileSync(path.join(dir2, 'module-zones.json'), JSON.stringify({
    MarketRootModule: { dir: 'm', zone: 'MARKETPLACE' }, SharedRootModule: { dir: 's', zone: 'SHARED' }, AdminRootModule: { dir: 'a', zone: 'ADMIN' },
    UnclassifiedRootModule: { dir: 'u', zone: 'UNCLASSIFIED' },
  }));
  fs.writeFileSync(path.join(dir2, 'service-dependencies.json'), JSON.stringify({ marketplace: [], provider: [], admin: [{ module: 'MarketRootModule', reason: 'admin imports a marketplace service through Nest (measured)' }] }));
  fs.writeFileSync(path.join(dir2, 'model-databases.json'), '{}');
  @Controller('u') class UnclassifiedController { @Get() get() { return { ok: 'u' }; } }
  @Module({ controllers: [UnclassifiedController] }) class UnclassifiedRootModule {}
  @Module({ imports: [MarketRootModule, SharedRootModule, AdminRootModule, UnclassifiedRootModule] }) class App2Module {}
  beforeAll(() => { configureConsumerInputs(dir2); useAppModule(App2Module as never); });
  afterAll(() => { configureConsumerInputs(dir); useAppModule(AppModule as never); fs.rmSync(dir2, { recursive: true, force: true }); });

  it('an `admin` entry in service-dependencies.json is honoured: the named other-zone root is a dependency-only root, not other-zone', () => {
    const sel = selectRoots('admin');
    expect(names(sel.dependencyRoots)).toEqual(['MarketRootModule']);
    expect(names(sel.otherZone)).toEqual([]);
  });
  it('a dependency-only root loads but its controllers answer 404 ROUTE_NOT_SERVED_HERE in the admin process', async () => {
    const { app } = await boot('admin');
    try {
      const r = await request(app.getHttpServer()).get('/m');
      expect([r.status, r.body.code]).toEqual([404, 'ROUTE_NOT_SERVED_HERE']);
    } finally { await app.close(); }
  });
  it('an UNCLASSIFIED root is mounted by admin, exactly as by marketplace and provider (so the Admin route table is not "ADMIN + SHARED" until none is left)', async () => {
    expect(names(selectRoots('admin').active)).toEqual(['AdminRootModule', 'SharedRootModule', 'UnclassifiedRootModule']);
    expect(names(selectRoots('provider').active)).toContain('UnclassifiedRootModule');
    const { app } = await boot('admin');
    try { expect((await request(app.getHttpServer()).get('/u')).status).toBe(200); } finally { await app.close(); }
  });
});
