import { Logger } from '@nestjs/common';
import { AsyncLocalStorage } from 'node:async_hooks';
import { marketOffsetMinutes, marketZone } from '../common/market-time';
import {
  DEFAULT_ROUTING, MemoryDispatchStore, NotificationService, simpleTemplate, TemplateRegistry,
  type AuditRecord, type AuditSink, type ChannelPreference, type DispatchState, type PreferenceStore, type Purpose, type TemplateDefinition,
} from '@kiorly/contracts/notify';
import type { Channel } from '@kiorly/contracts/notify';
import { localeDef, type LocaleSupport, type ReviewStatus } from '@kiorly/contracts/i18n';
import { cfg } from '../common/config';
import { emailHtml } from '../content-i18n/content-i18n-sources-public';
import { HubChannelAdapter, InboxChannelAdapter, type MessagingHub } from '../messaging/messaging-public';
import { messageClassOf, type NotifyKind, render, TEMPLATES } from './templates';
import { NOTIFY_COPY } from './templates.i18n';
import type { MessageClass } from './message-class';

type TemplateRow = (typeof TEMPLATES)[NotifyKind];
const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);

/**
 * French and Spanish text for ONE delivery (W2-MP-CONTENT). The queue resolves the published translations of the kind from the content layer and runs the dispatch inside
 * `withNotifyOverlay`, so the (synchronous) renderers and the language resolution see exactly the same texts, review statuses and versions, whatever else is delivered at the
 * same time. Without an overlay the in-code seeds apply with a MACHINE_DRAFT status: they render in tests and previews and are never eligible to be sent.
 */
export interface NotifyOverlayEntry { text: string; subject?: string; title?: string; version: number; /** status handed to the layer: MACHINE_DRAFT when the text may not be shown */ review: ReviewStatus; storedReview: string; origin: 'DB' | 'SEED'; reason?: string }
export type NotifyOverlay = Partial<Record<'fr' | 'es', NotifyOverlayEntry>>;
const overlayStore = new AsyncLocalStorage<{ kind: string; overlay: NotifyOverlay }>();
export const withNotifyOverlay = <T>(kind: string, overlay: NotifyOverlay, fn: () => T): T => overlayStore.run({ kind, overlay }, fn);
const overlayOf = (kind: string): NotifyOverlay | undefined => { const s = overlayStore.getStore(); return s && s.kind === kind ? s.overlay : undefined; };
/** The review map the layer reads (`localeReview`): fr and es are always listed (a text exists), MACHINE_DRAFT unless the overlay says the text may be shown. */
const localeReviewOf = (kind: string): Partial<Record<'fr' | 'es', ReviewStatus>> => { const o = overlayOf(kind); return { fr: o?.fr?.review ?? 'MACHINE_DRAFT', es: o?.es?.review ?? 'MACHINE_DRAFT' }; };

