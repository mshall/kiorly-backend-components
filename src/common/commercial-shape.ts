/** Shape check of a commercial selection (shared kernel: pure, no I/O). The live-catalogue resolution stays in site-plans. */
export const COMMERCIAL_INTENTS = ['trial', 'demo', 'quote', 'subscription'] as const;
export type CommercialIntent = (typeof COMMERCIAL_INTENTS)[number];
export const COMMERCIAL_PRODUCTS = ['clinic', 'pharmacy', 'lab', 'radiology', 'dental', 'nurse'] as const;
export type CommercialProduct = (typeof COMMERCIAL_PRODUCTS)[number];
export const COMMERCIAL_CADENCES = ['monthly', 'annual'] as const;
export type CommercialCadence = (typeof COMMERCIAL_CADENCES)[number];

export interface CommercialSelection {
  country: string; currency: string; product: CommercialProduct; plan: string | null; cadence: CommercialCadence | null;
  intent: CommercialIntent; catalogRevision: string; expiresAt: string;
  /** where the visitor came from (a slug from the address); only an offer limited to channels looks at it */
  channel?: string | null;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const KEYS = ['country', 'currency', 'product', 'plan', 'cadence', 'intent', 'catalogRevision', 'expiresAt', 'channel'] as const;
const SLUG = /^[a-z0-9_-]{1,40}$/;

/** Shape only: strict keys and types. Whether the values fit the live catalogue is `resolveCommercial`'s job. */
export function parseCommercialShape(raw: unknown): { ok: true; value: CommercialSelection } | { ok: false; field: string } {
  if (!isObj(raw)) return { ok: false, field: 'commercial' };
  for (const k of Object.keys(raw)) if (!(KEYS as readonly string[]).includes(k)) return { ok: false, field: `commercial.${k}` };
  const { country, currency, product, plan, cadence, intent, catalogRevision: rev, expiresAt, channel } = raw;
  if (channel !== undefined && channel !== null && !(typeof channel === 'string' && SLUG.test(channel))) return { ok: false, field: 'commercial.channel' };
  if (typeof country !== 'string' || !/^[A-Z]{2}$/.test(country)) return { ok: false, field: 'commercial.country' };
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) return { ok: false, field: 'commercial.currency' };
  if (!(COMMERCIAL_PRODUCTS as readonly unknown[]).includes(product)) return { ok: false, field: 'commercial.product' };
  if (plan !== null && !(typeof plan === 'string' && SLUG.test(plan))) return { ok: false, field: 'commercial.plan' };
  if (cadence !== null && !(COMMERCIAL_CADENCES as readonly unknown[]).includes(cadence)) return { ok: false, field: 'commercial.cadence' };
  if (!(COMMERCIAL_INTENTS as readonly unknown[]).includes(intent)) return { ok: false, field: 'commercial.intent' };
  if (typeof rev !== 'string' || !/^[a-f0-9]{16}$/.test(rev)) return { ok: false, field: 'commercial.catalogRevision' };
  if (typeof expiresAt !== 'string' || expiresAt.length > 40 || Number.isNaN(Date.parse(expiresAt))) return { ok: false, field: 'commercial.expiresAt' };
  return { ok: true, value: { country, currency, product: product as CommercialProduct, plan: plan as string | null, cadence: cadence as CommercialCadence | null, intent: intent as CommercialIntent, catalogRevision: rev, expiresAt, ...(typeof channel === 'string' ? { channel } : {}) } };
}
