/**
 * Revenue feed for unit economics (Workstream C, 17 Dec 2026). Pure: no Nest, no Prisma, no I/O, no clock reads.
 *
 * Turns the AUTHORITATIVE sources into `RevenueLine`s for the contribution view:
 *  - SaaS: per-subscription rows of the signed product billing reads (BillingSubscriptionProjection). Only ACTIVE rows with revenueKind
 *    contracted_authoritative carry SAAS_CONTRACTED revenue (the same conservative definition as Provider 360 revenue, PROV_REVENUE_DEFINITION);
 *    PAST_DUE / GRACE / READ_ONLY are reported as at-risk and never added; TRIALING becomes a TRIAL line (excluded by the view, never paid).
 *  - Marketplace commission: net of the MarketplaceCommissionAccrual rows of the period (refund rows are negative), per currency.
 *  - Nothing else is revenue. GMV is not fed. A client body is never trusted as revenue.
 * Duplicate rows (the same subscription returned by more than one market read, because rows without a country match every market) are collapsed
 * BEFORE summing; the number dropped is reported. An unreachable product, a vertical without a billing SoR or a paid row without an amount make the
 * result incomplete (revenue is then a lower bound and contribution is UNAVAILABLE), never a zero.
 */
import type { BillingSubscriptionProjection, BillingVertical } from './billing-read-contracts';
import type { RevenueLine } from './control-center-contribution';
import { PROV_REVENUE_DEFINITION } from './control-center-provider-revenue';

export type RevenueFeedBasis = 'CALCULATED_CONTRACTED' | 'SNAPSHOT_HISTORY' | 'ACCRUED_COMMISSION';
export type RevenueFeedStatus = 'COMPLETE' | 'PARTIAL' | 'UNAVAILABLE';

export interface VerticalCoverage {
  vertical: BillingVertical;
  state: 'ok' | 'unavailable' | 'no_billing_sor';
  reasonCode: string | null;
}

export interface SnapshotRow {
  subscriptionKey: string;
  canonicalOrgId: string | null;
  vertical: string;
  status: string;
  currency: string | null;
  contractedMonthlyMinor: bigint | null;
  basis: 'CALCULATED' | 'ESTIMATED' | 'UNAVAILABLE';
}

export interface CommissionRow { currency: string; commissionMinor: number; eventKey: string }

export const subscriptionKey = (r: Pick<BillingSubscriptionProjection, 'subscriptionId' | 'canonicalOrgId' | 'vertical' | 'product'>): string =>
  r.subscriptionId ? `sub:${r.subscriptionId}` : `org:${r.canonicalOrgId ?? 'unknown'}|${r.vertical}|${r.product}`;

/** Collapse repeats of one subscription; the row with the latest asOf wins. */
export function dedupeSubscriptionRows(rows: readonly BillingSubscriptionProjection[]): { rows: BillingSubscriptionProjection[]; duplicatesDropped: number } {
  const by = new Map<string, BillingSubscriptionProjection>();
  let dropped = 0;
  for (const r of rows) {
    const k = subscriptionKey(r);
    const prev = by.get(k);
    if (!prev) { by.set(k, r); continue; }
    dropped++;
    if (Date.parse(r.asOf) > Date.parse(prev.asOf)) by.set(k, r);
  }
  return { rows: [...by.values()], duplicatesDropped: dropped };
}

const isAuthoritative = (r: BillingSubscriptionProjection): boolean =>
  r.revenueKind === 'contracted_authoritative' && r.authority === 'authoritative' && r.contractedRecurringMinor != null && !!r.currency;

export interface SaasFeed {
  lines: RevenueLine[];
  atRiskMrrMinorByCurrency: Record<string, bigint>;
  activeSubscriptions: number;
  paidWithoutAmount: number;
  duplicatesDropped: number;
}

