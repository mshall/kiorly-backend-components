import { describe, expect, it } from '@jest/globals';
import {
  AT_RISK_WINDOW_MS, QUEUE_DEFS, canSeeQueue, classifyDue, parseFilters, queueMatchesFilters, slaFilterKeeps, summarizeDue, summarizeStamped, visibleQueues,
} from './ops-queue-board';
import { OpsQueueBoardService } from './ops-queue-board.service';
import type { AuthUser } from '../common/auth';
import { classifyAdminRoute } from '../auth/admin-route-classification';
import { workspaceForOpsPath } from '../auth/control-center-workspaces';
import { zoneReadsOver } from '../prisma/zone-reads.test-support';

const ids = (roles: string[]) => visibleQueues(roles).map((q) => q.id).sort();

describe('new Operations Center routes are classified (fail closed)', () => {
  it('queue board and organization overview are GLOBAL admin surfaces, never unclassified or PUBLIC', () => {
    expect(classifyAdminRoute('admin/internal/control-center/queue-board')).toEqual({ class: 'GLOBAL', workspace: 'global' });
    expect(classifyAdminRoute('identity/organizations/:id/overview')).toEqual({ class: 'GLOBAL', workspace: 'global' });
  });
  it('every queue links to a console path whose workspace matches its definition', () => {
    // /flags is SHARED (flagOwner console, deliberately untagged); the board still gates it as global.
    for (const q of QUEUE_DEFS) expect([q.id, workspaceForOpsPath(q.to) ?? (q.to === '/flags' ? 'global' : undefined)]).toEqual([q.id, q.workspace]);
    expect(classifyAdminRoute('admin/flags/requests')?.class).toBe('SHARED');
  });
});

describe('Operations Center queue board: scoping (FIXTURE_TESTED)', () => {
  it('support sees only the queues its domain routes allow', () => {
    expect(ids(['support'])).toEqual(['resolution', 'support']);
  });
  it('finance sees resolution only (its FINANCIAL lane); no partner, lead, flag or identity queue', () => {
    expect(ids(['finance'])).toEqual(['resolution']);
  });
  it('ops_admin sees ops queues but never super-admin-only lab holds or identity stewardship', () => {
    const v = ids(['ops_admin']);
    expect(v).toEqual(expect.arrayContaining(['partners', 'leads', 'flags', 'outbox', 'safety', 'support', 'resolution']));
    expect(v).not.toContain('labHolds');
    expect(v).not.toContain('identity');
  });
  it('product supers stay inside their own workspace (marketplace never sees business queues and back)', () => {
    const mkt = ids(['marketplace_super_admin']);
    expect(mkt).toEqual(expect.arrayContaining(['safety', 'resolution']));
    for (const b of ['partners', 'leads', 'labHolds']) expect(mkt).not.toContain(b);
    const biz = ids(['business_super_admin']);
    expect(biz).toEqual(expect.arrayContaining(['partners', 'leads', 'labHolds']));
    for (const m of ['safety', 'resolution']) expect(biz).not.toContain(m);
  });
  it('break-glass (platform owner, legacy super admin) sees every queue', () => {
    expect(ids(['platform_owner'])).toEqual([...QUEUE_DEFS.map((q) => q.id)].sort());
    expect(ids(['super_admin'])).toEqual([...QUEUE_DEFS.map((q) => q.id)].sort());
  });
  it('roles outside operations see nothing; an identity steward sees only identity work', () => {
    expect(ids(['marketing'])).toEqual([]);
    expect(ids(['patient'])).toEqual([]);
    expect(ids([])).toEqual([]);
    expect(canSeeQueue(['identity_org_steward'], QUEUE_DEFS.find((q) => q.id === 'identity')!)).toBe(true);
    expect(ids(['identity_org_steward'])).toEqual(['identity']);
  });
});

describe('Operations Center queue board: filters', () => {
  it('parses known values and refuses unknown ones', () => {
    expect(parseFilters({ workspace: 'business', owner: 'mine', sla: 'breached', market: 'eg' }, ['ops_admin'], { CONTROL_CENTER_MARKETS: 'EG' })).toEqual({ workspace: 'business', owner: 'mine', sla: 'breached', market: 'EG' });
    expect(parseFilters({}, ['ops_admin'])).toEqual({});
    expect(() => parseFilters({ workspace: 'everything' }, ['ops_admin'])).toThrow(expect.objectContaining({ code: 'FILTER_INVALID' }));
    expect(() => parseFilters({ owner: 'someone' }, ['ops_admin'])).toThrow(expect.objectContaining({ code: 'FILTER_INVALID' }));
    expect(() => parseFilters({ sla: 'late' }, ['ops_admin'])).toThrow(expect.objectContaining({ code: 'FILTER_INVALID' }));
  });
  it('a market outside the allowed markets is forbidden, not silently widened', () => {
    expect(() => parseFilters({ market: 'SA' }, ['ops_admin'], { CONTROL_CENTER_MARKETS: 'EG' })).toThrow(expect.objectContaining({ code: 'FORBIDDEN_COUNTRY' }));
  });
  it('owner and SLA filters drop queues that cannot honour them', () => {
    const def = (id: string) => QUEUE_DEFS.find((q) => q.id === id)!;
    expect(queueMatchesFilters(def('outbox'), { owner: 'mine' })).toBe(false);
    expect(queueMatchesFilters(def('leads'), { owner: 'mine' })).toBe(true);
    expect(queueMatchesFilters(def('partners'), { sla: 'breached' })).toBe(false);
    expect(queueMatchesFilters(def('resolution'), { sla: 'at_risk' })).toBe(true);
    expect(queueMatchesFilters(def('safety'), { workspace: 'business' })).toBe(false);
  });
});

