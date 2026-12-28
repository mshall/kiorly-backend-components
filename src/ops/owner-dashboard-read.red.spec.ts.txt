/**
 * P12-31 item 5: RED tests FIRST for typed owner dashboard read op `dashboardRead` on the existing `owner-read-platform` port.
 * Design note (revision 3: B1-B6 plus DeepSeek rev-2 F1-F4 red pins): `design/p12-31-dashboard-owner-read-port.md`.
 * Synthetic values only. Expected to FAIL on this draft PR (contract/client/handler not implemented yet); `tsc --noEmit` passes.
 * No production file is edited by this PR.
 */
import { describe, expect, it, jest } from '@jest/globals';
import { PORT_DEFS } from '../common/ports/port-definitions';
import { isPortRemote } from '../common/ports/port-config';
import { encodeWire, decodeWire } from '../service-ports/port-wire-codec';
import { OwnerPortHandlers } from '../service-ports/owner-port-handlers';

type Q = Record<string, unknown>;
interface ContractMod {
  DASHBOARD_READ_PORT: string;
  DASHBOARD_READ_OP: string;
  DASHBOARD_READ_ERROR: { BAD_INPUT: string; UNAVAILABLE: string };
  dashboardReadRemoteMode: (env?: Record<string, string | undefined>) => boolean;
  assertDashboardQuery: (q: unknown) => Q;
  buildDashboardPrismaArgs: (q: Q) => Q;
  runDashboardQueryOnPrisma: (db: unknown, q: unknown) => Promise<unknown>;
  assertDashboardResult: (kind: string, value: unknown) => unknown;
}
interface ClientInstance {
  run: (q: Q) => Promise<unknown>;
}
interface ClientMod {
  OwnerDashboardReads: new (deps: { prisma: unknown; remote?: { call: (port: string, op: string, input: unknown) => Promise<unknown> }; env?: Record<string, string | undefined> }) => ClientInstance;
}

async function loadContract(): Promise<ContractMod> {
  const p = '../common/ports/dashboard-read-port';
  try { return (await import(p)) as unknown as ContractMod; } catch { throw new Error('RED (expected on design PR): src/common/ports/dashboard-read-port.ts is not implemented yet'); }
}
async function loadClient(): Promise<ClientMod> {
  const p = './owner-dashboard-reads';
  try { return (await import(p)) as unknown as ClientMod; } catch { throw new Error('RED (expected on design PR): src/ops/owner-dashboard-reads.ts is not implemented yet'); }
}

const d1 = new Date('2026-12-28T20:00:00.000Z');
const d0 = new Date('2026-12-28T19:00:00.000Z');
const commQ = { kind: 'communicationFailedCount', productStartsWith: 'kiorly', states: ['FAILED', 'EXPIRED'], createdAtAfter: d0 };

