import { Injectable } from '@nestjs/common';
import type { AuthUser } from '../common/auth';
import { PrismaService } from '../prisma/prisma.service';
import { OUTBOX_DEAD_STATUSES } from '../outbox/outbox-public';
import { ZoneReads } from '../prisma/zone-reads';
import { lanesFor, RESOLUTION_FLAG } from '../common/resolution-center-core';
import { FlagsService } from '../control-plane/control-plane-public';
import { ENTITY_TYPES, mayManage } from '../organization-registry/organization-registry-public';
import {
  NO_SLA, queueMatchesFilters, slaFilterKeeps, summarizeDue, summarizeStamped, visibleQueues,
  type QueueDef, type QueueFilters, type QueueId, type SlaSummary,
} from './ops-queue-board';
import { supportSlaSummary } from './control-center-support-sla';

/** Upper bound on rows read to compute deadline badges; counts themselves are exact. */
const DUE_SAMPLE = 1000;

interface Measured {
  count: number;
  oldestAt: Date | null;
  owner?: { mine: number; unassigned: number };
  sla: SlaSummary;
  highPriority?: number;
}

export interface BoardItem {
  id: QueueId;
  to: string;
  workspace: QueueDef['workspace'];
  /** disabled: the domain's feature flag is OFF, so the domain route answers FEATURE_DISABLED and nothing is counted. */
  state: 'ok' | 'unavailable' | 'disabled';
  count: number | null;
  oldestAt: string | null;
  owner: { mine: number; unassigned: number } | null;
  sla: SlaSummary;
  highPriority?: number;
  /** applied: the count is limited to the requested market; not_supported: the domain records no market, so the count spans every market. */
  marketFilter: 'applied' | 'not_supported' | null;
}

type OwnerWhere = { ownerField: string; sub: string; owner?: QueueFilters['owner'] };
const ownerWhere = ({ ownerField, sub, owner }: OwnerWhere): Record<string, unknown> =>
  owner === 'mine' ? { [ownerField]: sub } : owner === 'unassigned' ? { [ownerField]: null } : {};

/**
 * Operations Center queue board. Reads existing domain tables only (counts, oldest timestamps, owners, deadlines); returns references and numbers, never
 * names, patient identifiers or free text. Each source is isolated: a failing one is reported `unavailable`, never as zero.
 */
@Injectable()
export class OpsQueueBoardService {
  constructor(private readonly prisma: PrismaService, private readonly flags: FlagsService, private readonly zoneReads: ZoneReads) {}

  async board(u: AuthUser, f: QueueFilters, now = new Date()) {
    const defs = visibleQueues(u.roles).filter((q) => queueMatchesFilters(q, f) && (q.id !== 'resolution' || lanesFor(u.roles).length > 0));
    const items: BoardItem[] = [];
    for (const q of defs) {
      let m: Measured | null = null; let disabled = false;
      try {
        if (q.id === 'resolution' && !(await this.flags.isEnabled(RESOLUTION_FLAG, { market: 'EG' }))) disabled = true;
        else m = await this.measure(q, u, f, now);
      } catch { /* source unavailable */ }
      if (f.sla && !m) continue;
      if (m && !slaFilterKeeps(m.sla, f)) continue;
      items.push({
        id: q.id, to: q.to, workspace: q.workspace,
        state: m ? 'ok' : disabled ? 'disabled' : 'unavailable',
        count: m ? m.count : null,
        oldestAt: m?.oldestAt ? m.oldestAt.toISOString() : null,
        owner: q.owner ? (m?.owner ?? null) : null,
        sla: m ? m.sla : NO_SLA,
        ...(m?.highPriority !== undefined ? { highPriority: m.highPriority } : {}),
        marketFilter: f.market ? (q.market ? 'applied' : 'not_supported') : null,
      });
    }
    const known = items.filter((i) => typeof i.count === 'number');
    const totals = {
      open: known.reduce((n, i) => n + (i.count ?? 0), 0),
      breached: items.reduce((n, i) => n + i.sla.breached, 0),
      atRisk: items.reduce((n, i) => n + i.sla.atRisk, 0),
      mine: items.reduce((n, i) => n + (i.owner?.mine ?? 0), 0),
      unassigned: items.reduce((n, i) => n + (i.owner?.unassigned ?? 0), 0),
      unavailable: items.filter((i) => i.state === 'unavailable').length,
    };
    await this.prisma.auditLog.create({
      data: { actor: u.sub, action: 'internal.queue_board_viewed', resource: 'control-center', metadata: { roles: u.roles, filters: f, queues: items.map((i) => i.id), open: totals.open } as object },
    });
    return { generatedAt: now.toISOString(), filters: f, totals, items };
  }

