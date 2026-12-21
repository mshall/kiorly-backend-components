/**
 * Control Center executive SaaS / billing projections (Workstream B).
 * Pure rules only — no Nest, no I/O. Reuses product plan-overview shapes and Pay ledger facts.
 * Never invents Clinic MRR from price proposals; unavailable KPIs stay unavailable with a reason code.
 *
 * Revenue kinds (do not blend):
 * - contracted_estimated — catalogue price × product-reported org counts (Pharmacy/Lab overview)
 * - recognized — product billing recognition (out of process here; Clinic PA-05 / Subscription SoR)
 * - cash — Pay ledger SAAS:*:SALES credits in the window
 * - estimated — commercial simulate only (not this module)
 */
import { toMinor } from '../common/ids';

/** Kill-switch: default OFF (safe). Explicit true/1/on enables Pharmacy/Lab estimated contracted MRR. */
export const EXEC_BILLING_PROJECTION_ENV = 'CONTROL_CENTER_EXEC_BILLING_PROJECTION_ENABLED';

export function execBillingProjectionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env[EXEC_BILLING_PROJECTION_ENV] ?? 'false').trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'on';
}

export type RevenueKind = 'contracted_estimated' | 'recognized' | 'cash' | 'unavailable';
export type BillingInterval = 'MONTHLY' | 'ANNUAL';

export interface ProductPriceFact {
  edition: string;
  marketCode: string;
  interval: string;
  currency: string;
  amount: string;
  validFrom: string;
  validTo: string | null;
}

export interface ProductOrgCount {
  edition: string;
  marketCode: string;
  count: number;
}

export interface ProductPlansSlice {
  product: 'PHARMACY' | 'LAB';
  available: boolean;
  reason?: string;
  prices: readonly ProductPriceFact[];
  organisations: readonly ProductOrgCount[];
}

export interface ContractedMrrLine {
  product: 'PHARMACY' | 'LAB';
  edition: string;
  market: string;
  orgCount: number;
  interval: BillingInterval;
  currency: string;
  priceMinor: number;
  monthlyMinor: number;
  lineMrrMinor: number;
}

export interface ContractedMrrResult {
  state: 'ok' | 'unavailable';
  provenance: 'estimated' | 'unavailable';
  revenueKind: RevenueKind;
  mrrMinor: number | null;
  arrMinor: number | null;
  currency: string;
  lines: ContractedMrrLine[];
  productsIncluded: Array<'PHARMACY' | 'LAB'>;
  productsUnavailable: Array<{ product: string; reason: string }>;
  note: string;
  limitation: string;
  reasonCode?: string;
}

/** Half-up integer division (same convention as commercial simulate). */
export function moneyMulDiv(a: number, b: number, div: number): number {
  if (div === 0) return 0;
  return Math.floor((a * b) / div + 0.5);
}

/** Parse catalogue major-unit amount ("1299.00") → minor units; invalid → null (never invent). */
export function amountStringToMinor(amount: string): number | null {
  const s = String(amount ?? '').trim();
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0) return null;
  return toMinor(n);
}

export function monthlyEquivalentMinor(priceMinor: number, interval: string): number | null {
  const i = interval.trim().toUpperCase();
  if (i === 'MONTHLY') return priceMinor;
  if (i === 'ANNUAL') return moneyMulDiv(priceMinor, 1, 12);
  return null;
}

function isActiveAt(row: ProductPriceFact, at: Date): boolean {
  const from = Date.parse(row.validFrom);
  if (!Number.isFinite(from) || from > at.getTime()) return false;
  if (!row.validTo) return true;
  const to = Date.parse(row.validTo);
  return Number.isFinite(to) && to > at.getTime();
}

/** Prefer MONTHLY catalogue row; else ANNUAL. One price per edition×market. */
export function pickActivePrice(
  prices: readonly ProductPriceFact[],
  edition: string,
  market: string,
  at: Date,
): { interval: BillingInterval; currency: string; priceMinor: number } | null {
  const active = prices.filter((p) => p.edition === edition && p.marketCode === market && isActiveAt(p, at));
  const monthly = active.find((p) => p.interval.toUpperCase() === 'MONTHLY');
  const annual = active.find((p) => p.interval.toUpperCase() === 'ANNUAL');
  const row = monthly ?? annual;
  if (!row) return null;
  const priceMinor = amountStringToMinor(row.amount);
  if (priceMinor == null) return null;
  const interval = (monthly ? 'MONTHLY' : 'ANNUAL') as BillingInterval;
  return { interval, currency: row.currency || 'EGP', priceMinor };
}

