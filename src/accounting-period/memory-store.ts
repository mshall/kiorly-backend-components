import type { AuditRow, ClosedFigures, CloseRun, ExceptionRow, PayPeriodStore, PeriodKind, PeriodTx, ReopenRow, StoredPeriod } from './types';

/**
 * In-memory `PayPeriodStore` for unit tests and the conformance kit. It honours the same contract as the PostgreSQL store: one writer per ledger at a time (a promise-chain mutex
 * standing in for the advisory lock), compare-and-set on the period version, and all-or-nothing units of work (a throw restores the snapshot taken at entry).
 * Never used in production: it has no durability.
 */
interface State {
  periods: Map<string, StoredPeriod>; audit: AuditRow[]; runs: CloseRun[]; exceptions: ExceptionRow[]; figures: ClosedFigures[]; reopens: Map<string, ReopenRow>;
}
const clone = <T>(v: T): T => structuredClone(v);

export class MemoryPayPeriodStore implements PayPeriodStore {
  private s: State = { periods: new Map(), audit: [], runs: [], exceptions: [], figures: [], reopens: new Map() };
  private tails = new Map<string, Promise<unknown>>();
  /** Test seam: counts how many units of work held a ledger lock at the same time (must stay 1). */
  maxConcurrentHolders = 0;
  private holders = new Map<string, number>();

  async withLedgerLock<T>(tenantId: string, ledgerId: string, fn: (tx: PeriodTx) => Promise<T>, _join?: unknown): Promise<T> {
    const key = `${tenantId}|${ledgerId}`;
    const prev = this.tails.get(key) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(async () => {
      const n = (this.holders.get(key) ?? 0) + 1; this.holders.set(key, n); this.maxConcurrentHolders = Math.max(this.maxConcurrentHolders, n);
      const snapshot = clone(this.s);
      try { return await fn(this.tx(tenantId)); } catch (e) { this.s = snapshot; throw e; } finally { this.holders.set(key, (this.holders.get(key) ?? 1) - 1); }
    });
    this.tails.set(key, run.catch(() => undefined));
    return run;
  }
  async readAudit(ledgerId: string): Promise<AuditRow[]> { return clone(this.s.audit.filter((r) => r.ledgerId === ledgerId)).sort((a, b) => a.seq - b.seq); }

  private tx(tenantId: string): PeriodTx {
    const s = () => this.s;
    const mine = (p: StoredPeriod) => p.tenantId === tenantId;
    return {
      getPeriod: async (id) => { const p = s().periods.get(id); return p && mine(p) ? clone(p) : null; },
      listPeriods: async (ledgerId, kind?: PeriodKind) => [...s().periods.values()].filter((p) => mine(p) && p.ledgerId === ledgerId && (!kind || p.kind === kind)).map(clone).sort((a, b) => a.startsAtMs - b.startsAtMs),
      insertPeriod: async (p) => {
        if ([...s().periods.values()].some((q) => q.ledgerId === p.ledgerId && q.kind === p.kind && q.localStart === p.localStart)) throw new Error('DUPLICATE_PERIOD');
        s().periods.set(p.id, clone(p));
      },
      updatePeriod: async (p, expectedVersion) => { const cur = s().periods.get(p.id); if (!cur || !mine(cur) || cur.version !== expectedVersion) return false; s().periods.set(p.id, clone(p)); return true; },
      lastAudit: async (ledgerId) => { const rows = s().audit.filter((r) => r.ledgerId === ledgerId && r.tenantId === tenantId); return rows.length ? clone(rows[rows.length - 1]!) : null; },
      appendAudit: async (row) => { s().audit.push(clone(row)); },
      findAuditByKey: async (periodId, key) => { const r = [...s().audit].reverse().find((x) => x.tenantId === tenantId && x.periodId === periodId && x.idempotencyKey === key && x.kind === 'TRANSITION'); return r ? clone(r) : null; },
      saveCloseRun: async (r) => { s().runs.push(clone(r)); },
      latestCloseRun: async (periodId) => { const r = [...s().runs].reverse().find((x) => x.periodId === periodId); return r ? clone(r) : null; },
      saveException: async (e) => { s().exceptions.push(clone(e)); },
      listExceptions: async (closeRunId) => s().exceptions.filter((e) => e.closeRunId === closeRunId).map(clone),
      saveClosedFigures: async (f) => { s().figures.push(clone(f)); },
      getClosedFigures: async (periodId) => { const r = [...s().figures].filter((x) => x.periodId === periodId).sort((a, b) => a.closeVersion - b.closeVersion).pop(); return r ? clone(r) : null; },
      insertReopen: async (r) => { s().reopens.set(r.id, clone(r)); },
      getReopen: async (id) => { const r = s().reopens.get(id); return r && r.tenantId === tenantId ? clone(r) : null; },
      updateReopen: async (r) => { s().reopens.set(r.id, clone(r)); },
      activeReopenFor: async (periodId) => { const r = [...s().reopens.values()].filter((x) => x.tenantId === tenantId && x.periodId === periodId && (x.status === 'PENDING' || x.status === 'APPROVED')).pop(); return r ? clone(r) : null; },
    };
  }
}
