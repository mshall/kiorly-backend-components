import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { decideFailure, DEFAULT_RETRY, setFailureSink, setSuccessSink, type DeliveryFailure, type RetryPolicy } from './dead-letter';

/**
 * Records every failed outbound delivery that the engagement layer reports, schedules a bounded number of re-deliveries with exponential backoff, and keeps what could not be delivered
 * (DEAD) for ops. Re-delivery puts the engagement Message back to SCHEDULED, so it passes consent, opt-out, quiet hours, template approval and dedupe again: this ledger never sends anything itself.
 */
@Injectable()
export class DeadLetterService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('dead-letter');
  constructor(private readonly prisma: PrismaService) {}
  private timer?: NodeJS.Timeout;
  onModuleInit() {
    setFailureSink(async (f) => { await this.record(f); }); setSuccessSink(async (id) => { await this.resolveSent(id); });
    this.timer = setInterval(() => void this.requeueDue().catch(() => undefined), 60_000); this.timer.unref?.();
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); setFailureSink(null); setSuccessSink(null); }

  private policy(): RetryPolicy {
    const n = (v: string | undefined, d: number) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : d);
    return { maxAttempts: n(process.env.DELIVERY_MAX_ATTEMPTS, DEFAULT_RETRY.maxAttempts), baseDelayMs: n(process.env.DELIVERY_RETRY_BASE_MS, DEFAULT_RETRY.baseDelayMs), maxDelayMs: n(process.env.DELIVERY_RETRY_MAX_MS, DEFAULT_RETRY.maxDelayMs) };
  }

  async record(f: DeliveryFailure, now = new Date()) {
    if (!f.messageId) return null; // OTP and other un-queued sends are never retried automatically
    const prior = await this.prisma.channelDeadLetter.findUnique({ where: { messageId_channel: { messageId: f.messageId, channel: f.channel } } });
    const d = decideFailure({ priorAttempts: prior?.attempts ?? 0, retryable: f.retryable, now, policy: this.policy() });
    const error = f.error.slice(0, 200);
    const data = d.action === 'RETRY'
      ? { status: 'RETRY_SCHEDULED', attempts: d.attempt, lastError: error, provider: f.provider ?? null, nextAttemptAt: d.nextAttemptAt, deadReason: null }
      : { status: 'DEAD', attempts: d.attempt, lastError: error, provider: f.provider ?? null, nextAttemptAt: null, deadReason: d.reason };
    const row = await this.prisma.channelDeadLetter.upsert({ where: { messageId_channel: { messageId: f.messageId, channel: f.channel } }, create: { messageId: f.messageId, channel: f.channel, ...data }, update: data });
    if (d.action === 'DEAD') this.log.warn(`dead letter ${row.id} channel=${f.channel} attempts=${d.attempt} reason=${d.reason}`);
    return row;
  }

  /** Called by the job scheduler: due RETRY_SCHEDULED rows put their Message back to SCHEDULED (engagement.processDue then delivers it). */
  async requeueDue(now = new Date(), limit = 100): Promise<{ requeued: number }> {
    const due = await this.prisma.channelDeadLetter.findMany({ where: { status: 'RETRY_SCHEDULED', nextAttemptAt: { lte: now } }, orderBy: { nextAttemptAt: 'asc' }, take: limit });
    let requeued = 0;
    for (const r of due) {
      const m = await this.prisma.message.updateMany({ where: { id: r.messageId, status: 'FAILED' }, data: { status: 'SCHEDULED', scheduledFor: now, reason: `RETRY_${r.attempts}` } });
      await this.prisma.channelDeadLetter.update({ where: { id: r.id }, data: { nextAttemptAt: null } });
      requeued += m.count;
    }
    return { requeued };
  }

  /** A message that was finally sent after a retry closes its ledger row. */
  async resolveSent(messageId: string) { return this.prisma.channelDeadLetter.updateMany({ where: { messageId, status: { in: ['RETRY_SCHEDULED', 'DEAD'] } }, data: { status: 'RESOLVED', nextAttemptAt: null } }); }

  list(status?: string, limit = 100) { return this.prisma.channelDeadLetter.findMany({ where: status ? { status } : {}, orderBy: { updatedAt: 'desc' }, take: Math.min(limit, 500) }); }
  async counts() { const g = await this.prisma.channelDeadLetter.groupBy({ by: ['channel', 'status'], _count: { _all: true } }); return g.map((x) => ({ channel: x.channel, status: x.status, count: x._count._all })); }

  /** Ops: put a DEAD message back through delivery once (resets the attempt budget to one more try). */
  async requeue(id: string, sub: string) {
    const r = await this.prisma.channelDeadLetter.findUnique({ where: { id } }); if (!r) return null;
    const m = await this.prisma.message.updateMany({ where: { id: r.messageId, status: 'FAILED' }, data: { status: 'SCHEDULED', scheduledFor: new Date(), reason: 'RETRY_OPS' } });
    return this.prisma.channelDeadLetter.update({ where: { id }, data: { status: m.count ? 'RETRY_SCHEDULED' : r.status, attempts: m.count ? Math.max(0, this.policy().maxAttempts - 1) : r.attempts, nextAttemptAt: null, decidedBy: sub } });
  }
  async discard(id: string, sub: string) { return this.prisma.channelDeadLetter.update({ where: { id }, data: { status: 'DISCARDED', nextAttemptAt: null, decidedBy: sub } }).catch(() => null); }
}
