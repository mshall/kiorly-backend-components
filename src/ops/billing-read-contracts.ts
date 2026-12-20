/**
 * FIN-01 — authoritative cross-vertical Business SaaS billing **read contracts**.
 *
 * Pure types + projection rules (no Nest, no I/O, no second ledger).
 * Each Business product owns its billing SoT; Marketplace only projects via approved
 * partner APIs / events / overviews. Org-count × catalogue price is NEVER labelled
 * as authoritative contracted MRR (see revenueKind / authority).
 *
 * Revenue kinds (do not blend — preserved from Workstream B / PR #206):
 * - contracted_estimated — catalogue × product-reported org counts (overview only)
 * - contracted_authoritative — product subscription contractual recurring amount
 * - recognized — product recognition (Clinic PA-05 Subscription×PlanPrice)
 * - cash — Pay ledger SAAS:*:SALES
 * - unavailable — missing SoR / missing approved read API
 */

import { assembleAuthoritativeBilling, type AuthoritativeBillingAssembly, type PartnerBillingResult } from './partner-read-contracts';

export type BillingVertical =
  | 'CLINIC'
  | 'NURSING'
  | 'PHARMACY'
  | 'LAB'
  | 'DENTAL'
  | 'RADIOLOGY';

export type BillingProductFamily = 'business';

export type BillingRevenueKind =
  | 'contracted_estimated'
  | 'contracted_authoritative'
  | 'recognized'
  | 'cash'
  | 'unavailable';

export type BillingAuthority =
  | 'authoritative'
  | 'estimated'
  | 'measured'
  | 'unavailable';

export type BillingSourceFreshness =
  | 'request_time'
  | 'cached_stale_ok'
  | 'eventual'
  | 'unknown'
  | 'unavailable';

export type BillingInterval = 'MONTHLY' | 'ANNUAL' | 'UNKNOWN';

export type BillingSubscriptionStatus =
  | 'ACTIVE'
  | 'TRIALING'
  | 'PAST_DUE'
  | 'GRACE'
  | 'READ_ONLY'
  | 'CANCELLED'
  | 'SUSPENDED'
  | 'UNKNOWN'
  | 'UNAVAILABLE';

/** Discovery outcome for a vertical's billing SoT as seen from Marketplace. */
export type BillingSorAvailability =
  /** Product DB models exist and own renewals; Marketplace has an approved per-sub read. */
  | 'SOT_READABLE'
  /** Product owns SoT; Marketplace lacks signed billing-projection read (catalogue/overview only or Cognito-only). */
  | 'SOT_EXISTS_OUT_OF_PROCESS'
  /** Product overview yields org×price estimates only — not contractual per-subscription amounts. */
  | 'ESTIMATED_AGGREGATE_ONLY'
  /** No SaaS subscription / PlanPrice SoT discovered in the product (or not an approved Business product yet). */
  | 'SOT_NOT_DISCOVERED'
  /** Cash / ledger facts owned inside Marketplace Pay — not a vertical subscription SoT. */
  | 'MARKETPLACE_LEDGER';

export interface BillingVerticalSource {
  vertical: BillingVertical;
  productFamily: BillingProductFamily;
  /** Human product name for docs / UI. */
  product: string;
  sorAvailability: BillingSorAvailability;
  /** Owning repo / engine (never Marketplace for Business SaaS subscriptions). */
  owningRepo: string;
  /** Concrete SoT artefacts when known. */
  sorArtefacts: readonly string[];
  /** Approved Marketplace ingress today. */
  approvedIngress: readonly string[];
  reasonCode: string;
  limitation: string;
  /** Can Marketplace emit per-org BillingSubscriptionProjection rows today? */
  perOrgProjection: 'available' | 'unavailable';
  /** Can Marketplace emit estimated contracted aggregate (org×catalogue)? */
  estimatedAggregate: 'available' | 'unavailable';
  /** Can Marketplace emit recognized MRR for this vertical today? */
  recognizedMrr: 'available' | 'unavailable';
}

/**
 * Discovered FIN-01 vertical registry (evidence-labelled from product schemas + partner doors).
 * Do not invent zeros: callers must treat unavailable fields as null + reasonCode.
 */
