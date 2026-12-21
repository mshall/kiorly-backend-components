/**
 * Control Center executive dashboard — pure rules (no I/O, no Nest imports).
 * Aggregates are privacy-preserving counts/sums only. Money from Marketplace and Business must never be summed into one figure.
 * Unavailable sources stay unavailable; zeros are never invented for a missing source.
 */
import { canAccessWorkspace, type ProductScope } from '../auth/auth-public';
import { isControlCenterBreakGlass } from './control-center-migration';
import type { RoleAssignment } from '../auth/assignments-public';
import { allowedMarketsForPrincipal } from './control-center-resource-scope';

/** Same contract as growth analytics formulas (KX-32): zero denominator → null, never invent 0%. */
export const ratio = (num: number, den: number): number | null => (den > 0 ? num / den : null);
export const pct = (num: number, den: number): number | null => {
  const r = ratio(num, den);
  return r === null ? null : Math.round(r * 10000) / 100;
};

export interface ChargeFact { kind: 'CHARGE' | 'REVERSAL'; status: string; amountMinor: number }
const REVENUE_STATUSES = ['CONFIRMED', 'BILLED'] as const;

/** Marketplace commission net = CONFIRMED/BILLED charges − reversals (PENDING excluded). */
export function kiorlyRevenue(facts: readonly ChargeFact[]) {
  const charged = facts.filter((f) => f.kind === 'CHARGE' && (REVENUE_STATUSES as readonly string[]).includes(f.status)).reduce((s, f) => s + f.amountMinor, 0);
  const reversed = facts.filter((f) => f.kind === 'REVERSAL').reduce((s, f) => s + f.amountMinor, 0);
  const pending = facts.filter((f) => f.kind === 'CHARGE' && f.status === 'PENDING').reduce((s, f) => s + f.amountMinor, 0);
  return { revenueMinor: charged - reversed, chargedMinor: charged, reversedMinor: reversed, pendingMinor: pending };
}

export const EXEC_PERIODS = ['7d', '30d', '90d', 'mtd'] as const;
export type ExecPeriod = (typeof EXEC_PERIODS)[number];

export const EXEC_PRODUCTS = ['marketplace', 'business', 'all'] as const;
export type ExecProductFilter = (typeof EXEC_PRODUCTS)[number];

export const EXEC_TZ = 'Africa/Cairo';

export type MetricProvenance = 'measured' | 'estimated' | 'authoritative' | 'unavailable';
export type MetricState = 'ok' | 'unavailable' | 'forbidden' | 'estimated';

export interface ExecMetric {
  key: string;
  /** Product family that owns the metric. Money metrics are never `shared`. */
  product: 'marketplace' | 'business' | 'shared';
  state: MetricState;
  provenance: MetricProvenance;
  value: number | null;
  unit?: 'count' | 'percent' | 'minor';
  currency?: string;
  /** True only for marketplace GBV — never treat as Kiorly revenue. */
  isRevenue?: false;
  /** SaaS / money classification when present (never blend kinds). */
  revenueKind?: 'contracted_estimated' | 'contracted_authoritative' | 'recognized' | 'cash' | 'unavailable';
  note?: string;
  limitation?: string;
}

export interface ExecFilters {
  period: ExecPeriod;
  /** Authorized product slice after server-side scope resolution. */
  product: ExecProductFilter;
  /** Authorized market (ISO country), never taken as authority from a client header alone. */
  market: string;
}

export type ExecFilterErr = { ok: false; status: 400 | 403; code: string; message: string; extra?: Record<string, unknown> };
export type ExecFilterOk<T> = { ok: true; value: T };
export type ExecFilterResult<T> = ExecFilterOk<T> | ExecFilterErr;

const DAY_MS = 86_400_000;

/** Cairo calendar Y-M-D for `at` (offset +02/+03 without pulling a TZ DB). */
export function cairoYmd(at: Date): { y: number; m: number; d: number } {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: EXEC_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(at);
  const n = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return { y: n('year'), m: n('month'), d: n('day') };
}