describe('Operations Center queue board: SLA badges come from domain data', () => {
  const now = new Date('2026-12-13T10:00:00Z');
  it('classifies a deadline as breached, at risk or on track', () => {
    expect(classifyDue(new Date(now.getTime() - 1), now)).toBe('BREACHED');
    expect(classifyDue(new Date(now.getTime() + AT_RISK_WINDOW_MS), now)).toBe('AT_RISK');
    expect(classifyDue(new Date(now.getTime() + AT_RISK_WINDOW_MS + 1), now)).toBe('ON_TRACK');
  });
  it('summarizes deadlines and reports the next one still open', () => {
    const s = summarizeDue([new Date(now.getTime() - 60_000), new Date(now.getTime() + 30 * 60_000), new Date(now.getTime() + 5 * 3_600_000)], now);
    expect(s).toEqual({ state: 'BREACHED', breached: 1, atRisk: 1, nextDueAt: new Date(now.getTime() + 30 * 60_000).toISOString() });
    expect(summarizeDue([], now).state).toBe('ON_TRACK');
  });
  it('stamped queues follow the domain sweep: escalated = breached, reminded = at risk', () => {
    expect(summarizeStamped(2, 3)).toEqual({ state: 'BREACHED', breached: 2, atRisk: 3, nextDueAt: null });
    expect(summarizeStamped(0, 1).state).toBe('AT_RISK');
    expect(summarizeStamped(0, 0).state).toBe('ON_TRACK');
  });
  it('SLA filter keeps only queues with items in the band', () => {
    expect(slaFilterKeeps({ state: 'AT_RISK', breached: 0, atRisk: 2, nextDueAt: null }, { sla: 'breached' })).toBe(false);
    expect(slaFilterKeeps({ state: 'AT_RISK', breached: 0, atRisk: 2, nextDueAt: null }, { sla: 'at_risk' })).toBe(true);
  });
});

/** In-memory Prisma: records every model a query touched and the where clauses, so the test proves which domains were read for a principal. */
function fakePrisma(opts: { fail?: string[] } = {}) {
  const touched: Array<{ model: string; op: string; where: unknown }> = [];
  const audits: unknown[] = [];
  const model = (name: string, rows: Record<string, unknown>[] = []) => {
    const hit = (op: string, a?: { where?: unknown }) => {
      touched.push({ model: name, op, where: a?.where });
      if (opts.fail?.includes(name)) throw new Error(`${name} down`);
    };
    return {
      count: async (a?: { where?: unknown }) => { hit('count', a); return rows.length; },
      findFirst: async (a?: { where?: unknown }) => { hit('findFirst', a); return rows[0] ?? null; },
      findMany: async (a?: { where?: unknown }) => { hit('findMany', a); return rows; },
    };
  };
  const now = Date.now();
  const prisma = {
    partnerConnection: model('partnerConnection', [{ createdAt: new Date(now - 86_400_000) }]),
    flagChangeRequest: model('flagChangeRequest'),
    outboxEvent: model('outboxEvent'),
    labResultHold: model('labResultHold'),
    lead: model('lead', [{ createdAt: new Date(now - 3_600_000) }]),
    controlCenterSupportTicket: model('controlCenterSupportTicket', [{ createdAt: new Date(now - 7_200_000), priority: 'NORMAL' }]),
    safetyAlert: model('safetyAlert', [{ raisedAt: new Date(now - 120_000), deliverWithinSeconds: 60, deliveredAt: null }]),
    resolutionCase: model('resolutionCase', [{ createdAt: new Date(now - 3_600_000), ackDueAt: new Date(now + 10 * 60_000), resolveDueAt: new Date(now + 86_400_000), acknowledgedAt: null }]),
    identityProposal: model('identityProposal'), identityDispute: model('identityDispute'),
    identityDuplicateCandidate: model('identityDuplicateCandidate'), identityCredential: model('identityCredential'),
    auditLog: { create: async (a: unknown) => { audits.push(a); return a; } },
  };
  return { prisma, touched, audits };
}
const flagsOn = { isEnabled: async () => true };
const flagsOff = { isEnabled: async () => false };
const svc = (p: ReturnType<typeof fakePrisma>, flags = flagsOn) => new OpsQueueBoardService(p.prisma as never, flags as never, zoneReadsOver(p.prisma));
const user = (roles: string[], sub = 'u_1'): AuthUser => ({ sub, roles });

