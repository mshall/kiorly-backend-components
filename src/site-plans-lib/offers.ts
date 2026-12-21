/**
 * Published offers (Depth Master 09). Pure logic, no I/O.
 *
 * An offer is a configured reduction shown with the published prices, scoped by country, currency, sector, channel, plan and billing period, and bounded by an effective period.
 * It never changes a price: prices stay in the product (append-only, effective-dated). An offer applies to NEW subscriptions only (`appliesTo` is a constant, not a setting),
 * so an existing subscription is never repriced by publishing, changing or rolling back an offer. Nothing here invents a discount, a trial length or a commission: an offer
 * exists only after a person proposed it and a different, authorised person approved it.
 */
import { toMinor } from './money';

export const OFFER_STATUSES = ['DRAFT', 'PENDING', 'PUBLISHED', 'REJECTED', 'WITHDRAWN', 'ROLLED_BACK'] as const;
export type OfferStatus = (typeof OFFER_STATUSES)[number];
export const OFFER_KINDS = ['PERCENT_OFF', 'AMOUNT_OFF'] as const;
export type OfferKind = (typeof OFFER_KINDS)[number];
export const OFFER_PERIODS = ['monthly', 'annual'] as const;

export interface OfferScope {
  /** empty list = every one; entries are ISO country codes, ISO currencies, sector ids (clinic, pharmacy, ...), channel slugs, plan ids, billing periods */
  countries: string[]; currencies: string[]; sectors: string[]; channels: string[]; plans: string[]; periods: Array<'monthly' | 'annual'>;
}
export interface OfferEvent { at: string; actor: string; action: 'CREATED' | 'EDITED' | 'SUBMITTED' | 'APPROVED' | 'REJECTED' | 'WITHDRAWN' | 'ROLLED_BACK'; note?: string }
export interface Offer {
  id: string; status: OfferStatus; kind: OfferKind;
  /** PERCENT_OFF: basis points (1000 = 10%). AMOUNT_OFF: minor units of `currency`. */
  value: number; currency: string | null;
  label: { en: string; ar: string };
  scope: OfferScope; effectiveFrom: string; effectiveTo: string | null;
  /** constant: an offer never reaches an existing subscription */
  appliesTo: 'NEW_SUBSCRIPTIONS';
  proposedBy: string | null; decidedBy: string | null; createdBy: string; createdAt: string; history: OfferEvent[];
}
export interface OfferContext { country: string; currency: string; sector: string; channel: string | null; plan: string; period: 'monthly' | 'annual' }
export interface PublicOffer { id: string; kind: OfferKind; value: number; currency: string | null; label: { en: string; ar: string }; scope: OfferScope; effectiveFrom: string; effectiveTo: string | null; appliesTo: 'NEW_SUBSCRIPTIONS' }

export const SECTORS = ['clinic', 'pharmacy', 'lab', 'radiology', 'dental', 'nurse'] as const;
const SLUG = /^[a-z0-9_-]{1,40}$/;
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const list = (v: unknown, ok: (x: string) => boolean, field: string, errs: string[], max = 20): string[] => {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > max || v.some((x) => typeof x !== 'string' || !ok(x))) { errs.push(field); return []; }
  return [...new Set(v as string[])];
};
const text = (v: unknown): string | null => (typeof v === 'string' && v.trim().length > 0 && v.length <= 120 && !/[<>\u0000-\u001f]/.test(v) ? v.trim() : null);
const time = (v: unknown): string | null => (typeof v === 'string' && v.length <= 40 && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null);

