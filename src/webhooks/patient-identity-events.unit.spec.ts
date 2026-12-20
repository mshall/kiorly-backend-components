import { validateEvent } from '@kiorly/contracts';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { KIORLY_IDENTITY_DISPOSITION, PATIENT_IDENTITY_EVENT_TYPES, isPatientIdentityEvent, patientIdentityReceiptPayload } from './patient-identity-events';

const AGG: Record<string, string> = { PatientRegistrationStarted: 'PatientRegistration', PatientRegistrationCompleted: 'PatientRegistration', PatientRegistrationFailed: 'PatientRegistration', PatientConsentGranted: 'PatientConsent', PatientConsentRevoked: 'PatientConsent', PatientMigrationCompleted: 'PatientMigration' };
const BASE = { eventVersion: 1, tenantId: 'org_1', correlationId: 'corr_1' };
const DATA: Record<string, Record<string, unknown>> = {
  PatientRegistrationStarted: { registrationId: 'reg_1', branchId: 'br_1', channel: 'FRONT_DESK' },
  PatientRegistrationCompleted: { registrationId: 'reg_1', patientId: 'pat_1', level: 'L1', channel: 'FRONT_DESK' },
  PatientRegistrationFailed: { registrationId: 'reg_1', reasonCode: 'DUPLICATE' },
  PatientIdentityCreated: { patientId: 'pat_1', identityLevel: 'L1' },
  PatientIdentityVerified: { patientId: 'pat_1', method: 'NATIONAL_ID', identityLevel: 'L2' },
  PatientIdentityMatched: { patientId: 'pat_1', candidatePatientId: 'pat_2', outcome: 'REVIEW', score: 0.82 },
  PatientIdentityConflictDetected: { patientId: 'pat_1', otherPatientId: 'pat_2', conflictCodes: ['DOB_MISMATCH'] },
  PatientIdentityMerged: { survivorPatientId: 'pat_1', mergedPatientId: 'pat_2', mergeId: 'mrg_1' },
  PatientProfileUpdated: { patientId: 'pat_1', changedFields: ['phone'] },
  PatientRecordLinked: { patientId: 'pat_1', linkedRecordType: 'VISIT', linkedRecordId: 'vis_1' },
  PatientConsentGranted: { patientId: 'pat_1', consentId: 'con_1', purposeCode: 'MARKETING', scopeCode: 'ALL' },
  PatientConsentRevoked: { patientId: 'pat_1', consentId: 'con_1', purposeCode: 'MARKETING' },
  PatientRelationshipCreated: { patientId: 'pat_1', relatedPersonId: 'per_1', relationshipType: 'GUARDIAN' },
  PatientMigrationCompleted: { migrationId: 'mig_1', created: 3, skipped: 1, review: 0, conflicts: 0, invalid: 0 },
};
const env = (type: string, data: Record<string, unknown> = { ...DATA[type], ...BASE }) => ({ eventId: `e_${type}`, type, aggregateType: AGG[type] ?? 'PatientIdentity', aggregateId: 'agg_1', target: 'KIOREX', occurredAt: '2026-12-01T10:00:00.000Z', data });

describe('Clinic patient identity events (contracts 1.21.0)', () => {
  it('covers exactly the 14 Clinic types and nothing else', () => {
    expect([...PATIENT_IDENTITY_EVENT_TYPES].sort()).toEqual(Object.keys(DATA).sort());
    expect(isPatientIdentityEvent('PatientAcquisitionRecorded')).toBe(false); // internal Kiorly event, not a Clinic one
    expect(isPatientIdentityEvent('PatientConsentUpdated')).toBe(false);
    expect(isPatientIdentityEvent(42)).toBe(false);
  });
  it('G-P1-07: every identity event has a decided Kiorly disposition with a reason, and webhooks.service routes exactly the ACTS ones', () => {
    expect(Object.keys(KIORLY_IDENTITY_DISPOSITION).sort()).toEqual([...PATIENT_IDENTITY_EVENT_TYPES].sort());
    for (const d of Object.values(KIORLY_IDENTITY_DISPOSITION)) expect(d.why.length).toBeGreaterThan(20);
    // Routing lives in webhooks.service.ts (switch cases) and in the per-domain route files registered through the routing port (registry.on('Type', ...)).
    const routeFiles = (dir: string): string[] => readdirSync(dir).flatMap((n) => { const p = join(dir, n); return statSync(p).isDirectory() ? routeFiles(p) : /webhook.*\.routes\.ts$/.test(n) ? [p] : []; });
    const src = [join(__dirname, 'webhooks.service.ts'), ...routeFiles(join(__dirname, '..'))].map((p) => readFileSync(p, 'utf8')).join('\n');
    const routed = [...PATIENT_IDENTITY_EVENT_TYPES].filter((t) => src.includes(`case '${t}'`) || new RegExp(`\\.on\\((\\[[^\\]]*)?'${t}'`).test(src)).sort();
    expect(routed).toEqual(Object.entries(KIORLY_IDENTITY_DISPOSITION).filter(([, d]) => d.kiorex === 'ACTS').map(([t]) => t).sort());
  });
  it.each(Object.keys(DATA))('%s: a contract-valid envelope is accepted and kept as is', (type) => {
    expect(validateEvent(type, env(type)).valid).toBe(true); // the fixture itself matches the contract
    const r = patientIdentityReceiptPayload(env(type));
    expect(r.valid).toBe(true);
    expect(r.payload).toEqual(env(type));
  });
  it('a payload that carries PII (extra fields) fails the contract and is NOT stored', () => {
    const bad = env('PatientIdentityCreated', { ...DATA.PatientIdentityCreated, ...BASE, nationalId: '29001010101010', name: 'Amira Samy' });
    const r = patientIdentityReceiptPayload(bad);
    expect(r.valid).toBe(false);
    expect(JSON.stringify(r.payload)).not.toMatch(/29001010101010|Amira/);
    expect((r.payload as { data: unknown }).data).toMatch(/REDACTED/);
  });
  it('a missing required field fails the contract without throwing', () => {
    const r = patientIdentityReceiptPayload(env('PatientRecordLinked', { patientId: 'pat_1', ...BASE }));
    expect(r.valid).toBe(false);
  });
});
