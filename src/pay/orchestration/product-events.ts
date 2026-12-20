/**
 * Product-facing payment events (WS2 product callbacks; contract events PaymentIntentStatusChanged and PaymentRefundStatusChanged of @kiorly/contracts 1.46+, by WS1).
 * Pure shaping: ids, states, integer minor amounts, the merchant reference and the product's own subject reference. Never a patient, card or clinical value.
 */
export type IntentState = 'REQUIRES_METHOD' | 'REQUIRES_ACTION' | 'PROCESSING' | 'AUTHORIZED' | 'SUCCEEDED' | 'PARTIALLY_REFUNDED' | 'REFUNDED' | 'CANCELED' | 'FAILED' | 'UNKNOWN';
export function intentStateOf(p: { status: string; checkoutUrl?: string | null; pspRef?: string | null }): IntentState {
  switch (p.status) {
    // a provider session we hold no URL for (an unknown outcome resolved by inquiry): the payer cannot act, the provider's webhook decides
    case 'CREATED': return p.checkoutUrl ? 'REQUIRES_ACTION' : p.pspRef ? 'PROCESSING' : 'REQUIRES_METHOD';
    case 'PROCESSING': return 'PROCESSING';
    case 'AUTHORIZED': return 'AUTHORIZED';
    case 'CAPTURED': return 'SUCCEEDED';
    case 'PARTIALLY_REFUNDED': return 'PARTIALLY_REFUNDED';
    case 'REFUNDED': return 'REFUNDED';
    case 'VOIDED': return 'CANCELED';
    case 'UNKNOWN': return 'UNKNOWN';
    default: return 'FAILED';
  }
}
/** Product key (control-plane product registry) -> the contract's merchantRef.product code. A product without a code gets no event (never an invalid one). */
export const CONTRACT_PRODUCT: Record<string, string> = { 'kiorly-clinic': 'CLINIC', 'kiorly-pharmacy': 'PHARMACY', 'kiorly-lab': 'LAB', 'kiorly-radiology': 'RADIOLOGY', 'kiorly-dental': 'DENTAL', 'kiorly-nurse': 'NURSE', kiorex: 'KIOREX' };
const METHOD_FAMILIES = ['card', 'wallet', 'cash_reference', 'bank_transfer', 'qr', 'pos', 'link', 'instalments', 'bnpl', 'offline_cash', 'corporate'];

type Intent = { id: string; status: string; checkoutUrl: string | null; captureMode: string | null; amountMinor: number; refundedMinor: number; currency: string; method: string | null; product: string | null; clinicId: string; merchantId: string | null; productRef: string | null; capturedAt: Date | null };
function subjectOf(productRef: string | null) { const i = (productRef ?? '').indexOf(':'); return i > 0 ? { type: productRef!.slice(0, i), id: productRef!.slice(i + 1) } : null; }

export function intentEventData(p: Intent, o: { previous?: IntentState; sequence: number; failureClass?: string; at?: Date }) {
  const product = p.product ? CONTRACT_PRODUCT[p.product] : undefined; const subject = subjectOf(p.productRef);
  if (!product || !subject) return null;
  const status = intentStateOf(p);
  return {
    intentId: p.id, status, ...(o.previous && o.previous !== status ? { previousStatus: o.previous } : {}), captureMode: p.captureMode === 'MANUAL' ? 'MANUAL' : 'AUTO',
    capturedMinor: p.capturedAt ? p.amountMinor : 0, refundedMinor: p.refundedMinor, ...(p.method && METHOD_FAMILIES.includes(p.method) ? { methodFamily: p.method } : {}), ...(o.failureClass ? { failureClass: o.failureClass } : {}),
    merchantRef: { product, orgId: p.clinicId, ...(p.merchantId ? { merchantId: p.merchantId } : {}) }, subject, amountMinor: p.amountMinor, currency: p.currency, sequence: o.sequence, occurredAt: (o.at ?? new Date()).toISOString(),
  };
}
export function refundEventData(p: Intent, r: { id: string; amountMinor: number; status: string; reason?: string }, o: { sequence: number; at?: Date }) {
  const product = p.product ? CONTRACT_PRODUCT[p.product] : undefined; const subject = subjectOf(p.productRef);
  if (!product || !subject) return null;
  const status = r.status === 'SETTLED' ? 'SUCCEEDED' : r.status === 'FAILED' ? 'FAILED' : 'REQUESTED';
  return { refundId: r.id, intentId: p.id, status, merchantRef: { product, orgId: p.clinicId, ...(p.merchantId ? { merchantId: p.merchantId } : {}) }, subject, amountMinor: r.amountMinor, currency: p.currency, sequence: o.sequence, occurredAt: (o.at ?? new Date()).toISOString() };
}
