import 'reflect-metadata';
import { MODULE_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AuditChainAdminModule } from './audit-chain-admin.module';
import { CommsAuditAdminController, LegalSealVerifyAdminController } from './audit-chain-admin.controller';
import { AuditIntegrityController, InternalDashboardsService, OpsModule } from '../../ops/ops-chain-admin-public';
import { CommsAdminService, CommsModule, CommsService } from '../../comms/comms-public';
import { CommsAdminController } from '../../comms/comms-admin.controller';
import { AuditIntegrityService } from '../../ops/audit-integrity.service';
import { InternalDashboardsController } from '../../ops/internal-dashboards.controller';
import { CommsController } from '../../comms/comms.controller';
import { CommsAuditChain } from '../../comms/comms-audit';
import { ROLES_KEY, STEP_UP_KEY } from '../../common/auth';
import * as pub from '../audit-outbox-public';

const meta = (key: string, target: unknown) => Reflect.getMetadata(key, target as object);
const routesOf = (cls: { prototype: object }) => Object.getOwnPropertyNames(cls.prototype).filter((n) => n !== 'constructor').map((n) => {
  const h = (cls.prototype as unknown as Record<string, object>)[n];
  return `${RequestMethod[meta(METHOD_METADATA, h)]} ${meta(PATH_METADATA, h) || '/'} ${n}`;
});

/**
 * P12-30-B: the five chain routes are lifted into the owner-only `AuditChainAdminModule`:
 *  - the whole `AuditIntegrityController` (2 routes) leaves OpsModule's controller list;
 *  - the two comms audit routes leave CommsAdminController into `CommsAuditAdminController` (same paths, roles, generic OBJ responses, operationIds kept);
 *  - `admin/internal/legal/seal-verify` leaves InternalDashboardsController into `LegalSealVerifyAdminController` (same super-admin roles + step-up, operationId kept).
 * The old controllers keep every other route. Nothing else in OpsModule / CommsModule changes. Q-715 slice 3 adds one additive GET to the same AuditIntegrityController (admin/audit-integrity/age-alert, same ops_admin + super_admin roles).
 */
