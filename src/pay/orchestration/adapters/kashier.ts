import { untrustedCallbackProblem } from '../../pay-url-registry';
import { createHmac } from 'node:crypto';
import { safeEqual } from '../../../common/crypto';
import { ProviderError, mapStatus } from '../../../common/providers/http';
import { realModeDecision, RealModeNotApprovedError } from '../../../common/providers/mode-guard';
import { toMajorString } from '../../../common/providers/vendors/money';
import type { PspAdapter, PspCapabilities, PspCheckoutInput, PspWebhookEvent } from '../../psp';
import type { PspName } from '../../psp-config';
import { registerAdapter } from '../adapter-registry';
import type { ProviderAccount } from '../types';

/**
 * Kashier (Egypt) adapter, WS2 step 9. Written ONLY from Kashier's public developer documentation, read on 3 Dec 2026:
 *   - payment sessions (hosted checkout):  https://developers.kashier.io/docs/accept-payments/payment-sessions
 *   - hashing and signatures:              https://developers.kashier.io/docs/direct-api/hashing
 *   - webhooks and payloads:               https://developers.kashier.io/docs/webhooks, /docs/webhooks/payloads
 *   - refunds:                             https://developers.kashier.io/docs/accept-payments/refunds
 *   - keys and hosts:                      https://developers.kashier.io/docs/get-started/api-keys
 * Label: FIXTURE_TESTED (the documentation's own test vectors and documented formats). Never called against Kashier: sandbox access is BLOCKED_EXTERNAL (a merchant test account at
 * merchant.kashier.io/signup, keys from the dashboard Integrations page, stored as secret references, then the INTEGRATION_MODES approval for KASHIER).
 *
 * What the documentation leaves open (recorded, not guessed):
 *  - the unit of `amount` in webhook payloads (an example shows an integer, the session API uses "100.00"): the adapter reads it as MAJOR units unless KASHIER_WEBHOOK_AMOUNT_UNIT=minor;
 *    a wrong guess can only produce AMOUNT_MISMATCH (refused, dead-lettered for ops), never a wrong capture;
 *  - the session response fields other than `sessionUrl`, and the status-inquiry response: no `status()` capability is declared;
 *  - a refund needs Kashier's own order id (`kashierOrderId`), which arrives only in webhooks: the adapter refunds when it is given that id and otherwise refuses with
 *    KASHIER_ORDER_ID_UNKNOWN (DEFINITIVE: nothing sent) so ops refunds from the dashboard; REFUND is therefore declared not implemented in the capability registry until mapped.
 */
const HOSTS = { SANDBOX: { api: 'https://test-api.kashier.io', fep: 'https://test-fep.kashier.io', checkout: 'test' }, LIVE: { api: 'https://api.kashier.io', fep: 'https://fep.kashier.io', checkout: 'live' } } as const;
export interface KashierEnv { merchantId: string; paymentApiKey: string; secretKey: string; webhookUrl?: string; redirectUrl?: string; webhookAmountUnit?: 'major' | 'minor' }
type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** Order hash: HMAC-SHA256 (lowercase hex) keyed with the Payment API Key over `/?payment={mid}.{reference}.{amount}.{currency}` (+ `.{customerReference}` for saved-card flows). */
export function kashierOrderHash(i: { merchantId: string; reference: string; amount: string; currency: string; customerReference?: string }, paymentApiKey: string): string {
  const path = `/?payment=${i.merchantId}.${i.reference}.${i.amount}.${i.currency}${i.customerReference ? `.${i.customerReference}` : ''}`;
  return createHmac('sha256', paymentApiKey).update(path).digest('hex');
}
/** Webhook signature string: `data.signatureKeys` sorted alphabetically, `key=value` with URL-encoded values, joined with `&`. */
export function kashierWebhookString(data: Record<string, unknown>): string {
  const keys = [...((data.signatureKeys as string[] | undefined) ?? [])].sort();
  return keys.map((k) => `${k}=${encodeURIComponent(String(data[k] ?? ''))}`).join('&');
}
export const kashierWebhookSignature = (data: Record<string, unknown>, paymentApiKey: string) => createHmac('sha256', paymentApiKey).update(kashierWebhookString(data)).digest('hex');
/** Redirect signature: fixed field order, absent values are the literal `null`; `signature` and `mode` are not signed. Never trusted for money (only verified webhooks or inquiries are). */
const REDIRECT_FIELDS = ['paymentStatus', 'cardDataToken', 'maskedCard', 'merchantOrderId', 'orderId', 'cardBrand', 'orderReference', 'transactionId', 'amount', 'currency'] as const;
export const kashierRedirectSignature = (q: Record<string, unknown>, paymentApiKey: string) => createHmac('sha256', paymentApiKey).update(REDIRECT_FIELDS.map((k) => `${k}=${q[k] ?? 'null'}`).join('&')).digest('hex');

