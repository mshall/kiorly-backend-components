jest.mock('../../prisma/prisma.service', () => ({ PrismaService: class PrismaService {} }));
import { MARKETPLACE_OWNED_ACCESS_OPS, MARKETPLACE_OWNED_READS, MARKETPLACE_OWNED_DELEGATES, buildAccess, readViews } from './owner-reads.port';
import { SVC } from './service-handles';

describe('last inflight entries moved onto ports', () => {
  it('the vault service handle is its own token', () => {
    expect(typeof SVC.records).toBe('symbol');
    expect(Object.values(SVC).filter((t) => t === SVC.records)).toHaveLength(1);
  });

  it('sharedRecord access offers findUnique and findMany only, late-bound so a spy on the delegate still hits', async () => {
    expect([...MARKETPLACE_OWNED_ACCESS_OPS.sharedRecord].sort()).toEqual(['findMany', 'findUnique']);
    const delegate = { findUnique: async () => 'real', findMany: async () => [], update: async () => 1 };
    const access = buildAccess({ sharedRecord: delegate } as never, MARKETPLACE_OWNED_ACCESS_OPS);
    const view = access.sharedRecord() as unknown as Record<string, unknown>;
    expect(view.update).toBeUndefined();
    const spy = jest.spyOn(delegate, 'findUnique').mockResolvedValue('stubbed' as never);
    expect(await (view.findUnique as () => Promise<unknown>)()).toBe('stubbed');
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('review is reachable read-only through the marketplace read views', async () => {
    expect(MARKETPLACE_OWNED_DELEGATES).toContain('review');
    const delegate = { findMany: async () => ['r'], create: async () => 1 };
    const views = readViews({ review: delegate } as never, ['review'] as never) as unknown as { review: Record<string, unknown> };
    expect(views.review.create).toBeUndefined();
    expect(await (views.review.findMany as () => Promise<unknown>)()).toEqual(['r']);
    expect(MARKETPLACE_OWNED_READS).toBeDefined();
  });
});
