import { deviceLevel, integrationStatus } from './qualification-core';

const ok = (level: string) => ({ level, approvedAt: new Date(), revokedAt: null });

describe('qualification levels', () => {
  it('counts only approved, unrevoked proof', () => {
    expect(deviceLevel([])).toBe('UNVERIFIED');
    expect(deviceLevel([{ level: 'CERTIFIED', approvedAt: null, revokedAt: null }])).toBe('UNVERIFIED');
    expect(deviceLevel([ok('FIXTURE'), { ...ok('CERTIFIED'), revokedAt: new Date() }])).toBe('FIXTURE');
    expect(deviceLevel([ok('REAL_DEVICE'), ok('FIXTURE')])).toBe('REAL_DEVICE');
  });
  it('never lets old proof outrank the current configuration', () => {
    const live = [ok('LIVE_VERIFIED')];
    expect(integrationStatus('mock', 0, live)).toBe('FIXTURE');
    expect(integrationStatus('real', 1, live)).toBe('NOT_CONFIGURED');
    expect(integrationStatus(null, 0, live)).toBe('NOT_CONFIGURED');
    expect(integrationStatus('real', 0, [])).toBe('SANDBOX');
    expect(integrationStatus('real', 0, [ok('UAT'), ok('SANDBOX_VERIFIED')])).toBe('UAT');
  });
});
