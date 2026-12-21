import { describe, expect, it } from '@jest/globals';
import { sanitizeDenialDetail } from './auth-denial-audit';

describe('auth denial audit sanitizer', () => {
  it('keeps only safe keys and truncates strings', () => {
    const out = sanitizeDenialDetail({
      workspace: 'marketplace',
      path: 'admin/bookings',
      market: 'SA',
      allowed: ['EG'],
      note: 'should drop',
      patientName: 'secret',
      long: 'x'.repeat(200),
    });
    expect(out).toEqual({
      workspace: 'marketplace',
      path: 'admin/bookings',
      market: 'SA',
      allowed: ['EG'],
    });
    expect(out).not.toHaveProperty('note');
    expect(out).not.toHaveProperty('patientName');
  });
});
