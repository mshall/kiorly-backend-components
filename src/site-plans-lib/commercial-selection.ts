/**
 * One commercial selection per active transaction (Depth Master 03.1, T17). Pure logic, no I/O.
 *
 * The browser sends what the visitor chose; the platform re-reads the live public catalogue and RECALCULATES everything: it trusts no price, no plan and no
 * currency from the client. A mismatch is refused with a stable code and nothing is stored, charged or notified. A subscription preview is computed here
 * from the published prices in integer minor units; it is a preview, never a charge, and it is not a financial policy of its own.
 */
import { createHash } from 'node:crypto';
import type { PublicModule, PublicPlan, PublicPlansResponse, PublicPrice } from './site-plans.catalog';
import { toMinor } from './money';
import { COMMERCIAL_INTENTS, COMMERCIAL_PRODUCTS, COMMERCIAL_CADENCES, parseCommercialShape, type CommercialIntent, type CommercialProduct, type CommercialCadence, type CommercialSelection } from '../common/commercial-shape';
export { COMMERCIAL_INTENTS, COMMERCIAL_PRODUCTS, COMMERCIAL_CADENCES, parseCommercialShape, type CommercialIntent, type CommercialProduct, type CommercialCadence, type CommercialSelection };
import { bestOffer, type OfferContext, type PublicOffer } from './offers';

export { toMinor };


/** How long a catalogue answer may back a selection. After this the visitor must refresh (an expired catalogue version is refused). */
export const CATALOG_TTL_MS = 15 * 60_000;

export type RejectionCode =
  | 'COMMERCIAL_INVALID' | 'SELECTION_EXPIRED' | 'CATALOG_STALE' | 'COUNTRY_MISMATCH' | 'CURRENCY_MISMATCH' | 'PRODUCT_PAUSED' | 'QUOTE_ONLY_PRODUCT'
  | 'PLAN_REQUIRED' | 'PLAN_NOT_IN_PRODUCT' | 'PLAN_NOT_PUBLISHED' | 'CADENCE_UNSUPPORTED' | 'INTENT_PLAN_MISMATCH';

export interface SubscriptionPreview {
  mode: 'PREVIEW'; charged: false; product: CommercialProduct; plan: string; cadence: CommercialCadence; currency: string; unit: PublicPrice['unit'];
  amountMinor: number; effectiveMonthlyMinor: number; savingMinor: number | null; savingPercent: string | null;
  /** the one live offer that covers this selection (new subscriptions only; offers never stack), or null */
  offer: { id: string; amountAfterMinor: number; savingMinor: number } | null;
}
export type Resolution =
  | { ok: true; selection: CommercialSelection; preview: SubscriptionPreview | null; currentRevision: string }
  | { ok: false; code: RejectionCode; field?: string; currentRevision?: string; message: string };


/** Stable fingerprint of what a selection depends on: market, the products' state and every plan with its prices. A change to any of them is a new revision. */
export function catalogRevision(c: Pick<PublicPlansResponse, 'market' | 'modules'> & { offers?: PublicOffer[] }): string {
  const canon = {
    market: c.market ? { code: c.market.code, currency: c.market.currency } : null,
    offers: [...(c.offers ?? [])].sort((a, b) => a.id.localeCompare(b.id)).map((o) => [o.id, o.kind, o.value, o.currency, o.scope, o.effectiveFrom, o.effectiveTo]),
    modules: [...c.modules].sort((a, b) => a.id.localeCompare(b.id)).map((m) => ({
      id: m.id, status: m.status,
      plans: [...m.plans].sort((a, b) => a.id.localeCompare(b.id)).map((p) => ({
        id: p.id, status: p.priceStatus, quote: p.quoteOnly === true,
        prices: [...p.prices].sort((a, b) => `${a.interval}${a.unit}`.localeCompare(`${b.interval}${b.unit}`)).map((x) => [x.interval, x.unit, x.amount, x.currency, x.includedClinicians, x.extraClinicianAmount]),
      })),
    })),
  };
  return createHash('sha256').update(JSON.stringify(canon)).digest('hex').slice(0, 16);
}
export const catalogExpiry = (generatedAt: string | Date): string => new Date(new Date(generatedAt).getTime() + CATALOG_TTL_MS).toISOString();


const reject = (code: RejectionCode, message: string, extra: { field?: string; currentRevision?: string } = {}): Resolution => ({ ok: false, code, message, ...extra });
const interval = (c: CommercialCadence): PublicPrice['interval'] => (c === 'annual' ? 'ANNUAL' : 'MONTHLY');

