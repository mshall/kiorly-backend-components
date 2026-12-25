import { ApiError } from '../common/errors';
import { PAY_OWNER_ERROR, PayOwnerPortError, fnv, payOwnerKey, safeKey, type PayOwnerIntentView, type PayOwnerPort } from '../common/ports/pay-owner-port';

/**
 * The route: when a service does NOT own the Pay ledger (REMOTE mode), the money-writing methods of its in-process PayService are replaced, on that one instance, by calls to the PayOwnerPort. Nothing
 * else changes: callers keep calling `payService.createDepositIntent(...)` and receive a PaymentIntent-shaped object, a Refund-shaped object or the same short answers they always got. LOCAL mode
 * never installs it (behaviour unchanged). `uninstall()` restores the originals (rollback without a restart in tests).
 *
 * Every money write of PayService is either ROUTED (below) or DENIED with a typed 503 PAY_OWNER_ROUTE_NOT_AVAILABLE: it is never executed on this database (the database guard of the Provider refuses it as well)
 * and never silently dropped. DENIED methods are owner or operator flows (webhooks, review decisions, settlement imports, hosted fake checkout): they are served by the Pay owner itself.
 */
export interface PayOwnerRouteOptions {
  /** the calling product, part of every command's tenant scope (for example `provider`) */
  product: string;
  /** the owner-side tenant of the money of a booking (the clinic), or null when this service does not know the booking */
  tenantOfBooking(bookingId: string): Promise<string | null | undefined>;
  /** the owner-side tenant of a payment id (the clinic, or `ph:` / `lab:` partner of an order), or null when unknown */
  tenantOfPayment(paymentId: string): Promise<string | null | undefined>;
}
export const ROUTED_METHODS = ['createDepositIntent', 'createOrderIntent', 'refund', 'refundOrder', 'refundForBooking', 'releaseForBooking', 'releaseOrder', 'captureOnConfirmation', 'holdForReview', 'intentForBooking', 'getIntent'] as const;
export const DENIED_METHODS = ['reviewRelease', 'reviewRefund', 'captureAuthorized', 'voidAuthorized', 'retryRefund', 'settleRefund', 'createLinkIntent', 'payLinkCheckout', 'fakeComplete', 'recordDispute', 'importSettlementLines', 'importSettlementFile', 'handlePspWebhook', 'processVerifiedEvent', 'ingestVerifiedEvent', 'refundCreditExpired'] as const;

type Any = Record<string, unknown>;
const toApi = (e: unknown): unknown => (e instanceof PayOwnerPortError ? new ApiError(e.status, e.code, e.message, { ...(e.retrySameKey ? { retrySameKey: true } : {}), ...(e.extra ?? {}) }) : e);
const intentRow = (v: PayOwnerIntentView): Any => ({
  id: v.paymentId, bookingId: v.bookingId, orderRef: v.orderRef, clinicId: v.tenantRef, sub: v.sub, status: v.status, amountMinor: v.amountMinor, currency: v.currency, refundedMinor: v.refundedMinor,
  rewardMinor: v.rewardMinor, sponsoredMinor: v.sponsoredMinor, corporateMinor: v.corporateMinor, purpose: v.purpose, psp: v.psp, checkoutUrl: v.checkoutUrl, releasedAt: v.releasedAt ? new Date(v.releasedAt) : null,
  corporateVoidedMinor: 0, corporatePostedMinor: 0, sponsoredPostedMinor: 0, sponsoredVoidedMinor: 0, rewardPostedMinor: 0,
});
const refundRow = (r: { refundId: string | null; paymentId: string | null; amountMinor: number; status: string | null; reason: string }): Any => ({ id: r.refundId, paymentId: r.paymentId, amountMinor: r.amountMinor, status: r.status, reason: r.reason });
const notFoundTenant = (what: string) => new ApiError(404, PAY_OWNER_ERROR.NOT_FOUND, `${what} is not known to this service`);

