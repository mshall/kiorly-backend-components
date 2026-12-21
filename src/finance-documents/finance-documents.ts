// G22 (Kiorly Pay WS3): Arabic and English financial documents on the Kiorly side, built on the shared bilingual PDF builder
// (embedded Noto Naskh Arabic, OFL, apps/api/assets/fonts). Pure functions: data in, PDF sections out; the service reads the records.
//
// Scope (founder decision ADR-011 / FD-02): these are Kiorly's own payment records and fee documents for the business's accountant.
// They carry a VAT line only when finance has configured one; nothing here is sent anywhere.
import { buildBilingualPdf, type PdfRow, type PdfSection } from '../commissions/commissions-public';
import type { PayControlPlaneDoc } from '../pay/pay-control-plane-public';
import { minorExponent } from '../policy/policy-public';

export type DocLang = 'en' | 'ar';

/** Integer minor units to a fixed-point string with the currency's ISO 4217 exponent (EGP 2, KWD 3, JPY 0). No floating point. */
export function formatMinor(minor: number, currency: string): string {
  if (!Number.isSafeInteger(minor)) throw new Error(`amount must be an integer number of minor units, got ${minor}`);
  const exp = minorExponent(currency);
  const sign = minor < 0 ? '-' : '';
  const abs = Math.abs(minor);
  if (exp === 0) return `${sign}${abs}`;
  const base = 10 ** exp;
  return `${sign}${Math.floor(abs / base)}.${String(abs % base).padStart(exp, '0')}`;
}
const money = (minor: number, currency: string) => `${formatMinor(minor, currency)} ${currency}`;
const day = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : '-');

/** A tax line a finance user configured (basis points: 1400 = 14%). `null` = not configured: the document says so and adds no tax. */
export type ConfiguredTax = { rateBps: number; labelEn: string; labelAr: string } | null;
/** Who issues a Kiorly document: the platform legal entity of the market (WS2 control plane), or the bare brand when none is configured. */
export type DocIssuer = { nameEn: string; nameAr: string; legalEntityId?: string; registrationNo?: string | null };
export const DEFAULT_ISSUER: DocIssuer = { nameEn: 'Kiorly', nameAr: 'كيورلي' };

/**
 * Issuer and tax line of a commission invoice for a market, from the control-plane document in force:
 * countryProfiles[country].platformLegalEntityId -> legalEntities. No profile, no entity, or no configured tax = no tax line.
 */
export function invoiceIssuerFor(doc: Pick<PayControlPlaneDoc, 'countryProfiles' | 'legalEntities'> | null | undefined, market: string): { issuer: DocIssuer; tax: ConfiguredTax } {
  const cc = (market ?? '').toUpperCase();
  const cp = doc?.countryProfiles?.find((c) => c.country.toUpperCase() === cc);
  const le = cp?.platformLegalEntityId ? doc?.legalEntities?.find((l) => l.id === cp.platformLegalEntityId) : undefined;
  if (!le || le.country.toUpperCase() !== cc) return { issuer: DEFAULT_ISSUER, tax: null };
  const t = le.commissionInvoiceTax;
  const tax: ConfiguredTax = t && Number.isInteger(t.rateBps) && t.rateBps >= 0 && t.rateBps <= 10_000 && t.labelEn && t.labelAr ? { rateBps: t.rateBps, labelEn: t.labelEn, labelAr: t.labelAr } : null;
  return { issuer: { nameEn: le.name, nameAr: le.nameAr?.trim() || le.name, legalEntityId: le.id, registrationNo: le.taxRegistrationRef ?? null }, tax };
}

/** 1400 bps -> "14%", 1250 -> "12.5%" (exact, no floating point). */
export function percentOfBps(bps: number): string {
  const whole = Math.floor(bps / 100);
  const frac = String(bps % 100).padStart(2, '0').replace(/0+$/, '');
  return `${whole}${frac ? `.${frac}` : ''}%`;
}

