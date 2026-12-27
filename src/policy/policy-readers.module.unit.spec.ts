import { Global, INestApplication, Injectable, Module } from '@nestjs/common';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { PrismaService } from '../prisma/prisma.service';
import { PolicyModule } from './policy.module';
import { PolicyReadersModule } from './policy-readers.module';
import { PolicyService } from './policy.service';
import * as pub from './policy-public';

@Injectable()
class FakePrisma { policySetting = { findMany: async () => [] }; }

// Stand-in for the global PrismaModule: same token, no database.
@Global()
@Module({ providers: [{ provide: PrismaService, useClass: FakePrisma }], exports: [PrismaService] })
class FakePrismaModule {}

async function boot(mod: unknown): Promise<INestApplication> {
  const ref = await Test.createTestingModule({ imports: [FakePrismaModule, mod as never] }).compile();
  const app = ref.createNestApplication({ logger: false });
  await app.init();
  return app;
}

describe('PolicyReadersModule (readers without the admin routes, P12-04)', () => {
  it('declares no controller, provides and exports the PolicyService, and is exported from the public barrel', () => {
    expect(Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, PolicyReadersModule)).toBeUndefined();
    expect(Reflect.getMetadata(MODULE_METADATA.PROVIDERS, PolicyReadersModule)).toEqual([PolicyService]);
    expect(Reflect.getMetadata(MODULE_METADATA.EXPORTS, PolicyReadersModule)).toEqual([PolicyService]);
    expect(pub.PolicyReadersModule).toBe(PolicyReadersModule);
  });

  it('existing behaviour unchanged: PolicyModule still declares the admin controller and exports the service', () => {
    const controllers = Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, PolicyModule) as unknown[];
    expect(controllers).toHaveLength(1);
    expect((controllers[0] as { name: string }).name).toBe('PolicyController');
    expect(Reflect.getMetadata(MODULE_METADATA.EXPORTS, PolicyModule)).toEqual([PolicyService]);
    expect(pub.PolicyModule).toBe(PolicyModule);
  });

  it('readers-only: the PolicyService resolves and /admin/policy is not mounted (404 for GET, PUT, DELETE)', async () => {
    const app = await boot(PolicyReadersModule);
    try {
      expect(app.get(PolicyService)).toBeInstanceOf(PolicyService);
      const http = app.getHttpServer();
      expect((await request(http).get('/admin/policy')).status).toBe(404);
      expect((await request(http).put('/admin/policy/pay.deposit_default').send({})).status).toBe(404);
      expect((await request(http).delete('/admin/policy/pay.deposit_default')).status).toBe(404);
    } finally { await app.close(); }
  });

  it('full module: the same three operations are mounted (not 404; the ops guard answers instead)', async () => {
    const app = await boot(PolicyModule);
    try {
      const http = app.getHttpServer();
      for (const r of [request(http).get('/admin/policy'), request(http).put('/admin/policy/pay.deposit_default').send({}), request(http).delete('/admin/policy/pay.deposit_default')]) {
        expect((await r).status).not.toBe(404);
      }
    } finally { await app.close(); }
  });
});
