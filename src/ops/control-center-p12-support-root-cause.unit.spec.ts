/**
 * D-72 — support ticket root-cause classification through the central taxonomy and deterministic
 * linking of a recurring (threshold + window) PRODUCT_DEFECT root cause to a product defect, with audit.
 * Uses an in-memory fake of the Prisma delegates touched by ControlCenterP12Service.patchTicket (no DB).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import type { AuthUser } from '../common/auth';
import type { PrismaService } from '../prisma/prisma.service';
import { ControlCenterP12Service } from './control-center-p12.service';
import { zoneReadsOver } from '../prisma/zone-reads.test-support';
import {
  SUPPORT_RECURRENCE_THRESHOLD,
  SUPPORT_RECURRENCE_WINDOW_DAYS,
  SUPPORT_ROOT_CAUSE_TAXONOMY_VERSION,
  supportRootCauseByCode,
} from './support-root-cause';

const USER = { sub: 'user_support', roles: ['support'] } as AuthUser;
const DAY_MS = 24 * 60 * 60 * 1000;
const V = SUPPORT_ROOT_CAUSE_TAXONOMY_VERSION;

type AnyRow = Record<string, any>;
type TicketRow = AnyRow;

const ago = (ms: number) => new Date(Date.now() - ms);

function makeState() {
  let seq = 0;
  return {
    tickets: new Map<string, TicketRow>(),
    defects: new Map<string, AnyRow>(),
    links: new Map<string, AnyRow>(),
    audits: [] as AnyRow[],
    nextId: (prefix: string) => `${prefix}_${++seq}`,
  };
}
type FakeState = ReturnType<typeof makeState>;

const ticketGroupMatches = (t: TicketRow, where: AnyRow): boolean => {
  if (where.rootCauseCode !== undefined && t.rootCauseCode !== where.rootCauseCode) return false;
  if (where.rootCauseTaxonomyVersion !== undefined && t.rootCauseTaxonomyVersion !== where.rootCauseTaxonomyVersion) return false;
  if (where.productScope !== undefined && t.productScope !== where.productScope) return false;
  if (where.market !== undefined && t.market !== where.market) return false;
  const gte = where.createdAt?.gte as Date | undefined;
  if (gte && !(t.createdAt instanceof Date && t.createdAt.getTime() >= gte.getTime())) return false;
  return true;
};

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
        Object.assign(row, data, { updatedAt: new Date() });
        return { ...row };
      },
      count: async ({ where }: AnyRow) => [...state.tickets.values()].filter((t) => ticketGroupMatches(t, where)).length,
      findMany: async ({ where, take }: AnyRow) =>
        [...state.tickets.values()]
          .filter((t) => ticketGroupMatches(t, where))
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
          .slice(0, take ?? undefined)
          .map((t) => ({ id: t.id })),
    },
    controlCenterProductDefect: {
      upsert: async ({ where, create, update }: AnyRow) => {
        const key = JSON.stringify(where.rootCauseCode_taxonomyVersion_productScope_market);
        const existing = state.defects.get(key);
        if (existing) {
          Object.assign(existing, update, { updatedAt: new Date() });
          return { ...existing };
        }
        const row: AnyRow = { id: state.nextId('defect'), ...create, createdAt: new Date(), updatedAt: new Date() };
        state.defects.set(key, row);
        return { ...row };
      },
    },
    controlCenterSupportDefectLink: {
      createMany: async ({ data, skipDuplicates }: AnyRow) => {
        let count = 0;
        for (const d of data as AnyRow[]) {
          if (state.links.has(d.ticketId)) {
            if (!skipDuplicates) throw new Error('duplicate link');
            continue;
          }
          state.links.set(d.ticketId, { id: state.nextId('link'), ...d, createdAt: new Date() });
          count++;
        }
        return { count };
      },
    },
  };
}

function seedTicket(state: FakeState, over: AnyRow = {}): TicketRow {
  const id = over.id ?? `t_${state.tickets.size + 1}`;
  const row: TicketRow = {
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
    createdAt: ago(DAY_MS),
    updatedAt: ago(DAY_MS),
    resolvedAt: null,
    queue: 'GENERAL',
    escalationTier: 1,
    escalatedAt: null,
    firstResponseAt: null,
    rootCauseCode: null,
    rootCauseTaxonomyVersion: null,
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

/** Two earlier tickets already carry the defect root cause; the third is still unclassified. */
function seedRecurringGroup(state: FakeState, code: string) {
  seedTicket(state, { id: 't1', rootCauseCode: code, rootCauseTaxonomyVersion: V, createdAt: ago(3 * DAY_MS) });
  seedTicket(state, { id: 't2', rootCauseCode: code, rootCauseTaxonomyVersion: V, createdAt: ago(2 * DAY_MS) });
  seedTicket(state, { id: 't3', createdAt: ago(60 * 60 * 1000) });
}