/** Live billing rows to revenue lines for the CURRENT period. */
export function saasLinesFromRows(period: string, rawRows: readonly BillingSubscriptionProjection[]): SaasFeed {
  const { rows, duplicatesDropped } = dedupeSubscriptionRows(rawRows);
  const lines: RevenueLine[] = [];
  const atRisk: Record<string, bigint> = {};
  let active = 0; let missing = 0;
  for (const r of rows) {
    const key = subscriptionKey(r);
    if (r.subscriptionStatus === 'TRIALING') {
      if (isAuthoritative(r)) lines.push({ stream: 'TRIAL', amountMinor: BigInt(r.contractedRecurringMinor as number), currency: r.currency as string, period, product: r.vertical, sourceRef: key });
      continue;
    }
    const paid = PROV_REVENUE_DEFINITION.paidMrrStatuses.includes(r.subscriptionStatus);
    const risk = PROV_REVENUE_DEFINITION.atRiskStatuses.includes(r.subscriptionStatus);
    if (!paid && !risk) continue; // CANCELLED, SUSPENDED, UNKNOWN, UNAVAILABLE: no revenue and no hole
    if (!isAuthoritative(r)) { missing++; continue; }
    if (risk) { atRisk[r.currency as string] = (atRisk[r.currency as string] ?? 0n) + BigInt(r.contractedRecurringMinor as number); continue; }
    active++;
    lines.push({ stream: 'SAAS_CONTRACTED', amountMinor: BigInt(r.contractedRecurringMinor as number), currency: r.currency as string, period, product: r.vertical, sourceRef: key, revenueKind: 'contracted_authoritative' });
  }
  return { lines, atRiskMrrMinorByCurrency: atRisk, activeSubscriptions: active, paidWithoutAmount: missing, duplicatesDropped };
}

/** History rows of a closed period to revenue lines (same definition as the live rows). */
export function saasLinesFromSnapshots(period: string, rows: readonly SnapshotRow[]): SaasFeed {
  const lines: RevenueLine[] = []; const atRisk: Record<string, bigint> = {}; let active = 0; let missing = 0;
  for (const r of rows) {
    const paid = r.status === 'ACTIVE'; const risk = ['PAST_DUE', 'GRACE', 'READ_ONLY'].includes(r.status);
    if (r.status === 'TRIALING' && r.contractedMonthlyMinor != null && r.currency) { lines.push({ stream: 'TRIAL', amountMinor: r.contractedMonthlyMinor, currency: r.currency, period, product: r.vertical, sourceRef: r.subscriptionKey }); continue; }
    if (!paid && !risk) continue;
    if (r.basis !== 'CALCULATED' || r.contractedMonthlyMinor == null || !r.currency) { missing++; continue; }
    if (risk) { atRisk[r.currency] = (atRisk[r.currency] ?? 0n) + r.contractedMonthlyMinor; continue; }
    active++;
    lines.push({ stream: 'SAAS_CONTRACTED', amountMinor: r.contractedMonthlyMinor, currency: r.currency, period, product: r.vertical, sourceRef: r.subscriptionKey, revenueKind: 'contracted_authoritative' });
  }
  return { lines, atRiskMrrMinorByCurrency: atRisk, activeSubscriptions: active, paidWithoutAmount: missing, duplicatesDropped: 0 };
}

/** Net marketplace commission per currency (refund accruals are negative). One line per currency, ref = period. */
export function commissionLines(period: string, rows: readonly CommissionRow[]): RevenueLine[] {
  const by = new Map<string, bigint>(); const seen = new Set<string>();
  for (const r of rows) {
    const k = `${r.eventKey}|${r.currency}`; if (seen.has(k)) continue; seen.add(k); // eventKey is unique per event type in storage; belt and braces
    by.set(r.currency, (by.get(r.currency) ?? 0n) + BigInt(r.commissionMinor));
  }
  return [...by.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([currency, amountMinor]) => ({
    stream: 'MARKETPLACE_COMMISSION_NET' as const, amountMinor, currency, period, sourceRef: `commission:${period}:${currency}`,
  }));
}

export interface RevenueFeedResult {
  status: RevenueFeedStatus;
  basis: RevenueFeedBasis[];
  period: string;
  source: 'LIVE_PARTNER_BILLING_READS' | 'REVENUE_SNAPSHOT_HISTORY' | 'NONE';
  asOf: string | null;
  freshness: string;
  coverage: VerticalCoverage[];
  incompleteReasons: string[];
  lines: RevenueLine[];
  atRiskMrrMinorByCurrency: Record<string, string>;
  activeSubscriptions: number | null;
  duplicatesDropped: number;
  definition: { saas: string; commission: string; notRevenue: string[] };
}

export const REVENUE_FEED_DEFINITION = {
  saas: 'Monthly-equivalent contracted recurring amount of ACTIVE subscriptions with an authoritative amount, per currency (CALCULATED from the product billing system of record, not cash received). PAST_DUE, GRACE and READ_ONLY are at-risk and excluded.',
  commission: 'Net marketplace commission accrued in the period (completed paid bookings minus refund reversals), ACCRUED not cash.',
  notRevenue: ['GMV', 'trial value', 'tax', 'refund-pending amounts', 'estimates'],
} as const;

