import { Injectable } from '@nestjs/common';
import { badRequest, conflict, notFound } from '../common/errors';
import { PayControlPlaneService } from '../pay/pay-public';
import { PrismaService } from '../prisma/prisma.service';
import { commissionInvoicePdf, commissionInvoicesCsv, invoiceIssuerFor, MAX_EXPORT_ROWS, paymentReceiptPdf, type InvoiceExportRow, RECEIPT_STATUSES, type CommissionInvoiceData, type DocLang, type PaymentReceiptData } from './finance-documents';

export type InvoiceExportFilter = { from?: string; to?: string; orgRef?: string; market?: string };
export type DocActor = { kind: 'PATIENT' | 'OPS' | 'PARTNER'; id: string };

/**
 * G22: reads existing records and renders them as bilingual documents. Read-only over data that already exists, so no feature flag
 * (FlagsService: "never used for reads of existing data"); every download is written to the audit log. No tax line until finance
 * configures one on the market's platform legal entity (WS2 control plane `countryProfiles[].platformLegalEntityId`); otherwise the invoice says "not configured"
 * and is issued as plain "Kiorly". The control plane serves its last-known-good version; if even that fails the download fails rather than print a wrong issuer.
 */
@Injectable()
export class FinanceDocumentsService {
  constructor(private readonly prisma: PrismaService, private readonly controlPlane: PayControlPlaneService) {}

  /** The patient's own receipt. Another patient's payment, or one that was never paid, is 404 / 409 (no existence leak across patients). */
  async paymentReceipt(paymentId: string, patientSub: string, lang?: DocLang): Promise<{ filename: string; pdf: Buffer }> {
    const p = await this.prisma.paymentIntent.findUnique({ where: { id: paymentId } });
    if (!p || !p.sub || p.sub !== patientSub) throw notFound('PAYMENT_NOT_FOUND', 'Payment not found');
    if (!(RECEIPT_STATUSES as readonly string[]).includes(p.status)) throw conflict('RECEIPT_NOT_AVAILABLE', 'A receipt exists only for a paid payment', { status: p.status });
    const data: PaymentReceiptData = {
      paymentId: p.id, status: p.status, purpose: p.purpose, currency: p.currency,
      cardMinor: p.amountMinor, creditMinor: p.rewardMinor, sponsoredMinor: p.sponsoredMinor, corporateMinor: p.corporateMinor, refundedMinor: p.refundedMinor,
      paidAt: p.capturedAt, issuedAt: new Date(), bookingRef: p.bookingId, orderRef: p.orderRef, cardBrand: p.cardBrand, cardLast4: p.cardLast4,
    };
    const pdf = paymentReceiptPdf(data, lang);
    await this.audit({ kind: 'PATIENT', id: patientSub }, 'finance.document.receipt', 'PaymentIntent', p.id, { lang: lang ?? 'en+ar' });
    return { filename: `kiorly-receipt-${p.id}.pdf`, pdf };
  }

  /** Commission invoice of one run. `orgRef` set = a partner reading its own organisation's invoice (another organisation's run is 404). */
  async commissionInvoice(runId: string, actor: DocActor, opts: { orgRef?: string; lang?: DocLang } = {}): Promise<{ filename: string; pdf: Buffer }> {
    const run = await this.prisma.commissionRun.findUnique({ where: { id: runId } });
    if (!run || (opts.orgRef !== undefined && run.orgRef !== opts.orgRef)) throw notFound('COMMISSION_RUN_NOT_FOUND', 'Commission run not found');
    if (!run.invoiceNo || run.invoicedMinor <= 0) throw conflict('INVOICE_NOT_ISSUED', 'No invoice was issued for this run', { status: run.status });
    const [claims, issue] = await Promise.all([
      this.prisma.commissionClaim.findMany({ where: { runId: run.id }, orderBy: [{ attendedAt: 'asc' }, { id: 'asc' }], select: { appointmentId: true, attendedAt: true, confirmedAt: true, amountMinor: true } }),
      this.prisma.commissionAttempt.findFirst({ where: { runId: run.id, kind: 'INVOICE', status: 'SUCCEEDED' }, orderBy: { createdAt: 'asc' }, select: { executedAt: true, createdAt: true } }),
    ]);
    const issuedAt = issue?.executedAt ?? issue?.createdAt ?? null;
    const { issuer, tax } = await this.issuerAt(run.market, issuedAt);
    const data: CommissionInvoiceData = {
      invoiceNo: run.invoiceNo, runId: run.id, orgRef: run.orgRef, periodKey: run.periodKey, currency: run.currency,
      issuedAt, dueAt: run.invoiceDueAt,
      claimsCount: run.claimsCount, claimsMinor: run.claimsMinor, collectedMinor: run.collectedMinor, deductedMinor: run.deductedMinor, invoicedMinor: run.invoicedMinor, paidMinor: run.paidMinor,
      lines: claims.map((c) => ({ date: c.attendedAt ?? c.confirmedAt, reference: c.appointmentId, amountMinor: c.amountMinor })),
      tax,
      issuer,
    };
    const pdf = commissionInvoicePdf(data, opts.lang);
    await this.audit(actor, 'finance.document.commission_invoice', 'CommissionRun', run.id, { invoiceNo: run.invoiceNo, org: run.orgRef, lang: opts.lang ?? 'en+ar', issuer: issuer.legalEntityId ?? 'DEFAULT', taxBps: tax?.rateBps ?? null });
    return { filename: `kiorly-commission-invoice-${run.invoiceNo}.pdf`, pdf };
  }

