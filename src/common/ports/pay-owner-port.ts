/**
 * PayOwnerPort (AH-C2 F1 lift, W544, D-FIN single ledger owner). A service whose OWN database does not own the Pay ledger (the Provider after the database split) never writes money
 * state locally: it asks the Pay owner, through this port, to open an intent, refund, release, capture, request a payout or issue a pay link. Pure types and rules (no Nest, no Prisma, no
 * imports), so `pay`, `service-ports` and the implementations in `pay-owner-port` can all depend on it without a cycle.
 *
 * Rules of every command (enforced by `assertPayOwnerCommand`, on BOTH sides of the wire):
 *  - tenant scoped: `product` is required on every call and `tenantRef` on every command and `getIntent` (only `getPaymentTenant` omits `tenantRef` because it resolves it); the owner answers a payment of another tenant exactly like a missing one (404 PAY_OWNER_NOT_FOUND);
 *  - idempotent: `idempotencyKey` is required; one key is one money effect, a retry (also after a timeout) replays the first answer, never a second movement;
 *  - never carries card data: no card number, security code, track data, PIN or expiry key, and no Luhn-valid 13 to 19 digit string in any value (PAY_OWNER_CARD_DATA_REFUSED);
 *  - integer minor units, ISO currency, bounded text; nothing else is accepted (unknown fields are dropped by the wire handler).
 */
export const PAY_OWNER_PORT = Symbol('PAY_OWNER_PORT');
export const PAY_OWNER_PORT_NAME = 'pay-owner' as const;

export interface PayOwnerEnvelope {
  /** the calling product (for example `provider`): part of the tenant scope */
  product: string;
  /** the owner-side tenant of the money: the clinic for a deposit, the partner (`ph:`, `lab:`) for an order, the clinic for a pay link and a payout */
  tenantRef: string;
  /** business-derived key (for example `deposit:<bookingId>`): one key, one money effect */
  idempotencyKey: string;
}

export type PayOwnerIntentCommand = PayOwnerEnvelope & (
  | { kind: 'DEPOSIT'; reference: string; sub: string; amountMinor: number; currency: string; psp?: string; rewardMinor?: number; sponsoredMinor?: number; corporateMinor?: number }
  | { kind: 'ORDER'; reference: string; purpose: 'PHARMACY' | 'LAB'; sub: string; amountMinor: number; currency: string; psp?: string }
);
export type PayOwnerRefundCommand = PayOwnerEnvelope & { paymentId?: string; bookingId?: string; reason: string; amountMinor?: number; destination?: 'ORIGINAL' | 'CREDIT'; source?: 'PATIENT_CANCEL' | 'PATIENT_REFUND_REQUEST' };
export type PayOwnerReleaseCommand = PayOwnerEnvelope & { paymentId?: string; bookingId?: string; kind: 'COMPLETED' | 'FORFEITED'; feeMinor?: number };
export type PayOwnerCaptureCommand = PayOwnerEnvelope & { bookingId: string };
export type PayOwnerHoldCommand = PayOwnerEnvelope & { bookingId: string; reason: string };
export type PayOwnerPayoutRequestCommand = PayOwnerEnvelope & { currency?: string };
export type PayOwnerPayLinkCommand = PayOwnerEnvelope & { token: string; amountMinor: number; currency?: string; externalRef?: string; expiresAt?: string };
export type PayOwnerIntentQuery = Omit<PayOwnerEnvelope, 'idempotencyKey'> & { paymentId?: string; bookingId?: string };
/** F4 tenant lookup by payment id alone: no `tenantRef` on input (the caller does not know it yet), no `idempotencyKey` (pure read). Option A product scope: `product` is required caller envelope scope (`SAFE_ID`), not matched against nullable `PaymentIntent.product` (legacy rows have null); authorization boundary is the signed-port HMAC and caller allow-list plus knowledge of the payment id. */
export type PayOwnerPaymentTenantQuery = { product: string; paymentId: string };
/** Minimal tenant scope of a payment: never amounts, currency, status, recipient or card fields. */
export interface PayOwnerPaymentTenantView { tenantRef: string; bookingId: string | null }