/**
 * Combine the SaaS feed and the commission rows into one result. `coverage` lists every vertical's read state; any vertical that is not `ok`
 * (or any paid row without an amount) makes the SaaS part PARTIAL, so revenue is a lower bound and the caller must not compute a margin on it.
 */
export function assembleRevenueFeed(i: {
  period: string;
  source: RevenueFeedResult['source'];
  saas: SaasFeed | null;
  coverage: readonly VerticalCoverage[];
  commission: readonly RevenueLine[] | null;
  asOf: string | null;
  freshness: string;
  noSnapshotReason?: string;
}): RevenueFeedResult {
  const reasons: string[] = [];
  if (!i.saas) reasons.push(i.noSnapshotReason ?? 'SAAS_REVENUE_SOURCE_UNAVAILABLE');
  for (const c of i.coverage) if (c.state !== 'ok') reasons.push(`SAAS_${c.vertical}_${c.reasonCode ?? c.state.toUpperCase()}`);
  if (i.saas && i.saas.paidWithoutAmount > 0) reasons.push(`SAAS_PAID_ROWS_WITHOUT_AMOUNT:${i.saas.paidWithoutAmount}`);
  if (!i.commission) reasons.push('COMMISSION_ACCRUALS_UNAVAILABLE');
  const lines = [...(i.saas?.lines ?? []), ...(i.commission ?? [])];
  const status: RevenueFeedStatus = !i.saas && !i.commission ? 'UNAVAILABLE' : reasons.length ? 'PARTIAL' : 'COMPLETE';
  const basis: RevenueFeedBasis[] = [];
  if (i.saas) basis.push(i.source === 'REVENUE_SNAPSHOT_HISTORY' ? 'SNAPSHOT_HISTORY' : 'CALCULATED_CONTRACTED');
  if (i.commission) basis.push('ACCRUED_COMMISSION');
  return {
    status, basis, period: i.period, source: i.saas ? i.source : 'NONE', asOf: i.asOf, freshness: i.freshness, coverage: [...i.coverage], incompleteReasons: reasons, lines,
    atRiskMrrMinorByCurrency: Object.fromEntries(Object.entries(i.saas?.atRiskMrrMinorByCurrency ?? {}).map(([k, v]) => [k, v.toString()])),
    activeSubscriptions: i.saas ? i.saas.activeSubscriptions : null, duplicatesDropped: i.saas?.duplicatesDropped ?? 0, definition: { ...REVENUE_FEED_DEFINITION, notRevenue: [...REVENUE_FEED_DEFINITION.notRevenue] },
  };
}

/**
 * Apply an incomplete feed to the contribution view: revenue figures stay (as a LOWER BOUND, flagged), but contribution and margin become UNAVAILABLE
 * because a margin on part of the revenue is wrong in both directions. A feed with no revenue at all keeps every revenue-dependent figure UNAVAILABLE.
 */
export function applyFeedToView(view: Record<string, unknown>, feed: RevenueFeedResult): Record<string, unknown> {
  const per = (view.perCurrency ?? {}) as Record<string, Record<string, unknown>>;
  // No SaaS source at all (every product read failed, or no history for the month): total revenue is unknown, not "commission only". It is null, never a zero.
  const saasAbsent = feed.activeSubscriptions === null;
  const reason = feed.status === 'UNAVAILABLE' || saasAbsent ? 'REVENUE_FEED_UNAVAILABLE' : 'REVENUE_INCOMPLETE';
  const out: Record<string, unknown> = {};
  for (const [cur, c] of Object.entries(per)) {
    if (feed.status === 'COMPLETE') { out[cur] = { ...c, revenueIsLowerBound: false }; continue; }
    const unavailable = (key: string) => ({ key, status: 'UNAVAILABLE', reason, currency: cur });
    out[cur] = {
      ...c,
      ...(feed.status === 'UNAVAILABLE' ? { revenueMinor: null, revenueByStream: {} } : saasAbsent ? { revenueMinor: null } : {}),
      revenueIsLowerBound: feed.status === 'PARTIAL' && !saasAbsent,
      complete: false,
      incompleteReasons: [...((c.incompleteReasons as string[] | undefined) ?? []), ...feed.incompleteReasons],
      contribution: unavailable('margin.contribution.amount'),
      contributionMarginPct: unavailable('margin.contribution.pct'),
    };
  }
  return { ...view, perCurrency: out };
}