/** The platform's NotifyKind templates as notify-layer templates (same copy, same placeholders, all five channels; ar and en unchanged, fr and es from the overlay or the seed). */
export function platformTemplate(kind: NotifyKind, t: TemplateRow): TemplateDefinition {
  const frEs = NOTIFY_COPY[kind];
  const allowedParams = [...new Set([...placeholders(t.en), ...placeholders(t.ar), ...placeholders(frEs?.fr ?? ''), ...placeholders(frEs?.es ?? '')])];
  const base = simpleTemplate({
    // a template is bound to exactly ONE purpose at definition time (ARCH section 9)
    type: kind, purpose: t.marketing ? 'MARKETING' : t.reminder ? 'REMINDER' : 'TRANSACTIONAL', en: t.en, ar: t.ar, allowedParams, quietBypass: t.bypassQuiet,
    channels: ['SMS', 'EMAIL', 'WHATSAPP', 'PUSH', 'INAPP'], smsMaxSegments: 20, // legacy sends never capped SMS length
    subject: { en: 'Kiorly', ar: 'كيورلي' },
  });
  const isFrEs = (l: string): l is 'fr' | 'es' => l === 'fr' || l === 'es';
  // the text of this delivery's language: the published translation, else the in-code seed. The brand stays the title and the e-mail subject in every language.
  const frEsText = (c: { locale: string; t(s: string): string }) => c.t(overlayOf(kind)?.[c.locale as 'fr' | 'es']?.text ?? frEs?.[c.locale as 'fr' | 'es'] ?? t.en);
  const brand = (l: 'fr' | 'es') => overlayOf(kind)?.[l]?.title ?? 'Kiorly';
  const subject = (l: 'fr' | 'es') => overlayOf(kind)?.[l]?.subject ?? 'Kiorly';
  const own = base.channels;
  base.channels = {
    ...own,
    SMS: (c) => (isFrEs(c.locale) ? { text: frEsText(c) } : own.SMS!(c)),
    EMAIL: (c) => { if (!isFrEs(c.locale)) return own.EMAIL!(c); const text = frEsText(c); return { subject: subject(c.locale), text, html: emailHtml(text, localeDef(c.locale).dir, c.locale === 'fr' ? 'Ouvrir' : 'Abrir') }; },
    PUSH: (c) => { if (!isFrEs(c.locale)) return own.PUSH!(c); const r = own.PUSH!({ ...c, locale: 'en' }); return { title: brand(c.locale), body: frEsText(c), ...(r.data ? { data: r.data } : {}) }; },
    INAPP: (c) => { if (!isFrEs(c.locale)) return own.INAPP!(c); const r = own.INAPP!({ ...c, locale: 'en' }); return { title: brand(c.locale), body: frEsText(c), ...(r.deepLink ? { deepLink: r.deepLink } : {}) }; },
  };
  // WhatsApp keeps the Meta template id (placeholder until approved, Docs/NEEDS_HUMAN.md); the full text rides in vars.body for the legacy transport.
  base.channels.WHATSAPP = (c) => { const text = isFrEs(c.locale) ? frEsText(c) : render(c.locale === 'en' ? t.en : t.ar, c.params); return { text, template: { name: t.templateId, language: c.locale, vars: { ...Object.fromEntries(Object.entries(c.params ?? {}).map(([k, v]) => [k, String(v)])), body: text } } }; }; // named values ride along so a Meta template can be sent with its numbered parameters (messaging/whatsapp/wa-templates.ts)
  return base;
}

/** Registry whose `localeReview` follows the overlay of the delivery in progress (ar and en are unaffected). */
export class OverlayTemplateRegistry extends TemplateRegistry {
  override get(type: string): TemplateDefinition | undefined {
    const d = super.get(type);
    return d ? { ...d, localeReview: localeReviewOf(type) } : d;
  }
}

export function createPlatformRegistry(): TemplateRegistry {
  const r = new OverlayTemplateRegistry({ smsMaxSegments: 20 });
  for (const [kind, t] of Object.entries(TEMPLATES) as [NotifyKind, TemplateRow][]) r.register(platformTemplate(kind, t));
  return r;
}

