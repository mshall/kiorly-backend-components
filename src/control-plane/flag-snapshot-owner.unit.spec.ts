/**
 * Q-794 (REG-FC-SNAPSHOT-CONTAINER-DB, Option 1 item 1): the snapshot-only owner module. It serves `GET control/v1/flags/snapshot` for a registered product and
 * nothing else: no flag-write, gate, sweep, product, approvals, admin-options or actor-directory controller, no `FlagDefinitionSyncService`, no `AuthModule`
 * dependency, no write at start-up. Fakes only, synthetic keys, no database.
 */
import 'reflect-metadata';
import { signKiorlyRequest } from '@kiorly/contracts';
import { Global, INestApplication, Module } from '@nestjs/common';
import { GUARDS_METADATA, MODULE_METADATA, PATH_METADATA, METHOD_METADATA } from '@nestjs/common/constants';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { IS_PUBLIC } from '../common/auth';
import { AllExceptionsFilter } from '../common/errors';
import { OutboxModule, OutboxService } from '../outbox/outbox-public';
import { DataClients } from '../prisma/data-split/data-clients';
import { PrismaService } from '../prisma/prisma.service';
import { ActorDirectoryController } from './actor-directory.controller';
import { AdminOptionsController } from './admin-options.controller';
import { ApprovalsController } from './approvals.controller';
import { ControlPlaneController } from './control-plane.controller';
import { FlagDefinitionSyncService } from './flag-definition-sync.service';
import { FlagSnapshotOwnerController } from './flag-snapshot-owner.controller';
import { FlagSnapshotOwnerModule } from './flag-snapshot-owner.module';
import { FlagsService } from './flags.service';
import { ProductKeyGuard } from './product-key.guard';

const KEY = 'pk_synthetic_clinic';
const SECRET = 'synthetic-secret-not-real';
const PATH = '/api/v1/control/v1/flags/snapshot';
const BODY = { product: 'kiorly-clinic', version: 7, generatedAt: '2026-12-31T00:00:00.000Z', flags: [{ key: 'clinic.direct_site_api_v1', launchLocked: true, gateSatisfied: false }], signature: 'sig' };

const signed = (o: { key?: string; secret?: string; path?: string } = {}) => {
  const s = signKiorlyRequest({ clientKey: o.key ?? KEY, clientSecret: o.secret ?? SECRET, method: 'GET', path: o.path ?? PATH });
  const h: Record<string, string> = { ...s.headers, 'X-Kiorly-Product-Key': o.key ?? KEY };
  delete h['X-Kiorly-Client-Key'];
  return h;
};

/** The kernel database providers the entry's global PrismaModule supplies; the real OutboxModule is mounted by FlagSnapshotOwnerModule itself. */
function outsideDeps(prisma: unknown) {
  @Global() @Module({ providers: [{ provide: PrismaService, useValue: prisma }, { provide: DataClients, useValue: {} }], exports: [PrismaService, DataClients] })
  class OutsideDeps {}
  return OutsideDeps;
}

/** Records every call a stand-in database handle receives, so a start-up write is visible. */
function recordingPrisma() {
  const calls: string[] = [];
  const model = (name: string) => new Proxy({}, { get: (_t, op: string) => async () => { calls.push(`${name}.${op}`); return null; } });
  const prisma = new Proxy({}, { get: (_t, name: string) => model(name) }) as unknown as PrismaService;
  return { prisma, calls };
}

async function app(flags: Partial<FlagsService>): Promise<INestApplication> {
  const mod = await Test.createTestingModule({ imports: [outsideDeps({}), FlagSnapshotOwnerModule] })
    .overrideProvider(FlagsService).useValue(flags)
    .compile();
  const a = mod.createNestApplication({ rawBody: true });
  a.setGlobalPrefix('api/v1');
  a.useGlobalFilters(new AllExceptionsFilter());
  await a.init();
  return a;
}

const flagsFake = (over: Partial<FlagsService> = {}): Partial<FlagsService> => ({
  productSecret: async (k: string) => (k === KEY ? { product: 'kiorly-clinic', secret: SECRET } : null),
  snapshot: (async (p: string) => ({ etag: '"v7"', body: { ...BODY, product: p } })) as never,
  ...over,
});

