/**
 * D-73 — the existing OPS-06 support queue board response now carries measured workload, reopen rate
 * and resolution quality (read-only, same ticket scope). Staffing capacity / seasonality / deflection
 * stay UNPROVEN with null claims; customer satisfaction stays UNAVAILABLE (no response source yet).
 * No new route, no flag change: supportOps OFF still refuses before reading any ticket.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import type { AuthUser } from '../common/auth';
import type { PrismaService } from '../prisma/prisma.service';
import type { FlagsService } from '../control-plane/control-plane-public';
import {
  SUPPORT_WORKLOAD_ROW_LIMIT,
  ticketScopeFor,
  ticketScopeWhere,
} from '../ops/ops-public';
import { EnterpriseOpsService } from './enterprise-ops.service';
import { SUPPORT_QUEUES } from './support-ops';
import { zoneReadsOver } from '../prisma/zone-reads.test-support';

const USER = { sub: 'ops_1', roles: ['support'] } as AuthUser;
const HOUR_MS = 60 * 60 * 1000;

type AnyRow = Record<string, any>;

function row(over: AnyRow = {}): AnyRow {
  return {
    id: over.id ?? `t_${Math.random().toString(36).slice(2)}`,
    status: 'OPEN',
    priority: 'NORMAL',
    queue: 'GENERAL',
    assigneeSub: null,
    reopenCount: 0,
    productScope: 'marketplace',
    market: 'EG',
    organizationId: null,
    tenantId: null,
    createdAt: new Date(Date.now() - HOUR_MS),
    updatedAt: new Date(Date.now() - HOUR_MS),
    ...over,
  };
}

function makeFakePrisma(rows: AnyRow[]) {
  const calls: AnyRow[] = [];
  const prisma = {
    controlCenterSupportTicket: {
      findMany: async (args: AnyRow) => {
        calls.push(args);
        const statusIn = args.where?.status?.in as string[] | undefined;
        let out = rows.filter((r) => !statusIn || statusIn.includes(r.status));
        if (args.orderBy?.updatedAt === 'desc') {
          out = [...out].sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
        }
        return out.slice(0, args.take ?? out.length);
      },
    },
  };
  return { prisma: prisma as unknown as PrismaService, calls };
}

function service(rows: AnyRow[]) {
  const fake = makeFakePrisma(rows);
  const svc = new EnterpriseOpsService(fake.prisma, {} as FlagsService, zoneReadsOver(fake.prisma));
  return { svc, calls: fake.calls };
}

describe('D-73 support queue board workload wire', () => {
  let savedEnv: { supportOps?: string; markets?: string };

  beforeAll(() => {
    savedEnv = {
      supportOps: process.env.CONTROL_CENTER_SUPPORT_OPS_ENABLED,
      markets: process.env.CONTROL_CENTER_MARKETS,
    };
  });
  afterAll(() => {
    if (savedEnv.supportOps === undefined) delete process.env.CONTROL_CENTER_SUPPORT_OPS_ENABLED;
    else process.env.CONTROL_CENTER_SUPPORT_OPS_ENABLED = savedEnv.supportOps;
    if (savedEnv.markets === undefined) delete process.env.CONTROL_CENTER_MARKETS;
    else process.env.CONTROL_CENTER_MARKETS = savedEnv.markets;
  });
  beforeEach(() => {
    process.env.CONTROL_CENTER_SUPPORT_OPS_ENABLED = 'true';
    process.env.CONTROL_CENTER_MARKETS = 'EG';
  });

  it('keeps the supportOps gate: OFF refuses before reading any ticket', async () => {
    delete process.env.CONTROL_CENTER_SUPPORT_OPS_ENABLED;
    const { svc, calls } = service([row({ id: 't1' })]);
    await expect(svc.supportQueues(USER)).rejects.toMatchObject({ code: 'FEATURE_DISABLED' });
    expect(calls).toHaveLength(0);
  });

  it('adds measured workload, reopen rate and resolution quality over the same scoped tickets', async () => {
    const rows: AnyRow[] = [
      // 8 clean resolutions (7 RESOLVED + 1 CLOSED).
      ...Array.from({ length: 7 }, (_, i) => row({ id: `clean_r${i}`, status: 'RESOLVED', reopenCount: 0 })),
      row({ id: 'clean_c', status: 'CLOSED', reopenCount: 0 }),
      // 2 reopened tickets: one currently open (1 reopen), one resolved again after 2 reopens.
      row({ id: 'reopen_open', status: 'OPEN', priority: 'HIGH', queue: 'BOOKING', assigneeSub: 'agent_b', reopenCount: 1 }),
      row({ id: 'reopen_resolved', status: 'RESOLVED', queue: 'BOOKING', reopenCount: 2 }),
      // 2 plain active tickets (not ever resolved).
      row({ id: 'active_a', status: 'OPEN', priority: 'HIGH', queue: 'BOOKING', assigneeSub: 'agent_a', reopenCount: 0 }),
      row({ id: 'active_b', status: 'IN_PROGRESS', priority: 'NORMAL', queue: 'PAYMENT', assigneeSub: null, reopenCount: 0 }),
    ];
    const { svc, calls } = service(rows);
    const res = await svc.supportQueues(USER);

    // Existing queue-board shape is preserved.
    expect(res.queues).toEqual([...SUPPORT_QUEUES]);
    expect(res.scope).toEqual({ products: ['marketplace'], markets: ['EG'] });
    expect(res.byQueue.BOOKING.count).toBe(2); // reopen_open + active_a (currently OPEN; reopen_resolved is RESOLVED)
    expect(Object.keys(res.byQueue).sort()).toEqual([...SUPPORT_QUEUES].sort());
    expect(res.byQueue.BOOKING.sla).toHaveProperty('state');

    // D-73 measured workload: the tickets that are actually open, split by queue/priority/assignee.
    expect(res.workload.definitionVersion).toBe('2026-12-19.v1');
    expect(res.workload.basis).toBe('MEASURED_TICKET_ROWS');
    expect(res.workload.sample).toMatchObject({ ticketsRead: 12, truncated: false, complete: true, otherStatusTickets: 0 });
    expect(res.workload.actualWorkload).toMatchObject({
      status: 'MEASURED',
      total: 3,
      open: 2,
      inProgress: 1,
      assigned: 2,
      unassigned: 1,
      highPriority: 2,
    });
    expect(res.workload.actualWorkload.byQueue).toEqual({
      BOOKING: { total: 2, open: 2, inProgress: 0, unassigned: 0, highPriority: 2 },
      PAYMENT: { total: 1, open: 0, inProgress: 1, unassigned: 1, highPriority: 0 },
    });
    expect(res.workload.actualWorkload.byAssignee).toEqual({
      agent_a: { total: 1, highPriority: 1 },
      agent_b: { total: 1, highPriority: 1 },
    });

    // D-73 reopen rate + resolution quality over 10 ever-resolved tickets.
    expect(res.workload.reopen).toMatchObject({
      status: 'MEASURED',
      reopenedTickets: 2,
      reopenEvents: 3,
      everResolvedTickets: 10,
      reopenRate: 0.2,
      sample: 10,
      minSample: 10,
      evidence: 'STORED_REOPEN_COUNT_FORWARD_ONLY',
    });
    expect(res.workload.resolutionQuality).toMatchObject({
      status: 'MEASURED',
      cleanResolvedTickets: 8,
      everResolvedTickets: 10,
      firstPassResolutionRate: 0.8,
      verifiedByCustomer: false,
    });

    // No satisfaction response source is linked to tickets yet: UNAVAILABLE, never zero or invented.
    expect(res.workload.customerSatisfaction).toMatchObject({
      status: 'UNAVAILABLE',
      value: null,
      responses: 0,
      validResponses: 0,
      reason: 'NO_SATISFACTION_RECORDED',
    });

    // No staffing-capacity / seasonality / deflection claim from ticket volume.
    expect(res.workload.staffingCapacity).toMatchObject({ status: 'UNPROVEN', evidenceRequired: true, claim: null });
    expect(res.workload.staffingCapacity.reason).toContain('NO_STAFFING_CAPACITY_EVIDENCE');
    expect(res.workload.seasonality).toMatchObject({ status: 'UNPROVEN', evidenceRequired: true, signal: null });
    expect(res.workload.deflection).toMatchObject({ status: 'UNPROVEN', evidenceRequired: true, rate: null });
    expect(Object.isFrozen(res.workload.staffingCapacity)).toBe(true);

    // Both reads use the caller's ticket scope; the workload read is bounded and only the board read filters status.
    expect(calls).toHaveLength(2);
    const scopeWhere = ticketScopeWhere(ticketScopeFor(USER));
    expect(calls[0]!.where).toEqual({ status: { in: ['OPEN', 'IN_PROGRESS'] }, ...scopeWhere });
    expect(calls[1]!.where).toEqual(scopeWhere);
    expect(calls[1]!.take).toBe(SUPPORT_WORKLOAD_ROW_LIMIT);
    expect(calls[1]!.orderBy).toEqual({ updatedAt: 'desc' });
    expect(calls[1]!.select).toEqual({ id: true, status: true, priority: true, queue: true, assigneeSub: true, reopenCount: true });
  });

  it('reports a row-cap hit as a partial sample instead of presenting an incomplete count as complete', async () => {
    const rows: AnyRow[] = [];
    for (let i = 0; i < SUPPORT_WORKLOAD_ROW_LIMIT - 10; i += 1) rows.push(row({ id: `r${i}`, status: 'RESOLVED', reopenCount: 0 }));
    for (let i = 0; i < 5; i += 1) rows.push(row({ id: `p${i}`, status: 'RESOLVED', reopenCount: 2 }));
    for (let i = 0; i < 5; i += 1) rows.push(row({ id: `o${i}`, status: 'OPEN', reopenCount: 0, queue: 'BOOKING' }));
    expect(rows).toHaveLength(SUPPORT_WORKLOAD_ROW_LIMIT);
    const { svc } = service(rows);
    const res = await svc.supportQueues(USER);
    expect(res.workload.sample).toMatchObject({ ticketsRead: SUPPORT_WORKLOAD_ROW_LIMIT, truncated: true, complete: false });
    expect(res.workload.actualWorkload.status).toBe('PARTIAL_SAMPLE');
    expect(res.workload.actualWorkload.total).toBe(5);
    expect(res.workload.reopen.status).toBe('PARTIAL_SAMPLE');
    expect(res.workload.staffingCapacity.claim).toBeNull();
  });
});
