import { conflict, notFound } from '../common/errors';
import { ProviderError } from '../common/providers/http';
import { RealModeNotApprovedError } from '../common/providers/mode-guard';
import { classifyFailure, inboxBackoffMs } from './failure-class';
import { PspCircuitOpenError } from './psp-breaker';

describe('payment failure classification (mandate section 15)', () => {
  it.each([
    ['TIMEOUT', 'UNKNOWN', true], ['NETWORK', 'UNKNOWN', true], ['PROVIDER_UNAVAILABLE', 'UNKNOWN', true], ['BAD_RESPONSE', 'UNKNOWN', true],
    ['RATE_LIMITED', 'RETRYABLE', false], ['UNAUTHORIZED', 'DEFINITIVE', false], ['INVALID_REQUEST', 'DEFINITIVE', false], ['REJECTED', 'BUSINESS_REJECTION', false],
  ] as const)('provider %s -> %s', (code, cls, acted) => {
    const v = classifyFailure(new ProviderError(code, false));
    expect(v.failureClass).toBe(cls);
    expect(v.providerMayHaveActed).toBe(acted);
    if (acted) expect(v.failoverAllowed).toBe(false); // never another provider after an unknown outcome
  });
  it('an open breaker sent nothing: failover allowed; a decline or unapproved real mode never fails over', () => {
    expect(classifyFailure(new PspCircuitOpenError('paymob', 1000))).toMatchObject({ failureClass: 'PROVIDER_UNAVAILABLE', failoverAllowed: true, providerMayHaveActed: false });
    expect(classifyFailure(new ProviderError('REJECTED', false)).failoverAllowed).toBe(false);
    expect(classifyFailure(new RealModeNotApprovedError('PAYMOB', 'x')).failoverAllowed).toBe(false);
  });
  it('our own errors: not found is retryable (out of order), conflicts are business rejections, anything else is unknown', () => {
    expect(classifyFailure(notFound('PAYMENT_NOT_FOUND', 'x')).failureClass).toBe('RETRYABLE');
    expect(classifyFailure(conflict('AMOUNT_MISMATCH', 'x')).failureClass).toBe('BUSINESS_REJECTION');
    expect(classifyFailure(new Error('boom'))).toMatchObject({ failureClass: 'UNKNOWN', failoverAllowed: false });
  });
  it('back-off doubles and is capped at one hour', () => {
    expect([1, 2, 3].map(inboxBackoffMs)).toEqual([30_000, 60_000, 120_000]);
    expect(inboxBackoffMs(30)).toBe(3600_000);
  });
});