describe('FlagSnapshotOwnerModule composition (negative)', () => {
  it('mounts exactly one controller, and it serves only GET control/v1/flags/snapshot', () => {
    const controllers: unknown[] = Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, FlagSnapshotOwnerModule);
    expect(controllers).toEqual([FlagSnapshotOwnerController]);
    const proto = FlagSnapshotOwnerController.prototype as unknown as Record<string, unknown>;
    const routes = Object.getOwnPropertyNames(proto).filter((n) => n !== 'constructor' && Reflect.getMetadata(PATH_METADATA, proto[n] as object) !== undefined);
    expect(routes).toHaveLength(1);
    expect(Reflect.getMetadata(PATH_METADATA, proto[routes[0]] as object)).toBe('control/v1/flags/snapshot');
    expect(Reflect.getMetadata(METHOD_METADATA, proto[routes[0]] as object)).toBe(0); // RequestMethod.GET
  });
  it('mounts none of the owner write/admin controllers and never provides FlagDefinitionSyncService', () => {
    const controllers: unknown[] = Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, FlagSnapshotOwnerModule);
    for (const c of [ControlPlaneController, ApprovalsController, AdminOptionsController, ActorDirectoryController]) expect(controllers).not.toContain(c);
    const providers: unknown[] = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, FlagSnapshotOwnerModule);
    expect(providers).not.toContain(FlagDefinitionSyncService);
    const exported: unknown[] = Reflect.getMetadata(MODULE_METADATA.EXPORTS, FlagSnapshotOwnerModule) ?? [];
    expect(exported).not.toContain(FlagDefinitionSyncService);
  });
  it('declares OutboxModule itself (Q-737 Option 1 item 1): FlagsService needs OutboxService, so the module does not rely on the entry for it', () => {
    const imports: unknown[] = Reflect.getMetadata(MODULE_METADATA.IMPORTS, FlagSnapshotOwnerModule) ?? [];
    expect(imports).toContain(OutboxModule);
  });
  it('is not @Global(): a module that injects FlagsService must import FlagSnapshotOwnerModule (N3)', () => {
    expect(Reflect.getMetadata('__module:global__', FlagSnapshotOwnerModule)).toBeFalsy();
    expect(Reflect.getMetadata(MODULE_METADATA.EXPORTS, FlagSnapshotOwnerModule)).toContain(FlagsService);
  });
  describe('boot with the REAL OutboxModule and only the kernel database stand-ins outside', () => {
    const saved = { jobs: process.env.JOBS_ENABLED, migrate: process.env.PRISMA_MIGRATE_ON_BOOT };
    beforeAll(() => { process.env.JOBS_ENABLED = 'false'; process.env.PRISMA_MIGRATE_ON_BOOT = 'false'; });
    afterAll(() => {
      if (saved.jobs === undefined) delete process.env.JOBS_ENABLED; else process.env.JOBS_ENABLED = saved.jobs;
      if (saved.migrate === undefined) delete process.env.PRISMA_MIGRATE_ON_BOOT; else process.env.PRISMA_MIGRATE_ON_BOOT = saved.migrate;
    });
    it('boots with only PrismaService + DataClients (what PrismaModule provides) outside, makes zero database calls at start-up, and runs no timer (N1: JOBS_ENABLED=false)', async () => {
      const { prisma, calls } = recordingPrisma();
      @Global() @Module({ providers: [{ provide: PrismaService, useValue: prisma }, { provide: DataClients, useValue: {} }], exports: [PrismaService, DataClients] })
      class KernelStandIns {}
      const mod = await Test.createTestingModule({ imports: [KernelStandIns, FlagSnapshotOwnerModule] }).compile();
      expect(mod.get(OutboxService, { strict: false })).toBeInstanceOf(OutboxService); // the real one, mounted by the module itself
      expect(process.env.JOBS_ENABLED).toBe('false'); // the read-mostly promise needs the entry to set this (and PRISMA_MIGRATE_ON_BOOT=false)
      await mod.init();
      expect(calls).toEqual([]);
      await mod.close();
    });
  });
});

