/**
 * FIN-02 — Executive Intelligence Center catalog + trend helpers (pure rules, no Nest/I/O).
 *
 * Completes authoritative KPI definitions (formula, SoT, currency, period, TZ, freshness, scope, limitations).
 * Never invents zeros for unavailable sources. Org×catalogue remains ESTIMATED only (see executive-billing-projection).
 * Does not duplicate FIN-01 billing-read contracts — reuses revenue-kind vocabulary and defers per-org slots to that module when merged.
 *
 * Intentionally does **not** import `executive-dashboard.ts` (that file pulls auth/Nest via workspace helpers) so unit tests stay Nest-free.
 */
import type { UnavailableKpiSpec } from './executive-billing-projection';

/** Same TZ as executive-dashboard EXEC_TZ — kept local to avoid Nest-adjacent imports. */
export const EXEC_INTELLIGENCE_TZ = 'Africa/Cairo' as const;

/** Kill-switch for expanded intelligence pack (trends + extended customer/ops KPIs). Default OFF (safe). */
export const EXEC_INTELLIGENCE_ENV = 'CONTROL_CENTER_EXEC_INTELLIGENCE_ENABLED';

export function execIntelligenceEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env[EXEC_INTELLIGENCE_ENV] ?? 'false').trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'on';
}

const pct = (num: number, den: number): number | null => (den > 0 ? Math.round((num / den) * 10000) / 100 : null);

export type ExecKpiCategory = 'financial' | 'customer' | 'operational';
export type ExecKpiEvidence = 'BUILT' | 'UNAVAILABLE';
export type ExecIntelProduct = 'marketplace' | 'business' | 'shared';
export type ExecIntelUnit = 'count' | 'percent' | 'minor';
export type ExecIntelRevenueKind = 'contracted_estimated' | 'contracted_authoritative' | 'recognized' | 'cash' | 'unavailable';
export type ExecIntelPeriod = '7d' | '30d' | '90d' | 'mtd';

export interface ExecMetricDefinition {
  key: string;
  category: ExecKpiCategory;
  product: ExecIntelProduct;
  formula: string;
  sourceOfTruth: string;
  currency: string;
  period: 'window' | 'point_in_time' | 'snapshot';
  timeZone: typeof EXEC_INTELLIGENCE_TZ;
  freshness: 'request_time' | 'unavailable';
  scope: string;
  limitations: string;
  evidence: ExecKpiEvidence;
  unit?: ExecIntelUnit;
  revenueKind?: ExecIntelRevenueKind;
  /** When true, metric is only materialised when CONTROL_CENTER_EXEC_INTELLIGENCE_ENABLED=true. */
  requiresIntelligenceFlag?: boolean;
}

const TZ = EXEC_INTELLIGENCE_TZ;
const EGP = 'EGP';
const NA = 'n/a';

