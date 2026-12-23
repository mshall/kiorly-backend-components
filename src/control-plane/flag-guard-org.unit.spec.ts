import { Reflector } from '@nestjs/core';
import { FlagGuard, REQUIRES_FLAG, requestOrgId } from './flag.guard';

/** AH-B8 phase 1: FlagGuard passes orgId (from trusted request state) to the evaluator. */
const ctx = (req: any) => ({ switchToHttp: () => ({ getRequest: () => req }), getHandler: () => 'h', getClass: () => 'c' }) as any;
const guardFor = (assertEnabled: jest.Mock) => {
  const reflector = { getAllAndOverride: jest.fn((k: string) => (k === REQUIRES_FLAG ? 'clinic.payers_tpa' : undefined)) } as unknown as Reflector;
  return new FlagGuard(reflector, { assertEnabled } as any);
};

describe('FlagGuard orgId', () => {
  it('passes req.orgId and the market header', async () => {
    const a = jest.fn(async () => undefined);
    await guardFor(a).canActivate(ctx({ headers: { 'x-kiorly-market': 'AE' }, orgId: 'org-1' }));
    expect(a).toHaveBeenCalledWith('clinic.payers_tpa', { market: 'AE', orgId: 'org-1' });
  });
  it('falls back to the user org, then to a single concrete seat org', () => {
    expect(requestOrgId({ user: { orgId: 'u1' } })).toBe('u1');
    expect(requestOrgId({ user: { assignments: [{ orgId: 'o2' }, { orgId: 'o2' }, { orgId: '*' }] } })).toBe('o2');
  });
  it('ambiguous or absent org is not guessed and never read from a header', async () => {
    expect(requestOrgId({ user: { assignments: [{ orgId: 'a' }, { orgId: 'b' }] } })).toBeUndefined();
    const a = jest.fn(async () => undefined);
    await guardFor(a).canActivate(ctx({ headers: { 'x-org-id': 'evil' } }));
    expect(a).toHaveBeenCalledWith('clinic.payers_tpa', { market: 'EG' });
  });
  it('an org-OFF result from the service propagates (403)', async () => {
    const a = jest.fn(async () => { throw new Error('FEATURE_DISABLED'); });
    await expect(guardFor(a).canActivate(ctx({ headers: {}, orgId: 'o1' }))).rejects.toThrow('FEATURE_DISABLED');
  });
});