const DECIMALS: Record<string, number> = { EGP: 2, USD: 2, EUR: 2, SAR: 2, AED: 2 };
function toMinor(v: unknown, currency: string, unit: 'major' | 'minor'): number {
  const d = DECIMALS[currency] ?? 2;
  if (unit === 'minor') { const n = Number(v); return Number.isSafeInteger(n) ? n : -1; }
  const m = /^(\d+)(?:\.(\d+))?$/.exec(String(v ?? '').trim()); if (!m || (m[2] ?? '').length > d) return -1; // exact decimal only, never a float
  return Number(m[1]) * 10 ** d + Number((m[2] ?? '').padEnd(d, '0') || '0');
}

export class KashierPspAdapter implements PspAdapter {
  readonly capabilities: PspCapabilities = { capture: false, void: false, status: false, partialRefund: true, hostedCheckout: true, cardFacts: true };
  constructor(public readonly name: PspName, private readonly e: KashierEnv, private readonly env: 'SANDBOX' | 'LIVE', private readonly fetchImpl: FetchLike = fetch) {}
  private guard() { const d = realModeDecision('KASHIER'); if (!d.allowed) throw new RealModeNotApprovedError('KASHIER', d.reason); } // sandbox or live, a real network call needs the two-person approval

  async createCheckout(i: PspCheckoutInput) {
    this.guard();
    const amount = toMajorString(i.amountMinor, i.decimals ?? DECIMALS[i.currency] ?? 2);
    const body = { merchantId: this.e.merchantId, order: i.paymentId, amount, currency: i.currency, allowedMethods: i.rail === 'wallet' ? 'wallet' : 'card', ...(this.e.redirectUrl ? { merchantRedirect: this.e.redirectUrl } : {}), ...(this.e.webhookUrl ? { serverWebhook: this.e.webhookUrl } : {}), manualCapture: i.captureMode === 'MANUAL', enable3DS: i.threeDsMode !== 'OFF' };
    const res = await this.fetchImpl(`${HOSTS[this.env].api}/v3/payment/sessions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: this.e.secretKey, 'api-key': this.e.paymentApiKey }, body: JSON.stringify(body) }).catch((err) => { throw new ProviderError((err as Error)?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK', true); });
    const text = await res.text();
    if (!res.ok) { const m = mapStatus(res.status); throw new ProviderError(m.code, m.retryable, res.status); }
    let json: { sessionUrl?: string }; try { json = JSON.parse(text); } catch { throw new ProviderError('BAD_RESPONSE', false, res.status); }
    if (!json.sessionUrl || !/^https:\/\//.test(json.sessionUrl)) throw new ProviderError('BAD_RESPONSE', false, res.status); // 2xx without a session URL: the session may exist -> UNKNOWN, never failed over
    return { pspRef: i.paymentId, checkoutUrl: json.sessionUrl };
  }

  verifyWebhook(raw: string, headers: Record<string, unknown>): PspWebhookEvent | null {
    const sig = String(headers['x-kashier-signature'] ?? '');
    let body: { event?: string; data?: Record<string, unknown> };
    try { body = JSON.parse(raw); } catch { return null; }
    const data = body?.data; if (!sig || !data || !Array.isArray(data.signatureKeys)) return null;
    if (!safeEqual(sig, kashierWebhookSignature(data, this.e.paymentApiKey))) return null;
    const signed = new Set(data.signatureKeys as string[]);
    const status = String(data.status ?? ''); const ev = String(body.event ?? '');
    const type = status === 'SUCCESS' ? ({ pay: 'payment.captured', capture: 'payment.captured', authorize: 'payment.authorized', void: 'payment.voided', refund: 'refund.settled', partial_refund: 'refund.settled' } as Record<string, PspWebhookEvent['type']>)[ev]
      : status === 'FAILURE' ? ({ pay: 'payment.failed', authorize: 'payment.failed', refund: 'refund.failed', partial_refund: 'refund.failed' } as Record<string, PspWebhookEvent['type']>)[ev] : undefined;
    if (!type) return null; // PENDING, reject, reversal and unknown events: verifiedButIgnored answers 200 (recorded by the inbox when it is on)
    if (!signed.has('merchantOrderId') || !signed.has('amount') || !signed.has('currency')) return null; // money facts must be signed
    const currency = String(data.currency ?? '');
    return { eventId: `kashier:${data.transactionId ?? ''}:${ev}:${status}`, type, pspRef: String(data.merchantOrderId), paymentId: String(data.merchantOrderId), orderRef: signed.has('kashierOrderId') ? String(data.kashierOrderId ?? '') : undefined, amountMinor: toMinor(data.amount, currency, this.e.webhookAmountUnit ?? 'major'), currency, occurredAt: String(data.creationDate ?? new Date().toISOString()), ...(type.startsWith('refund') ? { refundRef: String(data.transactionId ?? '') } : {}) };
  }
  verifiedButIgnored(raw: string, headers: Record<string, unknown>): boolean {
    // q770g E3: require an array `signatureKeys` exactly like `verifiedIgnoredContent`, so a malformed non-array value is never treated as verified-but-ignored.
    try { const b = JSON.parse(raw); return Array.isArray(b?.data?.signatureKeys) && safeEqual(String(headers['x-kashier-signature'] ?? ''), kashierWebhookSignature(b.data, this.e.paymentApiKey)); } catch { return false; }
  }
  /** Q-770 M3: Kashier's signature covers only `data.signatureKeys` fields; the verified content is the canonical signed string (`kashierWebhookString`), never the raw body
   * (unsigned bytes in the body do not change the key, so one verified delivery cannot mint rows; two different ignored events that share the SAME signed values collapse to one
   * audit row — decided and recorded: the unsigned difference is untrusted and not kept as a separate row). */
  verifiedIgnoredContent(raw: string, headers: Record<string, unknown>): string | null {
    try {
      const b = JSON.parse(raw); const data = b?.data;
      if (!data || !Array.isArray(data.signatureKeys)) return null;
      const sig = String(headers['x-kashier-signature'] ?? '');
      if (!sig || !safeEqual(sig, kashierWebhookSignature(data, this.e.paymentApiKey))) return null;
      return kashierWebhookString(data);
    } catch { return null; }
  }

  /** PUT {fep}/v3/orders/{kashierOrderId} with apiOperation REFUND. `pspRef` must be Kashier's order id (see the header note). */
  async refund(i: { pspRef: string; refundId: string; amountMinor: number }) {
    if (!/^[0-9a-f]{24}$|^[A-Za-z0-9-]{8,64}$/.test(i.pspRef) || i.pspRef.startsWith('pay_')) throw new ProviderError('INVALID_REQUEST', false, undefined, 1, 'KASHIER_ORDER_ID_UNKNOWN');
    this.guard();
    const res = await this.fetchImpl(`${HOSTS[this.env].fep}/v3/orders/${encodeURIComponent(i.pspRef)}`, { method: 'PUT', headers: { 'content-type': 'application/json', authorization: this.e.secretKey }, body: JSON.stringify({ apiOperation: 'REFUND', reason: `refund ${i.refundId}`, transaction: { amount: Number(toMajorString(i.amountMinor, 2)) } }) }).catch((err) => { throw new ProviderError((err as Error)?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK', true); });
    if (!res.ok) { const m = mapStatus(res.status); throw new ProviderError(m.code, m.retryable, res.status); }
    return { pspRefundRef: `kashier_rf_${i.refundId}` }; // response fields are not documented in the pages read; settlement comes from the refund webhook
  }
}

export function kashierEnvFrom(env: NodeJS.ProcessEnv = process.env): KashierEnv | null {
  const merchantId = env.KASHIER_MERCHANT_ID ?? ''; const paymentApiKey = env.KASHIER_PAYMENT_API_KEY ?? ''; const secretKey = env.KASHIER_SECRET_KEY ?? '';
  if (!merchantId || !paymentApiKey || !secretKey) return null;
  // callback URLs from configuration are trusted only when their origin is registered for this environment (no Test -> Prod callback, no open redirect)
  const bad = untrustedCallbackProblem('KASHIER_WEBHOOK_URL', env.KASHIER_WEBHOOK_URL, env) ?? untrustedCallbackProblem('KASHIER_REDIRECT_URL', env.KASHIER_REDIRECT_URL, env);
  if (bad) throw new Error(`NEEDS_HUMAN: ${bad}`);
  return { merchantId, paymentApiKey, secretKey, webhookUrl: env.KASHIER_WEBHOOK_URL, redirectUrl: env.KASHIER_REDIRECT_URL, webhookAmountUnit: env.KASHIER_WEBHOOK_AMOUNT_UNIT === 'minor' ? 'minor' : 'major' };
}

/** Registered as adapter `kashier` 1.0.0. SANDBOX and LIVE accounts only; credentials resolve from the environment (per-account secret references once WS4's secret store lands). */
registerAdapter({ adapter: 'kashier', version: '1.0.0', description: 'Kashier hosted payment sessions (official docs, FIXTURE_TESTED)', webhookPath: '/api/v1/pay/webhooks/<providerId>' }, (account: ProviderAccount) => {
  if (account.environment === 'SIMULATED') throw new Error('Kashier has no SIMULATED mode: use the synthetic provider');
  const e = kashierEnvFrom(); if (!e) throw new Error('NEEDS_HUMAN: Kashier credentials are not configured (KASHIER_MERCHANT_ID, KASHIER_PAYMENT_API_KEY, KASHIER_SECRET_KEY as secret references)');
  return new KashierPspAdapter('kiorly_pay' as PspName, e, account.environment);
});
