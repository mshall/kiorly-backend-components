/**
 * P12-31 item 5: RED tests FIRST for typed owner dashboard read op `dashboardRead` on the existing `owner-read-platform` port.
 * Design note: `design/p12-31-dashboard-owner-read-port.md`.
 * Synthetic values only. This file is expected to FAIL on this draft PR (contract/client modules not implemented yet);
 * `tsc --noEmit` passes and non-red gates stay green. No production file is edited by this PR.
 */
import { describe, expect, it, jest } from '@jest/globals';
import { PORT_DEFS } from '../common/ports/port-definitions';
import { encodeWire, decodeWire } from '../service-ports/port-wire-codec';

type Q = Record<string, unknown>;
interface ContractMod {
  DASHBOARD_READ_PORT: string;
  DASHBOARD_READ_OP: string;
  DASHBOARD_READ_ERROR: { BAD_INPUT: string; UNAVAILABLE: string };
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

describe('item 5 contract on existing owner-read-platform port (RED until built)', () => {
  it('adds exactly one non-mutating dashboardRead op to the existing owner-read-platform port with callee SHARED', () => {
    const port = PORT_DEFS['owner-read-platform'];
    expect(port.callee).toBe('SHARED');
    const ops = port.ops as unknown as Record<string, { mutating?: boolean; timeoutMs?: number } | undefined>;
    expect(ops.dashboardRead).toBeDefined();
    expect(ops.dashboardRead?.mutating).toBe(false);
    expect(ops.dashboardRead?.timeoutMs).toBe(5000);
    expect(ops.zoneRead).toBeDefined();
  });

  it('exports the existing port name and op name constants and typed error codes', async () => {
    const c = await loadContract();
    expect(c.DASHBOARD_READ_PORT).toBe('owner-read-platform');
    expect(c.DASHBOARD_READ_OP).toBe('dashboardRead');
    expect(c.DASHBOARD_READ_ERROR).toEqual({ BAD_INPUT: 'DASHBOARD_READ_BAD_INPUT', UNAVAILABLE: 'DASHBOARD_READ_UNAVAILABLE' });
  });

  it('communicationFailedCount builds exact Prisma count args for productEquals without caller where pass-through', async () => {
    const c = await loadContract();
    const q = c.assertDashboardQuery({ kind: 'communicationFailedCount', productEquals: 'brand-a', states: ['FAILED', 'EXPIRED'], createdAtAfter: d0 });
    expect(c.buildDashboardPrismaArgs(q)).toEqual({ where: { product: 'brand-a', state: { in: ['FAILED', 'EXPIRED'] }, createdAt: { gt: d0 } } });
  });

  it('communicationFailedCount builds NOT product filter for productNotEquals', async () => {
    const c = await loadContract();
    const q = c.assertDashboardQuery({ kind: 'communicationFailedCount', productNotEquals: 'brand-a', states: ['FAILED', 'EXPIRED'], createdAtAfter: d0 });
    expect(c.buildDashboardPrismaArgs(q)).toEqual({ where: { NOT: { product: 'brand-a' }, state: { in: ['FAILED', 'EXPIRED'] }, createdAt: { gt: d0 } } });
  });

  it('rejects raw where/include/payload or extra keys and both product selectors together', async () => {
    const c = await loadContract();
    for (const bad of [
      { kind: 'communicationFailedCount', productEquals: 'a', states: ['FAILED'], createdAtAfter: d0, where: { payloadEnc: 'x' } },
      { kind: 'communicationFailedCount', productEquals: 'a', productNotEquals: 'b', states: ['FAILED'], createdAtAfter: d0 },
      { kind: 'communicationFailedCount', states: [], createdAtAfter: d0 },
      { kind: 'communicationFailedCount', productEquals: 'a', states: ['FAILED'], createdAtAfter: 'not-a-date' },
      { kind: 'unknownKind' },
      null,
    ]) {
      expect(() => c.assertDashboardQuery(bad)).toThrow();
    }
  });

  it('returns a defensive copy of query arrays and Dates', async () => {
    const c = await loadContract();
    const states = ['FAILED', 'EXPIRED'];
    const since = new Date(d0.getTime());
    const q = c.assertDashboardQuery({ kind: 'communicationFailedCount', productEquals: 'a', states, createdAtAfter: since });
    states.push('SENT');
    since.setTime(0);
    expect((q.states as string[]).length).toBe(2);
    expect((q.createdAtAfter as Date).getTime()).toBe(d0.getTime());
  });

  it('inboundCountByOrg groupBy args match the 4 customer-success count sites and collapse state string vs in', async () => {
    const c = await loadContract();
    const a = c.assertDashboardQuery({ kind: 'inboundCountByOrg', orgIds: ['o1', 'o2'], states: ['PROCESSED'], since: d0 });
    expect(c.buildDashboardPrismaArgs(a)).toEqual({ by: ['orgId'], where: { orgId: { in: ['o1', 'o2'] }, state: 'PROCESSED', createdAt: { gte: d0 } }, _count: { _all: true } });
    const b = c.assertDashboardQuery({ kind: 'inboundCountByOrg', orgIds: ['o1'], states: ['FAILED', 'DEAD'] });
    expect(c.buildDashboardPrismaArgs(b)).toEqual({ by: ['orgId'], where: { orgId: { in: ['o1'] }, state: { in: ['FAILED', 'DEAD'] } }, _count: { _all: true } });
  });

  it('inboundFirstAtByOrg builds _min groupBy and inboundLatestUpdatedAt builds exact findFirst args', async () => {
    const c = await loadContract();
    const first = c.assertDashboardQuery({ kind: 'inboundFirstAtByOrg', orgIds: ['o1'], state: 'PROCESSED' });
    expect(c.buildDashboardPrismaArgs(first)).toEqual({ by: ['orgId'], where: { orgId: { in: ['o1'] }, state: 'PROCESSED' }, _min: { createdAt: true } });
    const latest = c.assertDashboardQuery({ kind: 'inboundLatestUpdatedAt' });
    expect(c.buildDashboardPrismaArgs(latest)).toEqual({ orderBy: { updatedAt: 'desc' }, select: { updatedAt: true } });
  });

  it('caps orgIds and rejects empty orgIds, non-string state and extra keys on inbound kinds', async () => {
    const c = await loadContract();
    for (const bad of [
      { kind: 'inboundCountByOrg', orgIds: [], states: ['PROCESSED'] },
      { kind: 'inboundCountByOrg', orgIds: ['o1'], states: ['PROCESSED'], _min: { createdAt: true } },
      { kind: 'inboundFirstAtByOrg', orgIds: Array.from({ length: 501 }, (_, i) => `o${i}`) },
      { kind: 'inboundLatestUpdatedAt', select: { payloadEnc: true } },
    ]) expect(() => c.assertDashboardQuery(bad)).toThrow();
  });

  it('runDashboardQueryOnPrisma projects _count/_min into flat safe shapes and strips payloadEnc', async () => {
    const c = await loadContract();
    const groupBy = jest.fn(async () => [{ orgId: 'o1', _count: { _all: 7 }, payloadEnc: 'secret-ciphertext', extra: 1 }]);
    const db = { communication: { count: jest.fn(async () => 5) }, inboundEventInbox: { groupBy } };
    const r = await c.runDashboardQueryOnPrisma(db, { kind: 'inboundCountByOrg', orgIds: ['o1'], states: ['PROCESSED'], since: d0 });
    expect(r).toEqual([{ orgId: 'o1', _count: { _all: 7 } }]);
    expect(JSON.stringify(r)).not.toContain('payloadEnc');
    expect(groupBy).toHaveBeenCalledTimes(1);

    const minDb = { communication: { count: jest.fn() }, inboundEventInbox: { groupBy: jest.fn(async () => [{ orgId: 'o1', _min: { createdAt: d1 } }]) } };
    await expect(c.runDashboardQueryOnPrisma(minDb, { kind: 'inboundFirstAtByOrg', orgIds: ['o1'], state: 'PROCESSED' })).resolves.toEqual([{ orgId: 'o1', _min: { createdAt: d1 } }]);

    const latestDb = { communication: { count: jest.fn() }, inboundEventInbox: { findFirst: jest.fn(async () => ({ updatedAt: d1, payloadEnc: 'x' })) } };
    await expect(c.runDashboardQueryOnPrisma(latestDb, { kind: 'inboundLatestUpdatedAt' })).resolves.toEqual({ updatedAt: d1 });
  });

  it('never returns 0, [] or null on DB error or malformed result — throws typed 503 code', async () => {
    const c = await loadContract();
    const down = { communication: { count: jest.fn(async () => { throw new Error('relation does not exist'); }) }, inboundEventInbox: {} };
    await expect(c.runDashboardQueryOnPrisma(down, { kind: 'communicationFailedCount', productEquals: 'a', states: ['FAILED'], createdAtAfter: d0 })).rejects.toMatchObject({ status: 503, code: 'DASHBOARD_READ_UNAVAILABLE' });
    for (const badVal of [null, -1, 1.5, '3']) {
      const badDb = { communication: { count: jest.fn(async () => badVal) }, inboundEventInbox: {} };
      await expect(c.runDashboardQueryOnPrisma(badDb, { kind: 'communicationFailedCount', productEquals: 'a', states: ['FAILED'], createdAtAfter: d0 })).rejects.toMatchObject({ status: 503, code: 'DASHBOARD_READ_UNAVAILABLE' });
    }
    const malformedRows = { communication: { count: jest.fn() }, inboundEventInbox: { groupBy: jest.fn(async () => [{ orgId: 'o1' }]) } };
    await expect(c.runDashboardQueryOnPrisma(malformedRows, { kind: 'inboundCountByOrg', orgIds: ['o1'], states: ['PROCESSED'] })).rejects.toMatchObject({ status: 503 });
  });

  it('legitimate empty groupBy [] and null findFirst for latest timestamp are valid answers, never conflated with errors', async () => {
    const c = await loadContract();
    const db = { communication: { count: jest.fn(async () => 0) }, inboundEventInbox: { groupBy: jest.fn(async () => []), findFirst: jest.fn(async () => null) } };
    await expect(c.runDashboardQueryOnPrisma(db, { kind: 'inboundCountByOrg', orgIds: ['o1'], states: ['PROCESSED'] })).resolves.toEqual([]);
    await expect(c.runDashboardQueryOnPrisma(db, { kind: 'inboundLatestUpdatedAt' })).resolves.toBeNull();
    expect(c.assertDashboardResult('communicationFailedCount', 0)).toBe(0);
  });

  it('Date results round-trip through the real wire codec as Date instances', () => {
    const wire = JSON.parse(JSON.stringify(encodeWire({ updatedAt: d1 }))) as unknown;
    const back = decodeWire(wire) as { updatedAt: unknown };
    expect(back.updatedAt).toBeInstanceOf(Date);
    expect((back.updatedAt as Date).toISOString()).toBe(d1.toISOString());
  });
});

describe('OwnerDashboardReads local/remote switch and fail-closed behavior (RED until built)', () => {
  const remoteEnv = { SEPARATION_PORT_OWNER_READ_PLATFORM_REMOTE: 'true' };
  function localPrismaSpy() {
    return { communication: { count: jest.fn(async () => 4) }, inboundEventInbox: { count: jest.fn(async () => 3) } };
  }

  it('default OFF stays local: local delegate called, remote never called even if injected', async () => {
    const { OwnerDashboardReads } = await loadClient();
    const prisma = localPrismaSpy();
    const call = jest.fn(async () => 99);
    const svc = new OwnerDashboardReads({ prisma, remote: { call }, env: {} });
    const q = { kind: 'communicationFailedCount', productEquals: 'a', states: ['FAILED', 'EXPIRED'], createdAtAfter: d0 };
    await expect(svc.run(q)).resolves.toBe(4);
    expect(prisma.communication.count).toHaveBeenCalledTimes(1);
    expect(call).not.toHaveBeenCalled();
  });

  it('REMOTE on: calls owner-read-platform/dashboardRead on remote and never touches local delegate', async () => {
    const { OwnerDashboardReads } = await loadClient();
    const prisma = localPrismaSpy();
    const call = jest.fn(async (_port: string, _op: string, _input: unknown) => 42);
    const svc = new OwnerDashboardReads({ prisma, remote: { call }, env: remoteEnv });
    const q = { kind: 'communicationFailedCount', productEquals: 'a', states: ['FAILED', 'EXPIRED'], createdAtAfter: d0 };
    await expect(svc.run(q)).resolves.toBe(42);
    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0]![0]).toBe('owner-read-platform');
    expect(call.mock.calls[0]![1]).toBe('dashboardRead');
    expect(prisma.communication.count).not.toHaveBeenCalled();
  });

