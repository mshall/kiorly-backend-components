import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { cfg } from '../common/config';
import { backoffMs } from '../outbox/outbox-public';
import type { OwnerZone } from './owner-port-catalogue';

/**
 * DS-5f durable intent outbox for the owner-access flow (default OFF: bound by OwnerClientsModule, which the service entry points add only when a port is
 * remote; with every flag off neither the flow nor this outbox exists).
 *
 * Every tx-bound remote owner write is recorded as an OwnerAccessIntent row on the ROOT client BEFORE the remote call: the compensation plan (the inverse
 * update / updateMany / delete / deleteMany calls, each with its `comp:<intentKey>:<index>` idempotency key) is plain data, so it survives a local
 * rollback and a process crash. The caller's local transaction marks its flow's rows COMMITTED in the SAME transaction as the local state change. A row
 * that is PENDING when the local transaction rolls back is compensated immediately; a row left PENDING by a crash (or a compensation that failed) is
 * picked up by drain(): `resolveAfter` (grace > the local transaction timeout) keeps the worker away from a live transaction, then the recorded inverse
 * calls run in reverse with the SAME idempotency keys (the owner replays a stored answer, so a retry never has a second effect). DEAD after 8 attempts.
 *
 * Follows the local OutboxEvent/OutboxService pattern (same status vocabulary, exponential backoff and 5 s loop) because the shared components package
 * (kiorly-backend-components) is not available yet.
 */
export const OWNER_ACCESS_INTENT_MAX_ATTEMPTS = 8;
export const OWNER_ACCESS_INTENT_GRACE_MS = 60_000;
/** Extra wait over a caller-supplied local transaction timeout before an unresolved intent may be treated as abandoned. */
export const OWNER_ACCESS_INTENT_GRACE_MARGIN_MS = 5_000;

/** One recorded inverse of a remote owner write. Data-only so it can be persisted and replayed after a crash. */
export interface OwnerAccessCompensationStep {
  label: string;
  zone: OwnerZone;
  delegate: string;
  op: string; // inverse op: update | updateMany | delete | deleteMany | create
  /** Inverse call arguments, already encodeWire()-encoded (tagged Date/Decimal/bigint/bytes survive the JSON column). */
  args: Record<string, unknown>;
  /** Idempotency key of the inverse call (`comp:<intentKey>:<index>`): every retry reuses it, so the owner replays instead of applying twice. */
  key: string;
}

export interface OwnerAccessIntentRecord {
  flowId: string;
  seq: number;
  intentKey: string;
  zone: OwnerZone;
  delegate: string;
  op: string;
  compensations: OwnerAccessCompensationStep[];
  uncompensated: string[];
  /** Earliest time the drain may treat a still-PENDING row as abandoned by a dead process. */
  resolveAfter: Date;
}

export type OwnerAccessCompensationRunner = (step: OwnerAccessCompensationStep) => Promise<unknown>;

export interface OwnerAccessIntentRow {
  id: string;
  intentKey: string;
  flowId: string;
  seq: number;
  zone: string;
  delegate: string;
  op: string;
  status: string; // PENDING | COMMITTED | COMPENSATED | FAILED | DEAD
  compensations: unknown;
  uncompensated: unknown;
  attempts: number;
  nextAttemptAt: Date;
  resolveAfter: Date;
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
  committedAt: Date | null;
  compensatedAt: Date | null;
}

/** The narrow Prisma surface the outbox needs (PrismaService and an interactive transaction client both satisfy it). */
export interface OwnerAccessIntentPrisma {
  ownerAccessIntent: {
    create(args: { data: Record<string, unknown> }): Promise<OwnerAccessIntentRow>;
    update(args: { where: { id: string } | { intentKey: string }; data: Record<string, unknown> }): Promise<unknown>;
    updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
    findMany(args: Record<string, unknown>): Promise<OwnerAccessIntentRow[]>;
  };
}

