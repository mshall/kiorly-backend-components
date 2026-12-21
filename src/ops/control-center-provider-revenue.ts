/**
 * Customer Revenue Intelligence slice 1 (strategic reuse matrix row 3, PR M-1).
 *
 * Pure module (no Nest, no I/O, no clock reads, no Prisma): builds the authorized `revenue` block of Provider 360
 * from the EXISTING signed per-organisation product billing rows (`BillingSubscriptionProjection`, CLOSE-017).
 * No new ledger, no new registry, no new product read. Operational and commercial metadata only; no clinical data.
 *
 * Rules (each one is covered by an independent unit spec):
 *  - Gate: the existing finance scope BUSINESS_FINANCE (read) held through a seat in force, plus assignment-preserving
 *    ABAC (one seat must cover organisation + tenant + country + vertical together; seats never cross-multiply).
 *  - Contracted MRR (`saas.mrr.contracted`, ARR = 12 x MRR): ACTIVE rows with an authoritative amount and currency only.
 *    PAST_DUE / GRACE / READ_ONLY are reported separately as at-risk (NEEDS_FOUNDER: catalogue section 3.2 open decision;
 *    the conservative choice is applied). TRIALING / CANCELLED / SUSPENDED / UNKNOWN never carry MRR.
 *  - Minor units, original currency preserved, totals per currency, never a cross-currency sum.
 *  - Missing data is never zero: absent values are `null` with a state and reason code.
 *  - Block status VERIFIED / STALE / PARTIAL / UNAVAILABLE with explicit source freshness.
 *  - Expansion opportunities are deterministic rules over the same rows, labelled POTENTIAL, never contracted.
 *  - AI excluded.
 */
import { assignmentCoversProduct, isAssignmentEffective, type RoleAssignment } from '../auth/assignments-public';
import { canFinance } from '../auth/auth-public';
import { SCOPE_ANY, ownershipList } from '../common/assignment-scoped-query';
import type {
  BillingSourceFreshness,
  BillingSubscriptionProjection,
  BillingSubscriptionStatus,
  BillingVertical,
} from './billing-read-contracts';
import type { PartnerReadKind } from './partner-read-contracts';

export const PROV_REVENUE_ENV = 'CONTROL_CENTER_PROVIDER_REVENUE_ENABLED';
export const PROV_REVENUE_SCHEMA = 'kiorly.provider-revenue.v1' as const;
export const PROV_REVENUE_METRIC_MRR = 'saas.mrr.contracted' as const;
export const PROV_REVENUE_METRIC_ARR = 'saas.arr.contracted' as const;

/** OFF by default; additive to Provider 360 (which has its own flag). */
export function providerRevenueEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env[PROV_REVENUE_ENV] ?? '').trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'on';
}

/** PROPOSED_DEFAULT: a snapshot older than 24 hours is STALE. Founder to confirm with the catalogue. */
export const PROV_REVENUE_STALE_AFTER_MS = 24 * 60 * 60 * 1000;

export const PROV_REVENUE_STATUSES = ['VERIFIED', 'STALE', 'PARTIAL', 'UNAVAILABLE'] as const;
export type ProvRevenueStatus = (typeof PROV_REVENUE_STATUSES)[number];

/**
 * NEEDS_FOUNDER (catalogue section 3.2, `saas.mrr.contracted`): whether PAST_DUE, GRACE and READ_ONLY count as paid MRR.
 * Conservative choice applied until the founder decides: ACTIVE only; the other three are reported separately as at-risk.
 */
export const PROV_REVENUE_DEFINITION = {
  metricKey: PROV_REVENUE_METRIC_MRR,
  paidMrrStatuses: ['ACTIVE'] as readonly BillingSubscriptionStatus[],
  atRiskStatuses: ['PAST_DUE', 'GRACE', 'READ_ONLY'] as readonly BillingSubscriptionStatus[],
  founderDecision: 'NEEDS_FOUNDER' as const,
  decisionNote:
    'Open founder decision: do PAST_DUE, GRACE and READ_ONLY count as paid MRR? Conservative choice applied: only ACTIVE counts; the other three are reported separately as at-risk and never added to paid MRR.',
  arrFormula: 'ARR = 12 x contracted MRR, per currency',
  mrrFormula:
    'Sum of monthly-equivalent contractedRecurringMinor of ACTIVE rows with revenueKind contracted_authoritative, per currency; trials, one-time fees, usage, tax, add-ons and estimates excluded',
  evidenceLabel: 'FIXTURE_TESTED' as const,
};