/** Instant of 00:00 Africa/Cairo on the given Cairo calendar day. */
export function cairoMidnight(y: number, m: number, d: number): Date {
  const probe = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  const { y: cy, m: cm, d: cd } = cairoYmd(probe);
  const driftDays = Math.round(Date.UTC(y, m - 1, d) / DAY_MS) - Math.round(Date.UTC(cy, cm - 1, cd) / DAY_MS);
  let t = probe.getTime() + driftDays * DAY_MS;
  for (let i = 0; i < 48; i++) {
    const cur = cairoYmd(new Date(t));
    if (cur.y === y && cur.m === m && cur.d === d) {
      const prev = cairoYmd(new Date(t - 3_600_000));
      if (prev.y !== y || prev.m !== m || prev.d !== d) return new Date(t);
      t -= 3_600_000;
    } else if (cur.y > y || (cur.y === y && cur.m > m) || (cur.y === y && cur.m === m && cur.d > d)) {
      t -= 3_600_000;
    } else {
      t += 3_600_000;
    }
  }
  return new Date(t);
}

export function periodWindow(period: ExecPeriod, now = new Date()): { from: Date; to: Date; period: ExecPeriod; timeZone: string } {
  const to = now;
  if (period === 'mtd') {
    const { y, m } = cairoYmd(now);
    return { from: cairoMidnight(y, m, 1), to, period, timeZone: EXEC_TZ };
  }
  const days = period === '7d' ? 7 : period === '90d' ? 90 : 30;
  return { from: new Date(now.getTime() - days * DAY_MS), to, period, timeZone: EXEC_TZ };
}

export function bookingRates(c: { total: number; completed: number; cancelled: number; noShow: number }) {
  return {
    total: c.total,
    completed: c.completed,
    cancelled: c.cancelled,
    noShow: c.noShow,
    completedRatePct: pct(c.completed, c.total),
    cancelRatePct: pct(c.cancelled, c.total),
    noShowRatePct: pct(c.noShow, c.total),
  };
}

/** Marketplace commission net from GrowthRevenueFact rows (CONFIRMED/BILLED − reversals). */
export function commissionNetFromFacts(facts: readonly ChargeFact[]) {
  return kiorlyRevenue(facts);
}

export function metricOk(
  key: string,
  product: ExecMetric['product'],
  value: number,
  opts: Partial<Pick<ExecMetric, 'unit' | 'currency' | 'isRevenue' | 'note' | 'limitation' | 'provenance' | 'state' | 'revenueKind'>> = {},
): ExecMetric {
  const provenance = opts.provenance ?? 'measured';
  return {
    key, product, value,
    state: opts.state ?? (provenance === 'estimated' ? 'estimated' : 'ok'),
    provenance,
    unit: opts.unit ?? 'count',
    ...(opts.currency ? { currency: opts.currency } : {}),
    ...(opts.isRevenue === false ? { isRevenue: false } : {}),
    ...(opts.revenueKind ? { revenueKind: opts.revenueKind } : {}),
    ...(opts.note ? { note: opts.note } : {}),
    ...(opts.limitation ? { limitation: opts.limitation } : {}),
  };
}

export function metricUnavailable(
  key: string,
  product: ExecMetric['product'],
  reason: string,
  opts: Partial<Pick<ExecMetric, 'unit' | 'currency' | 'isRevenue' | 'limitation' | 'revenueKind' | 'note'>> = {},
): ExecMetric {
  return {
    key, product, value: null, state: 'unavailable', provenance: 'unavailable',
    note: opts.note ?? reason,
    unit: opts.unit,
    ...(opts.currency ? { currency: opts.currency } : {}),
    ...(opts.isRevenue === false ? { isRevenue: false } : {}),
    ...(opts.revenueKind ? { revenueKind: opts.revenueKind } : {}),
    ...(opts.limitation ? { limitation: opts.limitation } : {}),
  };
}

export function metricForbidden(key: string, product: ExecMetric['product']): ExecMetric {
  return { key, product, value: null, state: 'forbidden', provenance: 'unavailable', note: 'FORBIDDEN_WORKSPACE' };
}

/** Products the principal may include in the executive view (server auth context). */
export function authorizedProducts(roles: readonly string[]): ExecProductFilter[] {
  const out: ExecProductFilter[] = [];
  const mx = canAccessWorkspace(roles, 'marketplace') || isControlCenterBreakGlass(roles);
  const biz = canAccessWorkspace(roles, 'business') || isControlCenterBreakGlass(roles);
  if (mx) out.push('marketplace');
  if (biz) out.push('business');
  if (mx && biz) out.push('all');
  // Global-only seats (e.g. finance with global scope but no product workspace) still see the shell with shared ops metrics only.
  if (!out.length && canAccessWorkspace(roles, 'global')) out.push('all');
  return out;
}