describe('P12-30-B AuditChainAdminModule: owner-only admin slice for the four chain routes + legal/seal-verify', () => {
  it('the module imports OpsModule + CommsModule for the existing services and declares exactly the three chain controllers; provides nothing of its own', () => {
    expect(AuditChainAdminModule.name).toBe('AuditChainAdminModule');
    expect(meta(MODULE_METADATA.IMPORTS, AuditChainAdminModule)).toEqual([OpsModule, CommsModule]);
    expect(meta(MODULE_METADATA.CONTROLLERS, AuditChainAdminModule)).toEqual([AuditIntegrityController, CommsAuditAdminController, LegalSealVerifyAdminController]);
    expect(meta(MODULE_METADATA.PROVIDERS, AuditChainAdminModule)).toBeUndefined();
    expect(meta(MODULE_METADATA.EXPORTS, AuditChainAdminModule)).toBeUndefined();
  });

  it('the chain handlers are REMOVED from the producer-side modules and keep their other routes: OpsModule no longer declares AuditIntegrityController; InternalDashboardsService stays exported for the slice', () => {
    const opsControllers = meta(MODULE_METADATA.CONTROLLERS, OpsModule) as unknown[];
    expect(opsControllers).not.toContain(AuditIntegrityController);
    expect(opsControllers).toContain(InternalDashboardsController);
    const opsExports = meta(MODULE_METADATA.EXPORTS, OpsModule) as unknown[];
    expect(opsExports).toEqual(expect.arrayContaining([AuditIntegrityService, InternalDashboardsService]));
    expect(meta(MODULE_METADATA.CONTROLLERS, CommsModule)).toEqual([CommsController, CommsAdminController]);
    expect(meta(MODULE_METADATA.EXPORTS, CommsModule)).toEqual([CommsService, CommsAdminService]);
  });

  it('the two moved methods are gone from the old controllers, which keep their own routes', () => {
    expect((CommsAdminController.prototype as unknown as Record<string, unknown>).verifyAudit).toBeUndefined();
    expect((CommsAdminController.prototype as unknown as Record<string, unknown>).sealAudit).toBeUndefined();
    expect(typeof (CommsAdminController.prototype as unknown as Record<string, unknown>).templates).toBe('function');
    expect(typeof (CommsAdminController.prototype as unknown as Record<string, unknown>).decide).toBe('function');
    expect(typeof (CommsAdminController.prototype as unknown as Record<string, unknown>).parity).toBe('function');
    expect((InternalDashboardsController.prototype as unknown as Record<string, unknown>).sealVerify).toBeUndefined();
    expect(typeof (InternalDashboardsController.prototype as unknown as Record<string, unknown>).dashboard).toBe('function');
    expect(typeof (InternalDashboardsController.prototype as unknown as Record<string, unknown>).me).toBe('function');
  });

  it('same paths and HTTP methods on the owner slice', () => {
    expect(meta(PATH_METADATA, AuditIntegrityController)).toBe('admin/audit-integrity');
    // Q-715 slice 3 adds one read-only route to the owner-only slice: GET admin/audit-integrity/age-alert (whole-chain audit age alert).
    expect(routesOf(AuditIntegrityController)).toEqual(['POST seal seal', 'GET verify verify', 'GET age-alert ageAlert']);
    expect(meta(PATH_METADATA, CommsAuditAdminController)).toBe('admin/comms');
    expect(routesOf(CommsAuditAdminController)).toEqual(['GET audit/verify verifyAudit', 'POST audit/seal sealAudit']);
    expect(meta(PATH_METADATA, LegalSealVerifyAdminController)).toBe('admin/internal');
    expect(routesOf(LegalSealVerifyAdminController)).toEqual(['POST legal/seal-verify sealVerify']);
  });

  it('same auth metadata: audit-integrity seal super_admin, verify ops_admin+super_admin; comms audit seal super_admin, verify ops_admin+super_admin', () => {
    expect(Reflect.getMetadata(ROLES_KEY, AuditIntegrityController.prototype.seal)).toEqual(['super_admin']);
    expect(Reflect.getMetadata(ROLES_KEY, AuditIntegrityController.prototype.verify)).toEqual(['ops_admin', 'super_admin']);
    expect(Reflect.getMetadata(ROLES_KEY, CommsAuditAdminController.prototype.sealAudit)).toEqual(['super_admin']);
    expect(Reflect.getMetadata(ROLES_KEY, CommsAuditAdminController.prototype.verifyAudit)).toEqual(['ops_admin', 'super_admin']);
  });

  it('legal seal-verify keeps the super-admin roles + step-up (unchanged gate)', () => {
    const roles = Reflect.getMetadata(ROLES_KEY, LegalSealVerifyAdminController.prototype.sealVerify);
    expect(roles).toEqual(expect.arrayContaining(['super_admin', 'platform_owner', 'marketplace_super_admin', 'business_super_admin']));
    expect(Reflect.getMetadata(STEP_UP_KEY, LegalSealVerifyAdminController.prototype.sealVerify)).toBe(true);
    expect(Reflect.getMetadata(ROLES_KEY, AuditIntegrityController.prototype.verify)).not.toEqual(expect.arrayContaining(['platform_owner']));
  });

  it('controller behaviour: comms audit routes delegate to the same CommsAuditChain (verify() / seal(user.sub)); legal delegates to InternalDashboardsService.sealVerify(user)', async () => {
    const chain = {
      verify: jest.fn(async () => ({ ok: true, chain: 'comms' })),
      seal: jest.fn(async () => ({ sealed: true, chain: 'comms', seq: 2 })),
    };
    const svc = { auditChain: chain as unknown as CommsAuditChain } as unknown as CommsAdminService;
    const comms = new CommsAuditAdminController(svc);
    await expect(comms.verifyAudit()).resolves.toEqual({ ok: true, chain: 'comms' });
    expect(chain.verify).toHaveBeenCalledWith();
    await expect(comms.sealAudit({ sub: 'sa1' } as never)).resolves.toEqual({ sealed: true, chain: 'comms', seq: 2 });
    expect(chain.seal).toHaveBeenCalledWith('sa1');

    const dash = { sealVerify: jest.fn(async () => ({ ok: true, chain: 'kiorly' })) } as unknown as InternalDashboardsService;
    const legal = new LegalSealVerifyAdminController(dash);
    await expect(legal.sealVerify({ sub: 'sa2' } as never)).resolves.toEqual({ ok: true, chain: 'kiorly' });
    expect(dash.sealVerify).toHaveBeenCalledWith({ sub: 'sa2' });
  });

  it('OpenAPI parity: the slice document lists the same five chain operations plus the Q-715 slice 3 age-alert read (operationIds kept) and the audit-integrity DTO shape stays a superset', async () => {
    const stubs = [
      { provide: AuditIntegrityService, useValue: {} },
      { provide: CommsAdminService, useValue: {} },
      { provide: InternalDashboardsService, useValue: {} },
    ];
    const ref = await Test.createTestingModule({ controllers: meta(MODULE_METADATA.CONTROLLERS, AuditChainAdminModule) as never[], providers: stubs }).compile();
    const app = ref.createNestApplication({ logger: false });
    await app.init();
    try {
      const doc = SwaggerModule.createDocument(app, new DocumentBuilder().setTitle('t').build());
      const ops = Object.entries(doc.paths).flatMap(([p, v]) => Object.entries(v as Record<string, { operationId: string }>).map(([m, o]) => `${m} ${p} ${o.operationId}`)).sort();
      expect(ops).toEqual([
        'get /admin/audit-integrity/verify AuditIntegrityController_verify',
        'get /admin/audit-integrity/age-alert AuditIntegrityController_ageAlert',
        'get /admin/comms/audit/verify CommsAdminController_verifyAudit',
        'post /admin/audit-integrity/seal AuditIntegrityController_seal',
        'post /admin/comms/audit/seal CommsAdminController_sealAudit',
        'post /admin/internal/legal/seal-verify InternalDashboardsController_sealVerify',
      ].sort());
      const resolve = (s: any): any => (s && s.$ref ? (doc.components?.schemas as Record<string, any>)[String(s.$ref).split('/').pop()!] : s);
      const schemaOf = (path: string, method: string) => resolve((doc.paths[path] as Record<string, { responses: Record<string, { content?: Record<string, { schema?: unknown }> }> }>)[method]
        .responses['200'].content!['application/json'].schema).properties as Record<string, unknown>;
      expect(Object.keys(schemaOf('/admin/audit-integrity/verify', 'get'))).toEqual(expect.arrayContaining(['ok', 'checkpoints', 'sealedRows', 'unsealedRows', 'failures', 'lastSealedAt', 'verifiedAt', 'chain', 'pendingDrain', 'pendingDrainState']));
      expect(Object.keys(schemaOf('/admin/audit-integrity/seal', 'post'))).toEqual(expect.arrayContaining(['sealed', 'seq', 'rows', 'chain', 'reason', 'pendingDrain', 'unavailableProducers']));
      expect(Object.keys(schemaOf('/admin/audit-integrity/age-alert', 'get'))).toEqual(expect.arrayContaining(['scope', 'chain', 'level', 'oldestAgeMs', 'reasons', 'thresholds', 'drain', 'unavailableProducers', 'checkedAt']));
      // the comms and legal responses stay the generic object schema (today's OBJ), never a narrowed one
      for (const [p, m] of [['/admin/comms/audit/verify', 'get'], ['/admin/comms/audit/seal', 'post'], ['/admin/internal/legal/seal-verify', 'post']] as const) {
        const s = resolve((doc.paths[p] as Record<string, { responses: Record<string, { content?: Record<string, { schema?: unknown }> }> }>)[m].responses['200'].content!['application/json'].schema);
        expect({ type: s.type, additionalProperties: s.additionalProperties }).toEqual({ type: 'object', additionalProperties: true });
      }
    } finally { await app.close(); }
  });

  it('the public @kiorly/platform/audit-outbox façade exports the slice + the drain port pieces', () => {
    expect(pub.AuditChainAdminModule).toBe(AuditChainAdminModule);
    expect(pub.CommsAuditAdminController).toBe(CommsAuditAdminController);
    expect(pub.LegalSealVerifyAdminController).toBe(LegalSealVerifyAdminController);
    expect(typeof pub.AuditDrainPortModule).toBe('function');
    expect(typeof pub.AuditDrainPortHandlers).toBe('function');
    expect(typeof pub.remoteAuditDrainProducer).toBe('function');
  });
});
