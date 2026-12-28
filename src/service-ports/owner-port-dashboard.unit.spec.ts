/**
 * P12-31 item 5: owner-side `dashboardRead` registration, `isPortServed` gating, `PortError` mapping and wire format tests.
 * Synthetic values only; both `owner-read-platform` flags stay default OFF.
 */
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { OwnerPortHandlers } from '../service-ports/owner-port-handlers';
import { PortError } from '../service-ports/port-contract';
import { decodeWire } from '../service-ports/port-wire-codec';

const d1 = new Date('2026-12-28T20:00:00.000Z');
const SERVE_FLAG = 'SEPARATION_PORT_OWNER_READ_PLATFORM_SERVE';

type Reg = { port: string; op: string; fn: (i: unknown) => Promise<unknown> };

function setup(opts: { serve?: string; prisma?: unknown; getError?: boolean } = {}) {
  const registered: Reg[] = [];
  const fakeRegistry = { register: (port: string, op: string, fn: (i: unknown) => Promise<unknown>) => { registered.push({ port, op, fn }); } };
  const fakeModuleRef = {
    get: (token: unknown) => {
      if (opts.getError) throw new Error('UnknownElementException');
      const name = (token as { name?: string })?.name;
      if (name === 'PrismaService') return opts.prisma;
      return undefined;
    },
  };
  if (opts.serve === undefined) delete process.env[SERVE_FLAG];
  else process.env[SERVE_FLAG] = opts.serve;
  const handlers = new OwnerPortHandlers(fakeRegistry as never, fakeModuleRef as never, undefined);
  handlers.onModuleInit();
  return registered;
}

describe('OwnerPortHandlers dashboardRead registration and flags OFF default', () => {
  afterEach(() => { delete process.env[SERVE_FLAG]; });

  it('SEPARATION_PORT_OWNER_READ_PLATFORM_SERVE unset (default OFF) or false registers zero dashboardRead and zero PLATFORM zoneRead', () => {
    for (const serve of [undefined, 'false']) {
      const regs = setup({ serve, prisma: { communication: { count: jest.fn() } } });
      expect(regs.filter((r) => r.port === 'owner-read-platform' && r.op === 'dashboardRead')).toHaveLength(0);
      expect(regs.filter((r) => r.port === 'owner-read-platform')).toHaveLength(0);
    }
  });

  it('SERVE=true registers exactly one dashboardRead alongside untouched zoneRead on owner-read-platform, with no write/ownedRead/accessRead on PLATFORM', () => {
    const regs = setup({ serve: 'true', prisma: {} });
    const platformOps = regs.filter((r) => r.port === 'owner-read-platform').map((r) => r.op).sort();
    expect(platformOps).toEqual(['dashboardRead', 'zoneRead']);
    expect(regs.filter((r) => r.port === 'owner-read-provider' || r.port === 'owner-read-marketplace')).toEqual([]);
  });

  it('registered handler answers only via owner in-process PrismaService (never a remote client) and round-trips Dates without payloadEnc', async () => {
    const findFirst = jest.fn<(...args: any[]) => Promise<unknown>>(async () => ({ updatedAt: d1, payloadEnc: 'must-not-leave-owner' }));
    const groupBy = jest.fn<(...args: any[]) => Promise<unknown>>(async () => [{ orgId: 'o1', _count: { _all: 2, _sum: 5 }, payloadEnc: 'must-not-leave-owner' }]);
    const fakePrisma = { communication: { count: jest.fn(async () => 7) }, inboundEventInbox: { findFirst, groupBy } };
    const regs = setup({ serve: 'true', prisma: fakePrisma });
    const fn = regs.find((r) => r.port === 'owner-read-platform' && r.op === 'dashboardRead')!.fn;

    const latestRaw = await fn({ kind: 'inboundLatestUpdatedAt' });
    const wireJson = JSON.stringify(latestRaw);
    expect(wireJson).toContain('"$t":"D"');
    expect(wireJson).not.toContain('payloadEnc');
    expect(wireJson).not.toContain('must-not-leave-owner');
    const decoded = decodeWire(JSON.parse(wireJson) as unknown) as Record<string, unknown>;
    expect(Object.keys(decoded)).toEqual(['updatedAt']);
    expect(decoded.updatedAt).toBeInstanceOf(Date);
    expect((decoded.updatedAt as Date).toISOString()).toBe(d1.toISOString());
    expect(findFirst).toHaveBeenCalledWith({ orderBy: { updatedAt: 'desc' }, select: { updatedAt: true } });

    const countWire = decodeWire(JSON.parse(JSON.stringify(await fn({ kind: 'inboundCountByOrg', orgIds: ['o1'], states: ['PROCESSED'] }))) as unknown);
    expect(countWire).toEqual([{ orgId: 'o1', _count: { _all: 2 } }]);
  });
});