/** Tax on a net amount, rounded half-up to the minor unit (deterministic, integer arithmetic only). */
export function taxOf(netMinor: number, rateBps: number): number {
  if (!Number.isSafeInteger(netMinor) || !Number.isInteger(rateBps) || rateBps < 0 || rateBps > 10_000) throw new Error('invalid tax input');
  const sign = netMinor < 0 ? -1 : 1;
  return sign * Math.floor((Math.abs(netMinor) * rateBps + 5_000) / 10_000);
}

// ─────────────────────────── patient payment receipt ───────────────────────────

export type PaymentReceiptData = {
  paymentId: string;
  status: string; // CAPTURED | PARTIALLY_REFUNDED | REFUNDED
  purpose: string; // DEPOSIT | PHARMACY | LAB
  currency: string;
  cardMinor: number;
  creditMinor: number;
  sponsoredMinor: number;
  corporateMinor: number;
  refundedMinor: number;
  paidAt: Date | null;
  issuedAt: Date;
  bookingRef?: string | null;
  orderRef?: string | null;
  providerName?: string | null;
  cardBrand?: string | null;
  cardLast4?: string | null;
};

export const RECEIPT_STATUSES = ['CAPTURED', 'PARTIALLY_REFUNDED', 'REFUNDED'] as const;

const R = {
  en: {
    title: 'Payment receipt', no: 'Receipt number', date: 'Payment date', issued: 'Issued', status: 'Status', purpose: 'For', provider: 'Provider', booking: 'Booking reference', order: 'Order reference',
    gross: 'Total before benefits', sponsored: 'Provider discount', corporate: 'Employer benefit', credit: 'Paid with Kiorly credit', card: 'Paid by card', method: 'Card', refunded: 'Refunded', net: 'Net paid',
    purposes: { DEPOSIT: 'Booking deposit', PHARMACY: 'Pharmacy order', LAB: 'Lab order' } as Record<string, string>,
    statuses: { CAPTURED: 'Paid', PARTIALLY_REFUNDED: 'Partly refunded', REFUNDED: 'Refunded' } as Record<string, string>,
    note: 'Payment record issued by Kiorly. The provider issues its own invoice for the service.',
  },
  ar: {
    title: 'إيصال دفع', no: 'رقم الإيصال', date: 'تاريخ الدفع', issued: 'تاريخ الإصدار', status: 'الحالة', purpose: 'مقابل', provider: 'مقدّم الخدمة', booking: 'مرجع الحجز', order: 'مرجع الطلب',
    gross: 'الإجمالي قبل المزايا', sponsored: 'خصم مقدّم الخدمة', corporate: 'ميزة جهة العمل', credit: 'مدفوع من رصيد كيورلي', card: 'مدفوع بالبطاقة', method: 'البطاقة', refunded: 'مسترد', net: 'صافي المدفوع',
    purposes: { DEPOSIT: 'عربون حجز', PHARMACY: 'طلب صيدلية', LAB: 'طلب معمل' } as Record<string, string>,
    statuses: { CAPTURED: 'مدفوع', PARTIALLY_REFUNDED: 'مسترد جزئياً', REFUNDED: 'مسترد' } as Record<string, string>,
    note: 'سجل دفع صادر من كيورلي. يصدر مقدّم الخدمة فاتورته الخاصة عن الخدمة.',
  },
} as const;

/** Totals of a receipt: gross = card + credit + sponsored + corporate; net paid by the patient = card + credit - refunded (never below zero). */
export function receiptTotals(d: PaymentReceiptData) {
  for (const v of [d.cardMinor, d.creditMinor, d.sponsoredMinor, d.corporateMinor, d.refundedMinor]) if (!Number.isSafeInteger(v) || v < 0) throw new Error('receipt amounts must be non-negative integers');
  const grossMinor = d.cardMinor + d.creditMinor + d.sponsoredMinor + d.corporateMinor;
  const paidMinor = d.cardMinor + d.creditMinor;
  return { grossMinor, paidMinor, netPaidMinor: Math.max(0, paidMinor - d.refundedMinor) };
}