// ───────────── authorization (finance scope + assignment-preserving ABAC) ─────────────

export type RevenuePrincipal = {
  roles: readonly string[];
  /** Structured seats. Undefined = legacy flat roles (market scoping happens upstream); `[]` = no seat in force. */
  assignments?: readonly RoleAssignment[] | null;
};

export interface RevenueOrgRef {
  orgRef: string;
  market: string;
  canonicalOrgId: string | null;
  /** Product / vertical of the organisation as Provider 360 knows it (CLINIC, NURSE, PHARMACY, LAB, DENTAL, RADIOLOGY). */
  product: string | null;
}

export type RevenueDenialReason =
  | 'NO_FINANCE_SCOPE'
  | 'NO_EFFECTIVE_SEAT'
  | 'MARKET_OUT_OF_SCOPE'
  | 'ORG_OUT_OF_SCOPE'
  | 'PRODUCT_OUT_OF_SCOPE';

export type RevenueAuthorization =
  | { allow: true; rowAllowed: (row: Pick<BillingSubscriptionProjection, 'country' | 'vertical'>) => boolean }
  | { allow: false; reason: RevenueDenialReason };

const upper = (s: string | null | undefined): string => (s ?? '').trim().toUpperCase();

/** Door verticals an organisation of this product may own rows in (Clinic doors also carry Nursing, as in pickOrgSubscriptionProjection). */
export function revenueVerticalsOfProduct(product: string | null | undefined): BillingVertical[] {
  const p = upper(product);
  if (p === 'NURSE' || p === 'NURSING') return ['NURSING'];
  if (p === 'CLINIC') return ['CLINIC', 'NURSING'];
  if (p === 'PHARMACY' || p === 'LAB' || p === 'DENTAL' || p === 'RADIOLOGY') return [p];
  return [];
}

export function revenueDoorKind(product: string | null | undefined): PartnerReadKind | null {
  const p = upper(product);
  if (p === 'CLINIC' || p === 'NURSE' || p === 'NURSING') return 'clinic';
  if (p === 'PHARMACY') return 'pharmacy';
  if (p === 'LAB') return 'lab';
  if (p === 'DENTAL') return 'dental';
  if (p === 'RADIOLOGY') return 'radiology';
  return null;
}

type SeatCheck = { ok: true } | { ok: false; reason: RevenueDenialReason };

/** One seat covers org + tenant + country + vertical (the row dimensions, when given) all at once. */
function seatCovers(
  seat: RoleAssignment,
  org: RevenueOrgRef,
  row: { country: string | null; verticals: readonly string[] },
): SeatCheck {
  if (!canFinance([seat.role], 'BUSINESS_FINANCE', 'read') || !assignmentCoversProduct(seat, 'business')) {
    return { ok: false, reason: 'NO_FINANCE_SCOPE' };
  }
  const countries = (seat.countries ?? []).map(upper);
  const wantCountries = [upper(org.market), ...(row.country ? [upper(row.country)] : [])];
  if (!wantCountries.every((c) => countries.includes(SCOPE_ANY) || countries.includes(c))) {
    return { ok: false, reason: 'MARKET_OUT_OF_SCOPE' };
  }
  const orgs = ownershipList(seat.organizations, 'organization');
  const tenants = ownershipList(seat.tenants, 'tenant');
  if (orgs && !(org.canonicalOrgId && orgs.includes(org.canonicalOrgId.trim()))) return { ok: false, reason: 'ORG_OUT_OF_SCOPE' };
  if (tenants && !tenants.includes(org.orgRef.trim())) return { ok: false, reason: 'ORG_OUT_OF_SCOPE' };
  const verts = (seat.verticals ?? []).map((v) => v.trim().toLowerCase());
  const vertRestricted = verts.length > 0 && !verts.includes(SCOPE_ANY);
  if (vertRestricted && !row.verticals.some((v) => verts.includes(v.toLowerCase()))) {
    return { ok: false, reason: 'PRODUCT_OUT_OF_SCOPE' };
  }
  return { ok: true };
}

