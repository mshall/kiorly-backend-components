/**
 * Q-072 (takeover of BC 237, P12-31 item 5): review fixes for the cursor and DeepSeek CHANGES_REQUESTED at e01632cf.
 * B1/F1 remote mode must carry Date-bearing queries over the real JSON wire; B2/F2 server-built orgIds above 500 are chunked, never a 400;
 * F3 dead `commWhere` removed. Synthetic values only; flags stay default OFF.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { OwnerPortHandlers } from '../service-ports/owner-port-handlers';
import { decodeWire } from '../service-ports/port-wire-codec';
import { OwnerDashboardReads } from './owner-dashboard-reads';

const SERVE_FLAG = 'SEPARATION_PORT_OWNER_READ_PLATFORM_SERVE';
const d0 = new Date('2026-12-28T19:00:00.000Z');
const d1 = new Date('2026-12-28T20:00:00.000Z');
type Fn = (i: unknown) => Promise<unknown>;
type AnyFn = (...a: any[]) => Promise<any>;

/** The owner side exactly as registered by OwnerPortHandlers with SERVE=true, over a fake Prisma. */
function ownerHandler(prisma: unknown): Fn {
  const regs: Array<{ port: string; op: string; fn: Fn }> = [];
  const registry = { register: (port: string, op: string, fn: Fn) => { regs.push({ port, op, fn }); } };
  const moduleRef = { get: (t: unknown) => ((t as { name?: string })?.name === 'PrismaService' ? prisma : undefined) };
  process.env[SERVE_FLAG] = 'true';
  new OwnerPortHandlers(registry as never, moduleRef as never, undefined).onModuleInit();
  return regs.find((r) => r.port === 'owner-read-platform' && r.op === 'dashboardRead')!.fn;
}

/** A remote that behaves like OwnerPortRemote over HttpPortTransport: input and output both cross JSON, the answer is decodeWire'd. */
function jsonRemote(handler: Fn) {
  const call = jest.fn(async (_port: string, _op: string, input: unknown) => {
    const answer = await handler(JSON.parse(JSON.stringify(input)));
    return decodeWire(JSON.parse(JSON.stringify(answer)));
  });
  return call;
}

const ids = (n: number, p = 'o') => Array.from({ length: n }, (_, i) => `${p}${i}`);

