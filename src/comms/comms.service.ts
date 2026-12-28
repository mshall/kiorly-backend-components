import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { COMMS_PURPOSES, signControlPlaneRequest, validateCommunicationRequest, validateOptOutRequest, purposeOf, type CommsChannel } from '@kiorly/contracts';
import { PhiGuard, resolveTemplateLocale } from '@kiorly/contracts/notify';
import { DEFAULT_SUPPORT, isLocaleId, REVIEW_RANK, type ReviewStatus } from '@kiorly/contracts/i18n';
import { ContentI18nService } from '../content-i18n/content-i18n-public';
import './comms-templates.i18n';
import { cfg } from '../common/config';
import { decryptField, encryptField } from '../common/crypto';
import { ApiError } from '../common/errors';
import { signWebhook } from '@kiorly/contracts';
import { newId } from '../common/ids';
import { addressHash } from '../common/privacy-hash';
import { FlagsService } from '../control-plane/flags-service-public';
import { MessagingHub } from '../messaging/messaging-public';
import { OutboxService } from '../outbox/outbox-public';
import { PrismaService } from '../prisma/prisma.service';
import { PgRateLimiter } from '../common/rate-limit';
import { checkVariables, render, TEMPLATE_PREFIX, withLinks, type CommsTemplate } from './comms-templates';
import { CommsAdminService } from './comms-admin.service';
import { wouldRoute } from './reply-routing';
import { InboundRelayService, INBOUND_RELAY_TYPE, MESSAGING_INBOUND_RECEIVED, isInboundRelayEnabled, type InboundRelayMessage } from './inbound-relay';
import { parseSecretRef } from '../channel-config/channel-config-public';
import { purposeClass, route, type Suppression } from './comms-routing';
import { WebPushSender, type WebPushSubscription } from './web-push.sender';
import { attemptCost } from './comms-cost';
import { providerOrderFor, rateFor } from '../channel-config/channel-config-public';

const CALLBACK = 'comms.status_callback';
const PRE_HANDOFF = new Set(['ACCEPTED', 'SCHEDULED']);
const phi = new PhiGuard();
const err = (http: number, code: string, message: string, extra: Record<string, unknown> = {}) => new ApiError(http, code, message, extra);

/**
 * Rendering pinned on the Communication at accept time (W2-MP-CONTENT): the language the recipient's product asked for, the language it is rendered in, the template version and the
 * version and review status of the fr or es translation used. Language policy for the ingress: the recipient language is part of the request (the owning product knows the recipient,
 * the staff member who triggered it is never consulted) and is PINNED when the communication is accepted, so a queued or scheduled send and every retry keep the same wording. The
 * pin fixes the wording only: the rollout flags and the review rules are evaluated again at every attempt, so switching a language OFF (or withdrawing a translation) stops fr and es
 * text for messages already queued, which then go out in the approved source language and say so. A pinned translation version that was superseded in the meantime is still used
 * while it is not withdrawn and not stale, so one communication never changes wording between its attempts.
 */
export interface CommsPin {
  v: 1; requested: string; rendered: string; degraded: boolean; templateVersion: number;
  translation: { text: { version: number; review: string; origin: string }; subject: { version: number; review: string; origin: string } } | null;
  notice: { code: 'SOURCE_LANGUAGE_FALLBACK'; reason: string; shownIn: string } | null;
}
const normLocale = (v: unknown): 'ar' | 'en' | 'fr' | 'es' => (typeof v === 'string' && isLocaleId(v) ? (v as 'ar' | 'en' | 'fr' | 'es') : 'ar');

interface Contact { phone?: string; email?: string; push?: Array<{ deviceRef: string; token: string }>; webPush?: WebPushSubscription[] }
/** Launch-locked (contracts 1.40.0): off = WEB_PUSH counts as unavailable and the chain moves on. */
const WEB_PUSH_FLAG = 'kiorly.comms_web_push';
type Body = Record<string, any>;

/**
 * ADR-101 brief A: the single communication layer's ingress and routing engine. Every product (and Kiorly itself, in-process) asks the hub with a template key
 * and typed variables; the hub authorises, validates, de-duplicates, applies consent and suppression, picks the purpose chain, respects quiet hours, sends
 * through MessagingHub (which keeps MessageLog, the adapters, the real-mode gate, the test-mode allow-list and per-provider failover) with channel fallback,
 * records attempts, audits, and reports Delivered/Failed back to the product over a signed callback (the platform outbox retries it).
 * Behind kiorly.comms_ingress (launch-locked, OFF): OFF answers 403 COMMS_DISABLED and the products keep their own senders.
 */