/**
 * Decide who may see an organisation's revenue block. Never a grant on its own: Provider 360 scope (organisation
 * resolution, 404 out of scope) has already run; this adds the finance scope and the row-level tuple.
 */
export function authorizeRevenueView(
  principal: RevenuePrincipal,
  org: RevenueOrgRef,
  now: Date = new Date(),
): RevenueAuthorization {
  const orgVerticals = revenueVerticalsOfProduct(org.product);
  if (principal.assignments == null) {
    // Legacy flat roles: finance scope by role; market/org scoping was applied by the caller (CS scope).
    if (!canFinance(principal.roles, 'BUSINESS_FINANCE', 'read')) return { allow: false, reason: 'NO_FINANCE_SCOPE' };
    return { allow: true, rowAllowed: () => true };
  }
  const held = new Set(principal.roles);
  const seats = principal.assignments.filter((a) => held.has(a.role) && isAssignmentEffective(a, now));
  if (!seats.length) return { allow: false, reason: 'NO_EFFECTIVE_SEAT' };
  const orgLevel = seats.map((s) => seatCovers(s, org, { country: null, verticals: orgVerticals }));
  if (!orgLevel.some((c) => c.ok)) {
    // Most informative reason: the one a seat that holds the finance scope failed on.
    const scoped = orgLevel.filter((c): c is { ok: false; reason: RevenueDenialReason } => !c.ok && c.reason !== 'NO_FINANCE_SCOPE');
    return { allow: false, reason: scoped[0]?.reason ?? 'NO_FINANCE_SCOPE' };
  }
  return {
    allow: true,
    rowAllowed: (row) => seats.some((s) => seatCovers(s, org, { country: row.country, verticals: [row.vertical] }).ok),
  };
}

// ───────────── source normalisation ─────────────

export interface RevenueSourceRead {
  /** False when the door was unconfigured / unreachable / invalid. */
  ok: boolean;
  reasonCode: string | null;
  freshness: BillingSourceFreshness;
  fetchedAt: string | null;
  /** Snapshot envelope asOf. */
  asOf: string | null;
  rows: readonly BillingSubscriptionProjection[];
  droppedRows: number;
  /** The product declared it has no SaaS billing SoR (nothing to sum, not zero). */
  noBillingSor: boolean;
}

export const unavailableRevenueSource = (reasonCode: string): RevenueSourceRead => ({
  ok: false, reasonCode, freshness: 'unavailable', fetchedAt: null, asOf: null, rows: [], droppedRows: 0, noBillingSor: false,
});

/** Rows of one organisation: match by canonical org id only (never by name, never by subscription id), same market, right vertical. */
export function rowsForOrganisation(
  org: RevenueOrgRef,
  rows: readonly BillingSubscriptionProjection[],
): BillingSubscriptionProjection[] {
  const want = new Set([org.canonicalOrgId, org.orgRef].map((x) => (x ?? '').trim()).filter(Boolean));
  const verticals = revenueVerticalsOfProduct(org.product);
  return rows.filter((r) => {
    if (r.schema !== 'kiorly.billing-subscription-projection.v1') return false;
    if (!r.canonicalOrgId || !want.has(r.canonicalOrgId.trim())) return false;
    if (!verticals.includes(r.vertical)) return false;
    return !r.country || upper(r.country) === upper(org.market);
  });
}

// ───────────── per-row projection ─────────────

export type RevenueRowStatus = 'VERIFIED' | 'PARTIAL';
export type RevenueMrrClass = 'PAID' | 'AT_RISK' | 'EXCLUDED';

export interface RevenueDiscountView {
  state: 'REPORTED' | 'NOT_REPORTED';
  items: Array<{ code: string; amountMinor: number | null; note: string }>;
  /** Sum of items with a known amount; null when not reported or any amount is unknown. Never zero by default. */
  totalMinor: number | null;
}

export interface RevenueInvoiceView {
  /** The product row carries invoice references only (no per-invoice status or amount in the v1 contract). */
  state: 'REFERENCED' | 'NOT_REPORTED';
  refs: string[];
  outstandingAmountMinor: null;
  outstandingState: 'UNAVAILABLE';
  outstandingReasonCode: 'INVOICE_STATUS_NOT_IN_CONTRACT';
}

