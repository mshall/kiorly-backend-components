import { Injectable } from '@nestjs/common';
import type { PaymentIntent, Refund } from '@kiorly/prisma-client';
import { badRequest, forbidden, notFound } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import { SERVED_METHOD_FAMILIES } from '@kiorly/pay-contract/client';
import { PayControlPlaneService, PayOrchestratorService, subjectOf, isOrchestrated, legacyNextAction, toPatientPaymentView, toPatientRefund, type PatientPayment, type PatientRefund } from '../pay/pay-public';

// AH-C2 P12-16 PR-2: the presenter helpers are pure and live in pay/patient-payment-view so the owner read op N-5 (PayReadsHandle.getPatientPaymentView) and this in-process view share one implementation. Re-exported here under their old names for existing importers.
export { subjectOf, isOrchestrated, legacyNextAction };
export type { PatientPayment, PatientRefund };

/** The method families the product API serves (pay-contract client; the same list the orchestrator validates). */
export const METHOD_FAMILIES = SERVED_METHOD_FAMILIES;
export type MethodFamily = (typeof SERVED_METHOD_FAMILIES)[number];

/** The patient-facing side of Kiorly Pay (WS5, mandate sections 11, 21, 24, 32, 33). Flag KX_PAY_ORCHESTRATION (default off): every route answers 403 FEATURE_DISABLED while it is off. */
export const payOrchestrationOn = () => process.env.KX_PAY_ORCHESTRATION === 'true';
export const PAY_FLAG_KEY = 'KX_PAY_ORCHESTRATION';

@Injectable()
export class PatientPayService {
  constructor(private readonly prisma: PrismaService, private readonly orch: PayOrchestratorService, private readonly cp: PayControlPlaneService) {}

  on() { if (!payOrchestrationOn()) throw forbidden('FEATURE_DISABLED', 'Kiorly Pay orchestration is not enabled', { key: PAY_FLAG_KEY }); }

  /** Own payment only: another person's payment (or an unknown id) is the same 404, never a hint that it exists. */
  private async own(sub: string, id: string) {
    const p = await this.prisma.paymentIntent.findUnique({ where: { id }, include: { refunds: { orderBy: { createdAt: 'asc' } } } });
    if (!p || !p.sub || p.sub !== sub) throw notFound('PAYMENT_NOT_FOUND', 'Payment not found');
    return p;
  }

  present(p: PaymentIntent & { refunds: Refund[] }): PatientPayment {
    return toPatientPaymentView(p);
  }

  async view(sub: string, id: string) { this.on(); return this.present(await this.own(sub, id)); }

  /**
   * Method families this payment can use right now (capability registry: every eligibility layer holds for its merchant, country, currency, amount and environment).
   * No provider names: only `brandingRequired` where a scheme demands its mark. A payment that no longer needs a method gets an empty list.
   */
  async methods(sub: string, id: string, country?: string) {
    this.on();
    const p = await this.own(sub, id);
    if (!isOrchestrated(p) || p.status !== 'CREATED' || p.pspRef || !p.product) return { methods: [] as { method: MethodFamily; brandingRequired: string[] }[] };
    const { doc } = await this.cp.inForce();
    const m = p.merchantId ? doc.merchants.find((x) => x.id === p.merchantId) : doc.merchants.find((x) => x.tenantRef === p.clinicId && x.product === p.product);
    if (!m || m.status !== 'ACTIVE' || m.tenantRef !== p.clinicId || m.product !== p.product) return { methods: [] };
    const env = process.env.KX_PAY_ENVIRONMENT === 'LIVE' || process.env.KX_PAY_ENVIRONMENT === 'SANDBOX' ? process.env.KX_PAY_ENVIRONMENT : 'SIMULATED';
    const cc = country && /^[A-Z]{2}$/.test(country) ? country : m.country;
    const methods = await this.cp.methods({ product: p.product, tenantRef: p.clinicId, merchantId: m.id, country: cc, currency: p.currency, amountMinor: p.amountMinor, environment: env as never, bucketKey: p.id }, new Set(m.accounts.filter((a) => a.status === 'ACTIVE').map((a) => a.providerAccountId)));
    return { methods };
  }

  /** Pay with the chosen method family. Safe to repeat: the orchestrator answers a payment that already has a live session or an in-flight attempt as it is. */
  async confirm(sub: string, id: string, b: { method: string; channel?: 'web' | 'ios' | 'android' }) {
    this.on();
    if (!(METHOD_FAMILIES as readonly string[]).includes(b.method)) throw badRequest('INVALID_METHOD', 'Unknown payment method');
    const p = await this.own(sub, id);
    if (!isOrchestrated(p) || !p.product) throw badRequest('NOT_ORCHESTRATED', 'This payment is paid on its own checkout page');
    const { methods } = await this.methods(sub, id);
    if (!methods.some((m) => m.method === b.method) && p.status === 'CREATED' && !p.pspRef) throw badRequest('METHOD_NOT_AVAILABLE', 'This method is not available for this payment');
    await this.orch.confirm(id, { method: b.method as MethodFamily, channel: b.channel ?? 'web', tenantRef: p.clinicId, product: p.product });
    return this.present(await this.own(sub, id));
  }

  // ───────────── saved methods (G4): the patient's own, never a PAN or a provider token ─────────────
  async savedMethods(sub: string) {
    this.on();
    const rows = await this.prisma.paymentMethodToken.findMany({ where: { ownerKind: 'PATIENT', ownerRef: sub, status: { in: ['ACTIVE', 'SUSPENDED', 'EXPIRED'] } }, orderBy: { createdAt: 'desc' }, select: { id: true, methodFamily: true, brand: true, last4: true, expMonth: true, expYear: true, mitAllowed: true, status: true, createdAt: true } });
    return { savedMethods: rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() })) };
  }
  async revokeSavedMethod(sub: string, id: string) {
    this.on();
    const t = await this.prisma.paymentMethodToken.findUnique({ where: { id }, select: { ownerKind: true, ownerRef: true } });
    if (!t || t.ownerKind !== 'PATIENT' || t.ownerRef !== sub) throw notFound('SAVED_METHOD_NOT_FOUND', 'Unknown saved method');
    return this.orch.revokeMyToken(sub, id); // WS2: the patient's own token (Passport subject)
  }

  // ───────────── refunds (mandate section 33): status of the patient's own refunds ─────────────
  async refunds(sub: string) {
    this.on();
    const rows = await this.prisma.refund.findMany({ where: { payment: { sub } }, orderBy: { createdAt: 'desc' }, take: 100, include: { payment: { select: { currency: true, purpose: true, bookingId: true, orderRef: true, productRef: true } } } });
    return { refunds: rows.map((r: Refund & { payment: Pick<PaymentIntent, "currency" | "purpose" | "bookingId" | "orderRef" | "productRef"> }) => toPatientRefund(r, r.payment.currency, subjectOf(r.payment))) };
  }
}