export interface PayOwnerIntentView {
  paymentId: string; bookingId: string | null; orderRef: string | null; tenantRef: string; sub: string | null; status: string; amountMinor: number; currency: string; refundedMinor: number;
  rewardMinor: number; sponsoredMinor: number; corporateMinor: number; purpose: string | null; psp: string | null; checkoutUrl: string | null; releasedAt: string | null;
}
export interface PayOwnerRefundView { outcome: 'REFUNDED' | 'NOTHING_TO_REFUND'; paymentId: string | null; refundId: string | null; amountMinor: number; status: string | null; reason: string }
export interface PayOwnerReleaseView { outcome: 'RELEASED' | 'NOTHING_TO_RELEASE'; paymentId: string | null; kind: 'COMPLETED' | 'FORFEITED' }
export interface PayOwnerCaptureView { bookingId: string; outcome: 'OFF' | 'NOTHING_TO_CAPTURE' | 'QUEUED' }
export interface PayOwnerHoldView { outcome: 'HELD' | 'NOTHING_TO_HOLD'; intent: PayOwnerIntentView | null }
export interface PayOwnerPayoutView { payouts: Array<{ payoutRef: string; amountMinor: number; currency: string; status: string }> }
export interface PayOwnerPayLinkView { token: string; tenantRef: string; amountMinor: number; currency: string; status: string; expiresAt: string }

/** The one interface. LOCAL: in this process, on the database that owns the ledger. REMOTE: a signed, idempotent call to the Pay owner service. */
export interface PayOwnerPort {
  readonly mode: 'LOCAL' | 'REMOTE';
  createIntent(c: PayOwnerIntentCommand): Promise<PayOwnerIntentView>;
  refund(c: PayOwnerRefundCommand): Promise<PayOwnerRefundView>;
  release(c: PayOwnerReleaseCommand): Promise<PayOwnerReleaseView>;
  capture(c: PayOwnerCaptureCommand): Promise<PayOwnerCaptureView>;
  /** an unsafe-aborted booking: the captured deposit moves to review hold (never auto-released or auto-refunded) */
  hold(c: PayOwnerHoldCommand): Promise<PayOwnerHoldView>;
  requestPayout(c: PayOwnerPayoutRequestCommand): Promise<PayOwnerPayoutView>;
  createPayLink(c: PayOwnerPayLinkCommand): Promise<PayOwnerPayLinkView>;
  /** read: the intent of a payment or a booking, or null when it does not exist for THIS tenant */
  getIntent(q: PayOwnerIntentQuery): Promise<PayOwnerIntentView | null>;
  /** read: minimal tenant scope of a payment by its id alone (so a caller can route to the right tenant before it knows tenantRef); null when the payment does not exist; fail-closed 503 PAY_OWNER_UNAVAILABLE on owner read failure */
  getPaymentTenant(q: PayOwnerPaymentTenantQuery): Promise<PayOwnerPaymentTenantView | null>;
}

/** Operations of the port: which are state-changing (an idempotency key is required on the wire). */
export const PAY_OWNER_OPS = { createIntent: true, refund: true, release: true, capture: true, hold: true, requestPayout: true, createPayLink: true, getIntent: false, getPaymentTenant: false } as const;
export type PayOwnerOp = keyof typeof PAY_OWNER_OPS;

export type PayOwnerPortMode = 'LOCAL' | 'REMOTE';
/** `PAY_OWNER_PORT_REMOTE`: unset or false = LOCAL (today's behaviour, the default); true = REMOTE. Anything else is a start-up error (a typo must never silently keep or drop the money routing). */
export function payOwnerPortMode(env: Record<string, string | undefined> = process.env): PayOwnerPortMode {
  const v = (env.PAY_OWNER_PORT_REMOTE ?? '').trim().toLowerCase();
  if (!v || v === 'false') return 'LOCAL';
  if (v === 'true') return 'REMOTE';
  throw new Error(`PAY_OWNER_PORT_REMOTE must be true or false (got "${v}")`);
}

/** A typed failure of the port. `retrySameKey` is true when the outcome is UNKNOWN (timeout, network, 5xx): the caller retries with the SAME key and never builds a new one. */
export class PayOwnerPortError extends Error {
  constructor(public readonly status: number, public readonly code: string, message?: string, public readonly retrySameKey = false, public readonly extra?: Record<string, unknown>) { super(message ?? code); }
}
export const PAY_OWNER_ERROR = { BAD_INPUT: 'PAY_OWNER_BAD_INPUT', CARD_DATA: 'PAY_OWNER_CARD_DATA_REFUSED', NOT_FOUND: 'PAY_OWNER_NOT_FOUND', UNAVAILABLE: 'PAY_OWNER_UNAVAILABLE', TENANT_CONFLICT: 'PAY_OWNER_TENANT_CONFLICT' } as const;

