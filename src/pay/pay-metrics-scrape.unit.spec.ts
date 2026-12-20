import { payMetricsToken, scrapeDecision } from './pay-metrics-scrape.controller';

describe('pay metrics scrape token (WS4 alarms)', () => {
  const T = 'x'.repeat(31) + 'y'; // 32 characters, test value only
  it('the token resolves only from PAY_METRICS_TOKEN, and a value shorter than 32 characters counts as unset', () => {
    expect(payMetricsToken({})).toBeNull();
    expect(payMetricsToken({ PAY_METRICS_TOKEN: 'short' })).toBeNull();
    expect(payMetricsToken({ PAY_METRICS_TOKEN: T })).toBe(T);
    expect(payMetricsToken({ PAY_METRICS_TOKEN_REF: T, OTHER: T })).toBeNull();
  });
  it('decision: unset is NOT_FOUND whatever the header; only exactly "Bearer <token>" is OK', () => {
    expect(scrapeDecision(`Bearer ${T}`, null)).toBe('NOT_FOUND');
    expect(scrapeDecision(undefined, T)).toBe('UNAUTHORIZED');
    expect(scrapeDecision('', T)).toBe('UNAUTHORIZED');
    expect(scrapeDecision(`Basic ${T}`, T)).toBe('UNAUTHORIZED');
    expect(scrapeDecision(`Bearer ${T}x`, T)).toBe('UNAUTHORIZED');
    expect(scrapeDecision(`Bearer ${T.slice(1)}`, T)).toBe('UNAUTHORIZED'); // different length: still constant-time on digests
    expect(scrapeDecision(`Bearer  ${T}`, T)).toBe('UNAUTHORIZED');
    expect(scrapeDecision(`bearer ${T}`, T)).toBe('UNAUTHORIZED');
    expect(scrapeDecision(`Bearer ${T}`, T)).toBe('OK');
  });
});
