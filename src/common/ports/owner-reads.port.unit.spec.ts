import { READ_OPS, readOnlyView } from './owner-reads.port';

describe('owner read ports (R2)', () => {
  it('exposes only read operations and forwards them to the owner delegate with its own `this`', async () => {
    const calls: unknown[] = [];
    const delegate = {
      tag: 'owner',
      findMany(this: { tag: string }, a: unknown) { calls.push([this.tag, a]); return Promise.resolve([1]); },
      findFirst: async () => null, findUnique: async () => null, count: async () => 3, groupBy: async () => [], aggregate: async () => ({}),
      update: async () => { throw new Error('write must not be reachable'); }, updateMany: async () => ({ count: 1 }), create: async () => ({}), delete: async () => ({}),
    };
    const view = readOnlyView(delegate, READ_OPS) as Record<string, unknown>;
    expect(Object.keys(view).sort()).toEqual([...READ_OPS].sort());
    expect(view['update']).toBeUndefined();
    expect(view['updateMany']).toBeUndefined();
    expect(await (view['findMany'] as (a: unknown) => Promise<unknown>)({ where: { id: 'x' } })).toEqual([1]);
    expect(calls).toEqual([['owner', { where: { id: 'x' } }]]);
    expect(await (view['count'] as () => Promise<number>)()).toBe(3);
  });
});