describe('GET control/v1/flags/snapshot on the snapshot-only owner module', () => {
  let a: INestApplication;
  afterEach(async () => { await a?.close(); });

  it('a valid signed product key gets 200 with the signed snapshot body and an ETag', async () => {
    a = await app(flagsFake());
    const r = await request(a.getHttpServer()).get(`${PATH}?product=kiorly-clinic`).set(signed());
    expect(r.status).toBe(200);
    expect(r.headers.etag).toBe('"v7"');
    expect(r.headers['cache-control']).toBe('no-cache');
    expect(r.body.flags[0]).toMatchObject({ key: 'clinic.direct_site_api_v1', launchLocked: true, gateSatisfied: false });
  });
  it('If-None-Match with the current ETag answers 304 without a body', async () => {
    a = await app(flagsFake());
    const r = await request(a.getHttpServer()).get(`${PATH}?product=kiorly-clinic`).set({ ...signed(), 'If-None-Match': '"v7"' });
    expect(r.status).toBe(304);
  });
  it('an unsigned request is 401 PRODUCT_KEY_REQUIRED (no longer 404)', async () => {
    a = await app(flagsFake());
    const r = await request(a.getHttpServer()).get(`${PATH}?product=kiorly-clinic`);
    expect(r.status).toBe(401);
    expect(JSON.stringify(r.body)).toContain('PRODUCT_KEY_REQUIRED');
  });
  it('an unknown product key is 401 UNKNOWN_PRODUCT_KEY (the synthetic key answers; an unknown one is the refusal)', async () => {
    a = await app(flagsFake());
    const r = await request(a.getHttpServer()).get(`${PATH}?product=kiorly-clinic`).set(signed({ key: 'pk_unknown' }));
    expect(r.status).toBe(401);
    expect(JSON.stringify(r.body)).toContain('UNKNOWN_PRODUCT_KEY');
  });
  it('a wrong secret is 401 and never reaches the snapshot build', async () => {
    const snapshot = jest.fn();
    a = await app(flagsFake({ snapshot: snapshot as never }));
    const r = await request(a.getHttpServer()).get(`${PATH}?product=kiorly-clinic`).set(signed({ secret: 'wrong' }));
    expect(r.status).toBe(401);
    expect(snapshot).not.toHaveBeenCalled();
  });
  it('a key that belongs to another product is 403 PRODUCT_KEY_MISMATCH', async () => {
    a = await app(flagsFake());
    const r = await request(a.getHttpServer()).get(`${PATH}?product=kiorly-pharmacy`).set(signed());
    expect(r.status).toBe(403);
    expect(JSON.stringify(r.body)).toContain('PRODUCT_KEY_MISMATCH');
  });
  it('a missing product query is 400 PRODUCT_REQUIRED', async () => {
    a = await app(flagsFake());
    const r = await request(a.getHttpServer()).get(PATH).set(signed());
    expect(r.status).toBe(400);
  });
  it('the owner admin and write routes are not served here (404)', async () => {
    a = await app(flagsFake());
    for (const [m, p] of [['get', '/api/v1/admin/flags'], ['put', '/api/v1/admin/flags/x/values'], ['put', '/api/v1/admin/flags/x/gate'], ['get', '/api/v1/flags/effective']] as const) {
      const r = await (request(a.getHttpServer()) as unknown as Record<string, (u: string) => request.Test>)[m](p);
      expect(r.status).toBe(404);
    }
  });
});

describe('snapshot route contract cannot drift from ControlPlaneController.snapshot (N4) and stays public + guarded', () => {
  const route = (c: { prototype: object }) => (c.prototype as unknown as Record<string, object>).snapshot;
  it('same path, method, ProductKeyGuard and @Public() as the owner route', () => {
    for (const c of [ControlPlaneController, FlagSnapshotOwnerController]) {
      expect(Reflect.getMetadata(PATH_METADATA, route(c))).toBe('control/v1/flags/snapshot');
      expect(Reflect.getMetadata(METHOD_METADATA, route(c))).toBe(0);
      expect(Reflect.getMetadata(GUARDS_METADATA, route(c))).toEqual([ProductKeyGuard]);
      expect(Reflect.getMetadata(IS_PUBLIC, route(c))).toBe(true);
    }
  });
  const run = async (c: new (...a: never[]) => { snapshot: (...a: unknown[]) => Promise<unknown> }, args: { product: string; req: unknown; inm?: string }) => {
    const flags = { snapshot: async (p: string) => ({ etag: '"v7"', body: { ...BODY, product: p } }) };
    const headers: Record<string, string> = {};
    const res = { statusCode: 200, setHeader: (k: string, v: string) => { headers[k] = v; }, status(n: number) { this.statusCode = n; return this; } };
    const ctl = new (c as unknown as new (f: unknown, d: unknown) => { snapshot: (...a: unknown[]) => Promise<unknown> })(flags, {});
    try { const out = await ctl.snapshot(args.product, args.req, args.inm, res); return { out, headers, status: res.statusCode }; }
    catch (e) { return { err: JSON.stringify((e as { getResponse?: () => unknown }).getResponse?.() ?? String(e)), status: (e as { getStatus?: () => number }).getStatus?.() }; }
  };
  const cases: Array<[string, { product: string; req: unknown; inm?: string }]> = [
    ['missing product', { product: '', req: { product: 'kiorly-clinic' } }],
    ['key/product mismatch', { product: 'kiorly-pharmacy', req: { product: 'kiorly-clinic' } }],
    ['200 with ETag', { product: 'kiorly-clinic', req: { product: 'kiorly-clinic' } }],
    ['304 on matching If-None-Match', { product: 'kiorly-clinic', req: { product: 'kiorly-clinic' }, inm: '"v7"' }],
    ['200 on stale If-None-Match', { product: 'kiorly-clinic', req: { product: 'kiorly-clinic' }, inm: '"v6"' }],
  ];
  it.each(cases)('behaves identically to the owner controller: %s', async (_n, args) => {
    const owner = await run(ControlPlaneController as never, args);
    const mine = await run(FlagSnapshotOwnerController as never, args);
    expect(mine).toEqual(owner);
  });
  it('the 304 branch sends no body and keeps ETag + Cache-Control', async () => {
    const r = await run(FlagSnapshotOwnerController as never, { product: 'kiorly-clinic', req: { product: 'kiorly-clinic' }, inm: '"v7"' });
    expect(r.status).toBe(304);
    expect(r.out).toBeUndefined();
    expect(r.headers).toEqual({ ETag: '"v7"', 'Cache-Control': 'no-cache' });
  });
});