describe('OwnerPortHandlers dashboardRead PortError mapping (never plain unmapped errors)', () => {
  afterEach(() => { delete process.env[SERVE_FLAG]; });

  it('invalid query maps to PortError 400 DASHBOARD_READ_BAD_INPUT without calling any DB delegate and without echoing input values', async () => {
    const count = jest.fn(async () => 1);
    const findFirst = jest.fn(async () => null);
    const regs = setup({ serve: 'true', prisma: { communication: { count }, inboundEventInbox: { findFirst, count: jest.fn() } } });
    const fn = regs.find((r) => r.port === 'owner-read-platform' && r.op === 'dashboardRead')!.fn;
    for (const bad of [
      { kind: 'bogusKind', secretMarker: 'super-secret-org-value' },
      { kind: 'communicationFailedCount', productStartsWith: 'super-secret-org-value', productNotStartsWith: 'x', states: ['FAILED'], createdAtAfter: d1 },
      { kind: 'inboundCountByOrg', orgIds: ['o1'], states: [], where: { payloadEnc: 'x' } },
    ]) {
      try {
        await fn(bad);
        throw new Error('expected handler to reject');
      } catch (e) {
        expect(e).toBeInstanceOf(PortError);
        expect((e as PortError).status).toBe(400);
        expect((e as PortError).code).toBe('DASHBOARD_READ_BAD_INPUT');
        expect((e as Error).message).not.toContain('super-secret-org-value');
        expect((e as { statusCode?: number }).statusCode).toBeUndefined();
      }
    }
    expect(count).not.toHaveBeenCalled();
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('DB failure and malformed answer map to PortError 503 DASHBOARD_READ_UNAVAILABLE with non-echoing message', async () => {
    const regs = setup({
      serve: 'true',
      prisma: {
        communication: { count: jest.fn(async () => { throw new Error('connection refused secret-host detail'); }) },
        inboundEventInbox: { findFirst: jest.fn(async () => ({ updatedAt: 'not-a-date' })), count: jest.fn(async () => null) },
      },
    });
    const fn = regs.find((r) => r.port === 'owner-read-platform' && r.op === 'dashboardRead')!.fn;
    for (const q of [
      { kind: 'communicationFailedCount', productStartsWith: 'kiorly', states: ['FAILED'], createdAtAfter: d1 },
      { kind: 'inboundLatestUpdatedAt' },
      { kind: 'inboundFailedCount', states: ['FAILED'] },
    ]) {
      try {
        await fn(q);
        throw new Error('expected handler to reject');
      } catch (e) {
        expect(e).toBeInstanceOf(PortError);
        expect((e as PortError).status).toBe(503);
        expect((e as PortError).code).toBe('DASHBOARD_READ_UNAVAILABLE');
        expect((e as Error).message).not.toContain('secret-host');
      }
    }
  });

  it('missing or throwing PrismaService binding maps to PortError 503 OWNER_BINDING_UNAVAILABLE before touching query delegates', async () => {
    for (const opts of [{ prisma: undefined }, { getError: true }]) {
      const regs = setup({ serve: 'true', ...opts });
      const fn = regs.find((r) => r.port === 'owner-read-platform' && r.op === 'dashboardRead')!.fn;
      await expect(fn({ kind: 'inboundLatestUpdatedAt' })).rejects.toMatchObject({ status: 503, code: 'OWNER_BINDING_UNAVAILABLE' });
      await expect(fn({ kind: 'inboundLatestUpdatedAt' })).rejects.toBeInstanceOf(PortError);
    }
  });
});
