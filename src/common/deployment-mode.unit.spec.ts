import { isIsolatedMode, parseDeploymentMode } from './deployment-mode';

describe('deployment mode (section 04)', () => {
  it('internal test and investor demo are isolated; unknown values fail closed; unset keeps current behaviour', () => {
    expect(isIsolatedMode('INVESTOR_DEMO')).toBe(true);
    expect(isIsolatedMode('internal-test')).toBe(true);
    expect(isIsolatedMode('demo2')).toBe(true);
    expect(isIsolatedMode('LIVE')).toBe(false);
    expect(isIsolatedMode('public prelaunch')).toBe(false);
    expect(isIsolatedMode(undefined)).toBe(false);
    expect(isIsolatedMode('  ')).toBe(false);
  });
  it('parses case, dash and space variants', () => { expect(parseDeploymentMode('Investor-Demo')).toBe('INVESTOR_DEMO'); expect(parseDeploymentMode('x')).toBeNull(); });
});