describe('D-72 support ticket root-cause classification and defect link', () => {
  let savedEnv: { adminWrites?: string; markets?: string };
  beforeAll(() => {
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

  it('accepts a valid taxonomy code, stores it with the taxonomy version and audits the classification', async () => {
    const { state, svc } = setup();
    seedTicket(state, { id: 't1' });

    const res: AnyRow = await svc.patchTicket(USER, 't1', { rootCauseCode: '  defect_booking_flow  ' });

    expect(res.rootCauseCode).toBe('DEFECT_BOOKING_FLOW');
    expect(res.rootCauseTaxonomyVersion).toBe(V);
    expect(res.status).toBe('OPEN');
    expect(res.rootCause).toMatchObject({
      taxonomyVersion: V,
      code: 'DEFECT_BOOKING_FLOW',
      category: 'PRODUCT_DEFECT',
      label: supportRootCauseByCode('DEFECT_BOOKING_FLOW')!.label,
      defectLinkable: true,
      recurrence: {
        count: 1,
        threshold: SUPPORT_RECURRENCE_THRESHOLD,
        windowDays: SUPPORT_RECURRENCE_WINDOW_DAYS,
        recurring: false,
        defectId: null,
        linkedTicketCount: 0,
      },
    });
    expect(state.tickets.get('t1')!.rootCauseCode).toBe('DEFECT_BOOKING_FLOW');
    expect(state.tickets.get('t1')!.rootCauseTaxonomyVersion).toBe(V);

    const updated = state.audits.filter((a) => a.action === 'internal.support_ticket_updated');
    expect(updated).toHaveLength(1);
    expect(updated[0]!.metadata).toMatchObject({
      rootCauseCode: 'DEFECT_BOOKING_FLOW',
      rootCauseTaxonomyVersion: V,
      rootCauseCategory: 'PRODUCT_DEFECT',
    });
    // One ticket is below the recurrence threshold: no defect, no link, no defect-link audit.
    expect(state.defects.size).toBe(0);
    expect(state.links.size).toBe(0);
    expect(state.audits.some((a) => a.action === 'internal.support_defect_linked')).toBe(false);
  });

  it('refuses an unknown or empty taxonomy code before any ticket write or audit', async () => {
    const { state, svc } = setup();
    seedTicket(state, { id: 't1' });

    await expect(svc.patchTicket(USER, 't1', { rootCauseCode: 'BUG_NOT_IN_TAXONOMY', status: 'IN_PROGRESS' })).rejects.toMatchObject({
      code: 'ROOT_CAUSE_UNKNOWN',
      status: 400,
    });
    await expect(svc.patchTicket(USER, 't1', { rootCauseCode: '   ' })).rejects.toMatchObject({ code: 'ROOT_CAUSE_REQUIRED', status: 400 });
    await expect(svc.patchTicket(USER, 't1', { rootCauseCode: null })).rejects.toMatchObject({ code: 'ROOT_CAUSE_REQUIRED', status: 400 });

    const row = state.tickets.get('t1')!;
    expect(row.rootCauseCode).toBeNull();
    expect(row.rootCauseTaxonomyVersion).toBeNull();
    expect(row.status).toBe('OPEN'); // the co-submitted status must not be applied either
    expect(state.audits).toHaveLength(0);
    expect(state.defects.size).toBe(0);
    expect(state.links.size).toBe(0);
  });

  it('below the recurrence threshold (2 tickets) records the code but creates no defect or link', async () => {
    const { state, svc } = setup();
    const code = 'DEFECT_PAYMENT_FLOW';
    seedTicket(state, { id: 't1', rootCauseCode: code, rootCauseTaxonomyVersion: V, createdAt: ago(2 * DAY_MS) });
    seedTicket(state, { id: 't2', createdAt: ago(60 * 60 * 1000) });

    const res: AnyRow = await svc.patchTicket(USER, 't2', { rootCauseCode: code });

    expect(res.rootCauseCode).toBe(code);
    expect(res.rootCause.defectLinkable).toBe(true);
    expect(res.rootCause.recurrence).toMatchObject({
      count: 2,
      threshold: SUPPORT_RECURRENCE_THRESHOLD,
      recurring: false,
      defectId: null,
      linkedTicketCount: 0,
    });
    expect(state.defects.size).toBe(0);
    expect(state.links.size).toBe(0);
    expect(state.audits.some((a) => a.action === 'internal.support_defect_linked')).toBe(false);
  });

  it('at the recurrence threshold creates one product defect, links every qualifying ticket and audits the link', async () => {
    const { state, svc } = setup();
    const code = 'DEFECT_BOOKING_FLOW';
    seedRecurringGroup(state, code);

    const res: AnyRow = await svc.patchTicket(USER, 't3', { rootCauseCode: code });

    expect(res.rootCauseCode).toBe(code);
    expect(res.rootCause.defectLinkable).toBe(true);
    expect(res.rootCause.recurrence).toMatchObject({
      count: 3,
      threshold: 3,
      windowDays: 30,
      recurring: true,
      defectId: 'defect_1',
      linkedTicketCount: 3,
    });

    // One deterministic product defect for the (code × taxonomy version × productScope × market) group.
    expect(state.defects.size).toBe(1);
    const defect = [...state.defects.values()][0]!;
    expect(defect).toMatchObject({
      rootCauseCode: code,
      taxonomyVersion: V,
      productScope: 'marketplace',
      market: 'EG',
      title: supportRootCauseByCode(code)!.label,
      status: 'OPEN',
      recurrenceCount: 3,
      windowDays: 30,
      createdBy: USER.sub,
    });
    expect(defect.createdAt).toBeInstanceOf(Date);

    // Every qualifying ticket — including the two classified earlier — is linked to that defect.
    expect(state.links.size).toBe(3);
    expect([...state.links.keys()].sort()).toEqual(['t1', 't2', 't3']);
    for (const link of state.links.values()) {
      expect(link).toMatchObject({
        defectId: 'defect_1',
        rootCauseCode: code,
        taxonomyVersion: V,
        productScope: 'marketplace',
        market: 'EG',
        recurrenceCount: 3,
        linkedBy: USER.sub,
      });
      expect(link.windowStart).toEqual(new Date(res.rootCause.recurrence.windowStart));
    }

    // Audit: the ticket update plus exactly one defect-link event carrying the recurrence evidence.
    const linkAudits = state.audits.filter((a) => a.action === 'internal.support_defect_linked');
    expect(linkAudits).toHaveLength(1);
    expect(linkAudits[0]).toMatchObject({
      actor: USER.sub,
      resource: 'control-center',
      resourceId: 'defect_1',
    });
    expect(linkAudits[0]!.metadata).toMatchObject({
      defectId: 'defect_1',
      rootCauseCode: code,
      rootCauseCategory: 'PRODUCT_DEFECT',
      taxonomyVersion: V,
      productScope: 'marketplace',
      market: 'EG',
      recurrenceCount: 3,
      recurrenceThreshold: 3,
      recurrenceWindowDays: 30,
      recurrenceTicketIds: ['t1', 't2', 't3'],
      linkedTicketCount: 3,
    });
  });

  it('is idempotent for the defect and only links newly qualifying tickets on later classifications', async () => {
    const { state, svc } = setup();
    const code = 'DEFECT_BOOKING_FLOW';
    seedRecurringGroup(state, code);
    await svc.patchTicket(USER, 't3', { rootCauseCode: code });
    expect(state.defects.size).toBe(1);
    expect(state.links.size).toBe(3);
    expect(state.audits.filter((a) => a.action === 'internal.support_defect_linked')).toHaveLength(1);

    seedTicket(state, { id: 't4', createdAt: ago(60 * 1000) });
    const res: AnyRow = await svc.patchTicket(USER, 't4', { rootCauseCode: code });

    expect(res.rootCause.recurrence).toMatchObject({ count: 4, recurring: true, defectId: 'defect_1', linkedTicketCount: 1 });
    expect(state.defects.size).toBe(1); // same defect row, refreshed counters
    const defect = [...state.defects.values()][0]!;
    expect(defect.recurrenceCount).toBe(4);
    expect(state.links.size).toBe(4);
    expect(state.links.has('t4')).toBe(true);

    const linkAudits = state.audits.filter((a) => a.action === 'internal.support_defect_linked');
    expect(linkAudits).toHaveLength(2);
    expect(linkAudits[1]!.metadata).toMatchObject({
      defectId: 'defect_1',
      recurrenceCount: 4,
      recurrenceTicketIds: ['t1', 't2', 't3', 't4'],
      linkedTicketCount: 1,
    });
  });

  it('records a recurring NON-defect root cause but never creates or links a product defect', async () => {
    const { state, svc } = setup();
    const code = 'THIRD_PARTY_OUTAGE';
    seedRecurringGroup(state, code);

    const res: AnyRow = await svc.patchTicket(USER, 't3', { rootCauseCode: code });

    expect(res.rootCauseCode).toBe(code);
    expect(res.rootCauseTaxonomyVersion).toBe(V);
    expect(res.rootCause).toMatchObject({ category: 'INTEGRATION_DEPENDENCY', defectLinkable: false });
    expect(res.rootCause.recurrence).toMatchObject({ count: 3, recurring: true, defectId: null, linkedTicketCount: 0 });
    expect(state.defects.size).toBe(0);
    expect(state.links.size).toBe(0);
    expect(state.audits.some((a) => a.action === 'internal.support_defect_linked')).toBe(false);
    // The classification itself is still audited on the ticket update.
    expect(state.audits.find((a) => a.action === 'internal.support_ticket_updated')!.metadata).toMatchObject({
      rootCauseCode: code,
      rootCauseCategory: 'INTEGRATION_DEPENDENCY',
    });
  });

  it('counts only the same root cause × taxonomy version × productScope × market inside the trailing window', async () => {
    const { state, svc } = setup();
    const code = 'DEFECT_LAB_ORDER';
    // Too old for the 30-day window.
    seedTicket(state, { id: 'old', rootCauseCode: code, rootCauseTaxonomyVersion: V, createdAt: ago(40 * DAY_MS) });
    // Same code but another market.
    seedTicket(state, { id: 'other_market', rootCauseCode: code, rootCauseTaxonomyVersion: V, market: 'SA', createdAt: ago(60 * 60 * 1000) });
    // Same code but another product scope.
    seedTicket(state, { id: 'other_scope', rootCauseCode: code, rootCauseTaxonomyVersion: V, productScope: 'business', createdAt: ago(60 * 60 * 1000) });
    // Same code but classified under an earlier taxonomy version.
    seedTicket(state, { id: 'old_version', rootCauseCode: code, rootCauseTaxonomyVersion: '2026-01-01.v0', createdAt: ago(60 * 60 * 1000) });
    // Two qualifying tickets in this group's window, plus the one being classified now.
    seedTicket(state, { id: 'in1', rootCauseCode: code, rootCauseTaxonomyVersion: V, createdAt: ago(2 * DAY_MS) });
    seedTicket(state, { id: 'in2', createdAt: ago(60 * 60 * 1000) });

    const res: AnyRow = await svc.patchTicket(USER, 'in2', { rootCauseCode: code });

    expect(res.rootCause.recurrence).toMatchObject({ count: 2, threshold: 3, windowDays: 30, recurring: false, defectId: null });
    expect(state.defects.size).toBe(0);
    expect(state.links.size).toBe(0);
  });
});
