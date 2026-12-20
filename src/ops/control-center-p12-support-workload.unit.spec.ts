/**
 * D-73 — reopen counting on the existing masked support-ticket PATCH (no new route).
 * A resolved/closed ticket moved back to OPEN/IN_PROGRESS atomically increments the persisted
 * reopenCount and records it on the existing ticket-update audit; every other status move does not.
 * In-memory fake of the Prisma delegates touched by ControlCenterP12Service.patchTicket (no DB).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import type { AuthUser } from '../common/auth';
import type { PrismaService } from '../prisma/prisma.service';
import { ControlCenterP12Service } from './control-center-p12.service';
import { zoneReadsOver } from '../prisma/zone-reads.test-support';

const USER = { sub: 'user_support', roles: ['support'] } as AuthUser;
const DAY_MS = 24 * 60 * 60 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms);

type AnyRow = Record<string, any>;

function makeState() {
  return {
    tickets: new Map<string, AnyRow>(),
    audits: [] as AnyRow[],
  };
}
type FakeState = ReturnType<typeof makeState>;

function makeFakePrisma(state: FakeState) {
  return {
    opsStaffContact: { updateMany: async () => ({ count: 0 }) },
    auditLog: {
      create: async ({ data }: AnyRow) => {
        state.audits.push(data);
        return data;
      },
    },
    controlCenterSupportTicket: {
      findUnique: async ({ where }: AnyRow) => state.tickets.get(where.id) ?? null,
      update: async ({ where, data }: AnyRow) => {
        const row = state.tickets.get(where.id);
        if (!row) throw new Error('ticket missing');
        for (const [key, value] of Object.entries(data as AnyRow)) {
          if (value && typeof value === 'object' && !(value instanceof Date) && 'increment' in (value as AnyRow)) {
            row[key] = (typeof row[key] === 'number' ? row[key] : 0) + Number((value as AnyRow).increment);
          } else {
            row[key] = value;
          }
        }
        row.updatedAt = new Date();
        return { ...row };
      },
    },
  };
}

function seedTicket(state: FakeState, over: AnyRow = {}): AnyRow {
  const id = over.id ?? `t_${state.tickets.size + 1}`;
  const row: AnyRow = {
    id,
    ref: null,
    subject: 'Booking state looks wrong',
    status: 'OPEN',
    priority: 'NORMAL',
    market: 'EG',
    productScope: 'marketplace',
    organizationId: null,
    tenantId: null,
    assigneeSub: null,
    createdBy: 'user_support',
    note: null,
    createdAt: ago(2 * DAY_MS),
    updatedAt: ago(2 * DAY_MS),
    resolvedAt: null,
    queue: 'GENERAL',
    escalationTier: 1,
    escalatedAt: null,
    firstResponseAt: null,
    rootCauseCode: null,
    rootCauseTaxonomyVersion: null,
    reopenCount: 0,
    ...over,
  };
  state.tickets.set(id, row);
  return row;
}

function setup() {
  const state = makeState();
  const prisma = makeFakePrisma(state);
  const svc = new ControlCenterP12Service(prisma as unknown as PrismaService, zoneReadsOver(prisma));
  return { state, svc };
}

const lastAudit = (state: FakeState) => state.audits[state.audits.length - 1];

describe('D-73 reopen counting on support ticket PATCH', () => {
  let savedEnv: { adminWrites?: string; markets?: string };

  beforeAll(() => {
    // Only the existing capability + pilot-market env; no gate is weakened (the invalid/scope cases stay refused).
    savedEnv = { adminWrites: process.env.CONTROL_CENTER_ADMIN_WRITES_ENABLED, markets: process.env.CONTROL_CENTER_MARKETS };
    process.env.CONTROL_CENTER_ADMIN_WRITES_ENABLED = 'true';
    process.env.CONTROL_CENTER_MARKETS = 'EG';
  });
  afterAll(() => {
    if (savedEnv.adminWrites === undefined) delete process.env.CONTROL_CENTER_ADMIN_WRITES_ENABLED;
    else process.env.CONTROL_CENTER_ADMIN_WRITES_ENABLED = savedEnv.adminWrites;
    if (savedEnv.markets === undefined) delete process.env.CONTROL_CENTER_MARKETS;
    else process.env.CONTROL_CENTER_MARKETS = savedEnv.markets;
  });
  beforeEach(() => {
    process.env.CONTROL_CENTER_ADMIN_WRITES_ENABLED = 'true';
    process.env.CONTROL_CENTER_MARKETS = 'EG';
  });

  it('RESOLVED → IN_PROGRESS increments reopenCount once, clears resolvedAt and audits the reopen', async () => {
    const { state, svc } = setup();
    const resolvedAt = ago(60 * 60 * 1000);
    seedTicket(state, { id: 't_reopen', status: 'RESOLVED', resolvedAt, reopenCount: 0 });
    const out = await svc.patchTicket(USER, 't_reopen', { status: 'in_progress' });
    expect(out.status).toBe('IN_PROGRESS');
    expect(out.reopenCount).toBe(1);
    expect(out.resolvedAt).toBeNull();
    expect(state.tickets.get('t_reopen')!.reopenCount).toBe(1);
    expect(lastAudit(state)).toMatchObject({
      action: 'internal.support_ticket_updated',
      resource: 'control-center',
      resourceId: 't_reopen',
      metadata: { status: 'IN_PROGRESS', reopened: true, reopenCount: 1 },
    });
  });

  it('CLOSED → OPEN is a reopen and a second reopen accumulates to 2', async () => {
    const { state, svc } = setup();
    seedTicket(state, { id: 't_closed', status: 'CLOSED', resolvedAt: ago(DAY_MS), reopenCount: 0 });
    const first = await svc.patchTicket(USER, 't_closed', { status: 'OPEN' });
    expect(first.reopenCount).toBe(1);
    expect(lastAudit(state).metadata).toMatchObject({ reopened: true, reopenCount: 1 });
    // Re-resolving is not a reopen and must not reset the counter.
    const resolved = await svc.patchTicket(USER, 't_closed', { status: 'RESOLVED' });
    expect(resolved.reopenCount).toBe(1);
    expect(resolved.resolvedAt).toBeInstanceOf(Date);
    expect(lastAudit(state).metadata).not.toHaveProperty('reopened');
    // Another reopen increments from the stored value.
    const second = await svc.patchTicket(USER, 't_closed', { status: 'IN_PROGRESS' });
    expect(second.reopenCount).toBe(2);
    expect(lastAudit(state).metadata).toMatchObject({ reopened: true, reopenCount: 2 });
  });

  it('normal moves and non-status patches never increment reopenCount', async () => {
    const { state, svc } = setup();
    seedTicket(state, { id: 't_open', status: 'OPEN', reopenCount: 0 });
    const progress = await svc.patchTicket(USER, 't_open', { status: 'IN_PROGRESS' });
    expect(progress.reopenCount).toBe(0);
    expect(lastAudit(state).metadata).not.toHaveProperty('reopened');
    const resolved = await svc.patchTicket(USER, 't_open', { status: 'RESOLVED' });
    expect(resolved.reopenCount).toBe(0);
    const closed = await svc.patchTicket(USER, 't_open', { status: 'CLOSED' });
    expect(closed.reopenCount).toBe(0);
    // RESOLVED → RESOLVED and CLOSED → CLOSED are not reopens either.
    const resolvedAgain = await svc.patchTicket(USER, 't_open', { status: 'RESOLVED' });
    expect(resolvedAgain.reopenCount).toBe(0);
    const closedAgain = await svc.patchTicket(USER, 't_open', { status: 'CLOSED' });
    expect(closedAgain.reopenCount).toBe(0);
    // A note-only patch on a resolved ticket is not a reopen.
    seedTicket(state, { id: 't_resolved', status: 'RESOLVED', resolvedAt: ago(1000), reopenCount: 0 });
    const noteOnly = await svc.patchTicket(USER, 't_resolved', { note: 'Synthetic note' });
    expect(noteOnly.reopenCount).toBe(0);
    expect(noteOnly.status).toBe('RESOLVED');
    expect(lastAudit(state).metadata).not.toHaveProperty('reopened');
  });

  it('reopening a legacy ticket whose stored counter is absent starts from 0 and yields 1', async () => {
    const { state, svc } = setup();
    const row = seedTicket(state, { id: 't_legacy', status: 'RESOLVED', resolvedAt: ago(1000) });
    delete row.reopenCount; // row created before D-73 migration (column default 0 in DB)
    const out = await svc.patchTicket(USER, 't_legacy', { status: 'OPEN' });
    expect(out.reopenCount).toBe(1);
    expect(lastAudit(state).metadata).toMatchObject({ reopened: true, reopenCount: 1 });
  });

  it('keeps the existing gates: invalid status is refused before any write, and out-of-scope stays 404', async () => {
    const { state, svc } = setup();
    seedTicket(state, { id: 't_bad', status: 'RESOLVED', reopenCount: 0 });
    await expect(svc.patchTicket(USER, 't_bad', { status: 'PENDING' })).rejects.toMatchObject({ code: 'STATUS_INVALID' });
    expect(state.tickets.get('t_bad')!.status).toBe('RESOLVED');
    expect(state.tickets.get('t_bad')!.reopenCount).toBe(0);
    expect(state.audits).toHaveLength(0);

    seedTicket(state, { id: 't_other_scope', status: 'RESOLVED', reopenCount: 0, productScope: 'business' });
    await expect(svc.patchTicket(USER, 't_other_scope', { status: 'OPEN' })).rejects.toMatchObject({ code: 'TICKET_NOT_FOUND' });
    expect(state.tickets.get('t_other_scope')!.status).toBe('RESOLVED');
    expect(state.tickets.get('t_other_scope')!.reopenCount).toBe(0);
    expect(lastAudit(state)).toMatchObject({ action: 'internal.support_ticket_denied', resourceId: 't_other_scope' });
  });

  it('a set status alongside another field (assignee) still counts the reopen once', async () => {
    const { state, svc } = setup();
    seedTicket(state, { id: 't_multi', status: 'RESOLVED', resolvedAt: ago(1000), reopenCount: 1 });
    // Self-assignment is allowed without a role/scope lookup (assigneeSub === caller sub).
    const out = await svc.patchTicket(USER, 't_multi', { status: 'OPEN', assigneeSub: USER.sub });
    expect(out.status).toBe('OPEN');
    expect(out.assigneeSub).toBe(USER.sub);
    expect(out.reopenCount).toBe(2);
  });
});