export function installPayOwnerRoute(pay: object, port: PayOwnerPort, o: PayOwnerRouteOptions): { routed: string[]; denied: string[]; uninstall(): void } {
  const target = pay as Record<string, unknown>;
  const original = new Map<string, { own: boolean; value: unknown }>();
  const patch = (name: string, fn: (...a: any[]) => Promise<unknown>) => {
    if (typeof target[name] !== 'function') return false;
    original.set(name, { own: Object.prototype.hasOwnProperty.call(target, name), value: target[name] });
    target[name] = async (...a: unknown[]) => { try { return await fn(...a); } catch (e) { throw toApi(e); } };
    return true;
  };
  const env = (tenantRef: string, idempotencyKey: string) => ({ product: o.product, tenantRef, idempotencyKey });
  const bookingTenant = async (bookingId: string) => { const t = await o.tenantOfBooking(bookingId); if (!t) throw notFoundTenant('the booking'); return t; };
  const paymentTenant = async (paymentId: string) => { const t = await o.tenantOfPayment(paymentId); if (!t) throw notFoundTenant('the payment'); return t; };
  const routed: string[] = [];
  const add = (name: string, fn: (...a: any[]) => Promise<unknown>) => { if (patch(name, fn)) routed.push(name); };

  add('createDepositIntent', async (i: { bookingId: string; sub: string; clinicId: string; amountMinor: number; currency: string; psp?: string; rewardMinor?: number; sponsoredMinor?: number; corporateMinor?: number }) =>
    intentRow(await port.createIntent({ ...env(i.clinicId, safeKey(`${payOwnerKey.deposit(i.bookingId)}:${fnv(JSON.stringify([i.amountMinor, i.currency, i.rewardMinor ?? 0, i.sponsoredMinor ?? 0, i.corporateMinor ?? 0]))}`)), kind: 'DEPOSIT', reference: i.bookingId, sub: i.sub, amountMinor: i.amountMinor, currency: i.currency, ...(i.psp ? { psp: i.psp } : {}), ...(i.rewardMinor ? { rewardMinor: i.rewardMinor } : {}), ...(i.sponsoredMinor ? { sponsoredMinor: i.sponsoredMinor } : {}), ...(i.corporateMinor ? { corporateMinor: i.corporateMinor } : {}) })));
  add('createOrderIntent', async (i: { orderRef: string; purpose: 'PHARMACY' | 'LAB' | 'SURGICAL_FEE'; sub: string; partnerId: string; amountMinor: number; currency: string; psp?: string }) => {
    if (i.purpose !== 'PHARMACY' && i.purpose !== 'LAB') throw new ApiError(503, 'PAY_OWNER_ROUTE_NOT_AVAILABLE', 'A surgical fee checkout is opened through the payOrder handle of the Pay owner, not here');
    return intentRow(await port.createIntent({ ...env(i.partnerId, safeKey(`${payOwnerKey.orderIntent(i.purpose, i.orderRef)}:${fnv(JSON.stringify([i.amountMinor, i.currency]))}`)), kind: 'ORDER', reference: i.orderRef, purpose: i.purpose, sub: i.sub, amountMinor: i.amountMinor, currency: i.currency, ...(i.psp ? { psp: i.psp } : {}) }));
  });
  add('refund', async (paymentId: string, r: { reason: string; amountMinor?: number; idempotencyKey: string; destination?: 'ORIGINAL' | 'CREDIT'; source?: 'PATIENT_CANCEL' | 'PATIENT_REFUND_REQUEST' }) => {
    const v = await port.refund({ ...env(await paymentTenant(paymentId), safeKey(r.idempotencyKey)), paymentId, reason: r.reason, amountMinor: r.amountMinor ?? undefined, ...(r.destination ? { destination: r.destination } : {}), ...(r.source ? { source: r.source } : {}) });
    if (v.outcome !== 'REFUNDED') throw new ApiError(409, 'PAY_OWNER_NOTHING_TO_REFUND', 'The Pay owner has nothing to refund for this payment');
    return refundRow(v);
  });
  add('refundOrder', async (paymentId: string, reason: string) => {
    const v = await port.refund({ ...env(await paymentTenant(paymentId), payOwnerKey.refundOrder(paymentId, reason)), paymentId, reason });
    return v.outcome === 'REFUNDED' ? refundRow(v) : null;
  });
  add('refundForBooking', async (bookingId: string, reason: string, opts: { destination?: 'ORIGINAL' | 'CREDIT'; source?: 'PATIENT_CANCEL' | 'PATIENT_REFUND_REQUEST' } = {}) => {
    const v = await port.refund({ ...env(await bookingTenant(bookingId), payOwnerKey.refundBooking(bookingId, reason)), bookingId, reason, ...(opts.destination ? { destination: opts.destination } : {}), ...(opts.source ? { source: opts.source } : {}) });
    return v.outcome === 'REFUNDED' ? refundRow(v) : null;
  });
  add('releaseForBooking', async (bookingId: string, kind: 'COMPLETED' | 'FORFEITED') => {
    const v = await port.release({ ...env(await bookingTenant(bookingId), payOwnerKey.release(bookingId, kind)), bookingId, kind });
    return v.outcome === 'RELEASED' ? kind : null;
  });
  add('releaseOrder', async (paymentId: string, r: { feeMinor: number }) => {
    const v = await port.release({ ...env(await paymentTenant(paymentId), safeKey(`${payOwnerKey.releaseOrder(paymentId)}:${r.feeMinor}`)), paymentId, kind: 'COMPLETED', feeMinor: Math.max(0, r.feeMinor) });
    return v.outcome === 'RELEASED' ? 'RELEASED' : null;
  });
  add('captureOnConfirmation', async (bookingId: string) => (await port.capture({ ...env(await bookingTenant(bookingId), payOwnerKey.capture(bookingId)), bookingId })).outcome);
  add('holdForReview', async (bookingId: string, reason: string) => { const v = await port.hold({ ...env(await bookingTenant(bookingId), payOwnerKey.hold(bookingId, reason)), bookingId, reason }); return v.intent ? intentRow(v.intent) : null; });
  add('intentForBooking', async (bookingId: string) => { const t = await o.tenantOfBooking(bookingId); if (!t) return null; const v = await port.getIntent({ product: o.product, tenantRef: t, bookingId }); return v ? intentRow(v) : null; });
  add('getIntent', async (paymentId: string) => { const t = await o.tenantOfPayment(paymentId); const v = t ? await port.getIntent({ product: o.product, tenantRef: t, paymentId }) : null; if (!v) throw new ApiError(404, 'PAYMENT_NOT_FOUND', 'Payment not found'); return intentRow(v); });

  const denied: string[] = [];
  for (const name of DENIED_METHODS) if (patch(name, async () => { throw new ApiError(503, 'PAY_OWNER_ROUTE_NOT_AVAILABLE', `${name} is served by the Pay owner, not by this service`); })) denied.push(name);
  return { routed, denied, uninstall: () => { for (const [name, o2] of original) { if (o2.own) target[name] = o2.value; else delete target[name]; } original.clear(); } };
}