export function paymentReceiptSection(d: PaymentReceiptData, lang: DocLang): PdfSection {
  const L = R[lang];
  const t = receiptTotals(d);
  const c = d.currency;
  const rows: PdfRow[] = [
    { kind: 'text', text: lang === 'ar' ? 'كيورلي' : 'Kiorly', size: 10, bold: true },
    { kind: 'text', text: L.title, size: 16, bold: true },
    { kind: 'pair', label: L.no, value: d.paymentId },
    { kind: 'pair', label: L.date, value: day(d.paidAt) },
    { kind: 'pair', label: L.issued, value: day(d.issuedAt) },
    { kind: 'pair', label: L.status, value: L.statuses[d.status] ?? d.status },
    { kind: 'pair', label: L.purpose, value: L.purposes[d.purpose] ?? d.purpose },
  ];
  if (d.providerName) rows.push({ kind: 'pair', label: L.provider, value: d.providerName });
  if (d.bookingRef) rows.push({ kind: 'pair', label: L.booking, value: d.bookingRef });
  if (d.orderRef) rows.push({ kind: 'pair', label: L.order, value: d.orderRef });
  rows.push({ kind: 'rule' }, { kind: 'pair', label: L.gross, value: money(t.grossMinor, c) });
  if (d.sponsoredMinor) rows.push({ kind: 'pair', label: L.sponsored, value: money(-d.sponsoredMinor, c) });
  if (d.corporateMinor) rows.push({ kind: 'pair', label: L.corporate, value: money(-d.corporateMinor, c) });
  if (d.creditMinor) rows.push({ kind: 'pair', label: L.credit, value: money(d.creditMinor, c) });
  rows.push({ kind: 'pair', label: L.card, value: money(d.cardMinor, c) });
  if (d.cardLast4) rows.push({ kind: 'pair', label: L.method, value: `${d.cardBrand ?? ''} **** ${d.cardLast4}`.trim() });
  if (d.refundedMinor) rows.push({ kind: 'pair', label: L.refunded, value: money(-d.refundedMinor, c) });
  rows.push({ kind: 'rule' }, { kind: 'pair', label: L.net, value: money(t.netPaidMinor, c), bold: true }, { kind: 'gap' }, { kind: 'text', text: L.note, size: 8 });
  return { direction: lang === 'ar' ? 'rtl' : 'ltr', rows };
}

// ─────────────────────────── commission invoice (Kiorly fee invoice to a provider organisation) ───────────────────────────

export type CommissionInvoiceLine = { date: Date | null; reference: string; amountMinor: number };
export type CommissionInvoiceData = {
  invoiceNo: string;
  runId: string;
  orgRef: string;
  orgName?: string | null;
  periodKey: string;
  currency: string;
  issuedAt: Date | null;
  dueAt: Date | null;
  claimsCount: number;
  claimsMinor: number;
  collectedMinor: number;
  deductedMinor: number;
  invoicedMinor: number;
  paidMinor: number;
  lines: CommissionInvoiceLine[];
  tax: ConfiguredTax;
  issuer: DocIssuer;
};

