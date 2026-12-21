import { Injectable, Inject } from '@nestjs/common';
import type { AuthUser } from '../common/auth';
import { ApiError, badRequest, conflict, forbidden, notFound } from '../common/errors';
import { FlagsService } from '../control-plane/control-plane-public';
import { PrismaService } from '../prisma/prisma.service';
import { ZoneReads } from '../prisma/zone-reads';
import {
  DEFAULT_RULES, EXCEPTION_FEED_FLAG, QUEUE_KIND, evaluate, factsFromBoard, dedupeKeyFor,
  type Candidate, type FeedRecordView, type FeedStore, type QueueFact, type Severity,
} from './control-center-exception-map';
import { effectiveState, planTransition, type ActionInput, type ExceptionAction, type ExceptionState, type StoredException } from './control-center-exception-store';
import { QUEUE_DEFS, canSeeQueue, parseFilters, type QueueDef, type QueueId } from './ops-queue-board';
import { OpsQueueBoardService } from './ops-queue-board.service';
import { MARKETPLACE_OWNED_ACCESS, type MarketplaceOwnedAccess } from '../common/ports/owner-reads.port';

const HOUR = 3_600_000;
export const EXCEPTION_ACTIONS: readonly ExceptionAction[] = ['ACKNOWLEDGE', 'ASSIGN', 'RESOLVE', 'VERIFY', 'DISMISS'];
const OPS_TASK_TENANT = 'control-center';

type Row = {
  id: string; dedupeKey: string; queueId: string; kind: string; severity: string; state: string; ownerSub: string | null; slaDueAt: Date | null; caseRef: string | null;
  occurrences: number; resolvedBy: string | null; verificationMethod: string | null; verificationEvidenceRef: string | null; dismissedUntil: Date | null; version: number;
  dismissalReason?: string | null; dismissedBy?: string | null; acknowledgedBy?: string | null; opsTaskId?: string | null;
};
const toStored = (r: Row): StoredException => ({
  id: r.id, dedupeKey: r.dedupeKey, queueId: r.queueId, kind: r.kind as StoredException['kind'], severity: r.severity as Severity, state: r.state as ExceptionState, ownerSub: r.ownerSub,
  slaDueAt: r.slaDueAt, resolvedBy: r.resolvedBy, verificationMethod: r.verificationMethod, verificationEvidenceRef: r.verificationEvidenceRef, dismissedUntil: r.dismissedUntil, version: r.version,
});

/** Read model for buildFeed: live (non-VERIFIED) records loaded from the database. Synchronous because the rows were fetched up front. */
export class DurableFeedStore implements FeedStore {
  private readonly byKey = new Map<string, Row>();
  private readonly byId = new Map<string, Row>();
  constructor(rows: readonly Row[]) { for (const r of rows) { if (r.state === 'VERIFIED') continue; this.byKey.set(r.dedupeKey, r); this.byId.set(r.id, r); } }
  find(dedupeKey: string) { const r = this.byKey.get(dedupeKey); return r ? { id: r.id } : undefined; }
  view(id: string, at = new Date().toISOString()): FeedRecordView | null {
    const r = this.byId.get(id); if (!r) return null;
    const now = new Date(at); const eff = effectiveState(toStored(r), now);
    const suppressed = eff === 'DISMISSED' && r.dismissedUntil;
    const engineState = eff === 'ACKNOWLEDGED' ? 'INVESTIGATING' : eff === 'OPEN' ? 'DETECTED' : eff === 'DISMISSED' ? 'INVESTIGATING' : (eff as 'RESOLVED');
    const open = eff !== 'RESOLVED';
    const overdue = open && !!r.slaDueAt && r.slaDueAt.getTime() <= now.getTime();
    // Escalation is derived (not stored): one level per elapsed SLA window since the deadline, capped. Advisory only; nothing is notified.
    const win = DEFAULT_RULES.slaHours[r.severity as Severity] * HOUR;
    const level = overdue && r.slaDueAt ? Math.min(DEFAULT_RULES.maxEscalationLevel, 1 + Math.floor((now.getTime() - r.slaDueAt.getTime()) / win)) : 0;
    return {
      id: r.id, queueId: r.queueId as QueueId, state: suppressed ? 'SUPPRESSED_WITH_JUSTIFICATION' : (engineState as never), engineState: engineState as never, severity: r.severity as Severity,
      kind: r.kind as never, ownerSub: r.ownerSub, slaDueAt: r.slaDueAt?.toISOString() ?? '', overdue, escalationLevel: level, groupId: null, reopenCount: 0, occurrences: r.occurrences, cooldownRepeats: 0,
      awaitingVerification: eff === 'RESOLVED', suppression: suppressed ? { until: r.dismissedUntil!.toISOString(), justification: r.dismissalReason ?? '', by: r.dismissedBy ?? '', at: '' } : null, audit: [],
    } as unknown as FeedRecordView;
  }
}

