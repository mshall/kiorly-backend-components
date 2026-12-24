import { Inject, Injectable, OnModuleInit, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { PrismaService } from '../prisma/prisma.service';
import { SVC } from '../common/ports/service-handles';
import { badRequest, conflict } from '../common/errors';
import { PayService } from './pay.service';
import { PayOrchestratorService } from './orchestration/pay-orchestrator.service';
import * as ledger from './ledger';
import { postLedgerTx, reverseLedgerTx } from './pay-ledger';

/** Credit-normal account of the canonical Kiorly Pay ledger for surgical service fees received through a payment rail. Not a second ledger. */
export const SURGICAL_FEE_ACCOUNT = 'SURGICAL_SERVICE_FEES';
/** Business objects other than fees whose payment links may be issued through this handle (AH-C1 PR-3): an explicit allow-list, so the handle is never a general payment API. */
export const PORT_LINK_SUBJECT_TYPES: readonly string[] = ['PASSPORT_INSTALLMENT'];

/** The link as the Pay owner answers it (no token or PSP data beyond the url the payer opens). */
export interface PayLinkIssued { id: string; url: string | null; qr?: unknown; expiresAt: string; status: string; amount: { amountMinor: number; currency: string }; subject: { type: string; id: string }; intentId: string | null; paymentId: string | null; payer?: { sub: string; state: 'BOUND' } | null; replayed?: boolean }
type Captured = { paymentId: string; orderRef: string; amountMinor: number };

/**
 * DEFECT-24, the Pay owner's side of SVC.payOrder (and the sender of SVC.raFeeCapture). Revenue-assurance fee payments are created, read, posted and reversed by the service that owns Pay (the provider),
 * so fake-checkout, intents, webhooks, receipts and refunds of a fee payment reach the same owner as every other payment. The marketplace keeps the fee state (RaFee) and is told about the capture.
 * Only SURGICAL_FEE order intents can be opened here: this is not a general payment API. Every command is keyed by the business object (see SERVICE_HANDLE_EXPOSURE.payOrder), so a retry replays.
 */
@Injectable()
export class PayOrderHandle implements OnModuleInit {
  constructor(
    private readonly moduleRef: ModuleRef,
    private readonly prisma: PrismaService,
    @Optional() @Inject(SVC.raFeeCapture) private readonly raFee?: { onCaptured(p: Captured): Promise<{ applied: boolean }> },
  ) {}

  private get pay(): PayService { return this.moduleRef.get(PayService, { strict: false }); }
  private get orch(): PayOrchestratorService { return this.moduleRef.get(PayOrchestratorService, { strict: false }); }

  onModuleInit() {
    // The capture arrives here (webhook or fake checkout) in the Pay owner's process. The fee state is the marketplace's: report the capture, and post the fee legs only when the marketplace applied the money
    // (a fee that was waived or reversed meanwhile keeps the money held for finance to refund). A failure rejects, so the durable pay.order_captured row is retried; both steps replay safely.
    this.pay.onOrderCaptured('SURGICAL_FEE', async (p) => {
      if (!this.raFee) throw new Error('pay.order_captured SURGICAL_FEE: the marketplace fee handle is not bound (the row is retried, the capture is never dropped)');
      const r = await this.raFee.onCaptured({ paymentId: p.paymentId, orderRef: p.orderRef, amountMinor: p.amountMinor }); // only the fields of the contract cross the wire (the outbox payload also carries the purpose)
      if (r?.applied) await this.postFeeReceived({ feeId: p.orderRef, paymentId: p.paymentId, amountMinor: p.amountMinor });
    });
  }

  /** Opens (or returns the open) checkout of one fee. Idempotent per fee and purpose in PayService. */
  async createOrderIntent(i: { orderRef: string; sub: string; partnerId: string; amountMinor: number; currency: string; psp?: string }) {
    if (!i?.orderRef || !i.partnerId?.startsWith('ra:')) throw badRequest('PAY_ORDER_NOT_FEE', 'Only a revenue-assurance fee checkout can be opened here');
    const p = await this.pay.createOrderIntent({ orderRef: i.orderRef, purpose: 'SURGICAL_FEE', sub: i.sub, partnerId: i.partnerId, amountMinor: i.amountMinor, currency: i.currency, ...(i.psp ? { psp: i.psp } : {}) });
    return this.view(p);
  }

  /**
   * AH-C1 PR-3: the payment link of an allowed business object (an instalment) is created BY THE OWNER, so the payment and its payer exist in one place (never created on the caller and claimed afterwards).
   * Idempotent per (product, tenant, key); the key carries a hash of the payer; `payer` binds the payment in the same insert; `exclusive` refuses while another payer holds an open payment for the subject.
   */
  async createPaymentLink(i: { product: string; tenantRef: string; merchantId?: string; subject: { type: string; id: string }; amountMinor: number; currency: string; method?: 'card' | 'wallet'; ttlSec?: number; idempotencyKey: string; payer?: { sub: string }; exclusive?: boolean }): Promise<PayLinkIssued> {
    if (!i?.subject || !PORT_LINK_SUBJECT_TYPES.includes(i.subject.type)) throw badRequest('PAY_ORDER_SUBJECT_NOT_ALLOWED', 'This payment link subject type cannot be issued through the owner port');
    if (!i.idempotencyKey || !i.product || !i.tenantRef) throw badRequest('PAY_ORDER_LINK_BAD_INPUT', 'product, tenantRef and idempotencyKey are required');
    return (await this.orch.createPaymentLink(i)) as PayLinkIssued;
  }
  async getPaymentLink(i: { id: string; product: string; tenantRef: string }): Promise<Omit<PayLinkIssued, 'url' | 'qr'>> { return (await this.orch.linkView(i.id, { tenantRef: i.tenantRef, product: i.product })) as Omit<PayLinkIssued, 'url' | 'qr'>; }
  async cancelPaymentLink(i: { id: string; product: string; tenantRef: string }): Promise<Omit<PayLinkIssued, 'url' | 'qr'>> { return (await this.orch.cancelPaymentLink(i.id, { tenantRef: i.tenantRef, product: i.product })) as Omit<PayLinkIssued, 'url' | 'qr'>; }

  /** db-free read for the marketplace: null when the payment does not exist here. */
  async getIntent(paymentId: string) {
    const p = await this.prisma.paymentIntent.findUnique({ where: { id: paymentId } });
    return p ? this.view(p) : null;
  }

  /** Moves the captured fee money from held to fee revenue, exactly once per (fee, payment). The payment must be a captured SURGICAL_FEE payment of this fee for this amount. */
  async postFeeReceived(i: { feeId: string; paymentId: string; amountMinor: number }) {
    const key = `ra-fee:${i.feeId}:${i.paymentId}`;
    return this.prisma.$transaction(async (tx) => {
      const p = await tx.paymentIntent.findUnique({ where: { id: i.paymentId } });
      if (!p || p.status !== 'CAPTURED' || p.purpose !== 'SURGICAL_FEE' || p.orderRef !== i.feeId) throw conflict('RA_PAYMENT_NOT_FOR_FEE', 'No captured payment for this fee');
      if (p.amountMinor !== i.amountMinor) throw conflict('RA_PAYMENT_MISMATCH', 'Payment amount differs');
      // the capture already booked PSP receivable -> held; collecting only moves held funds to fee revenue
      const posted = await postLedgerTx(tx, { key, kind: 'SURGICAL_FEE_RECEIVED', paymentId: p.id, currency: p.currency, postings: [{ account: ledger.bookFor(p.operatingModel, p.clinicId, p.merchantId).held, debit: i.amountMinor, credit: 0 }, { account: SURGICAL_FEE_ACCOUNT, debit: 0, credit: i.amountMinor }] });
      return { ledgerKey: key, posted };
    });
  }

  /** A fee reversed after collection reverses its ledger legs (a new reversal entry; the original stays). Replays return posted:false. */
  async reverseFeeLedger(i: { ledgerKey: string; reason?: string }) {
    if (!i?.ledgerKey?.startsWith('ra-fee:')) throw badRequest('PAY_ORDER_NOT_FEE', 'Only a revenue-assurance fee posting can be reversed here');
    const reversed = await this.prisma.$transaction((tx) => reverseLedgerTx(tx, i.ledgerKey, i.reason ?? 'surgical fee reversed'));
    return { reversed };
  }

  private view(p: { id: string; status: string; amountMinor: number; currency: string; purpose: string | null; orderRef: string | null; sub: string | null; refundedMinor: number; checkoutUrl: string | null }) {
    return { id: p.id, status: p.status, amountMinor: p.amountMinor, currency: p.currency, purpose: p.purpose, orderRef: p.orderRef, sub: p.sub, refundedMinor: p.refundedMinor, checkoutUrl: p.checkoutUrl };
  }
}
