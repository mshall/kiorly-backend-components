import 'reflect-metadata';
import { MODULE_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { IS_PUBLIC, ROLES_KEY } from '../common/auth';
import { CommsModule } from '../comms/comms-public';
import { WebhooksController } from './webhooks.controller';
import { WebhooksModule } from './webhooks.module';
import { WebhooksInboxAdminController } from './webhooks-inbox-admin.controller';
import { WebhooksInboxAdminModule } from './webhooks-inbox-admin.module';
import { WebhooksService } from './webhooks.service';

const meta = (key: string, target: unknown) => Reflect.getMetadata(key, target as object);
const routesOf = (c: { prototype: object }) => Object.getOwnPropertyNames(c.prototype).filter((n) => n !== 'constructor').map((n) => {
  const h = (c.prototype as Record<string, object>)[n];
  return `${RequestMethod[meta(METHOD_METADATA, h)]} ${meta(PATH_METADATA, h)} ${n}`;
});

/** The 7 routes of WebhooksController before the split, as `method path operationId` (measured on backend-components 0.64.0). */
const PUBLIC_RECEIVERS = ['kiorly', 'pharmacy', 'lab', 'radiology', 'dental'].map((n) => `post /webhooks/${n} WebhooksController_${n}`);
const INBOX_OPERATIONS = ['get /webhooks/inbox WebhooksController_inbox', 'post /webhooks/inbox/replay WebhooksController_replay'];

describe('WebhooksInboxAdminModule (controller-only split of WebhooksModule, P12-31)', () => {
  it('WebhooksInboxAdminModule imports WebhooksModule, declares only the inbox controller and provides nothing', () => {
    expect(meta(MODULE_METADATA.IMPORTS, WebhooksInboxAdminModule)).toEqual([WebhooksModule]);
    expect(meta(MODULE_METADATA.CONTROLLERS, WebhooksInboxAdminModule)).toEqual([WebhooksInboxAdminController]);
    expect(meta(MODULE_METADATA.PROVIDERS, WebhooksInboxAdminModule)).toBeUndefined();
    expect(meta(MODULE_METADATA.EXPORTS, WebhooksInboxAdminModule)).toBeUndefined();
  });

  it('WebhooksModule keeps the five public receivers, its CommsModule import and WebhooksService; it exports the service so the one instance serves the inbox routes', () => {
    expect(meta(MODULE_METADATA.IMPORTS, WebhooksModule)).toEqual([CommsModule]);
    expect(meta(MODULE_METADATA.CONTROLLERS, WebhooksModule)).toEqual([WebhooksController]);
    expect(meta(MODULE_METADATA.PROVIDERS, WebhooksModule)).toEqual([WebhooksService]);
    expect(meta(MODULE_METADATA.EXPORTS, WebhooksModule)).toEqual([WebhooksService]);
  });

  it('WebhooksController keeps exactly the five public POST receivers and no inbox route; the inbox controller has exactly the two admin routes', () => {
    expect(WebhooksController.name).toBe('WebhooksController');
    expect(routesOf(WebhooksController)).toEqual(['POST kiorly kiorly', 'POST pharmacy pharmacy', 'POST lab lab', 'POST radiology radiology', 'POST dental dental']);
    expect(meta(PATH_METADATA, WebhooksController)).toBe('webhooks');
    expect(meta(PATH_METADATA, WebhooksInboxAdminController)).toBe('webhooks');
    expect(routesOf(WebhooksInboxAdminController)).toEqual(['GET inbox inbox', 'POST inbox/replay replay']);
  });

  it('the inbox routes keep their role guards (ops_admin or super_admin to read, super_admin only to replay) and are not public', () => {
    const p = WebhooksInboxAdminController.prototype as unknown as Record<string, object>;
    expect(Reflect.getMetadata(ROLES_KEY, p.inbox)).toEqual(['ops_admin', 'super_admin']);
    expect(Reflect.getMetadata(ROLES_KEY, p.replay)).toEqual(['super_admin']);
    for (const h of [p.inbox, p.replay]) expect(Reflect.getMetadata(IS_PUBLIC, h)).toBeFalsy();
    const w = WebhooksController.prototype as unknown as Record<string, object>;
    for (const n of ['kiorly', 'pharmacy', 'lab', 'radiology', 'dental']) { expect(Reflect.getMetadata(ROLES_KEY, w[n])).toBeUndefined(); expect(Reflect.getMetadata(IS_PUBLIC, w[n])).toBe(true); }
  });

  it('OpenAPI parity: the two controllers together list the same 7 operations and operationIds as the single controller before the split', async () => {
    const ref = await Test.createTestingModule({ controllers: [WebhooksController, WebhooksInboxAdminController], providers: [{ provide: WebhooksService, useValue: {} }] }).compile();
    const app = ref.createNestApplication({ logger: false });
    await app.init();
    try {
      const doc = SwaggerModule.createDocument(app, new DocumentBuilder().setTitle('t').build());
      const ops = Object.entries(doc.paths).flatMap(([p, v]) => Object.entries(v as Record<string, { operationId: string }>).map(([m, o]) => `${m} ${p} ${o.operationId}`));
      expect(ops).toEqual([...PUBLIC_RECEIVERS, ...INBOX_OPERATIONS]);
    } finally { await app.close(); }
  });
});