const C = {
  en: {
    title: 'Commission invoice', no: 'Invoice number', issued: 'Issue date', due: 'Due date', to: 'Billed to', org: 'Organisation reference', period: 'Period closed on', from: 'Issued by',
    lines: 'Commission lines', date: 'Date', ref: 'Reference', amount: 'Amount', more: 'more lines in the CSV export',
    claims: 'Commissions in the period', collected: 'Already charged', deducted: 'Kept from payouts', invoiced: 'Invoiced amount', tax: 'Tax', taxNone: 'Not configured', taxReg: 'Tax registration', total: 'Total due', paid: 'Paid', open: 'Open balance',
    note: 'Kiorly fee invoice for the commissions listed. Questions about a line can be raised within the dispute period shown in your commission statement.',
  },
  ar: {
    title: 'فاتورة عمولة', no: 'رقم الفاتورة', issued: 'تاريخ الإصدار', due: 'تاريخ الاستحقاق', to: 'إلى', org: 'مرجع الجهة', period: 'الفترة المغلقة في', from: 'صادرة من',
    lines: 'بنود العمولة', date: 'التاريخ', ref: 'المرجع', amount: 'المبلغ', more: 'بنود أخرى في ملف التصدير',
    claims: 'عمولات الفترة', collected: 'محصّل سابقاً', deducted: 'مخصوم من التحويلات', invoiced: 'المبلغ المفوتر', tax: 'الضريبة', taxNone: 'غير مُعدّة', taxReg: 'رقم التسجيل الضريبي', total: 'الإجمالي المستحق', paid: 'مدفوع', open: 'الرصيد المفتوح',
    note: 'فاتورة رسوم كيورلي عن العمولات المذكورة. يمكن الاستفسار عن أي بند خلال فترة الاعتراض الموضحة في كشف العمولات.',
  },
} as const;

export const MAX_INVOICE_LINES = 150;

/** Invoice totals: tax applies to the invoiced amount only when configured; open = total due - paid (never below zero). */
export function commissionInvoiceTotals(d: CommissionInvoiceData) {
  for (const v of [d.claimsMinor, d.collectedMinor, d.deductedMinor, d.invoicedMinor, d.paidMinor]) if (!Number.isSafeInteger(v) || v < 0) throw new Error('invoice amounts must be non-negative integers');
  const taxMinor = d.tax ? taxOf(d.invoicedMinor, d.tax.rateBps) : 0;
  const totalMinor = d.invoicedMinor + taxMinor;
  return { taxMinor, totalMinor, openMinor: Math.max(0, totalMinor - d.paidMinor) };
}

export function commissionInvoiceSection(d: CommissionInvoiceData, lang: DocLang): PdfSection {
  const L = C[lang];
  const t = commissionInvoiceTotals(d);
  const c = d.currency;
  const w = [3, 5, 3];
  const rows: PdfRow[] = [
    { kind: 'text', text: lang === 'ar' ? d.issuer.nameAr : d.issuer.nameEn, size: 10, bold: true },
    { kind: 'text', text: L.title, size: 16, bold: true },
    { kind: 'pair', label: L.no, value: d.invoiceNo },
    { kind: 'pair', label: L.issued, value: day(d.issuedAt) },
    { kind: 'pair', label: L.due, value: day(d.dueAt) },
    { kind: 'pair', label: L.to, value: d.orgName ?? d.orgRef },
    { kind: 'pair', label: L.org, value: d.orgRef },
    { kind: 'pair', label: L.period, value: d.periodKey },
  ];
  if (d.issuer.registrationNo) rows.push({ kind: 'pair', label: L.taxReg, value: d.issuer.registrationNo });
  rows.push({ kind: 'rule' }, { kind: 'text', text: `${L.lines} (${d.claimsCount})`, size: 11, bold: true }, { kind: 'columns', cells: [L.date, L.ref, L.amount], widths: w, size: 9, bold: true });
  for (const l of d.lines.slice(0, MAX_INVOICE_LINES)) rows.push({ kind: 'columns', cells: [day(l.date), l.reference, money(l.amountMinor, c)], widths: w, size: 9 });
  if (d.lines.length > MAX_INVOICE_LINES) rows.push({ kind: 'text', text: `+${d.lines.length - MAX_INVOICE_LINES} ${L.more}`, size: 8 });
  rows.push(
    { kind: 'rule' },
    { kind: 'pair', label: L.claims, value: money(d.claimsMinor, c) },
    { kind: 'pair', label: L.collected, value: money(-d.collectedMinor, c) },
    { kind: 'pair', label: L.deducted, value: money(-d.deductedMinor, c) },
    { kind: 'pair', label: L.invoiced, value: money(d.invoicedMinor, c) },
    d.tax ? { kind: 'pair', label: `${lang === 'ar' ? d.tax.labelAr : d.tax.labelEn} (${percentOfBps(d.tax.rateBps)})`, value: money(t.taxMinor, c) } : { kind: 'pair', label: L.tax, value: L.taxNone },
    { kind: 'pair', label: L.total, value: money(t.totalMinor, c), bold: true },
    { kind: 'pair', label: L.paid, value: money(-d.paidMinor, c) },
    { kind: 'pair', label: L.open, value: money(t.openMinor, c), bold: true },
    { kind: 'gap' },
    { kind: 'text', text: L.note, size: 8 },
  );
  return { direction: lang === 'ar' ? 'rtl' : 'ltr', rows };
}