/** Authoritative catalog for FIN-02. Keys already emitted by Workstream F/B stay BUILT; gaps stay UNAVAILABLE with reason. */
export function executiveMetricDefinitions(): readonly ExecMetricDefinition[] {
  return [
    // ── Financial ──────────────────────────────────────────────────────────
    {
      key: 'marketplace.gmvMinor',
      category: 'financial', product: 'marketplace',
      formula: 'sum(BookingIntent.feeMinor) where status ∈ {CONFIRMED,CHECKED_IN,COMPLETED} and createdAt in window and provider.market = filter',
      sourceOfTruth: 'BookingIntent.feeMinor',
      currency: EGP, period: 'window', timeZone: TZ, freshness: 'request_time',
      scope: 'marketplace providers in authorized market',
      limitations: 'Gross booking value — NOT Kiorly revenue; null feeMinor excluded; deposits/Pay captures separate; Gate D live PSP separate',
      evidence: 'BUILT', unit: 'minor',
    },
    {
      key: 'marketplace.grossCommissionMinor',
      category: 'financial', product: 'marketplace',
      formula: 'sum(GrowthRevenueFact.amountMinor) where kind=CHARGE and status ∈ {CONFIRMED,BILLED} in window',
      sourceOfTruth: 'GrowthRevenueFact',
      currency: EGP, period: 'window', timeZone: TZ, freshness: 'request_time',
      scope: 'marketplace commission charges before reversals',
      limitations: 'Gross commission charges only; not GBV; not SaaS; PENDING excluded',
      evidence: 'BUILT', unit: 'minor', revenueKind: 'recognized',
    },
    {
      key: 'marketplace.commissionNetMinor',
      category: 'financial', product: 'marketplace',
      formula: 'grossCommission − sum(REVERSAL amountMinor) in window',
      sourceOfTruth: 'GrowthRevenueFact',
      currency: EGP, period: 'window', timeZone: TZ, freshness: 'request_time',
      scope: 'marketplace net commission',
      limitations: 'Pending/disputed/waived excluded; not SaaS subscription revenue',
      evidence: 'BUILT', unit: 'minor', revenueKind: 'recognized',
    },
    {
      key: 'marketplace.ledgerFeesNetMinor',
      category: 'financial', product: 'marketplace',
      formula: 'credits − debits on LedgerEntry.account = MARKETPLACE_FEES in window',
      sourceOfTruth: 'Pay LedgerEntry',
      currency: EGP, period: 'window', timeZone: TZ, freshness: 'request_time',
      scope: 'vertical-order take',
      limitations: 'Not clinic visit commission; Gate D live Pay separate',
      evidence: 'BUILT', unit: 'minor', revenueKind: 'cash',
    },
    {
      key: 'marketplace.refundsSettledMinor',
      category: 'financial', product: 'marketplace',
      formula: 'sum(Refund.amountMinor) where status=SETTLED and settledAt in window',
      sourceOfTruth: 'Pay Refund',
      currency: EGP, period: 'window', timeZone: TZ, freshness: 'request_time',
      scope: 'platform refunds (not market-sliced today)',
      limitations: 'Patient/deposit refunds; not SaaS credit notes',
      evidence: 'BUILT', unit: 'minor',
    },
    {
      key: 'marketplace.chargebacksOpenedMinor',
      category: 'financial', product: 'marketplace',
      formula: 'sum(PaymentDispute.amountMinor) where openedAt in window',
      sourceOfTruth: 'PaymentDispute',
      currency: EGP, period: 'window', timeZone: TZ, freshness: 'request_time',
      scope: 'platform disputes (not market-sliced)',
      limitations: 'Opened amount, not lost amount; Gate D live PSP separate; requires intelligence flag',
      evidence: 'BUILT', unit: 'minor', requiresIntelligenceFlag: true,
    },
    {
      key: 'marketplace.chargebacksLostMinor',
      category: 'financial', product: 'marketplace',
      formula: 'sum(PaymentDispute.amountMinor) where state=LOST and resolvedAt in window',
      sourceOfTruth: 'PaymentDispute',
      currency: EGP, period: 'window', timeZone: TZ, freshness: 'request_time',
      scope: 'platform lost chargebacks',
      limitations: 'Lost only; OPEN/WON excluded; requires intelligence flag',
      evidence: 'BUILT', unit: 'minor', requiresIntelligenceFlag: true,
    },
    {
      key: 'marketplace.settlementLiabilityPayableMinor',
      category: 'financial', product: 'marketplace',
      formula: 'max(0, credits − debits) on LedgerEntry.account startsWith PAYABLE:',
      sourceOfTruth: 'Pay LedgerEntry PAYABLE:*',
      currency: EGP, period: 'snapshot', timeZone: TZ, freshness: 'request_time',
      scope: 'open partner liabilities',
      limitations: 'Snapshot liability; payout cadence NEEDS_HUMAN',
      evidence: 'BUILT', unit: 'minor',
    },
    {
      key: 'subscription.mrrMinor',
      category: 'financial', product: 'business',
      formula: 'When CONTROL_CENTER_EXEC_BILLING_PROJECTION_ENABLED: Σ(orgCount × monthlyEquivalent(active catalogue price)) Pharmacy+Lab in market; else unavailable',
      sourceOfTruth: 'ProductPlansClient overview (Pharmacy/Lab)',
      currency: EGP, period: 'point_in_time', timeZone: TZ, freshness: 'request_time',
      scope: 'business SaaS estimated contracted',
      limitations: 'ESTIMATED only — never authoritative contracted (see subscription.mrrContractedAuthoritativeMinor); Clinic/Nurse/Dental/Radiology excluded; trials/discounts/add-ons excluded',
      evidence: 'BUILT', unit: 'minor', revenueKind: 'contracted_estimated',
    },
    {
      key: 'subscription.arrMinor',
      category: 'financial', product: 'business',
      formula: '12 × subscription.mrrMinor when estimated MRR is available',
      sourceOfTruth: 'Derived from estimated contracted MRR',
      currency: EGP, period: 'point_in_time', timeZone: TZ, freshness: 'request_time',
      scope: 'business SaaS estimated contracted ARR',
      limitations: 'Not recognized ARR',
      evidence: 'BUILT', unit: 'minor', revenueKind: 'contracted_estimated',
    },
    {
      key: 'subscription.mrrContractedAuthoritativeMinor',
      category: 'financial', product: 'business',
      formula: 'Σ monthlyEquivalent(subscription × bound plan price) over ACTIVE|PAST_DUE|GRACE|READ_ONLY rows from every vertical with a SaaS billing SoR',
      sourceOfTruth: 'Signed product billing-subscriptions reads: Clinic (+Nurse) Subscription×PlanPrice, Pharmacy/Lab/Dental OrgSubscription×PlanPrice, Radiology org_subscriptions×plan_prices',
      currency: EGP, period: 'point_in_time', timeZone: TZ, freshness: 'request_time',
      scope: 'business SaaS authoritative contracted (market)',
      limitations: 'UNAVAILABLE (PARTNER_BILLING_READ_INCOMPLETE) unless every SoR vertical answered (Clinic+Nurse, Pharmacy, Lab, Dental, Radiology); never coerce missing reads to zero; contracted ≠ cash ≠ GAAP recognized; ≤60s cache, ≤15m stale on outage',
      evidence: 'BUILT', unit: 'minor', revenueKind: 'contracted_authoritative',
    },
    {
      key: 'subscription.arrContractedAuthoritativeMinor',
      category: 'financial', product: 'business',
      formula: '12 × subscription.mrrContractedAuthoritativeMinor',
      sourceOfTruth: 'Derived from authoritative contracted MRR',
      currency: EGP, period: 'point_in_time', timeZone: TZ, freshness: 'request_time',
      scope: 'business SaaS authoritative contracted ARR',
      limitations: 'Run-rate, not booked annual contract value; unavailable whenever MRR is',
      evidence: 'BUILT', unit: 'minor', revenueKind: 'contracted_authoritative',
    },
    {
      key: 'subscription.cashSaasMinor',
      category: 'financial', product: 'business',
      formula: 'credits − debits on LedgerEntry.account matching SAAS:*:SALES in window',
      sourceOfTruth: 'Pay LedgerEntry',
      currency: EGP, period: 'window', timeZone: TZ, freshness: 'request_time',
      scope: 'SaaS cash collected',
      limitations: 'Cash ≠ contracted/recognized MRR; Gate D separate',
      evidence: 'BUILT', unit: 'minor', revenueKind: 'cash',
    },
    {
      key: 'subscription.mrrRecognizedMinor',
      category: 'financial', product: 'business',
      formula: 'Clinic PA-05 Σ monthlyEquivalent(PlanPrice) for paid Clinic + Nurse statuses',
      sourceOfTruth: 'Clinic Subscription × PlanPrice via signed Clinic billing-subscriptions door',
      currency: EGP, period: 'point_in_time', timeZone: TZ, freshness: 'request_time',
      scope: 'Clinic/Nurse recognized SaaS',
      limitations: 'Unavailable when the Clinic door is unconfigured/failing; Clinic + Nurse only',
      evidence: 'BUILT', unit: 'minor', revenueKind: 'recognized',
    },
    {
      key: 'subscription.activePaidCount',
      category: 'financial', product: 'business',
      formula: 'count(product subscription rows with status ACTIVE|PAST_DUE|GRACE|READ_ONLY)',
      sourceOfTruth: 'Signed product billing-subscriptions reads',
      currency: NA, period: 'point_in_time', timeZone: TZ, freshness: 'request_time',
      scope: 'paying subscriptions',
      limitations: 'Unavailable unless every SoR vertical answered',
      evidence: 'BUILT', unit: 'count',
    },
    {
      key: 'subscription.trialCount',
      category: 'financial', product: 'business',
      formula: 'count(product subscription rows with status TRIALING)',
      sourceOfTruth: 'Signed product billing-subscriptions reads',
      currency: NA, period: 'point_in_time', timeZone: TZ, freshness: 'request_time',
      scope: 'trials',
      limitations: 'Trials are excluded from MRR; unavailable unless every SoR vertical answered',
      evidence: 'BUILT', unit: 'count',
    },
    {
      key: 'subscription.expansionMrrMinor',
      category: 'financial', product: 'business',
      formula: 'Σ positive MRR movement from upgrades/add-ons in cohort window',
      sourceOfTruth: 'Subscription cohort snapshots (missing)',
      currency: EGP, period: 'window', timeZone: TZ, freshness: 'unavailable',
      scope: 'business SaaS movement',
      limitations: 'NO_SUBSCRIPTION_COHORT_SNAPSHOTS — never invent 0',
      evidence: 'UNAVAILABLE', unit: 'minor', revenueKind: 'unavailable',
    },
    {
      key: 'subscription.contractionMrrMinor',
      category: 'financial', product: 'business',
      formula: 'Σ negative MRR movement from downgrades in cohort window',
      sourceOfTruth: 'Subscription cohort snapshots (missing)',
      currency: EGP, period: 'window', timeZone: TZ, freshness: 'unavailable',
      scope: 'business SaaS movement',
      limitations: 'NO_SUBSCRIPTION_COHORT_SNAPSHOTS',
      evidence: 'UNAVAILABLE', unit: 'minor', revenueKind: 'unavailable',
    },
    {
      key: 'subscription.churnedMrrMinor',
      category: 'financial', product: 'business',
      formula: 'Σ MRR cancelled in cohort window',
      sourceOfTruth: 'Product cancellation events',
      currency: EGP, period: 'window', timeZone: TZ, freshness: 'unavailable',
      scope: 'business SaaS churn',
      limitations: 'NO_SUBSCRIPTION_COHORT_SNAPSHOTS',
      evidence: 'UNAVAILABLE', unit: 'minor', revenueKind: 'unavailable',
    },
    {
      key: 'subscription.nrrPct',
      category: 'financial', product: 'business',
      formula: '(beginningMRR + expansion − contraction − churn) / beginningMRR × 100',
      sourceOfTruth: 'Cohort snapshots',
      currency: NA, period: 'window', timeZone: TZ, freshness: 'unavailable',
      scope: 'business SaaS NRR',
      limitations: 'Not defensible without cohort snapshots — never invent 0%',
      evidence: 'UNAVAILABLE', unit: 'percent',
    },
    {
      key: 'subscription.grrPct',
      category: 'financial', product: 'business',
      formula: '(beginningMRR − contraction − churn) / beginningMRR × 100',
      sourceOfTruth: 'Cohort snapshots',
      currency: NA, period: 'window', timeZone: TZ, freshness: 'unavailable',
      scope: 'business SaaS GRR',
      limitations: 'Not defensible without cohort snapshots',
      evidence: 'UNAVAILABLE', unit: 'percent',
    },
    {
      key: 'financial.arpcMinor',
      category: 'financial', product: 'business',
      formula: 'subscription.mrrContractedAuthoritativeMinor ÷ subscription.activePaidCount (half-up)',
      sourceOfTruth: 'Signed product billing-subscriptions reads',
      currency: EGP, period: 'point_in_time', timeZone: TZ, freshness: 'request_time',
      scope: 'ARPC (per paying subscription)',
      limitations: 'Null when paid count = 0 or MRR unavailable; never divided by LIVE connectivity counts',
      evidence: 'BUILT', unit: 'minor', revenueKind: 'contracted_authoritative',
    },
    {
      key: 'financial.marginPct',
      category: 'financial', product: 'shared',
      formula: '(revenue − COGS) / revenue',
      sourceOfTruth: 'No COGS ledger in Marketplace',
      currency: NA, period: 'window', timeZone: TZ, freshness: 'unavailable',
      scope: 'platform margin',
      limitations: 'NO_COGS_SOR — margin only where defensible; not here',
      evidence: 'UNAVAILABLE', unit: 'percent',
    },
    {
      key: 'business.commissionClaimsMinor',
      category: 'financial', product: 'business',
      formula: 'sum(CommissionClaim.amountMinor) CONFIRMED|BILLED with confirmedAt in window',
      sourceOfTruth: 'CommissionClaim',
      currency: EGP, period: 'window', timeZone: TZ, freshness: 'request_time',
      scope: 'clinic visit commission claims',
      limitations: 'Do not add to GBV or subscription MRR',
      evidence: 'BUILT', unit: 'minor',
    },

    // ── Customer ───────────────────────────────────────────────────────────
    {
      key: 'patients',
      category: 'customer', product: 'marketplace',
      formula: 'count(PatientProfile) where deletedAt IS NULL and market = filter',
      sourceOfTruth: 'Passport PatientProfile',
      currency: NA, period: 'snapshot', timeZone: TZ, freshness: 'request_time',
      scope: 'registered patients',
      limitations: 'Not Clinic charts; no PHI returned',
      evidence: 'BUILT', unit: 'count',
    },
    {
      key: 'patients.active',
      category: 'customer', product: 'marketplace',
      formula: 'count(distinct BookingIntent.sub) created in window for providers in market',
      sourceOfTruth: 'BookingIntent',
      currency: NA, period: 'window', timeZone: TZ, freshness: 'request_time',
      scope: 'patients with ≥1 booking intent in period',
      limitations: 'Booking activity only; pharmacy/lab/imaging orders not merged into this identity; requires intelligence flag',
      evidence: 'BUILT', unit: 'count', requiresIntelligenceFlag: true,
    },
    {
      key: 'patients.returning',
      category: 'customer', product: 'marketplace',
      formula: 'count(subs with booking in current window ∩ prior equal window)',
      sourceOfTruth: 'BookingIntent',
      currency: NA, period: 'window', timeZone: TZ, freshness: 'request_time',
      scope: 'returning bookers',
      limitations: 'Booking-only proxy; not subscription retention; requires intelligence flag',
      evidence: 'BUILT', unit: 'count', requiresIntelligenceFlag: true,
    },
    {
      key: 'patients.returningRatePct',
      category: 'customer', product: 'marketplace',
      formula: 'returning / active × 100 (null if active=0)',
      sourceOfTruth: 'Derived from BookingIntent distinct subs',
      currency: NA, period: 'window', timeZone: TZ, freshness: 'request_time',
      scope: 'returning rate among active bookers',
      limitations: 'Not SaaS GRR; requires intelligence flag',
      evidence: 'BUILT', unit: 'percent', requiresIntelligenceFlag: true,
    },
    {
      key: 'providers',
      category: 'customer', product: 'marketplace',
      formula: 'count(Provider) where status=LIVE and market = filter',
      sourceOfTruth: 'Mirrored Provider catalogue',
      currency: NA, period: 'snapshot', timeZone: TZ, freshness: 'request_time',
      scope: 'active (LIVE) providers',
      limitations: 'Mirrored listing status',
      evidence: 'BUILT', unit: 'count',
    },
    {
      key: 'providers.verified',
      category: 'customer', product: 'marketplace',
      formula: 'count(Provider) where status=LIVE and verificationRegister IS NOT NULL and market = filter',
      sourceOfTruth: 'Provider.verificationRegister',
      currency: NA, period: 'snapshot', timeZone: TZ, freshness: 'request_time',
      scope: 'LIVE providers with a verification register id',
      limitations: 'Register presence ≠ KYC decision; requires intelligence flag',
      evidence: 'BUILT', unit: 'count', requiresIntelligenceFlag: true,
    },
    {
      key: 'orgs.partnerLive',
      category: 'customer', product: 'business',
      formula: 'count(PartnerConnection) status=LIVE and market = filter',
      sourceOfTruth: 'PartnerConnection',
      currency: NA, period: 'snapshot', timeZone: TZ, freshness: 'request_time',
      scope: 'active connected orgs',
      limitations: 'Connectivity ≠ paid subscription',
      evidence: 'BUILT', unit: 'count',
    },
    {
      key: 'orgs.paying',
      category: 'customer', product: 'business',
      formula: 'count(paid product subscription rows) — one subscription per org in every product SoR',
      sourceOfTruth: 'Signed product billing-subscriptions reads',
      currency: NA, period: 'point_in_time', timeZone: TZ, freshness: 'request_time',
      scope: 'paying orgs',
      limitations: 'An org paying for two products counts once per product',
      evidence: 'BUILT', unit: 'count',
    },
    {
      key: 'orgs.standaloneVsConnected',
      category: 'customer', product: 'business',
      formula: 'identity orgs without LIVE PartnerConnection vs with — needs join key',
      sourceOfTruth: 'MasterOrganization ⨝ PartnerConnection',
      currency: NA, period: 'snapshot', timeZone: TZ, freshness: 'unavailable',
      scope: 'standalone vs connected',
      limitations: 'NO_IDENTITY_PARTNER_JOIN — keep orgs.identityActive and orgs.partnerLive separate; do not subtract',
      evidence: 'UNAVAILABLE', unit: 'count',
    },
    {
      key: 'orgs.identityActive',
      category: 'customer', product: 'business',
      formula: 'count(MasterOrganization) not MERGED/CLOSED',
      sourceOfTruth: 'Identity registry',
      currency: NA, period: 'snapshot', timeZone: TZ, freshness: 'request_time',
      scope: 'identity orgs',
      limitations: 'May exist without LIVE partner link',
      evidence: 'BUILT', unit: 'count',
    },
    {
      key: 'customer.retentionPct',
      category: 'customer', product: 'shared',
      formula: 'cohort retained / cohort beginning',
      sourceOfTruth: 'Patient / org cohort warehouse (missing)',
      currency: NA, period: 'window', timeZone: TZ, freshness: 'unavailable',
      scope: 'retention',
      limitations: 'NO_RETENTION_COHORT_WAREHOUSE — use patients.returningRatePct as booking proxy only',
      evidence: 'UNAVAILABLE', unit: 'percent',
    },
    {
      key: 'customer.cacMinor',
      category: 'customer', product: 'shared',
      formula: 'acquisition spend / new customers',
      sourceOfTruth: 'Growth spend + reliable new-customer denominator',
      currency: EGP, period: 'window', timeZone: TZ, freshness: 'unavailable',
      scope: 'CAC',
      limitations: 'NO_RELIABLE_CAC_INPUTS — only where reliable',
      evidence: 'UNAVAILABLE', unit: 'minor',
    },
    {
      key: 'customer.ltvMinor',
      category: 'customer', product: 'shared',
      formula: 'expected lifetime contribution per customer',
      sourceOfTruth: 'LTV model (missing)',
      currency: EGP, period: 'point_in_time', timeZone: TZ, freshness: 'unavailable',
      scope: 'LTV',
      limitations: 'NO_RELIABLE_LTV_MODEL',
      evidence: 'UNAVAILABLE', unit: 'minor',
    },
    {
      key: 'subscription.trialConversionPct',
      category: 'customer', product: 'business',
      formula: 'trials converted to paid / trials started',
      sourceOfTruth: 'Product billing status transitions',
      currency: NA, period: 'window', timeZone: TZ, freshness: 'unavailable',
      scope: 'trial conversion',
      limitations: 'NO_STATUS_BREAKDOWN_IN_PLANS_OVERVIEW',
      evidence: 'UNAVAILABLE', unit: 'percent',
    },

    // ── Operational ────────────────────────────────────────────────────────
    {
      key: 'bookings.total',
      category: 'operational', product: 'marketplace',
      formula: 'count(BookingIntent) created in window for providers in market',
      sourceOfTruth: 'BookingIntent',
      currency: NA, period: 'window', timeZone: TZ, freshness: 'request_time',
      scope: 'bookings',
      limitations: 'Clinic appointments SoR remains Clinic; this is marketplace intent',
      evidence: 'BUILT', unit: 'count',
    },
    {
      key: 'bookings.cancelRatePct',
      category: 'operational', product: 'marketplace',
      formula: 'cancelled / total × 100 (null if total=0)',
      sourceOfTruth: 'BookingIntent',
      currency: NA, period: 'window', timeZone: TZ, freshness: 'request_time',
      scope: 'cancel rate',
      limitations: 'Never invent 0% when total=0',
      evidence: 'BUILT', unit: 'percent',
    },
    {
      key: 'bookings.noShowRatePct',
      category: 'operational', product: 'marketplace',
      formula: 'noShow / total × 100 (null if total=0)',
      sourceOfTruth: 'BookingIntent',
      currency: NA, period: 'window', timeZone: TZ, freshness: 'request_time',
      scope: 'no-show rate',
      limitations: 'Never invent 0% when total=0',
      evidence: 'BUILT', unit: 'percent',
    },
    {
      key: 'orders.pharmacy.total',
      category: 'operational', product: 'marketplace',
      formula: 'count(PharmacyOrder) created in window with registrationId in LIVE pharmacy partners for market',
      sourceOfTruth: 'PharmacyOrder',
      currency: NA, period: 'window', timeZone: TZ, freshness: 'request_time',
      scope: 'pharmacy orders',
      limitations: 'Orders without registrationId excluded; requires intelligence flag',
      evidence: 'BUILT', unit: 'count', requiresIntelligenceFlag: true,
    },
    {
      key: 'orders.pharmacy.fulfillmentRatePct',
      category: 'operational', product: 'marketplace',
      formula: 'count(status ∈ {DISPENSED,PARTIALLY_FULFILLED}) / total × 100',
      sourceOfTruth: 'PharmacyOrder.status',
      currency: NA, period: 'window', timeZone: TZ, freshness: 'request_time',
      scope: 'pharmacy fulfillment',
      limitations: 'Null when total=0; requires intelligence flag',
      evidence: 'BUILT', unit: 'percent', requiresIntelligenceFlag: true,
    },
    {
      key: 'onboarding.conversionPct',
      category: 'operational', product: 'business',
      formula: 'of PartnerConnection created in window, share with status=LIVE now × 100',
      sourceOfTruth: 'PartnerConnection',
      currency: NA, period: 'window', timeZone: TZ, freshness: 'request_time',
      scope: 'onboarding cohort conversion',
      limitations: 'Point-in-time status of period cohort — not time-to-live Kaplan–Meier; requires intelligence flag',
      evidence: 'BUILT', unit: 'percent', requiresIntelligenceFlag: true,
    },
    {
      key: 'onboarding.acceptancePct',
      category: 'operational', product: 'business',
      formula: 'approved / (approved + rejected) with decision in window × 100',
      sourceOfTruth: 'PartnerConnection.approvedAt / status REJECTED',
      currency: NA, period: 'window', timeZone: TZ, freshness: 'request_time',
      scope: 'partner acceptance',
      limitations: 'Rejected uses updatedAt≈decision heuristic when rejectedAt absent; requires intelligence flag',
      evidence: 'BUILT', unit: 'percent', requiresIntelligenceFlag: true,
    },
    {
      key: 'support.openCount',
      category: 'operational', product: 'shared',
      formula: 'count(ControlCenterSupportTicket) status ∈ {OPEN,IN_PROGRESS} and market = filter',
      sourceOfTruth: 'ControlCenterSupportTicket',
      currency: NA, period: 'snapshot', timeZone: TZ, freshness: 'request_time',
      scope: 'support backlog',
      limitations: 'Requires intelligence flag',
      evidence: 'BUILT', unit: 'count', requiresIntelligenceFlag: true,
    },
    {
      key: 'support.slaBreachCount',
      category: 'operational', product: 'shared',
      formula: 'open tickets with updatedAt older than 48h (COMPLAINT_SLA_HOURS placeholder)',
      sourceOfTruth: 'ControlCenterSupportTicket',
      currency: NA, period: 'snapshot', timeZone: TZ, freshness: 'request_time',
      scope: 'support SLA breaches',
      limitations: 'Placeholder SLA hours from NEEDS_HUMAN; not contractual; requires intelligence flag',
      evidence: 'BUILT', unit: 'count', requiresIntelligenceFlag: true,
    },
    {
      key: 'ops.complianceExceptions',
      category: 'operational', product: 'shared',
      formula: 'count(open compliance exceptions)',
      sourceOfTruth: 'Compliance register (missing)',
      currency: NA, period: 'snapshot', timeZone: TZ, freshness: 'unavailable',
      scope: 'compliance exceptions',
      limitations: 'NO_COMPLIANCE_REGISTER — legal dashboard checklist is manual',
      evidence: 'UNAVAILABLE', unit: 'count',
    },
    {
      key: 'ops.integrationHealthDead',
      category: 'operational', product: 'shared',
      formula: 'count(OutboxEvent status ∈ {DEAD,QUARANTINED}) + count(InboundEventInbox state ∈ {FAILED,DEAD})',
      sourceOfTruth: 'OutboxEvent + InboundEventInbox',
      currency: NA, period: 'snapshot', timeZone: TZ, freshness: 'request_time',
      scope: 'integration health',
      limitations: 'Composite dead/failed count — not a green/red SLO board; requires intelligence flag',
      evidence: 'BUILT', unit: 'count', requiresIntelligenceFlag: true,
    },
    {
      key: 'ops.backlogOpen',
      category: 'operational', product: 'shared',
      formula: 'flag PENDING + partner not LIVE/REJECTED in market + support open + outbox DEAD/QUARANTINED',
      sourceOfTruth: 'FlagChangeRequest + PartnerConnection + ControlCenterSupportTicket + OutboxEvent',
      currency: NA, period: 'snapshot', timeZone: TZ, freshness: 'request_time',
      scope: 'ops backlog',
      limitations: 'Heterogeneous queues summed as count of work items; requires intelligence flag',
      evidence: 'BUILT', unit: 'count', requiresIntelligenceFlag: true,
    },
    {
      key: 'ops.incidentsOpen',
      category: 'operational', product: 'shared',
      formula: 'count(SafetyAlert) where status ≠ RESOLVED',
      sourceOfTruth: 'SafetyAlert',
      currency: NA, period: 'snapshot', timeZone: TZ, freshness: 'request_time',
      scope: 'open safety incidents',
      limitations: 'Home-visit safety alerts only — not a general incident SoR; requires intelligence flag',
      evidence: 'BUILT', unit: 'count', requiresIntelligenceFlag: true,
    },
    {
      key: 'ops.outboxDead',
      category: 'operational', product: 'shared',
      formula: 'count(OutboxEvent status ∈ {DEAD,QUARANTINED})',
      sourceOfTruth: 'OutboxEvent',
      currency: NA, period: 'snapshot', timeZone: TZ, freshness: 'request_time',
      scope: 'outbox dead letters',
      limitations: 'Not money',
      evidence: 'BUILT', unit: 'count',
    },
    {
      key: 'ops.flagRequestsPending',
      category: 'operational', product: 'shared',
      formula: 'count(FlagChangeRequest status=PENDING)',
      sourceOfTruth: 'FlagChangeRequest',
      currency: NA, period: 'snapshot', timeZone: TZ, freshness: 'request_time',
      scope: 'flag approval backlog',
      limitations: 'Not money',
      evidence: 'BUILT', unit: 'count',
    },
  ];
}