const errorMessage = (e: unknown): string => String((e as Error)?.message ?? e);

/** The typed port error code of a failed call (over HTTP it is the response body of the HttpException; in process it is `.code`). */
function portErrorCode(e: unknown): string | undefined {
  const response = (e as { getResponse?: () => unknown })?.getResponse?.();
  if (response && typeof response === 'object' && typeof (response as { code?: unknown }).code === 'string') return (response as { code: string }).code;
  const code = (e as { code?: unknown })?.code;
  return typeof code === 'string' ? code : undefined;
}

/** A compensation inverse is already satisfied when a `create` row exists or a `delete` row is already gone (the original write never happened). */
function compensationAlreadySatisfied(step: OwnerAccessCompensationStep, e: unknown): boolean {
  const code = portErrorCode(e);
  if (step.op === 'create' && code === 'UNIQUE_VIOLATION') return true;
  if ((step.op === 'delete' || step.op === 'deleteMany') && code === 'RECORD_NOT_FOUND') return true;
  return false;
}

@Injectable()
export class OwnerAccessOutbox implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('OwnerAccessOutbox');
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly prisma: OwnerAccessIntentPrisma,
    private readonly runCompensation: OwnerAccessCompensationRunner,
    private readonly graceMs: number = OWNER_ACCESS_INTENT_GRACE_MS,
  ) {}

  /** Earliest drain time for a new intent: `graceMs`, extended when the caller gave the local transaction a longer timeout. */
  resolveAfter(timeoutMs?: number): Date {
    const wait = timeoutMs === undefined ? this.graceMs : Math.max(this.graceMs, timeoutMs + OWNER_ACCESS_INTENT_GRACE_MARGIN_MS);
    return new Date(Date.now() + wait);
  }

  /** Persist the write intent + its compensation plan BEFORE the remote write. A write with no durable row must not happen (fail closed). */
  async record(input: OwnerAccessIntentRecord): Promise<string> {
    const row = await this.prisma.ownerAccessIntent.create({
      data: {
        intentKey: input.intentKey,
        flowId: input.flowId,
        seq: input.seq,
        zone: input.zone,
        delegate: input.delegate,
        op: input.op,
        status: 'PENDING',
        compensations: input.compensations as unknown as object,
        uncompensated: input.uncompensated as unknown as object,
        resolveAfter: input.resolveAfter,
      },
    });
    return row.id;
  }

  /** Add the steps that needed the owner's answer (a create id) to an already recorded intent. */
  async attachSteps(intentKey: string, compensations: OwnerAccessCompensationStep[], uncompensated: string[]): Promise<void> {
    await this.prisma.ownerAccessIntent.update({
      where: { intentKey },
      data: { compensations: compensations as unknown as object, uncompensated: uncompensated as unknown as object },
    });
  }

  /** Mark the flow's unresolved intents COMMITTED; runs on the caller's transaction client so it commits or rolls back with the local state change. */
  async commit(tx: unknown, flowId: string): Promise<void> {
    const client = tx as OwnerAccessIntentPrisma;
    await client.ownerAccessIntent.updateMany({ where: { flowId, status: 'PENDING' }, data: { status: 'COMMITTED', committedAt: new Date() } });
  }

  /** Immediate compensation after a local rollback: every PENDING/FAILED row of this flow, newest write first, ignoring the grace timer. */
  async compensateFlow(flowId: string): Promise<{ compensated: number; failed: number; dead: number }> {
    const rows = await this.prisma.ownerAccessIntent.findMany({ where: { flowId, status: { in: ['PENDING', 'FAILED'] } }, orderBy: [{ seq: 'desc' }] });
    const tally = { compensated: 0, failed: 0, dead: 0 };
    for (const row of rows) tally[await this.compensateRow(row, false)] += 1;
    return tally;
  }

  /**
   * Worker pass: compensates intents abandoned by a dead process (PENDING past `resolveAfter`) and retries failed compensations whose backoff elapsed.
   * Safe to run concurrently or twice: every inverse call reuses its recorded idempotency key, so the owner replays a stored answer.
   */
  async drain(limit = 50, now: Date = new Date()): Promise<{ processed: number; compensated: number; failed: number; dead: number }> {
    const [abandoned, retries] = await Promise.all([
      this.prisma.ownerAccessIntent.findMany({ where: { status: 'PENDING', resolveAfter: { lte: now } }, orderBy: [{ createdAt: 'asc' }], take: limit }),
      this.prisma.ownerAccessIntent.findMany({ where: { status: 'FAILED', nextAttemptAt: { lte: now } }, orderBy: [{ nextAttemptAt: 'asc' }], take: limit }),
    ]);
    // Reverse write order within one flow (newest intent first); flows are independent.
    const rows = [...abandoned, ...retries].sort((a, b) => (a.flowId === b.flowId ? b.seq - a.seq : a.createdAt.getTime() - b.createdAt.getTime())).slice(0, limit);
    const tally = { processed: rows.length, compensated: 0, failed: 0, dead: 0 };
    for (const row of rows) tally[await this.compensateRow(row, true)] += 1;
    return tally;
  }

  private stepsOf(row: OwnerAccessIntentRow): OwnerAccessCompensationStep[] {
    return Array.isArray(row.compensations) ? (row.compensations as OwnerAccessCompensationStep[]) : [];
  }

  private unavailableOf(row: OwnerAccessIntentRow): string[] {
    return Array.isArray(row.uncompensated) ? (row.uncompensated as string[]) : [];
  }

  private async compensateRow(row: OwnerAccessIntentRow, logUnavailable: boolean): Promise<'compensated' | 'failed' | 'dead'> {
    const steps = this.stepsOf(row).slice().reverse();
    let firstError: string | undefined;
    for (const step of steps) {
      try {
        await this.runCompensation(step);
        this.log.warn(`owner-access compensation applied: ${step.label}`);
      } catch (e) {
        if (compensationAlreadySatisfied(step, e)) {
          this.log.warn(`owner-access compensation already satisfied: ${step.label}`);
          continue;
        }
        const msg = errorMessage(e);
        if (!firstError) firstError = msg;
        this.log.error(`owner-access compensation failed: ${step.label}: ${msg}`);
      }
    }
    const attempts = row.attempts + 1;
    if (!firstError) {
      await this.prisma.ownerAccessIntent.update({ where: { id: row.id }, data: { status: 'COMPENSATED', attempts, compensatedAt: new Date(), lastError: null } });
      if (logUnavailable) for (const label of this.unavailableOf(row)) this.log.warn(`owner-access write has no port-level compensation and stays applied: ${label}`);
      return 'compensated';
    }
    const dead = attempts >= OWNER_ACCESS_INTENT_MAX_ATTEMPTS;
    await this.prisma.ownerAccessIntent.update({
      where: { id: row.id },
      data: { status: dead ? 'DEAD' : 'FAILED', attempts, lastError: firstError.slice(0, 500), nextAttemptAt: new Date(Date.now() + backoffMs(attempts)) },
    });
    if (dead) this.log.error(`owner-access intent ${row.id} DEAD after ${attempts} compensation attempts (${row.zone}.${row.delegate}.${row.op})`);
    else this.log.warn(`owner-access compensation will be retried: intent ${row.id} attempt ${attempts}`);
    return dead ? 'dead' : 'failed';
  }

  onModuleInit() {
    if (!cfg().jobsEnabled) return;
    this.timer = setInterval(() => void this.drain().catch((e) => this.log.error(`owner-access intent drain failed: ${errorMessage(e)}`)), Math.max(250, Number(process.env.OUTBOX_POLL_INTERVAL_MS ?? 5_000) || 5_000)); // same loop setting as OutboxService
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }
}