describe('B1/F1: remote dashboardRead carries Date-bearing queries over the real JSON wire', () => {
  afterEach(() => { delete process.env[SERVE_FLAG]; });

  it('client sends a wire-encoded query (Dates tagged), so a JSON round trip does not flatten them', async () => {
    const call = jest.fn(async () => 4);
    const svc = new OwnerDashboardReads({ prisma: {}, remote: { call }, env: { SEPARATION_PORT_OWNER_READ_PLATFORM_REMOTE: 'true' } });
    await svc.run({ kind: 'communicationFailedCount', productStartsWith: 'kiorly', states: ['FAILED'], createdAtAfter: d0 });
    const sent = JSON.stringify((call.mock.calls[0] as unknown[])[2]);
    expect(sent).toContain('"$t":"D"');
    expect(sent).toContain(d0.toISOString());
  });

  it('communicationFailedCount end to end: client -> JSON -> owner handler -> Prisma gets a real Date, client gets the count', async () => {
    const count = jest.fn<AnyFn>(async () => 7);
    const call = jsonRemote(ownerHandler({ communication: { count }, inboundEventInbox: {} }));
    const svc = new OwnerDashboardReads({ prisma: {}, remote: { call }, env: { SEPARATION_PORT_OWNER_READ_PLATFORM_REMOTE: 'true' } });
    await expect(svc.run({ kind: 'communicationFailedCount', productNotStartsWith: 'kiorly', states: ['FAILED', 'EXPIRED'], createdAtAfter: d0 })).resolves.toBe(7);
    const gt = (count.mock.calls[0][0] as { where: { createdAt: { gt: unknown } } }).where.createdAt.gt;
    expect(gt).toBeInstanceOf(Date);
    expect((gt as Date).toISOString()).toBe(d0.toISOString());
  });

  it('inboundCountByOrg with `since` end to end, answer rows round-trip', async () => {
    const groupBy = jest.fn<AnyFn>(async () => [{ orgId: 'o1', _count: { _all: 3 } }]);
    const call = jsonRemote(ownerHandler({ communication: {}, inboundEventInbox: { groupBy } }));
    const svc = new OwnerDashboardReads({ prisma: {}, remote: { call }, env: { SEPARATION_PORT_OWNER_READ_PLATFORM_REMOTE: 'true' } });
    await expect(svc.run({ kind: 'inboundCountByOrg', orgIds: ['o1'], states: ['FAILED'], since: d1 })).resolves.toEqual([{ orgId: 'o1', _count: { _all: 3 } }]);
    const gte = (groupBy.mock.calls[0][0] as { where: { createdAt: { gte: unknown } } }).where.createdAt.gte;
    expect(gte).toBeInstanceOf(Date);
    expect((gte as Date).toISOString()).toBe(d1.toISOString());
  });

  it('reverse mutation: an UNencoded (plain JSON) Date string is still refused 400 by the owner handler', async () => {
    const groupBy = jest.fn<AnyFn>(async () => []);
    const fn = ownerHandler({ communication: {}, inboundEventInbox: { groupBy } });
    await expect(fn({ kind: 'inboundCountByOrg', orgIds: ['o1'], states: ['FAILED'], since: d1.toISOString() })).rejects.toMatchObject({ status: 400, code: 'DASHBOARD_READ_BAD_INPUT' });
    expect(groupBy).not.toHaveBeenCalled();
  });

  it('owner handler still accepts in-process Date objects (existing callers and specs unchanged)', async () => {
    const groupBy = jest.fn<AnyFn>(async () => []);
    const fn = ownerHandler({ communication: {}, inboundEventInbox: { groupBy } });
    await expect(fn({ kind: 'inboundCountByOrg', orgIds: ['o1'], states: ['FAILED'], since: d1 })).resolves.toEqual([]);
    expect((groupBy.mock.calls[0][0] as { where: { createdAt: { gte: Date } } }).where.createdAt.gte).toBeInstanceOf(Date);
  });
});