const CARD_KEY = /^(card|cardnumber|card_number|pan|cvv|cvc|cvn|cid|track[12]?|trackdata|pin|pinblock|expiry|expirymonth|expiryyear|exp)$/i;
const luhn = (digits: string): boolean => { let sum = 0, dbl = false; for (let i = digits.length - 1; i >= 0; i--) { let d = digits.charCodeAt(i) - 48; if (dbl) { d *= 2; if (d > 9) d -= 9; } sum += d; dbl = !dbl; } return sum % 10 === 0; };
/** True when a value, at any depth, is a card field name or holds a Luhn-valid 13 to 19 digit string (spaces and dashes ignored). */
export function carriesCardData(v: unknown, depth = 0): boolean {
  if (depth > 6 || v === null || v === undefined) return false;
  if (typeof v === 'string') {
    for (const m of v.matchAll(/(?:\d[ -]?){13,19}/g)) { const d = m[0].replace(/[^0-9]/g, ''); if (d.length >= 13 && d.length <= 19 && luhn(d)) return true; }
    return false;
  }
  if (Array.isArray(v)) return v.some((x) => carriesCardData(x, depth + 1));
  if (typeof v === 'object') return Object.entries(v as Record<string, unknown>).some(([k, x]) => CARD_KEY.test(k) || carriesCardData(x, depth + 1));
  return false;
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9:_.\-@]{0,119}$/;
const bad = (m: string) => new PayOwnerPortError(400, PAY_OWNER_ERROR.BAD_INPUT, m);
const idField = (c: Record<string, unknown>, f: string, optional = false): string | undefined => {
  const v = c[f];
  if (v === undefined || v === null) { if (optional) return undefined; throw bad(`${f} is required`); }
  if (typeof v !== 'string' || !SAFE_ID.test(v)) throw bad(`${f} is malformed`);
  return v;
};
const minor = (c: Record<string, unknown>, f: string, optional = false, min = 1) => {
  const v = c[f];
  if (v === undefined || v === null) { if (optional) return; throw bad(`${f} is required`); }
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min) throw bad(`${f} must be an integer of at least ${min} minor units`);
};
const currencyOf = (c: Record<string, unknown>, optional = false) => { const v = c.currency; if (v === undefined && optional) return; if (typeof v !== 'string' || !/^[A-Z]{3}$/.test(v)) throw bad('currency must be an ISO 4217 code'); };
const enumOf = (c: Record<string, unknown>, f: string, allowed: readonly string[], optional = true) => { const v = c[f]; if (v === undefined && optional) return; if (typeof v !== 'string' || !allowed.includes(v)) throw bad(`${f} must be one of ${allowed.join(', ')}`); };
const text = (c: Record<string, unknown>, f: string, max: number, optional = false) => { const v = c[f]; if (v === undefined && optional) return; if (typeof v !== 'string' || !v.trim() || v.length > max) throw bad(`${f} must be a non-empty text of at most ${max} characters`); };

/**
 * Validates a command or query BEFORE any state is touched (both the caller side and the owner side run it). Throws a PayOwnerPortError (400). Returns the same object so it composes.
 * The idempotency key is required for a state-changing operation only.
 */
