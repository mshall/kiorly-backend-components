import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { cfg } from '../common/config';
import { decryptField, encryptField } from '../common/crypto';
import { badRequest, conflict, notFound } from '../common/errors';
import { newId } from '../common/ids';
import { PAY_ADMIN_OWNER_CLIENT, assertPayAdminOwnerInput, payAdminOwnerRemoteMode, payAdminTimerEnabled, type PayAdminOwnerClientLike } from '../common/ports/pay-admin-owner-port';
import { toPayAdminOwnerApiError, wrapPayAdminSeam } from '../common/ports/pay-admin-owner-http-error';
import { PrismaService } from '../prisma/prisma.service';
import { classifyFailure, inboxBackoffMs } from './failure-class';
import { PSP_EVENT_TYPES } from '../common/providers/vendors/psp-event';
import type { PspWebhookEvent } from './psp-types';
import { PayService } from './pay.service';
import { scrubCardSecrets, scrubRawBody } from './card-secret-scrub';

/** After this many failed processing attempts an event is DEAD: a financial exception that waits for an ops decision (replay with a reason). */
export const INBOX_MAX_ATTEMPTS = 8;
export const payWebhookInboxOn = (env: NodeJS.ProcessEnv = process.env) => env.KX_PAY_WEBHOOK_INBOX === 'true';

/**
 * Kiorly Pay WS2, mandate sections 15 and 23: the durable PSP webhook inbox (flag KX_PAY_WEBHOOK_INBOX, default off).
 *
 *  1. The PSP signature is checked in the request path (PayService.handlePspWebhook, unchanged).
 *  2. The verified event is written here (unique per psp and event id) BEFORE the PSP gets an answer: acknowledged after durable ingestion.
 *  3. One processing attempt runs inline (cheap, idempotent). If it fails the row stays FAILED with a back-off and the PSP still gets 200 ACCEPTED: the retry is ours, not the PSP's.
 *  4. The drain job retries FAILED rows; an event that overtook its payment (out of order) succeeds on a later attempt. A business rejection (amount or currency mismatch) is DEAD at once;
 *     anything else becomes DEAD after INBOX_MAX_ATTEMPTS.
 *  5. A DEAD or FAILED row is replayed only by an ops user with a written reason, audited. A PROCESSED event cannot be replayed (the idempotent state machine would ignore it anyway).
 *  6. An unknown, correctly signed event type is stored as IGNORED (never refused, never lost).
 */
