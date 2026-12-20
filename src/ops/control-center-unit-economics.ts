/**
 * Control Center unit economics KPIs (strategic slice 2, 16 Dec 2026). Pure, no Nest, no Prisma, no I/O.
 *
 * Rules (metric catalogue, STRATEGIC_REUSE_MATRIX section 3; every threshold below is a PROPOSED_DEFAULT until the founder approves the catalogue):
 *  - Precise decimal math: amounts are bigint minor units, ratios are exact bigint rationals, text output is rounded half away from zero. No floats.
 *  - A zero, negative, missing or invalid denominator yields UNAVAILABLE with a reason. Never 0, never Infinity.
 *  - No LTV without a measured, positive churn and enough history (no infinite LTV). LTV/CAC only when both operands are OK and reliable.
 *  - CAC is split: paid (paid spend / customers won through paid channels) and blended (all acquisition spend / all new paying customers).
 *  - Contribution margin is never labelled net profit. GMV is not Kiorly revenue. Trials are not paid revenue.
 *  - Currencies are never summed. No conversion policy is approved, so any mix is UNAVAILABLE(NO_APPROVED_CONVERSION_POLICY).
 */

export const UNIT_ECONOMICS_FLAG = 'CONTROL_CENTER_UNIT_ECONOMICS_ENABLED';
/** Default OFF: only the literal "true" or "1" enables it. */
export const unitEconomicsEnabled = (env: Record<string, string | undefined> = process.env): boolean =>
  env[UNIT_ECONOMICS_FLAG] === 'true' || env[UNIT_ECONOMICS_FLAG] === '1';

/** PROPOSED_DEFAULT thresholds (not policy until approved). */
export const UE_DEFAULTS = {
  minSample: 10, // k floor for any ratio built on customer counts (aligns with the k = 10 cohort rule)
  minChurnHistoryMonths: 3,
} as const;

export const NO_CONVERSION_POLICY = 'NO_APPROVED_CONVERSION_POLICY' as const;

export type Ratio = { n: bigint; d: bigint }; // d > 0
export type UnavailableReason =
  | 'ZERO_DENOMINATOR'
  | 'NEGATIVE_DENOMINATOR'
  | 'MISSING_INPUT'
  | 'INVALID_INPUT'
  | 'INSUFFICIENT_HISTORY'
  | 'ZERO_CHURN_NO_FINITE_LTV'
  | 'NON_POSITIVE_CONTRIBUTION'
  | 'NON_POSITIVE_MARGIN'
  | 'OPERAND_UNAVAILABLE'
  | 'OPERAND_NOT_RELIABLE'
  | 'CURRENCY_MIX'
  | typeof NO_CONVERSION_POLICY;

export type KpiBasis = 'ACTUAL' | 'ESTIMATED';
export type KpiOk = {
  key: string;
  status: 'OK';
  /** Decimal string, rounded half away from zero to `dp` places. */
  value: string;
  dp: number;
  unit: string;
  currency?: string;
  basis: KpiBasis;
  /** false when the sample is below the floor or an input was estimated. A not-reliable KPI is shown but never feeds LTV/CAC. */
  reliable: boolean;
  ratio: Ratio;
  label?: string;
};
export type KpiUnavailable = { key: string; status: 'UNAVAILABLE'; reason: UnavailableReason; detail?: string; currency?: string };
export type Kpi = KpiOk | KpiUnavailable;

// ---------- exact arithmetic ----------

const abs = (x: bigint): bigint => (x < 0n ? -x : x);
/** n / d rounded half away from zero; d > 0. */
export function divRound(n: bigint, d: bigint): bigint {
  if (d <= 0n) throw new RangeError('divRound: denominator must be positive');
  const q = abs(n) / d;
  const r = abs(n) % d;
  const up = r * 2n >= d ? q + 1n : q;
  return n < 0n ? -up : up;
}
export function ratio(n: bigint, d: bigint): Ratio {
  if (d === 0n) throw new RangeError('ratio: zero denominator');
  return d < 0n ? { n: -n, d: -d } : { n, d };
}
export const rMul = (a: Ratio, b: Ratio): Ratio => ratio(a.n * b.n, a.d * b.d);
export const rDiv = (a: Ratio, b: Ratio): Ratio => ratio(a.n * b.d, a.d * b.n);
/** Exact decimal text of n/d at `dp` places, half away from zero. */
export function fmtRatio(r: Ratio, dp: number): string {
  const scale = 10n ** BigInt(dp);
  const scaled = divRound(r.n * scale, r.d);
  const neg = scaled < 0n;
  const s = abs(scaled).toString().padStart(dp + 1, '0');
  const body = dp === 0 ? s : `${s.slice(0, -dp)}.${s.slice(-dp)}`;
  return neg ? `-${body}` : body;
}