/**
 * Durable exception lifecycle (Workstream C). Acknowledge, assign, resolve, verify and dismiss persist to ControlCenterExceptionRecord with an append-only
 * event per transition and an AuditLog row; all transitions are planned by the pure module (control-center-exception-store.ts) and applied with optimistic
 * concurrency. Assignment is backed by the existing workflow ops-task table (WorkflowOpsTask: idempotent per record and assignee, cancelled on reassignment,
 * resolution or dismissal). Nothing is automatic: no notification, no remediation. OFF with the exception feed flag (404 when off).
 */
@Injectable()
export class ControlCenterExceptionLifecycleService {
  constructor(private readonly prisma: PrismaService, @Inject(MARKETPLACE_OWNED_ACCESS) private readonly marketplaceAccess: MarketplaceOwnedAccess, private readonly board: OpsQueueBoardService, private readonly flags: FlagsService, private readonly zoneReads: ZoneReads) {}

  async loadStore(): Promise<DurableFeedStore> {
    const rows = await this.prisma.controlCenterExceptionRecord.findMany({ where: { state: { not: 'VERIFIED' } } });
    return new DurableFeedStore(rows as unknown as Row[]);
  }

  private async gate(): Promise<void> {
    if (!(await this.flags.isEnabled(EXCEPTION_FEED_FLAG, { market: 'EG' }))) throw new ApiError(404, 'NOT_FOUND', 'Not found');
  }
  private def(queueId: string, u: Pick<AuthUser, 'roles'>): QueueDef {
    const d = QUEUE_DEFS.find((q) => q.id === queueId);
    if (!d) throw notFound('EXCEPTION_QUEUE_UNKNOWN', 'Unknown queue');
    // A queue the caller cannot open is reported exactly like an unknown one: its existence is not disclosed.
    if (!canSeeQueue(u.roles, d)) throw notFound('EXCEPTION_QUEUE_UNKNOWN', 'Unknown queue');
    return d;
  }

  private async candidate(u: AuthUser, d: QueueDef, now: Date): Promise<Candidate | null> {
    const filters = parseFilters({}, u.roles, process.env, u.assignments);
    const board = await this.board.board(u, filters, now);
    const batch = factsFromBoard({ generatedAt: board.generatedAt, filters: board.filters, items: board.items as unknown as QueueFact[] });
    return evaluate(batch, [d], DEFAULT_RULES, now).candidates[0] ?? null;
  }

  /** Only a person who can themselves open the queue, active in the staff directory, may own an exception (self-assignment needs no lookup). */
  private async assertAssignee(u: AuthUser, sub: string, d: QueueDef): Promise<void> {
    if (sub === u.sub) return;
    const staff = await this.prisma.internalStaffMember.findFirst({ where: { passportSub: sub }, select: { roles: true, status: true } });
    if (staff && staff.status !== 'ACTIVE') throw badRequest('ASSIGNEE_NOT_QUALIFIED', 'This person is not an active workforce member', { sub, reason: staff.status });
    const contact = staff ? null : await this.zoneReads.of('OpsStaffContact').findUnique({ where: { sub }, select: { roles: true } });
    const roles = staff?.roles ?? contact?.roles ?? [];
    if (!canSeeQueue(roles, d)) throw forbidden('ASSIGNEE_NOT_QUALIFIED', 'Assignee cannot open this queue');
  }