export interface RevenueSubscriptionView {
  subscriptionId: string | null;
  product: string;
  vertical: BillingVertical;
  subscriptionStatus: BillingSubscriptionStatus;
  currency: string | null;
  billingInterval: string;
  /** Monthly-equivalent contracted recurring as reported (minor units); null when not authoritative. */
  contractedRecurringMinor: number | null;
  mrrClass: RevenueMrrClass;
  /** Active on a free plan (authoritative amount zero): shown as Not counted as MRR, never as a paid subscription. */
  freePlan: boolean;
  /** Counted in paid MRR (ACTIVE and authoritative). */
  paidMrrMinor: number | null;
  /** Counted as at-risk (PAST_DUE / GRACE / READ_ONLY and authoritative). */
  atRiskMrrMinor: number | null;
  renewalAt: string | null;
  renewalState: 'KNOWN' | 'NOT_REPORTED';
  trialEndsAt: string | null;
  discount: RevenueDiscountView;
  invoices: RevenueInvoiceView;
  rowStatus: RevenueRowStatus;
  rowReasons: string[];
  asOf: string;
  sourceFreshness: BillingSourceFreshness;
}

function discountView(row: BillingSubscriptionProjection): RevenueDiscountView {
  if (!row.discounts) return { state: 'NOT_REPORTED', items: [], totalMinor: null };
  const items = row.discounts.map((d) => ({ code: d.code, amountMinor: d.amountMinor, note: d.note }));
  const known = items.every((i) => i.amountMinor != null);
  const total = known ? items.reduce((s, i) => s + (i.amountMinor as number), 0) : null;
  return { state: 'REPORTED', items, totalMinor: total };
}

function invoiceView(row: BillingSubscriptionProjection): RevenueInvoiceView {
  return {
    state: row.invoiceRefs ? 'REFERENCED' : 'NOT_REPORTED',
    refs: row.invoiceRefs ? [...row.invoiceRefs] : [],
    outstandingAmountMinor: null,
    outstandingState: 'UNAVAILABLE',
    outstandingReasonCode: 'INVOICE_STATUS_NOT_IN_CONTRACT',
  };
}

const isAuthoritative = (r: BillingSubscriptionProjection): boolean =>
  r.revenueKind === 'contracted_authoritative' && r.authority === 'authoritative'
  && r.contractedRecurringMinor != null && !!r.currency;

export function subscriptionView(row: BillingSubscriptionProjection): RevenueSubscriptionView {
  const reasons: string[] = [];
  const auth = isAuthoritative(row);
  if (!auth) reasons.push(row.revenueKind === 'contracted_authoritative' ? 'AMOUNT_OR_CURRENCY_MISSING' : 'NOT_AUTHORITATIVE');
  if (!row.renewalAt) reasons.push('RENEWAL_NOT_REPORTED');
  if (auth && row.contractedRecurringMinor === 0 && PROV_REVENUE_DEFINITION.paidMrrStatuses.includes(row.subscriptionStatus)) reasons.push('FREE_PLAN_NOT_PAID');
  const paidStatuses = PROV_REVENUE_DEFINITION.paidMrrStatuses;
  const riskStatuses = PROV_REVENUE_DEFINITION.atRiskStatuses;
  const amount = auth ? row.contractedRecurringMinor : null;
  // WS-C: a free plan (authoritative amount zero) is active but is neither paid MRR nor a paid subscription.
  const isFree = auth && paidStatuses.includes(row.subscriptionStatus) && row.contractedRecurringMinor === 0;
  const isPaid = auth && !isFree && paidStatuses.includes(row.subscriptionStatus);
  const isRisk = auth && riskStatuses.includes(row.subscriptionStatus) && row.contractedRecurringMinor !== 0;
  return {
    subscriptionId: row.subscriptionId,
    product: row.product,
    vertical: row.vertical,
    subscriptionStatus: row.subscriptionStatus,
    currency: row.currency,
    billingInterval: row.billingInterval,
    contractedRecurringMinor: amount,
    mrrClass: isPaid ? 'PAID' : isRisk ? 'AT_RISK' : 'EXCLUDED',
    freePlan: isFree,
    paidMrrMinor: isPaid ? amount : null,
    atRiskMrrMinor: isRisk ? amount : null,
    renewalAt: row.renewalAt,
    renewalState: row.renewalAt ? 'KNOWN' : 'NOT_REPORTED',
    trialEndsAt: row.trialEndsAt,
    discount: discountView(row),
    invoices: invoiceView(row),
    // Renewal absence alone does not make the money figures partial; amount/authority does.
    rowStatus: auth ? 'VERIFIED' : 'PARTIAL',
    rowReasons: reasons,
    asOf: row.asOf,
    sourceFreshness: row.sourceFreshness,
  };
}