describe('item 5 contract on existing owner-read-platform port (RED until built)', () => {
  it('adds dashboardRead (non-mutating, 5000 ms) alongside zoneRead on owner-read-platform with callee SHARED', () => {
    const port = PORT_DEFS['owner-read-platform'];
    expect(port.callee).toBe('SHARED');
    const ops = port.ops as unknown as Record<string, { mutating?: boolean; timeoutMs?: number; durable?: boolean } | undefined>;
    expect(ops.dashboardRead).toBeDefined();
    expect(ops.dashboardRead?.mutating).toBe(false);
    expect(ops.dashboardRead?.timeoutMs).toBe(5000);
    expect(ops.dashboardRead?.durable).toBeUndefined();
    expect(ops.zoneRead).toBeDefined();
  });

  it('exports port/op constants and typed error codes (400 BAD_INPUT, 503 UNAVAILABLE)', async () => {
    const c = await loadContract();
    expect(c.DASHBOARD_READ_PORT).toBe('owner-read-platform');
    expect(c.DASHBOARD_READ_OP).toBe('dashboardRead');
    expect(c.DASHBOARD_READ_ERROR).toEqual({ BAD_INPUT: 'DASHBOARD_READ_BAD_INPUT', UNAVAILABLE: 'DASHBOARD_READ_UNAVAILABLE' });
  });

  it('B2: communicationFailedCount builds startsWith prefix args matching live KIORLY_PRODUCT (never string equality)', async () => {
    const c = await loadContract();
    const a = c.assertDashboardQuery({ kind: 'communicationFailedCount', productStartsWith: 'kiorly', states: ['FAILED', 'EXPIRED'], createdAtAfter: d0 });
    expect(c.buildDashboardPrismaArgs(a)).toEqual({ where: { product: { startsWith: 'kiorly' }, state: { in: ['FAILED', 'EXPIRED'] }, createdAt: { gt: d0 } } });
    const b = c.assertDashboardQuery({ kind: 'communicationFailedCount', productNotStartsWith: 'kiorly', states: ['FAILED', 'EXPIRED'], createdAtAfter: d0 });
    expect(c.buildDashboardPrismaArgs(b)).toEqual({ where: { NOT: { product: { startsWith: 'kiorly' } }, state: { in: ['FAILED', 'EXPIRED'] }, createdAt: { gt: d0 } } });
  });

  it('rejects raw where/include/payload keys, both prefix selectors or neither, and bad limits', async () => {
    const c = await loadContract();
    for (const bad of [
      { ...commQ, where: { payloadEnc: 'x' } },
      { ...commQ, productNotStartsWith: 'kiorly' },
      { kind: 'communicationFailedCount', states: ['FAILED'], createdAtAfter: d0 },
      { ...commQ, productStartsWith: '' },
      { ...commQ, productStartsWith: 'x'.repeat(101) },
      { ...commQ, states: [] },
      { ...commQ, states: Array.from({ length: 11 }, (_, i) => `S${i}`) },
      { ...commQ, states: [123] },
      { ...commQ, createdAtAfter: 'not-a-date' },
      { ...commQ, createdAtAfter: undefined },
      { ...commQ, createdAtAfter: new Date(NaN) },
      { ...commQ, productEquals: 'kiorly' },
      { kind: 'communicationFailedCount', productStartsWith: 'kiorly', createdAtAfter: d0 },
      { kind: 'unknownKind' },
      null,
    ]) expect(() => c.assertDashboardQuery(bad)).toThrow();
  });

  it('returns defensive copies of arrays and Dates', async () => {
    const c = await loadContract();
    const states = ['FAILED', 'EXPIRED'];
    const since = new Date(d0.getTime());
    const q = c.assertDashboardQuery({ ...commQ, states, createdAtAfter: since });
    states.push('SENT');
    since.setTime(0);
    expect((q.states as string[]).length).toBe(2);
    expect((q.createdAtAfter as Date).getTime()).toBe(d0.getTime());
  });

  it('inboundCountByOrg groupBy args: length-1 state scalar, length>=2 in, optional since', async () => {
    const c = await loadContract();
    const a = c.assertDashboardQuery({ kind: 'inboundCountByOrg', orgIds: ['o1', 'o2'], states: ['PROCESSED'], since: d0 });
    expect(c.buildDashboardPrismaArgs(a)).toEqual({ by: ['orgId'], where: { orgId: { in: ['o1', 'o2'] }, state: 'PROCESSED', createdAt: { gte: d0 } }, _count: { _all: true } });
    const b = c.assertDashboardQuery({ kind: 'inboundCountByOrg', orgIds: ['o1'], states: ['FAILED', 'DEAD'] });
    expect(c.buildDashboardPrismaArgs(b)).toEqual({ by: ['orgId'], where: { orgId: { in: ['o1'] }, state: { in: ['FAILED', 'DEAD'] } }, _count: { _all: true } });
    for (const bad of [
      { kind: 'inboundCountByOrg', orgIds: [], states: ['PROCESSED'] },
      { kind: 'inboundCountByOrg', orgIds: ['o1'], states: ['PROCESSED'], _min: { createdAt: true } },
      { kind: 'inboundCountByOrg', orgIds: ['o'.repeat(129)], states: ['PROCESSED'] },
      { kind: 'inboundCountByOrg', orgIds: ['o1'], states: ['PROCESSED'], since: new Date(NaN) },
      { kind: 'inboundCountByOrg', orgIds: ['o1'], states: ['x'.repeat(41)] },
      { kind: 'inboundCountByOrg', orgIds: ['o1'], states: ['PROCESSED', 123] },
      { kind: 'inboundCountByOrg', orgIds: ['o1'] },
      { kind: 'inboundCountByOrg', orgIds: ['o1'], states: Array.from({ length: 11 }, (_, i) => `S${i}`) },
    ]) expect(() => c.assertDashboardQuery(bad)).toThrow();
  });

  it('inboundFirstAtByOrg builds _min groupBy and inboundLatestUpdatedAt builds exact findFirst args', async () => {
    const c = await loadContract();
    const first = c.assertDashboardQuery({ kind: 'inboundFirstAtByOrg', orgIds: ['o1'], state: 'PROCESSED' });
    expect(c.buildDashboardPrismaArgs(first)).toEqual({ by: ['orgId'], where: { orgId: { in: ['o1'] }, state: 'PROCESSED' }, _min: { createdAt: true } });
    const latest = c.assertDashboardQuery({ kind: 'inboundLatestUpdatedAt' });
    expect(c.buildDashboardPrismaArgs(latest)).toEqual({ orderBy: { updatedAt: 'desc' }, select: { updatedAt: true } });
    for (const bad of [
      { kind: 'inboundFirstAtByOrg', orgIds: ['o1'], extra: 1 },
      { kind: 'inboundFirstAtByOrg', orgIds: ['o1'], where: { orgId: 'o1' } },
      { kind: 'inboundLatestUpdatedAt', extra: 1 },
    ]) expect(() => c.assertDashboardQuery(bad)).toThrow();
  });

  it('B1: fifth kind inboundFailedCount covers executive-dashboard inboundEventInbox.count by state', async () => {
    const c = await loadContract();
    const multi = c.assertDashboardQuery({ kind: 'inboundFailedCount', states: ['FAILED', 'DEAD'] });
    expect(c.buildDashboardPrismaArgs(multi)).toEqual({ where: { state: { in: ['FAILED', 'DEAD'] } } });
    const one = c.assertDashboardQuery({ kind: 'inboundFailedCount', states: ['FAILED'] });
    expect(c.buildDashboardPrismaArgs(one)).toEqual({ where: { state: 'FAILED' } });
    expect(() => c.assertDashboardQuery({ kind: 'inboundFailedCount', states: [] })).toThrow();
    expect(() => c.assertDashboardQuery({ kind: 'inboundFailedCount', states: ['FAILED'], orgIds: ['o1'] })).toThrow();
    const db = { communication: { count: jest.fn() }, inboundEventInbox: { count: jest.fn(async (_a?: unknown) => 0) } };
    await expect(c.runDashboardQueryOnPrisma(db, { kind: 'inboundFailedCount', states: ['FAILED', 'DEAD'] })).resolves.toBe(0);
    expect(db.inboundEventInbox.count).toHaveBeenCalledWith({ where: { state: { in: ['FAILED', 'DEAD'] } } });
    expect(db.communication.count).not.toHaveBeenCalled();
    for (const bad of [
      { kind: 'inboundFailedCount', states: ['x'.repeat(41)] },
      { kind: 'inboundFailedCount', states: [123] },
      { kind: 'inboundFailedCount' },
      { kind: 'inboundFailedCount', states: Array.from({ length: 11 }, (_, i) => `S${i}`) },
    ]) expect(() => c.assertDashboardQuery(bad)).toThrow();
    const badDb = { communication: { count: jest.fn() }, inboundEventInbox: { count: jest.fn(async () => null) } };
    await expect(c.runDashboardQueryOnPrisma(badDb, { kind: 'inboundFailedCount', states: ['FAILED'] })).rejects.toMatchObject({ status: 503, code: 'DASHBOARD_READ_UNAVAILABLE' });
    const downDb = { communication: { count: jest.fn() }, inboundEventInbox: { count: jest.fn(async () => { throw new Error('db down'); }) } };
    await expect(c.runDashboardQueryOnPrisma(downDb, { kind: 'inboundFailedCount', states: ['FAILED'] })).rejects.toMatchObject({ status: 503 });
  });

  it('runDashboardQueryOnPrisma projects exact Prisma-shaped keys and strips payloadEnc/over-returned keys', async () => {
    const c = await loadContract();
    const db = {
      communication: { count: jest.fn() },
      inboundEventInbox: {
        groupBy: jest.fn(async (args: { _count?: unknown }) => args && args._count ? [{ orgId: 'o1', _count: { _all: 7, _sum: 99 }, payloadEnc: 'ciphertext' }] : [{ orgId: 'o1', _min: { createdAt: d1, _avg: 1 }, payloadEnc: 'ciphertext' }]),
        findFirst: jest.fn(async () => ({ updatedAt: d1, payloadEnc: 'x' })),
      },
    };
    const r = await c.runDashboardQueryOnPrisma(db, { kind: 'inboundCountByOrg', orgIds: ['o1'], states: ['PROCESSED'] }) as Array<Q>;
    expect(Object.keys(r[0]!).sort()).toEqual(['_count', 'orgId']);
    expect(Object.keys(r[0]!._count as Q)).toEqual(['_all']);
    expect(r).toEqual([{ orgId: 'o1', _count: { _all: 7 } }]);
    const lr = await c.runDashboardQueryOnPrisma(db, { kind: 'inboundLatestUpdatedAt' }) as Q;
    expect(Object.keys(lr)).toEqual(['updatedAt']);
    expect(lr.updatedAt).toBeInstanceOf(Date);
    const fr = await c.runDashboardQueryOnPrisma(db, { kind: 'inboundFirstAtByOrg', orgIds: ['o1'] }) as Array<Q>;
    expect(fr).toEqual([{ orgId: 'o1', _min: { createdAt: d1 } }]);
    expect(Object.keys(fr[0]!).sort()).toEqual(['_min', 'orgId']);
    expect(Object.keys(fr[0]!._min as Q)).toEqual(['createdAt']);
  });

  it('result validator: valid 0/[]/null and null _min.createdAt pass; null count, non-Date times, missing _count fail 503', async () => {
    const c = await loadContract();
    expect(c.assertDashboardResult('communicationFailedCount', 0)).toBe(0);
    expect(c.assertDashboardResult('inboundCountByOrg', [])).toEqual([]);
    expect(c.assertDashboardResult('inboundLatestUpdatedAt', null)).toBeNull();
    expect(c.assertDashboardResult('inboundFirstAtByOrg', [{ orgId: 'o1', _min: { createdAt: null } }])).toEqual([{ orgId: 'o1', _min: { createdAt: null } }]);
    for (const [kind, bad] of [
      ['communicationFailedCount', null], ['inboundFailedCount', -1], ['inboundFailedCount', 1.5], ['inboundFailedCount', '3'],
      ['inboundCountByOrg', [{ orgId: 'o1' }]],
      ['inboundCountByOrg', [{ orgId: 123, _count: { _all: 1 } }]],
      ['inboundCountByOrg', [{ orgId: 'o1', _count: { _all: -1 } }]],
      ['inboundCountByOrg', [{ orgId: 'o1', _count: { _all: 1.5 } }]],
      ['inboundFirstAtByOrg', [{ orgId: 'o1', _min: { createdAt: '2026-12-28' } }]],
      ['inboundFirstAtByOrg', [{ orgId: 'o1', _min: {} }]],
      ['inboundFirstAtByOrg', [{ orgId: 'o1', _min: { createdAt: new Date(NaN) } }]],
      ['inboundFirstAtByOrg', [{ orgId: 'o1', _min: null }]],
      ['inboundFirstAtByOrg', [{ orgId: 'o1' }]],
      ['inboundLatestUpdatedAt', { updatedAt: null }], ['inboundLatestUpdatedAt', {}], ['inboundLatestUpdatedAt', { updatedAt: 'string' }],
      ['inboundLatestUpdatedAt', { updatedAt: new Date(NaN) }], ['inboundLatestUpdatedAt', 'not-an-object'], ['inboundLatestUpdatedAt', 42], ['inboundLatestUpdatedAt', []],
    ] as Array<[string, unknown]>) {
      expect(() => c.assertDashboardResult(kind, bad)).toThrow();
    }
  });

  it('Date-bearing results survive wire encode + JSON wire() + decode round-trip as Date instances', async () => {
    const c = await loadContract();
    const wire = JSON.parse(JSON.stringify(encodeWire({ updatedAt: d1, rows: [{ orgId: 'o1', _min: { createdAt: d1 } }] }))) as unknown;
    const back = decodeWire(wire) as Q;
    expect((back.updatedAt as Date)).toBeInstanceOf(Date);
    expect(c.assertDashboardResult('inboundLatestUpdatedAt', back)).toEqual({ updatedAt: d1 });
  });

  it('B4: OwnerPortHandlers registers dashboardRead under _SERVE on owner-read-platform and returns encodeWire-tagged output', async () => {
    const { DASHBOARD_READ_ERROR } = await loadContract();
    const registered: Array<{ port: string; op: string; fn: (i: unknown) => Promise<unknown> }> = [];
    const fakePrisma = { communication: { count: jest.fn(async () => 3) }, inboundEventInbox: { findFirst: jest.fn(async () => ({ updatedAt: d1, payloadEnc: 'secret' })) } };
    const fakeRegistry = { register: (port: string, op: string, fn: (i: unknown) => Promise<unknown>) => { registered.push({ port, op, fn }); } };
    const fakeModuleRef = { get: (token: unknown) => { if ((token as { name?: string })?.name === 'PrismaService') return fakePrisma; return undefined; } };
    const prev = process.env.SEPARATION_PORT_OWNER_READ_PLATFORM_SERVE;
    process.env.SEPARATION_PORT_OWNER_READ_PLATFORM_SERVE = 'true';
    try {
      const handlers = new OwnerPortHandlers(fakeRegistry as never, fakeModuleRef as never, undefined);
      handlers.onModuleInit();
    } finally {
      if (prev === undefined) delete process.env.SEPARATION_PORT_OWNER_READ_PLATFORM_SERVE; else process.env.SEPARATION_PORT_OWNER_READ_PLATFORM_SERVE = prev;
    }
    const dash = registered.filter((r) => r.op === 'dashboardRead' && r.port === 'owner-read-platform');
    expect(dash).toHaveLength(1);
    const wireOut = JSON.parse(JSON.stringify(await dash[0]!.fn({ kind: 'inboundLatestUpdatedAt' }))) as unknown;
    expect(JSON.stringify(wireOut)).toContain('"$t":"D"');
    const decoded = decodeWire(wireOut);
    expect(c_assertShape(decoded, d1)).toBe(true);
    fakePrisma.communication.count.mockClear(); fakePrisma.inboundEventInbox.findFirst.mockClear();
    await expect(dash[0]!.fn({ kind: 'bogusKind' })).rejects.toMatchObject({ status: 400, code: DASHBOARD_READ_ERROR.BAD_INPUT });
    expect(fakePrisma.communication.count).not.toHaveBeenCalled();
    expect(fakePrisma.inboundEventInbox.findFirst).not.toHaveBeenCalled();
  });

  it('B4 handler pins missing PrismaService -> 503 OWNER_BINDING_UNAVAILABLE and DB/malformed -> 503 DASHBOARD_READ_UNAVAILABLE PortError', async () => {
    const prev = process.env.SEPARATION_PORT_OWNER_READ_PLATFORM_SERVE;
    process.env.SEPARATION_PORT_OWNER_READ_PLATFORM_SERVE = 'true';
    const build = (getImpl: () => unknown) => {
      const registered: Array<{ port: string; op: string; fn: (i: unknown) => Promise<unknown> }> = [];
      const fakeRegistry = { register: (port: string, op: string, fn: (i: unknown) => Promise<unknown>) => { registered.push({ port, op, fn }); } };
      try {
        const handlers = new OwnerPortHandlers(fakeRegistry as never, { get: getImpl } as never, undefined);
        handlers.onModuleInit();
      } finally {
        if (prev === undefined) delete process.env.SEPARATION_PORT_OWNER_READ_PLATFORM_SERVE; else process.env.SEPARATION_PORT_OWNER_READ_PLATFORM_SERVE = prev;
      }
      const dash = registered.filter((r) => r.op === 'dashboardRead' && r.port === 'owner-read-platform');
      expect(dash).toHaveLength(1);
      return dash[0]!.fn;
    };
    try {
      const fnUndef = build(() => undefined);
      await expect(fnUndef({ kind: 'inboundLatestUpdatedAt' })).rejects.toMatchObject({ status: 503, code: 'OWNER_BINDING_UNAVAILABLE' });
      const fnThrow = build(() => { throw new Error('UnknownDependenciesException'); });
      await expect(fnThrow({ kind: 'inboundLatestUpdatedAt' })).rejects.toMatchObject({ status: 503, code: 'OWNER_BINDING_UNAVAILABLE' });
      const dbErr = { communication: { count: jest.fn() }, inboundEventInbox: { findFirst: jest.fn(async () => { throw new Error('db down'); }) } };
      const fnDbErr = build(() => dbErr);
      await expect(fnDbErr({ kind: 'inboundLatestUpdatedAt' })).rejects.toMatchObject({ status: 503, code: 'DASHBOARD_READ_UNAVAILABLE' });
      const dbBad = { communication: { count: jest.fn() }, inboundEventInbox: { findFirst: jest.fn(async () => ({ updatedAt: 'not-a-date' })) } };
      const fnDbBad = build(() => dbBad);
      await expect(fnDbBad({ kind: 'inboundLatestUpdatedAt' })).rejects.toMatchObject({ status: 503, code: 'DASHBOARD_READ_UNAVAILABLE' });
    } finally {
      if (prev === undefined) delete process.env.SEPARATION_PORT_OWNER_READ_PLATFORM_SERVE; else process.env.SEPARATION_PORT_OWNER_READ_PLATFORM_SERVE = prev;
    }
  });
});