describe('Operations Center queue board service: scoped aggregation (FIXTURE_TESTED)', () => {
  it('support reads only ticket and resolution tables, resolution limited to the ORDINARY lane', async () => {
    const p = fakePrisma();
    const out = await svc(p).board(user(['support']), {});
    expect(out.items.map((i) => i.id).sort()).toEqual(['resolution', 'support']);
    const models = new Set(p.touched.map((t) => t.model));
    expect([...models].sort()).toEqual(['controlCenterSupportTicket', 'resolutionCase']);
    for (const t of p.touched.filter((x) => x.model === 'resolutionCase')) expect((t.where as { lane: unknown }).lane).toEqual({ in: ['ORDINARY'] });
  });

  it('owner=mine narrows owned queues to the caller and drops queues without owners', async () => {
    const p = fakePrisma();
    const out = await svc(p).board(user(['ops_admin'], 'ops_7'), { owner: 'mine' });
    expect(out.items.map((i) => i.id).sort()).toEqual(['leads', 'resolution', 'support']);
    const leadCount = p.touched.find((t) => t.model === 'lead' && t.op === 'count')!;
    expect(leadCount.where).toEqual(expect.objectContaining({ status: 'NEW', isTest: false, ownerSub: 'ops_7' }));
    const ticketCount = p.touched.find((t) => t.model === 'controlCenterSupportTicket' && t.op === 'count')!;
    expect(ticketCount.where).toEqual(expect.objectContaining({ assigneeSub: 'ops_7' }));
  });

  it('a market filter applies where the domain records a market and is labelled where it does not', async () => {
    const p = fakePrisma();
    const out = await svc(p).board(user(['super_admin']), { market: 'EG' });
    const by = Object.fromEntries(out.items.map((i) => [i.id, i.marketFilter]));
    expect(by).toEqual(expect.objectContaining({ partners: 'applied', leads: 'applied', support: 'applied', outbox: 'not_supported', safety: 'not_supported' }));
    expect(p.touched.find((t) => t.model === 'partnerConnection')!.where).toEqual(expect.objectContaining({ market: 'EG' }));
  });

  it('deadline badges: an undelivered safety alert past its window is breached; a resolution case near its ack deadline is at risk', async () => {
    const p = fakePrisma();
    const out = await svc(p).board(user(['ops_admin']), {});
    const by = Object.fromEntries(out.items.map((i) => [i.id, i.sla.state]));
    expect(by.safety).toBe('BREACHED');
    expect(by.resolution).toBe('AT_RISK');
    expect(by.partners).toBe('NO_SLA');
    expect(out.totals.breached).toBeGreaterThanOrEqual(1);
  });

  it('a failing source is unavailable (never zero) and the others still answer', async () => {
    const p = fakePrisma({ fail: ['lead'] });
    const out = await svc(p).board(user(['ops_admin']), {});
    const lead = out.items.find((i) => i.id === 'leads')!;
    expect(lead.state).toBe('unavailable');
    expect(lead.count).toBeNull();
    expect(out.totals.unavailable).toBe(1);
    expect(out.items.find((i) => i.id === 'partners')!.state).toBe('ok');
  });

  it('resolution with its flag OFF is reported disabled and its table is not read', async () => {
    const p = fakePrisma();
    const out = await svc(p, flagsOff).board(user(['support']), {});
    expect(out.items.find((i) => i.id === 'resolution')!.state).toBe('disabled');
    expect(p.touched.some((t) => t.model === 'resolutionCase')).toBe(false);
  });

  it('identity work counts only the domains the caller stewards; every view is audited', async () => {
    const p = fakePrisma();
    await svc(p).board(user(['super_admin']), {});
    const proposals = p.touched.find((t) => t.model === 'identityProposal')!;
    expect((proposals.where as { entityType: { in: string[] } }).entityType.in).toEqual(['PRACTITIONER', 'ORGANIZATION', 'FACILITY', 'BRANCH', 'WORKFORCE']);
    expect(p.audits).toHaveLength(1);
    expect(p.audits[0]).toEqual({ data: expect.objectContaining({ action: 'internal.queue_board_viewed', actor: 'u_1' }) });
  });

  it('the response carries counts and references only (no names or free text)', async () => {
    const p = fakePrisma();
    const out = await svc(p).board(user(['super_admin']), {});
    for (const i of out.items) expect(Object.keys(i).sort()).toEqual(expect.arrayContaining(['count', 'id', 'oldestAt', 'owner', 'sla', 'state', 'to', 'workspace']));
    expect(JSON.stringify(out)).not.toMatch(/legalName|subject|summary|phone|email/i);
  });
});

describe('Operations Center queue board: Q-715 slice 2 audit quarantine visibility (FIXTURE_TESTED)', () => {
  it('the outbox dead-letter queue counts QUARANTINED audit rows together with DEAD (never invisible)', async () => {
    const p = fakePrisma();
    await svc(p).board(user(['super_admin']), {});
    const outbox = p.touched.filter((t) => t.model === 'outboxEvent');
    expect(outbox.length).toBeGreaterThan(0);
    for (const t of outbox) expect(t.where).toEqual({ status: { in: ['DEAD', 'QUARANTINED'] } });
  });
});
