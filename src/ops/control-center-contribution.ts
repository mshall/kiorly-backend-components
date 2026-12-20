/**
 * Contribution view (strategic slice 2): measured revenue (already produced by the existing signed billing reads and the Pay ledger; this module reads, never posts)
 * minus approved manual cost lines, per currency and per period. Pure.
 *
 * Guarantees: GMV and trials never count as revenue; one SaaS definition per currency (recognized wins over contracted); possible ledger/commission overlap and
 * duplicate source refs are excluded with a reason, never summed; no approved cost line means contribution is UNAVAILABLE (not equal to revenue); FORECAST costs and
 * ACQUISITION categories are excluded from contribution; UNAVAILABLE or ESTIMATED/ALLOCATED cost lines downgrade the basis or completeness, they are never hidden.
 * The headline is labelled CONTRIBUTION_MARGIN, never net profit.
 */
import { effectiveLines, type CountableLine, type CostCategory } from './control-center-cost-lines';
import { contribution, contributionMarginPct, serializeKpi, NO_CONVERSION_POLICY, type Kpi, type KpiBasis } from './control-center-unit-economics';

export const REVENUE_STREAMS = [
  'SAAS_RECOGNIZED', // accrual-recognized subscription revenue (trial days prorated by the product billing read)
  'SAAS_CONTRACTED', // contracted recurring, paid rows only
  'MARKETPLACE_COMMISSION_NET', // Kiorly's commission after refunds, from the commission module
  'LEDGER_FEE_NET', // Pay ledger fee accounts; may overlap the commission net
  'GMV', // gross merchandise value: NOT Kiorly revenue
  'TRIAL', // trial or free-period value: NOT paid revenue
] as const;
export type RevenueStream = (typeof REVENUE_STREAMS)[number];

export interface RevenueLine {
  stream: RevenueStream;
  amountMinor: bigint;
  currency: string;
  period: string;
  product?: string | null;
  sourceRef?: string | null; // id of the signed read row or ledger batch; the de-duplication key
  revenueKind?: 'contracted_authoritative' | 'contracted_estimated' | 'recognized' | 'cash'; // catalogue vocabulary
}

export type ExclusionReason = 'NOT_REVENUE_GMV' | 'NOT_PAID_TRIAL' | 'ALTERNATE_SAAS_DEFINITION' | 'POSSIBLE_LEDGER_COMMISSION_OVERLAP' | 'DUPLICATE_SOURCE_REF' | 'SUPERSEDED' | 'DUPLICATE_COST_REF' | 'FORECAST_NOT_ACTUAL' | 'ACQUISITION_SEPARATE' | 'PERIOD_MISMATCH';

export interface CurrencyView {
  currency: string;
  revenueMinor: bigint;
  revenueByStream: Partial<Record<RevenueStream, bigint>>;
  costMinor: bigint | null; // null when no approved countable cost line exists
  costBySection: { DIRECT: bigint; VARIABLE_OPEX: bigint };
  acquisitionMinor: bigint; // shown beside, not subtracted
  basis: KpiBasis; // ESTIMATED when any counted cost is ALLOCATED or ESTIMATED, or revenue is contracted_estimated
  complete: boolean; // false when an UNAVAILABLE cost line exists for the period or no cost is present
  incompleteReasons: string[];
  contribution: Kpi;
  contributionMarginPct: Kpi;
}
export interface ContributionView {
  period: string;
  perCurrency: Record<string, CurrencyView>;
  combined: { status: 'UNAVAILABLE'; reason: typeof NO_CONVERSION_POLICY } | null;
  excluded: Array<{ ref: string; reason: ExclusionReason }>;
  label: 'CONTRIBUTION_MARGIN_NOT_NET_PROFIT';
}