export function assertPayOwnerCommand<T extends object>(op: PayOwnerOp, input: T): T {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw bad('the command must be an object');
  if (carriesCardData(input)) throw new PayOwnerPortError(400, PAY_OWNER_ERROR.CARD_DATA, 'card data never crosses the Pay owner port');
  const c = input as Record<string, unknown>;
  idField(c, 'product'); if (op !== 'getPaymentTenant') idField(c, 'tenantRef');
  if (PAY_OWNER_OPS[op]) { const k = c.idempotencyKey; if (typeof k !== 'string' || k.length < 8 || k.length > 120 || !SAFE_ID.test(k)) throw bad('idempotencyKey (8 to 120 safe characters) is required'); }
  switch (op) {
    case 'createIntent': {
      enumOf(c, 'kind', ['DEPOSIT', 'ORDER'], false); idField(c, 'reference'); idField(c, 'sub'); minor(c, 'amountMinor'); currencyOf(c); if (c.psp !== undefined) idField(c, 'psp');
      if (c.kind === 'ORDER') enumOf(c, 'purpose', ['PHARMACY', 'LAB'], false);
      else for (const f of ['rewardMinor', 'sponsoredMinor', 'corporateMinor']) minor(c, f, true, 0);
      break;
    }
    case 'refund': {
      if (!c.paymentId === !c.bookingId) throw bad('exactly one of paymentId and bookingId is required');
      idField(c, 'paymentId', true); idField(c, 'bookingId', true); text(c, 'reason', 200); minor(c, 'amountMinor', true);
      enumOf(c, 'destination', ['ORIGINAL', 'CREDIT']); enumOf(c, 'source', ['PATIENT_CANCEL', 'PATIENT_REFUND_REQUEST']);
      break;
    }
    case 'release': {
      if (!c.paymentId === !c.bookingId) throw bad('exactly one of paymentId and bookingId is required');
      idField(c, 'paymentId', true); idField(c, 'bookingId', true); enumOf(c, 'kind', ['COMPLETED', 'FORFEITED'], false); minor(c, 'feeMinor', true, 0);
      break;
    }
    case 'capture': idField(c, 'bookingId'); break;
    case 'hold': idField(c, 'bookingId'); text(c, 'reason', 200); break;
    case 'requestPayout': currencyOf(c, true); break;
    case 'createPayLink': { idField(c, 'token'); minor(c, 'amountMinor'); currencyOf(c, true); if (c.externalRef !== undefined) text(c, 'externalRef', 120); if (c.expiresAt !== undefined && (typeof c.expiresAt !== 'string' || Number.isNaN(Date.parse(c.expiresAt)))) throw bad('expiresAt must be an ISO date-time'); break; }
    case 'getIntent': { if (!c.paymentId === !c.bookingId) throw bad('exactly one of paymentId and bookingId is required'); idField(c, 'paymentId', true); idField(c, 'bookingId', true); break; }
    case 'getPaymentTenant': idField(c, 'paymentId'); break;
  }
  return input;
}

/** FNV-1a (32 bit, hex): a stable, dependency-free suffix so a free-text part of a key stays unique after it is made safe. */
export const fnv = (t: string): string => { let h = 0x811c9dc5; for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; } return h.toString(16).padStart(8, '0'); };
/** Makes a key part safe for the wire (letters, digits and `:_.-@` only, at most 120 characters in total); an unsafe or too long part keeps a hash of the original so two different texts never share a key. */
export const safeKey = (k: string): string => (SAFE_ID.test(k) ? k : `${k.replace(/[^A-Za-z0-9:_.\-@]/g, '_').replace(/^[^A-Za-z0-9]+/, 'k').slice(0, 100)}~${fnv(k)}`);
/** The keys the Provider route derives, written once so the owner and every caller agree (a retry from any process lands on the same key). */
export const payOwnerKey = {
  deposit: (bookingId: string) => safeKey(`deposit:${bookingId}`),
  orderIntent: (purpose: string, orderRef: string) => safeKey(`order-intent:${purpose}:${orderRef}`),
  refundBooking: (bookingId: string, reason: string) => safeKey(`refund:${bookingId}:${reason}`),
  refundOrder: (paymentId: string, reason: string) => safeKey(`refund-order:${paymentId}:${reason}`),
  refundPayment: (paymentId: string, reason: string, amountMinor?: number) => safeKey(`refund-payment:${paymentId}:${reason}:${amountMinor ?? 'all'}`),
  release: (bookingId: string, kind: string) => safeKey(`release:${bookingId}:${kind}`),
  releaseOrder: (paymentId: string) => safeKey(`release-order:${paymentId}`),
  capture: (bookingId: string) => safeKey(`capture:${bookingId}`),
  hold: (bookingId: string, reason: string) => safeKey(`hold:${bookingId}:${reason}`),
  payout: (tenantRef: string, day: string, currency = 'ANY') => safeKey(`payout-request:${tenantRef}:${currency}:${day}`),
  payLink: (token: string) => safeKey(`pay-link:${token}`),
} as const;
