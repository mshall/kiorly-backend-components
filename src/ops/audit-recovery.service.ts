import { Injectable } from '@nestjs/common';
import { badRequest, unavailable } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import {
  AUDIT_DURABILITY_DEFAULTS, AUDIT_OUTBOX_TYPE, OUTBOX_DEAD_STATUSES,
  ageAlertForAudit, auditDrainState, auditRecoveryRead, parseAuditRecoveryTake,
  type AuditAgeAlertThresholds, type AuditChainDrainClient, type AuditRecoveryItem, type AuditRecoverySummary,
} from '../outbox/outbox-public';

/**
 * Q-715 slice 3 (AH-C2-P12-19-AUDIT-DEAD / OUTBOX-PURGE, founder batch 30 Dec): the operator-facing audit reads, wired on the outbox monitor the
 * operator already uses (`admin/outbox`, `OpsModule`; the list and replay routes stay where they were).
 *
 *  - `ageAlert`: `ageAlertForAudit` over the REAL local unbounded audit drain state (`auditDrainState`: every non-SENT `xdb.audit.recorded.v1` row,
 *    DEAD/quarantined counted in `dead`). Fail closed: a count failure or an unusable state is CRITICAL `AGE_STATE_UNAVAILABLE` with `state: null`,
 *    never OK and never a guessed count.
 *  - `recovery`: the operator recovery read — ONLY the local outstanding audit rows an operator can act on (`status IN ('DEAD','QUARANTINED')`,
 *    bounded by `take` 1..200, oldest first) mapped through `auditRecoveryPlan` (fixed allowed actions and reason codes, never a raw error or payload
 *    value). The existing `POST admin/outbox/:id/replay` is the recovery action; this read never writes.
 *
 * Read-only: no row is created, updated, deleted or replayed here. Scope is the local outbox of the process that mounts OpsModule; in split mode the
 * other producers' rows are visible in their own admin and in the whole-chain age alert (`GET admin/audit-integrity/age-alert`).
 */
export interface LocalAuditAgeAlert {
  scope: 'local-outbox';
  level: 'OK' | 'WARN' | 'CRITICAL';
  oldestAgeMs: number | null;
  reasons: string[];
  thresholds: AuditAgeAlertThresholds;
  /** The local drain state the alert was computed from; null when it could not be read (fail closed). */
  state: { pending: number; dead: number; oldest: string | null } | null;
  checkedAt: string;
}

export interface AuditRecoveryView {
  scope: 'local-outbox';
  generatedAt: string;
  ageAlert: LocalAuditAgeAlert;
  items: AuditRecoveryItem[];
  summary: AuditRecoverySummary;
}

const validNow = (now: unknown, where: string): Date => {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new Error(`${where}: now must be a valid Date`);
  return now;
};

@Injectable()
export class AuditRecoveryService {
  constructor(private readonly prisma: PrismaService) {}

  /** Local outbox audit age alert. Never throws for a read failure: an unreadable/unusable state is CRITICAL `AGE_STATE_UNAVAILABLE`. */
  async ageAlert(now: Date = new Date()): Promise<LocalAuditAgeAlert> {
    validNow(now, 'auditRecovery ageAlert');
    const thresholds: AuditAgeAlertThresholds = { warnMs: AUDIT_DURABILITY_DEFAULTS.ageWarnMs, criticalMs: AUDIT_DURABILITY_DEFAULTS.ageCriticalMs };
    const checkedAt = now.toISOString();
    const unavailableAlert = (): LocalAuditAgeAlert => ({
      scope: 'local-outbox', level: 'CRITICAL', oldestAgeMs: null, reasons: ['AGE_STATE_UNAVAILABLE'], thresholds, state: null, checkedAt,
    });
    let state: { pending: number; dead: number; oldest: string | null };
    try {
      state = await auditDrainState(this.prisma as unknown as AuditChainDrainClient);
    } catch {
      return unavailableAlert();
    }
    try {
      const alert = ageAlertForAudit({ pending: state.pending, dead: state.dead, oldest: state.oldest }, now, thresholds);
      return { scope: 'local-outbox', ...alert, thresholds, state: { pending: state.pending, dead: state.dead, oldest: state.oldest }, checkedAt };
    } catch {
      return unavailableAlert();
    }
  }

  /** Operator recovery read: outstanding local DEAD/QUARANTINED audit rows with the recovery plan per row, plus the local age alert. Read-only. */
  async recovery(opts: { take?: unknown; now?: Date } = {}): Promise<AuditRecoveryView> {
    let take: number;
    try {
      take = parseAuditRecoveryTake(opts.take);
    } catch {
      throw badRequest('AUDIT_RECOVERY_TAKE_INVALID', 'take must be an integer between 1 and 200');
    }
    const now = validNow(opts.now ?? new Date(), 'auditRecovery recovery');
    const ageAlert = await this.ageAlert(now);
    let rows: unknown;
    try {
      rows = await this.prisma.outboxEvent.findMany({
        where: { type: AUDIT_OUTBOX_TYPE, status: { in: [...OUTBOX_DEAD_STATUSES] } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take,
        select: { id: true, status: true, attempts: true, createdAt: true, nextAttemptAt: true },
      });
    } catch {
      throw unavailable('AUDIT_RECOVERY_UNAVAILABLE', 'the audit recovery read could not be answered');
    }
    const read = auditRecoveryRead(rows);
    return { scope: 'local-outbox', generatedAt: now.toISOString(), ageAlert, items: read.items, summary: read.summary };
  }
}