/** Consent keys the send gate asks for: the Rev 2.2 two, plus one marketing consent per channel (GRW-P1-I). */
export type GateConsentKey = 'REMINDERS' | 'MARKETPLACE_PROCESSING' | `MARKETING_${'WHATSAPP' | 'SMS' | 'EMAIL' | 'PUSH'}`;
/** Consent and opt-out and quiet hours exactly as EngagementService applied them before the layer (KXM-NT-02), plus the marketing additions. */
export interface PlatformPrefsDeps {
  /**
   * GRW-P2-E: distinct MARKETING sends of a person since an instant (all channels, one logical send fans out to several channels). The lifecycle send gate and the
   * delivery path count the same rows, so campaigns and journeys share ONE frequency budget.
   */
  marketingSentSince?(sub: string, since: Date): Promise<Date[]>;
  /** GRW-P2-E: suppression by keyed address hash (the raw address is never needed here). */
  isSuppressed?(channel: string, addressHash: string): Promise<boolean>;
  hasConsent(sub: string, purpose: GateConsentKey): Promise<boolean>;
  /** MSG-REAL: quiet hours an operator set in the MESSAGING_CHANNELS config (per market, whole hours, listed channels). Undefined = the QUIET_HOURS_* env default of before. */
  defaultQuietHours?(): { startHour: number; endHour: number; zone?: string; channels?: string[] } | undefined;
  preference(sub: string, channel: string): Promise<{ enabled: boolean; quietStart: number | null; quietEnd: number | null } | null>;
  /**
   * Marketing facts (GRW-P1-I). Absent = marketing is denied (no marketing without the dependency). `enabled`: growth.marketing_messaging effective;
   * `suppressed`: the person's phone/e-mail is on the suppression list for the channel; `defaultQuiet`: the market's marketing quiet window.
   */
  marketing?: {
    enabled(sub: string): Promise<boolean>;
    suppressed(sub: string, channel: string): Promise<boolean>;
    /** `sub` lets the implementation use the person's market (ZY readiness); absent means the default market. */
    defaultQuiet(at: number, sub?: string): Promise<{ startHour: number; endHour: number; tzOffsetMinutes: number; zone?: string }>;
  };
}
export const consentPurposeOf = (p: Purpose, channel?: string): GateConsentKey =>
  p === 'REMINDER' ? 'REMINDERS' : p === 'MARKETING' ? (`MARKETING_${channel === 'INAPP' || !channel ? 'PUSH' : channel}` as GateConsentKey) : 'MARKETPLACE_PROCESSING';

export class PlatformPreferenceStore implements PreferenceStore {
  constructor(private readonly deps: PlatformPrefsDeps) {}
  async get(sub: string, ctx: { channel: Channel; purpose: Purpose }): Promise<ChannelPreference> {
    const marketing = ctx.purpose === 'MARKETING';
    if (ctx.channel === 'INAPP' && !marketing) return {}; // the inbox is always available for service messages; marketing in the inbox still needs consent
    const c = cfg();
    if (marketing) {
      // MARKETING needs: flag effective, per-channel marketing consent, no channel opt-out, no suppression, outside quiet hours. Anything missing = deny.
      const m = this.deps.marketing;
      if (!m || !(await m.enabled(sub))) return { consent: false, optedOut: false, quiet: null };
      const [consent, pref, suppressed, dq] = await Promise.all([this.deps.hasConsent(sub, consentPurposeOf('MARKETING', ctx.channel)), this.deps.preference(sub, ctx.channel), m.suppressed(sub, ctx.channel), m.defaultQuiet(Date.now(), sub)]);
      return { consent, optedOut: suppressed || (!!pref && !pref.enabled), quiet: { startHour: pref?.quietStart ?? dq.startHour, endHour: pref?.quietEnd ?? dq.endHour, tzOffsetMinutes: dq.tzOffsetMinutes, ...(dq.zone ? { zone: dq.zone } : {}) } };
    }
    const consent = await this.deps.hasConsent(sub, consentPurposeOf(ctx.purpose));
    const pref = await this.deps.preference(sub, ctx.channel);
    const dq = this.deps.defaultQuietHours?.(); const dqApplies = !!dq && (!dq.channels || dq.channels.includes(ctx.channel));
    return {
      consent, optedOut: !!pref && !pref.enabled,
      quiet: dq && !dqApplies && pref?.quietStart === undefined ? null : { startHour: pref?.quietStart ?? (dqApplies ? dq!.startHour : c.quietStart), endHour: pref?.quietEnd ?? (dqApplies ? dq!.endHour : c.quietEnd), tzOffsetMinutes: marketOffsetMinutes(), zone: dqApplies && dq!.zone ? dq!.zone : marketZone() }, // the zone makes the two Cairo offset-change nights end the window at the right wall-clock hour (G-5)
    };
  }
}

/** PHI-free audit: the MessageLog row stays the system of record, so the sink only logs a masked line (no recipient, no body). */
export class LogAuditSink implements AuditSink {
  private readonly log = new Logger('notify');
  write(r: AuditRecord): void {
    this.log.log(`${r.intentType} ${r.channel ?? '-'} ${r.status}${r.reason ? ` ${r.reason}` : ''} n=${r.notificationId}`);
  }
}

