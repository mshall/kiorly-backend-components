import { Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { PayService } from '../pay/pay-public';
import {
  PAY_OWNER_ERROR, PayOwnerPortError, assertPayOwnerCommand,
  type PayOwnerCaptureCommand, type PayOwnerCaptureView, type PayOwnerHoldCommand, type PayOwnerHoldView, type PayOwnerIntentCommand, type PayOwnerIntentQuery, type PayOwnerIntentView, type PayOwnerPayLinkCommand, type PayOwnerPayLinkView, type PayOwnerPaymentTenantQuery, type PayOwnerPaymentTenantView,
  type PayOwnerPayoutRequestCommand, type PayOwnerPayoutView, type PayOwnerPort, type PayOwnerRefundCommand, type PayOwnerRefundView, type PayOwnerReleaseCommand, type PayOwnerReleaseView,
} from '../common/ports/pay-owner-port';

/** The slice of PayService the port uses (a structural type, so the unit suite drives it with a fake and the real service satisfies it). */
export interface PayOwnerPayService {
  createDepositIntent(i: { bookingId: string; sub: string; clinicId: string; amountMinor: number; currency: string; psp?: string; rewardMinor?: number; sponsoredMinor?: number; corporateMinor?: number }): Promise<IntentRow>;
  createOrderIntent(i: { orderRef: string; purpose: 'PHARMACY' | 'LAB' | 'SURGICAL_FEE'; sub: string; partnerId: string; amountMinor: number; currency: string; psp?: string }): Promise<IntentRow>;
  getIntent(id: string): Promise<IntentRow>;
  intentForBooking(bookingId: string): Promise<IntentRow | null>;
  refund(paymentId: string, o: { reason: string; amountMinor?: number; idempotencyKey: string; destination?: 'ORIGINAL' | 'CREDIT'; source?: 'PATIENT_CANCEL' | 'PATIENT_REFUND_REQUEST' }): Promise<RefundRow>;
  refundOrder(paymentId: string, reason: string): Promise<RefundRow | null>;
  refundForBooking(bookingId: string, reason: string, opts?: { destination?: 'ORIGINAL' | 'CREDIT'; source?: 'PATIENT_CANCEL' | 'PATIENT_REFUND_REQUEST' }): Promise<RefundRow | null>;
  releaseForBooking(bookingId: string, kind: 'COMPLETED' | 'FORFEITED'): Promise<unknown>;
  holdForReview(bookingId: string, reason: string): Promise<IntentRow | null>;
  releaseOrder(paymentId: string, o: { feeMinor: number }): Promise<unknown>;
  captureOnConfirmation(bookingId: string): Promise<'OFF' | 'NOTHING_TO_CAPTURE' | 'QUEUED'>;
  runPayouts(input?: { clinicId?: string; now?: Date } | Date): Promise<{ period?: string; payouts: Array<{ payoutRef: string; clinicId: string; amountMinor: number; currency?: string; status?: string }> }>;
  createPayLink(i: { token: string; clinicId: string; amountMinor: number; currency?: string; externalRef?: string; expiresAt?: Date }): Promise<{ token: string; clinicId: string; amountMinor: number; currency: string; status: string; expiresAt: Date }>;
}
export interface IntentRow {
  id: string; bookingId?: string | null; orderRef?: string | null; clinicId: string; sub?: string | null; status: string; amountMinor: number; currency: string; refundedMinor?: number;
  rewardMinor?: number; sponsoredMinor?: number; corporateMinor?: number; purpose?: string | null; psp?: string | null; checkoutUrl?: string | null; releasedAt?: Date | string | null;
}
export interface RefundRow { id: string; paymentId: string; amountMinor: number; status: string; reason?: string | null }

const notFound = () => new PayOwnerPortError(404, PAY_OWNER_ERROR.NOT_FOUND, 'Payment not found');
export const intentView = (p: IntentRow): PayOwnerIntentView => ({
  paymentId: p.id, bookingId: p.bookingId ?? null, orderRef: p.orderRef ?? null, tenantRef: p.clinicId, sub: p.sub ?? null, status: p.status, amountMinor: p.amountMinor, currency: p.currency, refundedMinor: p.refundedMinor ?? 0,
  rewardMinor: p.rewardMinor ?? 0, sponsoredMinor: p.sponsoredMinor ?? 0, corporateMinor: p.corporateMinor ?? 0, purpose: p.purpose ?? null, psp: p.psp ?? null, checkoutUrl: p.checkoutUrl ?? null,
  releasedAt: p.releasedAt ? new Date(p.releasedAt).toISOString() : null,
});
const asPayError = (e: unknown): unknown => {
  const he = e as { getStatus?: () => number; getResponse?: () => unknown };
  if (typeof he?.getStatus !== 'function') return e;
  const status = he.getStatus(); const r = he.getResponse?.() as { code?: string; message?: string } | undefined;
  return status < 500 ? new PayOwnerPortError(status, typeof r?.code === 'string' ? r.code : `HTTP_${status}`, typeof r?.message === 'string' ? r.message : undefined) : e;
};

/**
 * The owner-side implementation: today's in-process behaviour, unchanged, behind the port. It runs on the database that owns the ledger (the default of every service that owns it). The tenant check
 * is the only addition: a payment of another tenant answers exactly like a missing one (404 PAY_OWNER_NOT_FOUND), on every operation that names a payment or a booking.
 */
@Injectable()
export class LocalPayOwnerPort implements PayOwnerPort {
  readonly mode = 'LOCAL' as const;
  private fixed?: PayOwnerPayService;
  constructor(private readonly moduleRef?: ModuleRef) {}
  /** The port over an explicit PayService (tests, or a service that wires it by hand). */
  static over(pay: PayOwnerPayService): LocalPayOwnerPort { const p = new LocalPayOwnerPort(); p.fixed = pay; return p; }
  private get pay(): PayOwnerPayService { return this.fixed ?? (this.moduleRef!.get(PayService, { strict: false }) as unknown as PayOwnerPayService); }

  private async owned(c: { tenantRef: string; paymentId?: string; bookingId?: string }): Promise<IntentRow | null> {
    let p: IntentRow | null = null;
    try { p = c.paymentId ? await this.pay.getIntent(c.paymentId) : await this.pay.intentForBooking(c.bookingId!); } catch (e) { const x = asPayError(e); if (x instanceof PayOwnerPortError && x.status === 404) return null; throw x; }
    return p && p.clinicId === c.tenantRef ? p : null;
  }
  private async run<T>(f: () => Promise<T>): Promise<T> { try { return await f(); } catch (e) { throw asPayError(e); } }

  async createIntent(c: PayOwnerIntentCommand): Promise<PayOwnerIntentView> {
    assertPayOwnerCommand('createIntent', c);
    if (c.kind === 'DEPOSIT') {
      const existing = await this.run(() => this.pay.intentForBooking(c.reference));
      if (existing && existing.clinicId !== c.tenantRef) throw new PayOwnerPortError(409, PAY_OWNER_ERROR.TENANT_CONFLICT, 'The booking already has a payment of another tenant');
      return intentView(await this.run(() => this.pay.createDepositIntent({ bookingId: c.reference, sub: c.sub, clinicId: c.tenantRef, amountMinor: c.amountMinor, currency: c.currency, ...(c.psp ? { psp: c.psp } : {}), ...(c.rewardMinor ? { rewardMinor: c.rewardMinor } : {}), ...(c.sponsoredMinor ? { sponsoredMinor: c.sponsoredMinor } : {}), ...(c.corporateMinor ? { corporateMinor: c.corporateMinor } : {}) })));
    }
    return intentView(await this.run(() => this.pay.createOrderIntent({ orderRef: c.reference, purpose: c.purpose, sub: c.sub, partnerId: c.tenantRef, amountMinor: c.amountMinor, currency: c.currency, ...(c.psp ? { psp: c.psp } : {}) })));
  }

  async refund(c: PayOwnerRefundCommand): Promise<PayOwnerRefundView> {
    assertPayOwnerCommand('refund', c);
    const p = await this.owned(c); if (!p) throw notFound();
    const none = (): PayOwnerRefundView => ({ outcome: 'NOTHING_TO_REFUND', paymentId: p.id, refundId: null, amountMinor: 0, status: null, reason: c.reason });
    let r: RefundRow | null;
    if (c.bookingId) r = await this.run(() => this.pay.refundForBooking(c.bookingId!, c.reason, { ...(c.destination ? { destination: c.destination } : {}), ...(c.source ? { source: c.source } : {}) }));
    else if (c.amountMinor !== undefined || c.destination || c.source) r = await this.run(() => this.pay.refund(p.id, { reason: c.reason, idempotencyKey: c.idempotencyKey, ...(c.amountMinor !== undefined ? { amountMinor: c.amountMinor } : {}), ...(c.destination ? { destination: c.destination } : {}), ...(c.source ? { source: c.source } : {}) }));
    else r = await this.run(() => this.pay.refundOrder(p.id, c.reason));
    return r ? { outcome: 'REFUNDED', paymentId: r.paymentId, refundId: r.id, amountMinor: r.amountMinor, status: r.status, reason: c.reason } : none();
  }

  async release(c: PayOwnerReleaseCommand): Promise<PayOwnerReleaseView> {
    assertPayOwnerCommand('release', c);
    const p = await this.owned(c); if (!p) throw notFound();
    const out = c.bookingId ? await this.run(() => this.pay.releaseForBooking(c.bookingId!, c.kind)) : await this.run(() => this.pay.releaseOrder(p.id, { feeMinor: c.feeMinor ?? 0 }));
    return { outcome: out ? 'RELEASED' : 'NOTHING_TO_RELEASE', paymentId: p.id, kind: c.kind };
  }

  async capture(c: PayOwnerCaptureCommand): Promise<PayOwnerCaptureView> {
    assertPayOwnerCommand('capture', c);
    const p = await this.owned({ tenantRef: c.tenantRef, bookingId: c.bookingId });
    if (!p) return { bookingId: c.bookingId, outcome: 'NOTHING_TO_CAPTURE' }; // nothing of this tenant is held for the booking: the same answer as an uncaptured booking, no information about other tenants
    return { bookingId: c.bookingId, outcome: await this.run(() => this.pay.captureOnConfirmation(c.bookingId)) };
  }

  async hold(c: PayOwnerHoldCommand): Promise<PayOwnerHoldView> {
    assertPayOwnerCommand('hold', c);
    const p = await this.owned({ tenantRef: c.tenantRef, bookingId: c.bookingId });
    if (!p) return { outcome: 'NOTHING_TO_HOLD', intent: null };
    const held = await this.run(() => this.pay.holdForReview(c.bookingId, c.reason));
    return held ? { outcome: 'HELD', intent: intentView(held) } : { outcome: 'NOTHING_TO_HOLD', intent: null };
  }

  /**
   * The payout run of the owner is a sweep of every clinic (idempotent per ISO week and clinic: a deposit joins one payout only, so a later run of the same week answers the payouts it created). The command asks for that run and answers ONLY the payouts of the calling tenant, so no tenant ever
   * sees another tenant's payout. A tenant-scoped run needs `PayService.runPayouts({ clinicId })` (owner lane, listed in the W544 report); until then the sweep itself stays owner-wide.
   */
  async requestPayout(c: PayOwnerPayoutRequestCommand): Promise<PayOwnerPayoutView> {
    assertPayOwnerCommand('requestPayout', c);
    const out = await this.run(() => this.pay.runPayouts({ clinicId: c.tenantRef }));
    const rows = Array.isArray(out?.payouts) ? out.payouts : [];
    return { payouts: rows.filter((r) => r.clinicId === c.tenantRef && (!c.currency || !r.currency || r.currency === c.currency)).map((r) => ({ payoutRef: r.payoutRef, amountMinor: r.amountMinor, currency: r.currency ?? c.currency ?? 'EGP', status: r.status ?? 'REQUESTED' })) };
  }

  async createPayLink(c: PayOwnerPayLinkCommand): Promise<PayOwnerPayLinkView> {
    assertPayOwnerCommand('createPayLink', c);
    const l = await this.run(() => this.pay.createPayLink({ token: c.token, clinicId: c.tenantRef, amountMinor: c.amountMinor, ...(c.currency ? { currency: c.currency } : {}), ...(c.externalRef ? { externalRef: c.externalRef } : {}), ...(c.expiresAt ? { expiresAt: new Date(c.expiresAt) } : {}) }));
    if (l.clinicId !== c.tenantRef) throw notFound(); // a token that exists for another tenant is not revealed
    return { token: l.token, tenantRef: l.clinicId, amountMinor: l.amountMinor, currency: l.currency, status: l.status, expiresAt: new Date(l.expiresAt).toISOString() };
  }

  async getIntent(q: PayOwnerIntentQuery): Promise<PayOwnerIntentView | null> {
    assertPayOwnerCommand('getIntent', q);
    const p = await this.owned(q); return p ? intentView(p) : null;
  }

  /**
   * F4 tenant lookup by payment id alone (owner side, on the ledger database). Validates `product` and `paymentId` before reading; never requires `tenantRef`.
   * Returns ONLY `{ tenantRef, bookingId }` (never amount, status, card or recipient fields). Only a real 404 from `PayService.getIntent` gives null; a found row without a usable `clinicId` and ANY read failure
   * (database down, connection refused, 5xx) fails closed as typed 503 PAY_OWNER_UNAVAILABLE so a caller never mistakes an owner outage for an unknown payment.
   */
  async getPaymentTenant(q: PayOwnerPaymentTenantQuery): Promise<PayOwnerPaymentTenantView | null> {
    assertPayOwnerCommand('getPaymentTenant', q);
    try {
      const p = await this.pay.getIntent(q.paymentId);
      if (!p || typeof p.clinicId !== 'string' || !p.clinicId) throw new PayOwnerPortError(503, PAY_OWNER_ERROR.UNAVAILABLE, 'the Pay owner returned a payment row without a tenant');
      return { tenantRef: p.clinicId, bookingId: p.bookingId ?? null };
    } catch (e) {
      const x = asPayError(e);
      if (x instanceof PayOwnerPortError && x.status === 404) return null;
      throw new PayOwnerPortError(503, PAY_OWNER_ERROR.UNAVAILABLE, 'the Pay owner could not resolve the payment tenant', true);
    }
  }
}
