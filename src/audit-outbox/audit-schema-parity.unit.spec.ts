import { AUDIT_ACTOR_ROW_COLUMNS, AUDIT_ROW_COLUMNS } from './audit-event.contract';
import { auditLogColumnsFromSchema, checkAuditSchemaParity } from './audit-schema-parity';

// Shape of the Clinic AuditLog model (Clinic apps/api/prisma/schema.prisma, read 27 Dec 2026), reproduced as a fixture.
const CLINIC = `
model Tenant { id String @id }
model AuditLog {
  id         String   @id @default(cuid())
  tenantId   String
  tenant     Tenant   @relation(fields: [tenantId], references: [id], onDelete: Cascade)
  actorId    String?
  actor      User?    @relation("AuditLogActor", fields: [actorId], references: [id], onDelete: SetNull)
  clinicId   String?
  clinic     Clinic?  @relation(fields: [clinicId], references: [id], onDelete: SetNull)
  action     String
  resource   String
  resourceId String?
  patientId  String?
  patientMrn String?
  metadata   Json?
  createdAt  DateTime @default(now())

  @@index([tenantId, createdAt])
  @@index([tenantId, patientMrn, createdAt])
}
model Other { x String }
`;

describe('audit schema parity (T1, consumer side)', () => {
  it('the Clinic-shaped model equals the contract: relations and @@ attributes are not columns', () => {
    const r = checkAuditSchemaParity(CLINIC);
    expect(r).toMatchObject({ ok: true, extraInSchema: [], missingInSchema: [] });
    expect(new Set(r.columns)).toEqual(new Set(AUDIT_ROW_COLUMNS));
  });
  it('a column added to the model and not to the contract fails, naming it', () => {
    const r = checkAuditSchemaParity(CLINIC.replace('  metadata   Json?', '  metadata   Json?\n  ipAddress  String?'));
    expect(r.ok).toBe(false);
    expect(r.extraInSchema).toEqual(['ipAddress']);
  });
  it('a contract column missing or renamed in the model fails, naming it', () => {
    const r = checkAuditSchemaParity(CLINIC.replace('  patientMrn String?\n', ''));
    expect(r.ok).toBe(false);
    expect(r.missingInSchema).toEqual(['patientMrn']);
    const renamed = checkAuditSchemaParity(CLINIC.replace('resourceId String?', 'targetId   String?'));
    expect(renamed.extraInSchema).toEqual(['targetId']);
    expect(renamed.missingInSchema).toEqual(['resourceId']);
  });
  it('an actor-shaped model does not pass the DEFAULT (tenant) profile, and passes the actor profile (W833)', () => {
    const actorShaped = 'model AuditLog {\n  id String @id\n  actor String\n  action String\n  resource String\n  resourceId String?\n  metadata Json?\n  createdAt DateTime @default(now())\n  @@index([createdAt])\n}';
    const r = checkAuditSchemaParity(actorShaped);
    expect(r.ok).toBe(false);
    expect(r.extraInSchema).toEqual(['actor']);
    expect(r.missingInSchema).toEqual(expect.arrayContaining(['tenantId', 'actorId', 'clinicId', 'patientId', 'patientMrn']));
    expect(r.profile).toBe('tenant');
    expect(checkAuditSchemaParity(actorShaped, 'AuditLog', 'actor')).toMatchObject({ ok: true, profile: 'actor', extraInSchema: [], missingInSchema: [] });
    expect(new Set(checkAuditSchemaParity(actorShaped, 'AuditLog', 'actor').columns)).toEqual(new Set(AUDIT_ACTOR_ROW_COLUMNS));
  });
  it('actor profile: the Clinic model fails it, and a drifted actor model names the column', () => {
    const c = checkAuditSchemaParity(CLINIC, 'AuditLog', 'actor');
    expect(c.ok).toBe(false); expect(c.extraInSchema).toEqual(expect.arrayContaining(['tenantId', 'actorId', 'clinicId', 'patientId', 'patientMrn']));
    const actorShaped = 'model AuditLog {\n  id String @id\n  actor String\n  action String\n  resource String\n  resourceId String?\n  metadata Json?\n  createdAt DateTime @default(now())\n  tenantId String?\n}';
    const d = checkAuditSchemaParity(actorShaped, 'AuditLog', 'actor');
    expect(d.ok).toBe(false); expect(d.extraInSchema).toEqual(['tenantId']);
    expect(() => checkAuditSchemaParity(CLINIC, 'AuditLog', 'bogus' as never)).toThrow(/unknown profile/);
  });
  it('an enum-typed or list column cannot hide: it is missing from the scalar set (fail closed)', () => {
    const r = checkAuditSchemaParity(CLINIC.replace('action     String', 'action     AuditAction'));
    expect(r.ok).toBe(false);
    expect(r.missingInSchema).toEqual(['action']);
  });
  it('B2: an ADDED enum-typed or list field fails closed; a relation list does not; a type or nullability change is a documented non-detection', () => {
    const withEnum = 'enum AuditSeverity { LOW HIGH }\n' + CLINIC.replace('  metadata   Json?', '  severity   AuditSeverity\n  metadata   Json?');
    const e = checkAuditSchemaParity(withEnum);
    expect(e.ok).toBe(false); expect(e.extraInSchema).toEqual(['severity']);
    const enumList = checkAuditSchemaParity('enum AuditSeverity { LOW }\n' + CLINIC.replace('  metadata   Json?', '  sev        AuditSeverity[]\n  metadata   Json?'));
    expect(enumList.ok).toBe(false); expect(enumList.extraInSchema).toEqual(['sev']);
    const list = checkAuditSchemaParity(CLINIC.replace('  metadata   Json?', '  tags       String[]\n  metadata   Json?'));
    expect(list.ok).toBe(false); expect(list.extraInSchema).toEqual(['tags']);
    expect(checkAuditSchemaParity(CLINIC.replace('  metadata   Json?', '  children   Other[]\n  metadata   Json?')).ok).toBe(true); // a list of a model is a relation
    // documented limit: names only
    expect(checkAuditSchemaParity(CLINIC.replace('tenantId   String\n', 'tenantId   Int\n')).ok).toBe(true);
    expect(checkAuditSchemaParity(CLINIC.replace('action     String', 'action     String?')).ok).toBe(true);
  });
  it('comments cannot add or hide a column; a missing model throws instead of passing', () => {
    expect(checkAuditSchemaParity(CLINIC.replace('  tenantId   String\n', '  // tenantId   String\n  tenantId   String\n')).ok).toBe(true);
    expect(checkAuditSchemaParity(CLINIC.replace('  action     String', '  // action     String\n  action     String')).ok).toBe(true);
    expect(() => auditLogColumnsFromSchema('model Other { x String }')).toThrow('model AuditLog not found');
    expect(() => checkAuditSchemaParity('')).toThrow();
  });
});