/** Both languages in one file (English page(s), then Arabic right-to-left), or one language when asked. */
export function renderBilingual<T>(data: T, section: (d: T, lang: DocLang) => PdfSection, lang?: DocLang): Buffer {
  const langs: DocLang[] = lang ? [lang] : ['en', 'ar'];
  return buildBilingualPdf(langs.map((l) => section(data, l)));
}
export const paymentReceiptPdf = (d: PaymentReceiptData, lang?: DocLang) => renderBilingual(d, paymentReceiptSection, lang);
export const commissionInvoicePdf = (d: CommissionInvoiceData, lang?: DocLang) => renderBilingual(d, commissionInvoiceSection, lang);

// ─────────────────────────── accountant export (CSV) ───────────────────────────

export const MAX_EXPORT_ROWS = 20_000;
export type InvoiceExportRow = {
  invoiceNo: string; issuedAt: Date | null; dueAt: Date | null; orgRef: string; market: string; periodKey: string; currency: string;
  invoicedMinor: number; paidMinor: number; tax: ConfiguredTax; issuer: DocIssuer; runId: string;
};
export const INVOICE_EXPORT_HEADER = [
  'invoice_no', 'issue_date', 'due_date', 'organisation_ref', 'market', 'period_closed_on', 'currency', 'net_amount', 'vat_label', 'vat_rate_percent', 'vat_amount', 'total',
  'paid', 'open', 'issuer_legal_entity_id', 'issuer_name', 'issuer_name_ar', 'issuer_tax_registration', 'run_id',
] as const;

/** One CSV cell: quoted, quotes doubled; text that a spreadsheet would run as a formula (=, +, -, @, tab, CR) is prefixed with an apostrophe. Numbers pass as they are. */
export function csvCell(v: string | number | null | undefined): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return String(v);
  const t = /^[=+\-@\t\r]/.test(v) && !/^-?\d+(\.\d+)?$/.test(v) ? `'${v}` : v;
  return `"${t.replace(/"/g, '""')}"`;
}

/** Accountant CSV (UTF-8 with BOM so spreadsheet tools open Arabic names correctly). Amounts in major units with the currency's exponent; VAT as configured when issued. */
export function commissionInvoicesCsv(rows: InvoiceExportRow[]): string {
  const lines = [INVOICE_EXPORT_HEADER.join(',')];
  for (const r of rows) {
    const t = commissionInvoiceTotals({ claimsMinor: 0, collectedMinor: 0, deductedMinor: 0, invoicedMinor: r.invoicedMinor, paidMinor: r.paidMinor, tax: r.tax } as CommissionInvoiceData);
    const m = (minor: number) => formatMinor(minor, r.currency);
    lines.push([
      csvCell(r.invoiceNo), csvCell(day(r.issuedAt)), csvCell(day(r.dueAt)), csvCell(r.orgRef), csvCell(r.market), csvCell(r.periodKey), csvCell(r.currency),
      m(r.invoicedMinor), csvCell(r.tax?.labelEn ?? ''), r.tax ? percentOfBps(r.tax.rateBps).replace('%', '') : '', m(t.taxMinor), m(t.totalMinor),
      m(r.paidMinor), m(t.openMinor), csvCell(r.issuer.legalEntityId ?? ''), csvCell(r.issuer.nameEn), csvCell(r.issuer.nameAr), csvCell(r.issuer.registrationNo ?? ''), csvCell(r.runId),
    ].join(','));
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}
