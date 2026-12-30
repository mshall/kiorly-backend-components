/**
 * Q-794 slice 2 (BC part): the composition the Marketplace `main-control-plane` entry will mount, proven from this repo so the entry PR (which needs a pin to a BC
 * build that contains the module) starts from a known-good shape. The root below is exactly the design's import list:
 * `PrismaModule` (the REAL one, only its `PrismaService` replaced by a recording stand-in), `FlagSnapshotOwnerModule` (which brings the REAL `OutboxModule`) and
 * `HealthModule`. It imports none of `ControlPlaneModule`, `SnapshotFlagsModule`, `AuthModule`, `AppModule`. Fakes only, synthetic key, no database.
 *
 * Closes the BC half of the slice 1 gap U-2 (stand-in `PrismaModule`): the real `PrismaModule` providers (`DataClients`, `ZoneReads`) are mounted here.
 * Still UNVERIFIED (not claimed): a boot against a real Postgres, and the Marketplace entry itself.
 */
import 'reflect-metadata';
import { signKiorlyRequest } from '@kiorly/contracts';
import { INestApplication, Module } from '@nestjs/common';
import { MODULE_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ModulesContainer } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AllExceptionsFilter } from '../common/errors';
import { HealthModule } from '../health/health.module';
import { PrismaModule } from '../prisma/prisma.module';
import { PrismaService } from '../prisma/prisma.service';
import { OutboxService } from '../outbox/outbox-public';
import { FlagDefinitionSyncService } from './flag-definition-sync.service';
import { FlagSnapshotOwnerModule } from './flag-snapshot-owner.module';
import { FlagsService } from './flags.service';
import { ControlPlaneModule } from './control-plane.module';
import { SnapshotFlagsModule } from './snapshot-flags.module';

const KEY = 'pk_synthetic_clinic';
const SECRET = 'synthetic-secret-not-real';
const SNAP = '/api/v1/control/v1/flags/snapshot';
const BODY = { product: 'kiorly-clinic', version: 7, generatedAt: '2026-12-31T00:00:00.000Z', flags: [{ key: 'clinic.direct_site_api_v1', launchLocked: true, gateSatisfied: false }], signature: 'sig' };

/** The shape the entry mounts (design 3.2 `control-plane-root.ts`). */
@Module({ imports: [PrismaModule, FlagSnapshotOwnerModule, HealthModule] })
class ControlPlaneEntryRoot {}

const signed = (o: { key?: string } = {}) => {
  const s = signKiorlyRequest({ clientKey: o.key ?? KEY, clientSecret: SECRET, method: 'GET', path: SNAP });
  const h: Record<string, string> = { ...s.headers, 'X-Kiorly-Product-Key': o.key ?? KEY };
  delete h['X-Kiorly-Client-Key'];
  return h;
};

function recordingPrisma() {
  const calls: string[] = [];
  const fn = (name: string) => async () => { calls.push(name); return [{ '?column?': 1 }]; };
  const prisma = new Proxy({}, { get: (_t, name: string) => (name.startsWith('$') ? fn(name) : new Proxy({}, { get: (_m, op: string) => fn(`${name}.${op}`) })) }) as unknown as PrismaService;
  return { prisma, calls };
}

const flagsFake = (): Partial<FlagsService> => ({
  productSecret: async (k: string) => (k === KEY ? { product: 'kiorly-clinic', secret: SECRET } : null),
  snapshot: (async (p: string) => ({ etag: '"v7"', body: { ...BODY, product: p } })) as never,
});