export function buildContributionView(input: { period: string; revenue: readonly RevenueLine[]; costLines: readonly CountableLine[] }): ContributionView {
  const excluded: ContributionView['excluded'] = [];
  const ex = (ref: string, reason: ExclusionReason): void => { excluded.push({ ref, reason }); };

  // ---- revenue ----
  const seenRef = new Set<string>();
  const kept: RevenueLine[] = [];
  const rows = input.revenue.map((r, i) => ({ r, ref: r.sourceRef ?? `revenue#${i}` }));
  for (const { r, ref } of rows) {
    if (r.period !== input.period) { ex(ref, 'PERIOD_MISMATCH'); continue; }
    if (r.stream === 'GMV') { ex(ref, 'NOT_REVENUE_GMV'); continue; }
    if (r.stream === 'TRIAL') { ex(ref, 'NOT_PAID_TRIAL'); continue; }
    if (r.sourceRef) {
      const k = `${r.stream}|${r.sourceRef}|${r.currency}`;
      if (seenRef.has(k)) { ex(ref, 'DUPLICATE_SOURCE_REF'); continue; }
      seenRef.add(k);
    }
    kept.push(r);
  }
  const currencies = new Set<string>([...kept.map((r) => r.currency), ...input.costLines.map((c) => c.currency)]);
  const perCurrency: Record<string, CurrencyView> = {};
  const { counted, superseded, duplicates } = effectiveLines(input.costLines);
  for (const id of superseded) ex(id, 'SUPERSEDED');
  for (const id of duplicates) ex(id, 'DUPLICATE_COST_REF');

  for (const currency of [...currencies].sort()) {
    let rev = kept.filter((r) => r.currency === currency);
    const hasRecognized = rev.some((r) => r.stream === 'SAAS_RECOGNIZED');
    rev = rev.filter((r) => {
      if (r.stream === 'SAAS_CONTRACTED' && hasRecognized) { ex(r.sourceRef ?? 'SAAS_CONTRACTED', 'ALTERNATE_SAAS_DEFINITION'); return false; }
      return true;
    });
    const hasCommission = rev.some((r) => r.stream === 'MARKETPLACE_COMMISSION_NET');
    rev = rev.filter((r) => {
      if (r.stream === 'LEDGER_FEE_NET' && hasCommission) { ex(r.sourceRef ?? 'LEDGER_FEE_NET', 'POSSIBLE_LEDGER_COMMISSION_OVERLAP'); return false; }
      return true;
    });
    const revenueByStream: Partial<Record<RevenueStream, bigint>> = {};
    let revenueMinor = 0n;
    for (const r of rev) { revenueByStream[r.stream] = (revenueByStream[r.stream] ?? 0n) + r.amountMinor; revenueMinor += r.amountMinor; }

    // ---- costs ----
    const mine = counted.filter((c) => c.currency === currency && c.period === input.period);
    const reasons: string[] = [];
    let costMinor = 0n; let countable = 0; let acquisitionMinor = 0n; let estimated = rev.some((r) => r.revenueKind === 'contracted_estimated');
    const costBySection = { DIRECT: 0n, VARIABLE_OPEX: 0n };
    for (const c of mine) {
      if (c.sourceClass === 'UNAVAILABLE') { reasons.push(`COST_UNAVAILABLE:${c.category}`); continue; }
      if (c.sourceClass === 'FORECAST') { ex(c.id, 'FORECAST_NOT_ACTUAL'); continue; }
      const amt = c.amountMinor as bigint;
      if (c.section === 'ACQUISITION') { acquisitionMinor += amt; ex(c.id, 'ACQUISITION_SEPARATE'); continue; }
      costBySection[c.section] += amt; costMinor += amt; countable++;
      if (c.sourceClass === 'ALLOCATED' || c.sourceClass === 'ESTIMATED') estimated = true;
    }
    if (countable === 0) reasons.push('NO_APPROVED_COST_LINES');
    const basis: KpiBasis = estimated ? 'ESTIMATED' : 'ACTUAL';
    const margin = { revenueMinor, costMinor: countable === 0 ? null : costMinor, currency, basis };
    perCurrency[currency] = {
      currency, revenueMinor, revenueByStream, costMinor: countable === 0 ? null : costMinor, costBySection, acquisitionMinor, basis,
      complete: reasons.length === 0, incompleteReasons: reasons,
      contribution: contribution(margin), contributionMarginPct: contributionMarginPct(margin),
    };
  }
  return {
    period: input.period, perCurrency,
    combined: currencies.size > 1 ? { status: 'UNAVAILABLE', reason: NO_CONVERSION_POLICY } : null,
    excluded, label: 'CONTRIBUTION_MARGIN_NOT_NET_PROFIT',
  };
}

/** JSON-safe projection (bigint to string). */
export function serializeContributionView(v: ContributionView): unknown {
  const s = (x: bigint | null): string | null => (x === null ? null : x.toString());
  return {
    ...v,
    perCurrency: Object.fromEntries(Object.entries(v.perCurrency).map(([k, c]) => [k, {
      ...c, revenueMinor: s(c.revenueMinor), costMinor: s(c.costMinor), acquisitionMinor: s(c.acquisitionMinor),
      revenueByStream: Object.fromEntries(Object.entries(c.revenueByStream).map(([a, b]) => [a, (b as bigint).toString()])),
      costBySection: { DIRECT: c.costBySection.DIRECT.toString(), VARIABLE_OPEX: c.costBySection.VARIABLE_OPEX.toString() },
      contribution: serializeKpi(c.contribution), contributionMarginPct: serializeKpi(c.contributionMarginPct),
    }])),
  };
}
export type { CostCategory };