// ───────────── totals (per currency, never mixed) ─────────────

export interface RevenueCurrencyTotals {
  currency: string;
  paidMrrMinor: number;
  paidArrMinor: number;
  atRiskMrrMinor: number;
  atRiskArrMinor: number;
  paidSubscriptions: number;
  atRiskSubscriptions: number;
}

export function totalsByCurrency(views: readonly RevenueSubscriptionView[]): RevenueCurrencyTotals[] {
  const map = new Map<string, RevenueCurrencyTotals>();
  const cell = (c: string) => {
    let t = map.get(c);
    if (!t) {
      t = { currency: c, paidMrrMinor: 0, paidArrMinor: 0, atRiskMrrMinor: 0, atRiskArrMinor: 0, paidSubscriptions: 0, atRiskSubscriptions: 0 };
      map.set(c, t);
    }
    return t;
  };
  for (const v of views) {
    if (!v.currency) continue;
    if (v.paidMrrMinor != null) {
      const t = cell(v.currency);
      t.paidMrrMinor += v.paidMrrMinor;
      t.paidArrMinor += 12 * v.paidMrrMinor;
      t.paidSubscriptions += 1;
    }
    if (v.atRiskMrrMinor != null) {
      const t = cell(v.currency);
      t.atRiskMrrMinor += v.atRiskMrrMinor;
      t.atRiskArrMinor += 12 * v.atRiskMrrMinor;
      t.atRiskSubscriptions += 1;
    }
  }
  return [...map.values()].sort((a, b) => a.currency.localeCompare(b.currency));
}

// ───────────── expansion opportunities (deterministic, explainable, POTENTIAL only) ─────────────

export type RevenueOpportunityRule = 'TRIAL_CONVERSION' | 'PRODUCT_REPORTED_EXPANSION' | 'AT_RISK_RECOVERY';

export interface RevenueOpportunity {
  ruleId: RevenueOpportunityRule;
  subscriptionId: string | null;
  product: string;
  /** Always POTENTIAL; never contracted and never added to MRR. */
  label: 'POTENTIAL';
  contracted: false;
  potentialMonthlyMinor: number;
  currency: string;
  eligibilityBasis: string;
  basisFields: Record<string, string | number | null>;
}

/**
 * Rules (all over the already-authorized rows; no new data, no scoring, no AI):
 *  - TRIAL_CONVERSION: status TRIALING with an authoritative plan amount; potential = that monthly amount.
 *  - PRODUCT_REPORTED_EXPANSION: the product reports cancelExpandContract.expansionMinor > 0 on a paid or at-risk row.
 *  - AT_RISK_RECOVERY: status PAST_DUE / GRACE / READ_ONLY with an authoritative amount; potential = amount that would
 *    return to paid MRR if recovered (retention, not new revenue).
 */
