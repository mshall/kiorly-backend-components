import { accountingPeriod as ap } from '@kiorly/engines';
import { PayPeriodGuard } from './guard';
import { PayPeriodService } from './service';
import type { Clock, GuardMode, IdSource, LedgerRef, LedgerWindow, PayLedgerReader, PayPeriodStore, PeriodEventEnvelope, SettlementFacts, SettlementReader } from './types';

/** Synthetic fixtures only: the currency XTS is the ISO code reserved for testing; no country, tax or statutory value anywhere. */
export const CUR = 'XTS';
export const TZ = 'Africa/Cairo';
export const REF: LedgerRef = { tenantId: 'tenant-a', ledgerId: 'ledger-a', providerId: 'provider-a' };
export const REF_B: LedgerRef = { tenantId: 'tenant-b', ledgerId: 'ledger-b', providerId: 'provider-b' };

export const A = {
  owner: { id: 'u-owner', role: 'OWNER' } as ap.Actor,
  fm: { id: 'u-fm', role: 'FINANCE_MANAGER' } as ap.Actor,
  fm2: { id: 'u-fm2', role: 'FINANCE_MANAGER' } as ap.Actor,
  acc: { id: 'u-acc', role: 'ACCOUNTANT' } as ap.Actor,
  aor: { id: 'u-aor', role: 'ACCOUNTANT_OF_RECORD' } as ap.Actor,
  cashier: { id: 'u-cashier', role: 'CASHIER' } as ap.Actor,
  support: { id: 'u-support', role: 'SUPPORT' } as ap.Actor,
  system: { id: 'SYSTEM:test-job', role: 'SYSTEM' } as ap.Actor,
};

export class TestClock implements Clock { constructor(public ms: number) {} nowMs() { return this.ms; } advance(d: number) { this.ms += d; } }
export class SeqIds implements IdSource { private n = 0; next(p: string) { return `${p}_${String(++this.n).padStart(5, '0')}`; } }

export interface FakeEntry { txId: string; atMs: number; createdMs: number; account: string; currency: string; debit: number; credit: number }
/** Mutable fake of the Pay ledger reader with the same semantics as the SQL reader (window by tx time, late = entries created after the lock). */
export class FakeLedger implements PayLedgerReader {
  rows: FakeEntry[] = [];
  reads = 0;
  post(txId: string, atMs: number, lines: Array<[string, number, number]>, currency = CUR, createdMs = atMs) { for (const [account, debit, credit] of lines) this.rows.push({ txId, atMs, createdMs, account, currency, debit, credit }); }
  async window(_ref: LedgerRef, s: number, e: number, lockedAtMs: number | null): Promise<LedgerWindow> {
    this.reads++;
    const rows = this.rows.filter((r) => r.atMs >= s && r.atMs < e);
    const acc = new Map<string, { account: string; currency: string; debitMinor: number; creditMinor: number; entryCount: number }>();
    for (const r of rows) { const k = `${r.account}|${r.currency}`; const a = acc.get(k) ?? { account: r.account, currency: r.currency, debitMinor: 0, creditMinor: 0, entryCount: 0 }; a.debitMinor += r.debit; a.creditMinor += r.credit; a.entryCount++; acc.set(k, a); }
    const txs = [...new Set(rows.map((r) => r.txId))];
    const unbalanced: LedgerWindow['unbalancedTx'] = []; const mixed: string[] = []; const late: LedgerWindow['lateTx'] = [];
    for (const t of txs) {
      const tr = rows.filter((r) => r.txId === t);
      const curs = [...new Set(tr.map((r) => r.currency))];
      if (curs.length > 1) mixed.push(t);
      for (const c of curs) { const d = tr.filter((r) => r.currency === c).reduce((x, r) => x + r.debit - r.credit, 0); if (d !== 0) unbalanced.push({ txId: t, currency: c, differenceMinor: d }); }
      if (lockedAtMs !== null) for (const c of curs) { const l = tr.filter((r) => r.currency === c && r.createdMs > lockedAtMs); if (l.length) late.push({ txId: t, currency: c, valueMinor: l.reduce((x, r) => x + r.debit, 0) }); }
    }
    return { accounts: [...acc.values()], txCount: txs.length, maxTxId: txs.length ? [...txs].sort().pop()! : null, unbalancedTx: unbalanced, mixedCurrencyTx: mixed, lateTx: late };
  }
}
export class FakeSettlement implements SettlementReader {
  facts_: SettlementFacts = { driftByCurrency: [], unmatchedPaymentsByCurrency: [], unresolvedRefundsByCurrency: [], pendingAdjustmentsByCurrency: [], complete: true };
  async facts(): Promise<SettlementFacts> { return this.facts_; }
}

