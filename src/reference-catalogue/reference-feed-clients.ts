import { timingSafeEqual } from 'node:crypto';

/** Products that may pull a reference catalogue, as the platform names them (they also scope the catalogue kind: FEED_PRODUCTS in the service). */
export const FEED_CLIENT_PRODUCTS = ['kiorly-pharmacy', 'kiorly-lab', 'kiorly-radiology', 'kiorly-dental'] as const; // Radiology and Dental since contracts 1.70.0
export type FeedClientProduct = (typeof FEED_CLIENT_PRODUCTS)[number];
export interface FeedClient { product: FeedClientProduct; keyId: string; secret: string }
export const FEED_KEY_MIN = 8;
export const FEED_SECRET_MIN = 32;
export const FEED_MAX_PER_PRODUCT = 2;

const safeEq = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

/**
 * Parses `KIORLY_REFERENCE_FEED_CLIENTS` (secret bag of the environment): a JSON array of `{ "product": "kiorly-pharmacy" | "kiorly-lab" | "kiorly-radiology" | "kiorly-dental", "keyId": "...", "secret": "..." }`.
 * Dedicated to the reference feed, NOT the plan-price pair. At most two entries per product (rotation: add the new pair, switch the product, remove the old one). Anything malformed is dropped
 * (fail closed: a bad entry never grants access); `problems` says why, without ever repeating a secret.
 */
export function parseFeedClients(raw: string | undefined): { clients: FeedClient[]; problems: string[] } {
  const problems: string[] = [];
  if (!raw || !raw.trim()) return { clients: [], problems };
  let arr: unknown;
  try { arr = JSON.parse(raw); } catch { return { clients: [], problems: ['KIORLY_REFERENCE_FEED_CLIENTS is not valid JSON'] }; }
  if (!Array.isArray(arr)) return { clients: [], problems: ['KIORLY_REFERENCE_FEED_CLIENTS must be a JSON array'] };
  const clients: FeedClient[] = [];
  arr.forEach((e, i) => {
    const o = (e ?? {}) as Record<string, unknown>;
    const product = o.product, keyId = typeof o.keyId === 'string' ? o.keyId.trim() : '', secret = typeof o.secret === 'string' ? o.secret.trim() : '';
    if (!FEED_CLIENT_PRODUCTS.includes(product as FeedClientProduct)) { problems.push(`entry ${i}: unknown product`); return; }
    if (keyId.length < FEED_KEY_MIN) { problems.push(`entry ${i}: keyId shorter than ${FEED_KEY_MIN}`); return; }
    if (secret.length < FEED_SECRET_MIN) { problems.push(`entry ${i}: secret shorter than ${FEED_SECRET_MIN}`); return; }
    if (clients.some((c) => c.keyId === keyId)) { problems.push(`entry ${i}: duplicate keyId`); return; }
    if (clients.filter((c) => c.product === product).length >= FEED_MAX_PER_PRODUCT) { problems.push(`entry ${i}: more than ${FEED_MAX_PER_PRODUCT} active secrets for ${String(product)}`); return; }
    clients.push({ product: product as FeedClientProduct, keyId, secret });
  });
  return { clients, problems };
}

/** The client holding this key id (constant-time comparison over every entry), or null. */
export function findFeedClient(clients: FeedClient[], keyId: string): FeedClient | null {
  let hit: FeedClient | null = null;
  for (const c of clients) if (safeEq(c.keyId, keyId)) hit = c;
  return hit;
}
