import { describe, expect, it, jest } from '@jest/globals';
import {
  endMarketplaceAccess,
  revokeActiveJitGrantsForSub,
  shouldRevokePreviousHolder,
} from './control-center-offboard-access';

describe('control-center-offboard-access', () => {
  it('endMarketplaceAccess revokes sessions then JIT when passportSub is set', async () => {
    const revokeSessions = jest.fn<(sub: string) => Promise<{ count: number }>>().mockResolvedValue({ count: 3 });
    const revokeJit = jest
      .fn<(sub: string) => Promise<{ revoked: number; grantIds: string[] }>>()
      .mockResolvedValue({ revoked: 2, grantIds: ['a', 'b'] });
    const out = await endMarketplaceAccess('sub_x', { revokeSessions, revokeJit });
    expect(revokeSessions).toHaveBeenCalledWith('sub_x');
    expect(revokeJit).toHaveBeenCalledWith('sub_x');
    expect(out).toEqual({ sessionsRevoked: 3, jitRevoked: 2, jitGrantIds: ['a', 'b'] });
  });

  it('endMarketplaceAccess skips revoke when passportSub is missing', async () => {
    const revokeSessions = jest.fn<(sub: string) => Promise<{ count: number }>>().mockResolvedValue({ count: 1 });
    const revokeJit = jest
      .fn<(sub: string) => Promise<{ revoked: number; grantIds: string[] }>>()
      .mockResolvedValue({ revoked: 1, grantIds: ['a'] });
    for (const sub of [null, undefined, '']) {
      await expect(endMarketplaceAccess(sub as never, { revokeSessions, revokeJit })).resolves.toEqual({
        sessionsRevoked: 0,
        jitRevoked: 0,
      });
    }
    expect(revokeSessions).not.toHaveBeenCalled();
    expect(revokeJit).not.toHaveBeenCalled();
  });

  it('endMarketplaceAccess fails closed when session revoke throws', async () => {
    const revokeSessions = jest
      .fn<(sub: string) => Promise<{ count: number }>>()
      .mockRejectedValue(new Error('session store down'));
    const revokeJit = jest
      .fn<(sub: string) => Promise<{ revoked: number; grantIds: string[] }>>()
      .mockResolvedValue({ revoked: 0, grantIds: [] });
    await expect(endMarketplaceAccess('sub_x', { revokeSessions, revokeJit })).rejects.toThrow('session store down');
    expect(revokeJit).not.toHaveBeenCalled();
  });

  it('shouldRevokePreviousHolder only when the Passport sub changes', () => {
    expect(shouldRevokePreviousHolder('old', 'new')).toBe(true);
    expect(shouldRevokePreviousHolder('same', 'same')).toBe(false);
    expect(shouldRevokePreviousHolder(null, 'new')).toBe(false);
    expect(shouldRevokePreviousHolder('old', null)).toBe(true);
    expect(shouldRevokePreviousHolder(undefined, 'new')).toBe(false);
  });

  it('revokeActiveJitGrantsForSub updates revokedAt/revokedBy on main schema', async () => {
    const findMany = jest.fn<(args: unknown) => Promise<Array<{ id: string }>>>().mockResolvedValue([{ id: 'g1' }, { id: 'g2' }]);
    const updateMany = jest.fn<(args: unknown) => Promise<{ count: number }>>().mockResolvedValue({ count: 2 });
    const auditCreate = jest
      .fn<(data: { actor: string; action: string; resource: string; resourceId: string; metadata: object }) => Promise<object>>()
      .mockResolvedValue({});
    const out = await revokeActiveJitGrantsForSub(
      { findMany, updateMany },
      auditCreate,
      'actor_1',
      'sub_x',
      'offboarded: left',
    );
    expect(out).toEqual({ revoked: 2, grantIds: ['g1', 'g2'] });
    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ revokedBy: 'actor_1', revokedAt: expect.any(Date) }),
    }));
    expect(auditCreate).toHaveBeenCalledWith(expect.objectContaining({ action: 'internal.jit_revoked_bulk' }));
  });

  it('revokeActiveJitGrantsForSub no-ops without a Prisma delegate', async () => {
    const auditCreate = jest
      .fn<(data: { actor: string; action: string; resource: string; resourceId: string; metadata: object }) => Promise<object>>()
      .mockResolvedValue({});
    await expect(revokeActiveJitGrantsForSub(undefined, auditCreate, 'a', 's', 'r')).resolves.toEqual({
      revoked: 0,
      grantIds: [],
    });
    expect(auditCreate).not.toHaveBeenCalled();
  });
});