@Injectable()
export class CommsService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('comms');
  private timer?: NodeJS.Timeout;
  private readonly limiter: PgRateLimiter;
  constructor(private readonly prisma: PrismaService, private readonly hub: MessagingHub, private readonly flags: FlagsService, private readonly outbox: OutboxService, private readonly admin: CommsAdminService, private readonly content: ContentI18nService) { this.limiter = new PgRateLimiter(prisma as never); }

  private webPushSender?: WebPushSender;
  /** Simulated-only Web Push sender (ADR-101, contracts 1.40.0); see web-push.sender.ts. */
  private get webPush(): WebPushSender { return (this.webPushSender ??= new WebPushSender(this.prisma)); }
  /** P12-02-6: owner-side HELD inbound relay (created in onModuleInit; the hub and the outbox handler both call it). */
  private inboundRelay!: InboundRelayService;

  onModuleInit() {
    this.outbox.register(CALLBACK, (e) => this.deliverCallback(e.payload));
    // F2: explicit bc-side switch, default OFF. Only `COMMS_INBOUND_RELAY=true` registers the hub participant; otherwise receive() keeps the
    // old direct-create path (no transaction, no HELD row) even when the marketplace product already has a callbackUrl.
    const relayEnabled = isInboundRelayEnabled();
    this.inboundRelay = new InboundRelayService({
      prisma: this.prisma as never,
      modeOf: (channel) => this.hub.channelMode(channel as never),
      post: (m, meta) => this.postInboundRelay(m, meta),
      enabled: () => relayEnabled,
      logger: this.log,
    });
    if (relayEnabled) this.hub.setInboundRelay(this.inboundRelay);
    this.outbox.register(INBOUND_RELAY_TYPE, (e) => this.inboundRelay.deliver(e));
    this.hub.onSuppressed((e) => this.fanOutOptOut({ ...e, lifted: false }));
    this.hub.onReply((m) => this.routeReply(m as never));
    this.hub.onStatusChanged((messageLogId) => this.onMessageStatus(messageLogId));
    if (cfg().jobsEnabled) { this.timer = setInterval(() => void this.tick().catch((e) => this.log.warn((e as Error).message)), 30_000); this.timer.unref(); }
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }

  /**
   * The language decision of one communication (see CommsPin). Order: what the recipient's product asked for, reduced by the rollout (flags plus the messaging switch) and by the review
   * rules of the content layer (published, current, reviewed enough for the domain of the text; the subject must qualify as well as the text), falling back along the contract chain
   * fr, es to en to ar. Returns the template to render (with the fr or es text attached when one may be shown) and the pin to store.
   */
  async langFor(tpl: CommsTemplate, requestedRaw: string, ctx: { market: string; orgId: string }, pin?: CommsPin | null): Promise<{ rendered: 'ar' | 'en' | 'fr' | 'es'; tpl: CommsTemplate; pin: CommsPin }> {
    const requested = normLocale(requestedRaw);
    const support = await this.content.messagingSupport(ctx).catch(() => DEFAULT_SUPPORT);
    const ov = await this.content.overlayFor('COMMS_TEMPLATE', tpl.key, ['text', 'subject']);
    const review: Partial<Record<'fr' | 'es', ReviewStatus>> = {};
    for (const l of ['fr', 'es'] as const) {
      const t = ov[l]?.text, sj = ov[l]?.subject;
      if (t && sj) review[l] = REVIEW_RANK[t.effectiveReview] <= REVIEW_RANK[sj.effectiveReview] ? t.effectiveReview : sj.effectiveReview;
    }
    const r = resolveTemplateLocale(review, requested, support);
    const rendered = r.locale;
    let i18n: CommsTemplate['i18n']; let translation: CommsPin['translation'] = null; let reason: string | undefined;
    if (rendered === 'fr' || rendered === 'es') {
      let t = ov[rendered]!.text!, sj = ov[rendered]!.subject!;
      let text = t.text, subject = sj.text;
      const pinned = pin?.rendered === rendered ? pin.translation : null;
      if (pinned && (pinned.text.version !== t.version || pinned.subject.version !== sj.version)) {
        // the published version moved on since this communication was accepted: keep the pinned wording while it is neither withdrawn nor stale
        const [pt, ps] = await Promise.all([this.content.pinnedText('COMMS_TEMPLATE', tpl.key, 'text', rendered, pinned.text.version), this.content.pinnedText('COMMS_TEMPLATE', tpl.key, 'subject', rendered, pinned.subject.version)]);
        if (pt && ps) { text = pt.text; subject = ps.text; t = { ...t, version: pinned.text.version, storedReview: pt.storedReview as never, origin: 'DB' }; sj = { ...sj, version: pinned.subject.version, storedReview: ps.storedReview as never, origin: 'DB' }; }
      }
      i18n = { [rendered]: { text, subject } };
      translation = { text: { version: t.version, review: t.storedReview, origin: t.origin }, subject: { version: sj.version, review: sj.storedReview, origin: sj.origin } };
    } else if (requested === 'fr' || requested === 'es') {
      const t = ov[requested]?.text, sj = ov[requested]?.subject;
      reason = !support[requested]?.messaging ? 'LANGUAGE_NOT_ENABLED_FOR_MESSAGING' : !t || !sj ? 'NO_TRANSLATION' : (!t.renderable ? t.reason : sj.reason) ?? 'UNREVIEWED';
    }
    return {
      rendered, tpl: i18n ? { ...tpl, i18n } : tpl,
      pin: { v: 1, requested, rendered, degraded: rendered !== requested, templateVersion: tpl.version, translation, notice: reason ? { code: 'SOURCE_LANGUAGE_FALLBACK', reason, shownIn: rendered } : null },
    };
  }

  /** Scheduled sends that are due, MessageLog status sync, nonce and retention purge. */
  async tick(now = new Date()) {
    const due = await this.prisma.communication.findMany({ where: { state: 'SCHEDULED', notBefore: { lte: now } }, take: 200 });
    for (const c of due) await this.dispatch(c.id, now).catch((e) => this.log.warn(`dispatch ${c.id}: ${(e as Error).message}`));
    await this.syncStatuses();
    await this.escalateStalled(now);
    await this.prisma.commsNonce.deleteMany({ where: { seenAt: { lt: new Date(now.getTime() - 10 * 60_000) } } });
    await this.prisma.communication.updateMany({ where: { finalAt: { lt: new Date(now.getTime() - 7 * 86400_000) }, purgedAt: null }, data: { contactEnc: null, variablesEnc: null, purgedAt: now } });
    // OTP codes are never kept: an OTP communication's variables (the code) are purged once it is final or expired; the fallback channel needs them until then
    await this.prisma.communication.updateMany({ where: { purpose: 'OTP', variablesEnc: { not: null }, OR: [{ finalAt: { not: null } }, { expiresAt: { lt: now } }] }, data: { variablesEnc: null } });
    if (this.inboundRelay) await this.inboundRelay.scrubDead(now).catch((e) => this.log.warn(`comms inbound relay scrub: ${(e as Error).message}`));
    // P12-30: the hourly comms audit seal moved OFF the producer path into the owner composition (`AuditChainOwnerModule.forRoot({ producers, commsTimer })` -> AuditChainSealTimer, chain `comms`, actor `system:comms`). No seal call here: a producer root neither seals nor swallows a seal failure, and a held/failed owner seal surfaces through the owner timer alert counter.
  }

  private async audit(actor: string, action: string, id: string, metadata: Record<string, unknown>) {
    await this.prisma.auditLog.create({ data: { actor, action: `comms.${action}`, resource: 'Communication', resourceId: id, metadata: metadata as any } });
  }

  // ─────────────── 1-3: authorise, validate, idempotency ───────────────

  async request(product: string, idemHeader: string | undefined, body: Body): Promise<{ status: number; body: Record<string, unknown> }> {
    const v = validateCommunicationRequest(body, { product: product });
    if (!v.valid) { const c = v.code ?? 'VALIDATION_FAILED'; throw err(httpOf(c), c, 'Request refused', { details: v.errors }); }
    if (idemHeader !== undefined && idemHeader !== body.idempotencyKey) throw err(400, 'IDEMPOTENCY_KEY_MISMATCH', 'Idempotency-Key header and body differ');
    if (product !== 'kiorly') {
      const binding = await this.prisma.commsProductConfig.findUnique({ where: { product } });
      if (!binding || !binding.orgIds.includes(body.orgId)) throw err(403, 'ORG_NOT_ALLOWED', 'This product key may not send for this organisation');
    }
    const market = body.market ?? 'EG';
    const orgLim = await this.limiter.hit(`comms:org:${product}:${body.orgId}`, commsOrgRatePerMin(), 60_000); // per organisation inside the product budget: one tenant cannot use the whole product's share
    if (!orgLim.ok) throw err(429, 'RATE_LIMITED', 'Budget for this organisation exceeded', { retryable: true, retryAfterSeconds: orgLim.retryAfterSec });
    if (!(await this.flags.isEnabled('kiorly.comms_ingress', { market, orgId: body.orgId }))) throw err(403, 'COMMS_DISABLED', 'The communications ingress is off for this organisation', { retryable: false });
    const tpl = await this.admin.resolve(body.templateKey);
    if (!tpl || !tpl.key.startsWith(`${TEMPLATE_PREFIX[product] ?? '\u0000'}.`)) throw err(404, 'TEMPLATE_UNKNOWN', 'Unknown template for this product');
    if (!tpl.purposes.includes(body.purpose)) throw err(422, 'TEMPLATE_VARIABLE_NOT_ALLOWED', 'Template not usable for this purpose', { details: ['/templateKey'] });
    const vars = { ...((body.variables ?? {}) as Record<string, string | number>) };
    // contracts 1.61.0: deepLink SURVEY carries the signed survey token; a template that takes a link (the review invitation) uses it when the product sent no link itself
    const dl = body.deepLink as { kind?: string; ref?: string } | undefined;
    if (dl?.kind === 'SURVEY' && typeof dl.ref === 'string' && dl.ref && vars.link === undefined && 'link' in tpl.variables) vars.link = dl.ref;
    const vc = checkVariables(tpl, vars);
    if (vc.code) throw err(422, vc.code, 'Template variables refused', { details: vc.paths });
    const lang = await this.langFor(tpl, normLocale(body.locale), { market, orgId: body.orgId });
    const locale = lang.rendered;
    const rendered = render(lang.tpl, locale, withLinks(tpl.key, vars));
    const hits = [...phi.scan('SMS', { text: rendered.text } as any), ...phi.scan('SMS', { text: Object.values(vars).join(' ') } as any)];
    if (hits.length) throw err(422, 'PHI_NOT_ALLOWED', 'Clinical content or identifiers are not allowed in variables', { details: [...new Set(hits)] });

    const bodyHash = createHash('sha256').update(stable(body)).digest('hex');
    const existing = await this.prisma.communication.findUnique({ where: { product_orgId_idempotencyKey: { product, orgId: body.orgId, idempotencyKey: body.idempotencyKey } } });
    if (existing) {
      if (existing.bodyHash !== bodyHash) throw err(409, 'IDEMPOTENCY_KEY_REUSED', 'Idempotency key reused with another body');
      return { status: 200, body: { communicationId: existing.id, idempotencyKey: existing.idempotencyKey, status: 'DUPLICATE', plannedChannels: existing.plannedChannels, dryRun: existing.dryRun } };
    }

    // dedupe window per (organisation, recipient, purpose)
    if (body.dedupe?.key) {
      const until = new Date(Date.now() + Number(body.dedupe.windowSeconds ?? 3600) * 1000);
      const hit = await this.prisma.communicationDedupe.findUnique({ where: { orgId_recipientRef_purpose_key: { orgId: body.orgId, recipientRef: body.recipient.ref, purpose: body.purpose, key: body.dedupe.key } } });
      if (hit && hit.until > new Date()) return this.recordSuppressed(product, body, bodyHash, 'DEDUPED');
      await this.prisma.communicationDedupe.upsert({ where: { orgId_recipientRef_purpose_key: { orgId: body.orgId, recipientRef: body.recipient.ref, purpose: body.purpose, key: body.dedupe.key } }, create: { orgId: body.orgId, recipientRef: body.recipient.ref, purpose: body.purpose, key: body.dedupe.key, until }, update: { until } });
    }

    // 4-6: consent and suppression, chain, quiet hours
    const contact: Contact = { phone: body.recipient.phone, email: body.recipient.email, push: body.recipient.push, webPush: body.recipient.webPush };
    const decision = await this.decide(body, contact, market);
    if (decision.kind === 'SUPPRESSED') return this.recordSuppressed(product, body, bodyHash, decision.reason);

    const id = newId('kx_cm');
    const p = purposeOf(body.purpose)!;
    const expiresAt = body.expiresAt ? new Date(body.expiresAt) : new Date(Date.now() + p.ttlSeconds * 1000);
    try {
      await this.prisma.communication.create({ data: {
        id, product, orgId: body.orgId, branchId: body.branchId, market, purpose: body.purpose, templateKey: tpl.key, templateVersion: tpl.version, locale, renderInfo: lang.pin as never, recipientRef: body.recipient.ref, recipientKind: body.recipient.kind, subjectRef: body.recipient.subjectRef,
        contactEnc: encryptField(JSON.stringify(contact)), contactHashes: [contact.phone, contact.email].filter(Boolean).map((a) => addressHash(a!)), variablesEnc: encryptField(JSON.stringify(vars)), consentBasis: body.consent.basis, consentRef: body.consent.consentRef, idempotencyKey: body.idempotencyKey, bodyHash,
        state: decision.kind === 'SCHEDULED' ? 'SCHEDULED' : 'ACCEPTED', plannedChannels: decision.chain, notBefore: decision.kind === 'SCHEDULED' ? new Date(decision.at) : null, expiresAt, dryRun: !!body.dryRun, correlationId: body.correlationId,
      } });
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') return this.request(product, idemHeader, body); // a concurrent identical request won: answer as its duplicate
      throw e;
    }
    await this.audit(product, 'accepted', id, { purpose: body.purpose, orgId: body.orgId, chain: decision.chain, scheduled: decision.kind === 'SCHEDULED', dryRun: !!body.dryRun });
    if (decision.kind === 'SEND') await this.dispatch(id);
    return { status: 202, body: { communicationId: id, idempotencyKey: body.idempotencyKey, status: decision.kind === 'SCHEDULED' ? 'SCHEDULED' : 'ACCEPTED', plannedChannels: decision.chain, ...(decision.kind === 'SCHEDULED' ? { scheduledFor: new Date(decision.at).toISOString() } : {}), dryRun: !!body.dryRun, contractVersion: '1.28.0' } };
  }

  private async decide(body: Body, contact: Contact, market: string) {
    const webPushOn = !!contact.webPush?.length && (await this.flags.isEnabled(WEB_PUSH_FLAG, { market, orgId: body.orgId }));
    const addresses: Partial<Record<CommsChannel, boolean>> = { SMS: !!contact.phone, WHATSAPP: !!contact.phone, EMAIL: !!contact.email, PUSH: !!contact.push?.length, WEB_PUSH: webPushOn };
    const hashes = [contact.phone, contact.email].filter(Boolean).map((a) => addressHash(a!));
    const rows = hashes.length ? await this.prisma.communicationSuppression.findMany({ where: { market, addressHash: { in: hashes }, liftedAt: null } }) : [];
    const suppressions: Suppression[] = rows.map((r) => {
      const ch = r.channel as Suppression['channel'];
      // a phone STOP covers the phone channels it was recorded on; a suppression keyed on the e-mail hash only ever affects EMAIL
      return { channel: r.addressHash === (contact.email ? addressHash(contact.email) : '') && ch !== 'ALL' ? 'EMAIL' : ch, reason: r.reason as Suppression['reason'] };
    });
    const quiet = new Map<CommsChannel, number | null>();
    for (const c of ['WHATSAPP', 'SMS', 'EMAIL', 'PUSH', 'WEB_PUSH'] as CommsChannel[]) quiet.set(c, await this.hub.quietUntil(c as never, market));
    return route({ purpose: body.purpose, restriction: body.channels, preferred: body.recipient.preferredChannels, addresses, suppressions, quietUntil: (c) => quiet.get(c) ?? null, notBefore: body.notBefore ? Date.parse(body.notBefore) : undefined, now: Date.now() });
  }

  private async recordSuppressed(product: string, body: Body, bodyHash: string, reason: string) {
    const id = newId('kx_cm');
    await this.prisma.communication.create({ data: { id, product, orgId: body.orgId, market: body.market ?? 'EG', purpose: body.purpose, templateKey: body.templateKey, locale: normLocale(body.locale), recipientRef: body.recipient.ref, recipientKind: body.recipient.kind, consentBasis: body.consent.basis, idempotencyKey: body.idempotencyKey, bodyHash, state: 'SUPPRESSED', failureCode: reason === 'DEDUPED' ? null : reason, dryRun: !!body.dryRun, finalAt: new Date() } }).catch(() => undefined);
    await this.audit(product, 'suppressed', id, { purpose: body.purpose, reason });
    return { status: 202, body: { communicationId: id, idempotencyKey: body.idempotencyKey, status: 'SUPPRESSED', suppressedReason: reason, dryRun: !!body.dryRun, contractVersion: '1.28.0' } };
  }

  // ─────────────── 7-8: send with fallback ───────────────

  /** Walks the planned chain: the first channel the provider ACCEPTS wins; a failure moves to the next channel (MARKETING never falls back). dryRun records the decision and sends nothing. */
  async dispatch(id: string, now = new Date()) {
    const claimed = await this.prisma.communication.updateMany({ where: { id, state: { in: ['ACCEPTED', 'SCHEDULED'] } }, data: { state: 'IN_PROGRESS' } });
    if (!claimed.count) return;
    const c = await this.prisma.communication.findUniqueOrThrow({ where: { id } });
    if (c.expiresAt && c.expiresAt <= now) return this.finish(c.id, 'EXPIRED', 'EXPIRED');
    if (c.dryRun) { await this.prisma.communication.update({ where: { id }, data: { state: 'SENT', finalAt: now } }); await this.audit('system:comms', 'dry_run', id, { chain: c.plannedChannels }); return; }
    await this.walk(c, c.plannedChannels as CommsChannel[], 0);
  }

  /** Sends on `channels` in order from attempt number n0+1: the first channel a provider accepts wins (SENT); none = FAILED ALL_CHANNELS_FAILED. */
  private async walk(c: NonNullable<Awaited<ReturnType<PrismaService['communication']['findUnique']>>>, channels: CommsChannel[], n0: number, failIfNone = true) {
    const contact = JSON.parse(decryptField(c.contactEnc!)) as Contact;
    const vars = JSON.parse(decryptField(c.variablesEnc!)) as Record<string, string | number>;
    const tpl = (await this.admin.resolve(c.templateKey))!;
    // the pinned wording (see CommsPin): the same language and translation version at every attempt, unless the rollout or the review rules no longer allow it
    const pin = (c.renderInfo ?? null) as CommsPin | null;
    const lang = await this.langFor(tpl, pin?.requested ?? c.locale, { market: c.market, orgId: c.orgId }, pin);
    const r = render(lang.tpl, lang.rendered, withLinks(c.templateKey, vars)); // a link token becomes a URL on the product's public host, or is left out
    // WhatsApp has no approved fr or es template (nothing is submitted for them): that channel carries the approved source language
    const rWa = lang.rendered === 'fr' || lang.rendered === 'es' ? render(tpl, 'en', withLinks(c.templateKey, vars)) : r;
    if (!pin || pin.rendered !== lang.pin.rendered || JSON.stringify(pin.translation) !== JSON.stringify(lang.pin.translation)) await this.prisma.communication.update({ where: { id: c.id }, data: { renderInfo: lang.pin as never, locale: lang.rendered } });
    const cls = purposeClass(c.purpose);
    const prof = await this.admin.activeSender(c.orgId, c.market); // ADR-101 step 7: the approved sender identity of the organisation
    const sender = prof ? { emailFromName: prof.emailFromName, replyTo: prof.replyTo, smsSenderId: prof.smsSenderId } : undefined;
    let n = n0;
    for (const channel of channels) {
      if (channel === 'WEB_PUSH') {
        for (const sub of contact.webPush ?? []) {
          n++;
          const res = await this.webPush.send({ messageId: `${c.id}:${n}`, sub, templateId: c.templateKey, locale: lang.rendered, title: r.subject, body: r.text, urgency: cls === 'SAFETY' || cls === 'SECURITY' ? 'high' : 'normal', ttlSeconds: c.expiresAt ? Math.max(0, Math.floor((c.expiresAt.getTime() - Date.now()) / 1000)) : undefined });
          await this.prisma.communicationAttempt.create({ data: { communicationId: c.id, attemptNo: n, channel, provider: res.provider, messageLogId: res.id, status: res.ok ? 'SENT' : 'FAILED', failureCode: res.ok ? null : mapFailure(res.error), ...(res.ok ? attemptCost(channel, r.text, rateFor(channel, res.provider)) : {}) } });
          await this.audit('system:comms', 'attempt', c.id, { channel, attemptNo: n, ok: res.ok });
          if (res.ok) { await this.prisma.communication.update({ where: { id: c.id }, data: { state: 'SENT' } }); return; }
        }
        if (cls === 'MARKETING') break;
        continue;
      }
      const targets = channel === 'PUSH' ? (contact.push ?? []).map((p) => p.token) : [channel === 'EMAIL' ? contact.email : contact.phone].filter(Boolean) as string[];
      for (const to of targets) {
        n++;
        const res = await this.hub.send({ messageId: `${c.id}:${n}`, providerOrder: providerOrderFor(channel, c.purpose), channel: channel as never, to, templateId: c.templateKey, locale: channel === 'WHATSAPP' && (lang.rendered === 'fr' || lang.rendered === 'es') ? 'en' : lang.rendered, body: (channel === 'WHATSAPP' ? rWa : r).text, subject: (channel === 'WHATSAPP' ? rWa : r).subject, requestedLocale: lang.pin.requested, templateVersion: lang.pin.templateVersion, ...(lang.pin.translation && channel !== 'WHATSAPP' ? { translationVersion: lang.pin.translation.text.version, translationReview: lang.pin.translation.text.review } : {}), market: c.market, variables: Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, String(v)])), messageClass: cls === 'SAFETY' ? 'SECURITY' : (cls as never), ...(sender ? { sender } : {}) });
        await this.prisma.communicationAttempt.create({ data: { communicationId: c.id, attemptNo: n, channel, provider: (res as { provider?: string }).provider ?? null, messageLogId: (res as { id?: string }).id, status: res.ok ? 'SENT' : 'FAILED', failureCode: res.ok ? null : mapFailure((res as { error?: string }).error), ...(res.ok ? attemptCost(channel, r.text, rateFor(channel, (res as { provider?: string }).provider)) : {}) } });
        await this.audit('system:comms', 'attempt', c.id, { channel, attemptNo: n, ok: res.ok });
        if (res.ok) { await this.prisma.communication.update({ where: { id: c.id }, data: { state: 'SENT' } }); return; }
      }
      if (cls === 'MARKETING') break;
    }
    if (failIfNone) await this.finish(c.id, 'FAILED', 'ALL_CHANNELS_FAILED');
    else await this.prisma.communication.update({ where: { id: c.id }, data: { state: 'SENT' } }); // the earlier channel may still deliver
  }

  /**
   * Step 8, the time part: a SENT communication with no delivery receipt within its purpose's step time (OTP 30 s, SAFETY_ALERT 60 s, others 10 min) moves on
   * to the next channel of its chain. MARKETING never moves on; an expired one stops. The earlier channel's late receipt still counts (first DELIVERED wins).
   */
  async escalateStalled(now = new Date()) {
    let moved = 0;
    const open = await this.prisma.communication.findMany({ where: { state: 'SENT', dryRun: false, purpose: { not: 'MARKETING' } }, include: { attempts: { orderBy: { attemptNo: 'asc' } } }, take: 500 });
    for (const c of open) {
      const last = c.attempts.at(-1); if (!last) continue;
      if (now.getTime() - last.at.getTime() < stepTimeoutMs(c.purpose)) continue;
      if (purposeClass(c.purpose) === 'MARKETING' || (c.expiresAt && c.expiresAt <= now)) continue;
      const tried = new Set(c.attempts.map((a) => a.channel));
      const rest = (c.plannedChannels as CommsChannel[]).filter((ch) => !tried.has(ch));
      if (!rest.length) continue;
      const claimed = await this.prisma.communication.updateMany({ where: { id: c.id, state: 'SENT', updatedAt: c.updatedAt }, data: { state: 'IN_PROGRESS' } });
      if (!claimed.count) continue;
      await this.audit('system:comms', 'step_timeout', c.id, { from: last.channel, next: rest[0] });
      await this.walk(c, rest, c.attempts.length, false);
      moved++;
    }
    return moved;
  }

  private async finish(id: string, state: 'DELIVERED' | 'READ' | 'FAILED' | 'EXPIRED' | 'CANCELLED', failureCode?: string, channel?: string) {
    const now = new Date();
    const c = await this.prisma.communication.update({ where: { id }, data: { state, failureCode: failureCode ?? null, finalAt: now }, include: { attempts: { orderBy: { attemptNo: 'asc' } } } });
    await this.audit('system:comms', 'final', id, { state, failureCode });
    if (c.dryRun || c.product === 'kiorly') return; // in-process callers read the row
    const base = { communicationId: c.id, idempotencyKey: c.idempotencyKey, orgId: c.orgId, recipientRef: c.recipientRef, purpose: c.purpose, eventVersion: 1 };
    const tried = [...new Set(c.attempts.map((a) => a.channel))];
    const env = state === 'DELIVERED'
      ? { type: 'CommunicationDelivered', data: { ...base, channel: channel ?? tried.at(-1), attemptNo: c.attempts.length, fallbackUsed: tried.length > 1, deliveredAt: now.toISOString() } }
      : state === 'READ' ? { type: 'CommunicationRead', data: { ...base, channel: channel ?? tried.at(-1), readAt: now.toISOString() } }
      : { type: 'CommunicationFailed', data: { ...base, failureCode: failureCode ?? 'ALL_CHANNELS_FAILED', channelsTried: tried, ...(tried.length ? { lastChannel: tried.at(-1) } : {}), resubmittable: failureCode === 'ALL_CHANNELS_FAILED', deadDeviceRefs: [], ...(await this.deadSubscriptionRefs(c.attempts)), failedAt: now.toISOString() } };
    await this.outbox.enqueue(this.prisma, { type: CALLBACK, aggregateType: 'Communication', aggregateId: c.id, target: `PRODUCT:${c.product}`, payload: { product: c.product, eventId: randomUUID(), ...env }, dedupeKey: `${CALLBACK}:${c.id}:${state}` });
  }

  /** Web Push subscriptions the push service declared gone (410), as the opaque refs the product sent (MessageLog.sub); never an endpoint. */
  private async deadSubscriptionRefs(attempts: Array<{ channel: string; failureCode: string | null; messageLogId: string | null }>): Promise<{ deadSubscriptionRefs?: string[] }> {
    const ids = attempts.filter((a) => a.channel === 'WEB_PUSH' && a.failureCode === 'ADDRESS_INVALID' && a.messageLogId).map((a) => a.messageLogId!);
    if (!ids.length) return {};
    const rows = await this.prisma.messageLog.findMany({ where: { id: { in: ids } }, select: { sub: true } });
    const refs = [...new Set(rows.map((r) => r.sub).filter((x): x is string => !!x))].slice(0, 10);
    return refs.length ? { deadSubscriptionRefs: refs } : {};
  }

  /** MessageLog status (provider webhooks, the dev delivery tick) -> Communication state and the product callback. */
  async syncStatuses() {
    const open = await this.prisma.communication.findMany({ where: { state: 'SENT', dryRun: false }, select: { id: true }, take: 500 });
    for (const c of open) await this.evaluate(c.id);
  }

  /** A provider status for one message (webhook or simulation) is applied to its communication at once. */
  async onMessageStatus(messageLogId: string) {
    const a = await this.prisma.communicationAttempt.findFirst({ where: { messageLogId }, select: { communicationId: true } });
    if (a) await this.evaluate(a.communicationId);
  }

  /**
   * Receipts of a SENT communication: DELIVERED or READ finishes it (first receipt wins). When every sent message FAILED at the provider (a signed
   * FAILED receipt), the next untried channel of the chain is used at once (MARKETING never moves on, an expired one stops); none left = FAILED.
   */
  private async evaluate(id: string) {
    const c = await this.prisma.communication.findUnique({ where: { id }, include: { attempts: { orderBy: { attemptNo: 'asc' } } } });
    if (!c || c.state !== 'SENT' || c.dryRun) return;
    const sent = c.attempts.filter((a) => a.status === 'SENT' && a.messageLogId);
    if (!sent.length) return;
    const logs = await this.prisma.messageLog.findMany({ where: { id: { in: sent.map((a) => a.messageLogId!) } } });
    const done = logs.find((l) => l.status === 'READ') ?? logs.find((l) => l.status === 'DELIVERED');
    if (done) {
      await this.prisma.communicationAttempt.updateMany({ where: { communicationId: c.id, messageLogId: done.id }, data: { status: done.status } });
      return this.finish(c.id, done.status === 'READ' ? 'READ' : 'DELIVERED', undefined, done.channel);
    }
    if (!logs.length || !logs.every((l) => l.status === 'FAILED')) return;
    await this.prisma.communicationAttempt.updateMany({ where: { communicationId: c.id, messageLogId: { in: logs.map((l) => l.id) } }, data: { status: 'FAILED', failureCode: 'PROVIDER_REJECTED' } });
    const tried = new Set(c.attempts.map((a) => a.channel));
    const rest = (c.plannedChannels as CommsChannel[]).filter((ch) => !tried.has(ch));
    const now = new Date();
    if (!rest.length || purposeClass(c.purpose) === 'MARKETING' || (c.expiresAt && c.expiresAt <= now)) return this.finish(c.id, c.expiresAt && c.expiresAt <= now ? 'EXPIRED' : 'FAILED', c.expiresAt && c.expiresAt <= now ? 'EXPIRED' : 'ALL_CHANNELS_FAILED');
    const claimed = await this.prisma.communication.updateMany({ where: { id: c.id, state: 'SENT' }, data: { state: 'IN_PROGRESS' } });
    if (!claimed.count) return;
    await this.audit('system:comms', 'provider_failed_fallback', c.id, { next: rest[0] });
    await this.walk(c, rest, c.attempts.length, true);
  }

  private async deliverCallback(p: { product: string; eventId: string; type: string; data: Record<string, unknown>; dataEnc?: string; aggregateType?: string; aggregateId?: string; pathSuffix?: string }) {
    const conf = await this.prisma.commsProductConfig.findUnique({ where: { product: p.product } });
    const cbSecret = secretFrom(conf?.callbackSecretRef, conf?.callbackSecretEnc);
    if (!conf?.callbackUrl || !cbSecret) return; // no callback configured: the product polls GET /requests (nothing to retry)
    if (p.type === 'CommunicationReply') { // the reply webhook body is the InboundReply object itself (contract communicationReply), not an event envelope
      const body = p.dataEnc ? decryptField(p.dataEnc) : JSON.stringify(p.data);
      const sr = signWebhook({ secret: cbSecret, body, eventType: p.type });
      const rr = await fetch(`${conf.callbackUrl}${p.pathSuffix ?? '/replies'}`, { method: 'POST', headers: { ...sr.headers, 'X-Kiorly-Event-Id': p.eventId }, body, signal: AbortSignal.timeout(5000) });
      if (!rr.ok) throw new Error(`reply callback ${rr.status}`);
      return;
    }
    const raw = JSON.stringify({ eventId: p.eventId, type: p.type, aggregateType: p.aggregateType ?? 'Communication', aggregateId: p.aggregateId ?? p.data.communicationId, occurredAt: new Date().toISOString(), data: p.data });
    const s = signWebhook({ secret: cbSecret, body: raw, eventType: p.type });
    const res = await fetch(conf.callbackUrl, { method: 'POST', headers: { ...s.headers, 'X-Kiorly-Event-Id': p.eventId }, body: raw, signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`callback ${res.status}`); // the outbox retries with backoff, DEAD after 8
  }

  /**
   * P12-02-6: posts one signed `MessagingInboundReceived` event to the product's base callbackUrl (the transport of CommunicationReply: per-product
   * secret, `X-Kiorly-Event-Id`, timestamp signature). Called by the relay at delivery time with the message already decrypted at the owner; the
   * Marketplace never holds the field key. The body is never logged.
   */
  private async postInboundRelay(m: InboundRelayMessage, meta: { eventId: string; product: string }): Promise<void> {
    const conf = await this.prisma.commsProductConfig.findUnique({ where: { product: meta.product } });
    const cbSecret = secretFrom(conf?.callbackSecretRef, conf?.callbackSecretEnc);
    if (!conf?.callbackUrl || !cbSecret) throw new Error('inbound relay callback not configured');
    const raw = JSON.stringify({ eventId: meta.eventId, type: MESSAGING_INBOUND_RECEIVED, aggregateType: 'MessageLog', aggregateId: m.logId, occurredAt: new Date().toISOString(), data: m });
    const s = signWebhook({ secret: cbSecret, body: raw, eventType: MESSAGING_INBOUND_RECEIVED, eventId: meta.eventId });
    const res = await fetch(conf.callbackUrl, { method: 'POST', headers: { ...s.headers, 'X-Kiorly-Event-Id': meta.eventId }, body: raw, signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`inbound relay callback ${res.status}`);
  }

  // ─────────────── step 6: async path (CommunicationRequested) ───────────────

  /**
   * A product's outbox event CommunicationRequested (signed partner webhook, contract-validated and de-duplicated on eventId by the route) runs the same pipeline
   * as POST /requests. Contact points come from the product through the signed recipientLookup when the event carries a contactRef; 404 there (gone or consent
   * withdrawn) fails the communication with NO_ROUTE. Every refusal becomes a FAILED communication with a CommunicationFailed callback, so the product learns
   * the outcome (an event has no synchronous answer).
   */
  async requestFromEvent(product: string, d: Record<string, any>): Promise<'APPLIED' | 'IGNORED'> {
    const body: Body = Object.fromEntries(Object.entries({
      idempotencyKey: d.idempotencyKey, orgId: d.orgId, branchId: d.branchId, market: d.market, purpose: d.purpose, templateKey: d.templateKey, templateVersion: d.templateVersion, locale: d.locale,
      recipient: Object.fromEntries(Object.entries({ ref: d.recipientRef, kind: d.recipientKind, subjectRef: d.subjectRef, contactRef: d.contactRef }).filter(([, v]) => v !== undefined)),
      variables: d.variables, consent: Object.fromEntries(Object.entries({ basis: d.consentBasis, consentRef: d.consentRef }).filter(([, v]) => v !== undefined)),
      channels: d.channels, notBefore: d.notBefore, expiresAt: d.expiresAt, dedupe: d.dedupeKey ? { key: d.dedupeKey, windowSeconds: d.dedupeWindowSeconds ?? 3600 } : undefined,
      deepLink: d.deepLinkKind && d.deepLinkRef ? { kind: d.deepLinkKind, ref: d.deepLinkRef } : undefined, correlationId: d.correlationId, dryRun: d.dryRun,
    }).filter(([, v]) => v !== undefined));
    // ADR-101 / contracts 1.44.0: a one-time code never travels in an event. OTP must come by signed request; on the event path it is refused and the code dropped.
    if (d.purpose === 'OTP') { delete body.variables; await this.recordFailed(product, body, 'NO_ROUTE'); await this.audit(product, 'otp_event_refused', String(d.idempotencyKey ?? ''), {}); return 'APPLIED'; }
    if (d.contactRef) {
      const found = await this.lookupRecipient(product, String(d.contactRef), String(d.purpose));
      if (found === 'GONE' || found === 'UNAVAILABLE') { await this.recordFailed(product, body, 'NO_ROUTE'); return 'APPLIED'; }
      Object.assign(body.recipient, Object.fromEntries(Object.entries({ phone: found.phone, email: found.email, push: found.push, webPush: found.webPush, firstName: found.firstName, preferredChannels: found.preferredChannels }).filter(([, v]) => v !== undefined)));
      if (!body.locale && found.locale) body.locale = found.locale;
    }
    try { await this.request(product, body.idempotencyKey, body); return 'APPLIED'; }
    catch (e) {
      if (!(e instanceof ApiError) || e.getStatus() >= 500) throw e; // transient: the product re-delivers the event
      const code = (e as ApiError).code;
      if (code === 'IDEMPOTENCY_KEY_REUSED' || code === 'NONCE_REUSED') return 'IGNORED';
      await this.recordFailed(product, body, code === 'CONSENT_REQUIRED' ? 'NO_CONSENT' : code === 'RECIPIENT_UNREACHABLE' ? 'ADDRESS_INVALID' : code === 'EXPIRED' ? 'EXPIRED' : code === 'RATE_LIMITED' ? 'RATE_LIMITED_EXHAUSTED' : 'NO_ROUTE');
      return 'APPLIED';
    }
  }

  private async lookupRecipient(product: string, contactRef: string, purpose: string): Promise<'GONE' | 'UNAVAILABLE' | { phone?: string; email?: string; push?: Contact['push']; webPush?: Contact['webPush']; firstName?: string; locale?: string; preferredChannels?: string[] }> {
    const conf = await this.prisma.commsProductConfig.findUnique({ where: { product } });
    const hubSecret = secretFrom(conf?.hubKeySecretRef, conf?.hubKeySecretEnc);
    if (!conf?.lookupBaseUrl || !conf.hubKeyId || !hubSecret) return 'UNAVAILABLE';
    const path = `/api/v1/comms/recipients/${encodeURIComponent(contactRef)}`;
    const s = signControlPlaneRequest({ productKey: conf.hubKeyId, productSecret: hubSecret, method: 'GET', path, body: '' } as never) as { headers: Record<string, string> };
    const res = await fetch(`${conf.lookupBaseUrl.replace(/\/$/, '')}${path}?purpose=${encodeURIComponent(purpose)}`, { headers: s.headers, signal: AbortSignal.timeout(5000) });
    if (res.status === 404) return 'GONE';
    if (!res.ok) throw new Error(`recipient lookup ${res.status}`); // transient: the event is re-delivered
    const j = await res.json() as Record<string, any>;
    return { phone: typeof j.phone === 'string' ? j.phone : undefined, email: typeof j.email === 'string' ? j.email : undefined, push: Array.isArray(j.push) ? j.push : undefined, webPush: Array.isArray(j.webPush) ? j.webPush : undefined, firstName: typeof j.firstName === 'string' ? j.firstName : undefined, locale: j.locale === 'en' || j.locale === 'ar' ? j.locale : undefined, preferredChannels: Array.isArray(j.preferredChannels) ? j.preferredChannels : undefined };
  }

  /** A communication refused before routing (async path): stored FAILED with its code and reported through CommunicationFailed. */
  private async recordFailed(product: string, body: Body, failureCode: string) {
    const id = newId('kx_cm');
    const bodyHash = createHash('sha256').update(stable(body)).digest('hex');
    try {
      await this.prisma.communication.create({ data: { id, product, orgId: String(body.orgId), market: body.market ?? 'EG', purpose: String(body.purpose), templateKey: String(body.templateKey), locale: normLocale(body.locale), recipientRef: String(body.recipient?.ref ?? ''), recipientKind: String(body.recipient?.kind ?? 'PATIENT'), consentBasis: String(body.consent?.basis ?? 'TRANSACTIONAL'), idempotencyKey: String(body.idempotencyKey), bodyHash, state: 'IN_PROGRESS', dryRun: !!body.dryRun } });
    } catch (e) { if ((e as { code?: string }).code === 'P2002') return; throw e; } // already decided for this key
    await this.audit(product, 'refused_async', id, { failureCode });
    await this.finish(id, 'FAILED', failureCode);
  }

  // ─────────────── step 5: inbound reply routing ───────────────

  /**
   * An inbound WhatsApp or SMS from an address a PRODUCT messaged in the last 24 hours (the WhatsApp session window) belongs to that product's conversation:
   * it is forwarded to the product's reply endpoint (signed REST through the platform outbox, never an event: it contains contact data and text) and Kiorly's
   * own inbound handler is skipped. The latest product communication to that address wins. Anything else stays with Kiorly.
   */
  async routeReply(m: { channel: string; from: string; text?: string; buttonPayload?: string; providerRef?: string }): Promise<boolean> {
    const decision = await wouldRoute(this.prisma, m); // P12-02-6: shared read-only decision (also used by the HELD relay sweeper)
    if (!decision.claim) {
      if (decision.reason === 'NO_REPLY_ENDPOINT' && decision.communicationId && decision.product) { // the product has not declared a reply endpoint ({callbackUrl}/replies): forwarding would only retry into DEAD, so Kiorly keeps it
        await this.audit('system:comms', 'reply_not_forwarded_no_reply_endpoint', decision.communicationId, { product: decision.product, channel: m.channel });
      }
      return false;
    }
    const c = decision.communication;
    const data = { communicationId: c.id, orgId: c.orgId, recipientRef: c.recipientRef, channel: m.channel, ...(m.buttonPayload ? { buttonPayload: m.buttonPayload.slice(0, 256) } : {}), ...(m.text ? { text: m.text.slice(0, 4096) } : {}), from: m.from, receivedAt: new Date().toISOString() };
    await this.outbox.enqueue(this.prisma, { type: CALLBACK, aggregateType: 'Communication', aggregateId: c.id, target: `PRODUCT:${c.product}`, payload: { product: c.product, eventId: randomUUID(), type: 'CommunicationReply', data: {}, dataEnc: encryptField(JSON.stringify(data)), pathSuffix: '/replies' }, dedupeKey: `reply:${c.id}:${m.providerRef ?? randomUUID()}`.slice(0, 190) });
    // contact data and text travel encrypted in the outbox row (dataEnc), decrypted only when signed and sent
    await this.audit('system:comms', 'reply_routed', c.id, { product: c.product, channel: m.channel });
    return true;
  }

  // ─────────────── step 4: opt-out fan-out (E19) ───────────────

  /**
   * An opt-out recorded in the hub (STOP keyword, one-click unsubscribe, SES bounce or complaint, a product or ops) reaches every OTHER product that messaged
   * that address in the last 13 months, per (product, organisation, recipient), as CommunicationOptOutRecorded over the signed callback, so the product updates
   * its consent record. Only the keyed hash is matched; no address travels.
   */
  async fanOutOptOut(e: { addressHash: string; channel: string; reason: 'STOP' | 'BOUNCE' | 'COMPLAINT'; source: string; market: string; lifted: boolean; scope?: string }) {
    const origin = e.source.startsWith('product:') ? e.source.slice('product:'.length) : null;
    const since = new Date(Date.now() - 395 * 86400_000);
    const rows = await this.prisma.communication.findMany({ where: { contactHashes: { has: e.addressHash }, createdAt: { gte: since }, product: { notIn: ['kiorly', ...(origin ? [origin] : [])] }, dryRun: false }, select: { product: true, orgId: true, recipientRef: true, market: true }, distinct: ['product', 'orgId', 'recipientRef'] });
    const source = e.source.startsWith('product:') ? 'PRODUCT' : /inbound$/.test(e.source) ? 'STOP_KEYWORD' : e.source === 'one-click-unsubscribe' ? 'UNSUBSCRIBE_LINK' : e.reason === 'BOUNCE' ? 'BOUNCE' : e.reason === 'COMPLAINT' ? 'COMPLAINT' : 'OPS';
    const scope = e.scope === 'MARKETING' || source === 'UNSUBSCRIBE_LINK' ? 'MARKETING' : 'ALL_NON_ESSENTIAL';
    const at = new Date();
    for (const r of rows) {
      const data = { orgId: r.orgId, market: e.market, recipientRef: r.recipientRef, channel: e.channel, scope, source, lifted: e.lifted, recordedAt: at.toISOString(), eventVersion: 1 };
      await this.outbox.enqueue(this.prisma, { type: CALLBACK, aggregateType: 'CommunicationPreference', aggregateId: r.recipientRef, target: `PRODUCT:${r.product}`, payload: { product: r.product, eventId: randomUUID(), type: 'CommunicationOptOutRecorded', aggregateType: 'CommunicationPreference', aggregateId: r.recipientRef, data }, dedupeKey: `optout:${e.addressHash.slice(0, 16)}:${e.channel}:${r.product}:${r.orgId}:${r.recipientRef}:${e.lifted ? 1 : 0}:${at.getTime()}`.slice(0, 190) });
    }
    if (rows.length) await this.audit('system:comms', e.lifted ? 'opt_out_lift_fanned_out' : 'opt_out_fanned_out', e.addressHash.slice(0, 16), { products: [...new Set(rows.map((r) => r.product))], channel: e.channel, source });
  }

  // ─────────────── reads, cancel, opt-outs, purposes, usage ───────────────

  private async own(product: string, id: string) {
    const c = await this.prisma.communication.findUnique({ where: { id }, include: { attempts: { orderBy: { attemptNo: 'asc' } } } });
    if (!c || c.product !== product) throw err(404, 'COMMUNICATION_NOT_FOUND', 'Communication not found'); // another product's id is indistinguishable from a missing one
    return c;
  }
  present(c: Awaited<ReturnType<CommsService['own']>>) {
    return { communicationId: c.id, idempotencyKey: c.idempotencyKey, orgId: c.orgId, purpose: c.purpose, state: c.state, ...(c.failureCode ? { failureCode: c.failureCode } : {}), attempts: c.attempts.map((a) => ({ channel: a.channel, ...(a.provider ? { provider: a.provider } : {}), status: a.status, at: a.at.toISOString(), ...(a.failureCode ? { failureCode: a.failureCode } : {}) })), updatedAt: c.updatedAt.toISOString() };
  }
  async get(product: string, id: string) { await this.syncStatuses(); return this.present(await this.own(product, id)); }
  async byKey(product: string, key: string, orgId: string) {
    const c = await this.prisma.communication.findUnique({ where: { product_orgId_idempotencyKey: { product, orgId, idempotencyKey: key } } });
    if (!c) throw err(404, 'COMMUNICATION_NOT_FOUND', 'Communication not found');
    return this.present(await this.own(product, c.id));
  }
  async cancel(product: string, id: string) {
    const c = await this.own(product, id);
    const r = await this.prisma.communication.updateMany({ where: { id: c.id, state: { in: [...PRE_HANDOFF] } }, data: { state: 'CANCELLED', failureCode: 'CANCELLED', finalAt: new Date() } });
    if (!r.count) throw err(409, 'NOT_CANCELLABLE', `Communication is ${c.state}`);
    await this.audit(product, 'cancelled', c.id, {});
    return this.present(await this.own(product, id));
  }
  async optOut(product: string, body: Body) {
    const v = validateOptOutRequest(body);
    if (!v.valid) throw err(400, 'VALIDATION_FAILED', 'Request refused', { details: v.errors });
    if (product !== 'kiorly') { const b = await this.prisma.commsProductConfig.findUnique({ where: { product } }); if (!b?.orgIds.includes(body.orgId)) throw err(403, 'ORG_NOT_ALLOWED', 'Organisation not allowed'); }
    const market = body.market ?? 'EG';
    const reason = body.source === 'BOUNCE' ? 'BOUNCE' : body.source === 'COMPLAINT' ? 'COMPLAINT' : 'STOP';
    const targets: Array<[string, string]> = [];
    if (body.recipient.phone) for (const ch of body.channel === 'ALL' ? ['ALL'] : [body.channel]) if (ch !== 'EMAIL') targets.push([body.recipient.phone, ch]);
    if (body.recipient.email && (body.channel === 'EMAIL' || body.channel === 'ALL')) targets.push([body.recipient.email, 'EMAIL']);
    for (const [addr, ch] of targets) {
      if (body.lifted) {
        await this.prisma.communicationSuppression.updateMany({ where: { market, channel: ch, addressHash: addressHash(addr) }, data: { liftedAt: new Date() } });
        await this.fanOutOptOut({ addressHash: addressHash(addr), channel: ch, reason: reason as never, source: `product:${product}`, market, lifted: true, scope: body.scope });
      } else await this.hub.suppress(addr, ch, reason as never, `product:${product}`, market); // the listener fans it out to the other products
    }
    await this.audit(product, body.lifted ? 'opt_out_lifted' : 'opt_out', body.recipient.ref, { orgId: body.orgId, channel: body.channel, scope: body.scope, source: body.source });
  }
  purposes() {
    return { version: '1.28.0', purposes: COMMS_PURPOSES.map((p) => ({ code: p.code, class: p.class, chain: p.chain, quietHours: p.quietHours, ttlSeconds: p.ttlSeconds, consent: p.consent, localFallbackRequired: p.localFallbackRequired })) };
  }
  /** Messages and billable units per channel and purpose from the attempts. Provider cost is absent until a provider reports it (never invented). */
  async usage(product: string, orgId: string, from: Date, to: Date) {
    return { orgId, from: from.toISOString(), to: to.toISOString(), lines: await this.usageLines({ product, orgId }, from, to) };
  }

  /** Accepted attempts grouped by (channel, purpose, provider[, product, org]): messages, billable units and the rate-card cost. Cost is reported only when every attempt of the line has one in one currency (never invented). */
  async usageLines(scope: { product?: string; orgId?: string }, from: Date, to: Date, byTenant = false) {
    const rows = await this.prisma.communicationAttempt.findMany({ where: { status: { not: 'FAILED' }, at: { gte: from, lt: to }, communication: { dryRun: false, ...(scope.product ? { product: scope.product } : {}), ...(scope.orgId ? { orgId: scope.orgId } : {}) } }, include: { communication: { select: { purpose: true, product: true, orgId: true } } } });
    type Line = { product?: string; orgId?: string; channel: string; purpose: string; provider?: string; messages: number; units: number; costMinor?: number; currency?: string; costKnown: boolean; currencies: Set<string> };
    const lines = new Map<string, Line>();
    for (const a of rows) {
      const k = `${byTenant ? `${a.communication.product}|${a.communication.orgId}|` : ''}${a.channel}|${a.communication.purpose}|${a.provider ?? ''}`;
      const l = lines.get(k) ?? { ...(byTenant ? { product: a.communication.product, orgId: a.communication.orgId } : {}), channel: a.channel, purpose: a.communication.purpose, ...(a.provider ? { provider: a.provider } : {}), messages: 0, units: 0, costMinor: 0, costKnown: true, currencies: new Set<string>() };
      l.messages++; l.units += a.units ?? 1;
      if (a.costMinor == null || !a.currency) l.costKnown = false; else { l.costMinor = (l.costMinor ?? 0) + a.costMinor; l.currencies.add(a.currency); }
      lines.set(k, l);
    }
    return [...lines.values()].map(({ costKnown, currencies, costMinor, ...l }) => (costKnown && currencies.size === 1 ? { ...l, costMinor, currency: [...currencies][0] } : l));
  }

  /** In-process callers (Passport OTP, platform notifications) use the same pipeline as product kiorly (brief A part 7). */
  requestInProcess(body: Body) { return this.request('kiorly', body.idempotencyKey, body); }
}

/** Requests per minute per (product, organisation) at ingress. */
export const commsOrgRatePerMin = () => { const n = Number(process.env.COMMS_ORG_RATE_PER_MIN); return Number.isInteger(n) && n > 0 ? n : 300; };

/** Step timeouts per purpose (ADR-101 routing step 8). */
export function stepTimeoutMs(purpose: string): number { return purpose === 'OTP' ? 30_000 : purpose === 'SAFETY_ALERT' ? 60_000 : 10 * 60_000; }

/** A secret by reference: env:NAME reads the variable; aws-sm:/huawei-csms:/bare paths read the variable the platform injects for that secret (upper-cased, non-alphanumerics as _). Falls back to the encrypted dev value. */
export function secretFrom(ref: string | null | undefined, enc: string | null | undefined): string | null {
  const p = ref ? parseSecretRef(ref) : null;
  if (p) { const v = p.store === 'env' ? process.env[p.path] : process.env[ref!.split('#')[0]!.replace(/^(aws-sm|huawei-csms):/, '').toUpperCase().replace(/[^A-Z0-9]/g, '_')]; return v && v.length ? v : null; }
  return enc ? decryptField(enc) : null;
}

function httpOf(code: string): number {
  return ({ VALIDATION_FAILED: 400, PURPOSE_NOT_ALLOWED: 403, CHANNEL_NOT_ALLOWED: 403, CONSENT_REQUIRED: 422, RECIPIENT_UNREACHABLE: 422, EXPIRED: 422 } as Record<string, number>)[code] ?? 400;
}
function mapFailure(e?: string): string {
  if (!e) return 'PROVIDER_REJECTED';
  if (/SUPPRESS/.test(e)) return 'ADDRESS_SUPPRESSED';
  if (/TEMPLATE/.test(e)) return 'TEMPLATE_NOT_APPROVED';
  if (/WINDOW/.test(e)) return 'WHATSAPP_WINDOW_CLOSED';
  if (/TEST_MODE|ALLOWLIST/i.test(e)) return 'TEST_MODE_RECIPIENT_BLOCKED';
  if (/REAL_MODE/.test(e)) return 'REAL_MODE_NOT_APPROVED';
  if (/GONE|UNREGISTERED|INVALID_TOKEN/.test(e)) return 'ADDRESS_INVALID';
  return 'PROVIDER_REJECTED';
}
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(v);
}
