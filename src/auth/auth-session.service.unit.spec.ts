import { AuthSessionService } from './auth-session.service';

function svc(upsert: jest.Mock, findUnique?: jest.Mock) {
  const prisma = {
    authSession: {
      findUnique: findUnique ?? jest.fn().mockResolvedValue(null),
      upsert,
      update: jest.fn(),
    },
  };
  return new AuthSessionService(prisma as never);
}

describe('AuthSessionService.touch', () => {
  it('creates the session row on first sight', async () => {
    const upsert = jest.fn().mockResolvedValue({});
    await svc(upsert).touch('sub1', 'sid1', { device: 'web' });
    expect(upsert).toHaveBeenCalledTimes(1);
  });
  it('swallows the unique-constraint race between parallel first requests (no 500 on the first screen)', async () => {
    const upsert = jest.fn().mockRejectedValue(Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }));
    await expect(svc(upsert).touch('sub1', 'sid1', {})).resolves.toBeUndefined();
  });
  it('still surfaces any other database error', async () => {
    const upsert = jest.fn().mockRejectedValue(Object.assign(new Error('connection lost'), { code: 'P1001' }));
    await expect(svc(upsert).touch('sub1', 'sid1', {})).rejects.toThrow('connection lost');
  });
});

describe('AuthSessionService.privilegedLiveness (SEC-05)', () => {
  it('maps idle / max_age / revoked from the session row (synthetic)', async () => {
    const now = new Date('2026-12-14T10:00:00Z');
    const policy = { idleMs: 60_000, maxAgeMs: 120_000, enforced: true };
    const findUnique = jest.fn().mockResolvedValue({
      revokedAt: null,
      lastSeenAt: new Date(now.getTime() - 61_000),
      createdAt: new Date(now.getTime() - 30_000),
    });
    await expect(svc(jest.fn(), findUnique).privilegedLiveness('sid1', policy, now)).resolves.toBe('idle');
    findUnique.mockResolvedValueOnce({
      revokedAt: null,
      lastSeenAt: now,
      createdAt: new Date(now.getTime() - 121_000),
    });
    await expect(svc(jest.fn(), findUnique).privilegedLiveness('sid1', policy, now)).resolves.toBe('max_age');
    findUnique.mockResolvedValueOnce(null);
    await expect(svc(jest.fn(), findUnique).privilegedLiveness('sid1', policy, now)).resolves.toBe('missing');
  });
});