export function resolveProductFilter(requested: string | undefined, roles: readonly string[]): ExecFilterResult<ExecProductFilter> {
  const allowed = authorizedProducts(roles);
  if (!allowed.length) {
    return { ok: false, status: 403, code: 'FORBIDDEN_WORKSPACE', message: 'No Control Center product scope for executive aggregates' };
  }
  const raw = (requested ?? 'all').trim().toLowerCase();
  if (!(EXEC_PRODUCTS as readonly string[]).includes(raw)) {
    return { ok: false, status: 400, code: 'FILTER_INVALID', message: 'product must be marketplace, business or all', extra: { field: 'product' } };
  }
  const want = raw as ExecProductFilter;
  if (want === 'all') {
    if (allowed.includes('all')) return { ok: true, value: 'all' };
    if (allowed.includes('marketplace') && !allowed.includes('business')) return { ok: true, value: 'marketplace' };
    if (allowed.includes('business') && !allowed.includes('marketplace')) return { ok: true, value: 'business' };
    return { ok: false, status: 403, code: 'FORBIDDEN_WORKSPACE', message: 'Cross-product executive view is not authorized' };
  }
  if (!allowed.includes(want) && !allowed.includes('all')) {
    return { ok: false, status: 403, code: 'FORBIDDEN_WORKSPACE', message: `Product ${want} is outside your Control Center scope` };
  }
  return { ok: true, value: want };
}

export function resolveMarketFilter(
  requested: string | undefined,
  roles: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  assignments?: readonly RoleAssignment[] | null,
): ExecFilterResult<string> {
  const allowed = allowedMarketsForPrincipal({ roles, assignments }, env);
  const market = (requested ?? 'EG').trim().toUpperCase() || 'EG';
  if (!allowed.includes(market)) {
    return { ok: false, status: 403, code: 'FORBIDDEN_COUNTRY', message: 'Market is outside the markets authorized for this principal', extra: { market, allowed } };
  }
  return { ok: true, value: market };
}

export function parseExecutiveQuery(
  q: Record<string, unknown>,
  roles: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  assignments?: readonly RoleAssignment[] | null,
): ExecFilterResult<ExecFilters> {
  const s = (k: string) => (typeof q[k] === 'string' && (q[k] as string).trim() ? (q[k] as string).trim() : undefined);
  const periodRaw = (s('period') ?? '30d').toLowerCase();
  if (!(EXEC_PERIODS as readonly string[]).includes(periodRaw)) {
    return { ok: false, status: 400, code: 'FILTER_INVALID', message: 'period must be 7d, 30d, 90d or mtd', extra: { field: 'period' } };
  }
  const product = resolveProductFilter(s('product'), roles);
  if (!product.ok) return product;
  const market = resolveMarketFilter(s('market') ?? s('country'), roles, env, assignments);
  if (!market.ok) return market;
  return { ok: true, value: { period: periodRaw as ExecPeriod, product: product.value, market: market.value } };
}

/**
 * Guard: a response must not expose a single money total that mixes Marketplace GBV/commission with Business subscription.
 * Counts across distinct populations may be listed side-by-side; money stays product-scoped.
 */
export function assertNoMoneyDoubleCount(metrics: readonly ExecMetric[]): { ok: boolean; offenders: string[] } {
  const money = metrics.filter((m) => m.unit === 'minor' && m.value != null && m.state !== 'unavailable');
  const hasMx = money.some((m) => m.product === 'marketplace');
  const hasBiz = money.some((m) => m.product === 'business');
  const sharedMoney = money.filter((m) => m.product === 'shared').map((m) => m.key);
  const blended = metrics.filter((m) => m.key === 'totalRevenue' || m.key === 'blendedGmvMrr').map((m) => m.key);
  const offenders = [...sharedMoney, ...blended];
  if (hasMx && hasBiz && metrics.some((m) => m.key === 'combinedCommerceMinor' && m.value != null)) {
    offenders.push('combinedCommerceMinor');
  }
  return { ok: offenders.length === 0, offenders };
}

/** Which product slices to materialize for a filter. */
export function slicesFor(product: ExecProductFilter): Array<'marketplace' | 'business'> {
  if (product === 'marketplace') return ['marketplace'];
  if (product === 'business') return ['business'];
  return ['marketplace', 'business'];
}

export type WorkspaceSlice = ProductScope;