export function expansionOpportunities(rows: readonly BillingSubscriptionProjection[]): RevenueOpportunity[] {
  const out: RevenueOpportunity[] = [];
  for (const r of rows) {
    if (!r.currency) continue;
    const base = { subscriptionId: r.subscriptionId, product: r.product, label: 'POTENTIAL' as const, contracted: false as const, currency: r.currency };
    if (r.subscriptionStatus === 'TRIALING' && isAuthoritative(r) && (r.contractedRecurringMinor as number) > 0) {
      out.push({
        ...base,
        ruleId: 'TRIAL_CONVERSION',
        potentialMonthlyMinor: r.contractedRecurringMinor as number,
        eligibilityBasis: 'Subscription is TRIALING and the product reports an authoritative plan amount; potential is that plan amount if the trial converts.',
        basisFields: { subscriptionStatus: r.subscriptionStatus, trialEndsAt: r.trialEndsAt, planAmountMinor: r.contractedRecurringMinor },
      });
    }
    const exp = r.cancelExpandContract?.expansionMinor ?? null;
    const paidOrRisk = [...PROV_REVENUE_DEFINITION.paidMrrStatuses, ...PROV_REVENUE_DEFINITION.atRiskStatuses].includes(r.subscriptionStatus);
    if (exp != null && exp > 0 && paidOrRisk) {
      out.push({
        ...base,
        ruleId: 'PRODUCT_REPORTED_EXPANSION',
        potentialMonthlyMinor: exp,
        eligibilityBasis: 'The product itself reports an expansion amount on a live subscription; shown as reported, not as contracted.',
        basisFields: { subscriptionStatus: r.subscriptionStatus, expansionMinor: exp },
      });
    }
    if (PROV_REVENUE_DEFINITION.atRiskStatuses.includes(r.subscriptionStatus) && isAuthoritative(r) && (r.contractedRecurringMinor as number) > 0) {
      out.push({
        ...base,
        ruleId: 'AT_RISK_RECOVERY',
        potentialMonthlyMinor: r.contractedRecurringMinor as number,
        eligibilityBasis: 'Subscription is PAST_DUE, GRACE or READ_ONLY with an authoritative amount; potential is the amount at risk of leaving paid MRR, if recovered.',
        basisFields: { subscriptionStatus: r.subscriptionStatus, atRiskAmountMinor: r.contractedRecurringMinor },
      });
    }
  }
  const order: Record<RevenueOpportunityRule, number> = { TRIAL_CONVERSION: 0, PRODUCT_REPORTED_EXPANSION: 1, AT_RISK_RECOVERY: 2 };
  return out.sort(
    (a, b) =>
      order[a.ruleId] - order[b.ruleId]
      || a.currency.localeCompare(b.currency)
      || b.potentialMonthlyMinor - a.potentialMonthlyMinor
      || (a.subscriptionId ?? '').localeCompare(b.subscriptionId ?? ''),
  );
}

// ───────────── the block ─────────────

export interface ProviderRevenueBlock {
  schema: typeof PROV_REVENUE_SCHEMA;
  status: ProvRevenueStatus;
  statusReasons: string[];
  metric: { mrrKey: typeof PROV_REVENUE_METRIC_MRR; arrKey: typeof PROV_REVENUE_METRIC_ARR; revenueKind: 'contracted_authoritative'; unit: 'minor'; currencyRule: 'ORIGINAL_PER_CURRENCY_NO_CONVERSION' };
  definition: typeof PROV_REVENUE_DEFINITION;
  source: {
    door: PartnerReadKind | null;
    freshness: BillingSourceFreshness;
    asOf: string | null;
    fetchedAt: string | null;
    ageSeconds: number | null;
    staleAfterSeconds: number;
    reasonCode: string | null;
  };
  /** Null (never zero) when the status is UNAVAILABLE or the organisation has no row. */
  totalsByCurrency: RevenueCurrencyTotals[] | null;
  subscriptions: RevenueSubscriptionView[];
  opportunities: RevenueOpportunity[];
  opportunityNote: string;
  /** What each figure IS (WS-C): calculated from authoritative contracted rows, estimated, forecast (potential) or realized (cash). Realized is never inferred. */
  figures: ProviderRevenueFigures;
  /** Month-end history of this organisation's contracted MRR from captured snapshots; NONE_CAPTURED is not zero. */
  history: ProviderRevenueHistory;
  privacy: 'COMMERCIAL_METADATA_ONLY';
  clinical: 'DENIED';
}

export type FigureBasis = 'CALCULATED' | 'ESTIMATED' | 'FORECAST' | 'REALIZED';
export interface ProviderRevenueFigures {
  contractedMrr: { basis: 'CALCULATED'; note: string };
  contractedArr: { basis: 'CALCULATED'; note: string };
  atRiskMrr: { basis: 'CALCULATED'; note: string };
  opportunities: { basis: 'FORECAST'; note: string };
  estimatedRows: { basis: 'ESTIMATED'; count: number; note: string };
  realizedRevenue: { basis: 'REALIZED'; state: 'UNAVAILABLE'; reasonCode: 'NO_REALIZED_REVENUE_IN_BILLING_CONTRACT'; note: string };
}
export interface ProviderRevenueHistoryPeriod { period: string; status: string; currency: string | null; contractedMonthlyMinor: number | null; basis: 'CALCULATED' | 'ESTIMATED' | 'UNAVAILABLE'; subscriptionKey: string }
export type ProviderRevenueHistory =
  | { state: 'NONE_CAPTURED'; periods: []; note: string }
  | { state: 'AVAILABLE'; periods: ProviderRevenueHistoryPeriod[]; note: string };

