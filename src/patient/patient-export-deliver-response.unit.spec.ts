/**
 * Q-853 red-first spec: `PatientController.deliverExport` (`POST /me/export/deliver`, Q-749) carries `@HttpCode(200)` and must document a
 * TYPED 200 response DTO (the scrubbed owner-internal DSAR export payload + delivery metadata), not an undocumented/opaque body.
 * Synthetic values only; no DB, no network. The Swagger document is built from controller metadata only.
 */
import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { PatientController } from './patient.controller';
import { PatientService } from './patient.service';
import { AuthSessionService } from '../auth/auth-public';
import { checkAgainstSchema, type OpenApiDoc } from '../test-kit/openapi-contract';

async function deliverDocument(): Promise<{ doc: any; schema: any; response: any }> {
  const ref = await Test.createTestingModule({
    controllers: [PatientController],
    providers: [
      { provide: PatientService, useValue: {} },
      { provide: AuthSessionService, useValue: { list: async () => [] } },
    ],
  }).compile();
  const app = ref.createNestApplication({ logger: false });
  await app.init();
  try {
    const doc: any = SwaggerModule.createDocument(app, new DocumentBuilder().setTitle('q853').build());
    const entry = Object.entries<any>(doc.paths).find(([p]) => p.endsWith('/me/export/deliver'));
    if (!entry) throw new Error('deliver route missing from the document');
    const op = entry[1].post;
    return { doc, response: op?.responses?.['200'], schema: op?.responses?.['200']?.content?.['application/json']?.schema };
  } finally {
    await app.close();
  }
}

describe('Q-853 PatientController.deliverExport documents a typed 200 response body', () => {
  it('documents `POST /me/export/deliver` 200 as a typed object schema (never an undocumented body)', async () => {
    const { doc, schema } = await deliverDocument();
    expect(schema).toBeTruthy();
    const schemas = (doc.components?.schemas ?? {}) as Record<string, any>;
    const resolved = schema.$ref ? schemas[String(schema.$ref).split('/').pop()!] : schema;
    expect(resolved?.type).toBe('object');
    expect(Object.keys(resolved?.properties ?? {})).toEqual(
      expect.arrayContaining(['generatedAt', 'profile', 'dependants', 'consents', 'kiorlyLinks', 'legalCompletenessStatus', 'deliveryExpiresAt']),
    );
    // the delivery metadata and the generated timestamp are always present in a delivered body
    expect(resolved?.required ?? []).toEqual(expect.arrayContaining(['generatedAt', 'legalCompletenessStatus', 'deliveryExpiresAt']));
  });

  it('accepts a real-shaped delivered body under the documented schema (profile/dependants/consents/kiorlyLinks + delivery metadata)', async () => {
    const { doc, schema } = await deliverDocument();
    expect(schema).toBeTruthy();
    const delivered = {
      generatedAt: '2026-12-31T00:00:00.000Z',
      profile: { nameEn: 'Sami Alpha Beta', market: 'EG' },
      dependants: [{ id: 'dep-q749', nameEn: 'Lina' }],
      consents: [{ purpose: 'REMINDERS', granted: true }],
      kiorlyLinks: [{ id: 'lnk-1', clinicId: 'clinic-1', status: 'LINKED' }],
      legalCompletenessStatus: 'PENDING_PROFESSIONAL_VALIDATION',
      deliveryExpiresAt: '2026-12-31T00:15:00.000Z',
    };
    const errs: string[] = [];
    checkAgainstSchema(doc as OpenApiDoc, schema, delivered, '/me/export/deliver', errs);
    expect(errs).toEqual([]);
  });
});