const CURRENCY_RE = /^[A-Z]{3}$/;
const unavailable = (key: string, reason: UnavailableReason, detail?: string, currency?: string): KpiUnavailable => ({
  key, status: 'UNAVAILABLE', reason, ...(detail ? { detail } : {}), ...(currency ? { currency } : {}),
});
const ok = (key: string, r: Ratio, dp: number, unit: string, o: { currency?: string; basis: KpiBasis; reliable: boolean; label?: string }): KpiOk => ({
  key, status: 'OK', value: fmtRatio(r, dp), dp, unit, ratio: r, ...o,
});

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isMinor = (v: unknown): v is bigint => typeof v === 'bigint';

/** JSON-safe projection (drops the bigint ratio). */
export function serializeKpi(k: Kpi): Record<string, unknown> {
  if (k.status === 'UNAVAILABLE') return { ...k };
  const { ratio: _r, ...rest } = k;
  return rest;
}

// ---------- KPIs ----------

export interface MarginInput { revenueMinor?: bigint | null; costMinor?: bigint | null; currency: string; basis?: KpiBasis }

/** Contribution (revenue minus variable cost). Labelled CONTRIBUTION, never net profit. Needs cost data: no costs entered is UNAVAILABLE, not "revenue". */
export function contribution(i: MarginInput): Kpi {
  const key = 'margin.contribution.amount';
  if (!CURRENCY_RE.test(i.currency)) return unavailable(key, 'INVALID_INPUT', 'currency');
  if (!isMinor(i.revenueMinor) || !isMinor(i.costMinor)) return unavailable(key, 'MISSING_INPUT', 'revenue and approved cost lines are both required', i.currency);
  return ok(key, ratio(i.revenueMinor - i.costMinor, 1n), 0, 'minor', {
    currency: i.currency, basis: i.basis ?? 'ACTUAL', reliable: (i.basis ?? 'ACTUAL') === 'ACTUAL', label: 'CONTRIBUTION_MARGIN_NOT_NET_PROFIT',
  });
}

/** Contribution margin as percent of revenue. Revenue must be positive. */
export function contributionMarginPct(i: MarginInput): Kpi {
  const key = 'margin.contribution.pct';
  const c = contribution(i);
  if (c.status !== 'OK') return { ...c, key };
  const rev = i.revenueMinor as bigint;
  if (rev === 0n) return unavailable(key, 'ZERO_DENOMINATOR', 'revenue is zero', i.currency);
  if (rev < 0n) return unavailable(key, 'NEGATIVE_DENOMINATOR', 'revenue is negative', i.currency);
  return ok(key, rMul(ratio(c.ratio.n, rev), ratio(100n, 1n)), 2, 'percent', { currency: i.currency, basis: c.basis, reliable: c.reliable, label: 'CONTRIBUTION_MARGIN_NOT_NET_PROFIT' });
}

/** Average revenue per paying customer (minor units per organization). Only paid revenue: callers must pass paid rows (trials are not paid revenue). */
export function arpc(i: { paidRevenueMinor?: bigint | null; payingOrgs?: number | null; currency: string; basis?: KpiBasis }): Kpi {
  const key = 'arpc';
  if (!CURRENCY_RE.test(i.currency)) return unavailable(key, 'INVALID_INPUT', 'currency');
  if (!isMinor(i.paidRevenueMinor) || i.payingOrgs == null) return unavailable(key, 'MISSING_INPUT', undefined, i.currency);
  if (!isCount(i.payingOrgs)) return unavailable(key, 'INVALID_INPUT', 'payingOrgs', i.currency);
  if (i.paidRevenueMinor < 0n) return unavailable(key, 'INVALID_INPUT', 'negative revenue', i.currency);
  if (i.payingOrgs === 0) return unavailable(key, 'ZERO_DENOMINATOR', 'no paying organizations', i.currency);
  const basis = i.basis ?? 'ACTUAL';
  return ok(key, ratio(i.paidRevenueMinor, BigInt(i.payingOrgs)), 2, 'minor/org', { currency: i.currency, basis, reliable: basis === 'ACTUAL' && i.payingOrgs >= UE_DEFAULTS.minSample });
}

