import { describe, expect, it } from '@jest/globals';
import { facilityLicenceBucket, facilityLicenceHealth } from './organization-overview';

describe('facility licence health (WS5 registry depth)', () => {
  const now = new Date('2026-12-14T00:00:00.000Z');

  it('buckets licenceValidTo without inventing dates', () => {
    expect(facilityLicenceBucket(null, now)).toBe('missing');
    expect(facilityLicenceBucket(new Date('2026-12-01T00:00:00.000Z'), now)).toBe('expired');
    expect(facilityLicenceBucket(new Date('2026-12-20T00:00:00.000Z'), now)).toBe('expiring_30d');
    expect(facilityLicenceBucket(new Date('2027-06-01T00:00:00.000Z'), now)).toBe('valid');
  });

  it('summarises facility attention counts', () => {
    const h = facilityLicenceHealth(
      [
        { id: 'a', status: 'VERIFIED', licenceValidTo: null },
        { id: 'b', status: 'VERIFIED', licenceValidTo: new Date('2026-11-01T00:00:00.000Z') },
        { id: 'c', status: 'DRAFT', licenceValidTo: new Date('2027-01-01T00:00:00.000Z') },
      ],
      now,
    );
    expect(h.total).toBe(3);
    expect(h.licence).toEqual({ valid: 0, expiring_30d: 1, expired: 1, missing: 1 });
    expect(h.attention).toBe(3);
    expect(h.byStatus.VERIFIED).toBe(2);
  });
});
