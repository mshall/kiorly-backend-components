import { kiorlyPatientRef, PASSPORT_PRODUCTS } from './passport-core';

/** 4 Dec 2026: every Kiorly vertical can receive a Health Passport share, one patient identity, a separate pseudonymous reference per product and organisation. */
describe('Health Passport products', () => {
  it('lists all five provider products, Dental included', () => {
    expect([...PASSPORT_PRODUCTS]).toEqual(['CLINIC', 'PHARMACY', 'LAB', 'RADIOLOGY', 'DENTAL']);
  });
  it('one identity, one reference per product: Dental and Radiology at the same organisation get different, stable patient refs', () => {
    const dental = kiorlyPatientRef('sub_1', null, 'org_1', 'DENTAL'), radiology = kiorlyPatientRef('sub_1', null, 'org_1', 'RADIOLOGY');
    expect(dental).toMatch(/^kxpr_/); expect(dental).not.toBe(radiology);
    expect(kiorlyPatientRef('sub_1', null, 'org_1', 'DENTAL')).toBe(dental);
  });
});
