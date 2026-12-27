import 'reflect-metadata';
import { MODULE_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { ProvidersController } from './providers.controller';
import { ProvidersModule } from './providers.module';
import { ProvidersAdminModule } from './providers-admin.module';
import { ProvidersService } from './providers.service';
import { PrismaAuditSink, PrismaIdempotency, PrismaOtpStore, PrismaReplay } from './providers.stores';
import * as pub from './providers-public';

const meta = (key: string, target: unknown) => Reflect.getMetadata(key, target as object);

/** The 5 routes of the controller before the split, as `method path operationId` (measured on backend-components 0.64.0). */
const PROVIDER_OPERATIONS = [
  'get /admin/provider-adapters ProvidersController_overview',
  'post /admin/provider-adapters/{family}/health ProvidersController_health',
  'post /admin/provider-adapters/{family}/test ProvidersController_test',
  'post /admin/provider-adapters/{family}/flip ProvidersController_flip',
  'post /admin/provider-adapters/webhooks/{family}/{adapter} ProvidersController_webhook',
];

describe('ProvidersAdminModule (controller-only split of ProvidersModule, P12-31)', () => {
  it('ProvidersAdminModule imports ProvidersModule, declares the ProvidersController and provides nothing', () => {
    expect(meta(MODULE_METADATA.IMPORTS, ProvidersAdminModule)).toEqual([ProvidersModule]);
    expect(meta(MODULE_METADATA.CONTROLLERS, ProvidersAdminModule)).toEqual([ProvidersController]);
    expect(meta(MODULE_METADATA.PROVIDERS, ProvidersAdminModule)).toBeUndefined();
    expect(meta(MODULE_METADATA.EXPORTS, ProvidersAdminModule)).toBeUndefined();
  });

  it('ProvidersModule keeps its runtime providers and exports exactly and declares NO controller', () => {
    expect(meta(MODULE_METADATA.CONTROLLERS, ProvidersModule)).toBeUndefined();
    expect(meta(MODULE_METADATA.PROVIDERS, ProvidersModule)).toEqual([ProvidersService, PrismaAuditSink, PrismaIdempotency, PrismaReplay, PrismaOtpStore]);
    expect(meta(MODULE_METADATA.EXPORTS, ProvidersModule)).toEqual([ProvidersService]);
    expect(meta(MODULE_METADATA.IMPORTS, ProvidersModule)).toBeUndefined();
  });

  it('the controller keeps its class name and the five method names, paths and HTTP methods', () => {
    expect(ProvidersController.name).toBe('ProvidersController');
    expect(meta(PATH_METADATA, ProvidersController)).toBe('admin/provider-adapters');
    const routes = Object.getOwnPropertyNames(ProvidersController.prototype).filter((n) => n !== 'constructor').map((n) => {
      const h = (ProvidersController.prototype as unknown as Record<string, object>)[n];
      return `${RequestMethod[meta(METHOD_METADATA, h)]} ${meta(PATH_METADATA, h) || '/'} ${n}`;
    });
    expect(routes).toEqual(['GET / overview', 'POST :family/health health', 'POST :family/test test', 'POST :family/flip flip', 'POST webhooks/:family/:adapter webhook']);
  });

  it('the public barrel exports both modules and the existing exports are unchanged', () => {
    expect(pub.ProvidersAdminModule).toBe(ProvidersAdminModule);
    expect(pub.ProvidersModule).toBe(ProvidersModule);
    expect(pub.ProvidersService).toBe(ProvidersService);
  });

  it('OpenAPI parity: the document built from ProvidersAdminModule lists the same 5 operations and operationIds as before the split', async () => {
    // the controller graph of ProvidersAdminModule with ProvidersService stubbed (the real module needs Prisma for its stores)
    const ref = await Test.createTestingModule({ controllers: meta(MODULE_METADATA.CONTROLLERS, ProvidersAdminModule), providers: [{ provide: ProvidersService, useValue: {} }] }).compile();
    const app = ref.createNestApplication({ logger: false });
    await app.init();
    try {
      const doc = SwaggerModule.createDocument(app, new DocumentBuilder().setTitle('t').build());
      const ops = Object.entries(doc.paths).flatMap(([p, v]) => Object.entries(v as Record<string, { operationId: string }>).map(([m, o]) => `${m} ${p} ${o.operationId}`));
      expect(ops).toEqual(PROVIDER_OPERATIONS);
    } finally { await app.close(); }
  });
});