/** FIN-02 KPIs that must appear as unavailable until a reliable SoT exists (beyond subscription movement already listed in billing projection). */
export function unavailableFin02Kpis(): UnavailableKpiSpec[] {
  return [
    {
      key: 'financial.marginPct',
      reasonCode: 'NO_COGS_SOR',
      note: 'Margin only where COGS is defensible',
      limitation: 'Marketplace has no COGS ledger for platform margin',
      unit: 'percent',
    },
    {
      key: 'orgs.standaloneVsConnected',
      reasonCode: 'NO_IDENTITY_PARTNER_JOIN',
      note: 'Standalone vs connected needs MasterOrganization⨝PartnerConnection',
      limitation: 'Keep identityActive and partnerLive as separate measured series',
      unit: 'count',
    },
    {
      key: 'customer.retentionPct',
      reasonCode: 'NO_RETENTION_COHORT_WAREHOUSE',
      note: 'True retention needs cohort warehouse',
      limitation: 'patients.returningRatePct is a booking proxy only when intelligence flag is ON',
      unit: 'percent',
    },
    {
      key: 'customer.cacMinor',
      reasonCode: 'NO_RELIABLE_CAC_INPUTS',
      note: 'CAC only where acquisition spend and new-customer SoT are reliable',
      limitation: 'Growth spend attribution incomplete for executive CAC',
      unit: 'minor',
      currency: 'EGP',
    },
    {
      key: 'customer.ltvMinor',
      reasonCode: 'NO_RELIABLE_LTV_MODEL',
      note: 'LTV only where a durable contribution model exists',
      limitation: 'No approved LTV model in Marketplace',
      unit: 'minor',
      currency: 'EGP',
    },
    {
      key: 'subscription.trialConversionPct',
      reasonCode: 'NO_STATUS_BREAKDOWN_IN_PLANS_OVERVIEW',
      note: 'Trial→paid conversion needs product billing transitions',
      limitation: 'Overview org counts have no trial/paid status',
      unit: 'percent',
    },
    {
      key: 'ops.complianceExceptions',
      reasonCode: 'NO_COMPLIANCE_REGISTER',
      note: 'Compliance exceptions need a governed register',
      limitation: 'Legal dashboard checklist is manual (not counted)',
      unit: 'count',
    },
  ];
}

