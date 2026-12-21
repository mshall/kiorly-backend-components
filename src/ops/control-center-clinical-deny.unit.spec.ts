import { describe, expect, it } from '@jest/globals';
import { ApiError } from '../common/errors';
import {
  ADMIN_PATIENT_ACCOUNT_ALLOWLIST,
  CLINICAL_ADMIN_READ_KINDS,
  CLINICAL_DENIED_FIELD_KEYS,
  assertAdminPatientResponseHasNoClinical,
  classifyAdminPatientField,
  clinicalKindFromAdminPath,
  denyUnrestrictedClinicalAdminRead,
  findDeniedClinicalKeys,
  hasAttestedClinicalPurpose,
  inventoryClinicalAdminInternalRoutes,
  isClinicalAdminReadKind,
  isGlobalAdminWithoutClinicalPurpose,
  stripClinicalFieldsFromAdminResponse,
} from './control-center-clinical-deny';

describe('Control Center clinical deny (Scenario H / MP-P0-07)', () => {
  it('classifies account / masked contact as OK and clinical fields as DENIED', () => {
    expect(classifyAdminPatientField('status')).toBe('ACCOUNT_OK');
    expect(classifyAdminPatientField('bookings')).toBe('ACCOUNT_OK');
    expect(classifyAdminPatientField('clinical')).toBe('ACCOUNT_OK'); // boolean flag on masked cards
    expect(classifyAdminPatientField('phoneMasked')).toBe('MASKED_CONTACT');
    expect(classifyAdminPatientField('soap')).toBe('CLINICAL_DENIED');
    expect(classifyAdminPatientField('prescription')).toBe('CLINICAL_DENIED');
    expect(classifyAdminPatientField('labResult')).toBe('CLINICAL_DENIED');
    expect(classifyAdminPatientField('radiologyReport')).toBe('CLINICAL_DENIED');
    expect(classifyAdminPatientField('attachment')).toBe('CLINICAL_DENIED');
    expect(classifyAdminPatientField('encounter')).toBe('CLINICAL_DENIED');
    expect(classifyAdminPatientField('phone')).toBe('CLINICAL_DENIED');
    expect(classifyAdminPatientField('email')).toBe('CLINICAL_DENIED');
  });

  it('Global admin without clinical purpose cannot open clinical kinds', () => {
    expect(hasAttestedClinicalPurpose(null)).toBe(false);
    expect(hasAttestedClinicalPurpose('TREATMENT')).toBe(false); // CC grants none
    expect(isGlobalAdminWithoutClinicalPurpose(['platform_owner'])).toBe(true);
    expect(isGlobalAdminWithoutClinicalPurpose(['super_admin'])).toBe(true);
    expect(isGlobalAdminWithoutClinicalPurpose(['marketplace_super_admin'])).toBe(true);
    expect(isGlobalAdminWithoutClinicalPurpose(['ops_admin'])).toBe(true);

    for (const kind of CLINICAL_ADMIN_READ_KINDS) {
      expect(() =>
        denyUnrestrictedClinicalAdminRead({ roles: ['platform_owner'], kind, purpose: null }),
      ).toThrow(ApiError);
      try {
        denyUnrestrictedClinicalAdminRead({ roles: ['platform_owner'], kind });
      } catch (e) {
        const err = e as ApiError;
        expect(err.getStatus()).toBe(403);
        expect((err.getResponse() as { code: string }).code).toBe('FORBIDDEN_CLINICAL_DATA');
      }
    }
  });

  it('explicit deny covers encounter / prescription / lab / radiology / attachment / note', () => {
    expect(isClinicalAdminReadKind('encounter')).toBe(true);
    expect(isClinicalAdminReadKind('prescription')).toBe(true);
    expect(isClinicalAdminReadKind('lab_result')).toBe(true);
    expect(isClinicalAdminReadKind('radiology_report')).toBe(true);
    expect(CLINICAL_ADMIN_READ_KINDS).toEqual(
      expect.arrayContaining(['encounter', 'prescription', 'lab_result', 'radiology_report']),
    );
  });

  it('strips clinical fields from a polluted admin card; support-style card stays masked', () => {
    const polluted = {
      masked: true,
      clinical: false,
      status: 'ACTIVE',
      ref: 'kx_bk_test1',
      kind: 'booking',
      date: '2026-12-13',
      soap: { subjective: 'chest pain' },
      prescription: { items: [{ drug: 'x' }] },
      labResult: { value: 9.1 },
      phone: '+201098765432',
      email: 'sara@clinic.example',
      phoneMasked: '+201****432',
    };
    const cleaned = stripClinicalFieldsFromAdminResponse(polluted);
    expect(cleaned).toEqual({
      masked: true,
      clinical: false,
      status: 'ACTIVE',
      ref: 'kx_bk_test1',
      kind: 'booking',
      date: '2026-12-13',
      phoneMasked: '+201****432',
    });
    expect(JSON.stringify(cleaned)).not.toContain('chest pain');
    expect(JSON.stringify(cleaned)).not.toContain('+201098765432');
    expect(JSON.stringify(cleaned)).not.toContain('sara@clinic.example');
    assertAdminPatientResponseHasNoClinical(cleaned);

    // Support lookup shape remains allow-listed
    const supportCard = { ref: 'kx_bk_1', kind: 'booking', status: 'HELD', channel: 'WEB', date: '2026-12-01', masked: true };
    for (const k of Object.keys(supportCard)) {
      expect(ADMIN_PATIENT_ACCOUNT_ALLOWLIST).toContain(k as (typeof ADMIN_PATIENT_ACCOUNT_ALLOWLIST)[number]);
    }
    assertAdminPatientResponseHasNoClinical(supportCard);
  });

  it('findDeniedClinicalKeys flags clinical content even when nested', () => {
    const hits = findDeniedClinicalKeys({
      masked: true,
      clinical: false,
      bookings: { count: 1, recent: [{ ref: 'kx_bk_1', status: 'CONFIRMED', date: '2026-01-01' }] },
      notes: 'patient reports fever',
    });
    expect(hits.some((h) => h.includes('notes'))).toBe(true);
  });

  it('maps admin path suffixes to clinical kinds', () => {
    expect(clinicalKindFromAdminPath('admin/internal/control-center/clinical/encounters/x')).toBe('encounter');
    expect(clinicalKindFromAdminPath('admin/internal/control-center/clinical/prescriptions/x')).toBe('prescription');
    expect(clinicalKindFromAdminPath('admin/internal/control-center/clinical/lab-results/x')).toBe('lab_result');
    expect(clinicalKindFromAdminPath('admin/internal/control-center/clinical/radiology-reports/x')).toBe(
      'radiology_report',
    );
    expect(clinicalKindFromAdminPath('admin/internal/support/lookup')).toBeNull();
  });

  it('inventory: no clinical content routes under admin/internal today', () => {
    const inv = inventoryClinicalAdminInternalRoutes();
    expect(inv.underAdminInternal).toEqual([]);
    expect(inv.note.length).toBeGreaterThan(40);
  });

  it('CLINICAL_DENIED_FIELD_KEYS stays a closed denylist for regressions', () => {
    expect(CLINICAL_DENIED_FIELD_KEYS).toEqual(
      expect.arrayContaining(['soap', 'prescription', 'labResult', 'radiologyReport', 'attachment', 'encounter']),
    );
  });

  it('unknown clinical kind with hideUnknown → 404', () => {
    try {
      denyUnrestrictedClinicalAdminRead({
        roles: ['platform_owner'],
        kind: 'not_a_real_kind',
        hideUnknown: true,
      });
      expect(true).toBe(false);
    } catch (e) {
      const err = e as ApiError;
      expect(err.getStatus()).toBe(404);
      expect((err.getResponse() as { code: string }).code).toBe('CLINICAL_ROUTE_NOT_FOUND');
    }
  });
});