  private measure(q: QueueDef, u: AuthUser, f: QueueFilters, now: Date): Promise<Measured> {
    const market = f.market && q.market ? { market: f.market } : {};
    switch (q.id) {
      case 'partners': return this.simple(this.prisma.partnerConnection, { status: 'AWAITING_APPROVAL', ...market }, 'createdAt');
      case 'flags': return this.simple(this.prisma.flagChangeRequest, { status: 'PENDING' }, 'createdAt');
      case 'outbox': return this.simple(this.prisma.outboxEvent, { status: { in: [...OUTBOX_DEAD_STATUSES] } }, 'createdAt'); // Q-715 slice 2: dead letters include QUARANTINED audit rows
      case 'labHolds': return this.simple(this.prisma.labResultHold, { status: 'HELD' }, 'createdAt');
      case 'leads': return this.leads(u, f, market);
      case 'support': return this.support(u, f, market, now);
      case 'safety': return this.safety(now);
      case 'resolution': return this.resolution(u, f, now);
      case 'identity': return this.identity(u);
    }
  }

  private async simple(
    delegate: { count(a: { where: object }): Promise<number>; findFirst(a: { where: object; orderBy: object; select: object }): Promise<Record<string, unknown> | null> },
    where: object, at: string,
  ): Promise<Measured> {
    const [count, oldest] = await Promise.all([
      delegate.count({ where }),
      delegate.findFirst({ where, orderBy: { [at]: 'asc' }, select: { [at]: true } }),
    ]);
    return { count, oldestAt: (oldest?.[at] as Date | undefined) ?? null, sla: NO_SLA };
  }

  /** New join requests. The badge reads the stamps of the lead SLA sweep (reminded = at risk, escalated = breached); a human touch clears both. */
  private async leads(u: AuthUser, f: QueueFilters, market: object): Promise<Measured> {
    const base = { status: 'NEW', isTest: false, ...market };
    const where = { ...base, ...ownerWhere({ ownerField: 'ownerSub', sub: u.sub, owner: f.owner }) };
    const [count, oldest, mine, unassigned, escalated, reminded] = await Promise.all([
      this.zoneReads.of('Lead').count({ where }),
      this.zoneReads.of('Lead').findFirst({ where, orderBy: { createdAt: 'asc' }, select: { createdAt: true } }),
      this.zoneReads.of('Lead').count({ where: { ...base, ownerSub: u.sub } }),
      this.zoneReads.of('Lead').count({ where: { ...base, ownerSub: null } }),
      this.zoneReads.of('Lead').count({ where: { ...where, escalatedAt: { not: null } } }),
      this.zoneReads.of('Lead').count({ where: { ...where, remindedAt: { not: null }, escalatedAt: null } }),
    ]);
    return { count, oldestAt: oldest?.createdAt ?? null, owner: { mine, unassigned }, sla: summarizeStamped(escalated, reminded) };
  }

  /**
   * Masked support tickets (WS5 depth). Priority still lives on the row; SLA badge is derived from
   * documented age windows (control-center-support-sla) — no stored deadline, no new scheduler.
   */
  private async support(u: AuthUser, f: QueueFilters, market: object, now: Date): Promise<Measured> {
    const base = { status: { in: ['OPEN', 'IN_PROGRESS'] }, ...market };
    const where = { ...base, ...ownerWhere({ ownerField: 'assigneeSub', sub: u.sub, owner: f.owner }) };
    const t = this.prisma.controlCenterSupportTicket;
    const [count, oldest, mine, unassigned, highPriority, sample] = await Promise.all([
      t.count({ where }),
      t.findFirst({ where, orderBy: { createdAt: 'asc' }, select: { createdAt: true } }),
      t.count({ where: { ...base, assigneeSub: u.sub } }),
      t.count({ where: { ...base, assigneeSub: null } }),
      t.count({ where: { ...where, priority: 'HIGH' } }),
      t.findMany({ where, orderBy: { createdAt: 'asc' }, take: DUE_SAMPLE, select: { createdAt: true, priority: true } }),
    ]);
    const sla = supportSlaSummary(sample as { createdAt: Date; priority: string }[], now);
    return { count, oldestAt: oldest?.createdAt ?? null, owner: { mine, unassigned }, sla, highPriority };
  }