export interface OfferInput { kind: OfferKind; value: number; currency: string | null; label: { en: string; ar: string }; scope: OfferScope; effectiveFrom: string; effectiveTo: string | null }
/** Strict reader of an offer a person typed. Unknown keys are refused; nothing is defaulted (a missing value is an error, never a guessed discount). */
export function parseOfferInput(raw: unknown): { ok: true; value: OfferInput } | { ok: false; errors: string[] } {
  const errs: string[] = [];
  if (!isObj(raw)) return { ok: false, errors: ['body'] };
  const allowed = ['kind', 'value', 'currency', 'label', 'scope', 'effectiveFrom', 'effectiveTo'];
  for (const k of Object.keys(raw)) if (!allowed.includes(k)) errs.push(`${k}:not_allowed`);
  const kind = raw.kind as OfferKind; if (!(OFFER_KINDS as readonly unknown[]).includes(kind)) errs.push('kind');
  const value = raw.value; if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) errs.push('value');
  else if (kind === 'PERCENT_OFF' && value > 10_000) errs.push('value');
  let currency: string | null = null;
  if (kind === 'AMOUNT_OFF') { if (typeof raw.currency === 'string' && /^[A-Z]{3}$/.test(raw.currency)) currency = raw.currency; else errs.push('currency'); }
  else if (raw.currency !== undefined && raw.currency !== null) errs.push('currency');
  const label = isObj(raw.label) ? { en: text(raw.label.en), ar: text(raw.label.ar) } : null;
  if (!label || !label.en || !label.ar) errs.push('label');
  const sc = isObj(raw.scope) ? raw.scope : {}; if (raw.scope !== undefined && !isObj(raw.scope)) errs.push('scope');
  for (const k of Object.keys(sc)) if (!['countries', 'currencies', 'sectors', 'channels', 'plans', 'periods'].includes(k)) errs.push(`scope.${k}:not_allowed`);
  const scope: OfferScope = {
    countries: list(sc.countries, (x) => /^[A-Z]{2}$/.test(x), 'scope.countries', errs), currencies: list(sc.currencies, (x) => /^[A-Z]{3}$/.test(x), 'scope.currencies', errs),
    sectors: list(sc.sectors, (x) => (SECTORS as readonly string[]).includes(x), 'scope.sectors', errs), channels: list(sc.channels, (x) => SLUG.test(x), 'scope.channels', errs),
    plans: list(sc.plans, (x) => SLUG.test(x), 'scope.plans', errs), periods: list(sc.periods, (x) => (OFFER_PERIODS as readonly string[]).includes(x), 'scope.periods', errs) as OfferScope['periods'],
  };
  if (kind === 'AMOUNT_OFF' && currency && scope.currencies.length && !scope.currencies.includes(currency)) errs.push('scope.currencies');
  const from = time(raw.effectiveFrom); if (!from) errs.push('effectiveFrom');
  const to = raw.effectiveTo === undefined || raw.effectiveTo === null ? null : time(raw.effectiveTo); if (raw.effectiveTo != null && !to) errs.push('effectiveTo');
  if (from && to && Date.parse(to) <= Date.parse(from)) errs.push('effectiveTo');
  if (errs.length) return { ok: false, errors: errs };
  return { ok: true, value: { kind, value: value as number, currency, label: label as { en: string; ar: string }, scope, effectiveFrom: from!, effectiveTo: to } };
}

const within = (xs: string[], v: string | null) => xs.length === 0 || (v !== null && xs.includes(v));
/** Does the offer cover this plan, in this sector, country, currency, channel and billing period? An offer limited to a channel never applies when the channel is unknown. */
export function scopeMatches(o: Pick<Offer, 'scope'>, c: OfferContext): boolean {
  const s = o.scope;
  return within(s.countries, c.country) && within(s.currencies, c.currency) && within(s.sectors, c.sector) && within(s.channels, c.channel) && within(s.plans, c.plan) && (s.periods.length === 0 || s.periods.includes(c.period));
}
export const isLive = (o: Offer, now: Date): boolean => o.status === 'PUBLISHED' && Date.parse(o.effectiveFrom) <= now.getTime() && (!o.effectiveTo || now.getTime() < Date.parse(o.effectiveTo));
export const toPublic = (o: Offer): PublicOffer => ({ id: o.id, kind: o.kind, value: o.value, currency: o.currency, label: o.label, scope: o.scope, effectiveFrom: o.effectiveFrom, effectiveTo: o.effectiveTo, appliesTo: o.appliesTo });
export const liveOffers = (all: Offer[], now: Date): PublicOffer[] => all.filter((o) => isLive(o, now)).map(toPublic);

/** The amount after an offer, in minor units. Never below zero, never above the original. */
export function amountAfter(amountMinor: number, o: Pick<PublicOffer, 'kind' | 'value' | 'currency'>, currency: string): number {
  if (o.kind === 'PERCENT_OFF') return Math.max(0, amountMinor - Math.floor((amountMinor * o.value + 5_000) / 10_000));
  return o.currency === currency ? Math.max(0, amountMinor - o.value) : amountMinor;
}
/** The one offer that applies to a context: the largest reduction among the live offers whose scope matches (offers do not stack). */
export function bestOffer(offers: PublicOffer[], c: OfferContext, amountMinor: number): { offer: PublicOffer; amountAfterMinor: number; savingMinor: number } | null {
  let best: { offer: PublicOffer; amountAfterMinor: number; savingMinor: number } | null = null;
  for (const offer of offers) {
    if (!scopeMatches({ scope: offer.scope }, c)) continue;
    const after = amountAfter(amountMinor, offer, c.currency); const saving = amountMinor - after; if (saving <= 0) continue;
    if (!best || saving > best.savingMinor || (saving === best.savingMinor && offer.id < best.offer.id)) best = { offer, amountAfterMinor: after, savingMinor: saving };
  }
  return best;
}