describe('B2/F2: orgIds above 500 are chunked by the client, never a 400', () => {
  const countRow = (orgId: string) => ({ orgId, _count: { _all: 1 } });

  it('local mode: 1200 ids -> 3 reads of 500/500/200, rows merged, same shape as one big read', async () => {
    const groupBy = jest.fn<AnyFn>(async (a) => (a as { where: { orgId: { in: string[] } } }).where.orgId.in.map(countRow));
    const svc = new OwnerDashboardReads({ prisma: { communication: {}, inboundEventInbox: { groupBy } }, env: {} });
    const all = ids(1200);
    const out = (await svc.run({ kind: 'inboundCountByOrg', orgIds: all, states: ['FAILED'] })) as Array<{ orgId: string }>;
    expect(groupBy.mock.calls.map((c) => (c[0] as { where: { orgId: { in: string[] } } }).where.orgId.in.length)).toEqual([500, 500, 200]);
    expect(out.map((r) => r.orgId)).toEqual(all);
  });

  it('duplicate ids are removed before chunking (no double-counted org)', async () => {
    const groupBy = jest.fn<AnyFn>(async (a) => (a as { where: { orgId: { in: string[] } } }).where.orgId.in.map(countRow));
    const svc = new OwnerDashboardReads({ prisma: { communication: {}, inboundEventInbox: { groupBy } }, env: {} });
    const out = (await svc.run({ kind: 'inboundCountByOrg', orgIds: [...ids(600), ...ids(600)], states: ['FAILED'] })) as unknown[];
    expect(out).toHaveLength(600);
  });

  it('inboundFirstAtByOrg is chunked too and keeps the `state` filter on every chunk', async () => {
    const groupBy = jest.fn<AnyFn>(async (a) => (a as { where: { orgId: { in: string[] } } }).where.orgId.in.map((orgId) => ({ orgId, _min: { createdAt: d0 } })));
    const svc = new OwnerDashboardReads({ prisma: { communication: {}, inboundEventInbox: { groupBy } }, env: {} });
    const out = (await svc.run({ kind: 'inboundFirstAtByOrg', orgIds: ids(501), state: 'PROCESSED' })) as unknown[];
    expect(out).toHaveLength(501);
    expect(groupBy).toHaveBeenCalledTimes(2);
    for (const c of groupBy.mock.calls) expect((c[0] as { where: { state: string } }).where.state).toBe('PROCESSED');
  });

  it('remote mode: one owner call per chunk, each within the 500 cap, through the real wire', async () => {
    const groupBy = jest.fn<AnyFn>(async (a) => (a as { where: { orgId: { in: string[] } } }).where.orgId.in.map(countRow));
    const call = jsonRemote(ownerHandler({ communication: {}, inboundEventInbox: { groupBy } }));
    const svc = new OwnerDashboardReads({ prisma: {}, remote: { call }, env: { SEPARATION_PORT_OWNER_READ_PLATFORM_REMOTE: 'true' } });
    const out = (await svc.run({ kind: 'inboundCountByOrg', orgIds: ids(1001), states: ['FAILED'], since: d1 })) as unknown[];
    expect(call).toHaveBeenCalledTimes(3);
    expect(out).toHaveLength(1001);
  });

  it('up to 500 ids is still exactly one read (no behaviour change for small portfolios)', async () => {
    const groupBy = jest.fn<AnyFn>(async () => []);
    const svc = new OwnerDashboardReads({ prisma: { communication: {}, inboundEventInbox: { groupBy } }, env: {} });
    await svc.run({ kind: 'inboundCountByOrg', orgIds: ids(500), states: ['FAILED'] });
    expect(groupBy).toHaveBeenCalledTimes(1);
  });

  it('an invalid id anywhere (even in the last chunk) is a 400 with ZERO reads; empty list and an absurd list stay 400', async () => {
    const groupBy = jest.fn<AnyFn>(async () => []);
    const svc = new OwnerDashboardReads({ prisma: { communication: {}, inboundEventInbox: { groupBy } }, env: {} });
    await expect(svc.run({ kind: 'inboundCountByOrg', orgIds: [...ids(900), ''], states: ['FAILED'] })).rejects.toMatchObject({ status: 400 });
    await expect(svc.run({ kind: 'inboundCountByOrg', orgIds: [], states: ['FAILED'] })).rejects.toMatchObject({ status: 400 });
    await expect(svc.run({ kind: 'inboundCountByOrg', orgIds: ids(10_001), states: ['FAILED'] })).rejects.toMatchObject({ status: 400 });
    expect(groupBy).not.toHaveBeenCalled();
  });

  it('one failing chunk fails the whole read closed (503), never a partial result', async () => {
    let n = 0;
    const groupBy = jest.fn<AnyFn>(async () => { if (++n === 2) throw new Error('db down'); return []; });
    const svc = new OwnerDashboardReads({ prisma: { communication: {}, inboundEventInbox: { groupBy } }, env: {} });
    await expect(svc.run({ kind: 'inboundCountByOrg', orgIds: ids(1200), states: ['FAILED'] })).rejects.toBeDefined();
  });
});

describe('F3: dead local removed', () => {
  it('internal-dashboards.service no longer declares the unused operations commWhere', () => {
    const src = readFileSync(resolve(__dirname, 'internal-dashboards.service.ts'), 'utf8');
    // the aggregate at the cost card legitimately keeps its own `commWhere`; the dead operations copy must be gone, so exactly one declaration remains
    expect(src.split('const commWhere =').length - 1).toBe(1);
  });
});