  it('REMOTE on without bound remote client fails closed 503 and never falls back to local Prisma', async () => {
    const { OwnerDashboardReads } = await loadClient();
    const prisma = localPrismaSpy();
    const svc = new OwnerDashboardReads({ prisma, env: remoteEnv });
    await expect(svc.run({ kind: 'communicationFailedCount', productEquals: 'a', states: ['FAILED'], createdAtAfter: d0 })).rejects.toMatchObject({ status: 503, code: 'DASHBOARD_READ_UNAVAILABLE' });
    expect(prisma.communication.count).not.toHaveBeenCalled();
  });

  it('owner unreachable / timeout / 5xx rejects to typed 503 and never falls back to local or empty value', async () => {
    const { OwnerDashboardReads } = await loadClient();
    const prisma = localPrismaSpy();
    for (const err of [new Error('timeout'), Object.assign(new Error('503'), { status: 503 })]) {
      const call = jest.fn(async () => { throw err; });
      const svc = new OwnerDashboardReads({ prisma, remote: { call }, env: remoteEnv });
      await expect(svc.run({ kind: 'inboundLatestUpdatedAt' })).rejects.toMatchObject({ status: 503, code: 'DASHBOARD_READ_UNAVAILABLE' });
    }
    expect(prisma.inboundEventInbox.count).not.toHaveBeenCalled();
  });

