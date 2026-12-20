/**
 * Pure helpers for the unit economics routes (M-9 wire). No I/O.
 *
 * Revenue feed: the contribution view needs measured revenue lines from the signed billing reads and the Pay ledger. That feed is NOT connected in this PR
 * (a client body is never trusted as revenue). Until it is, cost totals are shown and every revenue-dependent figure is UNAVAILABLE, never a zero or a
 * negative margin built on a missing revenue number.
 */
import { badRequest } from '../common/errors';
import type { CostLineInput } from './control-center-cost-lines';

export const REVENUE_FEED_NOT_CONNECTED = 'REVENUE_FEED_NOT_CONNECTED' as const;
export const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export function parsePeriod(raw: unknown): string {
  if (typeof raw !== 'string' || !PERIOD_RE.test(raw)) throw badRequest('PERIOD_INVALID', 'period must be YYYY-MM', { field: 'period' });
  return raw;
}

/** JSON body to CostLineInput: amountMinor arrives as a digit string (bigint is not JSON). Anything else is left for validateCostLine to refuse. */
export function toCostLineInput(body: Record<string, unknown>): CostLineInput {
  const { amountMinor, ...rest } = body ?? {};
  let amt: bigint | null | undefined;
  if (amountMinor === null || amountMinor === undefined) amt = amountMinor as null | undefined;
  else if (typeof amountMinor === 'string' && /^\d{1,18}$/.test(amountMinor)) amt = BigInt(amountMinor);
  else throw badRequest('COST_LINE_INVALID', 'Cost line rejected', { errors: ['AMOUNT_MUST_BE_DIGIT_STRING'] });
  return { ...(rest as CostLineInput), amountMinor: amt };
}

/** bigint to string, recursively (Prisma rows). */
export function jsonSafe<T>(v: T): unknown {
  if (typeof v === 'bigint') return v.toString();
  if (Array.isArray(v)) return v.map(jsonSafe);
  if (v instanceof Date) return v.toISOString();
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, jsonSafe(x)]));
  return v;
}

type PerCurrency = Record<string, Record<string, unknown>>;

/** Mark every revenue-dependent figure UNAVAILABLE because no revenue feed is connected. Costs stay as computed. */
export function withoutRevenueFeed(view: unknown): Record<string, unknown> {
  const v = view as { perCurrency?: PerCurrency } & Record<string, unknown>;
  const unavailable = (key: string) => ({ key, status: 'UNAVAILABLE', reason: REVENUE_FEED_NOT_CONNECTED });
  const per = Object.fromEntries(Object.entries(v.perCurrency ?? {}).map(([cur, c]) => [cur, {
    ...c,
    revenueMinor: null,
    revenueByStream: {},
    complete: false,
    incompleteReasons: [...((c.incompleteReasons as string[] | undefined) ?? []), REVENUE_FEED_NOT_CONNECTED],
    contribution: unavailable('contribution'),
    contributionMarginPct: unavailable('contribution_margin_pct'),
  }]));
  return { ...v, perCurrency: per, revenueFeed: 'NOT_CONNECTED', revenueFeedReason: REVENUE_FEED_NOT_CONNECTED };
}