type CacInput = { spendMinor?: bigint | null; newPaying?: number | null; currency: string; spendBasis?: KpiBasis };
function cacCore(key: string, i: CacInput): Kpi {
  if (!CURRENCY_RE.test(i.currency)) return unavailable(key, 'INVALID_INPUT', 'currency');
  if (!isMinor(i.spendMinor) || i.newPaying == null) return unavailable(key, 'MISSING_INPUT', undefined, i.currency);
  if (!isCount(i.newPaying) || i.spendMinor < 0n) return unavailable(key, 'INVALID_INPUT', undefined, i.currency);
  if (i.newPaying === 0) return unavailable(key, 'ZERO_DENOMINATOR', 'no new paying customers in the period', i.currency);
  const basis = i.spendBasis ?? 'ACTUAL';
  return ok(key, ratio(i.spendMinor, BigInt(i.newPaying)), 2, 'minor/customer', { currency: i.currency, basis, reliable: basis === 'ACTUAL' && i.newPaying >= UE_DEFAULTS.minSample });
}
/** Paid CAC: paid-channel spend over customers attributed to paid channels. */
export const cacPaid = (i: { paidSpendMinor?: bigint | null; newPayingFromPaid?: number | null; currency: string; spendBasis?: KpiBasis }): Kpi =>
  cacCore('cac.paid', { spendMinor: i.paidSpendMinor, newPaying: i.newPayingFromPaid, currency: i.currency, spendBasis: i.spendBasis });

/** Blended CAC: all acquisition spend (paid and other) over all new paying customers. Paid and blended are never merged or interchanged. */
export function cacBlended(i: { totalSpendMinor?: bigint | null; newPayingTotal?: number | null; currency: string; spendBasis?: KpiBasis }): Kpi {
  return cacCore('cac.blended', { spendMinor: i.totalSpendMinor, newPaying: i.newPayingTotal, currency: i.currency, spendBasis: i.spendBasis });
}

/** Both CAC variants from one consistent input set. Rejects inputs where paid exceeds total. */
export function cacSplit(i: { paidSpendMinor?: bigint | null; otherSpendMinor?: bigint | null; newPayingFromPaid?: number | null; newPayingTotal?: number | null; currency: string; spendBasis?: KpiBasis }): { paid: Kpi; blended: Kpi } {
  if (isCount(i.newPayingFromPaid) && isCount(i.newPayingTotal) && i.newPayingFromPaid > i.newPayingTotal) {
    const bad = unavailable('cac', 'INVALID_INPUT', 'paid-attributed customers exceed all new customers', i.currency);
    return { paid: { ...bad, key: 'cac.paid' }, blended: { ...bad, key: 'cac.blended' } };
  }
  const total = isMinor(i.paidSpendMinor) && isMinor(i.otherSpendMinor) ? i.paidSpendMinor + i.otherSpendMinor : null;
  return {
    paid: cacPaid(i),
    blended: cacBlended({ totalSpendMinor: total, newPayingTotal: i.newPayingTotal, currency: i.currency, spendBasis: i.spendBasis }),
  };
}

/** Monthly logo churn = organizations lost in the month / organizations at the start of the month. Needs measured history. */
export function monthlyChurn(i: { lostOrgs?: number | null; orgsAtStart?: number | null; monthsOfHistory?: number | null }): Kpi {
  const key = 'churn.monthly';
  if (i.lostOrgs == null || i.orgsAtStart == null) return unavailable(key, 'MISSING_INPUT');
  if (!isCount(i.lostOrgs) || !isCount(i.orgsAtStart) || i.lostOrgs > i.orgsAtStart) return unavailable(key, 'INVALID_INPUT');
  if (i.orgsAtStart === 0) return unavailable(key, 'ZERO_DENOMINATOR', 'no organizations at period start');
  if (!isCount(i.monthsOfHistory) || i.monthsOfHistory < UE_DEFAULTS.minChurnHistoryMonths) {
    return unavailable(key, 'INSUFFICIENT_HISTORY', `need at least ${UE_DEFAULTS.minChurnHistoryMonths} measured months`);
  }
  return ok(key, ratio(BigInt(i.lostOrgs), BigInt(i.orgsAtStart)), 4, 'ratio/month', { basis: 'ACTUAL', reliable: i.orgsAtStart >= UE_DEFAULTS.minSample });
}

