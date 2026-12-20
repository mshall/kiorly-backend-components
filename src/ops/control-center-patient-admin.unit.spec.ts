import { describe, expect, it } from '@jest/globals';
import {
  assertPatientLookupRef,
  buildMaskedPatientAccountCard,
  canAccessPatientAccountAdmin,
  contactVerificationOf,
  deriveAccountStatus,
  isForbiddenPatientLookupKey,
  maskDisplayName,
  maskEmailAdmin,
  maskPhoneAdmin,
  recoveryFlagsOf,
  restrictionsOf,
} from './control-center-patient-admin';

describe('CLOSE-007 healthcare field masking for Control Center admins', () => {
  it('masked card JSON never carries raw phone, email or full legal name', () => {
    const card = buildMaskedPatientAccountCard({
      accountId: 'acct_x',
      accountRef: 'acct_testref',
      nameEn: 'Ahmed Mohamed',
      phone: '+201234567890',
      email: 'secret@example.com',
      sanctions: [],
      activeSessionCount: 1,
      revokedSessionCount: 0,
      bookings: [],
      pharmacyOrders: [],
      supportTickets: [],
      resolvedVia: 'booking:kx_bk_1',
    });
    const json = JSON.stringify(card);
    expect(json).not.toContain('+201234567890');
    expect(json).not.toContain('secret@example.com');
    expect(json).not.toContain('Ahmed Mohamed');
    expect(card.masked).toBe(true);
    expect(card.clinical).toBe(false);
  });
});

