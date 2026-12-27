import { DEFAULT_MARKET, marketTimezone } from '../market/market-core-public';
import { Inject, Injectable, OnModuleDestroy, OnModuleInit, forwardRef } from '@nestjs/common';
import { cfg } from '../common/config';
import { isPortRemote } from '../common/ports/port-config';
import { notFound } from '../common/errors';
import { quietWindowEnd } from '../common/market-time';
import { MessagingAdapter, MessagingHub, MsgChannel, signUnsubscribeToken, unsubscribeUrlFor } from '../messaging/messaging-public';
import { FlagsService } from '../control-plane/control-plane-public';
import { PatientService, PreferenceCentreService, SuppressionService, tzOffsetMinutes } from '../patient/patient-public';
import { PrismaService } from '../prisma/prisma.service';
import { newId } from '../common/ids';
import { isRetryableError, reportDeliveryFailure, reportDeliverySuccess } from '../channel-config/channel-config-public';
import { NotifyKind, render, TEMPLATES } from './templates';
import { legacyLocale } from '../common/locales';
import { createPlatformNotifier, outcomeOf, PlatformPreferenceStore, withNotifyOverlay, type NotifyOverlay } from './notification.layer';
import { createHash } from 'node:crypto';
import { localeDef, DEFAULT_SUPPORT } from '@kiorly/contracts/i18n';
import { resolveRecipientLocale, resolveTemplateLocale } from '@kiorly/contracts/notify';
import { ContentI18nService } from '../content-i18n/content-i18n-public';

export const DEVICE_PLATFORMS = ['IOS', 'ANDROID', 'WEB'] as const;

export const CHANNELS = ['WHATSAPP', 'PUSH', 'SMS', 'EMAIL'] as const;

/** Date-times travel through the app as ISO strings; a patient must read them in the market's local time (the zone argument, default the default market's) and their own language ("Mon 23 Nov, 6:45 PM"), never "2026-11-23T16:45:00.000Z". */
/** Intl locale for patient-facing date-times: ar and en as before (ar-EG, en-GB); fr and es from the contract registry. French reads 24-hour time. */
const intlFor = (locale: string): string => (locale === 'en' ? 'en-GB' : locale === 'fr' || locale === 'es' ? localeDef(locale).intl : 'ar-EG');

