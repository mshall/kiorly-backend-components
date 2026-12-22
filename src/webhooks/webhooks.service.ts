import { Inject, Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { inboxRunner } from '@kiorly/engines';
import { WebhookInboxStore } from './webhook-inbox.store';
import { validateEvent } from '@kiorly/contracts';
import { cfg } from '../common/config';
import { ApiError } from '../common/errors';
import { verifyWebhook } from '../common/hmac';
import { PartnerRegistry } from '../partners/partners-public';
import { isPatientIdentityEvent, patientIdentityReceiptPayload } from './patient-identity-events';
import { PrismaService } from '../prisma/prisma.service';
import { redactWebhookEnvelope } from '../common/webhook-redaction';
import { WebhookRouteRegistry, type WebhookRouteCtx, type WebhookRouteEnvelope } from '../common/ports/webhook-routes';
import { CROSS_PRODUCT_EVENTS, type CrossProductEventPort } from '../common/ports/cross-product-events.port';

/** Kiorly → Kiorly webhooks: HMAC-verified, de-duplicated on eventId, drive the KX-03 §05 transitions. The routing of an event type to its handler is a port (WebhookRouteRegistry): zones register their own routes, this shared receiver imports no zone module (service separation R3). */
/** The radiology and dental sources are RESTRICTED: they may send only the event types a zone registered for them (radiology report events, communication requests, vertical events); anything else is refused 403. */
@Injectable()
export class WebhooksService implements OnModuleInit {
  private readonly log = new Logger('webhooks');
  /** G-P1-05: the shared E46 inbox runner over Postgres (InboundEventInbox). Used only while KX_INBOUND_DLQ_ENABLED is on. */
  private runner!: inboxRunner.InboxRunner<undefined>;
  static readonly CONSUMER = 'kiorly.webhooks';
  constructor(private readonly prisma: PrismaService, private readonly partners: PartnerRegistry, private readonly registry: WebhookRouteRegistry, @Optional() @Inject(CROSS_PRODUCT_EVENTS) private readonly crossProduct?: CrossProductEventPort) {}

  onModuleInit() {
    this.runner = new inboxRunner.InboxRunner(new WebhookInboxStore(this.prisma));
    // operator replay re-applies a dead-lettered envelope through the same route (every effect is idempotent by its natural key)
    this.runner.register(WebhooksService.CONSUMER, async (_scope, payload) => {
      const { env, ctx } = payload as { env: any; ctx: { registrationId: string | null; source?: string; identityValid?: boolean } };
      const outcome = await this.route(env, ctx);
      await this.finishReceipt(env.eventId, outcome);
      return outcome;
    });
  }

  /** The sender scope of an inbound event: a replay names it and can only touch that sender's dead letters. */
  static scopeOf(source: string, registrationId: string | null) { return source === 'kiorly' ? 'kiorly' : `${source}:${registrationId ?? 'unregistered'}`; }

  private async finishReceipt(eventId: string, outcome: string) {
    await this.prisma.webhookReceipt.update({ where: { eventId }, data: { status: outcome === 'IGNORED' || outcome === 'UNKNOWN_BOOKING' || outcome === 'SCOPE_MISMATCH' ? 'IGNORED' : 'PROCESSED', processedAt: new Date(), error: outcome === 'UNKNOWN_BOOKING' ? 'no matching Kiorly booking or linked patient' : outcome === 'SCOPE_MISMATCH' ? 'waitlist offer outside the entry scope' : null } });
  }

  /** A route that throws is answered 500 so the sender retries; the class, status and code of what threw are logged (never the message body or envelope), so an operator can tell a transport failure from a defect. */
  private logRouteFailure(type: string, eventId: string, e: unknown) {
    const x = e as { name?: string; status?: number; code?: string; getStatus?: () => number };
    this.log.warn(`route ${type} (event ${eventId}) failed: ${x?.name ?? typeof e}${typeof x?.getStatus === 'function' ? ` status=${x.getStatus()}` : x?.status !== undefined ? ` status=${x.status}` : ''}${typeof x?.code === 'string' ? ` code=${x.code}` : ''}`);
  }

  /** G-P1-05: the route under the shared inbox runner. Transient failure: the receipt is dropped and the sender retries (attempts counted); after
   *  KX_INBOUND_MAX_ATTEMPTS, or a permanent (4xx) rejection, the event is dead-lettered and answered 200 DEAD_LETTERED so the sender stops. */
  private async receiveViaInbox(env: any, eventId: string, ctx: { registrationId: string | null; source: 'kiorly' | 'pharmacy' | 'lab' | 'radiology' | 'dental'; identityValid: boolean }) {
    const scope = WebhooksService.scopeOf(ctx.source, ctx.registrationId);
    const r = await this.runner.run({ orgId: scope, consumer: WebhooksService.CONSUMER, eventId, eventType: env.type, payload: { env, ctx } }, () => this.route(env, ctx).catch((e: unknown) => { this.logRouteFailure(env.type, eventId, e); throw e; }), {
      retry: { maxAttempts: Math.max(1, cfg().inboundMaxAttempts), baseMs: 0, capMs: 0, random: () => 0 }, // the sender's own retry cadence paces attempts; the runner counts them
      permanent: (e) => e instanceof ApiError && e.getStatus() < 500, onPermanent: 'dead',
      onDead: async (e, info) => { await this.prisma.auditLog.create({ data: { actor: 'system:webhooks', action: 'webhook.dead_lettered', resource: 'InboundEventInbox', resourceId: e.eventId, metadata: { scope, type: e.eventType, attempts: info.attempts, permanent: info.permanent } } }); },
    });
    if (r.outcome === 'APPLIED' || r.outcome === 'DUPLICATE_IGNORED') {
      const outcome = (r.value as string | undefined) ?? 'IGNORED';
      if (ctx.source === 'kiorly' && (outcome === 'APPLIED' || outcome === 'IGNORED')) await this.crossProduct?.onKiorlyEvent({ type: env.type, data: env.data }).catch(() => undefined);
      await this.finishReceipt(eventId, outcome);
      return { status: outcome };
    }
    if (r.outcome === 'DEAD_LETTERED') {
      await this.prisma.webhookReceipt.update({ where: { eventId }, data: { status: 'DEAD', processedAt: new Date(), error: 'dead-lettered: operator replay required' } });
      return { status: 'DEAD_LETTERED' };
    }
    await this.prisma.webhookReceipt.delete({ where: { eventId } }).catch(() => undefined); // RETRY_SCHEDULED / NOT_DUE: the sender re-delivers
    throw new ApiError(500, 'WEBHOOK_PROCESSING_FAILED', 'processing failed; retry', { retryable: true });
  }

  /** G-P1-05 ops: dead letters of one sender scope (ids, type, attempts, error; never the envelope). */
  async inbox(q: { scope?: string; state?: string; take?: number }) {
    const rows = await this.prisma.inboundEventInbox.findMany({ where: { consumer: WebhooksService.CONSUMER, ...(q.scope ? { orgId: q.scope } : {}), state: q.state ?? 'DEAD' }, orderBy: { updatedAt: 'desc' }, take: Math.min(q.take ?? 50, 200), select: { eventId: true, eventType: true, orgId: true, state: true, attempts: true, lastError: true, updatedAt: true } });
    return rows.map((r) => ({ eventId: r.eventId, type: r.eventType, scope: r.orgId, state: r.state, attempts: r.attempts, lastError: r.lastError, updatedAt: r.updatedAt.toISOString() }));
  }

  /** G-P1-05 ops: controlled replay. The operator names the sender scope and the event ids; only DEAD rows of that scope are reset and re-applied. Audited with the reason. */
  async replay(actor: string, b: { scope: string; eventIds: string[]; reason: string }) {
    const r = await this.runner.replayAndApply(b.scope, WebhooksService.CONSUMER, b.eventIds);
    await this.prisma.auditLog.create({ data: { actor, action: 'webhook.replay', resource: 'InboundEventInbox', resourceId: b.scope, metadata: { eventIds: b.eventIds, reason: b.reason.slice(0, 300), reset: r.reset, results: r.results } as any } });
    return r;
  }

  /** `source` selects the shared secret: kiorly (Clinic) | pharmacy | lab | radiology (registered RADIOLOGY client key, report events only). Same signature scheme (`sha256=HMAC(ts.rawBody)`) and eventId de-duplication for all. */
  async receive(raw: string, h: { signature?: string; timestamp?: string; eventIdHeader?: string; clientKey?: string }, source: 'kiorly' | 'pharmacy' | 'lab' | 'radiology' | 'dental' = 'kiorly') {
    // Partners sign with a PER-PARTNER secret selected by X-Kiorly-Client-Key (PartnerRegistry); Kiorly Clinic keeps the single global secret.
    const auth = source === 'kiorly' ? { secret: cfg().kiorlyWebhookSecret, registrationId: null as string | null } : await this.partners.webhookAuth(source === 'pharmacy' ? 'PHARMACY' : source === 'radiology' ? 'RADIOLOGY' : source === 'dental' ? 'DENTAL' : 'LAB', h.clientKey);
    const secret = auth?.secret; const registrationId = auth?.registrationId ?? null; // the registration whose secret verified this event: it may only touch its own orders / bookings
    if (!secret || !verifyWebhook(secret, h.signature, raw, h.timestamp)) throw new ApiError(401, 'INVALID_SIGNATURE', 'Webhook signature rejected');
    let env: any;
    try { env = JSON.parse(raw); } catch { throw new ApiError(400, 'INVALID_JSON', 'Body is not JSON'); }
    // A signed sender is trusted, but a malformed envelope (null, array, numeric eventId, object type, 5 kB id) must be a 400 the sender can see, not a TypeError / Prisma
    // validation error that answers 500 and is retried forever (poison message).
    if (!env || typeof env !== 'object' || Array.isArray(env)) throw new ApiError(400, 'INVALID_ENVELOPE', 'Body must be a JSON object');
    const eventId: string = env.eventId ?? h.eventIdHeader;
    if (typeof eventId !== 'string' || !eventId || eventId.length > 200 || typeof env.type !== 'string' || !env.type || env.type.length > 120) throw new ApiError(400, 'INVALID_ENVELOPE', 'eventId and type required (strings)');
    if (env.data !== undefined && env.data !== null && (typeof env.data !== 'object' || Array.isArray(env.data))) throw new ApiError(400, 'INVALID_ENVELOPE', 'data must be an object');
    if (env.aggregateId !== undefined && env.aggregateId !== null && (typeof env.aggregateId !== 'string' || env.aggregateId.length > 200)) throw new ApiError(400, 'INVALID_ENVELOPE', 'aggregateId must be a string');
    if (source === 'radiology' && !this.registry.sourcePermits(source, env.type)) throw new ApiError(403, 'EVENT_NOT_PERMITTED', 'This source may only send radiology report events'); // a signed radiology product can never speak for the Clinic, Lab or Pharmacy
    if (source === 'dental' && !this.registry.sourcePermits(source, env.type)) throw new ApiError(403, 'EVENT_NOT_PERMITTED', 'This source may only send the vertical events');
    let receiptPayload: unknown = null; let identityValid = false;
    if (isPatientIdentityEvent(env.type)) { // contracts 1.21.0 patient identity events: validated against the contract (also in production), kept minimal, no business behaviour
      const p = patientIdentityReceiptPayload(env);
      if (!p.valid) this.log.warn(`event ${env.type} failed contract schema: ${p.errors?.join('; ')}`);
      receiptPayload = p.payload; identityValid = p.valid;
    } else if (!cfg().isProd) {
      const v = validateEvent(env.type, env); // schema drift is logged, never rejected (forward compatible)
      if (!v.valid) this.log.warn(`event ${env.type} failed contract schema: ${(v as any).errors?.slice(0, 2).join('; ')}`);
    }
    // dedupe on eventId (insert-or-ignore is the lock)
    const inserted = await this.prisma.webhookReceipt.createMany({ data: [{ eventId, source, type: env.type, aggregateId: env.aggregateId, payload: (receiptPayload ?? redactWebhookEnvelope(env)) as any }], skipDuplicates: true });
    if (!inserted.count) return { status: 'DUPLICATE' };
    if (cfg().inboundDlqEnabled) return this.receiveViaInbox(env, eventId, { registrationId, source, identityValid });
    try {
      const outcome = await this.route(env, { registrationId, source, identityValid });
      if (source === 'kiorly' && (outcome === 'APPLIED' || outcome === 'IGNORED')) await this.crossProduct?.onKiorlyEvent({ type: env.type, data: env.data }).catch(() => undefined); // GRW-P4-A: type and ids only; never fails the webhook
      await this.finishReceipt(eventId, outcome);
      return { status: outcome };
    } catch (e) {
      // allow Kiorly's retry to re-deliver: drop the receipt so the next attempt is processed
      this.logRouteFailure(env.type, eventId, e);
      await this.prisma.webhookReceipt.delete({ where: { eventId } }).catch(() => undefined);
      throw new ApiError(500, 'WEBHOOK_PROCESSING_FAILED', (e as Error).message);
    }
  }

  private route(env: WebhookRouteEnvelope, ctx: WebhookRouteCtx): Promise<string> { return this.registry.route(env, ctx); }
}