  async act(u: AuthUser, queueId: string, action: ExceptionAction, input: ActionInput, now = new Date()) {
    await this.gate();
    if (!EXCEPTION_ACTIONS.includes(action)) throw badRequest('ACTION_INVALID', 'Unknown action', { field: 'action' });
    const d = this.def(queueId, u);
    if (action === 'ASSIGN' && typeof input.assigneeSub === 'string' && input.assigneeSub.trim()) await this.assertAssignee(u, input.assigneeSub.trim(), d);

    let row = await this.prisma.$transaction(async (tx) => {
      // Concurrency: serialize find-or-create per dedupeKey. Two concurrent first touches on the same queue used to both see "no row" and
      // both create a live record (ws-c-data "two concurrent first touches create exactly one live record"). pg_advisory_xact_lock is held
      // until this transaction ends, so the second caller waits, then re-reads and takes the row the first caller created.
      const dedupeKey = dedupeKeyFor(d.id);
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${dedupeKey}))`;
      let r = await tx.controlCenterExceptionRecord.findFirst({ where: { dedupeKey, state: { not: 'VERIFIED' } } });
      if (!r) {
        if (action === 'VERIFY') throw conflict('EXCEPTION_NOT_FOUND', 'No live exception for this queue');
        // The first touch creates the record, but only for an exception the rules currently detect for this caller (never for a healthy queue).
        const c = await this.candidate(u, d, now);
        if (!c) throw conflict('NOT_AN_ACTIVE_EXCEPTION', 'This queue has no active exception for the caller');
        try {
          r = await tx.controlCenterExceptionRecord.create({
            data: { dedupeKey: c.dedupeKey, queueId: d.id, kind: QUEUE_KIND[d.id], severity: c.severity, state: 'OPEN', caseRef: c.caseRef, slaDueAt: new Date(now.getTime() + DEFAULT_RULES.slaHours[c.severity] * HOUR) },
          });
          await tx.controlCenterExceptionEvent.create({ data: { recordId: r.id, action: 'OPENED', actorSub: u.sub, toState: 'OPEN', detail: { severity: c.severity, reasons: c.reasons } as never, at: now } });
        } catch (e) {
          r = await tx.controlCenterExceptionRecord.findFirst({ where: { dedupeKey, state: { not: 'VERIFIED' } } });
          if (!r) throw e;
        }
      }
      return r!;
    }, { timeout: 60_000, maxWait: 30_000 });

    const plan = planTransition(toStored(row as unknown as Row), action, u.sub, input, now);
    if (!plan.ok) {
      if (plan.status === 403) throw forbidden(plan.code, plan.message);
      if (plan.status === 400) throw badRequest(plan.code, plan.message, plan.field ? { field: plan.field } : undefined);
      throw conflict(plan.code, plan.message);
    }
    if (plan.noop) return this.present(row as unknown as Row, now, true);

    const from = row.state;
    let opsTaskId: string | null | undefined;
    if (action === 'ASSIGN') {
      const assignee = String(plan.patch.ownerSub);
      if (row.opsTaskId) await this.marketplaceAccess.workflowOpsTask().updateMany({ where: { id: row.opsTaskId, cancelledAt: null }, data: { cancelledAt: now } });
      const key = `cc-exception:${row.id}:assign:${assignee}`;
      const task = await this.marketplaceAccess.workflowOpsTask().upsert({
        where: { idempotencyKey: key }, update: { cancelledAt: null },
        create: { tenantId: OPS_TASK_TENANT, title: `Exception ${d.id}: owned by ${assignee}`.slice(0, 200), idempotencyKey: key, executionId: `cc-exception:${row.id}` },
      });
      opsTaskId = task.id;
    } else if (row.opsTaskId && (action === 'RESOLVE' || action === 'DISMISS')) {
      await this.marketplaceAccess.workflowOpsTask().updateMany({ where: { id: row.opsTaskId, cancelledAt: null }, data: { cancelledAt: now } });
    }
    const res = await this.prisma.controlCenterExceptionRecord.updateMany({
      where: { id: row.id, version: row.version },
      data: { ...(plan.patch as object), ...(opsTaskId !== undefined ? { opsTaskId } : {}), version: { increment: 1 } },
    });
    if (res.count !== 1) throw conflict('CONCURRENT_UPDATE', 'The exception changed while you were acting; reload and retry');
    await this.prisma.controlCenterExceptionEvent.create({
      data: { recordId: row.id, action: plan.eventAction, actorSub: u.sub, fromState: from, toState: plan.toState, note: plan.note ?? null, detail: plan.detail as never, at: now },
    });
    await this.prisma.auditLog.create({ data: { actor: u.sub, action: `internal.exception_${action.toLowerCase()}`, resource: 'control-center', metadata: { recordId: row.id, queueId: d.id, from, to: plan.toState } as object } });
    const fresh = await this.prisma.controlCenterExceptionRecord.findUniqueOrThrow({ where: { id: row.id } });
    return this.present(fresh as unknown as Row, now, false);
  }

  private present(r: Row, now: Date, noop: boolean) {
    const eff = effectiveState(toStored(r), now);
    return { id: r.id, queueId: r.queueId, kind: r.kind, severity: r.severity, state: eff, storedState: r.state, ownerSub: r.ownerSub, slaDueAt: r.slaDueAt?.toISOString() ?? null, opsTaskId: r.opsTaskId ?? null, version: r.version, noop, automaticAction: false as const };
  }

  /** Live records of the queues the caller can open. */
  async list(u: AuthUser, now = new Date()) {
    await this.gate();
    const ids = QUEUE_DEFS.filter((q) => canSeeQueue(u.roles, q)).map((q) => q.id);
    const rows = await this.prisma.controlCenterExceptionRecord.findMany({ where: { queueId: { in: ids }, state: { not: 'VERIFIED' } }, orderBy: { createdAt: 'desc' }, take: 200 });
    return { items: rows.map((r) => this.present(r as unknown as Row, now, false)), complete: rows.length < 200 };
  }

  async events(u: AuthUser, id: string) {
    await this.gate();
    const r = await this.prisma.controlCenterExceptionRecord.findUnique({ where: { id } });
    if (!r) throw notFound('EXCEPTION_NOT_FOUND', 'Exception not found');
    this.def(r.queueId, u); // same non-disclosure rule as the actions
    return this.prisma.controlCenterExceptionEvent.findMany({ where: { recordId: id }, orderBy: { at: 'asc' }, take: 500 });
  }
}