export const BILLING_VERTICAL_SOURCES: readonly BillingVerticalSource[] = [
  {
    vertical: 'CLINIC',
    productFamily: 'business',
    product: 'Kiorly Clinic',
    sorAvailability: 'SOT_READABLE',
    owningRepo: 'mshall/kiorly-clinic',
    sorArtefacts: ['Subscription', 'PlanPrice', 'KiorlyInvoice', 'PlatformGrowthService (PA-05) recognized MRR'],
    approvedIngress: [
      'Signed GET /marketplace/v1/billing-subscriptions (MarketplaceAuthGuard + MARKET_ADMIN scope; KX_CLINIC_BILLING_*)',
    ],
    reasonCode: 'CLINIC_PARTNER_READ_UNAVAILABLE',
    limitation:
      'Clinic Subscription × PlanPrice is the SoT. Marketplace reads it through the signed partner door; when the door is unconfigured or unreachable the vertical stays UNAVAILABLE (never 0).',
    perOrgProjection: 'available',
    estimatedAggregate: 'unavailable',
    recognizedMrr: 'available',
  },
  {
    vertical: 'NURSING',
    productFamily: 'business',
    product: 'Kiorly Nurse (Clinic edition)',
    sorAvailability: 'SOT_READABLE',
    owningRepo: 'mshall/kiorly-clinic (Organization.edition = NURSE; NURSE_* Plan rows)',
    sorArtefacts: ['Same Clinic Subscription + PlanPrice SoT', 'Plan keys NURSE_LITE / NURSE_PRO / NURSE_AGENCY'],
    approvedIngress: ['Clinic signed billing-subscriptions door (rows with vertical = NURSING)'],
    reasonCode: 'NURSING_PARTNER_READ_UNAVAILABLE',
    limitation:
      'Nurse is an edition of Clinic (ADR-031); its rows arrive on the Clinic door with vertical = NURSING. Unavailable when the Clinic door is.',
    perOrgProjection: 'available',
    estimatedAggregate: 'unavailable',
    recognizedMrr: 'available',
  },
  {
    vertical: 'PHARMACY',
    productFamily: 'business',
    product: 'Kiorly Pharmacy',
    sorAvailability: 'SOT_READABLE',
    owningRepo: 'mshall/kiorly-pharmacy',
    sorArtefacts: ['OrgSubscription', 'PlanPrice', 'SubscriptionInvoice', 'SubscriptionEvent'],
    approvedIngress: [
      'Signed GET /marketplace/v1/billing-subscriptions (PlatformAdminHmacGuard; KX_PHARMACY_BILLING_*)',
      'ProductPlansClient overview (estimated only, kill-switched)',
    ],
    reasonCode: 'PHARMACY_PARTNER_READ_UNAVAILABLE',
    limitation:
      'OrgSubscription × active PlanPrice via the signed door is authoritative. The plans overview (org count × catalogue) remains ESTIMATED only and is never merged into authoritative MRR.',
    perOrgProjection: 'available',
    estimatedAggregate: 'available',
    recognizedMrr: 'available',
  },
  {
    vertical: 'LAB',
    productFamily: 'business',
    product: 'Kiorly Lab',
    sorAvailability: 'SOT_READABLE',
    owningRepo: 'mshall/kiorly-lab',
    sorArtefacts: ['OrgSubscription', 'PlanPrice', 'SubscriptionInvoice', 'SubscriptionEvent'],
    approvedIngress: [
      'Signed GET /marketplace/v1/billing-subscriptions (PlatformAdminHmacGuard; KX_LAB_BILLING_*)',
      'ProductPlansClient overview (estimated only, kill-switched)',
    ],
    reasonCode: 'LAB_PARTNER_READ_UNAVAILABLE',
    limitation: 'Same as Pharmacy: signed per-org rows are authoritative; overview estimates stay labelled estimated.',
    perOrgProjection: 'available',
    estimatedAggregate: 'available',
    recognizedMrr: 'available',
  },
  {
    vertical: 'DENTAL',
    productFamily: 'business',
    product: 'Kiorly Dental',
    sorAvailability: 'SOT_READABLE',
    owningRepo: 'mshall/kiorly-dental',
    sorArtefacts: ['OrgSubscription', 'PlanPrice', 'SubscriptionInvoice', 'SubscriptionEvent'],
    approvedIngress: [
      'Signed GET /marketplace/v1/billing-subscriptions (PlatformAdminHmacGuard; KX_DENTAL_BILLING_*)',
      'Commerce Kernel subscription × plan_prices (FINAL-GAP-12 / Dental #31–#32)',
    ],
    reasonCode: 'DENTAL_PARTNER_READ_UNAVAILABLE',
    limitation:
      'OrgSubscription × active PlanPrice via the signed door is authoritative. Empty SoR / NO_ACTIVE_PRICE is empty subscriptions (not DENTAL_SAAS_BILLING_SOR_NOT_BUILT). Patient-side treatment billing is not Business SaaS revenue.',
    perOrgProjection: 'available',
    estimatedAggregate: 'unavailable',
    recognizedMrr: 'available',
  },
  {
    vertical: 'RADIOLOGY',
    productFamily: 'business',
    product: 'Kiorly Radiology',
    sorAvailability: 'SOT_READABLE',
    owningRepo: 'mshall/kiorly-radiology',
    sorArtefacts: ['org_subscriptions (commerce-kernel SUB-01, migration 039)', 'plan_prices', 'subscription_invoices'],
    approvedIngress: [
      'Signed GET /marketplace/v1/billing-subscriptions (KIORLY_PLANS_ADMIN HMAC; KX_RADIOLOGY_BILLING_*)',
    ],
    reasonCode: 'RADIOLOGY_PARTNER_READ_UNAVAILABLE',
    limitation:
      'Radiology commerce-kernel subscription × effective plan price is the SoT. Study/report money is not Business SaaS revenue.',
    perOrgProjection: 'available',
    estimatedAggregate: 'unavailable',
    recognizedMrr: 'available',
  },
] as const;