export const testPolicy = (over: Partial<ap.AccountingPolicy> = {}): ap.AccountingPolicy => ({
  ...ap.emptyAccountingPolicy(),
  materialityMinorByCurrency: { [CUR]: 1000 },
  exceptableChecks: ['PAYMENT_SETTLEMENT_DRIFT', 'UNRECONCILED_PAYMENTS', 'AMEND_WITHOUT_HISTORY'],
  reopen: { maxWindowHours: 48, wholePeriodScopeKinds: [], requiredApproversByKind: {}, mfaMaxAgeMs: 5 * 60_000 },
  ...over,
});

export interface Rig { svc: PayPeriodService; guard: PayPeriodGuard; ledger: FakeLedger; settle: FakeSettlement; clock: TestClock; events: PeriodEventEnvelope[]; mode: { current: GuardMode }; store: PayPeriodStore; policy: { current: ap.AccountingPolicy } }
export const T0 = Date.UTC(2027, 0, 10, 9, 0, 0); // a fixed instant inside one Cairo trading day

export function makeRig(store: PayPeriodStore, ledger: PayLedgerReader = new FakeLedger(), startMs = T0): Rig {
  const clock = new TestClock(startMs); const ids = new SeqIds(); const events: PeriodEventEnvelope[] = [];
  const settle = new FakeSettlement(); const mode = { current: 'SHADOW' as GuardMode }; const policy = { current: testPolicy() };
  const svc = new PayPeriodService({ store, ledger, settlement: settle, clock, ids, events: { emit: (e) => { events.push(e); } }, policyFor: () => policy.current, currenciesFor: () => [CUR] });
  const guard = new PayPeriodGuard({ store, resolveMode: () => mode.current, clock, ids, events: { emit: (e) => { events.push(e); } } });
  return { svc, guard, ledger: ledger as FakeLedger, settle, clock, events, mode, store, policy };
}

/** Create the trading day containing `atMs` and return it. */
export async function dayOf(r: Rig, atMs: number, ref = REF) {
  const res = await r.svc.createPeriods(ref, [ap.dailyPeriodOf(atMs, TZ)], A.fm);
  if (!res.ok) throw new Error(`createPeriods refused ${res.code}`);
  return res.value[0]!;
}
/** Drive a day OPEN -> SOFT_CLOSED -> (readiness) -> UNDER_REVIEW -> HARD_CLOSED with two different people; returns the locked period. */
export async function closeDay(r: Rig, periodId: string, ref = REF, maker = A.acc, checker = A.fm) {
  let v = (await r.svc.getPeriod(ref, periodId))!.version;
  const step = async (event: Parameters<PayPeriodService['transition']>[1]['event'], actor: ap.Actor, key: string) => {
    const t = await r.svc.transition(ref, { periodId, event, expectedVersion: v, idempotencyKey: key, actor });
    if (!t.ok) throw new Error(`${event} refused ${t.code}`);
    v = t.value.period.version; return t.value.period;
  };
  await step('SOFT_CLOSE', maker, `sc-${periodId}-${v}`);
  const rr = await r.svc.runReadiness(ref, periodId, maker); if (!rr.ok) throw new Error(`readiness refused ${rr.code}`);
  await step('SUBMIT_FOR_REVIEW', maker, `sr-${periodId}-${v}`);
  return step('APPROVE_CLOSE', checker, `ap-${periodId}-${v}`);
}

/** Hand-built spans for the formal kinds (a tenant calendar generates these in production; the tests pick fixed local dates and let the engine resolve the instants). */
export const monthSpan = (label: string, localStart: string, localEnd: string): ap.PeriodSpan => ({ kind: 'MONTH', label, localStart, localEnd, startsAtMs: ap.startOfLocalDayMs(localStart, TZ), endsAtMs: ap.startOfLocalDayMs(localEnd, TZ), timeZone: TZ, calendarVersion: 1, parentLabel: null });
export const daySpan = (date: string, parentLabel: string | null = null): ap.PeriodSpan => ({ ...ap.dailyPeriodForDate(date, TZ), parentLabel });