/**
 * Estimated contracted MRR = Σ (orgCount × monthlyEquivalent(active catalogue price)) for Pharmacy/Lab
 * slices that are available. Clinic is never fabricated here.
 */
export function projectContractedMrrFromProductSlices(
  slices: readonly ProductPlansSlice[],
  market: string,
  at: Date = new Date(),
): ContractedMrrResult {
  const lines: ContractedMrrLine[] = [];
  const productsIncluded: Array<'PHARMACY' | 'LAB'> = [];
  const productsUnavailable: Array<{ product: string; reason: string }> = [];
  let currency = 'EGP';

  for (const slice of slices) {
    if (!slice.available) {
      productsUnavailable.push({ product: slice.product, reason: slice.reason ?? 'PRODUCT_UNAVAILABLE' });
      continue;
    }
    let used = false;
    for (const org of slice.organisations) {
      if (org.marketCode !== market) continue;
      const count = Math.max(0, Math.floor(Number(org.count) || 0));
      if (count === 0) continue;
      const price = pickActivePrice(slice.prices, org.edition, org.marketCode, at);
      if (!price) {
        productsUnavailable.push({
          product: `${slice.product}:${org.edition}`,
          reason: 'NO_ACTIVE_PRICE',
        });
        continue;
      }
      const monthly = monthlyEquivalentMinor(price.priceMinor, price.interval);
      if (monthly == null) continue;
      currency = price.currency || currency;
      lines.push({
        product: slice.product,
        edition: org.edition,
        market: org.marketCode,
        orgCount: count,
        interval: price.interval,
        currency: price.currency,
        priceMinor: price.priceMinor,
        monthlyMinor: monthly,
        lineMrrMinor: monthly * count,
      });
      used = true;
    }
    if (used) productsIncluded.push(slice.product);
    else if (!productsUnavailable.some((p) => p.product === slice.product || p.product.startsWith(`${slice.product}:`))) {
      productsUnavailable.push({ product: slice.product, reason: 'NO_ORGS_IN_MARKET' });
    }
  }

  // Clinic is always out of process for authoritative recognized MRR.
  productsUnavailable.push({
    product: 'CLINIC',
    reason: 'CLINIC_BILLING_SOR_OUT_OF_PROCESS',
  });

  if (!lines.length) {
    return {
      state: 'unavailable',
      provenance: 'unavailable',
      revenueKind: 'unavailable',
      mrrMinor: null,
      arrMinor: null,
      currency,
      lines: [],
      productsIncluded: [],
      productsUnavailable,
      note: 'No Pharmacy/Lab contracted MRR lines for this market',
      limitation: 'Clinic Subscription / PA-05 remains the Clinic SoR; price proposals are not a billing projection',
      reasonCode: 'NO_CONTRACTED_MRR_LINES',
    };
  }

  const mrrMinor = lines.reduce((s, l) => s + l.lineMrrMinor, 0);
  return {
    state: 'ok',
    provenance: 'estimated',
    revenueKind: 'contracted_estimated',
    mrrMinor,
    arrMinor: mrrMinor * 12,
    currency,
    lines,
    productsIncluded: [...new Set(productsIncluded)],
    productsUnavailable,
    note: 'Estimated contracted MRR = Σ(product org counts × active catalogue monthly-equivalent price)',
    limitation:
      'Not recognized revenue and not cash. Excludes seat overage, add-ons, trials, discounts, credits, and Clinic tenants. Pharmacy/Lab overview counts are product-owned; status (paid vs trial) is not in the overview.',
  };
}

export interface UnavailableKpiSpec {
  key: string;
  reasonCode: string;
  note: string;
  limitation: string;
  unit?: 'count' | 'percent' | 'minor';
  currency?: string;
}