export function billingVerticalSource(vertical: BillingVertical): BillingVerticalSource {
  const row = BILLING_VERTICAL_SOURCES.find((s) => s.vertical === vertical);
  if (!row) {
    throw new Error(`Unknown billing vertical: ${vertical}`);
  }
  return row;
}

/** Canonical per-org subscription projection (FIN-01 read contract). Null money + UNAVAILABLE status when SoT unread. */
export interface BillingSubscriptionProjection {
  schema: 'kiorly.billing-subscription-projection.v1';
  canonicalOrgId: string | null;
  subscriptionId: string | null;
  subscriptionStatus: BillingSubscriptionStatus;
  product: string;
  vertical: BillingVertical;
  country: string | null;
  currency: string | null;
  planVersion: string | null;
  contractualTerms: string | null;
  /** Monthly-equivalent contractual recurring amount in minor units when authoritative. */
  contractedRecurringMinor: number | null;
  billingInterval: BillingInterval;
  effectiveAt: string | null;
  trialEndsAt: string | null;
  renewalAt: string | null;
  discounts: readonly { code: string; amountMinor: number | null; note: string }[] | null;
  addOns: readonly { code: string; amountMinor: number | null; note: string }[] | null;
  invoiceRefs: readonly string[] | null;
  /** Movement hooks — null until cohort / event projections exist. */
  cancelExpandContract: {
    cancelAtPeriodEnd: boolean | null;
    expansionMinor: number | null;
    contractionMinor: number | null;
  } | null;
  revenueKind: BillingRevenueKind;
  authority: BillingAuthority;
  sourceFreshness: BillingSourceFreshness;
  reasonCode: string | null;
  limitation: string;
  asOf: string;
}

/** Aggregate estimated contracted line (Pharmacy/Lab overview) — explicitly not authoritative. */
export interface BillingEstimatedAggregateLine {
  schema: 'kiorly.billing-estimated-aggregate.v1';
  vertical: 'PHARMACY' | 'LAB';
  edition: string;
  country: string;
  currency: string;
  orgCount: number;
  interval: BillingInterval;
  cataloguePriceMinor: number;
  monthlyEquivalentMinor: number;
  lineEstimatedMrrMinor: number;
  revenueKind: 'contracted_estimated';
  authority: 'estimated';
  sourceFreshness: BillingSourceFreshness;
  limitation: string;
  asOf: string;
}

export interface BillingUnavailableSlot {
  vertical: BillingVertical;
  field: string;
  reasonCode: string;
  limitation: string;
  /** Always null — never coerce to 0. */
  value: null;
}

export interface BillingKpiDefinition {
  key: string;
  formula: string;
  sourceOfTruth: string;
  currency: string;
  period: string;
  freshness: string;
  revenueKind: BillingRevenueKind;
  authority: BillingAuthority;
  limitations: string;
}