  /**
   * Accountant export: one row per issued commission invoice (period closed between `from` and `to`, YYYY-MM-DD, inclusive), with the issuer,
   * its tax registration and the VAT line as configured when the invoice was issued. `orgRef` set = a partner's own organisation only. Audited.
   */
  async commissionInvoicesCsv(actor: DocActor, f: InvoiceExportFilter): Promise<{ filename: string; csv: string; rows: number }> {
    const day = /^\d{4}-\d{2}-\d{2}$/;
    if ((f.from && !day.test(f.from)) || (f.to && !day.test(f.to))) throw badRequest('INVALID_PERIOD', 'from and to must be YYYY-MM-DD');
    const runs = await this.prisma.commissionRun.findMany({
      where: { invoiceNo: { not: null }, invoicedMinor: { gt: 0 }, ...(f.orgRef ? { orgRef: f.orgRef } : {}), ...(f.market ? { market: f.market.toUpperCase() } : {}), ...(f.from || f.to ? { periodKey: { ...(f.from ? { gte: f.from } : {}), ...(f.to ? { lte: f.to } : {}) } } : {}) },
      orderBy: [{ periodKey: 'asc' }, { invoiceNo: 'asc' }], take: MAX_EXPORT_ROWS,
    });
    const issues = runs.length ? await this.prisma.commissionAttempt.findMany({ where: { runId: { in: runs.map((r) => r.id) }, kind: 'INVOICE', status: 'SUCCEEDED' }, orderBy: { createdAt: 'asc' }, select: { runId: true, executedAt: true, createdAt: true } }) : [];
    const firstIssue = new Map<string, Date>();
    for (const a of issues) if (!firstIssue.has(a.runId)) firstIssue.set(a.runId, a.executedAt ?? a.createdAt);
    const rows: InvoiceExportRow[] = [];
    for (const r of runs) {
      const issuedAt = firstIssue.get(r.id) ?? null;
      const { issuer, tax } = await this.issuerAt(r.market, issuedAt);
      rows.push({ invoiceNo: r.invoiceNo!, issuedAt, dueAt: r.invoiceDueAt, orgRef: r.orgRef, market: r.market, periodKey: r.periodKey, currency: r.currency, invoicedMinor: r.invoicedMinor, paidMinor: r.paidMinor, tax, issuer, runId: r.id });
    }
    await this.audit(actor, 'finance.document.invoice_export', 'CommissionRun', f.orgRef ?? 'ALL', { from: f.from ?? null, to: f.to ?? null, market: f.market ?? null, rows: rows.length });
    return { filename: `kiorly-commission-invoices-${f.orgRef ?? 'all'}-${f.from ?? 'start'}-${f.to ?? 'now'}.csv`, csv: commissionInvoicesCsv(rows), rows: rows.length };
  }

  /** Issuer and VAT line as configured at `at` (the invoice's issue time), so a reprint or an export never picks up a later rate change; now when unknown. */
  private async issuerAt(market: string, at: Date | null) {
    const { doc } = await this.controlPlane.inForce(at ?? undefined);
    return invoiceIssuerFor(doc, market);
  }

  private async audit(actor: DocActor, action: string, resource: string, resourceId: string, metadata: Record<string, unknown>) {
    await this.prisma.auditLog.create({ data: { actor: `${actor.kind.toLowerCase()}:${actor.id}`, action, resource, resourceId, metadata: metadata as object } });
  }
}
