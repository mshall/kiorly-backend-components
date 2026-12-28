import type { PaymentIntent, Refund } from '@kiorly/prisma-client';
import { intentStateOf } from './orchestration/product-events';

/**
 * AH-C2 P12-16 PR-2 (N-5): the pure presenter behind the patient-facing payment view. One implementation is shared by
 * PatientPayService.present (the in-process path) and PayReadsHandle.getPatientPaymentView (the owner read op), so the
 * view a patient sees cannot drift between the two.
 *
 * Shapes are the existing PatientPayment / PatientRefund contract of the patient API; no new field is added. The view
 * carries the contract CheckoutAction (`nextAction`) computed here from the stored payment, never the raw PSP fields.
 */
export type PatientRefund = { id: string; paymentId: string; amountMinor: number; currency: string; status: string; requestedAt: string; settledAt: string | null; failedAt: string | null; subject: { kind: string; id: string | null } };
export type PatientPayment = {
  id: string; orchestrated: boolean; state: string; amount: { amountMinor: number; currency: string }; refundedMinor: number; method: string | null;
  /** The pay-contract CheckoutAction the screen renders. A redirect return is never proof of payment: the screen shows pending until this state changes. */
  nextAction: Record<string, unknown> & { type: string };
  subject: { kind: string; id: string | null };
  refunds: PatientRefund[];
  createdAt: string;
};

/** What a payment is for, without exposing internal ids beyond the patient's own booking or order. */
export function subjectOf(p: Pick<PaymentIntent, 'purpose' | 'bookingId' | 'orderRef' | 'productRef'>): { kind: string; id: string | null } {
  if (p.productRef && p.productRef.includes(':')) { const i = p.productRef.indexOf(':'); return i > 0 ? { kind: p.productRef.slice(0, i), id: p.productRef.slice(i + 1) } : { kind: p.productRef, id: null }; }
  if (p.purpose === 'DEPOSIT') return { kind: 'BOOKING_DEPOSIT', id: p.bookingId };
  if (p.purpose === 'PHARMACY') return { kind: 'PHARMACY_ORDER', id: p.orderRef };
  if (p.purpose === 'LAB') return { kind: 'LAB_BOOKING', id: p.orderRef };
  return { kind: p.purpose, id: p.orderRef ?? p.bookingId };
}

/**
 * Orchestrated by Kiorly Pay: product-API payments (purpose ORCHESTRATED) and marketplace deposits and orders bound to the orchestrator while they keep their purpose
 * (WS2 a13c228f, KX_PAY_MARKETPLACE_ORCHESTRATED): both carry a product and an idempotency key. Their checkout action is the one stored at session creation.
 */
export function isOrchestrated(p: Pick<PaymentIntent, 'product' | 'idempotencyKey'>): boolean {
  return !!p.product && !!p.idempotencyKey;
}

/** Today's (non-orchestrated) payments: a live hosted session is a redirect; everything else is pending (still processing) or nothing to do. */
export function legacyNextAction(p: Pick<PaymentIntent, 'status' | 'checkoutUrl'>): PatientPayment['nextAction'] {
  if (p.status === 'CREATED' && p.checkoutUrl) return { type: 'redirect', url: p.checkoutUrl };
  if (p.status === 'PROCESSING' || p.status === 'UNKNOWN') return { type: 'pending', pollAfterMs: 5000 };
  return { type: 'none' };
}

/** The action the product renders now (contract CheckoutAction): the stored one while the payer has something to do, `pending` while we wait, else none. */
export function nextActionOf(p: Pick<PaymentIntent, 'status' | 'checkoutUrl'> & { nextAction?: unknown; pspRef?: string | null }): PatientPayment['nextAction'] {
  if (p.status === 'CREATED' && p.nextAction) return p.nextAction as PatientPayment['nextAction'];
  if (p.status === 'CREATED' && p.checkoutUrl) return { type: 'redirect', url: p.checkoutUrl };
  if (p.status === 'PROCESSING' || p.status === 'UNKNOWN' || (p.status === 'CREATED' && p.pspRef)) return { type: 'pending', pollAfterMs: 5000 };
  return { type: 'none' };
}

export type PatientPaymentIntentSource = Pick<PaymentIntent,
  'id' | 'status' | 'pspRef' | 'checkoutUrl' | 'product' | 'idempotencyKey' | 'purpose' | 'bookingId' | 'orderRef' | 'productRef' | 'amountMinor' | 'currency' | 'refundedMinor' | 'method' | 'nextAction' | 'createdAt' | 'sub'>;
export type PatientPaymentRefundSource = Pick<Refund, 'id' | 'paymentId' | 'amountMinor' | 'status' | 'createdAt' | 'settledAt' | 'failedAt'>;

/** One refund as the patient view shows it: the payment's currency and the caller's already-derived subject. No reason, PSP reference or evidence field. */
export function toPatientRefund(r: PatientPaymentRefundSource, currency: string, subject: { kind: string; id: string | null }): PatientRefund {
  return {
    id: r.id, paymentId: r.paymentId, amountMinor: r.amountMinor, currency, status: r.status,
    requestedAt: r.createdAt.toISOString(), settledAt: r.settledAt?.toISOString() ?? null, failedAt: r.failedAt?.toISOString() ?? null, subject,
  };
}

/** The patient-safe view of one payment: ids, amounts, state, method family, contract next action, subject and refunds. No PSP or checkout-secret field leaves this function. */
export function toPatientPaymentView(p: PatientPaymentIntentSource & { refunds: PatientPaymentRefundSource[] }): PatientPayment {
  const orchestrated = isOrchestrated(p);
  const subject = subjectOf(p);
  return {
    id: p.id, orchestrated, state: intentStateOf(p), amount: { amountMinor: p.amountMinor, currency: p.currency }, refundedMinor: p.refundedMinor, method: p.method,
    nextAction: orchestrated ? nextActionOf(p) : legacyNextAction(p),
    subject, refunds: p.refunds.map((r) => toPatientRefund(r, p.currency, subject)), createdAt: p.createdAt.toISOString(),
  };
}