/** Documented KPI definitions for Control Center / finance (FIN-01). */
export function billingKpiDefinitions(): BillingKpiDefinition[] {
  return [
    {
      key: 'subscription.contractedRecurringAuthoritativeMinor',
      formula:
        'Σ monthlyEquivalent(subscription.contractual recurring) for ACTIVE|PAST_DUE|GRACE|READ_ONLY subscriptions with a bound plan price',
      sourceOfTruth: 'Product Subscription / OrgSubscription × PlanPrice (per vertical SoT)',
      currency: 'Product currency (EGP pilot)',
      period: 'Point-in-time (current period)',
      freshness: 'Request-time via approved partner billing-projection read',
      revenueKind: 'contracted_authoritative',
      authority: 'authoritative',
      limitations:
        'Per vertical from signed product billing-projection reads (CLOSE-017 / FINAL-GAP-12). Total only when every SoR vertical (Clinic+Nurse, Pharmacy, Lab, Dental, Radiology) answered; UNAVAILABLE never coerced to zero. Must not use orgCount×catalogue.',
    },
    {
      key: 'subscription.mrrRecognizedMinor',
      formula:
        'Clinic PA-05: Σ monthlyEquivalent(PlanPrice.amount) for paid Subscription statuses (ACTIVE, PAST_DUE, GRACE, READ_ONLY)',
      sourceOfTruth: 'Clinic PlatformGrowthService / Subscription × PlanPrice',
      currency: 'PlanPrice.currency',
      period: 'Point-in-time',
      freshness: 'Request-time via the signed Clinic billing-subscriptions door (≤60s cache, ≤15m stale on outage)',
      revenueKind: 'recognized',
      authority: 'authoritative',
      limitations: 'Contractual monthly-equivalent of paid Clinic/Nurse subscriptions; UNAVAILABLE when the Clinic door is unconfigured or unreachable.',
    },
    {
      key: 'subscription.mrrMinor (estimated contracted)',
      formula:
        'When CONTROL_CENTER_EXEC_BILLING_PROJECTION_ENABLED: Σ(orgCount × monthlyEquivalent(active catalogue price)) for Pharmacy+Lab overviews in market; ARR = 12×MRR',
      sourceOfTruth: 'ProductPlansClient overview organisations × prices',
      currency: 'Catalogue currency',
      period: 'Point-in-time at request',
      freshness: 'Request-time (overview cache ≤60s / stale ≤1d on product outage)',
      revenueKind: 'contracted_estimated',
      authority: 'estimated',
      limitations:
        'NOT authoritative contracted MRR. Excludes trials, discounts, add-ons, seat overage, Clinic/Nurse/Dental/Radiology. Kill-switch default OFF.',
    },
    {
      key: 'subscription.cashSaasMinor',
      formula: 'Σ(creditMinor − debitMinor) on Pay LedgerEntry accounts SAAS:* containing :SALES in window',
      sourceOfTruth: 'Marketplace Pay LedgerEntry',
      currency: 'Ledger currency (EGP pilot)',
      period: 'Window (7d|30d|90d|mtd), Africa/Cairo',
      freshness: 'Request-time aggregate',
      revenueKind: 'cash',
      authority: 'measured',
      limitations: 'Cash collected only; not contracted or recognized MRR; Gate D live PSP separate.',
    },
    {
      key: 'subscription.expansionMrrMinor / contractionMrrMinor / churnedMrrMinor / nrrPct / grrPct',
      formula: 'Cohort beginning MRR ± expansion/contraction/churn over period',
      sourceOfTruth: 'Product subscription events / warehouse snapshots (none in Marketplace)',
      currency: 'EGP',
      period: 'Cohort window',
      freshness: 'unavailable',
      revenueKind: 'unavailable',
      authority: 'unavailable',
      limitations: 'NO_SUBSCRIPTION_COHORT_SNAPSHOTS — never fabricate 0%.',
    },
  ];
}

export function unavailableSubscriptionProjection(
  vertical: BillingVertical,
  asOf: Date = new Date(),
  extras: Partial<Pick<BillingSubscriptionProjection, 'canonicalOrgId' | 'country' | 'currency'>> = {},
): BillingSubscriptionProjection {
  const src = billingVerticalSource(vertical);
  return {
    schema: 'kiorly.billing-subscription-projection.v1',
    canonicalOrgId: extras.canonicalOrgId ?? null,
    subscriptionId: null,
    subscriptionStatus: 'UNAVAILABLE',
    product: src.product,
    vertical,
    country: extras.country ?? null,
    currency: extras.currency ?? null,
    planVersion: null,
    contractualTerms: null,
    contractedRecurringMinor: null,
    billingInterval: 'UNKNOWN',
    effectiveAt: null,
    trialEndsAt: null,
    renewalAt: null,
    discounts: null,
    addOns: null,
    invoiceRefs: null,
    cancelExpandContract: null,
    revenueKind: 'unavailable',
    authority: 'unavailable',
    sourceFreshness: 'unavailable',
    reasonCode: src.reasonCode,
    limitation: src.limitation,
    asOf: asOf.toISOString(),
  };
}