describe('Control Center patient account admin (masking + authz)', () => {
  it('masks phone, email and display name', () => {
    expect(maskPhoneAdmin('+201234567890')).toBe('+201****890');
    expect(maskPhoneAdmin('123')).toBe('***');
    expect(maskPhoneAdmin(null)).toBeNull();
    expect(maskEmailAdmin('patient@example.com')).toBe('p***@example.com');
    expect(maskEmailAdmin(null)).toBeNull();
    expect(maskDisplayName('Ahmed Mohamed Ali')).toBe('Ahmed M••• A•••');
    expect(maskDisplayName('Solo')).toBe('S***');
  });

  it('contact verification is presence-only and masked', () => {
    const c = contactVerificationOf({ phone: '+201111111111', email: 'a@b.co' });
    expect(c.phonePresent).toBe(true);
    expect(c.emailPresent).toBe(true);
    expect(c.phoneMasked).toContain('****');
    expect(c.emailMasked).toContain('***@');
    expect(c.phoneVerified).toBe('present');
    expect(JSON.stringify(c)).not.toContain('+201111111111');
    expect(JSON.stringify(c)).not.toContain('a@b.co');
  });

  it('derives account status from deletion and sanctions', () => {
    expect(deriveAccountStatus({})).toBe('ACTIVE');
    expect(deriveAccountStatus({ deletedAt: new Date() })).toBe('DELETED');
    expect(deriveAccountStatus({ activeSuspension: true })).toBe('SUSPENDED');
    expect(deriveAccountStatus({ activeWarning: true })).toBe('RESTRICTED');
  });

  it('restrictions omit free-text reasons and expired rows', () => {
    const now = new Date('2026-12-13T00:00:00Z');
    const rows = restrictionsOf([
      { id: 'kx_sx_1', kind: 'SUSPENSION', status: 'ACTIVE', endsAt: null },
      { id: 'kx_sx_2', kind: 'WARNING', status: 'LIFTED', endsAt: null },
      { id: 'kx_sx_3', kind: 'SUSPENSION', status: 'ACTIVE', endsAt: '2020-01-01T00:00:00Z' },
    ], now);
    expect(rows).toEqual([{ kind: 'SUSPENSION', status: 'ACTIVE', endsAt: null, sanctionId: 'kx_sx_1' }]);
    expect(JSON.stringify(rows)).not.toMatch(/reason/i);
  });

  it('recovery flags document needs_domain_api for suspend/restore', () => {
    const r = recoveryFlagsOf({ deletedAt: null, activeSessionCount: 1, revokedSessionCount: 2 });
    expect(r.suspensionHooks).toBe('needs_domain_api');
    expect(r.restorationHooks).toBe('needs_domain_api');
    expect(r.hasActiveSessions).toBe(true);
  });

  it('masked card never embeds raw phone, email, name or clinical keys', () => {
    const card = buildMaskedPatientAccountCard({
      accountId: 'prof_1',
      accountRef: 'acct_abc',
      market: 'EG',
      nameEn: 'Sara Hassan',
      phone: '+201098765432',
      email: 'sara@clinic.example',
      deletedAt: null,
      sanctions: [{ id: 'kx_sx_9', kind: 'WARNING', status: 'ACTIVE', endsAt: null }],
      activeSessionCount: 0,
      revokedSessionCount: 1,
      bookings: [{ id: 'kx_bk_1', status: 'CONFIRMED', at: '2026-12-01T10:00:00Z' }],
      pharmacyOrders: [{ id: 'kx_ph_1', status: 'DELIVERED', at: '2026-11-01T10:00:00Z' }],
      supportTickets: [{ id: 't1', status: 'OPEN', priority: 'NORMAL', ref: 'kx_bk_1', subject: 'Booking help' }],
      resolvedVia: 'booking:kx_bk_1',
    });
    expect(card.masked).toBe(true);
    expect(card.clinical).toBe(false);
    expect(card.status).toBe('RESTRICTED');
    expect(card.bookings.count).toBe(1);
    expect(card.pharmacyOrders.recent[0].ref).toBe('kx_ph_1');
    expect(card.supportCases[0].id).toBe('t1');
    expect(card.recovery.suspensionHooks).toBe('needs_domain_api');
    const blob = JSON.stringify(card);
    expect(blob).not.toContain('+201098765432');
    expect(blob).not.toContain('sara@clinic.example');
    expect(blob).not.toContain('Sara Hassan');
    expect(blob).not.toMatch(/diagnos|prescription|chart|encounter|clinicalNote/i);
  });

  it('allows marketplace support / ops / break-glass; denies Business-only seats', () => {
    expect(canAccessPatientAccountAdmin(['support'])).toBe(true);
    expect(canAccessPatientAccountAdmin(['ops_admin'])).toBe(true);
    expect(canAccessPatientAccountAdmin(['marketplace_super_admin'])).toBe(true);
    expect(canAccessPatientAccountAdmin(['platform_owner'])).toBe(true);
    expect(canAccessPatientAccountAdmin(['super_admin'])).toBe(true);
    // Business family — marketplace patient-account surface stays isolated (needs_product_api)
    expect(canAccessPatientAccountAdmin(['kiorly_support'])).toBe(false);
    expect(canAccessPatientAccountAdmin(['business_super_admin'])).toBe(false);
    expect(canAccessPatientAccountAdmin(['marketing'])).toBe(false);
    expect(canAccessPatientAccountAdmin(['finance'])).toBe(false);
    expect(canAccessPatientAccountAdmin(['hr'])).toBe(false);
    expect(canAccessPatientAccountAdmin([])).toBe(false);
  });

  it('rejects phone, email and name as lookup keys', () => {
    expect(isForbiddenPatientLookupKey('+201234567890')).toBe(true);
    expect(isForbiddenPatientLookupKey('01234567890')).toBe(true);
    expect(isForbiddenPatientLookupKey('patient@example.com')).toBe(true);
    expect(isForbiddenPatientLookupKey('Ahmed Mohamed')).toBe(true);
    expect(isForbiddenPatientLookupKey('kx_bk_abc123')).toBe(false);
    expect(isForbiddenPatientLookupKey('pay_xyz')).toBe(false);
    expect(() => assertPatientLookupRef('+201234567890')).toThrow();
    expect(assertPatientLookupRef('kx_bk_test1')).toBe('kx_bk_test1');
  });
});