/** Provider LTV = ARPC x contribution margin ratio / monthly churn. Zero churn is UNAVAILABLE (an infinite LTV is never shown). */
export function ltvProvider(i: { arpc: Kpi; marginPct: Kpi; churn: Kpi }): Kpi {
  const key = 'ltv.provider';
  for (const op of [i.arpc, i.marginPct, i.churn]) if (op.status !== 'OK') return unavailable(key, 'OPERAND_UNAVAILABLE', op.key, (op as KpiUnavailable).currency);
  const a = i.arpc as KpiOk, m = i.marginPct as KpiOk, c = i.churn as KpiOk;
  if (a.currency !== m.currency) return unavailable(key, 'CURRENCY_MIX', undefined, a.currency);
  if (c.ratio.n === 0n) return unavailable(key, 'ZERO_CHURN_NO_FINITE_LTV', 'churn measured as zero', a.currency);
  if (m.ratio.n <= 0n) return unavailable(key, 'NON_POSITIVE_MARGIN', undefined, a.currency);
  const marginFrac = rDiv(m.ratio, ratio(100n, 1n));
  const v = rDiv(rMul(a.ratio, marginFrac), c.ratio);
  return ok(key, v, 2, 'minor/customer', { currency: a.currency, basis: a.basis === 'ACTUAL' && m.basis === 'ACTUAL' ? 'ACTUAL' : 'ESTIMATED', reliable: a.reliable && m.reliable && c.reliable });
}

/** LTV/CAC only when both operands are OK and reliable, same currency. Defaults to blended CAC (the conservative one). */
export function ltvToCac(i: { ltv: Kpi; cac: Kpi }): Kpi {
  const key = 'ltv_to_cac';
  for (const op of [i.ltv, i.cac]) if (op.status !== 'OK') return unavailable(key, 'OPERAND_UNAVAILABLE', op.key, (op as KpiUnavailable).currency);
  const l = i.ltv as KpiOk, c = i.cac as KpiOk;
  if (l.currency !== c.currency) return unavailable(key, 'CURRENCY_MIX', undefined, l.currency);
  if (!l.reliable || !c.reliable) return unavailable(key, 'OPERAND_NOT_RELIABLE', !l.reliable ? l.key : c.key, l.currency);
  if (c.ratio.n === 0n) return unavailable(key, 'ZERO_DENOMINATOR', 'CAC is zero', l.currency);
  return ok(key, rDiv(l.ratio, c.ratio), 2, 'x', { basis: 'ACTUAL', reliable: true });
}

/** CAC payback in months = CAC / monthly contribution per new paying organization. Needs positive contribution. */
export function paybackMonths(i: { cac: Kpi; monthlyContributionPerOrgMinor?: bigint | null; currency: string }): Kpi {
  const key = 'payback.cac_months';
  if (i.cac.status !== 'OK') return unavailable(key, 'OPERAND_UNAVAILABLE', i.cac.key, i.currency);
  if (!isMinor(i.monthlyContributionPerOrgMinor)) return unavailable(key, 'MISSING_INPUT', undefined, i.currency);
  if (i.cac.currency !== i.currency) return unavailable(key, 'CURRENCY_MIX', undefined, i.currency);
  if (i.monthlyContributionPerOrgMinor <= 0n) return unavailable(key, 'NON_POSITIVE_CONTRIBUTION', undefined, i.currency);
  return ok(key, rDiv(i.cac.ratio, ratio(i.monthlyContributionPerOrgMinor, 1n)), 1, 'months', { basis: i.cac.basis, reliable: i.cac.reliable });
}

// ---------- currencies ----------

/** Group by currency. Never sums across currencies. */
export function sumPerCurrency<T extends { currency: string }>(rows: readonly T[], amount: (r: T) => bigint): Map<string, bigint> {
  const out = new Map<string, bigint>();
  for (const r of rows) out.set(r.currency, (out.get(r.currency) ?? 0n) + amount(r));
  return out;
}

/** The only cross-currency answer available today. */
export function combinedAcrossCurrencies(currencies: readonly string[], key = 'combined'): Kpi | null {
  return new Set(currencies).size > 1 ? unavailable(key, NO_CONVERSION_POLICY, `currencies: ${[...new Set(currencies)].sort().join(',')}`) : null;
}