export interface ExecTrendPoint {
  key: string;
  product: ExecIntelProduct;
  current: number | null;
  previous: number | null;
  delta: number | null;
  deltaPct: number | null;
  direction: 'up' | 'down' | 'flat' | 'unavailable';
  unit?: ExecIntelUnit;
  currency?: string;
}

/** Prior window of equal length ending at `from` (for period-over-period comparison). */
export function previousEqualWindow(from: Date, to: Date): { from: Date; to: Date } {
  const ms = Math.max(0, to.getTime() - from.getTime());
  return { from: new Date(from.getTime() - ms), to: new Date(from.getTime()) };
}

export function trendOf(
  key: string,
  product: ExecIntelProduct,
  current: number | null,
  previous: number | null,
  opts: { unit?: ExecIntelUnit; currency?: string } = {},
): ExecTrendPoint {
  if (current == null || previous == null) {
    return {
      key, product, current, previous, delta: null, deltaPct: null, direction: 'unavailable',
      unit: opts.unit, currency: opts.currency,
    };
  }
  const delta = current - previous;
  const deltaPct = previous === 0 ? (current === 0 ? 0 : null) : pct(delta, Math.abs(previous));
  const direction = delta > 0 ? 'up' : delta < 0 ? 'down' : 'flat';
  return {
    key, product, current, previous, delta, deltaPct, direction,
    unit: opts.unit, currency: opts.currency,
  };
}

