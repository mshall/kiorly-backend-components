import { timingSafeEqual } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { ApiError, badRequest, notFound } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import { AVAILABILITY_DECISIONS, type AvailabilityDecisionsPort } from '../common/ports/availability.port';
import { STATUS_COMPONENTS, WINDOW_MS, isComponent, overall, publicHistory, summarizeComponent, type EventImpact, type EventKind, type ProbeState, type StatusEventRow } from './status-core';

const toRow = (e: { id: string; component: string; kind: string; impact: string; status: string; titleAr: string; titleEn: string; bodyAr: string | null; bodyEn: string | null; startsAt: Date; endsAt: Date | null; resolvedAt: Date | null; published: boolean }): StatusEventRow => ({ ...e, kind: e.kind as EventKind, impact: e.impact as EventImpact });

@Injectable()
export class StatusService {
  constructor(private readonly prisma: PrismaService, @Inject(AVAILABILITY_DECISIONS) private readonly availability: AvailabilityDecisionsPort) {}

  /** Public: measured component health, freshness, history. Market closure is reported beside it, never inside it. */
  async publicStatus(market = 'EG', now = new Date()) {
    const since = new Date(now.getTime() - WINDOW_MS);
    const [probes, events, decision] = await Promise.all([
      this.prisma.statusProbe.findMany({ where: { measuredAt: { gte: since } }, select: { component: true, state: true, measuredAt: true }, orderBy: { measuredAt: 'desc' }, take: 5000 }),
      this.prisma.statusEvent.findMany({ where: { published: true, OR: [{ resolvedAt: null }, { startsAt: { gte: new Date(now.getTime() - 90 * 86_400_000) } }] }, orderBy: { startsAt: 'desc' }, take: 200 }),
      this.availability.publicDecision(market, {}).catch(() => null),
    ]);
    // the latest probe may be older than the 24 h window: fetch it per component so "last measured" stays truthful
    const latest = await Promise.all(STATUS_COMPONENTS.map((c) => this.prisma.statusProbe.findFirst({ where: { component: c }, orderBy: { measuredAt: 'desc' }, select: { component: true, state: true, measuredAt: true } })));
    const rows = events.map(toRow);
    const components = STATUS_COMPONENTS.map((c) => {
      const mine = probes.filter((p) => p.component === c).map((p) => ({ state: p.state as ProbeState, measuredAt: p.measuredAt }));
      const l = latest.find((x) => x?.component === c);
      if (l && !mine.length) mine.push({ state: l.state as ProbeState, measuredAt: l.measuredAt });
      return summarizeComponent(c, mine, rows, now);
    });
    return {
      asOf: now.toISOString(),
      overall: overall(components),
      components,
      history: publicHistory(rows, now),
      // a closed market is a launch decision, not a failure of any component
      market: decision ? { market: decision.market, state: decision.state, bookingOpen: decision.bookingOpen, isOutage: false } : null,
    };
  }

  /** Monitor ingestion: one shared key from the environment; unconfigured means the endpoint does not exist (404), never an open door. */
  assertProbeKey(given: string | undefined) {
    const want = process.env.STATUS_PROBE_KEY;
    if (!want || want.length < 24) throw notFound('NOT_FOUND', 'Not found');
    const a = Buffer.from(given ?? ''); const b = Buffer.from(want);
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw new ApiError(401, 'UNAUTHORIZED', 'Invalid probe key');
  }
  async recordProbe(b: { component: string; state: string; latencyMs?: number; source?: string; measuredAt?: string }, now = new Date()) {
    if (!isComponent(b.component)) throw badRequest('INVALID_COMPONENT', `component must be one of ${STATUS_COMPONENTS.join(', ')}`);
    if (!['UP', 'DEGRADED', 'DOWN'].includes(b.state)) throw badRequest('INVALID_STATE', 'state must be UP, DEGRADED or DOWN');
    const at = b.measuredAt ? new Date(b.measuredAt) : now;
    if (Number.isNaN(at.getTime()) || at.getTime() > now.getTime() + 60_000) throw badRequest('INVALID_TIME', 'measuredAt must be a past time');
    await this.prisma.statusProbe.create({ data: { component: b.component, state: b.state, latencyMs: b.latencyMs ?? null, source: (b.source ?? 'monitor').slice(0, 60), measuredAt: at } });
    return { ok: true };
  }

  // ───────────── operations: incidents and maintenance (a person writes and publishes) ─────────────
  async createEvent(actor: string, b: { component: string; kind: string; impact: string; status?: string; titleAr: string; titleEn: string; bodyAr?: string; bodyEn?: string; startsAt?: string; endsAt?: string; published?: boolean }) {
    if (!isComponent(b.component)) throw badRequest('INVALID_COMPONENT', 'unknown component');
    if (b.kind === 'MAINTENANCE' && b.impact !== 'MAINTENANCE') throw badRequest('INVALID_IMPACT', 'maintenance has the MAINTENANCE impact');
    if (b.kind === 'INCIDENT' && b.impact === 'MAINTENANCE') throw badRequest('INVALID_IMPACT', 'an incident is DEGRADED or OUTAGE');
    const startsAt = b.startsAt ? new Date(b.startsAt) : new Date();
    const endsAt = b.endsAt ? new Date(b.endsAt) : null;
    if (Number.isNaN(startsAt.getTime()) || (endsAt && (Number.isNaN(endsAt.getTime()) || endsAt <= startsAt))) throw badRequest('INVALID_TIME', 'invalid start or end');
    const row = await this.prisma.statusEvent.create({ data: { component: b.component, kind: b.kind, impact: b.impact, status: b.status ?? (b.kind === 'MAINTENANCE' ? 'SCHEDULED' : 'INVESTIGATING'), titleAr: b.titleAr, titleEn: b.titleEn, bodyAr: b.bodyAr ?? null, bodyEn: b.bodyEn ?? null, startsAt, endsAt, published: !!b.published, createdBy: actor } });
    await this.audit(actor, 'status.event_create', row.id, { component: b.component, kind: b.kind, impact: b.impact, published: row.published });
    return row;
  }
  async updateEvent(actor: string, id: string, b: { status?: string; published?: boolean; bodyAr?: string; bodyEn?: string; resolve?: boolean }) {
    const cur = await this.prisma.statusEvent.findUnique({ where: { id } });
    if (!cur) throw notFound('EVENT_NOT_FOUND', 'No such event');
    const row = await this.prisma.statusEvent.update({ where: { id }, data: { ...(b.status ? { status: b.status } : {}), ...(b.published !== undefined ? { published: b.published } : {}), ...(b.bodyAr !== undefined ? { bodyAr: b.bodyAr } : {}), ...(b.bodyEn !== undefined ? { bodyEn: b.bodyEn } : {}), ...(b.resolve ? { resolvedAt: new Date(), status: 'RESOLVED' } : {}) } });
    await this.audit(actor, 'status.event_update', id, { published: row.published, status: row.status, resolved: !!row.resolvedAt });
    return row;
  }
  listEvents() { return this.prisma.statusEvent.findMany({ orderBy: { startsAt: 'desc' }, take: 200 }); }
  private async audit(actor: string, action: string, resourceId: string, metadata: Record<string, unknown>) {
    await this.prisma.auditLog.create({ data: { actor, action, resource: 'StatusEvent', resourceId, metadata: JSON.parse(JSON.stringify(metadata)) } });
  }
}