/** `hub` needs only `send` and `channelMode` (what `HubChannelAdapter` reads), so a port-backed shim with those two members is accepted (P12-02-4a). */
export function createPlatformNotifier(hub: Pick<MessagingHub, 'send' | 'channelMode'>, prefs: PreferenceStore) {
  const registry = createPlatformRegistry();
  const store = new MemoryDispatchStore(5_000); // shared by every service variant: one idempotency memory whatever the language rollout of a delivery
  const make = (localeSupport?: LocaleSupport) => new NotificationService({
    adapters: [new HubChannelAdapter('SMS', hub), new HubChannelAdapter('EMAIL', hub), new HubChannelAdapter('WHATSAPP', hub), new HubChannelAdapter('PUSH', hub), new InboxChannelAdapter()],
    registry, preferences: prefs, audit: new LogAuditSink(), routing: DEFAULT_ROUTING, store,
    clock: { now: () => Date.now() }, ...(localeSupport ? { localeSupport } : {}),
  });
  const service = make(); // default rollout: ar and en only (fr and es are never rendered)
  const variants = new Map<string, NotificationService>();
  /** The service for a delivery whose language rollout is `support`. Variants share the registry, the preferences and the dispatch store. */
  const serviceFor = (support: LocaleSupport): NotificationService => {
    const key = `${support.fr?.messaging ? 'F' : '-'}${support.es?.messaging ? 'E' : '-'}`;
    if (key === '--') return service;
    let s = variants.get(key);
    if (!s) { s = make(support); variants.set(key, s); }
    return s;
  };
  return { service, registry, serviceFor };
}

/** What EngagementService.deliver() does with a layer result for ONE channel (the engagement queue owns retries and scheduling). */
export type DeliverOutcome =
  | { kind: 'SENT' }
  | { kind: 'DEFERRED'; until: Date }
  | { kind: 'SKIPPED_CONSENT'; purpose: GateConsentKey }
  | { kind: 'SKIPPED_OPTOUT' }
  | { kind: 'FAILED'; reason: string };

export function outcomeOf(state: DispatchState, channel: string, purpose: Purpose): DeliverOutcome {
  if (state.phase === 'DEFERRED') return { kind: 'DEFERRED', until: new Date(state.nextActionAt!) };
  const a = state.attempts.find((x) => x.channel === channel);
  if (!a) return { kind: 'FAILED', reason: 'NOTIFY_REJECTED' };
  if (a.status === 'SENT' || a.status === 'DELIVERED' || a.status === 'READ') return { kind: 'SENT' };
  if (a.reason === 'CONSENT') return { kind: 'SKIPPED_CONSENT', purpose: consentPurposeOf(purpose, channel) };
  if (a.reason === 'OPT_OUT') return { kind: 'SKIPPED_OPTOUT' };
  if (a.reason === 'NO_ADDRESS') return { kind: 'FAILED', reason: channel === 'PUSH' ? 'NO_DEVICE' : 'NO_RECIPIENT' };
  const rejected = a.reason === 'PHI_BLOCKED' || a.reason === 'SMS_TOO_LONG' || a.reason === 'RENDER_ERROR' || a.reason === 'PARAM_MISSING' || a.reason === 'PARAM_NOT_ALLOWED';
  return { kind: 'FAILED', reason: (rejected ? `${a.reason}:${a.detail ?? ''}` : (a.detail ?? a.reason ?? 'SEND_FAILED')).slice(0, 200) };
}

/** The AD-6 class of every template and the notify-layer purpose it is bound to (a class is fixed at definition time; MARKETING can never ride another purpose). */
export function templateClassView(): Array<{ kind: NotifyKind; messageClass: MessageClass; purpose: Purpose; promotional: boolean; copyReview: string }> {
  return (Object.keys(TEMPLATES) as NotifyKind[]).map((kind) => {
    const t = TEMPLATES[kind];
    return { kind, messageClass: messageClassOf(kind), purpose: t.marketing ? 'MARKETING' : t.reminder ? 'REMINDER' : 'TRANSACTIONAL', promotional: t.promotional === true, copyReview: t.copyReview ?? 'APPROVED' };
  });
}
