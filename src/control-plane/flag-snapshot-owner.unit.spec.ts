/**
 * Q-794 (REG-FC-SNAPSHOT-CONTAINER-DB, Option 1 item 1): the snapshot-only owner module. It serves `GET control/v1/flags/snapshot` for a registered product and
 * nothing else: no flag-write, gate, sweep, product, approvals, admin-options or actor-directory controller, no `FlagDefinitionSyncService`, no `AuthModule`
 * dependency, no write at start-up. Fakes only, synthetic keys, no database.
 */
import 'reflect-metadata';
import { signKiorlyRequest } from '@kiorly/contracts';
import { Global, INestApplication, Module } from '@nestjs/common';
import { MODULE_METADATA, PATH_METADATA, METHOD_METADATA } from '@nestjs/common/constants';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AllExceptionsFilter } from '../common/errors';
import { OutboxService } from '../outbox/outbox-public';
import { PrismaService } from '../prisma/prisma.service';
import { ActorDirectoryController } from './actor-directory.controller';
import { AdminOptionsController } from './admin-options.controller';
import { ApprovalsController } from './approvals.controller';
import { ControlPlaneController } from './control-plane.controller';
import { FlagDefinitionSyncService } from './flag-definition-sync.service';
import { FlagSnapshotOwnerController } from './flag-snapshot-owner.controller';
import { FlagSnapshotOwnerModule } from './flag-snapshot-owner.module';
import { FlagsService } from './flags.service';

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

/** The two global providers the entry mounts (kernel database handle, outbox); nothing else is outside the module. */
function outsideDeps(prisma: unknown, outbox: unknown) {
  @Global() @Module({ providers: [{ provide: PrismaService, useValue: prisma }, { provide: OutboxService, useValue: outbox }], exports: [PrismaService, OutboxService] })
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
  const mod = await Test.createTestingModule({ imports: [outsideDeps({}, { register: () => undefined }), FlagSnapshotOwnerModule] })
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
  it('does not need AuthModule: it boots with only the database handle and the outbox as outside dependencies', async () => {
    const { prisma, calls } = recordingPrisma();
    const outbox = { register: () => undefined, enqueue: async () => { calls.push('outbox.enqueue'); } } as unknown as OutboxService;
    const mod = await Test.createTestingModule({ imports: [outsideDeps(prisma, outbox), FlagSnapshotOwnerModule] }).compile();
    await mod.init();
    expect(calls).toEqual([]); // zero writes (and zero reads) at start-up
    await mod.close();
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