interface CatalogLike { market: { code: string; currency: string } | null; modules: Array<{ id: string; status: string; plans: Array<{ id: string; priceStatus: string; prices: Array<{ interval: string; amount: string; currency: string }> }> }> }
export interface OfferPreviewRow { sector: string; plan: string; period: 'monthly' | 'annual'; beforeMinor: number; afterMinor: number; savingMinor: number }
/** What publishing would change on the live catalogue, row by row. Writes nothing. */
export function previewOffer(o: Pick<Offer, 'kind' | 'value' | 'currency' | 'scope' | 'id'>, catalog: CatalogLike, channel: string | null = null): { rows: OfferPreviewRow[]; unmatchedScope: boolean } {
  const rows: OfferPreviewRow[] = []; const m = catalog.market; if (!m) return { rows, unmatchedScope: true };
  for (const mod of catalog.modules) for (const p of mod.plans) {
    if (p.priceStatus !== 'SET') continue;
    for (const pr of p.prices) {
      const period = pr.interval === 'ANNUAL' ? 'annual' : 'monthly'; const ctx: OfferContext = { country: m.code, currency: pr.currency, sector: mod.id, channel: o.scope.channels.length ? o.scope.channels[0]! : channel, plan: p.id, period };
      if (!scopeMatches(o, ctx)) continue;
      const before = toMinor(pr.amount, pr.currency); const after = amountAfter(before, { kind: o.kind, value: o.value, currency: o.currency }, pr.currency);
      if (before - after > 0) rows.push({ sector: mod.id, plan: p.id, period, beforeMinor: before, afterMinor: after, savingMinor: before - after });
    }
  }
  return { rows, unmatchedScope: rows.length === 0 };
}

/** Two offers collide when both are (or would be) live in an overlapping period and their scopes can match the same plan. Only the checker may publish an overlapping one after a rollback. */
export function overlaps(a: Offer, b: Offer): boolean {
  if (a.id === b.id) return false;
  const aTo = a.effectiveTo ? Date.parse(a.effectiveTo) : Infinity; const bTo = b.effectiveTo ? Date.parse(b.effectiveTo) : Infinity;
  if (!(Date.parse(a.effectiveFrom) < bTo && Date.parse(b.effectiveFrom) < aTo)) return false;
  const meet = (x: string[], y: string[]) => x.length === 0 || y.length === 0 || x.some((v) => y.includes(v));
  const A = a.scope; const B = b.scope;
  return meet(A.countries, B.countries) && meet(A.currencies, B.currencies) && meet(A.sectors, B.sectors) && meet(A.channels, B.channels) && meet(A.plans, B.plans) && meet(A.periods, B.periods);
}

// ───────────── who may do what ─────────────
export type OfferAction = 'read' | 'draft' | 'submit' | 'withdraw' | 'approve' | 'reject' | 'rollback';
const PROPOSERS = ['ops_admin', 'kiorly_ops', 'marketing', 'kiorly_marketing', 'super_admin', 'platform_owner', 'business_super_admin', 'kiorly_admin'];
const PUBLISHERS = ['super_admin', 'platform_owner', 'pricing_publisher'];
const READERS = [...PROPOSERS, ...PUBLISHERS, 'finance', 'kiorly_finance'];
/** Marketing drafts and submits; operations drafts, submits and withdraws; only a super admin or an explicit pricing publisher decides or rolls back. Nobody decides their own proposal. Business commercial staff (business_super_admin) draft; they do not publish. */
export function allowed(roles: string[], action: OfferAction, o?: Pick<Offer, 'proposedBy' | 'createdBy'>, actor?: string): boolean {
  const has = (set: string[]) => roles.some((r) => set.includes(r));
  switch (action) {
    case 'read': return has(READERS);
    case 'draft': case 'submit': case 'withdraw': return has(PROPOSERS);
    case 'approve': case 'reject': return has(PUBLISHERS) && !!actor && o?.proposedBy !== actor && o?.createdBy !== actor;
    case 'rollback': return has(PUBLISHERS);
  }
}
export const TRANSITIONS: Record<OfferStatus, OfferStatus[]> = {
  DRAFT: ['PENDING', 'WITHDRAWN'], PENDING: ['PUBLISHED', 'REJECTED', 'WITHDRAWN'], PUBLISHED: ['ROLLED_BACK'], REJECTED: [], WITHDRAWN: [], ROLLED_BACK: [],
};