function c_assertShape(v: unknown, d: Date): boolean {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return Object.keys(o).length === 1 && o.updatedAt instanceof Date && (o.updatedAt as Date).toISOString() === d.toISOString() && !('payloadEnc' in o);
}

describe('OwnerDashboardReads strict mode, validation boundary and remote fail-closed policy (RED until built)', () => {
  const remoteEnv = { SEPARATION_PORT_OWNER_READ_PLATFORM_REMOTE: 'true' };
  function localPrismaSpy() {
    return { communication: { count: jest.fn(async () => 4) }, inboundEventInbox: { count: jest.fn(async () => 3), findFirst: jest.fn(async () => null) } };
  }

  it('default OFF local path calls local delegate, ignores remote, and local DB errors become typed 503', async () => {
    const { OwnerDashboardReads } = await loadClient();
    const prisma = localPrismaSpy();
    const call = jest.fn(async () => 99);
    const svc = new OwnerDashboardReads({ prisma, remote: { call }, env: {} });
    await expect(svc.run({ ...commQ, productStartsWith: 'x' })).resolves.toBe(4);
    expect(prisma.communication.count).toHaveBeenCalledTimes(1);
    expect(call).not.toHaveBeenCalled();
    const downDb = { communication: { count: jest.fn(async () => { throw new Error('local db fail'); }) }, inboundEventInbox: {} };
    const svcDown = new OwnerDashboardReads({ prisma: downDb, env: {} });
    await expect(svcDown.run({ ...commQ, productStartsWith: 'x' })).rejects.toMatchObject({ status: 503, code: 'DASHBOARD_READ_UNAVAILABLE' });
    const badPrisma = localPrismaSpy();
    const badRemote = jest.fn(async () => 1);
    const badQ = new OwnerDashboardReads({ prisma: badPrisma, remote: { call: badRemote }, env: {} });
    await expect(badQ.run({ kind: 'bad' })).rejects.toMatchObject({ status: 400, code: 'DASHBOARD_READ_BAD_INPUT' });
    expect(badPrisma.communication.count).not.toHaveBeenCalled();
    expect(badPrisma.inboundEventInbox.count).not.toHaveBeenCalled();
    expect(badPrisma.inboundEventInbox.findFirst).not.toHaveBeenCalled();
    expect(badRemote).not.toHaveBeenCalled();
  });

  it('REMOTE on: validates query FIRST (400 with 0 remote calls on bad input), calls remote with normalized copied query, and returns projected result', async () => {
    const { OwnerDashboardReads } = await loadClient();
    const prisma = localPrismaSpy();
    const call = jest.fn(async (_port: string, _op: string, _input: unknown) => ({ updatedAt: d1, payloadEnc: 'extra' }));
    const svc = new OwnerDashboardReads({ prisma, remote: { call }, env: remoteEnv });
    await expect(svc.run({ ...commQ, extra: 1 })).rejects.toMatchObject({ status: 400, code: 'DASHBOARD_READ_BAD_INPUT' });
    expect(call).not.toHaveBeenCalled();
    expect(prisma.communication.count).not.toHaveBeenCalled();
    expect(prisma.inboundEventInbox.findFirst).not.toHaveBeenCalled();
    const dIn = new Date(d0.getTime());
    const stIn = ['FAILED', 'EXPIRED'];
    const qDate = { kind: 'communicationFailedCount', productStartsWith: 'kiorly', states: stIn, createdAtAfter: dIn };
    const callComm = jest.fn(async (_port: string, _op: string, _input: unknown) => 12);
    const svcComm = new OwnerDashboardReads({ prisma, remote: { call: callComm }, env: remoteEnv });
    await expect(svcComm.run(qDate)).resolves.toBe(12);
    const a3 = callComm.mock.calls[0]![2] as Q;
    expect(a3).toEqual({ kind: 'communicationFailedCount', productStartsWith: 'kiorly', states: ['FAILED', 'EXPIRED'], createdAtAfter: d0 });
    expect(a3.createdAtAfter).toBeInstanceOf(Date);
    expect(a3.createdAtAfter).not.toBe(dIn);
    expect(a3.states).not.toBe(stIn);
    stIn.push('SENT'); dIn.setTime(0);
    expect((a3.states as string[]).length).toBe(2);
    expect((a3.createdAtAfter as Date).getTime()).toBe(d0.getTime());
    const r = await svc.run({ kind: 'inboundLatestUpdatedAt' }) as Q;
    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0]![0]).toBe('owner-read-platform');
    expect(call.mock.calls[0]![1]).toBe('dashboardRead');
    expect(call.mock.calls[0]![2]).toEqual({ kind: 'inboundLatestUpdatedAt' });
    expect(Object.keys(r)).toEqual(['updatedAt']);
    expect(prisma.inboundEventInbox.findFirst).not.toHaveBeenCalled();
  });

  it('B5: EVERY remote rejection (incl. owner 400, 404 PORT_NOT_SERVED, 403, 409, 501) maps to 503 DASHBOARD_READ_UNAVAILABLE with zero local fallback', async () => {
    const { OwnerDashboardReads } = await loadClient();
    for (const rej of [
      { status: 400, code: 'DASHBOARD_READ_BAD_INPUT' },
      { status: 404, code: 'PORT_NOT_SERVED' },
      { status: 403, code: 'CALLER_NOT_ALLOWED' },
      { status: 409, code: 'IDEMPOTENCY_KEY_REUSED' },
      { status: 501, code: 'PORT_OP_NOT_WIRED' },
      Object.assign(new Error('timeout'), { code: 'PORT_TIMEOUT' }),
      new Error('unknown failure'),
    ]) {
      const prisma = localPrismaSpy();
      const call = jest.fn(async () => { throw rej; });
      const svc = new OwnerDashboardReads({ prisma, remote: { call }, env: remoteEnv });
      await expect(svc.run(commQ)).rejects.toMatchObject({ status: 503, code: 'DASHBOARD_READ_UNAVAILABLE' });
      expect(prisma.communication.count).not.toHaveBeenCalled();
    }
  });

  it('REMOTE on without remote or malformed/null-count answers fails closed 503 (never local or 0)', async () => {
    const { OwnerDashboardReads } = await loadClient();
    const prisma = localPrismaSpy();
    const svc = new OwnerDashboardReads({ prisma, env: remoteEnv });
    await expect(svc.run(commQ)).rejects.toMatchObject({ status: 503, code: 'DASHBOARD_READ_UNAVAILABLE' });
    const nullRemote = jest.fn(async () => null);
    const svc2 = new OwnerDashboardReads({ prisma, remote: { call: nullRemote }, env: remoteEnv });
    await expect(svc2.run(commQ)).rejects.toMatchObject({ status: 503, code: 'DASHBOARD_READ_UNAVAILABLE' });
    expect(prisma.communication.count).not.toHaveBeenCalled();
  });

  it('B3: strict flag parser rejects invalid values (yes, 1, ture) to 503 with 0 DB/remote calls, including under global KIORLY_PORT_TRANSPORT=http', async () => {
    const { OwnerDashboardReads } = await loadClient();
    for (const bad of ['yes', '1', 'ture']) {
      for (const globalTransport of [undefined, 'http']) {
        const env: Record<string, string | undefined> = { SEPARATION_PORT_OWNER_READ_PLATFORM_REMOTE: bad, KIORLY_SERVICE_ROLE: 'marketplace' };
        if (globalTransport) env.KIORLY_PORT_TRANSPORT = globalTransport;
        const prisma = localPrismaSpy();
        const call = jest.fn(async () => 1);
        const svc = new OwnerDashboardReads({ prisma, remote: { call }, env });
        await expect(svc.run(commQ)).rejects.toMatchObject({ status: 503, code: 'DASHBOARD_READ_UNAVAILABLE' });
        expect(prisma.communication.count).not.toHaveBeenCalled();
        expect(call).not.toHaveBeenCalled();
      }
    }
  });

  it('B3: strict mode semantics for false / unset under global http match documented rules', async () => {
    const c = await loadContract();
    const httpEnv = { KIORLY_PORT_TRANSPORT: 'http', KIORLY_SERVICE_ROLE: 'marketplace' };
    expect(c.dashboardReadRemoteMode({ ...httpEnv, SEPARATION_PORT_OWNER_READ_PLATFORM_REMOTE: 'false' })).toBe(false);
    expect(c.dashboardReadRemoteMode({ ...httpEnv })).toBe(isPortRemote('owner-read-platform', httpEnv));
    expect(c.dashboardReadRemoteMode({})).toBe(false);
    expect(c.dashboardReadRemoteMode({ SEPARATION_PORT_OWNER_READ_PLATFORM_REMOTE: ' TRUE ' })).toBe(true);
  });

  it('B3 client boundary: explicit false under KIORLY_PORT_TRANSPORT=http runs local and never calls remote', async () => {
    const { OwnerDashboardReads } = await loadClient();
    const prisma = localPrismaSpy();
    const call = jest.fn(async () => 99);
    const env = { SEPARATION_PORT_OWNER_READ_PLATFORM_REMOTE: 'false', KIORLY_PORT_TRANSPORT: 'http', KIORLY_SERVICE_ROLE: 'marketplace' };
    const svc = new OwnerDashboardReads({ prisma, remote: { call }, env });
    await expect(svc.run(commQ)).resolves.toBe(4);
    expect(prisma.communication.count).toHaveBeenCalledTimes(1);
    expect(call).not.toHaveBeenCalled();
  });
});