export interface OverviewOrgCount {
  edition: string;
  marketCode: string;
  count: number;
}

export interface OverviewPriceFact {
  edition: string;
  marketCode: string;
  interval: string;
  currency: string;
  amount: string;
  validFrom: string;
  validTo: string | null;
  priceVersion?: number;
}

/** Half-up integer division (same convention as executive-billing-projection). */
export function moneyMulDiv(a: number, b: number, div: number): number {
  if (div === 0) return 0;
  return Math.floor((a * b) / div + 0.5);
}

export function amountStringToMinor(amount: string): number | null {
  const s = String(amount ?? '').trim();
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 100);
}

export function monthlyEquivalentMinor(priceMinor: number, interval: string): number | null {
  const i = interval.trim().toUpperCase();
  if (i === 'MONTHLY') return priceMinor;
  if (i === 'ANNUAL') return moneyMulDiv(priceMinor, 1, 12);
  return null;
}

function isActiveAt(row: OverviewPriceFact, at: Date): boolean {
  const from = Date.parse(row.validFrom);
  if (!Number.isFinite(from) || from > at.getTime()) return false;
  if (!row.validTo) return true;
  const to = Date.parse(row.validTo);
  return Number.isFinite(to) && to > at.getTime();
}

function pickActivePrice(
  prices: readonly OverviewPriceFact[],
  edition: string,
  market: string,
  at: Date,
): { interval: BillingInterval; currency: string; priceMinor: number; planVersion: string | null } | null {
  const active = prices.filter((p) => p.edition === edition && p.marketCode === market && isActiveAt(p, at));
  const monthly = active.find((p) => p.interval.toUpperCase() === 'MONTHLY');
  const annual = active.find((p) => p.interval.toUpperCase() === 'ANNUAL');
  const row = monthly ?? annual;
  if (!row) return null;
  const priceMinor = amountStringToMinor(row.amount);
  if (priceMinor == null) return null;
  return {
    interval: (monthly ? 'MONTHLY' : 'ANNUAL') as BillingInterval,
    currency: row.currency || 'EGP',
    priceMinor,
    planVersion: row.priceVersion != null ? String(row.priceVersion) : null,
  };
}

/**
 * Build **estimated** aggregate lines from Pharmacy/Lab overview facts.
 * Explicitly refuses to mint authoritative contractedRecurringMinor or per-org subscription ids.
 */
export function projectEstimatedAggregatesFromOverview(input: {
  vertical: 'PHARMACY' | 'LAB';
  market: string;
  prices: readonly OverviewPriceFact[];
  organisations: readonly OverviewOrgCount[];
  asOf?: Date;
  freshness?: BillingSourceFreshness;
}): { lines: BillingEstimatedAggregateLine[]; unavailable: BillingUnavailableSlot[] } {
  const asOf = input.asOf ?? new Date();
  const freshness = input.freshness ?? 'request_time';
  const src = billingVerticalSource(input.vertical);
  const lines: BillingEstimatedAggregateLine[] = [];
  const unavailable: BillingUnavailableSlot[] = [];
  const limitation =
    'Estimated contracted only (orgCount × catalogue). NOT authoritative contracted MRR. No per-org subscription projection.';

  for (const org of input.organisations) {
    if (org.marketCode !== input.market) continue;
    const count = Math.max(0, Math.floor(Number(org.count) || 0));
    if (count === 0) continue;
    const price = pickActivePrice(input.prices, org.edition, org.marketCode, asOf);
    if (!price) {
      unavailable.push({
        vertical: input.vertical,
        field: `estimatedAggregate.${org.edition}`,
        reasonCode: 'NO_ACTIVE_PRICE',
        limitation: src.limitation,
        value: null,
      });
      continue;
    }
    const monthly = monthlyEquivalentMinor(price.priceMinor, price.interval);
    if (monthly == null) {
      unavailable.push({
        vertical: input.vertical,
        field: `estimatedAggregate.${org.edition}`,
        reasonCode: 'UNSUPPORTED_INTERVAL',
        limitation: src.limitation,
        value: null,
      });
      continue;
    }
    lines.push({
      schema: 'kiorly.billing-estimated-aggregate.v1',
      vertical: input.vertical,
      edition: org.edition,
      country: org.marketCode,
      currency: price.currency,
      orgCount: count,
      interval: price.interval,
      cataloguePriceMinor: price.priceMinor,
      monthlyEquivalentMinor: monthly,
      lineEstimatedMrrMinor: monthly * count,
      revenueKind: 'contracted_estimated',
      authority: 'estimated',
      sourceFreshness: freshness,
      limitation,
      asOf: asOf.toISOString(),
    });
  }

  // Per-org authoritative fields always unavailable from overview.
  unavailable.push({
    vertical: input.vertical,
    field: 'subscriptions[]',
    reasonCode: src.reasonCode,
    limitation: src.limitation,
    value: null,
  });

  return { lines, unavailable };
}