export function figuresFor(views: readonly RevenueSubscriptionView[]): ProviderRevenueFigures {
  return {
    contractedMrr: { basis: 'CALCULATED', note: 'Monthly-equivalent contracted recurring amount of ACTIVE subscriptions, from the product billing system of record. Not cash received.' },
    contractedArr: { basis: 'CALCULATED', note: '12 x contracted MRR, an annualised view, not the value of a signed multi-year contract.' },
    atRiskMrr: { basis: 'CALCULATED', note: 'Same calculation over PAST_DUE, GRACE and READ_ONLY rows; never added to paid MRR.' },
    opportunities: { basis: 'FORECAST', note: 'Potential only: deterministic rules, no probability, never contracted.' },
    estimatedRows: { basis: 'ESTIMATED', count: views.filter((v) => v.rowStatus === 'PARTIAL').length, note: 'Rows without an authoritative amount are listed but carry no MRR.' },
    realizedRevenue: { basis: 'REALIZED', state: 'UNAVAILABLE', reasonCode: 'NO_REALIZED_REVENUE_IN_BILLING_CONTRACT', note: 'Invoice status and amounts paid are not in the v1 billing projection, so cash actually collected is not shown and is never derived from MRR.' },
  };
}

/** History rows (one organisation, any number of months) to the block's history. Coverage markers and rows of other organisations are ignored by the caller. */
export function historyFrom(rows: ReadonlyArray<{ period: string; subscriptionKey: string; status: string; currency: string | null; contractedMonthlyMinor: bigint | null; basis: string }> | null): ProviderRevenueHistory {
  if (!rows || !rows.length) return { state: 'NONE_CAPTURED', periods: [], note: 'No month-end snapshot has been captured for this organisation yet. Absence of history is not zero revenue.' };
  const periods = rows
    .map((r) => ({ period: r.period, status: r.status, currency: r.currency, contractedMonthlyMinor: r.contractedMonthlyMinor == null ? null : Number(r.contractedMonthlyMinor), basis: r.basis as ProviderRevenueHistoryPeriod['basis'], subscriptionKey: r.subscriptionKey }))
    .sort((a, b) => a.period.localeCompare(b.period) || a.subscriptionKey.localeCompare(b.subscriptionKey));
  return { state: 'AVAILABLE', periods, note: 'Last captured state of each month, from the same signed billing reads. Months before the first capture are not backfilled.' };
}

const NO_HISTORY: ProviderRevenueHistory = { state: 'NONE_CAPTURED', periods: [], note: 'History is not loaded for this view.' };

const OPPORTUNITY_NOTE = 'Opportunities are POTENTIAL revenue from deterministic rules over the rows above. They are not contracted, are not added to MRR or ARR, and carry no probability.';

function blockBase(door: PartnerReadKind | null, src: RevenueSourceRead, now: Date): ProviderRevenueBlock['source'] {
  const ref = src.asOf ?? src.fetchedAt;
  const ageMs = ref ? now.getTime() - Date.parse(ref) : null;
  return {
    door,
    freshness: src.freshness,
    asOf: src.asOf,
    fetchedAt: src.fetchedAt,
    ageSeconds: ageMs == null || !Number.isFinite(ageMs) ? null : Math.max(0, Math.floor(ageMs / 1000)),
    staleAfterSeconds: PROV_REVENUE_STALE_AFTER_MS / 1000,
    reasonCode: src.reasonCode,
  };
}