  it('malformed owner answer (null count or unprojected row with payloadEnc) is rejected or stripped to exact keys, never trusted', async () => {
    const { OwnerDashboardReads } = await loadClient();
    const prisma = localPrismaSpy();
    const nullCall = jest.fn(async () => null);
    const svc1 = new OwnerDashboardReads({ prisma, remote: { call: nullCall }, env: remoteEnv });
    await expect(svc1.run({ kind: 'communicationFailedCount', productEquals: 'a', states: ['FAILED'], createdAtAfter: d0 })).rejects.toMatchObject({ status: 503 });
    const dirtyCall = jest.fn(async () => ({ updatedAt: d1, payloadEnc: 'x' }));
    const svc2 = new OwnerDashboardReads({ prisma, remote: { call: dirtyCall }, env: remoteEnv });
    const r = await svc2.run({ kind: 'inboundLatestUpdatedAt' });
    expect(JSON.stringify(r)).not.toContain('payloadEnc');
  });

  it('invalid boolean value for remote flag fails closed 503 rather than silently reading local', async () => {
    const { OwnerDashboardReads } = await loadClient();
    const prisma = localPrismaSpy();
    const svc = new OwnerDashboardReads({ prisma, env: { SEPARATION_PORT_OWNER_READ_PLATFORM_REMOTE: 'yes' } });
    await expect(svc.run({ kind: 'inboundLatestUpdatedAt' })).rejects.toMatchObject({ status: 503 });
    expect(prisma.inboundEventInbox.count).not.toHaveBeenCalled();
  });
});