export function humanizeTimes(params: Record<string, unknown>, locale: string, zone: string = marketTimezone(DEFAULT_MARKET)): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) {
    // a date-only value (a reward expiry) reads as "26 Mar 2027" in the person's language: a raw 2027-03-26 also looks like a phone number to the PHI guard
    if (k === 'date' && typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v))) { out[k] = new Intl.DateTimeFormat(intlFor(locale), { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${v}T00:00:00Z`)); continue; }
    out[k] = typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v) && !Number.isNaN(Date.parse(v))
      ? new Intl.DateTimeFormat(intlFor(locale), { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: locale !== 'fr', timeZone: zone }).format(new Date(v))
      : v;
  }
  return out;
}

/**
 * Date-times and date-only values exactly as the caller gave them (ISO), kept under `__raw` next to the humanised text. A message still queued when the recipient changes
 * language is re-humanised from these at delivery, so the date reads in the language the message is actually sent in. Never read as a template parameter.
 */
export function rawTimesOf(params: Record<string, unknown>): { __raw?: Record<string, string> } {
  const raw = Object.fromEntries(Object.entries(params).filter(([k, v]) => typeof v === 'string' && (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v) || (k === 'date' && /^\d{4}-\d{2}-\d{2}$/.test(v))) && !Number.isNaN(Date.parse(v))));
  return Object.keys(raw).length ? { __raw: raw as Record<string, string> } : {};
}
const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 24);

/** P2002 on Message.dedupeKey only. Prisma 7 driver-adapter errors carry the index name at meta.driverAdapterError.cause.constraint.index ("Message_dedupeKey_key") and NO meta.target; older engines give meta.target (column list). An error that names neither is NOT treated as a duplicate (fail closed: it is rethrown, never a silently dropped message). */
export function isDedupeKeyViolation(e: any): boolean {
  if (e?.code !== 'P2002') return false;
  const idx = e?.meta?.driverAdapterError?.cause?.constraint?.index;
  const target = e?.meta?.target ?? (typeof idx === 'string' ? idx : undefined);
  return Array.isArray(target) ? target.includes('dedupeKey') : typeof target === 'string' && target.includes('dedupeKey');
}

@Injectable()
export class EngagementService implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  /** Every channel send goes through the shared notification layer (@kiorly/contracts/notify); the hub stays the transport + MessageLog. */
  private readonly notifier: ReturnType<typeof createPlatformNotifier>;
  // forwardRef: the lifecycle package (growth) imports this module and the patient module imports growth, so the three patient classes may be mid-load when this class is defined
  constructor(private readonly prisma: PrismaService, @Inject(forwardRef(() => PatientService)) private readonly patients: PatientService, private readonly hub: MessagingHub, @Inject(forwardRef(() => SuppressionService)) private readonly suppression: SuppressionService, private readonly flags: FlagsService, @Inject(forwardRef(() => PreferenceCentreService)) private readonly prefCentre: PreferenceCentreService, private readonly content: ContentI18nService) {
    this.notifier = createPlatformNotifier(hub, new PlatformPreferenceStore({
      hasConsent: (sub, purpose) => this.patients.hasConsent(sub, purpose),
      preference: (sub, channel) => this.prisma.notificationPreference.findUnique({ where: { sub_channel: { sub, channel } } }),
      defaultQuietHours: () => { const q = this.hub.quietHoursSync(); return q?.start && q.end ? { startHour: Number(q.start.slice(0, 2)), endHour: Number(q.end.slice(0, 2)), zone: q.timezone, channels: q.channels } : undefined; },
      marketingSentSince: (sub, since) => this.marketingSentSince(sub, since),
      isSuppressed: (channel, hash) => this.suppression.isHashSuppressed([hash], channel),
      // GRW-P1-I: marketing is denied unless the flag is effective, the channel consent is granted, the address is not suppressed, and it is outside the marketing quiet window
      marketing: {
        enabled: (sub) => this.marketingEnabled(sub),
        suppressed: async (sub, channel) => {
          const p = await this.patients.profileBySub(sub);
          return this.suppression.isSuppressed(channel === 'EMAIL' ? [p?.email] : channel === 'PUSH' || channel === 'INAPP' ? [] : [p?.phone], channel, p?.market ?? DEFAULT_MARKET);
        },
        defaultQuiet: async (at, sub) => { const d = await this.prefCentre.consentDefaults(await this.marketOfSub(sub)); return { zone: d.quietHoursTimezone, startHour: Number(d.quietHoursStart.slice(0, 2)), endHour: Number(d.quietHoursEnd.slice(0, 2)), tzOffsetMinutes: tzOffsetMinutes(d.quietHoursTimezone, new Date(at)) }; },
      },
    }));
  }

  private async marketingEnabled(sub: string): Promise<boolean> {
    const p = await this.patients.profileBySub(sub);
    return this.flags.isEnabled('growth.marketing_messaging', { market: p?.market ?? DEFAULT_MARKET }).catch(() => false);
  }

  /**
   * Marketing frequency cap across channels (defaults 1 per day and 3 per week, CONSENT_DEFAULTS): counts DISTINCT logical sends (a notify() fans one dedupe base
   * key out to several channels), and never counts the notification being delivered. Returns the capped window, or null when the send may go.
   */
  /** The person's market (the quiet window and the caps come from that market's CONSENT_DEFAULTS); the default market when unknown. */
  private async marketOfSub(sub?: string): Promise<string> { if (!sub) return DEFAULT_MARKET; return (await this.patients.profileBySub(sub).catch(() => null))?.market ?? DEFAULT_MARKET; }

  async marketingCapped(sub: string, currentDedupeKey: string | null, now = new Date()): Promise<'FREQUENCY_CAP_DAY' | 'FREQUENCY_CAP_WEEK' | null> {
    const d = await this.prefCentre.consentDefaults(await this.marketOfSub(sub));
    const sent = await this.marketingSentSince(sub, new Date(now.getTime() - 7 * 86_400_000), currentDedupeKey);
    const day = sent.filter((t) => t.getTime() >= now.getTime() - 86_400_000).length;
    if (d.maxMarketingPerDay <= 0 || day >= d.maxMarketingPerDay) return 'FREQUENCY_CAP_DAY';
    if (d.maxMarketingPerWeek <= 0 || sent.length >= d.maxMarketingPerWeek) return 'FREQUENCY_CAP_WEEK';
    return null;
  }

  /**
   * GRW-P2-E: the instants of a person's distinct logical MARKETING sends since `since` (all channels, campaigns and journeys alike, one budget). A notify() fans one dedupe
   * base key out to several channels, so the rows are folded by base key; the delivery in progress (`excludeDedupeKey`) is never counted against itself.
   */
  async marketingSentSince(sub: string, since: Date, excludeDedupeKey: string | null = null): Promise<Date[]> {
    const marketingTemplateIds = Object.values(TEMPLATES).filter((t) => t.marketing).map((t) => t.templateId);
    if (!marketingTemplateIds.length) return [];
    const rows = await this.prisma.message.findMany({ where: { sub, status: 'SENT', templateId: { in: marketingTemplateIds }, sentAt: { gte: since } }, select: { dedupeKey: true, sentAt: true } });
    const base = (k: string | null) => (k ?? '').replace(/:(INAPP|WHATSAPP|PUSH|SMS|EMAIL)$/, '');
    const me = excludeDedupeKey ? base(excludeDedupeKey) : null;
    const logical = new Map<string, Date>();
    for (const r of rows) { const b = base(r.dedupeKey) || String(r.sentAt); if (b !== me && r.sentAt) logical.set(b, r.sentAt); }
    return [...logical.values()];
  }

  onModuleInit() {
    this.hub.waTemplates.load(TEMPLATES); // MSG-REAL: the Meta template registry is derived from the same copy (names, {{n}} order, categories); status comes from Meta
    // P12-02-1: when notify is REMOTE the owner's EngagementService runs the queue timer; this process must arm none (LOCAL and the serving owner keep today's timer).
    if (isPortRemote('notify', process.env)) return;
    if (!cfg().jobsEnabled) return;
    this.timer = setInterval(() => void this.processDue().catch(() => undefined), 60_000);
    this.timer.unref();
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }

  setAdapter(a: MessagingAdapter) { this.hub.setAdapter(a); }

  /** Local-hour quiet window check (KXM-NT-02), market zone with DST. Returns the end of the window as a Date if inside it. */
  quietUntil(at: Date, startH: number, endH: number): Date | null {
    const end = quietWindowEnd(at.getTime(), startH, endH);
    return end === null ? null : new Date(end);
  }

  async notify(sub: string, o: { kind: NotifyKind; bookingId?: string; params?: Record<string, unknown>; scheduledFor?: Date; dedupeKey: string; channels?: string[]; /** GRW-P2-E: send on exactly `channels`, no implicit in-app copy. */ exact?: boolean }) {
    const channels = o.exact ? [...(o.channels ?? [])] : ['INAPP', ...(o.channels ?? ['WHATSAPP', 'PUSH'])];
    const profile = await this.patients.profileBySub(sub);
    // outbound messages: fr and es stay on the approved English source until their templates are human reviewed (contract: messaging switch off by default)
    const locale = legacyLocale(profile?.preferredLocale);
    const t = TEMPLATES[o.kind];
    const created: string[] = [];
    for (const channel of channels) {
      const dedupeKey = `${o.dedupeKey}:${channel}`;
      const exists = await this.prisma.message.findUnique({ where: { dedupeKey } });
      if (exists) continue;
      // NT-03 flake: the lookup above and this insert are not atomic; a concurrent delivery of the same event (webhook replay, outbox retry) may insert first. The unique dedupeKey makes that a no-op, not an error.
      const m = await this.prisma.message.create({ data: { sub, bookingId: o.bookingId, channel, templateId: t.templateId, locale, params: { kind: o.kind, ...humanizeTimes(o.params ?? {}, locale), ...rawTimesOf(o.params ?? {}) } as any, scheduledFor: o.scheduledFor ?? new Date(), dedupeKey } }).catch((e: any) => { if (isDedupeKeyViolation(e)) return null; throw e; });
      if (!m) continue;
      created.push(m.id);
      if (m.scheduledFor <= new Date()) await this.deliver(m.id);
    }
    return created;
  }

  /**
   * V7-I additive hook: a guard runs immediately before a queued message is handed to the notify layer and may veto it (returns a reason). Used for the patient service notices:
   * a withdrawn preference, revoked grant or changed family permission must stop a message that was queued earlier. A guard that throws vetoes too (fail closed).
   */
  private readonly deliveryGuards: Array<(m: { id: string; sub: string; channel: string; templateId: string; params: Record<string, unknown> }) => Promise<string | null>> = [];
  registerDeliveryGuard(g: (m: { id: string; sub: string; channel: string; templateId: string; params: Record<string, unknown> }) => Promise<string | null>) { this.deliveryGuards.push(g); }

  async deliver(id: string): Promise<string> {
    const m = await this.prisma.message.findUnique({ where: { id } });
    if (!m || m.status !== 'SCHEDULED') return m?.status ?? 'MISSING';
    const params = (m.params ?? {}) as Record<string, unknown>;
    const t = TEMPLATES[params.kind as NotifyKind];
        const finish = (status: string, reason?: string) => this.prisma.message.update({ where: { id }, data: { status, reason, ...(status === 'SENT' ? { sentAt: new Date() } : {}) } }).then(() => status);
    for (const g of this.deliveryGuards) {
      const why = await g({ id: m.id, sub: m.sub, channel: m.channel, templateId: m.templateId, params }).catch(() => 'GUARD_ERROR');
      if (why) return finish('SKIPPED_WITHDRAWN', why);
    }
    const purpose = t.marketing ? 'MARKETING' as const : t.reminder ? 'REMINDER' as const : 'TRANSACTIONAL' as const; // consent (KXM-NT-02): reminders need REMINDERS; transactional need MARKETPLACE_PROCESSING; marketing needs its own per-channel consent (GRW-P1-I)
    if (purpose === 'MARKETING' && (await this.patients.hasConsent(m.sub, `MARKETING_${m.channel === 'INAPP' ? 'PUSH' : m.channel}` as never))) { const capped = await this.marketingCapped(m.sub, m.dedupeKey); if (capped) return finish('SKIPPED_FREQUENCY_CAP', capped); }
    const channel = m.channel as 'INAPP' | MsgChannel;
    const profile = channel === 'INAPP' ? null : await this.patients.profileBySub(m.sub);
    // W2-MP-CONTENT: the language is the RECIPIENT's, resolved now (not when the message was queued): a preference changed while the message waited (quiet hours, retry, schedule) applies,
    // and the staff member or booking flow that triggered it has no say. Account preference, then device, then the market default; a language the rollout does not offer is skipped.
    const langProfile = profile ?? (await this.patients.profileBySub(m.sub).catch(() => null));
    const market = langProfile?.market ?? DEFAULT_MARKET;
    const support = await this.content.messagingSupport({ market }).catch(() => DEFAULT_SUPPORT);
    // PUSH goes to every active registered device (token registry); in MOCK mode an account without a device still gets the dev-inbox push so flows stay testable
    const devices = channel === 'PUSH' ? await this.activeDevices(m.sub) : [];
    const requested = resolveRecipientLocale({ account: langProfile?.preferredLocale ?? m.locale, device: devices[0]?.locale ?? null, market: 'ar' }, support);
    const deviceIds = channel === 'PUSH' ? (devices.length ? devices.map((d) => d.token) : this.hub.channelMode('PUSH') === 'mock' ? [`device:${m.sub}`] : []) : undefined;
    await this.hub.config(profile?.market ?? DEFAULT_MARKET); // warms the MESSAGING_CHANNELS cache (quiet hours, sender ids) for this market before the layer decides
    const allowed = this.notifier.registry.get(params.kind as string)?.allowedParams ?? [];
    const raw = (params.__raw ?? {}) as Record<string, unknown>;
    const overlay = await this.notifyOverlay(params.kind as NotifyKind, channel);
    const planned = resolveTemplateLocale({ ...(overlay.fr ? { fr: overlay.fr.review } : {}), ...(overlay.es ? { es: overlay.es.review } : {}) }, requested, support);
    const stale = planned.locale !== m.locale && Object.keys(raw).length > 0; // queued in another language than the one it is sent in: dates are re-humanised for the rendered language
    const humane = stale ? { ...params, ...humanizeTimes(raw, planned.locale, marketTimezone(market)) } : params;
    const tr = planned.locale === 'fr' || planned.locale === 'es' ? overlay[planned.locale] : undefined;
    const intentParams = Object.fromEntries(Object.entries(humane).filter(([k, v]) => allowed.includes(k) && (typeof v === 'string' || typeof v === 'number'))) as Record<string, string | number>; // PHI-free guard: only declared params reach a template
    try {
      const state = await withNotifyOverlay(params.kind as string, overlay, () => this.notifier.serviceFor(support).dispatch({
        type: params.kind as string, severity: t.reminder || t.marketing ? 'ROUTINE' : 'IMPORTANT',
        recipient: { id: m.sub, phone: profile?.phone ?? undefined, email: profile?.email ?? undefined, deviceIds, locale: requested },
        params: intentParams, channels: [channel],
        idempotencyKey: `${m.id}:${m.scheduledFor.getTime()}`, // a quiet-hours deferral moves scheduledFor, so the retry is a new key
        metadata: {
          messageId: m.id, sub: m.sub, templateId: m.templateId, messageClass: purpose, market: profile?.market ?? DEFAULT_MARKET,
          ...(tr ? { translationVersion: String(tr.version), translationReview: tr.storedReview } : {}),
          // marketing e-mail always carries a signed one-click unsubscribe (List-Unsubscribe, RFC 8058); the adapter refuses marketing mail without it
          ...(purpose === 'MARKETING' && channel === 'EMAIL' && profile?.email ? { unsubscribeUrl: unsubscribeUrlFor(signUnsubscribeToken({ address: profile.email, sub: m.sub, market: profile?.market ?? DEFAULT_MARKET })) } : {}),
        },
      }));
      const o = outcomeOf(state, channel, purpose);
      // evidence of what this attempt rendered (requested and rendered language, template and translation version and review, the fallback notice). On SENT the output is archived:
      // the inbox shows the archived text, so a later translation edit or rollback never changes a message that was already delivered.
      const info = await this.renderInfo({ kind: params.kind as NotifyKind, channel, requested, planned, tr, overlay, intentParams, sent: o.kind === 'SENT', outcome: o.kind, support });
      await this.prisma.message.update({ where: { id }, data: { renderInfo: info as never, locale: requested } });
      switch (o.kind) {
        case 'SENT': { if (m.reason?.startsWith('RETRY_')) await reportDeliverySuccess(m.id); return finish('SENT'); }
        case 'DEFERRED':
          await this.prisma.message.update({ where: { id }, data: { scheduledFor: o.until, reason: 'QUIET_HOURS_DEFERRED' } });
          return 'DEFERRED';
        case 'SKIPPED_CONSENT': return finish('SKIPPED_CONSENT', o.purpose);
        case 'SKIPPED_OPTOUT': return finish('SKIPPED_OPTOUT', m.channel);
        case 'FAILED': { await reportDeliveryFailure({ messageId: m.id, channel: m.channel, error: o.reason, retryable: isRetryableError(o.reason) }); return finish('FAILED', o.reason); }
      }
    } catch (e) {
      await reportDeliveryFailure({ messageId: m.id, channel: m.channel, error: String(e).slice(0, 200), retryable: false });
      return finish('FAILED', String(e).slice(0, 200));
    }
  }

  /**
   * The French and Spanish text of one template for one channel, as the layer will see it: the published translation (else the in-code seed), its version, and the review status
   * the layer may act on. A text that may not be shown (not published, stale, unreviewed, critical wording below NATIVE_CRITICAL_APPROVED) arrives as MACHINE_DRAFT, so the layer
   * sends the approved source language instead. WhatsApp additionally needs the vendor's approval of exactly that text; nothing is ever submitted from here, so until a human records
   * it the WhatsApp channel sends the source language.
   */
  private async notifyOverlay(kind: NotifyKind, channel: string): Promise<NotifyOverlay> {
    const ov = await this.content.overlayFor('NOTIFY_TEMPLATE', kind, ['text', 'subject', 'title']);
    const out: NotifyOverlay = {};
    for (const l of ['fr', 'es'] as const) {
      const t = ov[l]?.text;
      if (!t) continue;
      let review = t.effectiveReview; let reason: string | undefined = t.renderable ? undefined : t.reason;
      if (channel === 'WHATSAPP' && !this.content.whatsappUsable(t)) { review = 'MACHINE_DRAFT'; reason = 'VENDOR_APPROVAL_PENDING'; }
      const sub = ov[l]?.subject, ttl = ov[l]?.title;
      out[l] = { text: t.text, ...(sub?.renderable ? { subject: sub.text } : {}), ...(ttl?.renderable ? { title: ttl.text } : {}), version: t.version, review, storedReview: t.storedReview, origin: t.origin, ...(reason ? { reason } : {}) };
    }
    return out;
  }

  /** Evidence of one delivery attempt, stored on the Message (see `renderInfo` in the schema). The rendered output of a SENT in-app message is archived here and served as is. */
  private async renderInfo(a: { kind: NotifyKind; channel: string; requested: string; planned: { locale: string; degraded: boolean }; tr?: NotifyOverlay['fr']; overlay: NotifyOverlay; intentParams: Record<string, string | number>; sent: boolean; outcome: string; support: Record<string, { messaging: boolean } | undefined> }) {
    const fell = a.planned.locale !== a.requested;
    let reason: string | undefined;
    if (fell && (a.requested === 'fr' || a.requested === 'es')) reason = !a.support[a.requested]?.messaging ? 'LANGUAGE_NOT_ENABLED_FOR_MESSAGING' : (a.overlay[a.requested]?.reason ?? 'NO_TRANSLATION');
    const info: Record<string, unknown> = {
      v: 1, requested: a.requested, rendered: a.planned.locale, degraded: fell, templateVersion: this.notifier.registry.versionOf(a.kind) ?? 1, channel: a.channel, outcome: a.outcome, at: new Date().toISOString(),
      translation: a.tr ? { version: a.tr.version, review: a.tr.storedReview, origin: a.tr.origin } : null,
      notice: reason ? { code: 'SOURCE_LANGUAGE_FALLBACK', reason, shownIn: a.planned.locale } : null,
    };
    if (a.sent) {
      try {
        const r = withNotifyOverlay(a.kind, a.overlay, () => this.notifier.registry.render(a.kind, a.channel as never, a.planned.locale as never, a.intentParams));
        if (r.ok) { info.bodyHash = sha(r.body); if (a.channel === 'INAPP') info.inapp = r.body; }
      } catch { /* evidence only: a render problem was already handled by the layer */ }
    }
    return info;
  }

  async processDue(limit = 100) {
    const due = await this.prisma.message.findMany({ where: { status: 'SCHEDULED', scheduledFor: { lte: new Date() } }, orderBy: { scheduledFor: 'asc' }, take: limit });
    for (const m of due) await this.deliver(m.id);
    return { processed: due.length };
  }

  // ── booking-linked helpers ──
  async scheduleBookingReminders(b: { id: string; sub: string; startsAt: Date }, params: Record<string, unknown>) {
    const rem: [NotifyKind, number][] = [['REMINDER_24H', 24], ['REMINDER_2H', 2]];
    for (const [kind, h] of rem) {
      const at = new Date(b.startsAt.getTime() - h * 3600_000);
      if (at <= new Date()) continue;
      await this.notify(b.sub, { kind, bookingId: b.id, params, scheduledFor: at, dedupeKey: `${kind}:${b.id}:${b.startsAt.getTime()}` });
    }
  }
  async cancelBookingMessages(bookingId: string) {
    return this.prisma.message.updateMany({ where: { bookingId, status: 'SCHEDULED' }, data: { status: 'CANCELLED', reason: 'BOOKING_CHANGED' } });
  }
  /** KXM-NT-03: review invitation at T+2h after completion. */
  async scheduleReviewInvite(b: { id: string; sub: string }, params: Record<string, unknown>, completedAt = new Date()) {
    return this.notify(b.sub, { kind: 'REVIEW_INVITATION', bookingId: b.id, params, scheduledFor: new Date(completedAt.getTime() + 2 * 3600_000), dedupeKey: `REVIEW_INVITATION:${b.id}` });
  }

  // ── push device registry ──
  activeDevices(sub: string) { return this.prisma.deviceToken.findMany({ where: { sub, revokedAt: null }, orderBy: { lastSeenAt: 'desc' }, take: 10 }); }
  private presentDevice(d: { id: string; platform: string; appVersion: string | null; locale: string | null; createdAt: Date; lastSeenAt: Date }) {
    return { id: d.id, platform: d.platform, appVersion: d.appVersion, locale: d.locale, createdAt: d.createdAt.toISOString(), lastSeenAt: d.lastSeenAt.toISOString() }; // the token itself is never echoed
  }
  /** Idempotent on the token: a token that moves to another account (re-login on the same phone) is re-owned, never duplicated. */
  async registerDevice(sub: string, i: { platform: string; token: string; appVersion?: string; locale?: string }) {
    const row = await this.prisma.deviceToken.upsert({
      where: { token: i.token },
      create: { id: newId('kx_dev'), sub, platform: i.platform, token: i.token, appVersion: i.appVersion, locale: i.locale },
      update: { sub, platform: i.platform, appVersion: i.appVersion, locale: i.locale, revokedAt: null, lastSeenAt: new Date() },
    });
    // keep the registry small: at most 10 active devices per account, oldest revoked
    const active = await this.prisma.deviceToken.findMany({ where: { sub, revokedAt: null }, orderBy: { lastSeenAt: 'desc' } });
    if (active.length > 10) await this.prisma.deviceToken.updateMany({ where: { id: { in: active.slice(10).map((d) => d.id) } }, data: { revokedAt: new Date() } });
    return this.presentDevice(row);
  }
  async listDevices(sub: string) { return (await this.activeDevices(sub)).map((d) => this.presentDevice(d)); }
  async removeDevice(sub: string, id: string) {
    const r = await this.prisma.deviceToken.updateMany({ where: { id, sub, revokedAt: null }, data: { revokedAt: new Date() } });
    if (!r.count) throw notFound('DEVICE_NOT_FOUND', 'Device not found');
    return { ok: true };
  }

  // ── inbox & preferences ──
  inbox(sub: string) {
    return this.prisma.message.findMany({ where: { sub, channel: 'INAPP', status: 'SENT' }, orderBy: { createdAt: 'desc' }, take: 100 }).then((rows) =>
      rows.map((m) => {
        const p = (m.params ?? {}) as Record<string, unknown>;
        const t = TEMPLATES[p.kind as NotifyKind];
        const info = (m.renderInfo ?? null) as { rendered?: string; requested?: string; degraded?: boolean; notice?: unknown; inapp?: { title: string; body: string; deepLink?: string } } | null;
        if (info?.inapp) return { id: m.id, kind: p.kind, bookingId: m.bookingId, title: info.inapp.title, body: info.inapp.body, readAt: m.readAt, createdAt: m.createdAt, language: { requested: info.requested, rendered: info.rendered, degraded: info.degraded === true, notice: info.notice ?? null } }; // archived output: never re-rendered
        const item = this.notifier.registry.render(p.kind as string, 'INAPP', m.locale === 'en' ? 'en' : 'ar', Object.fromEntries(Object.entries(p).filter(([k, v]) => (this.notifier.registry.get(p.kind as string)?.allowedParams ?? []).includes(k) && (typeof v === 'string' || typeof v === 'number'))) as Record<string, string | number>);
        // first-class in-app item from the notify registry; falls back to the legacy copy if a template ever fails to render
        return { id: m.id, kind: p.kind, bookingId: m.bookingId, body: item.ok ? item.body.body : render(m.locale === 'en' ? t.en : t.ar, p), readAt: m.readAt, createdAt: m.createdAt };
      }),
    );
  }
  async markRead(sub: string, id: string) {
    await this.prisma.message.updateMany({ where: { id, sub }, data: { readAt: new Date() } });
    return { ok: true };
  }
  async preferences(sub: string) {
    const rows = await this.prisma.notificationPreference.findMany({ where: { sub } });
    return CHANNELS.map((c) => rows.find((r) => r.channel === c) ?? { sub, channel: c, enabled: true, quietStart: null, quietEnd: null });
  }
  async setPreference(sub: string, channel: string, p: { enabled?: boolean; quietStart?: number | null; quietEnd?: number | null }) {
    return this.prisma.notificationPreference.upsert({ where: { sub_channel: { sub, channel } }, create: { sub, channel, ...p }, update: p });
  }
  /** Ops view */
  messageLog(limit = 100) {
    return this.prisma.message.findMany({ orderBy: { createdAt: 'desc' }, take: limit });
  }
}