/** Keys compared period-over-period when intelligence flag is ON. */
export const EXEC_TREND_KEYS = [
  'marketplace.gmvMinor',
  'marketplace.commissionNetMinor',
  'marketplace.refundsSettledMinor',
  'bookings.total',
  'patients.active',
  'orders.pharmacy.total',
  'subscription.cashSaasMinor',
  'business.commissionClaimsMinor',
] as const;

export type ExecTrendKey = (typeof EXEC_TREND_KEYS)[number];

export function definitionIndex(): Map<string, ExecMetricDefinition> {
  return new Map(executiveMetricDefinitions().map((d) => [d.key, d]));
}

export function builtVsUnavailableSummary(defs: readonly ExecMetricDefinition[] = executiveMetricDefinitions()) {
  const built = defs.filter((d) => d.evidence === 'BUILT').map((d) => d.key);
  const unavailable = defs.filter((d) => d.evidence === 'UNAVAILABLE').map((d) => d.key);
  return {
    built,
    unavailable,
    builtCount: built.length,
    unavailableCount: unavailable.length,
    flag: EXEC_INTELLIGENCE_ENV,
    flagDefault: 'OFF',
  };
}

/** Period label helper for comparisons payload. */
export function comparisonPeriods(period: ExecIntelPeriod, current: { from: Date; to: Date }, previous: { from: Date; to: Date }) {
  return {
    period,
    timeZone: EXEC_INTELLIGENCE_TZ,
    current: { from: current.from.toISOString(), to: current.to.toISOString() },
    previous: { from: previous.from.toISOString(), to: previous.to.toISOString() },
  };
}
