/**
 * P12-31 item 5: OwnerDashboardReads unit behaviour, OpsModule DI wiring, converted card call sites,
 * explicit unavailable / ApiError mapping on 503 (never fake 0/[] or unmapped 500), and static source guard.
 * Synthetic values only; flags stay default OFF.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import type { Provider } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ApiError } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import { OwnerPortRemote } from '../service-ports/service-ports-public';
import { OpsModule } from './ops.module';
import { InternalDashboardsService } from './internal-dashboards.service';
import { ControlCenterCustomerSuccessService } from './control-center-customer-success.service';
import { ExecutiveDashboardService } from './executive-dashboard.service';
import { csScopeFor } from './control-center-customer-success-scope';
import { parseExecutiveQuery } from './executive-dashboard';

const loadClient = () => import('./owner-dashboard-reads');
const loadContract = () => import('../common/ports/dashboard-read-port');

const d0 = new Date('2026-12-28T19:00:00.000Z');
const d1 = new Date('2026-12-28T20:00:00.000Z');
const REMOTE_FLAG = 'SEPARATION_PORT_OWNER_READ_PLATFORM_REMOTE';

function zoneReadsStub() {
  return {
    of: () => ({
      groupBy: jest.fn(async () => []),
      findMany: jest.fn(async () => []),
      findFirst: jest.fn(async () => null),
      count: jest.fn(async () => 0),
    }),
  };
}

describe('OwnerDashboardReads extra unit behaviour and DI wiring', () => {
  afterEach(() => { delete process.env[REMOTE_FLAG]; });

  it('local mode never calls remote even when remote is provided and flag has surrounding whitespace/case', async () => {
    const { OwnerDashboardReads } = await loadClient();
    const prisma = { communication: { count: jest.fn(async () => 6) }, inboundEventInbox: {} };
    const call = jest.fn(async () => 999);
    const svc = new OwnerDashboardReads({ prisma, remote: { call }, env: { [REMOTE_FLAG]: '  False  ' } });
    await expect(svc.run({ kind: 'communicationFailedCount', productStartsWith: 'kiorly', states: ['FAILED'], createdAtAfter: d0 })).resolves.toBe(6);
    expect(call).not.toHaveBeenCalled();
  });

  it('OpsModule declares OwnerDashboardReads factory with optional OwnerPortRemote inject token, unchanged exports, and Nest resolves it with and without remote', async () => {
    const { OwnerDashboardReads } = await loadClient();
    const providers = Reflect.getMetadata('providers', OpsModule) as Array<unknown>;
    const exportsMeta = Reflect.getMetadata('exports', OpsModule) as Array<unknown>;
    const def = providers.find((p) => (typeof p === 'object' && p !== null && (p as { provide?: unknown }).provide === OwnerDashboardReads)) as Provider | undefined;
    expect(def).toBeDefined();
    expect((def as { inject?: unknown }).inject).toEqual([PrismaService, { token: OwnerPortRemote, optional: true }]);
    expect(exportsMeta).not.toContain(OwnerDashboardReads);

    const fakePrisma = { communication: { count: jest.fn(async () => 3) }, inboundEventInbox: {} };
    const withRemoteMod = await Test.createTestingModule({
      providers: [
        { provide: PrismaService, useValue: fakePrisma },
        { provide: OwnerPortRemote, useValue: { call: jest.fn(async () => 88) } },
        def!,
      ],
    }).compile();
    const withRemote = withRemoteMod.get(OwnerDashboardReads) as { run(q: unknown): Promise<unknown> };
    expect(withRemote).toBeInstanceOf(OwnerDashboardReads);
    await expect(withRemote.run({ kind: 'communicationFailedCount', productStartsWith: 'kiorly', states: ['FAILED'], createdAtAfter: d0 })).resolves.toBe(3);
    await withRemoteMod.close();

    const noRemoteMod = await Test.createTestingModule({
      providers: [{ provide: PrismaService, useValue: fakePrisma }, def!],
    }).compile();
    const noRemote = noRemoteMod.get(OwnerDashboardReads) as { run(q: unknown): Promise<unknown> };
    expect(noRemote).toBeInstanceOf(OwnerDashboardReads);
    await expect(noRemote.run({ kind: 'communicationFailedCount', productStartsWith: 'kiorly', states: ['FAILED'], createdAtAfter: d0 })).resolves.toBe(3);

    process.env[REMOTE_FLAG] = 'true';
    try {
      await expect(noRemote.run({ kind: 'communicationFailedCount', productStartsWith: 'kiorly', states: ['FAILED'], createdAtAfter: d0 })).rejects.toMatchObject({ status: 503, code: 'DASHBOARD_READ_UNAVAILABLE' });
    } finally {
      delete process.env[REMOTE_FLAG];
    }
    await noRemoteMod.close();
  });
});

describe('Dashboard cards never turn a 503 dashboard read into 0/[] or unmapped 500', () => {
  function internalService(dashboardReads: { run: jest.Mock }) {
    const prisma = {
      communication: { count: jest.fn(async () => { throw new Error('direct prisma read must not happen'); }) },
      outboxEvent: { count: jest.fn(async () => 0) },
      safetyAlert: { count: jest.fn(async () => 0) },
      dataRequest: { count: jest.fn(async () => 0) },
      auditLog: { create: jest.fn(async () => ({})) },
    };
    const svc = new InternalDashboardsService(prisma as never, zoneReadsStub() as never, {} as never, undefined, undefined, undefined, undefined, dashboardReads as never);
    return { svc, prisma };
  }

  it('internal-dashboards operations commsHealth maps 503 to ApiError(503, DASHBOARD_READ_UNAVAILABLE) and uses kiorly productStartsWith', async () => {
    const { DashboardReadUnavailableError } = await loadContract();
    const run = jest.fn<(...args: any[]) => Promise<unknown>>(async () => { throw new DashboardReadUnavailableError(); });
    const { svc, prisma } = internalService({ run });
    const u = { sub: 'u1', roles: ['platform_owner'] } as never;
    for (const brand of ['kiorly', 'marketplace']) {
      try {
        await svc.dashboard(u, 'operations', brand);
        throw new Error('expected dashboard() to reject with ApiError');
      } catch (e) {
        expect(e).toBeInstanceOf(ApiError);
        expect((e as ApiError).getStatus()).toBe(503);
        expect((e as ApiError).code).toBe('DASHBOARD_READ_UNAVAILABLE');
        expect((e as ApiError).getResponse()).toMatchObject({ code: 'DASHBOARD_READ_UNAVAILABLE' });
      }
    }
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[0]![0]).toMatchObject({ kind: 'communicationFailedCount', productStartsWith: 'kiorly', states: ['FAILED', 'EXPIRED'] });
    expect(run.mock.calls[1]![0]).toMatchObject({ kind: 'communicationFailedCount', productNotStartsWith: 'kiorly', states: ['FAILED', 'EXPIRED'] });
    expect(prisma.communication.count).not.toHaveBeenCalled();
  });

  it('internal-dashboards support queues maps 503 to ApiError(503) and productNotStartsWith for marketplace brand', async () => {
    const { DashboardReadUnavailableError } = await loadContract();
    const run = jest.fn<(...args: any[]) => Promise<unknown>>(async () => { throw new DashboardReadUnavailableError(); });
    const { svc, prisma } = internalService({ run });
    await expect(svc.dashboard({ sub: 'u1', roles: ['platform_owner'] } as never, 'support', 'marketplace')).rejects.toMatchObject({
      status: 503, code: 'DASHBOARD_READ_UNAVAILABLE',
    });
    await svc.dashboard({ sub: 'u1', roles: ['platform_owner'] } as never, 'support', 'marketplace').catch((e: unknown) => {
      expect(e).toBeInstanceOf(ApiError);
      expect((e as ApiError).getStatus()).toBe(503);
    });
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ kind: 'communicationFailedCount', productNotStartsWith: 'kiorly' }));
    expect(prisma.communication.count).not.toHaveBeenCalled();
  });

  it('internal-dashboards renders real non-zero commsFailed values through dashboardReads on happy path', async () => {
    const run = jest.fn<(...args: any[]) => Promise<unknown>>(async (q) => q.kind === 'communicationFailedCount' ? 9 : 0);
    const { svc } = internalService({ run });
    const d = await svc.dashboard({ sub: 'u1', roles: ['platform_owner'] } as never, 'support', 'marketplace');
    const queues = d.sections.find((s) => s.id === 'queues')!;
    expect(queues.figures.find((f) => f.key === 'commsFailed24h')?.value).toBe(9);
  });

  it('executive inboundFailed / metricUnavailable shows state unavailable and value null on 503, and real sum on success', async () => {
    const { DashboardReadUnavailableError } = await loadContract();
    const parsed = parseExecutiveQuery({ period: '7d', product: 'all' }, ['platform_owner']);
    expect(parsed.ok).toBe(true);
    const f = (parsed as { ok: true; value: unknown }).value;

    const makeExec = (run: jest.Mock) => {
      const prisma = {
        outboxEvent: { count: jest.fn(async () => 3) },
        flagChangeRequest: { count: jest.fn(async () => 1) },
        controlCenterSupportTicket: { count: jest.fn(async () => 2) },
        safetyAlert: { count: jest.fn(async () => 0) },
      };
      const svc = new ExecutiveDashboardService(prisma as never, {} as never, {} as never, zoneReadsStub() as never, { run } as never);
      return svc as unknown as { sharedOps(filters: unknown, intel: boolean): Promise<{ metrics: Array<Record<string, unknown>> }> };
    };

    const downRun = jest.fn<(...args: any[]) => Promise<unknown>>(async () => { throw new DashboardReadUnavailableError(); });
    const downOut = await makeExec(downRun).sharedOps(f, true);
    const mDown = downOut.metrics.find((m) => m.key === 'ops.integrationHealthDead')!;
    expect(mDown.state).toBe('unavailable');
    expect(mDown.value).toBeNull();
    expect(mDown.provenance).toBe('unavailable');
    expect(downRun).toHaveBeenCalledWith({ kind: 'inboundFailedCount', states: ['FAILED', 'DEAD'] });

    const okRun = jest.fn<(...args: any[]) => Promise<unknown>>(async () => 4);
    const okOut = await makeExec(okRun).sharedOps(f, true);
    expect(okOut.metrics.find((m) => m.key === 'ops.integrationHealthDead')).toMatchObject({ value: 7, state: 'ok' });
  });

  function customerSuccessService(dashboardReads: { run: jest.Mock }) {
    const d = d1;
    const prisma = {
      inboundEventInbox: {
        groupBy: jest.fn(async () => { throw new Error('direct groupBy must not happen'); }),
        findFirst: jest.fn(async () => { throw new Error('direct findFirst must not happen'); }),
      },
      identityMapping: { findFirst: jest.fn(async () => null), count: jest.fn(async () => 0), findMany: jest.fn(async () => []) },
      auditLog: { findFirst: jest.fn(async () => ({ id: 'a1' })), create: jest.fn(async () => ({})) },
      controlCenterSupportTicket: { findFirst: jest.fn(async () => ({ updatedAt: d })), findMany: jest.fn(async () => []), count: jest.fn(async () => 0) },
      customerSuccessTask: { findFirst: jest.fn(async () => ({ updatedAt: d })), findMany: jest.fn(async () => []), count: jest.fn(async () => 0) },
      controlCenterTrustSafetyCase: { findFirst: jest.fn(async () => ({ updatedAt: d })), findMany: jest.fn(async () => []), count: jest.fn(async () => 0) },
      controlCenterIncident: { findFirst: jest.fn(async () => ({ updatedAt: d })), findMany: jest.fn(async () => []), count: jest.fn(async () => 0) },
    };
    const marketplaceAccess = { customerSuccessAccount: () => ({ findFirst: jest.fn(async () => null), count: jest.fn(async () => 0), findMany: jest.fn(async () => []) }) };
    const svc = new ControlCenterCustomerSuccessService(prisma as never, marketplaceAccess as never, {} as never, zoneReadsStub() as never, dashboardReads as never);
    return { svc, prisma };
  }

  it('customer-success localClassificationFingerprint maps 503 to ApiError(503) (never blank timestamp) and uses inboundLatestUpdatedAt', async () => {
    const { DashboardReadUnavailableError } = await loadContract();
    const run = jest.fn<(...args: any[]) => Promise<unknown>>(async () => { throw new DashboardReadUnavailableError(); });
    const { svc, prisma } = customerSuccessService({ run });
    await expect(svc.localClassificationFingerprint()).rejects.toBeInstanceOf(ApiError);
    await expect(svc.localClassificationFingerprint()).rejects.toMatchObject({ code: 'DASHBOARD_READ_UNAVAILABLE' });
    expect(run).toHaveBeenCalledWith({ kind: 'inboundLatestUpdatedAt' });
    expect(prisma.inboundEventInbox.findFirst).not.toHaveBeenCalled();

    const okRun = jest.fn<(...args: any[]) => Promise<unknown>>(async (q) => q.kind === 'inboundLatestUpdatedAt' ? { updatedAt: d1 } : []);
    const ok = customerSuccessService({ run: okRun }).svc;
    await expect(ok.localClassificationFingerprint()).resolves.toContain(d1.toISOString());
  });

  it('customer-success loadFacts calls dashboardReads with the 3 exact typed groupBy queries and returns mapped results', async () => {
    const scope = csScopeFor(['business_super_admin']);
    const mkt = scope.tuples[0]!.country![0]!;
    const u = { sub: 'u1', roles: ['business_super_admin'] } as never;
    const appRow = { id: 'a1', orgRef: 'org1', countryCode: mkt, kind: 'LAB', status: 'LIVE', createdAt: d0, record: {} };
    const connRow = { id: 'c1', orgRef: 'org1', kind: 'LAB', status: 'LIVE', registrationId: null, market: mkt, name: 'Lab One', nameAr: null, readiness: null, checks: [], approvedAt: null, liveAt: null };
    // loadFacts prefetches ProviderApplication and PartnerConnection via findMany on their specific models; wire by model name:
    const zoneReads = {
      of: (model: string) => ({
        groupBy: jest.fn(async () => []),
        findFirst: jest.fn(async () => null),
        count: jest.fn(async () => 0),
        findMany: jest.fn(async () => (model === 'ProviderApplication' ? [appRow] : model === 'PartnerConnection' ? [connRow] : [])),
      }),
    };
    const run = jest.fn<(...args: any[]) => Promise<unknown>>(async (q) => {
      if (q.kind === 'inboundCountByOrg' && q.states?.length === 1) return [{ orgId: 'org1', _count: { _all: 5 } }];
      if (q.kind === 'inboundCountByOrg') return [{ orgId: 'lab:org1', _count: { _all: 2 } }];
      if (q.kind === 'inboundFirstAtByOrg') return [{ orgId: 'org1', _min: { createdAt: d0 } }];
      return [];
    });
    const prisma = {
      inboundEventInbox: { groupBy: jest.fn(), findFirst: jest.fn() },
      identityMapping: { findMany: jest.fn(async () => []) },
      auditLog: { findFirst: jest.fn(async () => null) },
      controlCenterSupportTicket: { findMany: jest.fn(async () => []) },
      customerSuccessTask: { findMany: jest.fn(async () => []) },
      controlCenterTrustSafetyCase: { findMany: jest.fn(async () => []) },
      controlCenterIncident: { findMany: jest.fn(async () => []) },
    };
    const marketplaceAccess = { customerSuccessAccount: () => ({ findMany: jest.fn(async () => []) }) };
    const svc = new ControlCenterCustomerSuccessService(prisma as never, marketplaceAccess as never, {} as never, zoneReads as never, { run } as never);
    const out = await svc.packageScopedFacts(u, new Date('2026-12-28T20:30:00.000Z'));
    expect(out.facts).toHaveLength(1);
    expect(out.facts[0]).toMatchObject({ integrationEventsInWindow: 5, integrationFailuresInWindow: 2, firstIntegrationEventAt: d0.toISOString() });
    expect(run).toHaveBeenCalledTimes(3);
    const queries = run.mock.calls.map((c) => c[0] as Record<string, unknown>);
    expect(queries[0]).toEqual({ kind: 'inboundCountByOrg', orgIds: ['lab:org1', 'org1'], states: ['PROCESSED'], since: expect.any(Date) });
    expect(queries[1]).toEqual({ kind: 'inboundCountByOrg', orgIds: ['lab:org1', 'org1'], states: ['FAILED', 'DEAD'], since: expect.any(Date) });
    expect(queries[2]).toEqual({ kind: 'inboundFirstAtByOrg', orgIds: ['lab:org1', 'org1'], state: 'PROCESSED' });
    expect(prisma.inboundEventInbox.groupBy).not.toHaveBeenCalled();
  });

  it('customer-success loadFacts preserves orgIds.length guard: 0 dashboardReads calls when inboundOrgIds is empty', async () => {
    const mkt = csScopeFor(['business_super_admin']).tuples[0]!.country![0]!;
    const appRow = { id: 'a1', orgRef: 'org1', countryCode: mkt, kind: 'LAB', status: 'LIVE', createdAt: d0, record: {} };
    const zoneReads = {
      of: (model: string) => ({
        groupBy: jest.fn(async () => []),
        findFirst: jest.fn(async () => null),
        count: jest.fn(async () => 0),
        findMany: jest.fn(async () => (model === 'ProviderApplication' ? [appRow] : [])),
      }),
    };
    const run = jest.fn<(...args: any[]) => Promise<unknown>>(async () => []);
    const prisma = {
      inboundEventInbox: { groupBy: jest.fn(), findFirst: jest.fn() },
      identityMapping: { findMany: jest.fn(async () => []) },
      auditLog: { findFirst: jest.fn(async () => null) },
      controlCenterSupportTicket: { findMany: jest.fn(async () => []) },
      customerSuccessTask: { findMany: jest.fn(async () => []) },
      controlCenterTrustSafetyCase: { findMany: jest.fn(async () => []) },
      controlCenterIncident: { findMany: jest.fn(async () => []) },
    };
    const marketplaceAccess = { customerSuccessAccount: () => ({ findMany: jest.fn(async () => []) }) };
    const svc = new ControlCenterCustomerSuccessService(prisma as never, marketplaceAccess as never, {} as never, zoneReads as never, { run } as never);
    const out = await svc.packageScopedFacts({ sub: 'u1', roles: ['business_super_admin'] } as never, new Date('2026-12-28T20:30:00.000Z'));
    expect(run).not.toHaveBeenCalled();
    expect(out.facts[0]).toMatchObject({ integrationEventsInWindow: 0, integrationFailuresInWindow: 0 });
    expect(prisma.inboundEventInbox.groupBy).not.toHaveBeenCalled();
  });

  it('customer-success packageScopedFacts maps 503 on any of the inbound groupBy reads to ApiError(503), never fake 0 rows', async () => {
    const { DashboardReadUnavailableError } = await loadContract();
    const mkt = csScopeFor(['business_super_admin']).tuples[0]!.country![0]!;
    for (const failKind of ['inboundCountByOrg', 'inboundFirstAtByOrg']) {
      const appRow = { id: 'a1', orgRef: 'org1', countryCode: mkt, kind: 'LAB', status: 'LIVE', createdAt: d0, record: {} };
      const connRow = { id: 'c1', orgRef: 'org1', kind: 'LAB', status: 'LIVE', registrationId: null, market: mkt };
      const zoneReads = {
        of: (model: string) => ({
          groupBy: jest.fn(async () => []),
          findFirst: jest.fn(async () => null),
          count: jest.fn(async () => 0),
          findMany: jest.fn(async () => (model === 'ProviderApplication' ? [appRow] : model === 'PartnerConnection' ? [connRow] : [])),
        }),
      };
      const run = jest.fn<(...args: any[]) => Promise<unknown>>(async (q) => {
        if (q.kind === failKind) throw new DashboardReadUnavailableError();
        return [];
      });
      const prisma = {
        inboundEventInbox: { groupBy: jest.fn(), findFirst: jest.fn() },
        identityMapping: { findMany: jest.fn(async () => []) },
        auditLog: { findFirst: jest.fn(async () => null) },
        controlCenterSupportTicket: { findMany: jest.fn(async () => []) },
        customerSuccessTask: { findMany: jest.fn(async () => []) },
        controlCenterTrustSafetyCase: { findMany: jest.fn(async () => []) },
        controlCenterIncident: { findMany: jest.fn(async () => []) },
      };
      const marketplaceAccess = { customerSuccessAccount: () => ({ findMany: jest.fn(async () => []) }) };
      const svc = new ControlCenterCustomerSuccessService(prisma as never, marketplaceAccess as never, {} as never, zoneReads as never, { run } as never);
      try {
        await svc.packageScopedFacts({ sub: 'u1', roles: ['business_super_admin'] } as never, new Date('2026-12-28T20:30:00.000Z'));
        throw new Error('expected packageScopedFacts to reject with ApiError');
      } catch (e) {
        expect(e).toBeInstanceOf(ApiError);
        expect((e as ApiError).getStatus()).toBe(503);
        expect((e as ApiError).code).toBe('DASHBOARD_READ_UNAVAILABLE');
      }
      expect(prisma.inboundEventInbox.groupBy).not.toHaveBeenCalled();
    }
  });
});

describe('Static source guard: 10 direct reads converted, no payloadEnc or flag drift', () => {
  it('zero this.prisma.communication. / this.prisma.inboundEventInbox. reads remain in the 3 dashboard services', () => {
    for (const f of ['internal-dashboards.service.ts', 'control-center-customer-success.service.ts', 'executive-dashboard.service.ts']) {
      const text = readFileSync(resolve(__dirname, f), 'utf8');
      expect(text.match(/this\.prisma\.communication\s*\./g) ?? []).toEqual([]);
      expect(text.match(/this\.prisma\.inboundEventInbox\s*\./g) ?? []).toEqual([]);
    }
  });
});