function emptyBlock(
  door: PartnerReadKind | null, src: RevenueSourceRead, now: Date, status: ProvRevenueStatus, reasons: string[],
): ProviderRevenueBlock {
  return {
    schema: PROV_REVENUE_SCHEMA,
    status,
    statusReasons: reasons,
    metric: { mrrKey: PROV_REVENUE_METRIC_MRR, arrKey: PROV_REVENUE_METRIC_ARR, revenueKind: 'contracted_authoritative', unit: 'minor', currencyRule: 'ORIGINAL_PER_CURRENCY_NO_CONVERSION' },
    definition: PROV_REVENUE_DEFINITION,
    source: blockBase(door, src, now),
    totalsByCurrency: null,
    subscriptions: [],
    opportunities: [],
    opportunityNote: OPPORTUNITY_NOTE,
    figures: figuresFor([]),
    history: NO_HISTORY,
    privacy: 'COMMERCIAL_METADATA_ONLY',
    clinical: 'DENIED',
  };
}

/**
 * Build the revenue block from an already-authorized source read.
 * Status precedence: UNAVAILABLE > STALE > PARTIAL > VERIFIED (all reasons are listed).
 */
export function buildProviderRevenueBlock(input: {
  org: RevenueOrgRef;
  source: RevenueSourceRead | null;
  auth: Extract<RevenueAuthorization, { allow: true }>;
  now: Date;
  history?: ProviderRevenueHistory;
}): ProviderRevenueBlock {
  const { org, now } = input;
  const door = revenueDoorKind(org.product);
  if (!door) return emptyBlock(null, unavailableRevenueSource('NO_BILLING_DOOR_FOR_PRODUCT'), now, 'UNAVAILABLE', ['NO_BILLING_DOOR_FOR_PRODUCT']);
  const src = input.source ?? unavailableRevenueSource('NOT_CONFIGURED');
  if (!src.ok) return emptyBlock(door, src, now, 'UNAVAILABLE', [src.reasonCode ?? 'SOURCE_UNAVAILABLE']);
  if (src.noBillingSor) return emptyBlock(door, src, now, 'UNAVAILABLE', ['NO_SAAS_BILLING_SOR']);

  const mine = rowsForOrganisation(org, src.rows).filter((r) => input.auth.rowAllowed(r));
  if (!mine.length) {
    const reasons = ['NO_SUBSCRIPTION_ROW_FOR_ORG'];
    return emptyBlock(door, src, now, 'UNAVAILABLE', reasons);
  }
  const views = mine.map(subscriptionView).sort((a, b) => (a.subscriptionId ?? '').localeCompare(b.subscriptionId ?? '') || a.product.localeCompare(b.product));

  const reasons: string[] = [];
  const asOfMs = src.asOf ? Date.parse(src.asOf) : NaN;
  const old = !Number.isFinite(asOfMs) || now.getTime() - asOfMs > PROV_REVENUE_STALE_AFTER_MS;
  let stale = false;
  if (src.freshness === 'cached_stale_ok') { stale = true; reasons.push('SOURCE_CACHED_STALE'); }
  if (src.freshness === 'unknown') { stale = true; reasons.push('SOURCE_FRESHNESS_UNKNOWN'); }
  if (old) { stale = true; reasons.push(Number.isFinite(asOfMs) ? 'SNAPSHOT_OLDER_THAN_THRESHOLD' : 'SNAPSHOT_AS_OF_MISSING'); }
  let partial = false;
  if (src.droppedRows > 0) { partial = true; reasons.push('ROWS_DROPPED_SCHEMA'); }
  if (views.some((v) => v.rowStatus === 'PARTIAL')) { partial = true; reasons.push('ROW_NOT_AUTHORITATIVE_OR_AMOUNT_MISSING'); }
  const status: ProvRevenueStatus = stale ? 'STALE' : partial ? 'PARTIAL' : 'VERIFIED';

  return {
    schema: PROV_REVENUE_SCHEMA,
    status,
    statusReasons: reasons,
    metric: { mrrKey: PROV_REVENUE_METRIC_MRR, arrKey: PROV_REVENUE_METRIC_ARR, revenueKind: 'contracted_authoritative', unit: 'minor', currencyRule: 'ORIGINAL_PER_CURRENCY_NO_CONVERSION' },
    definition: PROV_REVENUE_DEFINITION,
    source: blockBase(door, src, now),
    totalsByCurrency: totalsByCurrency(views),
    subscriptions: views,
    opportunities: expansionOpportunities(mine),
    opportunityNote: OPPORTUNITY_NOTE,
    figures: figuresFor(views),
    history: input.history ?? NO_HISTORY,
    privacy: 'COMMERCIAL_METADATA_ONLY',
    clinical: 'DENIED',
  };
}