describe('control-plane entry composition (Q-794 slice 2, BC side)', () => {
  const saved = { jobs: process.env.JOBS_ENABLED, migrate: process.env.PRISMA_MIGRATE_ON_BOOT };
  beforeAll(() => { process.env.JOBS_ENABLED = 'false'; process.env.PRISMA_MIGRATE_ON_BOOT = 'false'; });
  afterAll(() => {
    if (saved.jobs === undefined) delete process.env.JOBS_ENABLED; else process.env.JOBS_ENABLED = saved.jobs;
    if (saved.migrate === undefined) delete process.env.PRISMA_MIGRATE_ON_BOOT; else process.env.PRISMA_MIGRATE_ON_BOOT = saved.migrate;
  });

  let a: INestApplication;
  let calls: string[];
  const boot = async (withFlagsFake = true) => {
    const rec = recordingPrisma();
    calls = rec.calls;
    let b = Test.createTestingModule({ imports: [ControlPlaneEntryRoot] }).overrideProvider(PrismaService).useValue(rec.prisma);
    if (withFlagsFake) b = b.overrideProvider(FlagsService).useValue(flagsFake());
    const mod = await b.compile();
    a = mod.createNestApplication({ rawBody: true });
    a.setGlobalPrefix('api/v1');
    a.useGlobalFilters(new AllExceptionsFilter());
    await a.init();
    return mod;
  };
  afterEach(async () => { await a?.close(); });

  it('the root imports exactly the three modules and none of the console, snapshot-consumer or auth roots', () => {
    const imports: unknown[] = Reflect.getMetadata(MODULE_METADATA.IMPORTS, ControlPlaneEntryRoot);
    expect(imports).toEqual([PrismaModule, FlagSnapshotOwnerModule, HealthModule]);
    expect(imports).not.toContain(ControlPlaneModule);
    expect(imports).not.toContain(SnapshotFlagsModule);
  });

  it('boots with the REAL PrismaModule and OutboxModule: no FlagDefinitionSyncService, zero database calls and no timer at start-up', async () => {
    const mod = await boot();
    expect(mod.get(OutboxService, { strict: false })).toBeInstanceOf(OutboxService);
    expect(() => mod.get(FlagDefinitionSyncService, { strict: false })).toThrow();
    expect(calls).toEqual([]);
  });

  it('route inventory (negative authz): exactly the snapshot route plus health live/ready/providers, nothing else', async () => {
    const mod = await boot();
    const routes: string[] = [];
    for (const m of mod.get(ModulesContainer).values()) {
      for (const w of m.controllers.values()) {
        const proto = (w.metatype as { prototype: Record<string, unknown> }).prototype;
        const base = Reflect.getMetadata(PATH_METADATA, w.metatype as object) as string;
        for (const n of Object.getOwnPropertyNames(proto)) {
          const h = proto[n] as object;
          if (n === 'constructor' || typeof h !== 'function' || Reflect.getMetadata(PATH_METADATA, h) === undefined) continue;
          const verb = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'][Reflect.getMetadata(METHOD_METADATA, h) as number] ?? '?';
          routes.push(`${verb} ${`/${base ?? ''}/${Reflect.getMetadata(PATH_METADATA, h)}`.replace(/\/+/g, '/')}`);
        }
      }
    }
    expect(routes.sort()).toEqual(['GET /control/v1/flags/snapshot', 'GET /health/live', 'GET /health/providers', 'GET /health/ready'].sort());
    for (const [m, p] of [['post', '/api/v1/control/v1/flags/x'], ['put', '/api/v1/admin/flags/x/values'], ['get', '/api/v1/admin/flags'], ['get', '/api/v1/control/v1/products']] as const) {
      const r = await (request(a.getHttpServer()) as unknown as Record<string, (u: string) => request.Test>)[m](p);
      expect(r.status).toBe(404);
    }
  });

  it('serves the snapshot to a valid synthetic key and refuses unsigned, unknown and other-product callers', async () => {
    await boot();
    const ok = await request(a.getHttpServer()).get(`${SNAP}?product=kiorly-clinic`).set(signed());
    expect(ok.status).toBe(200);
    expect(ok.body.flags[0]).toMatchObject({ key: 'clinic.direct_site_api_v1', launchLocked: true, gateSatisfied: false });
    expect((await request(a.getHttpServer()).get(`${SNAP}?product=kiorly-clinic`)).status).toBe(401);
    expect((await request(a.getHttpServer()).get(`${SNAP}?product=kiorly-clinic`).set(signed({ key: 'pk_unknown' }))).status).toBe(401);
    expect((await request(a.getHttpServer()).get(`${SNAP}?product=kiorly-pharmacy`).set(signed())).status).toBe(403);
  });

  it('health answers without auth: live 200, ready 200 through the kernel handle (no flag-definition status)', async () => {
    await boot();
    expect((await request(a.getHttpServer()).get('/api/v1/health/live')).body).toEqual({ status: 'ok' });
    const r = await request(a.getHttpServer()).get('/api/v1/health/ready');
    expect(r.status).toBe(200);
    expect(calls).toContain('$queryRaw');
  });

  it('with the real FlagsService (not faked) the unsigned route is still 401 and no database call is made before authentication', async () => {
    await boot(false);
    const r = await request(a.getHttpServer()).get(`${SNAP}?product=kiorly-clinic`);
    expect(r.status).toBe(401);
    expect(calls).toEqual([]);
  });
});