  /** Open safety alerts. The deadline is the alert's own delivery window (raisedAt + deliverWithinSeconds) while it is undelivered. */
  private async safety(now: Date): Promise<Measured> {
    const where = { status: { in: ['RAISED', 'ESCALATED'] } };
    const [count, rows] = await Promise.all([
      this.prisma.safetyAlert.count({ where }),
      this.prisma.safetyAlert.findMany({ where, orderBy: { raisedAt: 'asc' }, take: DUE_SAMPLE, select: { raisedAt: true, deliverWithinSeconds: true, deliveredAt: true } }),
    ]);
    const dues = rows.filter((r) => !r.deliveredAt).map((r) => new Date(r.raisedAt.getTime() + r.deliverWithinSeconds * 1000));
    return { count, oldestAt: rows[0]?.raisedAt ?? null, sla: summarizeDue(dues, now) };
  }

  /** Resolution cases in the lanes the caller works (the same lanes the domain queue shows). Deadline: acknowledgement until acknowledged, then resolution. */
  private async resolution(u: AuthUser, f: QueueFilters, now: Date): Promise<Measured> {
    const base = { status: { in: ['OPEN', 'IN_PROGRESS', 'AWAITING_APPROVAL'] }, lane: { in: lanesFor(u.roles) as string[] } };
    const where = { ...base, ...ownerWhere({ ownerField: 'ownerSub', sub: u.sub, owner: f.owner }) };
    const c = this.prisma.resolutionCase;
    const [count, rows, mine, unassigned] = await Promise.all([
      c.count({ where }),
      c.findMany({ where, orderBy: { createdAt: 'asc' }, take: DUE_SAMPLE, select: { createdAt: true, ackDueAt: true, resolveDueAt: true, acknowledgedAt: true } }),
      c.count({ where: { ...base, ownerSub: u.sub } }),
      c.count({ where: { ...base, ownerSub: null } }),
    ]);
    const dues = rows.map((r) => (r.acknowledgedAt ? r.resolveDueAt : r.ackDueAt));
    return { count, oldestAt: rows[0]?.createdAt ?? null, owner: { mine, unassigned }, sla: summarizeDue(dues, now) };
  }

  /** Identity stewardship work in the caller's own domains: pending proposals, open disputes, open duplicate candidates, credentials to verify. */
  private async identity(u: AuthUser): Promise<Measured> {
    const domains = ENTITY_TYPES.filter((t) => mayManage(u, t)) as string[];
    if (!domains.length) return { count: 0, oldestAt: null, sla: NO_SLA };
    const p = this.prisma;
    const wheres = {
      proposals: { status: 'PENDING', entityType: { in: domains } },
      disputes: { status: 'OPEN', entityType: { in: domains } },
      duplicates: { status: 'OPEN', entityType: { in: domains } },
      credentials: { status: 'SUBMITTED', subjectKind: { in: domains } },
    };
    const oldest = { orderBy: { createdAt: 'asc' as const }, select: { createdAt: true } };
    const [a, b, c, d, oa, ob, oc, od] = await Promise.all([
      p.identityProposal.count({ where: wheres.proposals }), p.identityDispute.count({ where: wheres.disputes }),
      p.identityDuplicateCandidate.count({ where: wheres.duplicates }), p.identityCredential.count({ where: wheres.credentials }),
      p.identityProposal.findFirst({ where: wheres.proposals, ...oldest }), p.identityDispute.findFirst({ where: wheres.disputes, ...oldest }),
      p.identityDuplicateCandidate.findFirst({ where: wheres.duplicates, ...oldest }), p.identityCredential.findFirst({ where: wheres.credentials, ...oldest }),
    ]);
    const dates = [oa, ob, oc, od].flatMap((r) => (r ? [r.createdAt] : [])).sort((x, y) => x.getTime() - y.getTime());
    return { count: a + b + c + d, oldestAt: dates[0] ?? null, sla: NO_SLA };
  }
}