export interface BillingReadSnapshot {
  schema: 'kiorly.billing-read-snapshot.v1';
  /** CLOSE-017: per-product signed read outcome (configured, reachable, freshness). */
  partnerReads: ReadonlyArray<{
    kind: string;
    ok: boolean;
    reasonCode: string | null;
    freshness: BillingSourceFreshness;
    fetchedAt: string | null;
    rows: number;
    droppedRows: number;
  }>;
  /** CLOSE-017/018: authoritative cross-vertical assembly (null when no partner results were supplied). */
  authoritative: AuthoritativeBillingAssembly | null;
  asOf: string;
  market: string;
  sources: readonly BillingVerticalSource[];
  /** Per-org rows from signed product reads that answered (scoped to the caller). */
  subscriptions: readonly BillingSubscriptionProjection[];
  /** Pharmacy/Lab estimated aggregates when overview facts were supplied. */
  estimatedAggregates: readonly BillingEstimatedAggregateLine[];
  unavailable: readonly BillingUnavailableSlot[];
  kpis: readonly BillingKpiDefinition[];
  guards: {
    orgCountTimesCatalogueIsNotAuthoritativeContractedMrr: true;
    noCompetingLedger: true;
    businessProductsIndependentOfMarketplaceForOwnBillingSor: true;
    neverFabricateZeroForUnavailable: true;
  };
}

/**
 * Assemble a FIN-01 read snapshot. Pass overview facts only for verticals with approved ingress.
 * Missing facts → unavailable slots, never 0 MRR.
 */