/** The whole recalculation. Order of refusals: shape, expiry, revision, market, product state, plan, cadence. */
export function resolveCommercial(raw: unknown, catalog: PublicPlansResponse, now: Date): Resolution {
  const shape = parseCommercialShape(raw);
  if (!shape.ok) return reject('COMMERCIAL_INVALID', 'The selection is not valid', { field: shape.field });
  const s = shape.value; const current = catalogRevision(catalog);
  const exp = Date.parse(s.expiresAt);
  if (exp < now.getTime()) return reject('SELECTION_EXPIRED', 'The selection expired; reload the prices', { field: 'commercial.expiresAt', currentRevision: current });
  if (exp > now.getTime() + 2 * CATALOG_TTL_MS) return reject('COMMERCIAL_INVALID', 'The expiry is not one this catalogue issues', { field: 'commercial.expiresAt' });
  if (s.catalogRevision !== current) return reject('CATALOG_STALE', 'The prices changed since you chose; reload them', { field: 'commercial.catalogRevision', currentRevision: current });
  if (!catalog.market || catalog.market.code !== s.country) return reject('COUNTRY_MISMATCH', 'This country is not the one these prices are for', { field: 'commercial.country', currentRevision: current });
  if (catalog.market.currency !== s.currency) return reject('CURRENCY_MISMATCH', 'This currency is not the one these prices are in', { field: 'commercial.currency', currentRevision: current });

  const mod: PublicModule | undefined = catalog.modules.find((m) => m.id === s.product);
  const listed = !!mod && mod.plans.length > 0;
  const inconsistent = (m: string, field = 'commercial.plan') => reject('INTENT_PLAN_MISMATCH', m, { field, currentRevision: current });

  if (s.intent === 'subscription') {
    if (!mod) return reject('QUOTE_ONLY_PRODUCT', 'This product is by quote; a subscription cannot be chosen', { field: 'commercial.intent', currentRevision: current });
    if (mod.status !== 'OK') return reject('PRODUCT_PAUSED', 'This product is not taking subscriptions right now', { field: 'commercial.product', currentRevision: current });
    if (!listed) return reject('QUOTE_ONLY_PRODUCT', 'This product has no published plans yet; ask for a quote', { field: 'commercial.intent', currentRevision: current });
    if (!s.plan) return reject('PLAN_REQUIRED', 'Choose a plan', { field: 'commercial.plan', currentRevision: current });
    if (!s.cadence) return reject('CADENCE_UNSUPPORTED', 'Choose monthly or annual', { field: 'commercial.cadence', currentRevision: current });
    const plan: PublicPlan | undefined = mod.plans.find((p) => p.id === s.plan);
    if (!plan) return reject('PLAN_NOT_IN_PRODUCT', 'That plan does not belong to this product', { field: 'commercial.plan', currentRevision: current });
    if (plan.quoteOnly || plan.priceStatus !== 'SET' || !plan.prices.length) return reject('PLAN_NOT_PUBLISHED', 'That plan has no published price; ask for a quote', { field: 'commercial.plan', currentRevision: current });
    const price = plan.prices.find((x) => x.interval === interval(s.cadence!));
    if (!price) return reject('CADENCE_UNSUPPORTED', 'That plan is not offered with this billing period', { field: 'commercial.cadence', currentRevision: current });
    if (price.currency !== s.currency) return reject('CURRENCY_MISMATCH', 'The price is in another currency', { field: 'commercial.currency', currentRevision: current });
    return { ok: true, selection: s, preview: previewOf(s, plan, price, catalog.offers ?? []), currentRevision: current };
  }

  // quote, demo, trial: a quote never carries a plan; a demo or trial may name a plan only when it is a real, published one
  if (s.intent === 'quote') {
    if (s.plan || s.cadence) return inconsistent('A quote request carries no plan or billing period', s.plan ? 'commercial.plan' : 'commercial.cadence');
  } else {
    if (s.cadence && !s.plan) return inconsistent('A billing period needs a plan', 'commercial.cadence');
    if (s.plan) {
      const plan = mod?.plans.find((p) => p.id === s.plan);
      if (!plan) return reject('PLAN_NOT_IN_PRODUCT', 'That plan does not belong to this product', { field: 'commercial.plan', currentRevision: current });
      if (plan.quoteOnly || plan.priceStatus !== 'SET') return reject('PLAN_NOT_PUBLISHED', 'That plan has no published price', { field: 'commercial.plan', currentRevision: current });
      if (s.cadence && !plan.prices.some((x) => x.interval === interval(s.cadence!))) return reject('CADENCE_UNSUPPORTED', 'That plan is not offered with this billing period', { field: 'commercial.cadence', currentRevision: current });
    }
  }
  return { ok: true, selection: s, preview: null, currentRevision: current };
}

function previewOf(s: CommercialSelection, plan: PublicPlan, price: PublicPrice, offers: PublicOffer[]): SubscriptionPreview {
  const amountMinor = toMinor(price.amount, price.currency);
  const monthly = plan.prices.find((x) => x.interval === 'MONTHLY' && x.unit === price.unit && x.currency === price.currency);
  const effectiveMonthlyMinor = price.interval === 'ANNUAL' ? Math.round(amountMinor / 12) : amountMinor;
  let savingMinor: number | null = null; let savingPercent: string | null = null;
  if (price.interval === 'ANNUAL' && monthly) {
    const year = toMinor(monthly.amount, monthly.currency) * 12;
    if (year > 0 && amountMinor < year) { savingMinor = year - amountMinor; savingPercent = (Math.round((savingMinor * 1000) / year) / 10).toFixed(1); }
  }
  const ctx: OfferContext = { country: s.country, currency: price.currency, sector: s.product, channel: s.channel ?? null, plan: plan.id, period: s.cadence! };
  const hit = bestOffer(offers, ctx, amountMinor);
  return { mode: 'PREVIEW', charged: false, product: s.product, plan: plan.id, cadence: s.cadence!, currency: price.currency, unit: price.unit, amountMinor, effectiveMonthlyMinor, savingMinor, savingPercent, offer: hit ? { id: hit.offer.id, amountAfterMinor: hit.amountAfterMinor, savingMinor: hit.savingMinor } : null };
}

/** The lead-module key each sector is registered under. */
export const MODULE_OF: Record<CommercialProduct, string> = { clinic: 'CLINIC', pharmacy: 'PHARMACY', lab: 'LAB', radiology: 'RADIOLOGY', dental: 'DENTAL', nurse: 'NURSE' };
/** A request that names modules must name the one it is priced for; an empty list is fine (nothing contradicts the selection). */
export const modulesAgree = (product: CommercialProduct, modules: readonly string[]): boolean => modules.length === 0 || modules.includes(MODULE_OF[product]);
