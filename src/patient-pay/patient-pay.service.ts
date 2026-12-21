import { Injectable } from '@nestjs/common';
import type { PaymentIntent, Refund } from '@kiorly/prisma-client';
import { badRequest, forbidden, notFound } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import { SERVED_METHOD_FAMILIES } from '@kiorly/pay-contract/client';
import { PayControlPlaneService, PayOrchestratorService } from '../pay/pay-public';

/** The method families the product API serves (pay-contract client; the same list the orchestrator validates). */
export const METHOD_FAMILIES = SERVED_METHOD_FAMILIES;
export type MethodFamily = (typeof SERVED_METHOD_FAMILIES)[number];
const intentStateOf = (p: Pick<PaymentIntent, 'status' | 'pspRef' | 'checkoutUrl'>) => PayOrchestratorService.stateOf(p);

/** The patient-facing side of Kiorly Pay (WS5, mandate sections 11, 21, 24, 32, 33). Flag KX_PAY_ORCHESTRATION (default off): every route answers 403 FEATURE_DISABLED while it is off. */
export const payOrchestrationOn = () => process.env.KX_PAY_ORCHESTRATION === 'true';
export const PAY_FLAG_KEY = 'KX_PAY_ORCHESTRATION';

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
export const isOrchestrated = (p: Pick<PaymentIntent, 'product' | 'idempotencyKey'>) => !!p.product && !!p.idempotencyKey;

/** Today's (non-orchestrated) payments: a live hosted session is a redirect; everything else is pending (still processing) or nothing to do. */
export function legacyNextAction(p: Pick<PaymentIntent, 'status' | 'checkoutUrl'>): PatientPayment['nextAction'] {
  if (p.status === 'CREATED' && p.checkoutUrl) return { type: 'redirect', url: p.checkoutUrl };
  if (p.status === 'PROCESSING' || p.status === 'UNKNOWN') return { type: 'pending', pollAfterMs: 5000 };
  return { type: 'none' };
}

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
    const orchestrated = isOrchestrated(p);
    const subject = subjectOf(p);
    return {
      id: p.id, orchestrated, state: intentStateOf(p), amount: { amountMinor: p.amountMinor, currency: p.currency }, refundedMinor: p.refundedMinor, method: p.method,
      nextAction: (orchestrated ? PayOrchestratorService.nextAction(p as never) : legacyNextAction(p)) as PatientPayment['nextAction'],
      subject, refunds: p.refunds.map((r) => this.refund(r, p, subject)), createdAt: p.createdAt.toISOString(),
    };
  }
  private refund(r: Refund, p: Pick<PaymentIntent, 'currency'>, subject: { kind: string; id: string | null }): PatientRefund {
    return { id: r.id, paymentId: r.paymentId, amountMinor: r.amountMinor, currency: p.currency, status: r.status, requestedAt: r.createdAt.toISOString(), settledAt: r.settledAt?.toISOString() ?? null, failedAt: r.failedAt?.toISOString() ?? null, subject };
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
    return { refunds: rows.map((r: Refund & { payment: Pick<PaymentIntent, "currency" | "purpose" | "bookingId" | "orderRef" | "productRef"> }) => this.refund(r, r.payment, subjectOf(r.payment))) };
  }
}