export function assembleBillingReadSnapshot(input: {
  market: string;
  asOf?: Date;
  pharmacyOverview?: { prices: readonly OverviewPriceFact[]; organisations: readonly OverviewOrgCount[]; freshness?: BillingSourceFreshness } | null;
  labOverview?: { prices: readonly OverviewPriceFact[]; organisations: readonly OverviewOrgCount[]; freshness?: BillingSourceFreshness } | null;
  includeEstimatedAggregates?: boolean;
  /** CLOSE-017: validated signed product reads (one per product door). */
  partnerResults?: readonly PartnerBillingResult[];
  /** Scoped org access: rows outside the caller's assignments are dropped before assembly. */
  rowInScope?: (row: BillingSubscriptionProjection) => boolean;
}): BillingReadSnapshot {
  const asOf = input.asOf ?? new Date();
  const estimatedAggregates: BillingEstimatedAggregateLine[] = [];
  const unavailable: BillingUnavailableSlot[] = [];
  const authoritative = input.partnerResults
    ? assembleAuthoritativeBilling({ market: input.market, results: input.partnerResults, rowInScope: input.rowInScope })
    : null;
  const subscriptions: BillingSubscriptionProjection[] = authoritative ? [...authoritative.rows] : [];
  const okVerticals = new Set(
    (authoritative?.verticals ?? []).filter((v) => v.state === 'ok').map((v) => v.vertical),
  );
  const stateOf = new Map((authoritative?.verticals ?? []).map((v) => [v.vertical, v]));

  for (const src of BILLING_VERTICAL_SOURCES) {
    if (okVerticals.has(src.vertical)) continue;
    const runtime = stateOf.get(src.vertical);
    unavailable.push({
      vertical: src.vertical,
      field: 'subscriptions[]',
      reasonCode: runtime?.reasonCode ? `${src.reasonCode}:${runtime.reasonCode}` : src.reasonCode,
      limitation: src.limitation,
      value: null,
    });
  }

  if (input.includeEstimatedAggregates) {
    if (input.pharmacyOverview) {
      const r = projectEstimatedAggregatesFromOverview({
        vertical: 'PHARMACY',
        market: input.market,
        prices: input.pharmacyOverview.prices,
        organisations: input.pharmacyOverview.organisations,
        asOf,
        freshness: input.pharmacyOverview.freshness ?? 'request_time',
      });
      estimatedAggregates.push(...r.lines);
      // Drop duplicate subscriptions[] unavailable already added from registry.
      unavailable.push(...r.unavailable.filter((u) => u.field !== 'subscriptions[]'));
    } else {
      unavailable.push({
        vertical: 'PHARMACY',
        field: 'estimatedAggregates',
        reasonCode: 'PHARMACY_OVERVIEW_UNAVAILABLE',
        limitation: billingVerticalSource('PHARMACY').limitation,
        value: null,
      });
    }
    if (input.labOverview) {
      const r = projectEstimatedAggregatesFromOverview({
        vertical: 'LAB',
        market: input.market,
        prices: input.labOverview.prices,
        organisations: input.labOverview.organisations,
        asOf,
        freshness: input.labOverview.freshness ?? 'request_time',
      });
      estimatedAggregates.push(...r.lines);
      unavailable.push(...r.unavailable.filter((u) => u.field !== 'subscriptions[]'));
    } else {
      unavailable.push({
        vertical: 'LAB',
        field: 'estimatedAggregates',
        reasonCode: 'LAB_OVERVIEW_UNAVAILABLE',
        limitation: billingVerticalSource('LAB').limitation,
        value: null,
      });
    }
  }

  // Verticals without an ok signed read keep contracted / recognized MRR null (no zero).
  for (const v of ['CLINIC', 'NURSING', 'PHARMACY', 'LAB', 'DENTAL', 'RADIOLOGY'] as const) {
    if (okVerticals.has(v)) continue;
    const src = billingVerticalSource(v);
    unavailable.push({
      vertical: v,
      field: 'contractedRecurringAuthoritativeMinor',
      reasonCode: src.reasonCode,
      limitation: src.limitation,
      value: null,
    });
    unavailable.push({
      vertical: v,
      field: 'mrrRecognizedMinor',
      reasonCode: src.reasonCode,
      limitation: src.limitation,
      value: null,
    });
  }

  return {
    schema: 'kiorly.billing-read-snapshot.v1',
    partnerReads: (input.partnerResults ?? []).map((r) => ({
      kind: r.kind,
      ok: r.ok,
      reasonCode: r.reasonCode,
      freshness: r.freshness,
      fetchedAt: r.fetchedAt,
      rows: r.snapshot?.rows.length ?? 0,
      droppedRows: r.snapshot?.droppedRows ?? 0,
    })),
    authoritative,
    asOf: asOf.toISOString(),
    market: input.market,
    sources: BILLING_VERTICAL_SOURCES,
    subscriptions,
    estimatedAggregates,
    unavailable,
    kpis: billingKpiDefinitions(),
    guards: {
      orgCountTimesCatalogueIsNotAuthoritativeContractedMrr: true,
      noCompetingLedger: true,
      businessProductsIndependentOfMarketplaceForOwnBillingSor: true,
      neverFabricateZeroForUnavailable: true,
    },
  };
}

/** Summarise which verticals have a real product SoT vs Marketplace-unavailable. */
export function summariseVerticalSor(): Array<{
  vertical: BillingVertical;
  productSor: 'real' | 'not_discovered';
  marketplaceRead: 'authoritative' | 'estimated_aggregate' | 'unavailable';
  reasonCode: string;
}> {
  return BILLING_VERTICAL_SOURCES.map((s) => ({
    vertical: s.vertical,
    productSor:
      s.sorAvailability === 'SOT_NOT_DISCOVERED' ? ('not_discovered' as const) : ('real' as const),
    marketplaceRead:
      s.sorAvailability === 'SOT_READABLE'
        ? ('authoritative' as const)
        : s.sorAvailability === 'ESTIMATED_AGGREGATE_ONLY'
          ? ('estimated_aggregate' as const)
          : ('unavailable' as const),
    reasonCode: s.reasonCode,
  }));
}