/** KPIs that stay unavailable until a product billing read API exposes them. */
export function unavailableSubscriptionMovementKpis(): UnavailableKpiSpec[] {
  return [
    {
      key: 'subscription.activePaidCount',
      reasonCode: 'NO_STATUS_BREAKDOWN_IN_PLANS_OVERVIEW',
      note: 'Active paid subscription count needs product billing status',
      limitation: 'Pharmacy/Lab overview returns org counts by edition only; Clinic Subscription.status is out of process (PA-05)',
      unit: 'count',
    },
    {
      key: 'subscription.trialCount',
      reasonCode: 'NO_STATUS_BREAKDOWN_IN_PLANS_OVERVIEW',
      note: 'Trial subscription count needs product billing status',
      limitation: 'No trial flag on ProductPlansOverview.organisations',
      unit: 'count',
    },
    {
      key: 'subscription.expansionMrrMinor',
      reasonCode: 'NO_SUBSCRIPTION_COHORT_SNAPSHOTS',
      note: 'Expansion MRR needs period-over-period subscription snapshots',
      limitation: 'Marketplace has no subscription warehouse or cohort ledger',
      unit: 'minor',
      currency: 'EGP',
    },
    {
      key: 'subscription.contractionMrrMinor',
      reasonCode: 'NO_SUBSCRIPTION_COHORT_SNAPSHOTS',
      note: 'Contraction MRR needs period-over-period subscription snapshots',
      limitation: 'Marketplace has no subscription warehouse or cohort ledger',
      unit: 'minor',
      currency: 'EGP',
    },
    {
      key: 'subscription.churnedMrrMinor',
      reasonCode: 'NO_SUBSCRIPTION_COHORT_SNAPSHOTS',
      note: 'Churned MRR needs cancelled subscription value in the window',
      limitation: 'Cancellation events live in product billing SoRs',
      unit: 'minor',
      currency: 'EGP',
    },
    {
      key: 'subscription.nrrPct',
      reasonCode: 'NO_SUBSCRIPTION_COHORT_SNAPSHOTS',
      note: 'NRR needs beginning MRR + expansion − contraction − churn',
      limitation: 'Not defensible without cohort snapshots',
      unit: 'percent',
    },
    {
      key: 'subscription.grrPct',
      reasonCode: 'NO_SUBSCRIPTION_COHORT_SNAPSHOTS',
      note: 'GRR needs beginning MRR − contraction − churn',
      limitation: 'Not defensible without cohort snapshots',
      unit: 'percent',
    },
  ];
}

export interface ExecDrilldownHook {
  key: string;
  href: string;
  labelEn: string;
  labelAr: string;
  product: 'marketplace' | 'business' | 'shared';
}

export function executiveDrilldownHooks(): ExecDrilldownHook[] {
  return [
    { key: 'plans', href: '/kiorly-plans', labelEn: 'Plans catalogue', labelAr: 'كتالوج الخطط', product: 'business' },
    { key: 'commissions', href: '/commissions', labelEn: 'Commissions', labelAr: 'العمولات', product: 'marketplace' },
    { key: 'fees', href: '/fees', labelEn: 'Fee statements', labelAr: 'كشوف الرسوم', product: 'business' },
    { key: 'reconciliation', href: '/reconciliation', labelEn: 'Reconciliation', labelAr: 'المطابقة', product: 'shared' },
    { key: 'payOps', href: '/pay-ops', labelEn: 'Pay ops', labelAr: 'عمليات الدفع', product: 'shared' },
    // OPS-03: renewals / retention outcomes → executive unavailable churn/expansion/trial hooks
    { key: 'renewals', href: '/control-center/renewals', labelEn: 'Renewals & retention', labelAr: 'التجديد والاحتفاظ', product: 'business' },
  ];
}

/** CSV formula-injection guard (same pattern as leads / finance-documents). */
export function execCsvCell(v: unknown): string {
  let s = v === null || v === undefined ? '' : Array.isArray(v) ? v.join('; ') : v instanceof Date ? v.toISOString() : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function executiveMetricsToCsv(
  metrics: ReadonlyArray<{
    key: string;
    product: string;
    state: string;
    provenance: string;
    value: number | null;
    unit?: string;
    currency?: string;
    note?: string;
    limitation?: string;
    revenueKind?: string;
  }>,
): string {
  const headers = ['key', 'product', 'state', 'provenance', 'revenueKind', 'value', 'unit', 'currency', 'note', 'limitation'];
  const rows = metrics.map((m) => [
    m.key, m.product, m.state, m.provenance, m.revenueKind ?? '',
    m.value == null ? '' : m.value, m.unit ?? '', m.currency ?? '', m.note ?? '', m.limitation ?? '',
  ]);
  return `\uFEFF${[headers, ...rows].map((r) => r.map(execCsvCell).join(',')).join('\r\n')}\r\n`;
}
