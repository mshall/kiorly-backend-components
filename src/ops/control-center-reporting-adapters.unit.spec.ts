import { describe, expect, it } from '@jest/globals';
import { classifyReportLoad, reportDomainAdapterKind } from './control-center-reporting-adapters';

describe('reporting domain adapters (CLOSE-025)', () => {
  it('maps executive and CS domains to adapter kinds', () => {
    expect(reportDomainAdapterKind('executive')).toBe('executive');
    expect(reportDomainAdapterKind('cs')).toBe('customer_success');
    expect(reportDomainAdapterKind('audit')).toBe('none');
  });

  it('classifies zero vs unavailable vs failed', () => {
    expect(classifyReportLoad({ domain: 'audit', rows: [], adapterPresent: false })).toMatchObject({
      outcome: 'UNAVAILABLE',
    });
    expect(classifyReportLoad({ domain: 'executive', rows: [], adapterPresent: true })).toMatchObject({
      outcome: 'ZERO',
    });
    expect(classifyReportLoad({ domain: 'executive', rows: [{ key: 'x' }], adapterPresent: true })).toMatchObject({
      outcome: 'OK',
    });
    expect(
      classifyReportLoad({ domain: 'executive', rows: [], adapterPresent: true, error: new Error('db down') }),
    ).toMatchObject({ outcome: 'FAILED' });
    expect(
      classifyReportLoad({ domain: 'executive', rows: [], adapterPresent: true, authDenied: true }),
    ).toMatchObject({ outcome: 'UNAUTHORIZED' });
  });
});