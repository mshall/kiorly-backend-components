import type { accountingPeriod as ap } from '@kiorly/engines';
import type { LedgerWindow, ReadinessCheckId, SettlementFacts, StoredPeriod } from './types';

/**
 * Readiness facts for a Pay statement period (design section 5.1). The engine decides what they mean; this file only COUNTS from the Pay ledger and the reconciliation source.
 * Checks that have no meaning for the Pay ledger (cash drawer, stock, invoices, expenses) are reported `notApplicable`, never silently skipped: every other blocker that is not
 * reported stays NOT_EVALUATED and blocks the close (fail closed).
 */
export const PAY_NOT_APPLICABLE: readonly ReadinessCheckId[] = ['MISSING_INVOICES', 'EXPENSE_RECONCILIATION', 'MISSING_COST_RECORDS', 'CASH_DIFFERENCE', 'INVENTORY_MISMATCH'];
const CHILD_OK = new Set(['SOFT_CLOSED', 'UNDER_REVIEW', 'HARD_CLOSED', 'RECLOSED']);
const LOCKED = new Set(['HARD_CLOSED', 'RECLOSED']);

export interface FactContext {
  window: LedgerWindow;
  settlement: SettlementFacts;
  children: readonly StoredPeriod[];
  /** Children whose frozen fingerprint no longer equals the current window fingerprint (computed by the service). */
  driftedChildren: number;
  prior: StoredPeriod | null;
  currencies: readonly string[]; // never empty in practice: the ledger's base currency and any currency seen
}

const sumBy = (rows: ReadonlyArray<{ currency: string; count: number; valueMinor: number }>, cur: string) => rows.filter((r) => r.currency === cur).reduce((t, r) => ({ count: t.count + r.count, valueMinor: t.valueMinor + r.valueMinor }), { count: 0, valueMinor: 0 });
const bucket = (rows: ReadonlyArray<{ currency: string }>, cur: string, value: (r: never) => number): { count: number; valueMinor: number } => {
  const m = rows.filter((r) => r.currency === cur);
  return { count: m.length, valueMinor: m.reduce((t, r) => t + value(r as never), 0) };
};

export function buildFacts(c: FactContext): { facts: ap.ReadinessFact[]; notApplicable: ReadinessCheckId[] } {
  const currencies = [...new Set([...c.currencies, ...c.window.accounts.map((a) => a.currency), ...c.settlement.driftByCurrency.map((d) => d.currency)])].filter((x) => /^[A-Z]{3}$/.test(x)).sort();
  const facts: ap.ReadinessFact[] = [];
  const add = (check: ReadinessCheckId, currency: string, v: { count: number; valueMinor: number }) => facts.push({ check, currency, count: v.count, valueMinor: v.valueMinor });
  const first = currencies[0];
  const childOpen = c.children.filter((k) => !CHILD_OK.has(k.state)).length;
  const priorOpen = c.prior && !LOCKED.has(c.prior.state) ? 1 : 0;
  for (const cur of currencies) {
    if (c.settlement.complete) {
      add('UNRECONCILED_PAYMENTS', cur, sumBy(c.settlement.unmatchedPaymentsByCurrency, cur));
      add('PAYMENT_SETTLEMENT_DRIFT', cur, sumBy(c.settlement.driftByCurrency, cur));
      add('UNRESOLVED_REFUNDS', cur, sumBy(c.settlement.unresolvedRefundsByCurrency, cur));
      add('PENDING_ADJUSTMENTS', cur, sumBy(c.settlement.pendingAdjustmentsByCurrency, cur));
    }
    // A transaction that is not balanced per currency can only exist if the append-only ledger or its balance trigger was bypassed: the same bypass signal as an amend without history.
    add('AMEND_WITHOUT_HISTORY', cur, bucket(c.window.unbalancedTx, cur, (r: { differenceMinor: number }) => Math.abs(r.differenceMinor)));
    add('BACKDATED_POSTING', cur, bucket(c.window.lateTx, cur, (r: { valueMinor: number }) => Math.abs(r.valueMinor)));
    const single = cur === first; // currency-less checks are reported once, on the first currency
    add('MIXED_CURRENCY', cur, { count: single ? c.window.mixedCurrencyTx.length : 0, valueMinor: 0 });
    add('CHILD_PERIODS_NOT_CLOSED', cur, { count: single ? childOpen : 0, valueMinor: 0 });
    add('PRIOR_PERIOD_NOT_LOCKED', cur, { count: single ? priorOpen : 0, valueMinor: 0 });
    add('REVENUE_RECONCILIATION', cur, { count: single ? c.driftedChildren : 0, valueMinor: 0 });
  }
  return { facts, notApplicable: [...PAY_NOT_APPLICABLE] };
}