@Injectable()
export class PayWebhookInboxService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('pay-webhook-inbox');
  private timer?: NodeJS.Timeout;
  /** Signature rejections per PSP since start (an invalid-webhook spike alert reads this; mandate section 38). */
  readonly invalidSignatures = new Map<string, number>();
  constructor(
    private readonly prisma: PrismaService,
    private readonly pay: PayService,
    @Optional() @Inject(PAY_ADMIN_OWNER_CLIENT) private readonly payAdminClient?: PayAdminOwnerClientLike,
  ) {}

  onModuleInit() {
    this.pay.webhookInbox = { enabled: () => payWebhookInboxOn(), accept: (psp, ev, raw) => this.accept(psp, ev, raw), rejected: (psp) => { this.invalidSignatures.set(psp, (this.invalidSignatures.get(psp) ?? 0) + 1); } };
    let timerOn = false;
    try { timerOn = cfg().jobsEnabled && payAdminTimerEnabled(process.env); } catch { timerOn = false; }
    if (timerOn) {
      this.timer = setInterval(() => {
        try { if (!payAdminTimerEnabled(process.env)) return; } catch { return; }
        if (payWebhookInboxOn()) void this.drain().catch(() => undefined);
      }, 30_000);
      this.timer.unref();
    }
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }

  async accept(psp: string, ev: PspWebhookEvent, rawBody: string): Promise<{ status: string; inboxId?: string }> {
    const known = PSP_EVENT_TYPES.includes(ev.type);
    const id = newId('pwi');
    try {
      await this.prisma.payWebhookInbox.create({ data: { id, psp, eventId: String(ev.eventId).slice(0, 200), eventType: String(ev.type ?? 'unknown').slice(0, 80), paymentRef: ev.paymentId ?? ev.pspRef ?? null, state: known ? 'RECEIVED' : 'IGNORED', result: known ? null : 'UNKNOWN_EVENT_TYPE', eventEnc: encryptField(JSON.stringify(scrubCardSecrets(ev))), rawEnc: encryptField(scrubRawBody(rawBody)), ...(known ? {} : { processedAt: new Date() }) } });
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') return { status: 'DUPLICATE' };
      throw e;
    }
    if (!known) return { status: 'IGNORED', inboxId: id };
    const r = await this.processRow(id);
    return { status: r.state === 'PROCESSED' ? (r.result ?? 'PROCESSED') : 'ACCEPTED', inboxId: id };
  }

  /** One processing attempt of an inbox row. Never throws for a processing failure: it records it. */
  async processRow(id: string): Promise<{ state: string; result?: string | null }> {
    // claim the row (a concurrent drain and an inline attempt never process the same row twice)
    const claimed = await this.prisma.payWebhookInbox.updateMany({ where: { id, state: { in: ['RECEIVED', 'FAILED'] } }, data: { state: 'PROCESSING', attempts: { increment: 1 } } });
    const row = await this.prisma.payWebhookInbox.findUniqueOrThrow({ where: { id } });
    if (!claimed.count) return { state: row.state, result: row.result };
    const ev = JSON.parse(decryptField(row.eventEnc)) as PspWebhookEvent;
    try {
      const { status } = await this.pay.processVerifiedEvent(row.psp, ev, 'psp', { inbox: row.id, type: ev.type });
      await this.prisma.payWebhookInbox.update({ where: { id }, data: { state: 'PROCESSED', result: status, processedAt: new Date(), lastError: null, failureClass: null } });
      return { state: 'PROCESSED', result: status };
    } catch (e) {
      const verdict = classifyFailure(e);
      const dead = verdict.failureClass === 'BUSINESS_REJECTION' || row.attempts >= INBOX_MAX_ATTEMPTS;
      const lastError = `${verdict.code}: ${String((e as Error)?.message ?? e)}`.slice(0, 500);
      await this.prisma.payWebhookInbox.update({ where: { id }, data: { state: dead ? 'DEAD' : 'FAILED', failureClass: verdict.failureClass, lastError, nextAttemptAt: new Date(Date.now() + inboxBackoffMs(row.attempts)) } });
      if (dead) {
        this.log.warn(`PSP event dead-lettered psp=${row.psp} type=${row.eventType} inbox=${row.id} class=${verdict.failureClass} code=${verdict.code}`);
        await this.prisma.auditLog.create({ data: { actor: 'system', action: 'pay.webhook_dead_letter', resource: 'PayWebhookInbox', resourceId: row.id, metadata: { psp: row.psp, eventType: row.eventType, paymentRef: row.paymentRef, failureClass: verdict.failureClass, code: verdict.code, attempts: row.attempts } } });
      }
      return { state: dead ? 'DEAD' : 'FAILED' };
    }
  }

  /** Retry FAILED rows whose back-off has passed. Also picks up rows left PROCESSING by a crashed process after 10 minutes. */
  async drain(limit = 50, now = new Date()): Promise<{ processed: number; failed: number; dead: number }> {
    let remote = false;
    try { remote = payAdminOwnerRemoteMode(process.env); } catch { throw toPayAdminOwnerApiError({ status: 503, code: 'PAY_ADMIN_OWNER_UNAVAILABLE' }); }
    if (remote !== true) {
      await this.prisma.payWebhookInbox.updateMany({ where: { state: 'PROCESSING', updatedAt: { lt: new Date(now.getTime() - 10 * 60_000) } }, data: { state: 'FAILED', lastError: 'STALE_PROCESSING' } });
      const due = await this.prisma.payWebhookInbox.findMany({ where: { state: { in: ['RECEIVED', 'FAILED'] }, nextAttemptAt: { lte: now } }, orderBy: { receivedAt: 'asc' }, take: limit, select: { id: true } });
      const out = { processed: 0, failed: 0, dead: 0 };
      for (const r of due) { const s = (await this.processRow(r.id)).state; if (s === 'PROCESSED') out.processed++; else if (s === 'DEAD') out.dead++; else out.failed++; }
      return out;
    }
    const client = this.payAdminClient;
    if (!client) throw toPayAdminOwnerApiError({ status: 503, code: 'PAY_ADMIN_OWNER_UNAVAILABLE' });
    return wrapPayAdminSeam(async () => {
      const v = assertPayAdminOwnerInput('payWebhookInboxDrain', { limit });
      return client.payWebhookInboxDrain({ limit: typeof v.limit === 'number' ? v.limit : 50 });
    });
  }

  /** Authorised manual replay (ops user, written reason, audited). Only FAILED or DEAD rows; the retry budget starts again. */
  async replay(id: string, actor: string, reason: string): Promise<{ state: string; result?: string | null }> {
    if (!reason || reason.trim().length < 10) throw badRequest('REASON_REQUIRED', 'A replay needs a written reason (at least 10 characters)');
    const row = await this.prisma.payWebhookInbox.findUnique({ where: { id } });
    if (!row) throw notFound('INBOX_EVENT_NOT_FOUND', 'Unknown inbox event');
    if (!['FAILED', 'DEAD'].includes(row.state)) throw conflict('NOT_REPLAYABLE', `Only FAILED or DEAD events can be replayed (this one is ${row.state})`);
    await this.prisma.$transaction([
      this.prisma.payWebhookInbox.update({ where: { id }, data: { state: 'FAILED', attempts: 0, nextAttemptAt: new Date(), replays: { increment: 1 }, lastReplayBy: actor, lastReplayAt: new Date() } }),
      this.prisma.auditLog.create({ data: { actor, action: 'pay.webhook_replay', resource: 'PayWebhookInbox', resourceId: id, metadata: { psp: row.psp, eventType: row.eventType, paymentRef: row.paymentRef, previousState: row.state, reason: reason.slice(0, 300) } } }),
    ]);
    return this.processRow(id);
  }

  /** Ops list: metadata only (never the event or raw body). */
  async list(state?: string, take?: number) {
    let remote = false;
    try { remote = payAdminOwnerRemoteMode(process.env); } catch { throw toPayAdminOwnerApiError({ status: 503, code: 'PAY_ADMIN_OWNER_UNAVAILABLE' }); }
    if (remote !== true) return this.listLocal(state, take);
    const client = this.payAdminClient;
    if (!client) throw toPayAdminOwnerApiError({ status: 503, code: 'PAY_ADMIN_OWNER_UNAVAILABLE' });
    return wrapPayAdminSeam(async () => {
      const v = assertPayAdminOwnerInput('payWebhookInboxList', { state, take });
      return client.payWebhookInboxList(v);
    });
  }

  private async listLocal(state?: string, take = 100) {
    const rows = await this.prisma.payWebhookInbox.findMany({ where: state ? { state } : {}, orderBy: { receivedAt: 'desc' }, take: Math.min(Math.max(take, 1), 500), select: { id: true, psp: true, eventId: true, eventType: true, paymentRef: true, state: true, result: true, attempts: true, failureClass: true, lastError: true, replays: true, lastReplayBy: true, lastReplayAt: true, receivedAt: true, processedAt: true, nextAttemptAt: true } });
    return rows;
  }

  async counts(): Promise<Record<string, number>> {
    const g = await this.prisma.payWebhookInbox.groupBy({ by: ['state'], _count: { _all: true } });
    return Object.fromEntries(g.map((x) => [x.state, x._count._all]));
  }
}
