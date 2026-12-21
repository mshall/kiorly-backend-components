import { describe, expect, it } from '@jest/globals';
import { lifecycleFromPassportConfigs } from './idp-provider-lifecycle-projection';

describe('idp-provider-lifecycle-projection', () => {
  it('maps Passport config rows to lifecycle records', () => {
    const rows = lifecycleFromPassportConfigs([
      {
        id: 'IDPCFG-01',
        provider: 'cognito',
        revision: 1,
        state: 'ACTIVE',
        configDigest: 'a'.repeat(64),
        makerSub: null,
        checkerSub: 'sub-checker',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.state).toBe('ACTIVE');
    expect(rows[0]!.checkerSub).toBe('sub-checker');
  });
});